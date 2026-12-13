import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachPipeStdinErrorHandler, isBenignPipeCloseError } from '../../src/util/child-stdin.js';

function writeExecutableScript(path: string, body: string): void {
  writeFileSync(path, body, { encoding: 'utf8', mode: 0o755 });
  chmodSync(path, 0o755);
}

describe.skipIf(process.platform === 'win32')('tmuxPasteBuffer early-exit stdin EPIPE handling', () => {
  const tempDirs: string[] = [];
  const originalPath = process.env.PATH;
  const originalMux = process.env.IMCODES_MUX;

  afterEach(() => {
    vi.resetModules();
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalMux === undefined) delete process.env.IMCODES_MUX;
    else process.env.IMCODES_MUX = originalMux;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves cleanly when load-buffer exits 0 immediately without reading a >128KB payload, and rejects on exit 1', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'imcodes-tmux-epipe-'));
    tempDirs.push(tempRoot);
    const binDir = join(tempRoot, 'bin');
    const tmuxBin = join(binDir, 'tmux');
    mkdirSync(binDir, { recursive: true });

    process.env.IMCODES_MUX = 'tmux';
    process.env.PATH = `${binDir}:${originalPath ?? '/bin:/usr/bin'}`;

    const largePayload = 'x'.repeat(256 * 1024);

    // 1. Fake tmux load-buffer exits 0 immediately without draining stdin -> triggers EPIPE on base
    writeExecutableScript(tmuxBin, `#!/bin/sh
cmd="$1"
if [ "$cmd" = "load-buffer" ]; then
  exit 0
fi
exit 0
`);

    const { tmuxPasteBuffer } = await import('../../src/agent/tmux.js');
    await expect(tmuxPasteBuffer('deck_test_session', largePayload)).resolves.toBeUndefined();

    // 2. Fake tmux load-buffer exits 1 with stderr without draining stdin -> must still reject with code & stderr
    writeExecutableScript(tmuxBin, `#!/bin/sh
cmd="$1"
if [ "$cmd" = "load-buffer" ]; then
  echo "simulated load-buffer failure" >&2
  exit 1
fi
exit 0
`);

    await expect(tmuxPasteBuffer('deck_test_session', largePayload)).rejects.toThrow(
      /tmux load-buffer failed \(code 1\):.*simulated load-buffer failure/s,
    );
  });

  it('weztermSendEnter and weztermSendKey (stdin path) handle early-exiting child cleanly and still reject non-zero exit', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'imcodes-wezterm-epipe-'));
    tempDirs.push(tempRoot);
    const binDir = join(tempRoot, 'bin');
    const weztermBin = join(binDir, 'wezterm');
    mkdirSync(binDir, { recursive: true });

    process.env.PATH = `${binDir}:${originalPath ?? '/bin:/usr/bin'}`;

    writeExecutableScript(weztermBin, `#!/bin/sh
exit 0
`);
    const { registerPane, unregisterPane, weztermSendEnter, weztermSendKey } = await import('../../src/agent/wezterm.js');
    registerPane('deck_wez_epipe', '7');
    try {
      await expect(weztermSendEnter('deck_wez_epipe')).resolves.toBeUndefined();
      await expect(weztermSendKey('deck_wez_epipe', 'C-a')).resolves.toBeUndefined();

      writeExecutableScript(weztermBin, `#!/bin/sh
exit 1
`);
      await expect(weztermSendEnter('deck_wez_epipe')).rejects.toThrow(/exit 1/);
      await expect(weztermSendKey('deck_wez_epipe', 'C-a')).rejects.toThrow(/wezterm send-text exit 1/);
    } finally {
      unregisterPane('deck_wez_epipe');
    }
  });
});

describe('attachPipeStdinErrorHandler', () => {
  it('ignores benign EPIPE/ERR_STREAM_DESTROYED and forwards unexpected non-pipe stdin errors', () => {
    expect(isBenignPipeCloseError(Object.assign(new Error('epipe'), { code: 'EPIPE' }))).toBe(true);
    expect(isBenignPipeCloseError(Object.assign(new Error('destroyed'), { code: 'ERR_STREAM_DESTROYED' }))).toBe(true);
    expect(isBenignPipeCloseError(Object.assign(new Error('io'), { code: 'EIO' }))).toBe(false);

    const fakeStdin = new EventEmitter();
    const unexpected: Error[] = [];
    attachPipeStdinErrorHandler(fakeStdin, (err) => unexpected.push(err));

    fakeStdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    fakeStdin.emit('error', Object.assign(new Error('stream destroyed'), { code: 'ERR_STREAM_DESTROYED' }));
    expect(unexpected).toHaveLength(0);

    const ioErr = Object.assign(new Error('stdin EIO'), { code: 'EIO' });
    fakeStdin.emit('error', ioErr);
    expect(unexpected).toEqual([ioErr]);
  });

  it('rejects tmuxPasteBuffer without hanging on non-EPIPE stdin stream error', async () => {
    vi.resetModules();
    const fakeProc = new EventEmitter() as EventEmitter & {
      stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
    };
    fakeProc.stderr = new EventEmitter();
    fakeProc.kill = vi.fn();
    const stdin = new EventEmitter() as EventEmitter & {
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    stdin.write = vi.fn(() => {
      queueMicrotask(() => {
        stdin.emit('error', Object.assign(new Error('stdin EIO'), { code: 'EIO' }));
      });
      return true;
    });
    stdin.end = vi.fn();
    fakeProc.stdin = stdin;

    vi.doMock('child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof import('child_process')>();
      return {
        ...actual,
        execFileSync: vi.fn((cmd: string, args?: readonly string[]) => {
          if (cmd === 'which' && args?.[0] === 'tmux') return '/usr/bin/tmux';
          return '';
        }),
        spawn: vi.fn(() => fakeProc),
      };
    });
    const origMux = process.env.IMCODES_MUX;
    process.env.IMCODES_MUX = 'tmux';
    try {
      const { tmuxPasteBuffer } = await import('../../src/agent/tmux.js');
      await expect(tmuxPasteBuffer('deck_test_eio', 'hello')).rejects.toThrow('stdin EIO');
      expect(fakeProc.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock('child_process');
      vi.resetModules();
      if (origMux === undefined) delete process.env.IMCODES_MUX;
      else process.env.IMCODES_MUX = origMux;
    }
  });
});
