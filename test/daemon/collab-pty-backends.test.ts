import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const execFileCalls: string[][] = [];
  const spawnCalls: string[][] = [];
  let ensureServerError: Error | null = null;
  let sendKeysError: Error | null = null;
  let sendKeysStartedCallback: (() => void) | null = null;
  let loadBufferCode = 0;
  let pasteBufferError: Error | null = null;
  let pasteBufferStartedCallback: (() => void) | null = null;

  const execFile = vi.fn((file: string, args: readonly string[], optsOrCb?: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (
      (err: Error | null, result?: { stdout: string; stderr: string }) => void
    ) | undefined;
    execFileCalls.push([file, ...args]);
    const sub = args[0] ?? '';
    queueMicrotask(() => {
      if (sub === 'start-server' || sub === 'list-sessions') {
        if (ensureServerError) {
          cb?.(ensureServerError);
          return;
        }
        cb?.(null, { stdout: '', stderr: '' });
        return;
      }
      if (sub === 'send-keys') {
        sendKeysStartedCallback?.();
        if (sendKeysError) {
          cb?.(sendKeysError);
          return;
        }
        cb?.(null, { stdout: '', stderr: '' });
        return;
      }
      if (sub === 'paste-buffer') {
        pasteBufferStartedCallback?.();
        if (pasteBufferError) {
          cb?.(pasteBufferError);
          return;
        }
        cb?.(null, { stdout: '', stderr: '' });
        return;
      }
      cb?.(null, { stdout: '', stderr: '' });
    });
    return {} as never;
  });

  const spawn = vi.fn((file: string, args: readonly string[]) => {
    spawnCalls.push([file, ...args]);
    const proc = new EventEmitter() as EventEmitter & {
      stdin: Writable;
      stderr: PassThrough;
      stdout: PassThrough;
    };
    proc.stderr = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stdin = new Writable({
      write(_chunk, _enc, cb) { cb(); },
      final(cb) {
        queueMicrotask(() => {
          if (args[0] === 'load-buffer' && loadBufferCode !== 0) {
            proc.stderr.end('load-buffer failed before paste');
            proc.emit('close', loadBufferCode);
          } else {
            proc.emit('close', 0);
          }
        });
        cb();
      },
    });
    return proc as never;
  });

  return {
    execFileCalls,
    spawnCalls,
    execFile,
    spawn,
    reset() {
      execFileCalls.length = 0;
      spawnCalls.length = 0;
      ensureServerError = null;
      sendKeysError = null;
      sendKeysStartedCallback = null;
      loadBufferCode = 0;
      pasteBufferError = null;
      pasteBufferStartedCallback = null;
    },
    setEnsureServerError(err: Error | null) { ensureServerError = err; },
    setSendKeysError(err: Error | null, onStarted?: () => void) {
      sendKeysError = err;
      sendKeysStartedCallback = onStarted ?? null;
    },
    setLoadBufferCode(code: number) { loadBufferCode = code; },
    setPasteBufferError(err: Error | null, onStarted?: () => void) {
      pasteBufferError = err;
      pasteBufferStartedCallback = onStarted ?? null;
    },
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: mocks.execFile,
    spawn: mocks.spawn,
  };
});

import {
  SqliteCollabSeenStore,
  deliverInboundCollabPayload,
  resetCollabInboundStateForTests,
} from '../../src/daemon/collab-inbound.js';
import { registerPane, unregisterPane, weztermSendText } from '../../src/agent/wezterm.js';
import { rustPtyHost } from '../../src/daemon/rust-pty-host.js';
import { timelineStore } from '../../src/daemon/timeline-store.js';
import { clearAllResend } from '../../src/daemon/transport-resend-queue.js';
import { flushStore, removeSession, upsertSession } from '../../src/store/session-store.js';
import type { CollabDeliverPayload } from '../../shared/cross-server-collab.js';

describe('cross-server collab Option A pre-write rollback across real tmux and rust-pty backends', () => {
  const tempDirs: string[] = [];
  const createdSessions: string[] = [];
  const originalImcodesHome = process.env.IMCODES_HOME;

  afterEach(async () => {
    mocks.reset();
    resetCollabInboundStateForTests();
    clearAllResend();
    for (const s of createdSessions.splice(0)) {
      removeSession(s);
    }
    await timelineStore.flushAll(5_000);
    await flushStore();
    if (originalImcodesHome === undefined) {
      delete process.env.IMCODES_HOME;
    } else {
      process.env.IMCODES_HOME = originalImcodesHome;
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    vi.restoreAllMocks();
  });

  it('rolls back SQLite claim when real tmux server start or load-buffer fails with zero pane bytes, and deduplicates once paste-buffer/send-keys begins', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'imcodes-collab-tmux-real-'));
    tempDirs.push(tempHome);
    process.env.IMCODES_HOME = tempHome;
    const dbPath = join(tempHome, 'collab-tmux.sqlite');

    const sessionName = `deck_tmux_real_${Date.now()}`;
    createdSessions.push(sessionName);
    upsertSession({
      name: sessionName,
      projectName: 'codedeck',
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'process',
      state: 'idle',
      projectDir: tempHome,
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await flushStore();

    // Case 1: Real ensureTmuxServer failure before send-keys -> rolls back claim, 0 send-keys calls, 0 ACKs; recovery delivers once!
    const store = new SqliteCollabSeenStore(dbPath);
    const shortPayload: CollabDeliverPayload = {
      messageId: 'msg-tmux-short-1',
      correlationId: 'corr-tmux-short-1',
      replyToMessageId: null,
      fromServerId: 'srv-src',
      fromServerName: 'src',
      fromSession: 'deck_src_brain',
      fromProject: 'codedeck',
      toServerId: 'srv-tgt',
      toSession: sessionName,
      toProject: 'codedeck',
      body: 'Short command',
      createdAt: 100,
      expiresAt: Date.now() + 60_000,
    };

    mocks.setEnsureServerError(new Error('tmux server socket unavailable'));
    const acks1: string[] = [];
    await expect(deliverInboundCollabPayload(shortPayload, {
      seenStore: store,
      sendWsAck: (id) => { acks1.push(id); return true; },
    })).rejects.toThrow('tmux server socket unavailable');
    expect(store.has('msg-tmux-short-1')).toBe(false);
    expect(acks1).toHaveLength(0);
    expect(mocks.execFileCalls.some((c) => c.includes('send-keys'))).toBe(false);

    mocks.setEnsureServerError(null);
    const retry1 = await deliverInboundCollabPayload(shortPayload, {
      seenStore: store,
      sendWsAck: (id) => { acks1.push(id); return true; },
    });
    expect(retry1).toBe('delivered');
    expect(store.has('msg-tmux-short-1')).toBe(true);
    expect(acks1).toEqual(['msg-tmux-short-1']);
    expect(mocks.execFileCalls.filter((c) => c[1] === 'send-keys' && c.includes('-l')).length).toBe(1);

    // Case 2: Real tmuxPasteBuffer fails inside load-buffer (0 paste-buffer / 0 pane bytes) -> rolls back claim, retries cleanly;
    // then paste-buffer begins & throws (outcome ambiguous) -> keeps claim so replay deduplicates with 0 second paste!
    mocks.reset();
    // Multiline payload (> 200 chars / includes '\n') + shell/verbatim avoids prompt file -> hits real tmuxPasteBuffer!
    const shellSessionName = `deck_tmux_shell_${Date.now()}`;
    createdSessions.push(shellSessionName);
    upsertSession({
      name: shellSessionName,
      projectName: 'codedeck',
      role: 'brain',
      agentType: 'shell',
      runtimeType: 'process',
      state: 'idle',
      projectDir: tempHome,
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await flushStore();

    const longPayload: CollabDeliverPayload = {
      ...shortPayload,
      messageId: 'msg-tmux-paste-1',
      correlationId: 'corr-tmux-paste-1',
      toSession: shellSessionName,
      body: `Line 1\n${'x'.repeat(250)}`,
    };

    mocks.setLoadBufferCode(1);
    const acks2: string[] = [];
    await expect(deliverInboundCollabPayload(longPayload, {
      seenStore: store,
      sendWsAck: (id) => { acks2.push(id); return true; },
    })).rejects.toThrow('tmux load-buffer failed');
    expect(store.has('msg-tmux-paste-1')).toBe(false);
    expect(acks2).toHaveLength(0);
    expect(mocks.execFileCalls.some((c) => c[1] === 'paste-buffer')).toBe(false);

    // Recovery: load-buffer succeeds, paste-buffer starts and then crashes with unknown pane outcome -> Option A keeps claim!
    mocks.setLoadBufferCode(0);
    mocks.setPasteBufferError(new Error('SIGKILL right after paste-buffer'));
    const postPasteOutcome = await deliverInboundCollabPayload(longPayload, {
      seenStore: store,
      sendWsAck: (id) => { acks2.push(id); return true; },
    });
    expect(postPasteOutcome).toBe('delivered');
    expect(store.has('msg-tmux-paste-1')).toBe(true);
    expect(acks2).toEqual(['msg-tmux-paste-1']);
    expect(mocks.execFileCalls.filter((c) => c[1] === 'paste-buffer')).toHaveLength(1);

    // Replay after crash/restart hits deduplicated with ZERO extra paste-buffer calls:
    mocks.setPasteBufferError(null);
    const replay = await deliverInboundCollabPayload(longPayload, {
      seenStore: store,
      sendWsAck: (id) => { acks2.push(id); return true; },
    });
    expect(replay).toBe('deduplicated');
    expect(mocks.execFileCalls.filter((c) => c[1] === 'paste-buffer')).toHaveLength(1);
    store.close();
  });

  it('rolls back SQLite claim when real rustPtyHost.sendInput rejects before writing any frame and delivers once when session becomes alive', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'imcodes-collab-rustpty-real-'));
    tempDirs.push(tempHome);
    process.env.IMCODES_HOME = tempHome;
    const dbPath = join(tempHome, 'collab-rustpty.sqlite');

    const sessionName = `deck_rustpty_real_${Date.now()}`;
    createdSessions.push(sessionName);
    upsertSession({
      name: sessionName,
      projectName: 'codedeck',
      role: 'brain',
      agentType: 'shell',
      runtimeType: 'process',
      state: 'idle',
      projectDir: tempHome,
      restarts: 0,
      restartTimestamps: [],
      terminalBackend: 'rust-pty',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await flushStore();

    const store = new SqliteCollabSeenStore(dbPath);
    const payload: CollabDeliverPayload = {
      messageId: 'msg-rustpty-1',
      correlationId: 'corr-rustpty-1',
      replyToMessageId: null,
      fromServerId: 'srv-src',
      fromServerName: 'src',
      fromSession: 'deck_src_brain',
      fromProject: 'codedeck',
      toServerId: 'srv-tgt',
      toSession: sessionName,
      toProject: 'codedeck',
      body: 'echo rustpty',
      createdAt: 100,
      expiresAt: Date.now() + 60_000,
    };

    // Case 1: Session has no live worker in rustPtyHost -> throws BEFORE onBeforeFirstByte -> rolls back claim, 0 ACK:
    const acks: string[] = [];
    await expect(deliverInboundCollabPayload(payload, {
      seenStore: store,
      sendWsAck: (id) => { acks.push(id); return true; },
    })).rejects.toThrow(`RustPtyHost session not alive: ${sessionName}`);
    expect(store.has('msg-rustpty-1')).toBe(false);
    expect(acks).toHaveLength(0);

    // Case 2: Alive rust-pty session with dead child stdin -> still throws BEFORE onBeforeFirstByte -> rolls back claim:
    const hostInternals = rustPtyHost as unknown as {
      sessions: Map<string, { sessionName: string; ptyId: string; alive: boolean; closing: boolean }>;
      child: { exitCode: number | null; stdin: { destroyed: boolean; writableEnded: boolean; write: ReturnType<typeof vi.fn> } } | null;
    };
    const writtenLines: string[] = [];
    hostInternals.sessions.set(sessionName, {
      sessionName,
      ptyId: 'pty-test-1',
      alive: true,
      closing: false,
    });
    hostInternals.child = {
      exitCode: 1,
      stdin: {
        destroyed: true,
        writableEnded: true,
        write: vi.fn((line: string) => { writtenLines.push(line); return true; }),
      },
    };
    try {
      await expect(deliverInboundCollabPayload(payload, {
        seenStore: store,
        sendWsAck: (id) => { acks.push(id); return true; },
      })).rejects.toThrow('RustPtyHost child process is not running');
      expect(store.has('msg-rustpty-1')).toBe(false);
      expect(acks).toHaveLength(0);
      expect(writtenLines).toHaveLength(0);

      // Case 3: Alive child & stdin recovers -> writes exactly 1 frame and commits claim + ACK:
      hostInternals.child = {
        exitCode: null,
        stdin: {
          destroyed: false,
          writableEnded: false,
          write: vi.fn((line: string) => { writtenLines.push(line); return true; }),
        },
      };
      const delivered = await deliverInboundCollabPayload(payload, {
        seenStore: store,
        sendWsAck: (id) => { acks.push(id); return true; },
      });
      expect(delivered).toBe('delivered');
      expect(store.has('msg-rustpty-1')).toBe(true);
      expect(acks).toEqual(['msg-rustpty-1']);
      expect(writtenLines.length).toBeGreaterThanOrEqual(1);
    } finally {
      hostInternals.sessions.delete(sessionName);
      hostInternals.child = null;
      store.close();
    }
  });

  it('keeps onBeforeFirstByte false on WezTerm pre-spawn ENOENT and sets it true on post-spawn child exit failure', async () => {
    const wezSession = `deck_wez_test_${Date.now()}`;
    registerPane(wezSession, '42');
    try {
      mocks.execFile.mockImplementationOnce((_file: string, _args: readonly string[], optsOrCb?: unknown, maybeCb?: unknown) => {
        const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as ((err: Error | null, res?: { stdout: string; stderr: string }) => void) | undefined;
        queueMicrotask(() => cb?.(null, { stdout: '[]', stderr: '' }));
        return {} as never;
      });
      mocks.execFile.mockImplementationOnce((_file: string, _args: readonly string[], optsOrCb?: unknown, maybeCb?: unknown) => {
        const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as ((err: Error | null, res?: { stdout: string; stderr: string }) => void) | undefined;
        const enoent = Object.assign(new Error('spawn wezterm ENOENT'), {
          code: 'ENOENT',
          errno: -2,
          syscall: 'spawn wezterm',
        });
        queueMicrotask(() => cb?.(enoent));
        return {} as never;
      });

      let writeStarted = false;
      await expect(weztermSendText(wezSession, 'hello', () => { writeStarted = true; })).rejects.toThrow('ENOENT');
      expect(writeStarted).toBe(false);

      mocks.execFile.mockImplementationOnce((_file: string, _args: readonly string[], optsOrCb?: unknown, maybeCb?: unknown) => {
        const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as ((err: Error | null, res?: { stdout: string; stderr: string }) => void) | undefined;
        const childExit = Object.assign(new Error('wezterm send-text exit 1'), {
          code: 1,
          killed: false,
          signal: null,
        });
        queueMicrotask(() => cb?.(childExit));
        return {} as never;
      });

      await expect(weztermSendText(wezSession, 'hello', () => { writeStarted = true; })).rejects.toThrow('exit 1');
      expect(writeStarted).toBe(true);
    } finally {
      unregisterPane(wezSession);
    }
  });
});
