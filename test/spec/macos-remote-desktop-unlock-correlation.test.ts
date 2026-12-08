import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NATIVE_COMPILE_TEST_TIMEOUT_MS, runNative } from './support/native-exec.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(HERE, '..', '..');
const NATIVE = join(ROOT, 'native', 'macos-remote-desktop');
const IPC_CLIENT = join(NATIVE, 'macos_worker_ipc_client.cc');
const TEST_SRC = join(HERE, 'macos-remote-desktop-unlock-correlation-test.cc');

function compiler(): string | null {
  for (const candidate of ['clang++', 'g++']) {
    if (spawnSync(candidate, ['--version']).status === 0) return candidate;
  }
  return null;
}

describe('macOS unlock reply correlation and async ordering', () => {
  it(
    'keeps in-flight manual unlock pending across interleaved config refreshes and rejects lost authority',
    async () => {
      const cxx = compiler();
      expect(cxx, 'a C++20 compiler is required').not.toBeNull();

      const directory = mkdtempSync(join(tmpdir(), 'imcodes-macos-unlock-corr-'));
      try {
        const binary = join(directory, 'unlock_correlation_test');
        const build = await runNative(cxx!, [
          '-std=c++20',
          '-O0',
          '-Wall',
          '-Wextra',
          '-Werror',
          `-I${NATIVE}`,
          IPC_CLIENT,
          TEST_SRC,
          '-o',
          binary,
        ]);
        expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);

        const run = await runNative(binary, []);
        expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
        expect(run.stdout).toContain('macos unlock reply correlation ok');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    NATIVE_COMPILE_TEST_TIMEOUT_MS,
  );
});
