import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const watchState = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; isDir: boolean; signal?: AbortSignal }>,
  aborted: 0,
  closed: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    watch: (target: any, options: any, listener?: any) => {
      const targetPath = String(target);
      let isDir = false;
      try { isDir = actual.statSync(targetPath).isDirectory(); } catch { /* may not exist */ }
      watchState.calls.push({ path: targetPath, isDir, signal: options?.signal });
      if (options?.signal) {
        options.signal.addEventListener('abort', () => { watchState.aborted += 1; }, { once: true });
      }
      if (typeof listener === 'function') {
        return { close: () => { watchState.closed += 1; } } as any;
      }
      return {
        close: () => { watchState.closed += 1; },
        on: () => {},
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) { resolve(); return; }
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      } as any;
    },
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    watch: (target: any, options: any) => {
      const targetPath = String(target);
      let isDir = false;
      try { isDir = statSync(targetPath).isDirectory(); } catch { /* may not exist */ }
      watchState.calls.push({ path: targetPath, isDir, signal: options?.signal });
      if (options?.signal) {
        options.signal.addEventListener('abort', () => { watchState.aborted += 1; }, { once: true });
      }
      return {
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) { resolve(); return; }
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      } as any;
    },
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    watch: (target: any, options: any, listener?: any) => {
      const targetPath = String(target);
      let isDir = false;
      try { isDir = actual.statSync(targetPath).isDirectory(); } catch { /* may not exist */ }
      watchState.calls.push({ path: targetPath, isDir, signal: options?.signal });
      if (options?.signal) {
        options.signal.addEventListener('abort', () => { watchState.aborted += 1; }, { once: true });
      }
      if (typeof listener === 'function') {
        return { close: () => { watchState.closed += 1; } } as any;
      }
      return {
        close: () => { watchState.closed += 1; },
        on: () => {},
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) { resolve(); return; }
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      } as any;
    },
  };
});

describe('Darwin zero directory fs.watch(dir) contract', () => {
  let root: string;
  const origPlatform = process.platform;
  const origAclDir = process.env.IMCODES_ACL_EPOCH_DIR;

  const setPlatform = (platform: NodeJS.Platform) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'imcodes-darwin-watch-'));
    watchState.calls = [];
    watchState.aborted = 0;
    watchState.closed = 0;
  });

  afterEach(() => {
    setPlatform(origPlatform);
    if (origAclDir === undefined) delete process.env.IMCODES_ACL_EPOCH_DIR;
    else process.env.IMCODES_ACL_EPOCH_DIR = origAclDir;
    rmSync(root, { recursive: true, force: true });
  });

  it('jsonl-watcher watches only the regular file on Darwin and cleans up on stopWatching', async () => {
    const { startWatchingFile, stopWatching } = await import('../../src/daemon/jsonl-watcher.js');
    const dir = join(root, 'cc-proj');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, '11111111-1111-1111-1111-111111111111.jsonl');
    writeFileSync(file, '');

    setPlatform('darwin');
    await startWatchingFile('deck_darwin_jsonl', file);
    await new Promise((r) => setTimeout(r, 30));
    expect(watchState.calls.filter((c) => c.isDir)).toEqual([]);
    expect(watchState.calls.map((c) => c.path)).toEqual([file]);
    stopWatching('deck_darwin_jsonl');
    expect(watchState.aborted).toBeGreaterThanOrEqual(1);

    // Non-Darwin preserves directory watch.
    watchState.calls = [];
    setPlatform('linux');
    await startWatchingFile('deck_linux_jsonl', file);
    await new Promise((r) => setTimeout(r, 30));
    expect(watchState.calls.some((c) => c.path === dir && c.isDir)).toBe(true);
    stopWatching('deck_linux_jsonl');
  });

  it('codex-watcher watches only the regular rollout file on Darwin and avoids directory watch', async () => {
    const { startWatchingSpecificFile, stopWatching } = await import('../../src/daemon/codex-watcher.js');
    const dir = join(root, 'codex-sessions');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'rollout-2026-12-26T10-00-00-22222222-2222-2222-2222-222222222222.jsonl');
    writeFileSync(file, '');

    setPlatform('darwin');
    await startWatchingSpecificFile('deck_darwin_codex', file);
    await new Promise((r) => setTimeout(r, 30));
    expect(watchState.calls.filter((c) => c.isDir)).toEqual([]);
    expect(watchState.calls.map((c) => c.path)).toEqual([file]);
    stopWatching('deck_darwin_codex');
    expect(watchState.aborted).toBeGreaterThanOrEqual(1);

    // Non-Darwin preserves directory watch.
    watchState.calls = [];
    setPlatform('linux');
    await startWatchingSpecificFile('deck_linux_codex', file);
    await new Promise((r) => setTimeout(r, 30));
    expect(watchState.calls.some((c) => c.path === dir && c.isDir)).toBe(true);
    stopWatching('deck_linux_codex');
  });

  it('shared-context-acl-state uses unref polling on Darwin with zero watch(dir) calls and detects external epoch changes', async () => {
    const aclDir = join(root, 'acl-epochs');
    process.env.IMCODES_ACL_EPOCH_DIR = aclDir;
    const {
      onCrossProcessAclEpochChanged,
    } = await import('../../src/daemon/shared-context-acl-state.js');
    const epochDigest = createHash('sha256').update('__global__', 'utf8').digest('hex').slice(0, 24);
    const epochFile = join(aclDir, `${epochDigest}.epoch`);

    let calls = 0;
    setPlatform('darwin');
    const unsubscribe = onCrossProcessAclEpochChanged(() => { calls += 1; });
    try {
      expect(watchState.calls).toEqual([]);
      writeFileSync(epochFile, 'ext-1', 'utf8');
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(1), { timeout: 2000 });
      expect(watchState.calls).toEqual([]);
    } finally {
      unsubscribe();
    }

    const stoppedCalls = calls;
    await new Promise((r) => setTimeout(r, 350));
    writeFileSync(epochFile, 'ext-2', 'utf8');
    await new Promise((r) => setTimeout(r, 350));
    expect(calls).toBe(stoppedCalls);

    // Non-Darwin preserves watch(dir).
    watchState.calls = [];
    setPlatform('linux');
    const unsubLinux = onCrossProcessAclEpochChanged(() => {});
    try {
      expect(statSync(aclDir).isDirectory()).toBe(true);
      expect(watchState.calls.some((c) => c.path === aclDir && c.isDir)).toBe(true);
    } finally {
      unsubLinux();
    }
    expect(watchState.closed).toBeGreaterThanOrEqual(1);
  });

  it('history-retention-watcher defaults to zero directory watch on Darwin', async () => {
    const { startRetentionSettingsWatcher } = await import('../../src/daemon/history-retention-watcher.mjs');
    const cfg = join(root, 'retention.json');
    setPlatform('darwin');
    const handle = startRetentionSettingsWatcher({
      configPath: cfg,
      retryMs: 60_000,
      onSchedule: () => {},
      statBackupIntervalMs: 30,
    });
    try {
      expect(watchState.calls).toEqual([]);
    } finally {
      handle.stop();
    }
  });
});
