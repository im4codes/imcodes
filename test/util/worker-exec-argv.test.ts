import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sanitizeWorkerExecArgv, spawnWorkerWithSafeExecArgv } from '../../src/util/worker-exec-argv.js';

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
});

describe('spawnWorkerWithSafeExecArgv', () => {
  it('spawns a real Worker cleanly inside a Vitest daemon fork worker carrying --max-old-space-size=4096', async () => {
    expect(process.execArgv).toContain('--max-old-space-size=4096');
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
      expect(childExecArgv).not.toContain('--max-old-space-size=4096');
      expect(childExecArgv).toContain('--disable-warning=ExperimentalWarning');
    } finally {
      await worker.terminate();
    }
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
