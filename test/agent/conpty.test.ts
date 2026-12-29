import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const normalizeSlashes = (value: string) => value.replace(/\\/g, '/');
const isNativeWindows = process.platform === 'win32';

// conptyNewSession resolves cmd.exe via COMSPEC / SystemRoot — match any path ending in cmd.exe
const CMD_EXE = expect.stringMatching(/cmd\.exe$/i);

// ── Mock node-pty ──────────────────────────────────────────────────────────────

interface MockPty {
  pid: number;
  write: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  onData: ReturnType<typeof vi.fn>;
  onExit: ReturnType<typeof vi.fn>;
  _dataListeners: ((data: string) => void)[];
  _exitListeners: ((e: { exitCode: number }) => void)[];
  /** Simulate PTY output */
  _emit(data: string): void;
  /** Simulate PTY exit */
  _exit(exitCode: number): void;
}

function createMockPty(pid = 1234): MockPty {
  const pty: MockPty = {
    pid,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn(),
    _dataListeners: [],
    _exitListeners: [],
    _emit(data: string) {
      for (const cb of this._dataListeners) cb(data);
    },
    _exit(exitCode: number) {
      for (const cb of this._exitListeners) cb({ exitCode });
    },
  };
  pty.onData.mockImplementation((cb: (data: string) => void) => { pty._dataListeners.push(cb); });
  pty.onExit.mockImplementation((cb: (e: { exitCode: number }) => void) => { pty._exitListeners.push(cb); });
  return pty;
}

let mockPty: MockPty;
let spawnMock: ReturnType<typeof vi.fn>;

// Mock node-pty before importing conpty
vi.mock('node-pty', () => {
  return {
    spawn: (...args: unknown[]) => spawnMock(...args),
  };
});

// Mock child_process.execFile for taskkill
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: vi.fn((_file: string, _args: string[], _options: unknown, callback: (error: Error | null) => void) => callback(null)),
  };
});

import { execFile } from 'child_process';
const execFileMock = vi.mocked(execFile);

// ── Import conpty module ───────────────────────────────────────────────────────

let conpty: typeof import('../../src/agent/conpty.js');

beforeEach(async () => {
  vi.clearAllMocks();
  mockPty = createMockPty();
  spawnMock = vi.fn().mockReturnValue(mockPty);
  conpty = await import('../../src/agent/conpty.js');
});

afterEach(async () => {
  // Clean up all sessions
  for (const name of conpty.conptyListSessions()) {
    try { await conpty.conptyKillSession(name); } catch { /* ignore */ }
  }
});

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('conpty backend', () => {
  // ── Session lifecycle ──────────────────────────────────────────────────────

  describe('conptyNewSession', () => {
    it('spawns a PTY via node-pty with correct args', async () => {
      await conpty.conptyNewSession('test-session', 'echo hello', {
        cwd: '/tmp',
        env: { FOO: 'bar' },
        cols: 120,
        rows: 40,
      });

      expect(spawnMock).toHaveBeenCalledWith(CMD_EXE, ['/c', 'echo hello'], expect.objectContaining({
        cols: 120,
        rows: 40,
        useConpty: true,
      }));
      expect(spawnMock.mock.calls[0][2].env).toEqual(expect.objectContaining({ FOO: 'bar' }));
      expect(normalizeSlashes(spawnMock.mock.calls[0][2].cwd)).toBe('/tmp');
      expect(conpty.conptySessionExists('test-session')).toBe(true);
    });

    it('strips redundant cd /d prefix from command', async () => {
      await conpty.conptyNewSession('cd-strip', 'cd /d "C:\\Users\\admin" && claude --resume abc', {
        cwd: 'C:\\Users\\admin',
      });

      expect(spawnMock).toHaveBeenCalledWith(CMD_EXE, ['/c', 'claude --resume abc'], expect.objectContaining({
        cwd: expect.any(String),
      }));
    });

    it('strips cd prefix without /d flag', async () => {
      await conpty.conptyNewSession('cd-strip2', 'cd "C:\\path" && some-cmd', {
        cwd: 'C:\\path',
      });

      expect(spawnMock).toHaveBeenCalledWith(CMD_EXE, ['/c', 'some-cmd'], expect.objectContaining({
        cwd: expect.any(String),
      }));
    });

    it('uses default cols=200, rows=50 when not specified', async () => {
      await conpty.conptyNewSession('test-defaults', 'cmd');

      expect(spawnMock).toHaveBeenCalledWith(CMD_EXE, ['/c', 'cmd'], expect.objectContaining({
        cols: 200,
        rows: 50,
      }));
    });

    it('merges opts.env with process.env', async () => {
      await conpty.conptyNewSession('test-env', 'cmd', {
        env: { CUSTOM_VAR: '1' },
      });

      const call = spawnMock.mock.calls[0];
      const envArg = call[2].env;
      expect(envArg).toHaveProperty('CUSTOM_VAR', '1');
      // process.env should also be present
      expect(envArg).toHaveProperty('PATH');
    });

    it('registers onData and onExit listeners', async () => {
      await conpty.conptyNewSession('test-listeners', 'cmd');

      expect(mockPty.onData).toHaveBeenCalledTimes(1);
      expect(mockPty.onExit).toHaveBeenCalledTimes(1);
    });

    it('always uses cmd.exe /c wrapper for all commands', async () => {
      await conpty.conptyNewSession('win-compound', 'claude --dangerously-skip-permissions -c || claude --dangerously-skip-permissions', {
        cwd: '/repo',
      });

      expect(spawnMock).toHaveBeenCalledWith(CMD_EXE, ['/c', 'claude --dangerously-skip-permissions -c || claude --dangerously-skip-permissions'], expect.objectContaining({
        cwd: expect.any(String),
      }));
    });

    it('wraps bare commands with cmd.exe /c', async () => {
      await conpty.conptyNewSession('win-codex', 'codex --help', { cwd: '/repo' });

      expect(spawnMock).toHaveBeenCalledWith(CMD_EXE, ['/c', 'codex --help'], expect.objectContaining({
        cwd: expect.any(String),
      }));
    });

    // ── Windows cmd.exe path resolution (regression for "File not found" on restricted launch) ──

    it('uses COMSPEC absolute path on Windows instead of bare cmd.exe', async () => {
      const origPlatform = process.platform;
      const origComspec = process.env.COMSPEC;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env.COMSPEC = 'C:\\Windows\\system32\\cmd.exe';

      try {
        await conpty.conptyNewSession('comspec-test', 'claude --help', { cwd: 'C:/Users/admin' });
        const spawnedExe = spawnMock.mock.calls.at(-1)?.[0] as string;
        expect(spawnedExe).toBe('C:\\Windows\\system32\\cmd.exe');
        // Must NOT use the bare name that fails in restricted environments
        expect(spawnedExe).not.toBe('cmd.exe');
      } finally {
        Object.defineProperty(process, 'platform', { value: origPlatform });
        if (origComspec === undefined) delete process.env.COMSPEC;
        else process.env.COMSPEC = origComspec;
      }
    });

    it('falls back to SystemRoot\\system32\\cmd.exe when COMSPEC is unset on Windows', async () => {
      const origPlatform = process.platform;
      const origComspec = process.env.COMSPEC;
      const origSystemRoot = process.env.SystemRoot;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      delete process.env.COMSPEC;
      process.env.SystemRoot = 'C:\\Windows';

      try {
        await conpty.conptyNewSession('fallback-cmd', 'echo hi', { cwd: 'C:/tmp' });
        const spawnedExe = spawnMock.mock.calls.at(-1)?.[0] as string;
        expect(spawnedExe).toBe('C:\\Windows\\system32\\cmd.exe');
      } finally {
        Object.defineProperty(process, 'platform', { value: origPlatform });
        if (origComspec === undefined) delete process.env.COMSPEC;
        else process.env.COMSPEC = origComspec;
        if (origSystemRoot === undefined) delete process.env.SystemRoot;
        else process.env.SystemRoot = origSystemRoot;
      }
    });

    it('normalizes backslash CWD to forward slashes on Windows (avoids node-pty error 267)', async () => {
      const origPlatform = process.platform;
      const origComspec = process.env.COMSPEC;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env.COMSPEC = 'C:\\Windows\\system32\\cmd.exe';

      try {
        await conpty.conptyNewSession('cwd-slash', 'claude', { cwd: 'C:\\Users\\admin\\project' });
        const spawnedCwd = spawnMock.mock.calls.at(-1)?.[2]?.cwd as string;
        // Backslashes must be converted to forward slashes
        expect(spawnedCwd).toBe('C:/Users/admin/project');
        expect(spawnedCwd).not.toContain('\\');
      } finally {
        Object.defineProperty(process, 'platform', { value: origPlatform });
        if (origComspec === undefined) delete process.env.COMSPEC;
        else process.env.COMSPEC = origComspec;
      }
    });

    it('orders APPDATA\\npm BEFORE standalone daemon-runtime bin dirs on Windows ConPTY PATH', async () => {
      const fs = await import('node:fs');
      const os = await import('node:os');
      const path = await import('node:path');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'imcodes-conpty-winpath-'));
      const bundleDir = path.join(root, 'daemon-runtime');
      const npmBinDir = path.join(bundleDir, 'node_modules', 'npm', 'bin');
      fs.mkdirSync(npmBinDir, { recursive: true });
      fs.mkdirSync(path.join(bundleDir, 'package', 'dist', 'src'), { recursive: true });
      fs.writeFileSync(path.join(bundleDir, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: '1.0.0' }));
      fs.writeFileSync(path.join(bundleDir, 'package', 'dist', 'src', 'index.js'), 'export {};\n');
      const fakeNode = path.join(bundleDir, 'node.exe');
      fs.writeFileSync(fakeNode, 'fake');
      fs.writeFileSync(path.join(bundleDir, 'npx.cmd'), '@ECHO off\r\n');
      fs.writeFileSync(path.join(npmBinDir, 'npm-cli.js'), '// npm');
      fs.writeFileSync(path.join(npmBinDir, 'npx-cli.js'), '// npx');

      const origPlatform = process.platform;
      const origMux = process.env.IMCODES_MUX;
      const origAppData = process.env.APPDATA;
      const origNodeBin = process.env.IMCODES_NODE_BIN;
      const origPath = process.env.PATH;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env.IMCODES_MUX = 'conpty';
      process.env.APPDATA = 'C:\\Users\\k\\AppData\\Roaming';
      process.env.IMCODES_NODE_BIN = fakeNode;
      process.env.PATH = `${bundleDir};C:\\Windows\\System32`;

      try {
        await conpty.conptyNewSession('win-appdata-order', 'cmd');
        const spawnedEnv = spawnMock.mock.calls.at(-1)?.[2]?.env as Record<string, string>;
        const pathKeys = Object.keys(spawnedEnv).filter((k) => k.toUpperCase() === 'PATH');
        expect(pathKeys).toHaveLength(1);
        const entries = spawnedEnv[pathKeys[0]!].split(';');
        const idxSys = entries.indexOf('C:\\Windows\\System32');
        const idxNpm = entries.indexOf('C:\\Users\\k\\AppData\\Roaming\\npm');
        const idxBundle = entries.indexOf(bundleDir);
        expect(idxSys).toBeGreaterThanOrEqual(0);
        expect(idxNpm).toBeGreaterThan(idxSys);
        expect(idxBundle).toBeGreaterThan(idxNpm);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        Object.defineProperty(process, 'platform', { value: origPlatform });
        if (origMux === undefined) delete process.env.IMCODES_MUX;
        else process.env.IMCODES_MUX = origMux;
        if (origAppData === undefined) delete process.env.APPDATA;
        else process.env.APPDATA = origAppData;
        if (origNodeBin === undefined) delete process.env.IMCODES_NODE_BIN;
        else process.env.IMCODES_NODE_BIN = origNodeBin;
        if (origPath === undefined) delete process.env.PATH;
        else process.env.PATH = origPath;
      }
    });

    it('keeps isolated vc-crt strictly last AFTER APPDATA\\npm, daemon-runtime, and nodeDir on Windows ConPTY PATH', async () => {
      const fs = await import('node:fs');
      const os = await import('node:os');
      const path = await import('node:path');
      const { WINDOWS_CRT_DLL_FILENAMES, WINDOWS_CRT_SUBDIR } = await import('../../shared/windows-crt-dlls.js');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'imcodes-conpty-wincrt-'));
      const winRoot = path.join(root, 'Windows');
      const sys32 = path.join(winRoot, 'System32');
      const bundleDir = path.join(root, 'daemon-runtime');
      const npmBinDir = path.join(bundleDir, 'node_modules', 'npm', 'bin');
      const crtDir = path.join(bundleDir, WINDOWS_CRT_SUBDIR);
      fs.mkdirSync(sys32, { recursive: true });
      fs.mkdirSync(npmBinDir, { recursive: true });
      fs.mkdirSync(crtDir, { recursive: true });
      fs.mkdirSync(path.join(bundleDir, 'package', 'dist', 'src'), { recursive: true });
      fs.writeFileSync(path.join(bundleDir, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: '1.0.0' }));
      fs.writeFileSync(path.join(bundleDir, 'package', 'dist', 'src', 'index.js'), 'export {};\n');
      const fakeNode = path.join(bundleDir, 'node.exe');
      fs.writeFileSync(fakeNode, 'fake');
      fs.writeFileSync(path.join(bundleDir, 'npx.cmd'), '@ECHO off\r\n');
      fs.writeFileSync(path.join(npmBinDir, 'npm-cli.js'), '// npm');
      fs.writeFileSync(path.join(npmBinDir, 'npx-cli.js'), '// npx');
      for (const dll of WINDOWS_CRT_DLL_FILENAMES) {
        fs.writeFileSync(path.join(crtDir, dll), `crt:${dll}`);
      }

      const origPlatform = process.platform;
      const origMux = process.env.IMCODES_MUX;
      const origAppData = process.env.APPDATA;
      const origNodeBin = process.env.IMCODES_NODE_BIN;
      const origSysRoot = process.env.SystemRoot;
      const origPath = process.env.PATH;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env.IMCODES_MUX = 'conpty';
      process.env.APPDATA = 'C:\\Users\\k\\AppData\\Roaming';
      process.env.IMCODES_NODE_BIN = fakeNode;
      process.env.SystemRoot = winRoot;
      process.env.PATH = `${crtDir}/;${bundleDir};C:\\Windows\\System32`;

      try {
        await conpty.conptyNewSession('win-crt-last', 'cmd');
        const spawnedEnv = spawnMock.mock.calls.at(-1)?.[2]?.env as Record<string, string>;
        const pathKeys = Object.keys(spawnedEnv).filter((k) => k.toUpperCase() === 'PATH');
        expect(pathKeys).toHaveLength(1);
        const entries = spawnedEnv[pathKeys[0]!].split(';');
        const norm = (s: string) => s.replace(/[\\/]+$/, '').toLowerCase();
        const crtMatches = entries.filter((e) => norm(e) === norm(crtDir));
        expect(crtMatches).toHaveLength(1);
        expect(entries.at(-1)).toBe(crtDir);
        const idxNpm = entries.indexOf('C:\\Users\\k\\AppData\\Roaming\\npm');
        const idxBundle = entries.indexOf(bundleDir);
        const idxNodeDir = entries.indexOf(path.dirname(process.execPath));
        expect(idxNpm).toBeGreaterThanOrEqual(0);
        expect(idxBundle).toBeGreaterThan(idxNpm);
        expect(idxNodeDir).toBeGreaterThan(idxBundle);
        expect(entries.indexOf(crtDir)).toBeGreaterThan(idxNodeDir);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        Object.defineProperty(process, 'platform', { value: origPlatform });
        if (origMux === undefined) delete process.env.IMCODES_MUX;
        else process.env.IMCODES_MUX = origMux;
        if (origAppData === undefined) delete process.env.APPDATA;
        else process.env.APPDATA = origAppData;
        if (origNodeBin === undefined) delete process.env.IMCODES_NODE_BIN;
        else process.env.IMCODES_NODE_BIN = origNodeBin;
        if (origSysRoot === undefined) delete process.env.SystemRoot;
        else process.env.SystemRoot = origSysRoot;
        if (origPath === undefined) delete process.env.PATH;
        else process.env.PATH = origPath;
      }
    });
  });

  describe('conptySessionExists / conptyListSessions', () => {
    it('returns false for non-existent session', () => {
      expect(conpty.conptySessionExists('nope')).toBe(false);
    });

    it('lists all active sessions', async () => {
      await conpty.conptyNewSession('s1', 'cmd');
      mockPty = createMockPty(5678);
      spawnMock.mockReturnValue(mockPty);
      await conpty.conptyNewSession('s2', 'cmd');

      const sessions = conpty.conptyListSessions();
      expect(sessions).toContain('s1');
      expect(sessions).toContain('s2');
      expect(sessions).toHaveLength(2);
    });
  });

  describe('conptyKillSession', () => {
    it('removes session from map', async () => {
      await conpty.conptyNewSession('kill-me', 'cmd');
      expect(conpty.conptySessionExists('kill-me')).toBe(true);

      await conpty.conptyKillSession('kill-me');
      expect(conpty.conptySessionExists('kill-me')).toBe(false);
    });

    it('calls pty.kill()', async () => {
      await conpty.conptyNewSession('kill-test', 'cmd');
      await conpty.conptyKillSession('kill-test');

      expect(mockPty.kill).toHaveBeenCalled();
    });

    it('is a no-op for non-existent sessions', async () => {
      // Should not throw
      await conpty.conptyKillSession('doesnt-exist');
    });

    it('calls taskkill on Windows', async () => {
      const origPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });

      await conpty.conptyNewSession('win-kill', 'cmd');
      await conpty.conptyKillSession('win-kill');

      expect(execFileMock).toHaveBeenCalledWith('taskkill.exe', ['/F', '/T', '/PID', String(mockPty.pid)], expect.objectContaining({ windowsHide: true, timeout: 2_000 }), expect.any(Function));

      Object.defineProperty(process, 'platform', { value: origPlatform });
    });
  });

  // ── I/O ────────────────────────────────────────────────────────────────────

  describe('conptySendText', () => {
    it('writes text directly to PTY', async () => {
      await conpty.conptyNewSession('io-test', 'cmd');
      conpty.conptySendText('io-test', 'hello world');

      expect(mockPty.write).toHaveBeenCalledWith('hello world');
    });

    it('is a no-op for non-existent session', () => {
      conpty.conptySendText('nope', 'data');
      // Should not throw
    });
  });

  describe('conptySendEnter', () => {
    it('sends carriage return', async () => {
      await conpty.conptyNewSession('enter-test', 'cmd');
      conpty.conptySendEnter('enter-test');

      expect(mockPty.write).toHaveBeenCalledWith('\r');
    });
  });

  describe('conptySendKey', () => {
    it('maps tmux key names to escape sequences', async () => {
      await conpty.conptyNewSession('key-test', 'cmd');

      conpty.conptySendKey('key-test', 'Up');
      expect(mockPty.write).toHaveBeenCalledWith('\x1b[A');

      conpty.conptySendKey('key-test', 'Down');
      expect(mockPty.write).toHaveBeenCalledWith('\x1b[B');

      conpty.conptySendKey('key-test', 'Enter');
      expect(mockPty.write).toHaveBeenCalledWith('\r');
    });

    it('handles C-<letter> ctrl sequences', async () => {
      await conpty.conptyNewSession('ctrl-test', 'cmd');

      conpty.conptySendKey('ctrl-test', 'C-c');
      expect(mockPty.write).toHaveBeenCalledWith('\x03');

      conpty.conptySendKey('ctrl-test', 'C-d');
      expect(mockPty.write).toHaveBeenCalledWith('\x04');
    });

    it('falls back to writing key string directly for unknown keys', async () => {
      await conpty.conptyNewSession('fallback-test', 'cmd');

      conpty.conptySendKey('fallback-test', 'x');
      expect(mockPty.write).toHaveBeenCalledWith('x');
    });
  });

  // ── Ring buffer / capture ──────────────────────────────────────────────────

  describe('conptyCapturePane', () => {
    it('returns empty array for non-existent session', () => {
      expect(conpty.conptyCapturePane('nope')).toEqual([]);
    });

    it('captures complete lines from PTY output', async () => {
      await conpty.conptyNewSession('cap-test', 'cmd');

      mockPty._emit('line1\nline2\nline3\n');
      const lines = conpty.conptyCapturePane('cap-test', 10);
      expect(lines).toEqual(['line1', 'line2', 'line3']);
    });

    it('handles partial lines (no trailing newline)', async () => {
      await conpty.conptyNewSession('partial-test', 'cmd');

      mockPty._emit('complete\npartial');
      let lines = conpty.conptyCapturePane('partial-test', 10);
      expect(lines).toEqual(['complete']);

      // Complete the partial line
      mockPty._emit(' line\n');
      lines = conpty.conptyCapturePane('partial-test', 10);
      expect(lines).toEqual(['complete', 'partial line']);
    });

    it('returns last N lines', async () => {
      await conpty.conptyNewSession('lastn-test', 'cmd');

      mockPty._emit('a\nb\nc\nd\ne\n');
      const lines = conpty.conptyCapturePane('lastn-test', 3);
      expect(lines).toEqual(['c', 'd', 'e']);
    });

    it('caps ring buffer at 500 lines', async () => {
      await conpty.conptyNewSession('overflow-test', 'cmd');

      // Emit 600 lines
      const bigOutput = Array.from({ length: 600 }, (_, i) => `line${i}`).join('\n') + '\n';
      mockPty._emit(bigOutput);

      const all = conpty.conptyCapturePane('overflow-test', 600);
      expect(all).toHaveLength(500);
      // Should have lines 100-599 (oldest 100 dropped)
      expect(all[0]).toBe('line100');
      expect(all[499]).toBe('line599');
    });

    it('defaults to last 50 lines', async () => {
      await conpty.conptyNewSession('default-test', 'cmd');

      const output = Array.from({ length: 100 }, (_, i) => `line${i}`).join('\n') + '\n';
      mockPty._emit(output);

      const lines = conpty.conptyCapturePane('default-test');
      expect(lines).toHaveLength(50);
      expect(lines[0]).toBe('line50');
    });
  });

  // ── Streaming / subscribe ──────────────────────────────────────────────────

  describe('conptySubscribe', () => {
    it('receives PTY output via callback', async () => {
      await conpty.conptyNewSession('sub-test', 'cmd');

      const received: string[] = [];
      conpty.conptySubscribe('sub-test', (data) => received.push(data));

      mockPty._emit('hello');
      mockPty._emit('world');

      expect(received).toEqual(['hello', 'world']);
    });

    it('supports multiple subscribers', async () => {
      await conpty.conptyNewSession('multi-sub', 'cmd');

      const sub1: string[] = [];
      const sub2: string[] = [];
      conpty.conptySubscribe('multi-sub', (data) => sub1.push(data));
      conpty.conptySubscribe('multi-sub', (data) => sub2.push(data));

      mockPty._emit('data');

      expect(sub1).toEqual(['data']);
      expect(sub2).toEqual(['data']);
    });

    it('returns unsubscribe function', async () => {
      await conpty.conptyNewSession('unsub-test', 'cmd');

      const received: string[] = [];
      const unsub = conpty.conptySubscribe('unsub-test', (data) => received.push(data));

      mockPty._emit('before');
      unsub();
      mockPty._emit('after');

      expect(received).toEqual(['before']);
    });

    it('returns no-op unsubscribe for non-existent session', () => {
      const unsub = conpty.conptySubscribe('nope', () => {});
      unsub(); // Should not throw
    });

    it('isolates subscriber errors', async () => {
      await conpty.conptyNewSession('error-sub', 'cmd');

      const good: string[] = [];
      conpty.conptySubscribe('error-sub', () => { throw new Error('boom'); });
      conpty.conptySubscribe('error-sub', (data) => good.push(data));

      mockPty._emit('data');
      expect(good).toEqual(['data']); // Second subscriber still works
    });
  });

  // ── Liveness ───────────────────────────────────────────────────────────────

  describe('conptyIsPaneAlive', () => {
    it('returns true for running session', async () => {
      await conpty.conptyNewSession('alive-test', 'cmd');
      expect(conpty.conptyIsPaneAlive('alive-test')).toBe(true);
    });

    it('returns false after onExit fires', async () => {
      await conpty.conptyNewSession('exit-test', 'cmd');

      mockPty._exit(0);
      expect(conpty.conptyIsPaneAlive('exit-test')).toBe(false);
    });

    it('returns false for non-existent session', () => {
      expect(conpty.conptyIsPaneAlive('nope')).toBe(false);
    });
  });

  // ── Resize ─────────────────────────────────────────────────────────────────

  describe('conptyResize', () => {
    it('calls pty.resize and updates cached size', async () => {
      await conpty.conptyNewSession('resize-test', 'cmd', { cols: 80, rows: 24 });

      conpty.conptyResize('resize-test', 160, 48);

      expect(mockPty.resize).toHaveBeenCalledWith(160, 48);
      expect(conpty.conptyGetPaneSize('resize-test')).toEqual({ cols: 160, rows: 48 });
    });
  });

  describe('conptyGetPaneSize', () => {
    it('returns cached dimensions from spawn', async () => {
      await conpty.conptyNewSession('size-test', 'cmd', { cols: 100, rows: 30 });
      expect(conpty.conptyGetPaneSize('size-test')).toEqual({ cols: 100, rows: 30 });
    });

    it('returns default 200x50 for non-existent session', () => {
      expect(conpty.conptyGetPaneSize('nope')).toEqual({ cols: 200, rows: 50 });
    });
  });

  // ── Introspection ──────────────────────────────────────────────────────────

  describe('conptyGetPid', () => {
    it('returns the PTY process PID', async () => {
      await conpty.conptyNewSession('pid-test', 'cmd');
      expect(conpty.conptyGetPid('pid-test')).toBe(1234);
    });

    it('throws for non-existent session', () => {
      expect(() => conpty.conptyGetPid('nope')).toThrow('ConPTY session not found');
    });
  });

  describe('conptyGetPaneCwd', () => {
    it('returns cached spawn CWD', async () => {
      await conpty.conptyNewSession('cwd-test', 'cmd', { cwd: '/home/user/project' });
      expect(normalizeSlashes(conpty.conptyGetPaneCwd('cwd-test'))).toBe('/home/user/project');
    });

    it('returns empty string for non-existent session', () => {
      expect(conpty.conptyGetPaneCwd('nope')).toBe('');
    });
  });

  describe('conptyGetPanePids', () => {
    it('returns single-element array with PTY PID as string', async () => {
      await conpty.conptyNewSession('pids-test', 'cmd');
      expect(conpty.conptyGetPanePids('pids-test')).toEqual(['1234']);
    });

    it('returns empty array for non-existent session', () => {
      expect(conpty.conptyGetPanePids('nope')).toEqual([]);
    });
  });

  // ── Respawn ────────────────────────────────────────────────────────────────

  describe('conptyRespawnPane', () => {
    it('kills old session and creates new one with same name', async () => {
      await conpty.conptyNewSession('respawn-test', 'old-cmd', { cwd: '/old/path' });
      expect(conpty.conptySessionExists('respawn-test')).toBe(true);

      const newMockPty = createMockPty(9999);
      spawnMock.mockReturnValue(newMockPty);

      await conpty.conptyRespawnPane('respawn-test', 'new-cmd');

      expect(conpty.conptySessionExists('respawn-test')).toBe(true);
      // Should have spawned with new command but preserved CWD
      expect(spawnMock).toHaveBeenLastCalledWith(CMD_EXE, ['/c', 'new-cmd'], expect.objectContaining({
        cwd: expect.any(String),
      }));
      expect(normalizeSlashes(spawnMock.mock.calls.at(-1)?.[2]?.cwd ?? '')).toBe('/old/path');
    });

    it('old PTY is killed before new one is spawned', async () => {
      await conpty.conptyNewSession('respawn-order', 'cmd');

      const newMock = createMockPty(5555);
      spawnMock.mockReturnValue(newMock);

      await conpty.conptyRespawnPane('respawn-order', 'new-cmd');

      expect(mockPty.kill).toHaveBeenCalled();
    });

    it('passes env to new session when opts.env is provided', async () => {
      await conpty.conptyNewSession('respawn-env', 'old-cmd', { cwd: '/my/dir' });

      const newMock = createMockPty(7777);
      spawnMock.mockReturnValue(newMock);

      await conpty.conptyRespawnPane('respawn-env', 'new-cmd', {
        env: { IMCODES_SESSION: 'deck_proj_brain', CUSTOM: 'value' },
      });

      // Env vars should arrive via spawn opts.env, NOT prepended as `export` shell syntax
      const spawnEnv = spawnMock.mock.calls.at(-1)?.[2]?.env as Record<string, string>;
      expect(spawnEnv).toHaveProperty('IMCODES_SESSION', 'deck_proj_brain');
      expect(spawnEnv).toHaveProperty('CUSTOM', 'value');

      // Command must NOT contain POSIX `export` syntax (would fail on cmd.exe)
      const spawnCmd = spawnMock.mock.calls.at(-1)?.[1] as string[];
      expect(spawnCmd.join(' ')).not.toContain('export IMCODES_SESSION');
      expect(spawnCmd.join(' ')).not.toContain('export CUSTOM');
    });

    it('spawns without env when opts.env is omitted', async () => {
      await conpty.conptyNewSession('respawn-no-env', 'old-cmd', { cwd: '/path' });

      const newMock = createMockPty(8888);
      spawnMock.mockReturnValue(newMock);

      await conpty.conptyRespawnPane('respawn-no-env', 'bare-cmd');

      // Should not throw, session should be live
      expect(conpty.conptySessionExists('respawn-no-env')).toBe(true);
    });

    it('env vars are visible in the spawned process environment', async () => {
      await conpty.conptyNewSession('respawn-env-merge', 'old-cmd', { cwd: '/app' });

      const newMock = createMockPty(6666);
      spawnMock.mockReturnValue(newMock);

      await conpty.conptyRespawnPane('respawn-env-merge', 'claude --resume xyz', {
        env: { IMCODES_SESSION: 'deck_myapp_brain', CC_PRESET: 'fast' },
      });

      const spawnEnv = spawnMock.mock.calls.at(-1)?.[2]?.env as Record<string, string>;
      // Custom vars injected
      expect(spawnEnv).toHaveProperty('IMCODES_SESSION', 'deck_myapp_brain');
      expect(spawnEnv).toHaveProperty('CC_PRESET', 'fast');
      // process.env vars still present (merged by buildWindowsEnv / conptyNewSession)
      expect(spawnEnv).toHaveProperty('PATH');
    });
  });
});
