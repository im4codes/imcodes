import { describe, expect, it, vi } from 'vitest';
import {
  LINUX_AGENT_CHILD_OOM_SCORE_ADJ,
  LINUX_EXEC_CHILD_OOM_SCORE_ADJ,
  LINUX_PTY_SHELL_OOM_SCORE_ADJ,
  raiseLinuxChildOomScoreAdj,
  raiseLinuxChildOomScoreAdjForChild,
} from '../../src/util/linux-oom-score.js';

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

describe('linux-oom-score', () => {
  it('defines the monotonic Linux OOM priority hierarchy', () => {
    expect(LINUX_PTY_SHELL_OOM_SCORE_ADJ).toBe(400);
    expect(LINUX_AGENT_CHILD_OOM_SCORE_ADJ).toBe(700);
    expect(LINUX_EXEC_CHILD_OOM_SCORE_ADJ).toBe(800);
    expect(0).toBeLessThan(LINUX_PTY_SHELL_OOM_SCORE_ADJ);
    expect(LINUX_PTY_SHELL_OOM_SCORE_ADJ).toBeLessThan(LINUX_AGENT_CHILD_OOM_SCORE_ADJ);
    expect(LINUX_AGENT_CHILD_OOM_SCORE_ADJ).toBeLessThan(LINUX_EXEC_CHILD_OOM_SCORE_ADJ);
    expect(LINUX_EXEC_CHILD_OOM_SCORE_ADJ).toBeLessThanOrEqual(1000);
  });

  it('raises /proc/<pid>/oom_score_adj monotonically on Linux from lower scores', () => {
    for (const current of ['-100', '0', '200\n', '600\n']) {
      const readFileSync = vi.fn(() => current);
      const writeFileSync = vi.fn();
      const res = raiseLinuxChildOomScoreAdj(4242, undefined, {
        platform: 'linux',
        readFileSync,
        writeFileSync,
      });
      expect(res).toEqual({ ok: true, changed: true, score: 700 });
      expect(readFileSync).toHaveBeenCalledWith('/proc/4242/oom_score_adj', 'utf8');
      expect(writeFileSync).toHaveBeenCalledWith('/proc/4242/oom_score_adj', '700\n', 'utf8');
    }
  });

  it('never attempts to lower when current oom_score_adj is already >= target', () => {
    for (const current of ['700\n', '800\n', '1000\n']) {
      const readFileSync = vi.fn(() => current);
      const writeFileSync = vi.fn();
      const res = raiseLinuxChildOomScoreAdj(99, 700, {
        platform: 'linux',
        readFileSync,
        writeFileSync,
      });
      expect(res).toEqual({ ok: true, changed: false, score: Number.parseInt(current.trim(), 10) });
      expect(writeFileSync).not.toHaveBeenCalled();
    }
  });

  it('fails open on procfs read and write errors without throwing', () => {
    for (const code of ['ENOENT', 'ESRCH', 'EACCES', 'EPERM', 'EROFS']) {
      const readErr = raiseLinuxChildOomScoreAdj(123, 700, {
        platform: 'linux',
        readFileSync: () => { throw errno(code); },
        writeFileSync: vi.fn(),
      });
      expect(readErr).toEqual({ ok: false, reason: 'fs_error', code });

      const writeErr = raiseLinuxChildOomScoreAdj(123, 700, {
        platform: 'linux',
        readFileSync: () => '200\n',
        writeFileSync: () => { throw errno(code); },
      });
      expect(writeErr).toEqual({ ok: false, reason: 'fs_error', code });
    }
  });

  it('fails open without writing when /proc/<pid>/oom_score_adj content is unparseable or out of range', () => {
    for (const bad of ['', '   ', 'abc', '700 foo', '1500', '-1500']) {
      const writeFileSync = vi.fn();
      const res = raiseLinuxChildOomScoreAdj(123, 700, {
        platform: 'linux',
        readFileSync: () => bad,
        writeFileSync,
      });
      expect(res).toEqual({ ok: false, reason: 'unparseable' });
      expect(writeFileSync).not.toHaveBeenCalled();
    }
  });

  it('is a pure no-op on non-Linux platforms', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const readFileSync = vi.fn();
      const writeFileSync = vi.fn();
      expect(raiseLinuxChildOomScoreAdj(123, 700, { platform, readFileSync, writeFileSync }))
        .toEqual({ ok: false, reason: 'unsupported_platform' });
      expect(raiseLinuxChildOomScoreAdjForChild(
        { pid: 123, exitCode: null, signalCode: null },
        700,
        { platform, readFileSync, writeFileSync },
      )).toEqual({ ok: false, reason: 'unsupported_platform' });
      expect(readFileSync).not.toHaveBeenCalled();
      expect(writeFileSync).not.toHaveBeenCalled();
    }
  });

  it('rejects invalid PIDs, invalid scores, and exited ChildProcess instances without fs access', () => {
    const readFileSync = vi.fn();
    const writeFileSync = vi.fn();
    for (const badPid of [undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(raiseLinuxChildOomScoreAdj(badPid, 700, { platform: 'linux', readFileSync, writeFileSync }))
        .toEqual({ ok: false, reason: 'invalid_pid' });
    }
    for (const badScore of [-1, 1001, 1.5, Number.NaN]) {
      expect(raiseLinuxChildOomScoreAdj(10, badScore, { platform: 'linux', readFileSync, writeFileSync }))
        .toEqual({ ok: false, reason: 'invalid_score' });
    }
    expect(raiseLinuxChildOomScoreAdjForChild(null, 700, { platform: 'linux', readFileSync, writeFileSync }))
      .toEqual({ ok: false, reason: 'exited' });
    expect(raiseLinuxChildOomScoreAdjForChild(
      { pid: 10, exitCode: 0, signalCode: null },
      700,
      { platform: 'linux', readFileSync, writeFileSync },
    )).toEqual({ ok: false, reason: 'exited' });
    expect(raiseLinuxChildOomScoreAdjForChild(
      { pid: 10, exitCode: null, signalCode: 'SIGTERM' },
      700,
      { platform: 'linux', readFileSync, writeFileSync },
    )).toEqual({ ok: false, reason: 'exited' });
    expect(readFileSync).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it('adjusts live ChildProcess PIDs on Linux via raiseLinuxChildOomScoreAdjForChild', () => {
    const readFileSync = vi.fn(() => '200\n');
    const writeFileSync = vi.fn();
    const res = raiseLinuxChildOomScoreAdjForChild(
      { pid: 7777, exitCode: null, signalCode: null },
      undefined,
      { platform: 'linux', readFileSync, writeFileSync },
    );
    expect(res).toEqual({ ok: true, changed: true, score: 700 });
    expect(writeFileSync).toHaveBeenCalledWith('/proc/7777/oom_score_adj', '700\n', 'utf8');
  });
});
