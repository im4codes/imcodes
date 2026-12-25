import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmuxMocks = vi.hoisted(() => ({
  newSession: vi.fn(async () => {}),
  killSession: vi.fn(async () => {}),
  sessionExists: vi.fn(async () => false),
  isPaneAlive: vi.fn(async () => true),
  respawnPane: vi.fn(async () => {}),
  listSessions: vi.fn(async () => []),
  sendKeys: vi.fn(async () => {}),
  sendKey: vi.fn(async () => {}),
  capturePane: vi.fn(async () => []),
  showBuffer: vi.fn(async () => ''),
  getPaneId: vi.fn(async () => '%1'),
  getPaneCwd: vi.fn(async () => '/tmp'),
  getPaneStartCommand: vi.fn(async () => 'bash'),
  cleanupOrphanFifos: vi.fn(async () => {}),
}));

const storeMocks = vi.hoisted(() => {
  const records = new Map<string, any>();
  return {
    records,
    getSession: vi.fn((name: string) => records.get(name) ?? null),
    upsertSession: vi.fn((rec: any) => { records.set(rec.name, rec); }),
    removeSession: vi.fn((name: string) => { records.delete(name); }),
    listSessions: vi.fn(() => [...records.values()]),
    updateSessionState: vi.fn(),
  };
});

const identityResolverMock = vi.hoisted(() => ({
  resolveEffectiveIdentityPrompt: vi.fn(async () => 'X'.repeat(320) + '\nUser contract rule'),
}));

const commandHandlerMocks = vi.hoisted(() => ({
  privateWrite: vi.fn(),
  prepareProcessSessionPrivateWriter: vi.fn(async () => commandHandlerMocks.privateWrite),
  runWithProcessSessionSendLock: vi.fn(async (_name: string, fn: () => Promise<any>) => fn()),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  BACKEND: 'tmux',
  ...tmuxMocks,
}));

vi.mock('../../src/store/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/store/session-store.js')>();
  return {
    ...actual,
    getSession: storeMocks.getSession,
    upsertSession: storeMocks.upsertSession,
    removeSession: storeMocks.removeSession,
    listSessions: storeMocks.listSessions,
    updateSessionState: storeMocks.updateSessionState,
  };
});

vi.mock('../../src/daemon/session-identity-resolver.js', () => identityResolverMock);

vi.mock('../../src/daemon/command-handler.js', () => ({
  prepareProcessSessionPrivateWriter: commandHandlerMocks.prepareProcessSessionPrivateWriter,
  runWithProcessSessionSendLock: commandHandlerMocks.runWithProcessSessionSendLock,
}));

vi.mock('../../src/daemon/terminal-streamer.js', () => ({
  terminalStreamer: {
    rebindSession: vi.fn(async () => {}),
    stopSession: vi.fn(),
  },
}));

vi.mock('../../src/daemon/session-resource-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/session-resource-service.js')>();
  return {
    ...actual,
    registerTmuxSessionResource: vi.fn(async () => {}),
    releaseSessionResources: vi.fn(async () => ({ released: 0, failed: 0 })),
    releaseSessionChildResources: vi.fn(async () => ({ released: 0, failed: 0 })),
  };
});

vi.mock('../../src/daemon/cross-vendor-handoff.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/cross-vendor-handoff.js')>();
  return {
    ...actual,
    buildCrossVendorHandoffPack: vi.fn(async () => ({
      text: 'HANDOFF_PACK_CONTENT',
      sourceAgentType: 'claude-code',
      sourceRuntimeType: 'process',
      cutoff: { epoch: 1, seq: 2, ts: 1000 },
      createdAt: 1000,
      tokenCount: 10,
    })),
  };
});

import {
  buildShellHistoryLaunchArgs,
  cleanupShellHistoryFile,
  isShellLikeAgentType,
  resolveFishDataDir,
  resolveFishHistoryFilePath,
  resolveFishHistoryName,
  resolveShellBin,
  resolveShellHistoryDir,
  resolveShellHistoryFilePath,
  sanitizeShellHistorySessionName,
  shellHistoryEnv,
} from '../../src/agent/shell-history.js';
vi.mock('../../src/daemon/jsonl-watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/jsonl-watcher.js')>();
  return {
    ...actual,
    reserveSessionFile: vi.fn(),
    startWatching: vi.fn().mockResolvedValue(undefined),
    startWatchingFile: vi.fn().mockResolvedValue(undefined),
    stopWatching: vi.fn(),
    isWatching: vi.fn(() => false),
    findJsonlPathBySessionId: () => undefined,
    ensureClaudeSessionFile: vi.fn().mockResolvedValue(undefined),
    preClaimFile: vi.fn(),
  };
});

vi.mock('../../src/daemon/codex-watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/codex-watcher.js')>();
  return {
    ...actual,
    startWatching: vi.fn().mockResolvedValue(undefined),
    startWatchingSpecificFile: vi.fn().mockResolvedValue(undefined),
    stopWatching: vi.fn(),
    isWatching: vi.fn(() => false),
    findRolloutPathByUuid: vi.fn().mockResolvedValue(null),
    ensureSessionFile: vi.fn().mockResolvedValue(undefined),
    isFileClaimedByOther: vi.fn(() => false),
    startWatchingById: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('../../src/daemon/opencode-watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/opencode-watcher.js')>();
  return {
    ...actual,
    startWatching: vi.fn().mockResolvedValue(undefined),
    stopWatching: vi.fn(),
    isWatching: vi.fn(() => false),
  };
});

import { ShellDriver } from '../../src/agent/drivers/shell.js';
import { ProcessSessionRuntime } from '../../src/agent/process-session-runtime.js';
import {
  launchSession,
  relaunchSessionWithSettings,
  respawnSession,
  restartSession,
  stopProject,
} from '../../src/agent/session-manager.js';
import { stopWatching as stopCodexWatching } from '../../src/daemon/codex-watcher.js';
import { stopWatching as stopJsonlWatching } from '../../src/daemon/jsonl-watcher.js';
import { stopWatching as stopOpenCodeWatching } from '../../src/daemon/opencode-watcher.js';
import { trackProcessLaunchWork } from '../helpers/process-launch-work.js';
import { drainSessionTestPersistence } from '../helpers/session-test-persistence.js';

function runInteractivePtyShell(options: {
  label: string;
  launchCmd: string;
  env: Record<string, string | undefined>;
  startupDelaySec: number;
  commands?: string[];
  rawInput?: string;
  useCtty: boolean;
  timeoutSec?: number;
}): string {
  const py = [
    'import errno, fcntl, os, pty, select, subprocess, sys, termios, time',
    'label = sys.argv[1]',
    'cmd = sys.argv[2]',
    'startup_delay = float(sys.argv[3])',
    'use_ctty = sys.argv[4] == "1"',
    'timeout_sec = float(sys.argv[5])',
    'raw_mode = sys.argv[6] == "raw"',
    'payload = sys.argv[7:]',
    'm, s = pty.openpty()',
    'out = bytearray()',
    'pty_open = True',
    'deadline = time.monotonic() + timeout_sec',
    'def read_once(timeout):',
    '    global pty_open',
    '    if not pty_open:',
    '        return False',
    '    r, _, _ = select.select([m], [], [], timeout)',
    '    if not r:',
    '        return True',
    '    try:',
    '        chunk = os.read(m, 4096)',
    '    except OSError as exc:',
    '        if exc.errno == errno.EIO:',
    '            pty_open = False',
    '            return False',
    '        raise',
    '    if not chunk:',
    '        pty_open = False',
    '        return False',
    '    out.extend(chunk)',
    '    return True',
    'def drain(duration):',
    '    end = min(time.monotonic() + duration, deadline)',
    '    while pty_open and time.monotonic() < end:',
    '        rem = max(0.0, min(0.05, end - time.monotonic()))',
    '        if not read_once(rem):',
    '            return False',
    '    return pty_open',
    'def write_bytes(data):',
    '    global pty_open',
    '    if not pty_open:',
    '        return False',
    '    try:',
    '        os.write(m, data)',
    '        return True',
    '    except OSError as exc:',
    '        if exc.errno == errno.EIO:',
    '            pty_open = False',
    '            return False',
    '        raise',
    'def preexec():',
    '    os.setsid()',
    '    fcntl.ioctl(s, termios.TIOCSCTTY, 0)',
    'popen_kwargs = {"stdin": s, "stdout": s, "stderr": s, "close_fds": True}',
    'if use_ctty:',
    '    popen_kwargs["preexec_fn"] = preexec',
    'p = subprocess.Popen(["/bin/sh", "-c", f"{cmd} -i"], **popen_kwargs)',
    'os.close(s)',
    'try:',
    '    drain(startup_delay)',
    '    if raw_mode:',
    '        write_bytes((payload[0] if payload else "").encode())',
    '    else:',
    '        for c in payload:',
    '            if not write_bytes((c + "\\r").encode()):',
    '                break',
    '            drain(0.35)',
    '        write_bytes(b"exit\\r")',
    '    while pty_open and time.monotonic() < deadline:',
    '        rem = max(0.0, min(0.05, deadline - time.monotonic()))',
    '        if not read_once(rem):',
    '            break',
    '        if p.poll() is not None:',
    '            break',
    '    if p.poll() is None:',
    '        remaining = max(0.0, deadline - time.monotonic())',
    '        try:',
    '            p.wait(timeout=remaining)',
    '        except subprocess.TimeoutExpired:',
    '            p.terminate()',
    '            grace_end = time.monotonic() + 2.0',
    '            while p.poll() is None and time.monotonic() < grace_end:',
    '                if pty_open:',
    '                    read_once(max(0.0, min(0.05, grace_end - time.monotonic())))',
    '                else:',
    '                    try:',
    '                        p.wait(timeout=max(0.0, min(0.05, grace_end - time.monotonic())))',
    '                    except subprocess.TimeoutExpired:',
    '                        pass',
    '            if p.poll() is None:',
    '                p.kill()',
    '                p.wait(timeout=5)',
    '            tail = out.decode(errors="replace")[-500:]',
    '            sys.stderr.write(label + " exited on timeout; out=" + tail + "\\n")',
    '            sys.exit(1)',
    '    while pty_open:',
    '        r, _, _ = select.select([m], [], [], 0.02)',
    '        if not r:',
    '            break',
    '        if not read_once(0.0):',
    '            break',
    'finally:',
    '    if p.poll() is None:',
    '        p.kill()',
    '        p.wait(timeout=5)',
    '    os.close(m)',
    'sys.stdout.write(out.decode(errors="replace"))',
  ].join('\n');
  const args = [
    '-c',
    py,
    options.label,
    options.launchCmd,
    String(options.startupDelaySec),
    options.useCtty ? '1' : '0',
    String(options.timeoutSec ?? 15.0),
    options.rawInput !== undefined ? 'raw' : 'lines',
    ...(options.rawInput !== undefined ? [options.rawInput] : (options.commands ?? [])),
  ];
  const res = spawnSync('python3', args, {
    env: options.env,
    encoding: 'utf8',
  });
  expect(res.status, res.stderr || res.error?.message || `${options.label} helper exited ${res.status}`).toBe(0);
  return res.stdout;
}

describe('shell history isolation & prompt-injection guard', () => {
  let stateDir: string;
  let launches: ReturnType<typeof trackProcessLaunchWork>;

  beforeEach(() => {
    vi.clearAllMocks();
    storeMocks.records.clear();
    tmuxMocks.sessionExists.mockResolvedValue(false);
    launches = trackProcessLaunchWork();
    stateDir = mkdtempSync(join(tmpdir(), 'imcodes-shell-hist-'));
    vi.stubEnv('IMCODES_HOME', stateDir);
  });

  afterEach(async () => {
    // Allow any in-flight real postLaunch poll (Claude '❯' or Codex '›') to observe an idle prompt immediately on teardown.
    tmuxMocks.capturePane.mockResolvedValue(['› ', '❯ ']);
    await launches.drain();
    const sessionNames = new Set<string>([
      'deck_proj_sh1',
      'deck_switch_proj_w1',
      'deck_cc_to_codex_w1',
      ...storeMocks.records.keys(),
    ]);
    for (const name of sessionNames) {
      stopJsonlWatching(name);
      stopCodexWatching(name);
      stopOpenCodeWatching(name);
    }
    await drainSessionTestPersistence();
    launches.restore();
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('resolves distinct, path-confined HISTFILE paths only for POSIX shell sessions and shares resolveShellBin with ShellDriver', () => {
    const dir = resolveShellHistoryDir();
    expect(dir).toBe(join(stateDir, 'shell-history'));

    const env1 = shellHistoryEnv('deck_sub_sh1', 'shell', '/bin/bash');
    const env2 = shellHistoryEnv('deck_sub_sh2', 'shell', '/bin/bash');
    expect(env1.HISTFILE).toBe(join(dir, 'deck_sub_sh1.history'));
    expect(env1.IMCODES_SHELL_HISTFILE).toBe(join(dir, 'deck_sub_sh1.history'));
    expect(env2.HISTFILE).toBe(join(dir, 'deck_sub_sh2.history'));
    expect(env1.HISTFILE).not.toBe(env2.HISTFILE);
    expect(existsSync(join(dir, 'bash-rc.sh'))).toBe(true);

    // Repeating for the same session yields the exact same file path across restarts
    expect(shellHistoryEnv('deck_sub_sh1', 'shell', '/bin/bash').HISTFILE).toBe(env1.HISTFILE);

    // Zsh gets isolated ZDOTDIR wrapper preserving IMCODES_ORIG_ZDOTDIR
    vi.stubEnv('ZDOTDIR', '/tmp/custom-zdotdir');
    const zshEnv = shellHistoryEnv('deck_sub_zsh1', 'shell', '/bin/zsh');
    expect(zshEnv.HISTFILE).toBe(join(dir, 'deck_sub_zsh1.history'));
    expect(zshEnv.IMCODES_SHELL_HISTFILE).toBe(zshEnv.HISTFILE);
    expect(zshEnv.ZDOTDIR).toBe(join(dir, 'zdotdir'));
    expect(zshEnv.IMCODES_ZSH_WRAPPER_DIR).toBe(join(dir, 'zdotdir'));
    expect(zshEnv.IMCODES_ORIG_ZDOTDIR).toBe('/tmp/custom-zdotdir');
    expect(zshEnv.XDG_DATA_HOME).toBeUndefined();
    expect(env1.XDG_DATA_HOME).toBeUndefined();
    expect(existsSync(join(dir, 'zdotdir', '.zshrc'))).toBe(true);

    // Fish gets scoped XDG_DATA_HOME + original-XDG snapshot + valid non-default fish_history launch args
    vi.stubEnv('XDG_DATA_HOME', '/tmp/custom-xdg-data');
    const fishEnv = shellHistoryEnv('deck-sub-fish-1', 'shell', '/usr/bin/fish');
    const fishName = resolveFishHistoryName('deck-sub-fish-1');
    const fishNameUnderscore = resolveFishHistoryName('deck_sub_fish_1');
    expect(fishName).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
    expect(fishName).not.toBe('fish');
    expect(fishName).not.toBe(fishNameUnderscore);
    expect(fishEnv).toEqual({
      XDG_DATA_HOME: resolveFishDataDir(),
      IMCODES_FISH_DATA_DIR: resolveFishDataDir(),
      IMCODES_ORIG_XDG_DATA_SET: '1',
      IMCODES_ORIG_XDG_DATA_HOME: '/tmp/custom-xdg-data',
    });
    vi.unstubAllEnvs();
    vi.stubEnv('IMCODES_HOME', stateDir);
    const origXdg = process.env.XDG_DATA_HOME;
    delete process.env.XDG_DATA_HOME;
    try {
      expect(shellHistoryEnv('deck-sub-fish-unset', 'shell', '/usr/bin/fish')).toEqual({
        XDG_DATA_HOME: resolveFishDataDir(),
        IMCODES_FISH_DATA_DIR: resolveFishDataDir(),
        IMCODES_ORIG_XDG_DATA_SET: '0',
      });
    } finally {
      if (origXdg !== undefined) process.env.XDG_DATA_HOME = origXdg;
    }
    expect(resolveFishHistoryFilePath('deck-sub-fish-1')).toBe(
      join(resolveFishDataDir(), 'fish', `${fishName}_history`),
    );
    const fishArgs = buildShellHistoryLaunchArgs('/usr/bin/fish', 'deck-sub-fish-1');
    expect(fishArgs).toContain(`set -g fish_history ${fishName}`);
    expect(fishArgs).toContain('set -gx XDG_DATA_HOME "$IMCODES_ORIG_XDG_DATA_HOME"');
    expect(fishArgs).toContain('set -e XDG_DATA_HOME');

    // Shared resolveShellBin on Windows picks process.env.SHELL POSIX shells too + emits Git Bash --rcfile
    const origPlatform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const driver = new ShellDriver();
      vi.stubEnv('SHELL', 'C:\\Program Files\\Git\\bin\\bash.exe');
      expect(resolveShellBin()).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
      const winPosix = shellHistoryEnv('deck_sub_win_bash', 'shell');
      expect(winPosix.HISTFILE).toBe(join(dir, 'deck_sub_win_bash.history'));
      expect(winPosix.IMCODES_SHELL_HISTFILE).toBe(winPosix.HISTFILE);
      const winPosixCmd = driver.buildLaunchCommand('deck_sub_win_bash');
      const expectedWinRc = join(dir, 'bash-rc.sh').replace(/\\/g, '/');
      expect(winPosixCmd).toBe(`"C:\\Program Files\\Git\\bin\\bash.exe" --rcfile "${expectedWinRc}"`);
      const explicitGitBashCmd = driver.buildLaunchCommand('deck_sub_win_bash2', {
        shellBin: 'C:\\Program Files\\Git\\bin\\bash.exe',
      });
      expect(explicitGitBashCmd).toBe(`"C:\\Program Files\\Git\\bin\\bash.exe" --rcfile "${expectedWinRc}"`);

      // Native Windows shells keep {} and unchanged launch commands without --rcfile/-C
      vi.stubEnv('SHELL', '');
      vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
      expect(shellHistoryEnv('deck_sub_cmd_default', 'shell')).toEqual({});
      expect(shellHistoryEnv('deck_sub_pwsh', 'shell', 'powershell.exe')).toEqual({});
      expect(shellHistoryEnv('deck_sub_pwsh7', 'shell', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toEqual({});
      expect(driver.buildLaunchCommand('deck_sub_cmd_default')).toBe('C:\\Windows\\System32\\cmd.exe');
      expect(driver.buildLaunchCommand('deck_sub_pwsh', { shellBin: 'powershell.exe' })).toBe('powershell.exe');
      expect(driver.buildLaunchCommand('deck_sub_pwsh7', { shellBin: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' })).toBe(
        '"C:\\Program Files\\PowerShell\\7\\pwsh.exe"',
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
    }

    // Non-shell agent sessions receive no HISTFILE override
    expect(shellHistoryEnv('deck_proj_brain', 'claude-code')).toEqual({});
    expect(shellHistoryEnv('deck_sub_codex', 'codex')).toEqual({});
    expect(shellHistoryEnv('deck_sub_oc', 'opencode')).toEqual({});
    expect(shellHistoryEnv('deck_sub_script', 'script')).toEqual({});
    expect(isShellLikeAgentType('shell')).toBe(true);
    expect(isShellLikeAgentType('script')).toBe(true);
    expect(isShellLikeAgentType('claude-code')).toBe(false);
  });

  it('sanitizes traversal and unusual session names without collisions', () => {
    const dir = resolve(resolveShellHistoryDir());
    const weirdNames = ['../../.ssh/authorized_keys', '..', '.', 'foo/bar', 'foo..bar', '中文 session!'];
    const paths = weirdNames.map((name) => resolveShellHistoryFilePath(name)!);

    for (const target of paths) {
      expect(target).toBeTruthy();
      const rel = relative(dir, target);
      expect(rel.startsWith('..')).toBe(false);
      expect(rel.includes('/')).toBe(false);
      expect(rel.includes('\\')).toBe(false);
      expect(basename(target).startsWith('.')).toBe(false);
    }
    expect(new Set(paths).size).toBe(weirdNames.length);
    expect(resolveShellHistoryFilePath('')).toBeUndefined();
    expect(resolveShellHistoryFilePath('   ')).toBeUndefined();
    expect(sanitizeShellHistorySessionName('../../etc/passwd')).not.toContain('..');
  });

  it('cleanupShellHistoryFile removes only target file, tolerates ENOENT and non-ENOENT I/O errors cleanly during stopProject', async () => {
    const env1 = shellHistoryEnv('deck_proj_sh1', 'shell', '/bin/bash');
    const env2 = shellHistoryEnv('deck_other_sh2', 'shell', '/bin/bash');
    writeFileSync(env1.HISTFILE, 'ls -la\n', 'utf8');
    writeFileSync(env2.HISTFILE, 'pwd\n', 'utf8');

    cleanupShellHistoryFile('deck_proj_sh1');
    expect(existsSync(env1.HISTFILE)).toBe(false);
    expect(existsSync(env2.HISTFILE)).toBe(true);
    expect(readFileSync(env2.HISTFILE, 'utf8')).toBe('pwd\n');

    // Missing file is a no-op
    expect(() => cleanupShellHistoryFile('deck_sub_nonexistent')).not.toThrow();

    // Non-ENOENT error (EISDIR at history file path) logs warning and must NOT break stopProject / removeSession
    mkdirSync(env1.HISTFILE);
    storeMocks.records.set('deck_proj_sh1', {
      name: 'deck_proj_sh1',
      projectName: 'proj',
      role: 'w1',
      agentType: 'shell',
      projectDir: stateDir,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const stopRes = await stopProject('proj');
    expect(stopRes.ok).toBe(true);
    expect(stopRes.failed).toEqual([]);
    expect(storeMocks.records.has('deck_proj_sh1')).toBe(false);
    expect(readFileSync(env2.HISTFILE, 'utf8')).toBe('pwd\n');
  });

  it('ProcessSessionRuntime sends verbatim:true for shell/script and preserves default for agent sessions', async () => {
    const longCmd = 'echo ' + 'a'.repeat(250);
    const shellRt = new ProcessSessionRuntime('deck_sub_sh1', 'shell');
    const scriptRt = new ProcessSessionRuntime('deck_sub_sc1', 'script');
    const claudeRt = new ProcessSessionRuntime('deck_proj_w1', 'claude-code');

    await shellRt.send(longCmd);
    await scriptRt.send(longCmd);
    await claudeRt.send('hello');

    expect(tmuxMocks.sendKeys).toHaveBeenNthCalledWith(1, 'deck_sub_sh1', longCmd, { verbatim: true });
    expect(tmuxMocks.sendKeys).toHaveBeenNthCalledWith(2, 'deck_sub_sc1', longCmd, { verbatim: true });
    expect(tmuxMocks.sendKeys).toHaveBeenNthCalledWith(3, 'deck_proj_w1', 'hello');
  });

  it('launchSession persists shellBin, restartSession/respawnSession preserve shellBin & isolated HISTFILE, and pending/cross-vendor handoff never injects into shell/script', async () => {
    const projectDir = join(stateDir, 'proj');
    mkdirSync(projectDir, { recursive: true });

    // Pre-existing pending cross-vendor handoff on a session later launched as shell MUST NOT be injected
    storeMocks.records.set('deck_proj_sh1', {
      name: 'deck_proj_sh1',
      projectName: 'proj',
      role: 'w1',
      agentType: 'claude-code',
      projectDir,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      crossVendorHandoff: {
        pending: {
          text: 'DO_NOT_INJECT_PENDING_HANDOFF',
          sourceAgentType: 'claude-code',
          sourceRuntimeType: 'process',
          cutoff: { epoch: 1, seq: 1, ts: 100 },
          createdAt: 100,
          tokenCount: 5,
        },
      },
    });

    await launchSession({
      name: 'deck_proj_sh1',
      projectName: 'proj',
      role: 'w1',
      agentType: 'shell',
      projectDir,
      shellBin: '/bin/zsh',
      description: 'Agent-style description that must never enter shell',
      identityPrompt: 'Identity contract line\n'.repeat(20),
    });
    await new Promise((r) => setTimeout(r, 30));

    const expectedHist = join(stateDir, 'shell-history', 'deck_proj_sh1.history');
    expect(tmuxMocks.newSession).toHaveBeenCalledWith(
      'deck_proj_sh1',
      expect.stringContaining('/bin/zsh'),
      expect.objectContaining({
        env: expect.objectContaining({ HISTFILE: expectedHist, ZDOTDIR: join(stateDir, 'shell-history', 'zdotdir') }),
      }),
    );
    expect(tmuxMocks.sendKeys).not.toHaveBeenCalled();
    expect(commandHandlerMocks.prepareProcessSessionPrivateWriter).not.toHaveBeenCalled();
    expect(commandHandlerMocks.privateWrite).not.toHaveBeenCalled();

    const stored = storeMocks.records.get('deck_proj_sh1');
    expect(stored?.shellBin).toBe('/bin/zsh');
    expect(stored?.appliedIdentityHash).toBeUndefined();
    expect(stored?.crossVendorHandoff?.pending).toBeUndefined();

    // restartSession forwards persisted shellBin & isolated HISTFILE without injecting context
    await restartSession(stored);
    await new Promise((r) => setTimeout(r, 20));
    expect(tmuxMocks.newSession.mock.calls[1]?.[1]).toContain('/bin/zsh');
    expect((tmuxMocks.newSession.mock.calls[1] as any)?.[2]?.env?.HISTFILE).toBe(expectedHist);
    expect(tmuxMocks.sendKeys).not.toHaveBeenCalled();

    // respawnSession preserves shellBin & HISTFILE and never calls identity resolver
    writeFileSync(expectedHist, 'echo first-run\n', 'utf8');
    await respawnSession(storeMocks.records.get('deck_proj_sh1'));
    await new Promise((r) => setTimeout(r, 20));
    expect(tmuxMocks.respawnPane).toHaveBeenCalledWith(
      'deck_proj_sh1',
      expect.stringContaining(`export HISTFILE='${expectedHist}'`),
    );
    expect(tmuxMocks.respawnPane.mock.calls[0]?.[1]).toContain('/bin/zsh');
    expect(tmuxMocks.sendKeys).not.toHaveBeenCalled();
    expect(identityResolverMock.resolveEffectiveIdentityPrompt).not.toHaveBeenCalled();
    expect(readFileSync(expectedHist, 'utf8')).toBe('echo first-run\n');

    // relaunchSessionWithSettings switching FROM claude-code TO shell (even with handoff:true) MUST NOT build or inject handoff
    storeMocks.records.set('deck_switch_proj_w1', {
      name: 'deck_switch_proj_w1',
      projectName: 'switch_proj',
      role: 'w1',
      agentType: 'claude-code',
      projectDir,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      crossVendorHandoff: {
        pending: {
          text: 'STALE_PENDING',
          sourceAgentType: 'claude-code',
          sourceRuntimeType: 'process',
          cutoff: { epoch: 1, seq: 1, ts: 100 },
          createdAt: 100,
          tokenCount: 4,
        },
      },
    });
    await relaunchSessionWithSettings(storeMocks.records.get('deck_switch_proj_w1'), {
      agentType: 'shell',
      handoff: true,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(commandHandlerMocks.prepareProcessSessionPrivateWriter).not.toHaveBeenCalled();
    expect(commandHandlerMocks.privateWrite).not.toHaveBeenCalled();
    expect(storeMocks.records.get('deck_switch_proj_w1')?.crossVendorHandoff?.pending).toBeUndefined();

    // Positive control: claude-code -> codex relaunch still delivers handoff via private writer,
    // and launching claude-code still injects [Context — absorb silently...]
    storeMocks.records.set('deck_cc_to_codex_w1', {
      name: 'deck_cc_to_codex_w1',
      projectName: 'cc_to_codex',
      role: 'w1',
      agentType: 'claude-code',
      projectDir,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    tmuxMocks.capturePane.mockResolvedValue(['❯ ']);
    await relaunchSessionWithSettings(storeMocks.records.get('deck_cc_to_codex_w1'), {
      agentType: 'codex',
      handoff: true,
    });
    await vi.waitFor(() => {
      expect(commandHandlerMocks.prepareProcessSessionPrivateWriter).toHaveBeenCalledWith('deck_cc_to_codex_w1');
      expect(commandHandlerMocks.privateWrite).toHaveBeenCalledWith('HANDOFF_PACK_CONTENT');
      expect(identityResolverMock.resolveEffectiveIdentityPrompt).toHaveBeenCalled();
      expect(storeMocks.records.get('deck_cc_to_codex_w1')?.crossVendorHandoff?.pending).toBeUndefined();
    }, { timeout: 3000 });
  });

  it('real interactive bash with synthetic .bashrc resetting HISTFILE keeps sh1/sh2/shared completely isolated', () => {
    const fakeHome = join(stateDir, 'fake-home');
    mkdirSync(fakeHome, { recursive: true });
    const sharedHist = join(fakeHome, '.bash_history');
    writeFileSync(sharedHist, 'echo SHARED_UNTOUCHED\n', 'utf8');
    // Hostile .bashrc tries to force HISTFILE back to shared ~/.bash_history and exports a marker proving RC loaded
    writeFileSync(join(fakeHome, '.bashrc'), `export HISTFILE="${sharedHist}"\nexport RC_LOADED_MARKER=yes\n`, 'utf8');

    const driver = new ShellDriver();
    const cmd1 = driver.buildLaunchCommand('deck_sub_real1', { shellBin: '/bin/bash' });
    const cmd2 = driver.buildLaunchCommand('deck_sub_real2', { shellBin: '/bin/bash' });
    const env1 = shellHistoryEnv('deck_sub_real1', 'shell', '/bin/bash');
    const env2 = shellHistoryEnv('deck_sub_real2', 'shell', '/bin/bash');

    const runInteractiveBash = (launchCmd: string, extraEnv: Record<string, string>, scriptInput: string) =>
      runInteractivePtyShell({
        label: 'bash',
        launchCmd,
        env: { ...process.env, HOME: fakeHome, ...extraEnv },
        startupDelaySec: 0.25,
        rawInput: scriptInput,
        useCtty: false,
      });

    const out1 = runInteractiveBash(cmd1, env1, 'echo RC=$RC_LOADED_MARKER\necho ONLY_IN_SH1_TOKEN\nexit\n');
    const out2 = runInteractiveBash(cmd2, env2, 'history\necho ONLY_IN_SH2_TOKEN\nexit\n');
    const out1Restart = runInteractiveBash(cmd1, env1, 'history\nexit\n');

    expect(out1).toContain('RC=yes');
    expect(out2).not.toContain('SHARED_UNTOUCHED');
    expect(out2).not.toContain('ONLY_IN_SH1_TOKEN');
    expect(out1Restart).toContain('ONLY_IN_SH1_TOKEN');
    expect(out1Restart).not.toContain('SHARED_UNTOUCHED');
    expect(out1Restart).not.toContain('ONLY_IN_SH2_TOKEN');
    expect(readFileSync(sharedHist, 'utf8')).toBe('echo SHARED_UNTOUCHED\n');
    expect(readFileSync(env1.HISTFILE, 'utf8')).toContain('ONLY_IN_SH1_TOKEN');
    expect(readFileSync(env1.HISTFILE, 'utf8')).not.toContain('ONLY_IN_SH2_TOKEN');
    expect(readFileSync(env2.HISTFILE, 'utf8')).toContain('ONLY_IN_SH2_TOKEN');
    expect(readFileSync(env2.HISTFILE, 'utf8')).not.toContain('ONLY_IN_SH1_TOKEN');
  });

  it('zsh wrapper preserves relocated ZDOTDIR from .zshenv/.zprofile so later .zshrc still enforces per-session HISTFILE', () => {
    const fakeHome = join(stateDir, 'zsh-home');
    const relocatedDir = join(fakeHome, '.config', 'zsh');
    mkdirSync(relocatedDir, { recursive: true });
    const sharedZshHist = join(fakeHome, '.zsh_history');
    writeFileSync(sharedZshHist, ': 1:0;echo SHARED_ZSH\n', 'utf8');

    // User ~/.zshenv relocates ZDOTDIR without having set ZDOTDIR beforehand.
    writeFileSync(join(fakeHome, '.zshenv'), `export ZDOTDIR="${relocatedDir}"\nexport ZSH_ENV_RAN=yes\n`, 'utf8');
    // Relocated .zshrc relies on $ZDOTDIR pointing to relocatedDir AND tries to force HISTFILE back to shared.
    writeFileSync(join(relocatedDir, 'extra.zsh'), 'export ZSH_EXTRA_RAN=yes\n', 'utf8');
    writeFileSync(
      join(relocatedDir, '.zshrc'),
      `. "$ZDOTDIR/extra.zsh"\nexport HISTFILE="${sharedZshHist}"\nexport ZSH_RC_RAN=yes\n`,
      'utf8',
    );
    writeFileSync(join(relocatedDir, '.zlogin'), 'export ZSH_LOGIN_RAN=yes\n', 'utf8');

    vi.stubEnv('ZDOTDIR', '');
    const zshEnv = shellHistoryEnv('deck_sub_zsh_reloc', 'shell', '/bin/zsh');

    const runZshSequence = (loginFlag: 0 | 1) => {
      const script = [
        `__opt_interactive=1`,
        `__opt_login=${loginFlag}`,
        `eval '[() {
          if test "$1" = "!" && test "$2" = "-o"; then
            case "$3" in
              interactive) test "$__opt_interactive" -eq 0 && return 0 || return 1 ;;
              login) test "$__opt_login" -eq 0 && return 0 || return 1 ;;
            esac
          elif test "$1" = "-o"; then
            case "$2" in
              interactive) test "$__opt_interactive" -eq 1 && return 0 || return 1 ;;
              login) test "$__opt_login" -eq 1 && return 0 || return 1 ;;
            esac
          fi
          local args=("$@")
          local n=\${#args[@]}
          if test "$n" -ge 1 && test "\${args[$((n-1))]}" = "]"; then
            unset "args[$((n-1))]"
          fi
          builtin test "\${args[@]}"
        }'`,
        `. "$ZDOTDIR/.zshenv"`,
        loginFlag ? `. "$ZDOTDIR/.zprofile"` : '',
        `. "$ZDOTDIR/.zshrc"`,
        loginFlag ? `. "$ZDOTDIR/.zlogin"` : '',
        `printf 'HISTFILE=%s\\nZDOTDIR=%s\\nFLAGS=%s:%s:%s:%s\\n' "$HISTFILE" "\${ZDOTDIR:-UNSET}" "\${ZSH_ENV_RAN:-no}" "\${ZSH_RC_RAN:-no}" "\${ZSH_EXTRA_RAN:-no}" "\${ZSH_LOGIN_RAN:-no}"`,
      ].filter(Boolean).join('\n');

      const res = spawnSync('bash', ['-c', script], {
        env: {
          PATH: process.env.PATH,
          HOME: fakeHome,
          ...zshEnv,
        },
        encoding: 'utf8',
      });
      expect(res.status).toBe(0);
      return res.stdout;
    };

    const nonLoginOut = runZshSequence(0);
    expect(nonLoginOut).toContain(`HISTFILE=${zshEnv.HISTFILE}`);
    expect(nonLoginOut).toContain(`ZDOTDIR=${relocatedDir}`);
    expect(nonLoginOut).toContain('FLAGS=yes:yes:yes:no');

    const loginOut = runZshSequence(1);
    expect(loginOut).toContain(`HISTFILE=${zshEnv.HISTFILE}`);
    expect(loginOut).toContain(`ZDOTDIR=${relocatedDir}`);
    expect(loginOut).toContain('FLAGS=yes:yes:yes:yes');
  });

  function setupRealFishFixture(suffix: string) {
    const fishCheck = spawnSync('which', ['fish'], { encoding: 'utf8' });
    if (fishCheck.status !== 0 || !fishCheck.stdout.trim()) return null;
    const fishBin = fishCheck.stdout.trim();

    const fakeHome = join(stateDir, `fish-home-${suffix}`);
    const fakeCfg = join(fakeHome, '.config', 'fish');
    const fakeSharedData = join(fakeHome, '.local', 'share', 'fish');
    const fakeUserXdgData = join(fakeHome, 'custom-xdg-data');
    mkdirSync(fakeCfg, { recursive: true });
    mkdirSync(fakeSharedData, { recursive: true });
    mkdirSync(join(fakeUserXdgData, 'myapp'), { recursive: true });
    mkdirSync(join(fakeHome, '.local', 'share', 'myapp'), { recursive: true });
    writeFileSync(join(fakeUserXdgData, 'myapp', 'token.txt'), 'ORIG_XDG_READ_OK', 'utf8');
    writeFileSync(join(fakeHome, '.local', 'share', 'myapp', 'token.txt'), 'DEFAULT_LOCAL_READ_OK', 'utf8');

    const sharedFishHist = join(fakeSharedData, 'fish_history');
    writeFileSync(sharedFishHist, '- cmd: echo SHARED_FISH_UNTOUCHED\n  when: 1700000000\n', 'utf8');
    // Hostile config.fish forces fish_history back to shared name and sets marker proving config.fish still loads.
    writeFileSync(
      join(fakeCfg, 'config.fish'),
      'set -gx FISH_CFG_MARKER yes\nset -gx fish_history fish\n',
      'utf8',
    );

    const runInteractiveFish = (launchCmd: string, extraEnv: Record<string, string>, commands: string[]) =>
      runInteractivePtyShell({
        label: 'fish',
        launchCmd,
        env: {
          PATH: process.env.PATH,
          HOME: fakeHome,
          TERM: 'xterm-256color',
          XDG_CONFIG_HOME: join(fakeHome, '.config'),
          ...extraEnv,
        },
        startupDelaySec: 0.4,
        commands,
        useCtty: true,
      });

    const childReadCmd =
      'python3 -c "import os; print(\'SET=\' + str(\'XDG_DATA_HOME\' in os.environ) + \':\' + open(os.path.join(os.environ.get(\'XDG_DATA_HOME\', os.path.expanduser(\'~/.local/share\')), \'myapp\', \'token.txt\')).read())"';

    return { fishBin, fakeSharedData, fakeUserXdgData, sharedFishHist, runInteractiveFish, childReadCmd };
  }

  it('real interactive fish with shared config.fish keeps sh1/sh2/shared isolated and cleans only target session file', () => {
    const fixture = setupRealFishFixture('xdg');
    if (!fixture) return;
    const { fishBin, fakeUserXdgData, sharedFishHist, runInteractiveFish, childReadCmd } = fixture;

    const driver = new ShellDriver();
    const s1 = 'deck_sub_fish_real1';
    const s2 = 'deck-sub-fish-real2';
    const cmd1 = driver.buildLaunchCommand(s1, { shellBin: fishBin });
    const cmd2 = driver.buildLaunchCommand(s2, { shellBin: fishBin });

    vi.stubEnv('XDG_DATA_HOME', fakeUserXdgData);
    const env1 = shellHistoryEnv(s1, 'shell', fishBin);
    const env2 = shellHistoryEnv(s2, 'shell', fishBin);
    const hist1 = resolveFishHistoryFilePath(s1)!;
    const hist2 = resolveFishHistoryFilePath(s2)!;

    const out1 = runInteractiveFish(cmd1, env1, [
      'echo CFG=$FISH_CFG_MARKER HIST=$fish_history',
      childReadCmd,
      'echo ONLY_IN_FISH_1',
    ]);
    const out2 = runInteractiveFish(cmd2, env2, ['history', 'echo ONLY_IN_FISH_2']);
    const out1Restart = runInteractiveFish(cmd1, env1, ['history']);

    expect(out1).toContain(`CFG=yes HIST=${resolveFishHistoryName(s1)}`);
    expect(out1).toContain('SET=True:ORIG_XDG_READ_OK');
    expect(out2).not.toContain('SHARED_FISH_UNTOUCHED');
    expect(out2).not.toContain('ONLY_IN_FISH_1');
    expect(out1Restart).toContain('ONLY_IN_FISH_1');
    expect(out1Restart).not.toContain('SHARED_FISH_UNTOUCHED');
    expect(out1Restart).not.toContain('ONLY_IN_FISH_2');
    expect(readFileSync(sharedFishHist, 'utf8')).toBe('- cmd: echo SHARED_FISH_UNTOUCHED\n  when: 1700000000\n');
    expect(existsSync(join(fakeUserXdgData, 'fish', `${resolveFishHistoryName(s1)}_history`))).toBe(false);
    expect(readFileSync(hist1, 'utf8')).toContain('ONLY_IN_FISH_1');
    expect(readFileSync(hist1, 'utf8')).not.toContain('ONLY_IN_FISH_2');
    expect(readFileSync(hist2, 'utf8')).toContain('ONLY_IN_FISH_2');
    expect(readFileSync(hist2, 'utf8')).not.toContain('ONLY_IN_FISH_1');

    // Closing s1 deletes only s1's Fish history file, preserving s2's file.
    cleanupShellHistoryFile(s1);
    expect(existsSync(hist1)).toBe(false);
    expect(existsSync(hist2)).toBe(true);
  }, 45_000);

  it('real interactive fish with XDG_DATA_HOME unset keeps session history isolated and persists across restart', () => {
    const fixture = setupRealFishFixture('unset');
    if (!fixture) return;
    const { fishBin, fakeSharedData, sharedFishHist, runInteractiveFish, childReadCmd } = fixture;

    const driver = new ShellDriver();
    const sUnset = 'deck_sub_fish_unset';
    const cmdUnset = driver.buildLaunchCommand(sUnset, { shellBin: fishBin });

    const origXdg = process.env.XDG_DATA_HOME;
    delete process.env.XDG_DATA_HOME;
    let envUnset: Record<string, string>;
    try {
      envUnset = shellHistoryEnv(sUnset, 'shell', fishBin);
    } finally {
      if (origXdg !== undefined) process.env.XDG_DATA_HOME = origXdg;
    }

    const histUnset = resolveFishHistoryFilePath(sUnset)!;
    const outUnset1 = runInteractiveFish(cmdUnset, envUnset, [childReadCmd, 'echo ONLY_IN_FISH_UNSET']);
    const outUnsetRestart = runInteractiveFish(cmdUnset, envUnset, ['history']);

    expect(outUnset1).toContain('SET=False:DEFAULT_LOCAL_READ_OK');
    expect(outUnsetRestart).toContain('ONLY_IN_FISH_UNSET');
    expect(readFileSync(sharedFishHist, 'utf8')).toBe('- cmd: echo SHARED_FISH_UNTOUCHED\n  when: 1700000000\n');
    expect(existsSync(join(fakeSharedData, `${resolveFishHistoryName(sUnset)}_history`))).toBe(false);
    expect(readFileSync(histUnset, 'utf8')).toContain('ONLY_IN_FISH_UNSET');
  }, 45_000);

  it.each([
    { label: 'bash', useCtty: false, rawInput: 'exit\n' },
    { label: 'fish', useCtty: true, commands: [] as string[] },
  ])('waits for child cleanup after early PTY EOF/EIO ($label)', ({ label, useCtty, rawInput, commands }) => {
    const sentinel = join(stateDir, `early-pty-close-${label}.txt`);
    const childPy = join(stateDir, `early-pty-child-${label}.py`);
    writeFileSync(
      childPy,
      [
        'import os, sys, time',
        'buf = ""',
        'while "exit" not in buf:',
        '    ch = sys.stdin.read(1)',
        '    if not ch:',
        '        break',
        '    buf += ch',
        'for fd in (0, 1, 2):',
        '    os.close(fd)',
        'time.sleep(0.2)',
        `with open(${JSON.stringify(sentinel)}, "w", encoding="utf-8") as fh:`,
        '    fh.write("CLEAN_EXIT_OK")',
      ].join('\n'),
      'utf8',
    );
    const launchCmd = `exec python3 ${JSON.stringify(childPy)}`;
    runInteractivePtyShell({
      label,
      launchCmd,
      env: { PATH: process.env.PATH, HOME: stateDir },
      startupDelaySec: 0.1,
      rawInput,
      commands,
      useCtty,
      timeoutSec: 5.0,
    });
    expect(readFileSync(sentinel, 'utf8')).toBe('CLEAN_EXIT_OK');
  });
});
