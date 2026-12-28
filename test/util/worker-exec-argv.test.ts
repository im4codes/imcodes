import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sanitizeWorkerExecArgv, spawnWorkerWithSafeExecArgv } from '../../src/util/worker-exec-argv.js';
import { DAEMON_WORKER_MAX_OLD_SPACE_SIZE_MB } from '../../vitest.config.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

const originalExecArgv = process.execArgv;

afterEach(() => {
  process.execArgv = originalExecArgv;
  vi.restoreAllMocks();
});

describe('sanitizeWorkerExecArgv', () => {
  it('strips --max-old-space-size and process-global flags in both =value and two-token forms while preserving loaders/conditions', () => {
    const cleaned = sanitizeWorkerExecArgv(
      [
        '--max-old-space-size=4096',
        '--max-old-space-size',
        '8192',
        '--max-old-space-size-percentage=50',
        '--max-semi-space-size',
        '64',
        '--inspect-brk=9229',
        '--inspect-port',
        '9230',
        '--inspect',
        '--cpu-prof',
        '--cpu-prof-dir',
        '/tmp/prof',
        '--heap-prof-name=heap.cpuprofile',
        '--heapsnapshot-near-heap-limit',
        '2',
        '--title',
        'imcodes-test',
        '-e',
        'console.log(1)',
        '-c',
        '--import',
        './loader-a.mjs',
        '--import',
        './loader-b.mjs',
        '--conditions=node',
        '--experimental-sqlite',
        '--disable-warning=ExperimentalWarning',
      ],
      ['--disable-warning=ExperimentalWarning', '--experimental-wasm-modules'],
    );

    expect(cleaned).toEqual([
      '--import',
      './loader-a.mjs',
      '--import',
      './loader-b.mjs',
      '--conditions=node',
      '--experimental-sqlite',
      '--disable-warning=ExperimentalWarning',
      '--experimental-wasm-modules',
    ]);
  });

  it('does not consume a subsequent flag when --inspect or --cpu-prof appears without an argument', () => {
    expect(sanitizeWorkerExecArgv(['--inspect', '--conditions=development', '--cpu-prof', '--import=./x.mjs'])).toEqual([
      '--conditions=development',
      '--import=./x.mjs',
    ]);
  });

  it('strips underscore aliases of process-only flags without altering underscore loader paths/values', () => {
    expect(
      sanitizeWorkerExecArgv([
        '--max_old_space_size=4096',
        '--max_old_space_size',
        '8192',
        '--max_semi_space_size=64',
        '--inspect_brk=9229',
        '--cpu_prof',
        '--cpu_prof_dir',
        '/tmp/prof_dir',
        '--heapsnapshot_signal=SIGUSR2',
        '--import',
        './my_custom_loader.mjs',
        '--conditions=my_cond',
      ]),
    ).toEqual([
      '--import',
      './my_custom_loader.mjs',
      '--conditions=my_cond',
    ]);
  });

  it('deduplicates extra warning flags across split, equals, and underscore forms', () => {
    expect(
      sanitizeWorkerExecArgv(
        ['--disable-warning', 'ExperimentalWarning'],
        ['--disable-warning=ExperimentalWarning'],
      ),
    ).toEqual(['--disable-warning', 'ExperimentalWarning']);

    expect(
      sanitizeWorkerExecArgv(
        ['--disable-warning=ExperimentalWarning'],
        ['--disable-warning', 'ExperimentalWarning'],
      ),
    ).toEqual(['--disable-warning=ExperimentalWarning']);

    expect(
      sanitizeWorkerExecArgv(
        ['--disable_warning=ExperimentalWarning'],
        ['--disable-warning=ExperimentalWarning'],
      ),
    ).toEqual(['--disable_warning=ExperimentalWarning']);

    expect(
      sanitizeWorkerExecArgv(
        ['--disable-warning', 'DeprecationWarning'],
        ['--disable-warning=ExperimentalWarning'],
      ),
    ).toEqual(['--disable-warning', 'DeprecationWarning', '--disable-warning=ExperimentalWarning']);
  });
});

describe('spawnWorkerWithSafeExecArgv', () => {
  it('spawns a real Worker cleanly inside a Vitest daemon fork worker carrying the resolved --max-old-space-size', async () => {
    const workerHeapFlag = `--max-old-space-size=${DAEMON_WORKER_MAX_OLD_SPACE_SIZE_MB}`;
    expect(process.execArgv).toContain(workerHeapFlag);
    const worker = spawnWorkerWithSafeExecArgv(
      "const { parentPort } = require('node:worker_threads'); parentPort.postMessage(process.execArgv);",
      { eval: true },
      ['--disable-warning=ExperimentalWarning'],
    );
    try {
      const childExecArgv = await new Promise<string[]>((resolve, reject) => {
        worker.once('message', (msg) => resolve(msg as string[]));
        worker.once('error', reject);
      });
      expect(childExecArgv).not.toContain(workerHeapFlag);
      expect(childExecArgv).toContain('--disable-warning=ExperimentalWarning');
    } finally {
      await worker.terminate();
    }
  });

  it('preserves --import preload in a real Node subprocess launched with --max_old_space_size=4096', async () => {
    const tsxUrl = pathToFileURL(require.resolve('tsx')).href;
    const helperUrl = new URL('../../src/util/worker-exec-argv.ts', import.meta.url).href;
    const preloadSpecifier = 'data:text/javascript,globalThis.workerArgvProbe%3Dtrue';
    const script = [
      `import { spawnWorkerWithSafeExecArgv } from ${JSON.stringify(helperUrl)};`,
      `const w = spawnWorkerWithSafeExecArgv('import { parentPort } from "node:worker_threads"; parentPort.postMessage({ preload: Boolean(globalThis.workerArgvProbe), execArgv: process.execArgv });', { eval: true }, ['--disable-warning=ExperimentalWarning']);`,
      `w.once('message', (msg) => { console.log(JSON.stringify(msg)); w.terminate(); });`,
      `w.once('error', (err) => { console.error(err); process.exit(1); });`,
    ].join(' ');

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        '--import',
        tsxUrl,
        '--max_old_space_size=4096',
        '--import',
        preloadSpecifier,
        '--input-type=module',
        '-e',
        script,
      ],
      {
        env: { ...process.env, NODE_OPTIONS: '' },
      },
    );

    const result = JSON.parse(stdout.trim()) as { preload: boolean; execArgv: string[] };
    expect(result.preload).toBe(true);
    expect(result.execArgv).toContain(preloadSpecifier);
    expect(result.execArgv).toContain('--disable-warning=ExperimentalWarning');
    expect(result.execArgv.some((arg) => arg.includes('max_old_space_size'))).toBe(false);
  });

  it('falls back cleanly when an unexpected flag triggers ERR_WORKER_INVALID_EXEC_ARGV', async () => {
    // Confirm the flag genuinely causes ERR_WORKER_INVALID_EXEC_ARGV when passed to new Worker directly
    expect(() => new Worker('process.exit(0)', { eval: true, execArgv: ['--v8-pool-size=1'] })).toThrow();

    // Pass an intentionally unsupported flag through process.execArgv to force ERR_WORKER_INVALID_EXEC_ARGV
    // on the first attempt and prove the synchronous fallback succeeds cleanly.
    process.execArgv = ['--no-warnings', '--v8-pool-size=1'];
    const worker = spawnWorkerWithSafeExecArgv(
      "const { parentPort } = require('node:worker_threads'); parentPort.postMessage(process.execArgv);",
      { eval: true },
      ['--disable-warning=ExperimentalWarning'],
    );
    try {
      const childExecArgv = await new Promise<string[]>((resolve, reject) => {
        worker.once('message', (data) => resolve(data as string[]));
        worker.once('error', reject);
      });
      expect(childExecArgv).not.toContain('--v8-pool-size=1');
      expect(childExecArgv).not.toContain('--no-warnings');
      expect(childExecArgv).toContain('--disable-warning=ExperimentalWarning');
    } finally {
      await worker.terminate();
    }

    // With empty extraExecArgv, deletes execArgv so Node inherits default safe flags cleanly
    process.execArgv = ['--v8-pool-size=1'];
    const defaultWorker = spawnWorkerWithSafeExecArgv(
      "const { parentPort } = require('node:worker_threads'); parentPort.postMessage('default-ok');",
      { eval: true },
    );
    try {
      const msg = await new Promise<string>((resolve, reject) => {
        defaultWorker.once('message', (data) => resolve(String(data)));
        defaultWorker.once('error', reject);
      });
      expect(msg).toBe('default-ok');
    } finally {
      await defaultWorker.terminate();
    }
  });
});
