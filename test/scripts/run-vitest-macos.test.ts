import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error ESM script module
import { resolveVitestMainMaxOldSpaceSizeMb } from '../../scripts/vitest-memory-cap.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const tempDirs: string[] = [];

function createTempWrapperFixture(fakeVitestSource: string): { root: string; wrapperPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'imcodes-vitest-macos-wrapper-'));
  tempDirs.push(root);
  const scriptsDir = join(root, 'scripts');
  const vitestDir = join(root, 'node_modules', 'vitest');
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(vitestDir, { recursive: true });
  copyFileSync(join(REPO_ROOT, 'scripts', 'run-vitest-macos.mjs'), join(scriptsDir, 'run-vitest-macos.mjs'));
  copyFileSync(join(REPO_ROOT, 'scripts', 'vitest-memory-cap.mjs'), join(scriptsDir, 'vitest-memory-cap.mjs'));
  writeFileSync(join(vitestDir, 'vitest.mjs'), fakeVitestSource, 'utf8');
  return { root, wrapperPath: join(scriptsDir, 'run-vitest-macos.mjs') };
}

function waitForLine(stream: NodeJS.ReadableStream, token: string, timeoutMs = 5000): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      rejectPromise(new Error(`Timed out waiting for ${token}; saw: ${buffer}`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      if (buffer.includes(token)) {
        cleanup();
        resolvePromise(buffer);
      }
    };
    const onEnd = () => {
      cleanup();
      rejectPromise(new Error(`Stream ended before ${token}; saw: ${buffer}`));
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

function waitForExit(child: ReturnType<typeof spawn>, timeoutMs = 5000): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
}> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(new Error('Timed out waiting for wrapper exit'));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal });
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('scripts/run-vitest-macos.mjs', () => {
  it('forwards argv, resolved --max-old-space-size, and non-zero exit codes', async () => {
    const { wrapperPath } = createTempWrapperFixture(`
      console.log(JSON.stringify({ argv: process.argv.slice(2), execArgv: process.execArgv }));
      process.exit(42);
    `);

    const child = spawn(
      process.execPath,
      [wrapperPath, '--config', 'vitest.macos.config.ts', '--project', 'daemon-macos-core'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    child.stdout!.on('data', (c: Buffer) => {
      stdout += c.toString();
    });
    const result = await waitForExit(child);
    expect(result.code).toBe(42);
    expect(result.signal).toBeNull();
    const parsed = JSON.parse(stdout.trim()) as { argv: string[]; execArgv: string[] };
    expect(parsed.argv).toEqual(['run', '--config', 'vitest.macos.config.ts', '--project', 'daemon-macos-core']);
    expect(parsed.execArgv).toContain(`--max-old-space-size=${resolveVitestMainMaxOldSpaceSizeMb()}`);
  });

  it.skipIf(process.platform === 'win32')('forwards a standalone SIGTERM cleanly', async () => {
    const { wrapperPath } = createTempWrapperFixture(`
      console.log('READY');
      setTimeout(() => process.exit(73), 3000);
    `);

    const child = spawn(process.execPath, [wrapperPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForLine(child.stdout!, 'READY');
    child.kill('SIGTERM');
    const result = await waitForExit(child);
    expect(result.signal).toBe('SIGTERM');
  });

  it.skipIf(process.platform === 'win32')(
    'forwards escalation SIGTERM after child catches SIGINT and remains alive',
    async () => {
      const { wrapperPath } = createTempWrapperFixture(`
        process.on('SIGINT', () => {
          console.log('GOT_SIGINT');
        });
        console.log('READY');
        setTimeout(() => process.exit(73), 3000);
      `);

      const child = spawn(process.execPath, [wrapperPath], { stdio: ['ignore', 'pipe', 'pipe'] });
      await waitForLine(child.stdout!, 'READY');
      child.kill('SIGINT');
      await waitForLine(child.stdout!, 'GOT_SIGINT');
      child.kill('SIGTERM');
      const result = await waitForExit(child);
      expect(result.signal).toBe('SIGTERM');
      expect(result.code).toBeNull();
    },
  );
});
