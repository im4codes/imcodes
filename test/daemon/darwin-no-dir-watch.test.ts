import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const watchState = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; isDir: boolean; signal?: AbortSignal }>,
  aborted: 0,
  closed: 0,
}));

function recordWatch(target: any, options: any, listener?: any) {
  const targetPath = String(target);
  let isDir = false;
  try { isDir = statSync(targetPath).isDirectory(); } catch { /* may not exist */ }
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
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    watch: (target: any, options: any, listener?: any) => recordWatch(target, options, listener),
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    watch: (target: any, options: any) => recordWatch(target, options),
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    watch: (target: any, options: any, listener?: any) => recordWatch(target, options, listener),
  };
});

function claudeUserLine(text: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';
}

function codexSessionMetaLine(cwd: string): string {
  return JSON.stringify({ type: 'session_meta', payload: { cwd } }) + '\n';
}

function codexUserLine(text: string): string {
  return JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: text, images: [], local_images: [] } }) + '\n';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function dateSessionDir(codexHome: string, date: Date): string {
  return join(codexHome, 'sessions', String(date.getUTCFullYear()), pad2(date.getUTCMonth() + 1), pad2(date.getUTCDate()));
}

describe('Darwin zero directory fs.watch(dir) contract', () => {
  let root: string;
  const origPlatform = process.platform;
  const origAclDir = process.env.IMCODES_ACL_EPOCH_DIR;
  const origHome = process.env.HOME;
  const origCodexHome = process.env.CODEX_HOME;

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
    vi.restoreAllMocks();
    setPlatform(origPlatform);
    if (origAclDir === undefined) delete process.env.IMCODES_ACL_EPOCH_DIR;
    else process.env.IMCODES_ACL_EPOCH_DIR = origAclDir;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = origCodexHome;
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

  it('never watches directories at start, during swap-to-dir, or on recovery to regular file on Darwin', async () => {
    const { startWatchingFile, refreshTrackedSession: refreshJsonl, stopWatching: stopJsonl } =
      await import('../../src/daemon/jsonl-watcher.js');
    const { startWatchingSpecificFile, refreshTrackedSession: refreshCodex, stopWatching: stopCodex } =
      await import('../../src/daemon/codex-watcher.js');
    const { timelineEmitter } = await import('../../src/daemon/timeline-emitter.js');
    const emitSpy = vi.spyOn(timelineEmitter, 'emit');

    setPlatform('darwin');
    const jsonlDirParent = join(root, 'dir-jsonl');
    const codexDirParent = join(root, 'dir-codex');
    mkdirSync(jsonlDirParent, { recursive: true });
    mkdirSync(codexDirParent, { recursive: true });
    const jsonlDirPath = join(jsonlDirParent, '33333333-3333-3333-3333-333333333333.jsonl');
    const codexDirPath = join(codexDirParent, 'rollout-2026-12-26T10-00-00-44444444-4444-4444-4444-444444444444.jsonl');
    mkdirSync(jsonlDirPath, { recursive: true });
    mkdirSync(codexDirPath, { recursive: true });

    try {
      await startWatchingFile('deck_darwin_dir_jsonl', jsonlDirPath);
      await startWatchingSpecificFile('deck_darwin_dir_codex', codexDirPath);
      await new Promise((r) => setTimeout(r, 20));
      expect(watchState.calls).toEqual([]);

      // Replace directories with regular files; poll recovers and binds regular-file watches.
      rmSync(jsonlDirPath, { recursive: true, force: true });
      rmSync(codexDirPath, { recursive: true, force: true });
      writeFileSync(jsonlDirPath, claudeUserLine('jsonl-recovered'));
      writeFileSync(codexDirPath, codexSessionMetaLine(root) + codexUserLine('codex-recovered'));

      await refreshJsonl('deck_darwin_dir_jsonl');
      await refreshCodex('deck_darwin_dir_codex');
      await new Promise((r) => setTimeout(r, 20));

      expect(watchState.calls.filter((c) => c.isDir)).toEqual([]);
      expect(watchState.calls.map((c) => c.path)).toEqual([jsonlDirPath, codexDirPath]);
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_dir_jsonl' && (c[2] as any)?.text === 'jsonl-recovered')).toBe(true);
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_dir_codex' && (c[2] as any)?.text === 'codex-recovered')).toBe(true);

      const firstJsonlSignal = watchState.calls[0].signal!;
      const firstCodexSignal = watchState.calls[1].signal!;
      expect(firstJsonlSignal.aborted).toBe(false);
      expect(firstCodexSignal.aborted).toBe(false);

      // Swap live regular files to directories: old watchers must abort with zero dir watch calls.
      rmSync(jsonlDirPath, { force: true });
      rmSync(codexDirPath, { force: true });
      mkdirSync(jsonlDirPath, { recursive: true });
      mkdirSync(codexDirPath, { recursive: true });

      await refreshJsonl('deck_darwin_dir_jsonl');
      await refreshCodex('deck_darwin_dir_codex');
      expect(firstJsonlSignal.aborted).toBe(true);
      expect(firstCodexSignal.aborted).toBe(true);
      expect(watchState.calls).toHaveLength(2);
    } finally {
      stopJsonl('deck_darwin_dir_jsonl');
      stopCodex('deck_darwin_dir_codex');
    }
  });

  it('rebinds Darwin watchers on same-path inode replacement, delete+rebuild, and ownership conflict without duplicate binds', async () => {
    const {
      startWatchingFile,
      refreshTrackedSession: refreshJsonl,
      activeFileForTests,
      stopWatching: stopJsonl,
    } = await import('../../src/daemon/jsonl-watcher.js');
    const {
      startWatchingSpecificFile,
      refreshTrackedSession: refreshCodex,
      stopWatching: stopCodex,
    } = await import('../../src/daemon/codex-watcher.js');
    const { timelineEmitter } = await import('../../src/daemon/timeline-emitter.js');
    const emitSpy = vi.spyOn(timelineEmitter, 'emit');

    setPlatform('darwin');
    const jsonlDir = join(root, 'replace-jsonl');
    const codexDir = join(root, 'replace-codex');
    mkdirSync(jsonlDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    const jsonlFile = join(jsonlDir, '55555555-5555-5555-5555-555555555555.jsonl');
    const codexFile = join(codexDir, 'rollout-2026-12-26T10-00-00-66666666-6666-6666-6666-666666666666.jsonl');

    // Start with longer content so a shorter replacement proves offset reset.
    writeFileSync(jsonlFile, claudeUserLine('x'.repeat(200)));
    writeFileSync(codexFile, codexSessionMetaLine(root) + codexUserLine('y'.repeat(200)));

    try {
      await startWatchingFile('deck_darwin_rep_jsonl', jsonlFile);
      await startWatchingSpecificFile('deck_darwin_rep_codex', codexFile);
      expect(watchState.calls).toHaveLength(2);
      const oldJsonlSig = watchState.calls[0].signal!;
      const oldCodexSig = watchState.calls[1].signal!;

      // Replace both files with new inodes and shorter content.
      renameSync(jsonlFile, `${jsonlFile}.old`);
      renameSync(codexFile, `${codexFile}.old`);
      writeFileSync(jsonlFile, claudeUserLine('new-short-jsonl'));
      writeFileSync(codexFile, codexUserLine('new-short-codex'));

      await refreshJsonl('deck_darwin_rep_jsonl');
      await refreshCodex('deck_darwin_rep_codex');

      expect(oldJsonlSig.aborted).toBe(true);
      expect(oldCodexSig.aborted).toBe(true);
      expect(watchState.calls).toHaveLength(4);
      expect(watchState.calls.filter((c) => c.isDir)).toEqual([]);
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_rep_jsonl' && (c[2] as any)?.text === 'new-short-jsonl')).toBe(true);
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_rep_codex' && (c[2] as any)?.text === 'new-short-codex')).toBe(true);

      // Repeated refreshes with unchanged inode must NOT rebind.
      await refreshJsonl('deck_darwin_rep_jsonl');
      await refreshCodex('deck_darwin_rep_codex');
      expect(watchState.calls).toHaveLength(4);

      const midJsonlSig = watchState.calls[2].signal!;
      const midCodexSig = watchState.calls[3].signal!;

      // Delete and rebuild at same path.
      unlinkSync(jsonlFile);
      unlinkSync(codexFile);
      await refreshJsonl('deck_darwin_rep_jsonl');
      await refreshCodex('deck_darwin_rep_codex');
      expect(midJsonlSig.aborted).toBe(true);
      expect(midCodexSig.aborted).toBe(true);

      writeFileSync(jsonlFile, claudeUserLine('rebuilt-jsonl'));
      writeFileSync(codexFile, codexUserLine('rebuilt-codex'));
      await refreshJsonl('deck_darwin_rep_jsonl');
      await refreshCodex('deck_darwin_rep_codex');
      expect(watchState.calls).toHaveLength(6);
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_rep_jsonl' && (c[2] as any)?.text === 'rebuilt-jsonl')).toBe(true);
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_rep_codex' && (c[2] as any)?.text === 'rebuilt-codex')).toBe(true);

      // Ownership conflict releases JSONL activeFile AND aborts old watcher signal.
      const lastJsonlSig = watchState.calls[4].signal!;
      stopJsonl('deck_darwin_rep_jsonl');
      expect(lastJsonlSig.aborted).toBe(true);

      // Ownership conflict: victim tries to watch a file already owned by deck_other_owner;
      // refresh hits !canClaim in drainNewLines, releases activeFile, and aborts the watcher signal.
      const stolenFile = join(jsonlDir, '77777777-7777-7777-7777-777777777777.jsonl');
      writeFileSync(stolenFile, claudeUserLine('stolen-init'));
      await startWatchingFile('deck_other_owner', stolenFile);
      const beforeVictimLen = watchState.calls.length;
      await startWatchingFile('deck_darwin_steal_victim', stolenFile);
      const victimSig = watchState.calls[beforeVictimLen].signal!;
      expect(victimSig.aborted).toBe(false);
      await refreshJsonl('deck_darwin_steal_victim');
      expect(activeFileForTests('deck_darwin_steal_victim')).toBeNull();
      expect(victimSig.aborted).toBe(true);
    } finally {
      stopJsonl('deck_darwin_rep_jsonl');
      stopJsonl('deck_darwin_steal_victim');
      stopJsonl('deck_other_owner');
      stopCodex('deck_darwin_rep_codex');
    }
  });

  it('rotates on Darwin poll past a claimed newer sibling (JSONL) and across removed same-dir/cross-dir rollouts (Codex)', async () => {
    const fakeHome = join(root, 'fake-home');
    const projWorkDir = join(root, 'proj.with_dot');
    const codexHome = join(fakeHome, '.codex');
    mkdirSync(projWorkDir, { recursive: true });

    const yesterday = new Date(Date.now() - 86_400_000);
    const today = new Date();
    const codexDirYesterday = dateSessionDir(codexHome, yesterday);
    const codexDirToday = dateSessionDir(codexHome, today);
    mkdirSync(codexDirYesterday, { recursive: true });
    mkdirSync(codexDirToday, { recursive: true });

    process.env.HOME = fakeHome;
    process.env.CODEX_HOME = codexHome;
    setPlatform('darwin');

    const {
      claudeProjectDir,
      startWatching: startJsonl,
      refreshTrackedSession: refreshJsonl,
      reserveSessionFile,
      activeFileForTests,
      stopWatching: stopJsonl,
    } = await import('../../src/daemon/jsonl-watcher.js');
    const claudeProjDir = claudeProjectDir(projWorkDir);
    mkdirSync(claudeProjDir, { recursive: true });
    const {
      startWatchingSpecificFile,
      refreshTrackedSession: refreshCodex,
      stopWatching: stopCodex,
    } = await import('../../src/daemon/codex-watcher.js');
    const { isCandidateNewerRegularFile } = await import('../../src/daemon/regular-file-watch.js');
    const { timelineEmitter } = await import('../../src/daemon/timeline-emitter.js');
    const emitSpy = vi.spyOn(timelineEmitter, 'emit');

    // JSONL: A (active), B (newer, adoptable), C (newest, owned by another session).
    const fileA = join(claudeProjDir, 'aaaa1111-1111-1111-1111-111111111111.jsonl');
    const fileB = join(claudeProjDir, 'bbbb2222-2222-2222-2222-222222222222.jsonl');
    const fileC = join(claudeProjDir, 'cccc3333-3333-3333-3333-333333333333.jsonl');
    const nowSec = Date.now() / 1000;
    writeFileSync(fileA, claudeUserLine('init-a'));
    utimesSync(fileA, nowSec - 30, nowSec - 30);

    try {
      await startJsonl('deck_darwin_rot_jsonl', projWorkDir);
      expect(activeFileForTests('deck_darwin_rot_jsonl')).toBe(fileA);
      const sigA = watchState.calls[0].signal!;

      writeFileSync(fileB, claudeUserLine('init-b'));
      utimesSync(fileB, nowSec - 10, nowSec - 10);
      writeFileSync(fileC, claudeUserLine('init-c'));
      utimesSync(fileC, nowSec, nowSec);
      reserveSessionFile('deck_other_session', 'cccc3333-3333-3333-3333-333333333333');

      await refreshJsonl('deck_darwin_rot_jsonl');
      expect(activeFileForTests('deck_darwin_rot_jsonl')).toBe(fileB);
      expect(sigA.aborted).toBe(true);

      // Subsequent append to B is delivered; repeated refresh does not rebind.
      const callsAfterB = watchState.calls.length;
      writeFileSync(fileB, claudeUserLine('init-b') + claudeUserLine('after-rotate-b'));
      await refreshJsonl('deck_darwin_rot_jsonl');
      await refreshJsonl('deck_darwin_rot_jsonl');
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_rot_jsonl' && (c[2] as any)?.text === 'after-rotate-b')).toBe(true);
      expect(watchState.calls).toHaveLength(callsAfterB);

      // Codex: same-dir removed old rollout -> newer rollout with same UUID & cwd.
      const codexUuid = 'dddd4444-4444-4444-4444-444444444444';
      const oldSameDir = join(codexDirToday, `rollout-2026-12-25T10-00-00-${codexUuid}.jsonl`);
      const newSameDir = join(codexDirToday, `rollout-2026-12-26T10-00-00-${codexUuid}.jsonl`);
      writeFileSync(oldSameDir, codexSessionMetaLine(projWorkDir));
      const beforeCodex = watchState.calls.length;
      await startWatchingSpecificFile('deck_darwin_rot_codex', oldSameDir);
      const sigOldSame = watchState.calls[beforeCodex].signal!;

      unlinkSync(oldSameDir);
      writeFileSync(newSameDir, codexSessionMetaLine(projWorkDir) + codexUserLine('same-dir-after-delete'));
      await refreshCodex('deck_darwin_rot_codex');
      expect(sigOldSame.aborted).toBe(true);
      expect(watchState.calls.filter((c) => c.isDir)).toEqual([]);
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_rot_codex' && (c[2] as any)?.text === 'same-dir-after-delete')).toBe(true);

      const callsAfterSameDir = watchState.calls.length;
      await refreshCodex('deck_darwin_rot_codex');
      expect(watchState.calls).toHaveLength(callsAfterSameDir);

      // Codex: cross-date-dir removed old rollout -> new rollout in yesterday/today dir with same UUID & cwd.
      const sigNewSame = watchState.calls[callsAfterSameDir - 1].signal!;
      unlinkSync(newSameDir);
      const crossDirFile = join(codexDirYesterday, `rollout-2026-12-26T12-00-00-${codexUuid}.jsonl`);
      writeFileSync(crossDirFile, codexSessionMetaLine(projWorkDir) + codexUserLine('cross-dir-after-delete'));
      await refreshCodex('deck_darwin_rot_codex');
      expect(sigNewSame.aborted).toBe(true);
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_rot_codex' && (c[2] as any)?.text === 'cross-dir-after-delete')).toBe(true);

      // Verify ENOENT allows takeover while non-ENOENT (ENOTDIR) and directory candidates fail closed.
      expect(await isCandidateNewerRegularFile(crossDirFile, join(root, 'nonexistent.jsonl'))).toBe(true);
      expect(await isCandidateNewerRegularFile(crossDirFile, join(crossDirFile, 'child.jsonl'))).toBe(false);
      expect(await isCandidateNewerRegularFile(claudeProjDir, null)).toBe(false);

      // Codex: empty file A -> metadata later -> same-dir B with same UUID & cwd.
      const emptyUuid = 'eeee5555-5555-5555-5555-555555555555';
      const emptyA = join(codexDirToday, `rollout-2026-12-26T08-00-00-${emptyUuid}.jsonl`);
      const sameDirB = join(codexDirToday, `rollout-2026-12-26T09-00-00-${emptyUuid}.jsonl`);
      writeFileSync(emptyA, '');
      const beforeEmpty = watchState.calls.length;
      await startWatchingSpecificFile('deck_darwin_empty_codex', emptyA);
      const sigEmptyA = watchState.calls[beforeEmpty].signal!;
      writeFileSync(emptyA, codexSessionMetaLine(projWorkDir));
      writeFileSync(sameDirB, codexSessionMetaLine(projWorkDir) + codexUserLine('empty-to-same-dir-b'));
      utimesSync(emptyA, nowSec - 20, nowSec - 20);
      utimesSync(sameDirB, nowSec - 5, nowSec - 5);
      await refreshCodex('deck_darwin_empty_codex');
      expect(sigEmptyA.aborted).toBe(true);
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_empty_codex' && (c[2] as any)?.text === 'empty-to-same-dir-b')).toBe(true);

      // Deleted A -> cross-dir .old backup and wrong-cwd rollout must be ignored; valid B later is adopted.
      const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
      const codexDirTwoDaysAgo = dateSessionDir(codexHome, twoDaysAgo);
      mkdirSync(codexDirTwoDaysAgo, { recursive: true });
      unlinkSync(sameDirB);
      const backupOld = join(codexDirTwoDaysAgo, `rollout-2026-12-26T10-00-00-${emptyUuid}.jsonl.old`);
      const wrongCwd = join(codexDirTwoDaysAgo, `rollout-2026-12-26T10-30-00-${emptyUuid}.jsonl`);
      writeFileSync(backupOld, codexSessionMetaLine(projWorkDir) + codexUserLine('must-not-read-old'));
      writeFileSync(wrongCwd, codexSessionMetaLine(join(root, 'other-project')) + codexUserLine('must-not-read-wrong-cwd'));
      await refreshCodex('deck_darwin_empty_codex');
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_empty_codex' && (c[2] as any)?.text === 'must-not-read-old')).toBe(false);
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_empty_codex' && (c[2] as any)?.text === 'must-not-read-wrong-cwd')).toBe(false);

      const validCrossB = join(codexDirYesterday, `rollout-2026-12-26T11-00-00-${emptyUuid}.jsonl`);
      writeFileSync(validCrossB, codexSessionMetaLine(projWorkDir) + codexUserLine('valid-cross-after-junk'));
      await refreshCodex('deck_darwin_empty_codex');
      expect(emitSpy.mock.calls.some((c) => c[0] === 'deck_darwin_empty_codex' && (c[2] as any)?.text === 'valid-cross-after-junk')).toBe(true);
    } finally {
      stopJsonl('deck_darwin_rot_jsonl');
      stopJsonl('deck_other_session');
      stopCodex('deck_darwin_rot_codex');
      stopCodex('deck_darwin_empty_codex');
    }
  });

  it('findCodexRolloutPathByUuid and CodexSdkProvider never pass directories to Darwin watch', async () => {
    const fakeCodexHome = join(root, 'sdk-codex-home');
    const dayDir = dateSessionDir(fakeCodexHome, new Date());
    mkdirSync(dayDir, { recursive: true });
    const threadId = 'ffff6666-6666-6666-6666-666666666666';
    const rolloutPath = join(dayDir, `rollout-2026-12-26T12-00-00-${threadId}.jsonl`);
    mkdirSync(rolloutPath, { recursive: true });

    const { findCodexRolloutPathByUuid } = await import('../../src/util/codex-rollout-path.js');
    expect(await findCodexRolloutPathByUuid(threadId, { codexHome: fakeCodexHome })).toBeNull();

    setPlatform('darwin');
    const { CodexSdkProvider } = await import('../../src/agent/providers/codex-sdk.js');
    const provider = new CodexSdkProvider();
    const state: any = {
      sessionId: 'sdk-darwin-test',
      threadId,
      env: { CODEX_HOME: fakeCodexHome },
      incognito: false,
      cancelled: false,
      runningCompact: false,
      completedTurnIds: new Set(),
      terminatedTurnIds: new Set(),
      completedCompactTurnIds: new Set(),
      terminatedCompactTurnIds: new Set(),
      rawChecklistRolloutPath: undefined,
      rolloutAuthorityWatcher: undefined,
      rolloutAuthorityWatchPath: undefined,
      rolloutAuthorityTurnId: undefined,
      rolloutAuthorityArmInFlight: false,
    };
    (provider as any).sessions.set('sdk-darwin-test', state);

    try {
      // Case 1: uncached directory matching rollout name -> never watched.
      (provider as any).armRolloutAuthorityWatch('sdk-darwin-test', state, 'turn-1');
      await new Promise((r) => setTimeout(r, 40));
      expect(watchState.calls).toEqual([]);
      expect(state.rawChecklistRolloutPath).toBeUndefined();

      // Case 2: cached rawChecklistRolloutPath replaced by directory -> cleared, never watched.
      state.rawChecklistRolloutPath = rolloutPath;
      state.rolloutAuthorityTurnId = undefined;
      (provider as any).armRolloutAuthorityWatch('sdk-darwin-test', state, 'turn-2');
      await new Promise((r) => setTimeout(r, 40));
      expect(watchState.calls).toEqual([]);
      expect(state.rawChecklistRolloutPath).toBeUndefined();

      // Case 3: restored to regular file -> resolves and attaches 1 regular-file watch.
      rmSync(rolloutPath, { recursive: true, force: true });
      writeFileSync(rolloutPath, codexSessionMetaLine(root));
      expect(await findCodexRolloutPathByUuid(threadId, { codexHome: fakeCodexHome })).toBe(rolloutPath);
      state.rolloutAuthorityTurnId = undefined;
      (provider as any).armRolloutAuthorityWatch('sdk-darwin-test', state, 'turn-3');
      await vi.waitFor(() => expect(watchState.calls).toHaveLength(1), { timeout: 2000 });
      expect(watchState.calls.filter((c) => c.isDir)).toEqual([]);
      expect(watchState.calls[0].path).toBe(rolloutPath);
      (provider as any).disarmRolloutAuthorityWatch(state);
      expect(watchState.closed).toBe(1);

      // Case 4: overlapping async cached-path validation across disarm/re-arm (turn A -> turn B)
      // must NOT clear turn B's in-flight guard or leak duplicate watchers.
      const regularFileWatch = await import('../../src/daemon/regular-file-watch.js');
      const deferredResolvers: Array<(val: any) => void> = [];
      const statSpy = vi.spyOn(regularFileWatch, 'statRegularFile').mockImplementation(
        () => new Promise((resolve) => { deferredResolvers.push(resolve); }),
      );
      const fakeStat = { dev: 1, ino: 1, size: 10, mtimeMs: Date.now() };
      watchState.calls = [];
      watchState.closed = 0;

      state.rawChecklistRolloutPath = rolloutPath;
      (provider as any).armRolloutAuthorityWatch('sdk-darwin-test', state, 'turn-A');
      expect(deferredResolvers).toHaveLength(1);
      (provider as any).disarmRolloutAuthorityWatch(state);
      (provider as any).armRolloutAuthorityWatch('sdk-darwin-test', state, 'turn-B');
      expect(deferredResolvers).toHaveLength(2);

      // Release stale turn-A check: must NOT clear turn-B's in-flight guard.
      deferredResolvers[0](fakeStat);
      await new Promise((r) => setTimeout(r, 20));
      expect(state.rolloutAuthorityArmInFlight).toBe(true);

      // Duplicate activity during turn-B must be ignored (still only 2 stat calls).
      (provider as any).armRolloutAuthorityWatch('sdk-darwin-test', state, 'turn-B');
      expect(deferredResolvers).toHaveLength(2);

      // Release turn-B check: opens exactly 1 watcher; disarm closes it cleanly (opens === closed === 1).
      deferredResolvers[1](fakeStat);
      await vi.waitFor(() => expect(watchState.calls).toHaveLength(1), { timeout: 2000 });
      expect(state.rolloutAuthorityArmInFlight).toBe(false);
      (provider as any).disarmRolloutAuthorityWatch(state);
      expect(watchState.closed).toBe(1);

      // Case 5: session state replaced under same sessionId and same turnId while arm is in flight.
      watchState.calls = [];
      watchState.closed = 0;
      const oldStateCallsStart = deferredResolvers.length;
      (provider as any).armRolloutAuthorityWatch('sdk-darwin-test', state, 'same-turn');
      expect(deferredResolvers).toHaveLength(oldStateCallsStart + 1);
      const replacementState: any = {
        ...state,
        rawChecklistRolloutPath: rolloutPath,
        rolloutAuthorityWatcher: undefined,
        rolloutAuthorityWatchPath: undefined,
        rolloutAuthorityTurnId: undefined,
        rolloutAuthorityArmInFlight: false,
        rolloutAuthorityArmToken: undefined,
      };
      (provider as any).sessions.set('sdk-darwin-test', replacementState);
      (provider as any).armRolloutAuthorityWatch('sdk-darwin-test', replacementState, 'same-turn');
      expect(deferredResolvers).toHaveLength(oldStateCallsStart + 2);
      deferredResolvers[oldStateCallsStart](fakeStat);
      await new Promise((r) => setTimeout(r, 20));
      expect(replacementState.rolloutAuthorityArmInFlight).toBe(true);
      deferredResolvers[oldStateCallsStart + 1](fakeStat);
      await vi.waitFor(() => expect(watchState.calls).toHaveLength(1), { timeout: 2000 });
      (provider as any).disarmRolloutAuthorityWatch(replacementState);
      expect(watchState.closed).toBe(1);
      statSpy.mockRestore();
    } finally {
      (provider as any).disarmRolloutAuthorityWatch(state);
    }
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
