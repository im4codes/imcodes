import { execFileSync, spawn } from 'node:child_process';
import { accessSync, chmodSync, constants as fsConstants, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectBackendWith,
  NO_TERMINAL_MULTIPLEXER_ERROR,
  resolveBundledMacosTmuxCandidates,
} from '../../src/agent/tmux-backend-detect.js';
import { IMCODES_MEMORY_MCP_BACKEND_ENV } from '../../src/daemon/mcp-stdio-lifecycle.js';
import { buildBundledImcodesPosixShWrapper } from '../../scripts/daemon-runtime-artifacts.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function sendJsonRpcAndRead(
  proc: ReturnType<typeof spawn>,
  messages: Array<Record<string, unknown>>,
  timeoutMs = 15_000,
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const expectedIds = new Set(messages.filter((m) => m.id !== undefined).map((m) => m.id));
    const replies: Array<Record<string, unknown>> = [];
    let buffer = '';
    let stderrBuf = '';

    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`MCP subprocess timeout after ${timeoutMs}ms; stderr=${stderrBuf}; got=${JSON.stringify(replies)}`));
    }, timeoutMs);

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });
    proc.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.id !== undefined && expectedIds.has(parsed.id)) {
            replies.push(parsed);
            if (replies.length >= expectedIds.size) {
              clearTimeout(timer);
              resolve(replies);
              return;
            }
          }
        } catch {
          // Ignore non-JSON lines if any.
        }
      }
    });
    proc.once('exit', (code) => {
      if (replies.length < expectedIds.size) {
        clearTimeout(timer);
        reject(new Error(`MCP subprocess exited early with code ${code}; stderr=${stderrBuf}; got=${JSON.stringify(replies)}`));
      }
    });

    for (const msg of messages) {
      proc.stdin?.write(`${JSON.stringify(msg)}\n`);
    }
  });
}

describe('tmux backend detection, macOS bundled tmux discovery, and POSIX wrapper', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('respects explicit IMCODES_MUX, win32 conpty, and leaves existing system tmux untouched', () => {
    expect(detectBackendWith({ platform: 'linux', env: { IMCODES_MUX: 'wezterm' } })).toBe('wezterm');
    expect(detectBackendWith({ platform: 'linux', env: { IMCODES_MUX: 'tmux' } })).toBe('tmux');
    expect(() => detectBackendWith({ platform: 'darwin', env: { IMCODES_MUX: 'conpty' } })).toThrow(
      'IMCODES_MUX=conpty is only supported on Windows',
    );
    expect(detectBackendWith({ platform: 'win32', env: {}, resolveNodePty: () => undefined })).toBe('conpty');
    expect(() => detectBackendWith({
      platform: 'win32',
      env: {},
      resolveNodePty: () => { throw new Error('missing'); },
    })).toThrow('node-pty not found');

    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', TERMINFO_DIRS: '/custom/ti' };
    const backend = detectBackendWith({
      platform: 'darwin',
      env,
      hasCommand: (cmd) => cmd === 'tmux',
      hasExecutable: () => true,
      isDirectory: () => true,
    });
    expect(backend).toBe('tmux');
    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(env.TERMINFO_DIRS).toBe('/custom/ti');
  });

  it('resolves IMCODES_TMUX_BIN onto PATH without duplicates', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      IMCODES_TMUX_BIN: '/custom/tmux-dir/tmux',
    };
    expect(detectBackendWith({
      platform: 'linux',
      env,
      hasCommand: () => false,
      hasExecutable: (p) => p === '/custom/tmux-dir/tmux',
    })).toBe('tmux');
    expect(env.PATH).toBe('/custom/tmux-dir:/usr/bin:/bin');

    const envAlready = {
      PATH: '/custom/tmux-dir:/usr/bin',
      IMCODES_TMUX_BIN: '/custom/tmux-dir/tmux',
    };
    expect(detectBackendWith({
      platform: 'linux',
      env: envAlready,
      hasCommand: () => false,
      hasExecutable: (p) => p === '/custom/tmux-dir/tmux',
    })).toBe('tmux');
    expect(envAlready.PATH).toBe('/custom/tmux-dir:/usr/bin');
  });

  it('discovers all 4 macOS bundled Contents/Resources/bin/tmux locations and manages TERMINFO_DIRS cleanly', () => {
    const moduleUrl = 'file:///Custom/App/Contents/Resources/daemon-runtime/package/dist/src/agent/tmux.js';
    const execPath = '/ExecApp/Contents/Resources/daemon-runtime/bin/node';
    const homeDir = '/Users/alice';
    const candidates = resolveBundledMacosTmuxCandidates({ moduleUrl, execPath, homeDir });
    expect(candidates).toEqual([
      '/Custom/App/Contents/Resources/bin',
      '/ExecApp/Contents/Resources/bin',
      '/Applications/IM.codes.app/Contents/Resources/bin',
      '/Users/alice/Applications/IM.codes.app/Contents/Resources/bin',
    ]);

    for (const targetBinDir of candidates) {
      const targetTerminfo = path.resolve(targetBinDir, '../terminfo');
      const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
      const backend = detectBackendWith({
        platform: 'darwin',
        env,
        moduleUrl,
        execPath,
        homeDir,
        hasCommand: () => false,
        hasExecutable: (p) => p === path.join(targetBinDir, 'tmux'),
        isDirectory: (d) => d === targetTerminfo,
      });
      expect(backend).toBe('tmux');
      expect(env.PATH).toBe(`${targetBinDir}:/usr/bin:/bin:/usr/sbin:/sbin`);
      expect(env.TERMINFO_DIRS).toBe(`${targetTerminfo}:/usr/share/terminfo`);
    }

    // Preserves custom TERMINFO_DIRS and never duplicates existing bundled entry.
    const appBin = '/Applications/IM.codes.app/Contents/Resources/bin';
    const appTi = '/Applications/IM.codes.app/Contents/Resources/terminfo';
    const envCustom: NodeJS.ProcessEnv = {
      PATH: `${appBin}:/usr/bin`,
      TERMINFO_DIRS: `/extra/ti:${appTi}`,
    };
    expect(detectBackendWith({
      platform: 'darwin',
      env: envCustom,
      moduleUrl,
      execPath,
      homeDir,
      hasCommand: () => false,
      hasExecutable: (p) => p === path.join(appBin, 'tmux'),
      isDirectory: (d) => d === appTi,
    })).toBe('tmux');
    expect(envCustom.PATH).toBe(`${appBin}:/usr/bin`);
    expect(envCustom.TERMINFO_DIRS).toBe(`/extra/ti:${appTi}:/usr/share/terminfo`);

    // Homebrew tmux still takes priority over bundled PC App dirs.
    const envBrew: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
    expect(detectBackendWith({
      platform: 'darwin',
      env: envBrew,
      moduleUrl,
      execPath,
      homeDir,
      hasCommand: () => false,
      hasExecutable: (p) => p === '/opt/homebrew/bin/tmux' || p === path.join(appBin, 'tmux'),
      isDirectory: () => true,
    })).toBe('tmux');
    expect(envBrew.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin');
    expect(envBrew.TERMINFO_DIRS).toBeUndefined();
  });

  it('returns none by default on mux-free POSIX and throws only when requireMultiplexer is true', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(detectBackendWith({
        platform,
        env: { [IMCODES_MEMORY_MCP_BACKEND_ENV]: '1', PATH: '/usr/bin:/bin' },
        hasCommand: () => false,
        hasExecutable: () => false,
      })).toBe('none');

      expect(detectBackendWith({
        platform,
        env: { PATH: '/usr/bin:/bin' },
        hasCommand: () => false,
        hasExecutable: () => false,
      })).toBe('none');

      expect(() => detectBackendWith({
        platform,
        env: { PATH: '/usr/bin:/bin' },
        hasCommand: () => false,
        hasExecutable: () => false,
        requireMultiplexer: true,
      })).toThrow(NO_TERMINAL_MULTIPLEXER_ERROR);
    }

    // wezterm remains usable when present and no tmux exists.
    expect(detectBackendWith({
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin' },
      hasCommand: (cmd) => cmd === 'wezterm',
      hasExecutable: () => false,
    })).toBe('wezterm');
  });

  it('generates a strict POSIX /bin/sh wrapper that exposes sibling bin/tmux and terminfo safely (incl. spaces)', () => {
    if (process.platform === 'win32') return;
    const shText = buildBundledImcodesPosixShWrapper();
    expect(shText.startsWith('#!/bin/sh\n')).toBe(true);
    expect(shText).not.toMatch(/\b(?:local|source|declare|function)\b|\[\[/);

    const root = makeTempDir('imcodes-posix-wrap-');
    const resources = path.join(root, 'My App', 'Contents', 'Resources');
    const bundledBin = path.join(resources, 'bin');
    const bundledTi = path.join(resources, 'terminfo');
    const rtBin = path.join(resources, 'daemon-runtime', 'bin');
    const entryDir = path.join(resources, 'daemon-runtime', 'package', 'dist', 'src');
    mkdirSync(bundledBin, { recursive: true });
    mkdirSync(bundledTi, { recursive: true });
    mkdirSync(rtBin, { recursive: true });
    mkdirSync(entryDir, { recursive: true });

    const wrapperPath = path.join(rtBin, 'imcodes');
    writeFileSync(wrapperPath, shText, { mode: 0o755 });
    writeFileSync(path.join(bundledBin, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(
      path.join(rtBin, 'node'),
      '#!/bin/sh\nprintf "PATH=%s\\nTI=%s\\nENTRY=%s\\nARGS=%s|%s\\n" "${PATH:-}" "${TERMINFO_DIRS:-}" "$1" "$2" "$3"\n',
      { mode: 0o755 },
    );
    writeFileSync(path.join(entryDir, 'index.js'), '// stub\n');

    // Syntax check with real /bin/sh -n
    execFileSync('/bin/sh', ['-n', wrapperPath], { stdio: 'pipe' });

    // Use a guaranteed tmux-free PATH dir (host /usr/bin may contain tmux on Linux CI/dev boxes).
    const emptySysBin = makeTempDir('imcodes-empty-bin-');

    // Case A: Stripped PATH with no tmux & unset TERMINFO_DIRS -> prepends bundled bin + terminfo:/usr/share/terminfo
    const outA = execFileSync('/bin/sh', [wrapperPath, 'memory', 'mcp'], {
      env: { PATH: emptySysBin },
      encoding: 'utf8',
    });
    expect(outA).toContain(`PATH=${bundledBin}:${emptySysBin}\n`);
    expect(outA).toContain(`TI=${bundledTi}:/usr/share/terminfo\n`);
    expect(outA).toContain(`ARGS=memory|mcp\n`);

    // Case B: Bundled bin already on PATH (tmux resolved) -> leaves PATH and TERMINFO_DIRS untouched
    const outB = execFileSync('/bin/sh', [wrapperPath, 'a', 'b'], {
      env: { PATH: `${bundledBin}:${emptySysBin}`, TERMINFO_DIRS: `${bundledTi}:/custom/ti` },
      encoding: 'utf8',
    });
    expect(outB).toContain(`PATH=${bundledBin}:${emptySysBin}\n`);
    expect(outB).toContain(`TI=${bundledTi}:/custom/ti\n`);

    // Case B2: No tmux on PATH, TERMINFO_DIRS already contains bundled terminfo -> no duplicate, appends /usr/share/terminfo
    const outB2 = execFileSync('/bin/sh', [wrapperPath, 'a', 'b'], {
      env: { PATH: emptySysBin, TERMINFO_DIRS: `${bundledTi}:/custom/ti` },
      encoding: 'utf8',
    });
    expect(outB2).toContain(`PATH=${bundledBin}:${emptySysBin}\n`);
    expect(outB2).toContain(`TI=${bundledTi}:/custom/ti:/usr/share/terminfo\n`);

    // Case C: System tmux already on PATH -> leaves PATH and TERMINFO_DIRS untouched
    const fakeSysBin = makeTempDir('imcodes-sys-bin-');
    writeFileSync(path.join(fakeSysBin, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const outC = execFileSync('/bin/sh', [wrapperPath, 'x', 'y'], {
      env: { PATH: `${fakeSysBin}:${emptySysBin}`, TERMINFO_DIRS: '/sys/ti' },
      encoding: 'utf8',
    });
    expect(outC).toContain(`PATH=${fakeSysBin}:${emptySysBin}\n`);
    expect(outC).toContain('TI=/sys/ti\n');

    // Case D: `bin/tmux` is a directory, not a regular executable file -> ignored
    rmSync(path.join(bundledBin, 'tmux'));
    mkdirSync(path.join(bundledBin, 'tmux'));
    const outD = execFileSync('/bin/sh', [wrapperPath, 'x', 'y'], {
      env: { PATH: emptySysBin },
      encoding: 'utf8',
    });
    expect(outD).toContain(`PATH=${emptySysBin}\n`);
    expect(outD).toContain('TI=\n');
    chmodSync(rtBin, 0o755);
  });

  it('preserves PATH tmux priority without external which, handles empty/non-exec PATH entries, and finds wezterm without which', () => {
    if (process.platform === 'win32') return;
    const fakeHome = makeTempDir('imcodes-nowhich-home-');
    const systemBin = makeTempDir('imcodes-nowhich-sys-');
    const bundledBin = path.join(fakeHome, 'Applications', 'IM.codes.app', 'Contents', 'Resources', 'bin');
    const bundledTi = path.join(fakeHome, 'Applications', 'IM.codes.app', 'Contents', 'Resources', 'terminfo');
    mkdirSync(bundledBin, { recursive: true });
    mkdirSync(bundledTi, { recursive: true });

    const sysTmux = path.join(systemBin, 'tmux');
    writeFileSync(sysTmux, '#!/bin/sh\necho SYSTEM_TMUX\n', { mode: 0o755 });
    writeFileSync(path.join(bundledBin, 'tmux'), '#!/bin/sh\necho BUNDLED_TMUX\n', { mode: 0o755 });

    // No `which` exists in `systemBin`, yet `PATH` contains executable `tmux`.
    const env: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: systemBin, TERMINFO_DIRS: '/custom/ti' };
    const beforeWhich = execFileSync('/bin/sh', ['-c', 'command -v tmux'], { env, encoding: 'utf8' }).trim();
    expect(beforeWhich).toBe(sysTmux);

    const backend = detectBackendWith({
      platform: 'darwin',
      env,
      moduleUrl: 'file:///nonexistent/Contents/Resources/daemon-runtime/package/dist/src/agent/tmux.js',
      execPath: '/nonexistent/Contents/Resources/daemon-runtime/bin/node',
      homeDir: fakeHome,
    });
    expect(backend).toBe('tmux');
    expect(env.PATH).toBe(systemBin);
    expect(env.TERMINFO_DIRS).toBe('/custom/ti');
    const afterWhich = execFileSync('/bin/sh', ['-c', 'command -v tmux'], { env, encoding: 'utf8' }).trim();
    expect(afterWhich).toBe(sysTmux);

    // Non-executable file and directory named `tmux` are ignored (bundled fallback wins on darwin).
    // Filter out host global dirs so the assertion stays deterministic on Macs with Homebrew/app installed.
    const hostGlobalPrefix = (p: string) =>
      p.startsWith('/opt/homebrew/bin/') ||
      p.startsWith('/usr/local/bin/') ||
      p.startsWith('/Applications/IM.codes.app/');
    const scopedHasExecutable = (p: string) => {
      if (hostGlobalPrefix(p)) return false;
      try {
        if (!statSync(p).isFile()) return false;
        accessSync(p, fsConstants.X_OK);
        return true;
      } catch {
        return false;
      }
    };
    const badBin = makeTempDir('imcodes-bad-bin-');
    const dirBin = makeTempDir('imcodes-dir-bin-');
    writeFileSync(path.join(badBin, 'tmux'), '#!/bin/sh\n', { mode: 0o644 });
    mkdirSync(path.join(dirBin, 'tmux'));
    const envFallback: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: `${badBin}:${dirBin}` };
    expect(detectBackendWith({
      platform: 'darwin',
      env: envFallback,
      moduleUrl: 'file:///nonexistent/Contents/Resources/daemon-runtime/package/dist/src/agent/tmux.js',
      execPath: '/nonexistent/Contents/Resources/daemon-runtime/bin/node',
      homeDir: fakeHome,
      hasExecutable: scopedHasExecutable,
    })).toBe('tmux');
    expect(envFallback.PATH).toBe(`${bundledBin}:${badBin}:${dirBin}`);
    expect(envFallback.TERMINFO_DIRS).toBe(`${bundledTi}:/usr/share/terminfo`);

    // Empty/unset PATH never resolves cwd `./tmux` by accident; leading empty segment (`:other`) does per POSIX.
    const cwdDir = makeTempDir('imcodes-cwd-tmux-');
    const otherDir = makeTempDir('imcodes-other-dir-');
    const cwdTmux = path.join(cwdDir, 'tmux');
    writeFileSync(cwdTmux, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const prevCwd = process.cwd();
    try {
      process.chdir(cwdDir);
      expect(detectBackendWith({
        platform: 'linux',
        env: { HOME: fakeHome, PATH: '' },
      })).toBe('none');
      expect(detectBackendWith({
        platform: 'linux',
        env: { HOME: fakeHome },
      })).toBe('none');
      expect(() => detectBackendWith({
        platform: 'linux',
        env: { HOME: fakeHome, PATH: '' },
        requireMultiplexer: true,
      })).toThrow('No terminal multiplexer found');
      expect(() => detectBackendWith({
        platform: 'linux',
        env: { HOME: fakeHome },
        requireMultiplexer: true,
      })).toThrow('No terminal multiplexer found');

      const envEmptySeg: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: `:${otherDir}` };
      expect(detectBackendWith({
        platform: 'darwin',
        env: envEmptySeg,
        moduleUrl: 'file:///nonexistent/Contents/Resources/daemon-runtime/package/dist/src/agent/tmux.js',
        execPath: '/nonexistent/Contents/Resources/daemon-runtime/bin/node',
        homeDir: fakeHome,
        hasExecutable: scopedHasExecutable,
      })).toBe('tmux');
      expect(envEmptySeg.PATH).toBe(`:${otherDir}`);
      expect(envEmptySeg.TERMINFO_DIRS).toBeUndefined();
    } finally {
      process.chdir(prevCwd);
    }

    // `wezterm` is also discovered via PATH scan without external `which`.
    const wezBin = makeTempDir('imcodes-wez-bin-');
    writeFileSync(path.join(wezBin, 'wezterm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(detectBackendWith({
      platform: 'linux',
      env: { HOME: fakeHome, PATH: wezBin },
    })).toBe('wezterm');
  });

  it('subprocess counterexample: tmux.ts, session-manager.ts, memory-mcp-server.ts, and imcodes memory mcp work without tmux', async () => {
    if (process.platform === 'win32') return;
    const fakeHome = makeTempDir('imcodes-mcp-home-');
    const fakeTmuxDir = makeTempDir('imcodes-lazy-tmux-');
    const fakeTmuxBin = path.join(fakeTmuxDir, 'tmux');
    writeFileSync(
      fakeTmuxBin,
      '#!/bin/sh\nif [ "$1" = "-V" ]; then echo "tmux 3.5a"; exit 0; fi\nexit 0\n',
      { mode: 0o755 },
    );

    // Real no-mux subprocess check on Linux (macOS hosts may legitimately have
    // Homebrew or IM.codes.app installed; darwin no-candidate behavior is covered
    // deterministically by the unit matrix above).
    if (process.platform === 'linux') {
      const script = `
        import assert from 'node:assert/strict';
        const tmux = await import('./src/agent/tmux.ts');
        assert.equal(tmux.BACKEND, 'none');

        // Importing session-manager and memory-mcp-server must not throw without tmux.
        await import('./src/agent/session-manager.ts');
        await import('./src/daemon/memory-mcp-server.ts');

        // Read-only / cleanup / health probe helpers must safely no-op or return empty/false.
        assert.deepEqual(await tmux.listSessions(), []);
        assert.equal(await tmux.sessionExists('deck_test_brain'), false);
        assert.equal(await tmux.isPaneAlive('deck_test_brain'), false);
        assert.equal(await tmux.paneExists('%0'), false);
        assert.equal(await tmux.getPaneId('deck_test_brain'), '');
        assert.equal(await tmux.getPaneIdentity('deck_test_brain'), undefined);
        assert.deepEqual(await tmux.getPaneSize('deck_test_brain'), { cols: 80, rows: 24 });
        assert.equal(await tmux.getPaneCwd('deck_test_brain'), '');
        assert.deepEqual(await tmux.getPanePids('deck_test_brain'), []);
        assert.equal(await tmux.getPaneStartCommand('deck_test_brain'), '');
        assert.equal(await tmux.getTmuxSessionResourceIdentity('deck_test_brain', 200), null);
        assert.equal(await tmux.isTmuxSessionResourceHandleCurrent('deck_test_brain', '%0', 200), null);
        assert.equal(await tmux.checkPipePaneCapability(), false);
        await tmux.killSession('deck_test_brain');
        await tmux.deleteBuffer();
        await tmux.stopPipePaneStream('deck_test_brain');
        await tmux.cleanupOrphanFifos();
        tmux.restoreWeztermPane('deck_test_brain', 'p0');
        const probe = tmux.createTmuxHealthProbe();
        assert.equal(await probe.exists('deck_test_brain'), false);
        assert.equal(await probe.paneAlive('deck_test_brain'), false);

        // Active terminal operations must fail fast (< 1s, no 7.5s backoff) with clear error.
        const ops = [
          ['newSession', () => tmux.newSession('deck_test_brain', 'sh')],
          ['respawnPane', () => tmux.respawnPane('deck_test_brain', 'sh')],
          ['sendKeys', () => tmux.sendKeys('deck_test_brain', 'hi')],
          ['sendKey', () => tmux.sendKey('deck_test_brain', 'Enter')],
          ['sendRawInput', () => tmux.sendRawInput('deck_test_brain', 'a')],
          ['sendRawInputCtrlC1', () => tmux.sendRawInput('deck_test_brain', '\\x03')],
          ['sendRawInputCtrlC2', () => tmux.sendRawInput('deck_test_brain', '\\x03')],
          ['sendRawInputCtrlC3', () => tmux.sendRawInput('deck_test_brain', '\\x03')],
          ['preparePrivateInputWriter', () => tmux.preparePrivateInputWriter('deck_test_brain')],
          ['resizeSession', () => tmux.resizeSession('deck_test_brain', 80, 24)],
          ['capturePane', () => tmux.capturePane('deck_test_brain')],
          ['capturePaneVisible', () => tmux.capturePaneVisible('deck_test_brain')],
          ['capturePaneHistory', () => tmux.capturePaneHistory('deck_test_brain')],
          ['capturePaneScreen', () => tmux.capturePaneScreen('deck_test_brain')],
          ['getCursorLine', () => tmux.getCursorLine('deck_test_brain')],
          ['showBuffer', () => tmux.showBuffer()],
          ['tmuxPasteBuffer', () => tmux.tmuxPasteBuffer('deck_test_brain', 'hi')],
          ['startPipePaneStream', () => tmux.startPipePaneStream('deck_test_brain', '%0')],
        ];
        const t0 = Date.now();
        for (const [label, fn] of ops) {
          await assert.rejects(fn, /No terminal multiplexer found/, label);
        }
        const elapsedMs = Date.now() - t0;
        assert.ok(elapsedMs < 1000, 'Expected fast failure, took ' + elapsedMs + 'ms');

        // Dynamic lazy re-probe: once IMCODES_TMUX_BIN points to an executable tmux,
        // subsequent calls upgrade BACKEND to 'tmux' without restarting the daemon.
        process.env.IMCODES_TMUX_BIN = process.env.TEST_FAKE_TMUX_BIN;
        assert.equal(await tmux.checkPipePaneCapability(), true);
        assert.equal(tmux.BACKEND, 'tmux');
        console.log('LAZY_TMUX_OK elapsedMs=' + elapsedMs);
      `;
      const lazyOut = execFileSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        {
          cwd: REPO_ROOT,
          env: {
            HOME: fakeHome,
            PATH: '/nonexistent',
            IMCODES_HOME: path.join(fakeHome, '.imcodes'),
            TEST_FAKE_TMUX_BIN: fakeTmuxBin,
          },
          encoding: 'utf8',
          timeout: 20_000,
        },
      );
      expect(lazyOut.trim()).toContain('LAZY_TMUX_OK');
    }

    // Direct tmux.ts module-load check: IMCODES_MEMORY_MCP_BACKEND=1 must produce the
    // exact same backend as omitting the flag under the same stripped environment
    // (on Linux without mux both are strictly 'none'; on macOS both reflect whether
    // Homebrew/bundled tmux is present on the host without hardcoding host state).
    const plainBackendOut = execFileSync(
      process.execPath,
      ['--import', 'tsx', '-e', "import('./src/agent/tmux.ts').then(m => console.log('BACKEND=' + m.BACKEND))"],
      {
        cwd: REPO_ROOT,
        env: { HOME: fakeHome, PATH: '/nonexistent' },
        encoding: 'utf8',
      },
    ).trim();
    const mcpBackendOut = execFileSync(
      process.execPath,
      ['--import', 'tsx', '-e', "import('./src/agent/tmux.ts').then(m => console.log('BACKEND=' + m.BACKEND))"],
      {
        cwd: REPO_ROOT,
        env: { HOME: fakeHome, PATH: '/nonexistent', [IMCODES_MEMORY_MCP_BACKEND_ENV]: '1' },
        encoding: 'utf8',
      },
    ).trim();
    expect(mcpBackendOut).toBe(plainBackendOut);
    if (process.platform === 'linux') {
      expect(plainBackendOut).toBe('BACKEND=none');
    } else {
      expect(['BACKEND=none', 'BACKEND=tmux']).toContain(plainBackendOut);
    }

    // End-to-end stdio MCP subprocess under stripped PATH with NO tmux/wezterm:
    // initialize + tools/list + tools/call (mcp_tool_search) must all respond promptly.
    const proc = spawn(
      process.execPath,
      ['--import', 'tsx', path.join(REPO_ROOT, 'src/index.ts'), 'memory', 'mcp'],
      {
        cwd: REPO_ROOT,
        env: {
          HOME: fakeHome,
          USER: 'testuser',
          PATH: '/nonexistent',
          IMCODES_HOME: path.join(fakeHome, '.imcodes'),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    try {
      const replies = await sendJsonRpcAndRead(proc, [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'tmux-detect-test', version: '1.0.0' },
          },
        },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'mcp_tool_search', arguments: { query: 'memory' } },
        },
      ], 20_000);
      expect(replies).toHaveLength(3);
      const initReply = replies.find((r) => r.id === 1);
      const listReply = replies.find((r) => r.id === 2);
      const callReply = replies.find((r) => r.id === 3);
      expect(initReply?.result).toBeDefined();
      expect(Array.isArray((listReply?.result as { tools?: unknown[] } | undefined)?.tools)).toBe(true);
      expect(callReply?.error).toBeUndefined();
      expect(callReply?.result).toBeDefined();
    } finally {
      proc.stdin?.end();
      if (proc.exitCode === null) {
        proc.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => { proc.kill('SIGKILL'); resolve(); }, 2_000);
          proc.once('exit', () => { clearTimeout(t); resolve(); });
        });
      }
    }
  }, 30_000);
});
