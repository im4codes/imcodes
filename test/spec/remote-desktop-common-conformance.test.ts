import { NATIVE_COMPILE_TEST_TIMEOUT_MS, runNative } from './support/native-exec.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REMOTE_DESKTOP_LIMITS } from '../../shared/remote-desktop.js';
import { readSource } from '../helpers/read-source.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const COMMON = resolve(ROOT, 'native', 'remote-desktop-common');
const FAKE = resolve(ROOT, 'test', 'spec', 'remote-desktop-common-conformance.cc');

const SANITIZER_FLAGS = [
  '-fsanitize=address,undefined',
  '-fno-omit-frame-pointer',
];
const NATIVE_CONFORMANCE_TIMEOUT_MS = NATIVE_COMPILE_TEST_TIMEOUT_MS;

async function findCompiler(): Promise<string> {
  for (const candidate of [process.env.CXX, 'clang++', 'c++', 'g++']) {
    if (!candidate) continue;
    const probe = await runNative(candidate, ['--version'], {});
    if (probe.status === 0) return candidate;
  }
  throw new Error('A C++20 compiler is required for the common native conformance test');
}

async function supportsSanitizers(compiler: string, directory: string): Promise<boolean> {
  const probe = resolve(directory, 'sanitizer-probe');
  const result = await runNative(compiler, [
    '-std=c++20',
    ...SANITIZER_FLAGS,
    '-x', 'c++', '-',
    '-o', probe,
  ], {
    input: 'int main() { return 0; }',
  });
  if (result.status !== 0) return false;
  return (await runNative(probe, [], {
    env: {
      ...process.env,
      ASAN_OPTIONS: 'halt_on_error=1:abort_on_error=1',
      UBSAN_OPTIONS: 'halt_on_error=1:print_stacktrace=1',
    },
  })).status === 0;
}

describe.skipIf(process.platform === 'win32')('remote-desktop common conformance fake', () => {
  it('compiles without a platform SDK and exercises the common contracts', async () => {
    const compiler = await findCompiler();
    const temp = mkdtempSync(resolve(tmpdir(), 'imcodes-rd-common-'));
    const executable = resolve(temp, 'remote-desktop-common-conformance');
    try {
      const sanitizerFlags = await supportsSanitizers(compiler, temp)
        ? SANITIZER_FLAGS
        : [];
      const compile = await runNative(compiler, [
        '-std=c++20',
        ...sanitizerFlags,
        '-Wall',
        '-Wextra',
        '-Werror',
        '-pedantic',
        '-I', COMMON,
        resolve(COMMON, 'value_types.cc'),
        resolve(COMMON, 'input_ledger.cc'),
        resolve(COMMON, 'quality_ladder.cc'),
        resolve(COMMON, 'session_core.cc'),
        FAKE,
        '-o', executable,
      ], {});
      expect(
        compile.status,
        `native compile failed\nstdout:\n${compile.stdout}\nstderr:\n${compile.stderr}`,
      ).toBe(0);

      const run = await runNative(executable, [], {
        env: {
          ...process.env,
          ASAN_OPTIONS: 'halt_on_error=1:abort_on_error=1',
          UBSAN_OPTIONS: 'halt_on_error=1:print_stacktrace=1',
        },
      });
      expect(
        run.status,
        `conformance fake failed\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`,
      ).toBe(0);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, NATIVE_CONFORMANCE_TIMEOUT_MS);

  it('pins every requested failure-mode assertion in the executable fake', async () => {
    const fake = readSource(FAKE);
    for (const assertion of [
      'encoded width remains video pixels',
      'logical width remains input coordinates',
      'partial capability set is not control-ready',
      'stale topology input is rejected before injection',
      'controller-specific release preserves another owner',
      'stale sequence is rejected by the common ledger',
      'obsolete controller epochs are rejected',
      'oversized text is rejected before sequence consumption',
      'out-of-range wheel input is rejected before sequence consumption',
      'ledger terminal release-all clears every controller',
      'adapter failure is terminal',
      'input backend failure is reported through SessionCore',
      'input backend failure performs terminal release-all',
      'terminal failure performs one release-all',
      'terminal cleanup is idempotent',
      'an undeclared held key is released, declared ones are kept',
      'a key pressed after the declaration is the viewer\'s newer truth',
      'an empty declaration releases all that was held before it',
      'undeclared shared key is released once, for every owner',
      'a refused release is reported and the claim is dropped',
      'low BWE on 4K with max_height=1080 must select 1080p30, never 2160p30',
      'low BWE on 4K with max_height=0 must pick lowest-pixel 1080p floor',
      '2560x1440 native at 15 Mbps preserves 1440p60',
    ]) {
      expect(fake).toContain(assertion);
    }
  });

  it('keeps the 2 GiB worker job-object memory cap aligned between C++ and shared TS', () => {
    const jsonProtocol = readSource(resolve(COMMON, 'json_protocol.h'));
    expect(jsonProtocol).toMatch(/kMaxWorkerMemoryBytes\s*=\s*2ULL\s*\*\s*1024ULL\s*\*\s*1024ULL\s*\*\s*1024ULL/);
    expect(REMOTE_DESKTOP_LIMITS.MAX_WORKER_MEMORY_BYTES).toBe(2 * 1024 * 1024 * 1024);
  });
});
