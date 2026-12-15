import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readSource } from '../helpers/read-source.js';
import { runNative } from './support/native-exec.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LINUX_DIR = resolve(ROOT, 'native', 'linux-remote-desktop');
const TEST_SRC = resolve(ROOT, 'test', 'spec', 'linux-remote-desktop-latest-frame-gate.cc');

async function findCompiler(): Promise<string> {
  for (const candidate of [process.env.CXX, 'clang++', 'c++', 'g++']) {
    if (!candidate) continue;
    const probe = await runNative(candidate, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  throw new Error('A C++20 compiler is required for linux latest-frame publish gate test');
}

describe('linux remote-desktop latest-frame publish gate', () => {
  it('wires LatestFramePublishGate into linux_native_video_source.cc for serialized capture and replay', () => {
    const src = readSource(resolve(LINUX_DIR, 'linux_native_video_source.cc'));
    expect(src).toContain('#include "latest_frame_publish_gate.h"');
    expect(src).toContain('publish_gate_.PublishLive(');
    expect(src).toContain('publish_gate_.PublishLatest(');
  });

  it.skipIf(process.platform === 'win32')('enforces strict monotonic ordering and non-regression under interleaved capture+replay with ASan/UBSan', async () => {
    const compiler = await findCompiler();
    const temp = mkdtempSync(resolve(tmpdir(), 'imcodes-rd-linux-gate-'));
    const executable = resolve(temp, 'latest-frame-gate');
    try {
      const compile = await runNative(compiler, [
        '-std=c++20', '-pthread', '-fsanitize=address,undefined', '-fno-omit-frame-pointer',
        '-Wall', '-Wextra', '-Werror', '-pedantic',
        '-I', LINUX_DIR, TEST_SRC, '-o', executable,
      ], { encoding: 'utf8' });
      expect(compile.status, `compile failed\nstdout:\n${compile.stdout}\nstderr:\n${compile.stderr}`).toBe(0);
      const run = await runNative(executable, [], {
        encoding: 'utf8',
        env: { ...process.env, ASAN_OPTIONS: 'halt_on_error=1:abort_on_error=1', UBSAN_OPTIONS: 'halt_on_error=1:print_stacktrace=1' },
      });
      expect(run.status, `run failed\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`).toBe(0);
      expect(run.stdout).toContain('linux latest-frame publish gate tests passed');
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
