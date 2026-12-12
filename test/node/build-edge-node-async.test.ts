import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runCargoBuild } from '../../scripts/build-edge-node.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('scripts/build-edge-node.mjs async runCargoBuild', () => {
  it('uses async spawn and awaits both macOS and non-macOS call sites without spawnSync', () => {
    const source = readFileSync(join(REPO_ROOT, 'scripts', 'build-edge-node.mjs'), 'utf8');
    expect(source).not.toContain('spawnSync');
    const awaitCalls = source.match(/\bawait\s+runCargoBuild\(/g) ?? [];
    expect(awaitCalls).toHaveLength(2);
  });

  it('keeps event loop timers responsive while waiting for cargo child process', async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 15);
    try {
      await runCargoBuild('x86_64-unknown-linux-musl', '-C\x1fopt-level=3', '1.2.3', {
        cargoBin: process.execPath,
        spawnImpl: (_bin, args, opts) => {
          expect(args).toEqual(['build', '--release', '-p', 'imcodes-edge', '--target', 'x86_64-unknown-linux-musl']);
          expect(opts?.cwd).toBe(REPO_ROOT);
          expect(opts?.stdio).toBe('inherit');
          expect(opts?.env?.IMCODES_BUILD_VERSION).toBe('1.2.3');
          expect(opts?.env?.CARGO_ENCODED_RUSTFLAGS).toBe('-C\x1fopt-level=3');
          return spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 120)'], {
            cwd: REPO_ROOT,
            stdio: 'ignore',
          });
        },
      });
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThanOrEqual(3);
  });

  it('rejects cleanly when cargo binary is missing (error event)', async () => {
    await expect(
      runCargoBuild('x86_64-unknown-linux-musl', '', '1.2.3', {
        cargoBin: '/nonexistent/imcodes-missing-cargo-bin',
      }),
    ).rejects.toThrow();
  });

  it('includes triple and exit code on non-zero exit', async () => {
    await expect(
      runCargoBuild('x86_64-unknown-linux-musl', '', '1.2.3', {
        spawnImpl: () => spawn(process.execPath, ['-e', 'process.exit(2)'], { stdio: 'ignore' }),
      }),
    ).rejects.toThrow('cargo build failed for x86_64-unknown-linux-musl with exit 2');
  });

  it('includes signal name when cargo terminates via signal', async () => {
    await expect(
      runCargoBuild('aarch64-apple-darwin', '', '1.2.3', {
        spawnImpl: () => {
          const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
          setTimeout(() => child.kill('SIGTERM'), 20);
          return child;
        },
      }),
    ).rejects.toThrow('cargo build failed for aarch64-apple-darwin with exit SIGTERM');
  });

  it('preserves CLI --help usage output cleanly', () => {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'build-edge-node.mjs'), '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Usage: node scripts/build-edge-node.mjs');
  });
});
