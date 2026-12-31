import { describe, expect, it, vi } from 'vitest';
import { globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../../vitest.config.js';
import serverConfig from '../../server/vitest.config.js';
import { spawn } from 'node:child_process';
import { rootOnlyRuntimeDependencies as runGraph, runtimeImports } from '../helpers/root-only-runtime-imports.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const daemon = config.test!.projects![0] as { test: { include: string[]; exclude: string[] } };
const rootServer = config.test!.projects![2] as { test: { include: string[]; exclude: string[] } };
const files = (test: { include?: string[]; exclude?: string[] }) => globSync(test.include!, {
  cwd: root, exclude: test.exclude,
}).map(file => file.replaceAll('\\', '/'));

// Keep the whole-graph AST allocation outside a reused test worker (and its V8
// coverage instrumentation). Spawn asynchronously so Vitest can keep servicing
// worker RPC heartbeats (`onTaskUpdate`) on loaded runners.
const ROOT_ONLY_WORKER_TIMEOUT_MS = 120_000;
const ROOT_ONLY_CASE_TIMEOUT_MS = ROOT_ONLY_WORKER_TIMEOUT_MS + 15_000;
const ROOT_ONLY_MAX_STDOUT_BYTES = 1024 * 1024;
const ROOT_ONLY_MAX_STDERR_BYTES = 256 * 1024;
const ROOT_ONLY_WORKER_PATH = fileURLToPath(
  new URL('../helpers/root-only-runtime-import-worker.ts', import.meta.url),
);

interface RootOnlyGraphResult {
  missing: { specifier: string; file: string }[];
  files: number;
  serverFiles: number;
}

interface RootOnlyWorkerOptions {
  cwd: string;
  entries: string[];
  workerArgs?: string[];
  timeoutMs?: number;
  forceKillMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  onChild?: (child: ReturnType<typeof spawn>) => void;
}

function runRootOnlyWorker(options: RootOnlyWorkerOptions): Promise<RootOnlyGraphResult> {
  const timeoutMs = options.timeoutMs ?? ROOT_ONLY_WORKER_TIMEOUT_MS;
  const forceKillMs = options.forceKillMs ?? 2_000;
  const maxStdoutBytes = options.maxStdoutBytes ?? ROOT_ONLY_MAX_STDOUT_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? ROOT_ONLY_MAX_STDERR_BYTES;
  const workerArgs = options.workerArgs ?? ['--max-old-space-size=1024', '--import', 'tsx', ROOT_ONLY_WORKER_PATH];

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, workerArgs, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    options.onChild?.(child);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let pendingError: Error | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanupTimers = () => {
      clearTimeout(timeoutTimer);
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }
    };
    const terminateChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          forceKillTimer = undefined;
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, forceKillMs);
        forceKillTimer.unref?.();
      }
    };
    const settleReject = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      rejectPromise(error);
    };
    const recordFailureAndTerminate = (error: Error) => {
      if (!pendingError) pendingError = error;
      terminateChild();
    };

    const timeoutTimer = setTimeout(() => {
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      recordFailureAndTerminate(new Error(
        `root-only-runtime-import-worker timed out after ${timeoutMs}ms`
        + (stderrText ? `\nstderr:\n${stderrText}` : ''),
      ));
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) {
        recordFailureAndTerminate(new Error(
          `root-only-runtime-import-worker stdout exceeded ${maxStdoutBytes} bytes`,
        ));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxStderrBytes) return;
      const slice = chunk.subarray(0, maxStderrBytes - stderrBytes);
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });
    child.stdin?.on('error', () => {
      // Ignore EPIPE when the child exits before stdin finishes flushing.
    });
    child.on('error', (err) => {
      if (!pendingError) pendingError = err;
      // When spawn fails before creating a process, `close` may never fire with exit state.
      if (child.pid === undefined) {
        settleReject(pendingError);
        return;
      }
      terminateChild();
    });
    child.on('close', (code, signal) => {
      cleanupTimers();
      if (settled) return;
      if (pendingError) {
        settleReject(pendingError);
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        settleReject(new Error(
          `root-only-runtime-import-worker exited with code=${String(code)} signal=${String(signal)}`
          + (stderrText ? `\nstderr:\n${stderrText}` : ''),
        ));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(stdoutChunks).toString('utf8')) as RootOnlyGraphResult;
        settled = true;
        resolvePromise(parsed);
      } catch (err) {
        settleReject(new Error(
          `Failed to parse root-only-runtime-import-worker output: ${(err as Error).message}`
          + (stderrText ? `\nstderr:\n${stderrText}` : ''),
        ));
      }
    });

    child.stdin?.end(JSON.stringify({ root: options.cwd, entries: options.entries }));
  });
}

function rootOnlyRuntimeDependencies(cwd: string, entries: string[]): Promise<RootOnlyGraphResult> {
  return runRootOnlyWorker({ cwd, entries });
}

describe('root-only daemon collection boundary', () => {
  it('all actual daemon entries resolve their static server dependencies from root alone', async () => {
    const start = performance.now();
    const entries = files(daemon.test);
    const graph = await rootOnlyRuntimeDependencies(root, entries);
    expect(entries.length).toBeGreaterThan(1000);
    expect(graph.missing).toEqual([]);
    // Diagnostic only: no wall-clock threshold or repeated suite execution.
    console.log(JSON.stringify({ entries: entries.length, ...graph, elapsedMs: performance.now() - start }));
  }, ROOT_ONLY_CASE_TIMEOUT_MS);

  it('the full server app is a causal counterexample even with server deps installed', async () => {
    const graph = await rootOnlyRuntimeDependencies(root, ['server/src/index.ts']);
    expect(graph.missing.map(entry => entry.specifier)).toContain('node-cron');
  }, ROOT_ONLY_CASE_TIMEOUT_MS);

  it('collects the HTTP/skew case exactly in the server-native suite, not daemon/root-server', () => {
    const target = 'server/test/daemon-token-version-skew.test.ts';
    expect(files(daemon.test)).not.toContain(target);
    expect(files(rootServer.test)).not.toContain(target);
    const native = globSync(serverConfig.test!.include!, {
      cwd: `${root}/server`, exclude: serverConfig.test!.exclude,
    });
    expect(native).toContain('test/daemon-token-version-skew.test.ts');
  });

  it('ignores comments, literal text, and erased imports but follows side effects and mixed imports', () => {
    expect(runtimeImports(`
      // import 'comment-only';
      const description = "import 'literal-only'";
      import type { Env } from 'erased';
      import { type Env } from 'erased-named';
      export type { Env } from 'erased-export';
      import 'side-effect';
      import {} from 'empty-runtime';
      import { type Env, buildApp } from 'mixed-runtime';
      export { type Env, buildApp } from 'runtime-export';
      import cron = require('runtime-require');
    `)).toEqual(['side-effect', 'empty-runtime', 'mixed-runtime', 'runtime-export', 'runtime-require']);
  });

  it('resolves .js specifiers to .ts/.tsx before .js, with .js-only, extensionless, and index.ts fallbacks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-root-only-resolve-'));
    try {
      mkdirSync(join(dir, 'server', 'nested'), { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'tmp-root-only', type: 'module' }));
      writeFileSync(join(dir, 'entry.ts'), [
        "import './prefer-ts.js';",
        "import './prefer-tsx.js';",
        "import './only-js.js';",
        "import './extless';",
        "import './server/nested';",
      ].join('\n'));
      // Both .js and .ts exist: NodeNext resolves .js -> .ts first.
      writeFileSync(join(dir, 'prefer-ts.js'), "import 'wrong-js-branch';\n");
      writeFileSync(join(dir, 'prefer-ts.ts'), "import './ts-leaf.js';\n");
      writeFileSync(join(dir, 'ts-leaf.ts'), 'export const ok = 1;\n');
      writeFileSync(join(dir, 'prefer-tsx.js'), "import 'wrong-tsx-js-branch';\n");
      writeFileSync(join(dir, 'prefer-tsx.tsx'), 'export const view = null;\n');
      writeFileSync(join(dir, 'only-js.js'), 'export const legacy = true;\n');
      writeFileSync(join(dir, 'extless.ts'), 'export const extless = true;\n');
      writeFileSync(join(dir, 'server', 'nested', 'index.ts'), "import 'nonexistent-root-only-pkg';\n");

      const graph = runGraph(dir, ['entry.ts']);
      expect(graph.files).toBe(7);
      expect(graph.serverFiles).toBe(1);
      expect(graph.missing.map((entry) => entry.specifier)).toEqual(['nonexistent-root-only-pkg']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits for child exit and clears all timers on timeout and stdout overflow', async () => {
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: Parameters<typeof setTimeout>[0], ms?: number, ...args: unknown[]) => {
      const handle = realSetTimeout(fn, ms, ...(args as []));
      activeTimers.add(handle);
      return handle;
    }) as typeof setTimeout);
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(handle);
      return realClearTimeout(handle);
    }) as typeof clearTimeout);
    try {
      // 1) Timeout waits for SIGTERM exit and clears both timeout + SIGKILL timers.
      let timeoutChild: ReturnType<typeof spawn> | undefined;
      let timeoutClosed = false;
      await expect(runRootOnlyWorker({
        cwd: root,
        entries: [],
        workerArgs: ['-e', 'setInterval(() => {}, 1000);'],
        timeoutMs: 150,
        forceKillMs: 2_000,
        onChild: (child) => {
          timeoutChild = child;
          child.once('close', () => { timeoutClosed = true; });
        },
      })).rejects.toThrow('timed out after 150ms');
      expect(timeoutClosed).toBe(true);
      expect(timeoutChild?.exitCode !== null || timeoutChild?.signalCode !== null).toBe(true);
      expect(activeTimers.size).toBe(0);

      // 2) Stdout overflow waits for child exit and clears all timers.
      let overflowChild: ReturnType<typeof spawn> | undefined;
      let overflowClosed = false;
      await expect(runRootOnlyWorker({
        cwd: root,
        entries: [],
        workerArgs: ['-e', 'process.stdout.write("x".repeat(4096)); setInterval(() => {}, 1000);'],
        timeoutMs: 5_000,
        forceKillMs: 2_000,
        maxStdoutBytes: 128,
        onChild: (child) => {
          overflowChild = child;
          child.once('close', () => { overflowClosed = true; });
        },
      })).rejects.toThrow('stdout exceeded 128 bytes');
      expect(overflowClosed).toBe(true);
      expect(overflowChild?.exitCode !== null || overflowChild?.signalCode !== null).toBe(true);
      expect(activeTimers.size).toBe(0);
    } finally {
      for (const handle of activeTimers) realClearTimeout(handle);
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  }, 15_000);
});
