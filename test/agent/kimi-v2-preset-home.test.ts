import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AcpClientConnection, AcpClientHandlers } from '../../src/agent/providers/acp-client-adapter.js';

const { mockSpawn, mockKillProcessTree, state } = vi.hoisted(() => {
  const state = {
    handlers: null as AcpClientHandlers | null,
    connQueue: [] as Array<Record<string, ReturnType<typeof vi.fn>>>,
    symlinkFileError: null as (Error & { code?: string }) | null,
    readFileErrorPath: null as string | null,
    children: [] as Array<EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      pid: number;
      exitCode: number | null;
      signalCode: string | null;
      killed: boolean;
      kill: ReturnType<typeof vi.fn>;
    }>,
  };
  return {
    mockSpawn: vi.fn(),
    mockKillProcessTree: vi.fn(async (child: { killed?: boolean; exitCode?: number | null; emit?: (ev: string, ...args: unknown[]) => void }) => {
      if (child) {
        child.killed = true;
        child.exitCode = 0;
        child.emit?.('exit', 0, null);
      }
    }),
    state,
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:fs')>();
  return {
    ...orig,
    symlinkSync: ((target: Parameters<typeof orig.symlinkSync>[0], linkPath: Parameters<typeof orig.symlinkSync>[1], type?: Parameters<typeof orig.symlinkSync>[2]) => {
      if (state.symlinkFileError && type === 'file') {
        throw state.symlinkFileError;
      }
      return orig.symlinkSync(target, linkPath, type);
    }) as typeof orig.symlinkSync,
    readFileSync: ((filePath: Parameters<typeof orig.readFileSync>[0], ...args: unknown[]) => {
      if (state.readFileErrorPath && String(filePath) === state.readFileErrorPath) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return (orig.readFileSync as (...a: unknown[]) => unknown)(filePath, ...args);
    }) as typeof orig.readFileSync,
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  return { ...orig, spawn: mockSpawn };
});

vi.mock('../../src/agent/providers/acp-client-adapter.js', () => ({
  createAcpClientConnection: vi.fn((handlers: AcpClientHandlers) => {
    state.handlers = handlers;
    return (state.connQueue.shift() ?? makeMockConn()) as unknown as AcpClientConnection;
  }),
}));

vi.mock('../../src/util/kill-process-tree.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/util/kill-process-tree.js')>();
  return { ...orig, killProcessTree: mockKillProcessTree };
});

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn() },
}));

import {
  applyIsolatedKimiHomeEnv,
  materializeIsolatedKimiCredentialFile,
  mirrorKimiResumeViewEntry,
  readKimiEnvValue,
  resolveKimiBaseHomeDir,
  shouldSkipKimiResumeViewEntry,
} from '../../src/agent/providers/kimi-home-env.js';
import { KimiV2Provider } from '../../src/agent/providers/kimi-v2.js';

function makeFakeChild() {
  const emitter = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    exitCode: number | null;
    signalCode: string | null;
    killed: boolean;
    kill: ReturnType<typeof vi.fn>;
  };
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.pid = 51515 + state.children.length;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.killed = false;
  emitter.kill = vi.fn(() => {
    emitter.killed = true;
    return true;
  });
  return emitter;
}

function makeMockConn(overrides: Record<string, unknown> = {}) {
  return {
    initialize: vi.fn(async () => ({
      protocolVersion: 1,
      agentInfo: { name: 'Kimi Code CLI', version: '2.11.1' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { list: {}, resume: {}, close: {} },
      },
    })),
    newSession: vi.fn(async () => ({ sessionId: `kimi-sess-${state.children.length}` })),
    resumeSession: vi.fn(async () => ({ configOptions: [] })),
    closeSession: vi.fn(async () => ({})),
    ...overrides,
  };
}

function makePreset(provider = 'qwen-preset', apiKey = 'preset-secret-key') {
  return {
    provider,
    providerType: 'openai_legacy' as const,
    baseUrl: 'https://example.invalid/v1',
    apiKey,
    model: 'qwen3.8-27b',
    contextWindow: 131_072,
    models: [{ id: 'qwen3.8-27b', contextWindow: 131_072 }],
  };
}

describe('kimi-home-env helpers', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  it('resolves KIMI_CODE_HOME > KIMI_SHARE_DIR > ~/.kimi-code > binary in .kimi-code > ~/.kimi', () => {
    const home = makeTempDir('imcodes-kimi-home-prio-');
    const codeHome = path.join(home, 'custom-code-home');
    const shareDir = path.join(home, 'custom-share-dir');
    const dotKimiCode = path.join(home, '.kimi-code');
    const dotKimi = path.join(home, '.kimi');

    // Neither dir nor env var exists: binary outside .kimi-code -> legacy ~/.kimi
    expect(resolveKimiBaseHomeDir({}, { executable: '/usr/local/bin/kimi', prependArgs: [] }, { homeDir: home, platform: 'linux' }))
      .toBe(dotKimi);

    // Neither dir nor env var exists: binary inside .kimi-code -> ~/.kimi-code
    expect(resolveKimiBaseHomeDir({}, { executable: path.join(home, '.kimi-code', 'bin', 'kimi'), prependArgs: [] }, { homeDir: home, platform: 'linux' }))
      .toBe(dotKimiCode);

    // Windows node.exe shim with script under .kimi-code
    expect(
      resolveKimiBaseHomeDir(
        {},
        { executable: 'node.exe', prependArgs: ['C:\\Users\\imtest\\.kimi-code\\node_modules\\@moonshot-ai\\kimi-code\\dist\\cli.js'] },
        { homeDir: home, platform: 'win32' },
      ),
    ).toBe(dotKimiCode);

    // Only legacy ~/.kimi exists (even if a foreign binary lives under .kimi-code) -> legacy ~/.kimi
    mkdirSync(dotKimi, { recursive: true });
    expect(
      resolveKimiBaseHomeDir(
        {},
        { executable: '/opt/other/.kimi-code/bin/kimi', prependArgs: [] },
        { homeDir: home, platform: 'linux' },
      ),
    ).toBe(dotKimi);

    // Both ~/.kimi and ~/.kimi-code exist -> prefers ~/.kimi-code
    mkdirSync(dotKimiCode, { recursive: true });
    expect(resolveKimiBaseHomeDir({}, undefined, { homeDir: home, platform: 'linux' }))
      .toBe(dotKimiCode);

    // Explicit KIMI_SHARE_DIR overrides directory detection
    expect(resolveKimiBaseHomeDir({ KIMI_SHARE_DIR: shareDir }, undefined, { homeDir: home, platform: 'linux' }))
      .toBe(shareDir);

    // Explicit KIMI_CODE_HOME overrides KIMI_SHARE_DIR
    expect(
      resolveKimiBaseHomeDir(
        { KIMI_CODE_HOME: codeHome, KIMI_SHARE_DIR: shareDir },
        undefined,
        { homeDir: home, platform: 'linux' },
      ),
    ).toBe(codeHome);
  });

  it('uses Windows case-insensitive lookup and POSIX exact lookup', () => {
    const home = makeTempDir('imcodes-kimi-home-case-');
    const lowerCodeHome = path.join(home, 'lower-code-home');
    const lowerShareDir = path.join(home, 'lower-share-dir');

    expect(
      readKimiEnvValue({ kimi_code_home: lowerCodeHome }, 'KIMI_CODE_HOME', 'win32'),
    ).toBe(lowerCodeHome);
    expect(
      readKimiEnvValue({ kimi_code_home: lowerCodeHome, KIMI_CODE_HOME: 'exact' }, 'KIMI_CODE_HOME', 'win32'),
    ).toBe('exact');
    expect(
      readKimiEnvValue({ kimi_code_home: lowerCodeHome }, 'KIMI_CODE_HOME', 'linux'),
    ).toBeUndefined();

    expect(
      resolveKimiBaseHomeDir({ kimi_code_home: lowerCodeHome, kimi_share_dir: lowerShareDir }, undefined, { homeDir: home, platform: 'win32' }),
    ).toBe(lowerCodeHome);
    expect(
      resolveKimiBaseHomeDir({ kimi_code_home: lowerCodeHome, kimi_share_dir: lowerShareDir }, undefined, { homeDir: home, platform: 'linux' }),
    ).toBe(path.join(home, '.kimi'));
  });

  it('deduplicates opposite-case KIMI_CODE_HOME and KIMI_SHARE_DIR on Windows', () => {
    const isolated = '/tmp/isolated-kimi';
    const winEnv = applyIsolatedKimiHomeEnv(
      {
        kimi_code_home: 'C:\\stale\\code',
        Kimi_Share_Dir: 'C:\\stale\\share',
        KEEP_ME: '1',
      },
      isolated,
      'win32',
    );
    expect(winEnv.KIMI_CODE_HOME).toBe(isolated);
    expect(winEnv.KIMI_SHARE_DIR).toBe(isolated);
    expect(winEnv.KEEP_ME).toBe('1');
    expect(Object.keys(winEnv).filter((k) => k.toLowerCase() === 'kimi_code_home')).toEqual(['KIMI_CODE_HOME']);
    expect(Object.keys(winEnv).filter((k) => k.toLowerCase() === 'kimi_share_dir')).toEqual(['KIMI_SHARE_DIR']);

    const posixEnv = applyIsolatedKimiHomeEnv({ KIMI_CODE_HOME: '/old/code', KIMI_SHARE_DIR: '/old/share' }, isolated, 'linux');
    expect(posixEnv.KIMI_CODE_HOME).toBe(isolated);
    expect(posixEnv.KIMI_SHARE_DIR).toBe(isolated);
  });

  it('skips kimi.json, logs, and locks when mirroring resume metadata views', () => {
    expect(shouldSkipKimiResumeViewEntry('kimi.json', 'linux')).toBe(true);
    expect(shouldSkipKimiResumeViewEntry('logs', 'linux')).toBe(true);
    expect(shouldSkipKimiResumeViewEntry('locks', 'linux')).toBe(true);
    expect(shouldSkipKimiResumeViewEntry('Locks', 'win32')).toBe(true);
    expect(shouldSkipKimiResumeViewEntry('Locks', 'linux')).toBe(false);
    expect(shouldSkipKimiResumeViewEntry('sessions', 'linux')).toBe(false);
    expect(shouldSkipKimiResumeViewEntry('credentials', 'linux')).toBe(false);
    expect(shouldSkipKimiResumeViewEntry('config.toml', 'linux')).toBe(false);
  });
});

describe('KimiV2Provider preset & resume home isolation', () => {
  const savedEnv = {
    KIMI_CODE_HOME: process.env.KIMI_CODE_HOME,
    KIMI_SHARE_DIR: process.env.KIMI_SHARE_DIR,
    HOME: process.env.HOME,
  };
  let tempDirs: string[] = [];

  beforeEach(() => {
    mockSpawn.mockReset();
    mockKillProcessTree.mockClear();
    state.handlers = null;
    state.connQueue = [];
    state.symlinkFileError = null;
    state.readFileErrorPath = null;
    state.children = [];
    mockSpawn.mockImplementation(() => {
      const child = makeFakeChild();
      state.children.push(child);
      return child;
    });
    delete process.env.KIMI_CODE_HOME;
    delete process.env.KIMI_SHARE_DIR;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    state.symlinkFileError = null;
    state.readFileErrorPath = null;
    if (savedEnv.KIMI_CODE_HOME !== undefined) process.env.KIMI_CODE_HOME = savedEnv.KIMI_CODE_HOME;
    else delete process.env.KIMI_CODE_HOME;
    if (savedEnv.KIMI_SHARE_DIR !== undefined) process.env.KIMI_SHARE_DIR = savedEnv.KIMI_SHARE_DIR;
    else delete process.env.KIMI_SHARE_DIR;
    if (savedEnv.HOME !== undefined) process.env.HOME = savedEnv.HOME;
    else delete process.env.HOME;

    for (const dir of tempDirs.splice(0)) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        /* ignore */
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  it('injects both KIMI_CODE_HOME and KIMI_SHARE_DIR for kimiLlm presets and preserves ~/.kimi-code/sessions without touching config.toml', async () => {
    const fakeHome = makeTempDir('imcodes-kimi2-home-');
    const projCwd = makeTempDir('imcodes-kimi2-cwd-');
    const kimiCodeDir = path.join(fakeHome, '.kimi-code');
    const sessionsDir = path.join(kimiCodeDir, 'sessions');
    const sentinelSessionFile = path.join(sessionsDir, 'existing-session.jsonl');
    const userConfigPath = path.join(kimiCodeDir, 'config.toml');
    const originalUserConfig = 'default_model = "kimi-k2.5"\n';
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(sentinelSessionFile, '{"keep":true}\n', { mode: 0o600 });
    writeFileSync(userConfigPath, originalUserConfig, { mode: 0o600 });

    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    process.env.HOME = fakeHome;

    const provider = new KimiV2Provider();
    await provider.connect({});

    // Concurrent presets with distinct configs get isolated temp dirs
    await provider.createSession({
      sessionKey: 'preset-a',
      cwd: projCwd,
      kimiLlm: makePreset('preset-a', 'secret-a'),
    });
    await provider.createSession({
      sessionKey: 'preset-b',
      cwd: projCwd,
      kimiLlm: makePreset('preset-b', 'secret-b'),
    });

    expect(mockSpawn).toHaveBeenCalledTimes(2);
    const envA = (mockSpawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env;
    const envB = (mockSpawn.mock.calls[1]![2] as { env: NodeJS.ProcessEnv }).env;

    expect(envA.KIMI_SHARE_DIR).toBeTruthy();
    expect(envA.KIMI_CODE_HOME).toBe(envA.KIMI_SHARE_DIR);
    expect(envB.KIMI_SHARE_DIR).toBeTruthy();
    expect(envB.KIMI_CODE_HOME).toBe(envB.KIMI_SHARE_DIR);
    expect(envA.KIMI_SHARE_DIR).not.toBe(envB.KIMI_SHARE_DIR);
    expect(envA.KIMI_CODE_HOME).not.toBe(kimiCodeDir);

    const shareDirA = envA.KIMI_SHARE_DIR!;
    const shareDirB = envB.KIMI_SHARE_DIR!;
    expect(statSync(shareDirA).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(shareDirA, 'config.toml')).mode & 0o777).toBe(0o600);
    expect(readFileSync(path.join(shareDirA, 'config.toml'), 'utf8')).toContain('secret-a');
    expect(readFileSync(path.join(shareDirB, 'config.toml'), 'utf8')).toContain('secret-b');
    expect(lstatSync(path.join(shareDirA, 'sessions')).isSymbolicLink()).toBe(true);
    expect(realpathSync(path.join(shareDirA, 'sessions'))).toBe(realpathSync(sessionsDir));
    expect(readFileSync(userConfigPath, 'utf8')).toBe(originalUserConfig);

    // Ending preset A removes only shareDirA without touching shareDirB or user's real sessions/
    await provider.endSession('preset-a');
    expect(existsSync(shareDirA)).toBe(false);
    expect(existsSync(shareDirB)).toBe(true);
    expect(readFileSync(sentinelSessionFile, 'utf8')).toBe('{"keep":true}\n');

    await provider.disconnect();
    expect(existsSync(shareDirB)).toBe(false);
    expect(readFileSync(sentinelSessionFile, 'utf8')).toBe('{"keep":true}\n');
    expect(readFileSync(userConfigPath, 'utf8')).toBe(originalUserConfig);
  });

  it('keeps legacy ~/.kimi resolution intact when only ~/.kimi exists', async () => {
    const fakeHome = makeTempDir('imcodes-kimi1-home-');
    const projCwd = makeTempDir('imcodes-kimi1-cwd-');
    const legacyDir = path.join(fakeHome, '.kimi');
    const legacySessions = path.join(legacyDir, 'sessions');
    const legacyConfig = path.join(legacyDir, 'config.toml');
    mkdirSync(legacySessions, { recursive: true });
    writeFileSync(legacyConfig, 'default_model = "legacy"\n', { mode: 0o600 });

    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    process.env.HOME = fakeHome;

    const provider = new KimiV2Provider();
    await provider.connect({});
    await provider.createSession({ sessionKey: 'legacy-preset', cwd: projCwd, kimiLlm: makePreset() });

    const spawnEnv = (mockSpawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env;
    expect(spawnEnv.KIMI_CODE_HOME).toBe(spawnEnv.KIMI_SHARE_DIR);
    expect(realpathSync(path.join(spawnEnv.KIMI_SHARE_DIR!, 'sessions'))).toBe(realpathSync(legacySessions));
    expect(readFileSync(legacyConfig, 'utf8')).toBe('default_model = "legacy"\n');

    await provider.disconnect();
  });

  it('leaves non-preset KIMI_CODE_HOME/KIMI_SHARE_DIR untouched and sets both while skipping kimi.json/logs/locks for defaultResumeViewCwd', async () => {
    const fakeHome = makeTempDir('imcodes-kimi-resume-home-');
    const projCwd = makeTempDir('imcodes-kimi-resume-cwd-');
    const customCodeHome = path.join(fakeHome, 'custom-kimi-code');
    const pathMd5 = createHash('md5').update(projCwd, 'utf8').digest('hex');
    mkdirSync(path.join(customCodeHome, 'sessions', pathMd5, 'sess-resume-1'), { recursive: true });
    mkdirSync(path.join(customCodeHome, 'credentials'), { recursive: true });
    mkdirSync(path.join(customCodeHome, 'logs'), { recursive: true });
    mkdirSync(path.join(customCodeHome, 'locks'), { recursive: true });
    writeFileSync(path.join(customCodeHome, 'config.toml'), 'default_model = "kimi-k2.5"\n');
    writeFileSync(path.join(customCodeHome, 'kimi.json'), JSON.stringify({ work_dirs: [] }));

    process.env.KIMI_CODE_HOME = customCodeHome;
    const provider = new KimiV2Provider();
    await provider.connect({});

    // Plain non-preset session preserves user's env verbatim
    await provider.createSession({ sessionKey: 'plain-default', cwd: projCwd });
    const plainEnv = (mockSpawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env;
    expect(plainEnv.KIMI_CODE_HOME).toBe(customCodeHome);
    expect(plainEnv.KIMI_SHARE_DIR).toBeUndefined();

    // Resume view isolates kimi.json, sets both env vars, and skips logs/locks
    await provider.createSession({
      sessionKey: 'resume-view',
      cwd: projCwd,
      resumeId: 'sess-resume-1',
      strictResume: true,
    });
    const resumeEnv = (mockSpawn.mock.calls[1]![2] as { env: NodeJS.ProcessEnv }).env;
    const viewDir = resumeEnv.KIMI_SHARE_DIR!;
    expect(resumeEnv.KIMI_CODE_HOME).toBe(viewDir);
    expect(viewDir).not.toBe(customCodeHome);
    expect(lstatSync(path.join(viewDir, 'sessions')).isSymbolicLink()).toBe(true);
    expect(lstatSync(path.join(viewDir, 'credentials')).isSymbolicLink()).toBe(true);
    expect(lstatSync(path.join(viewDir, 'config.toml')).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(viewDir, 'logs'))).toBe(false);
    expect(existsSync(path.join(viewDir, 'locks'))).toBe(false);
    expect(readFileSync(path.join(customCodeHome, 'kimi.json'), 'utf8')).toBe(JSON.stringify({ work_dirs: [] }));

    await provider.disconnect();
    expect(existsSync(viewDir)).toBe(false);
  });

  it('gracefully falls back when baseShareDir is missing or read-only', async () => {
    const root = makeTempDir('imcodes-kimi-ro-');
    const projCwd = makeTempDir('imcodes-kimi-ro-cwd-');
    const roBase = path.join(root, 'ro-base');
    mkdirSync(roBase, { recursive: true });
    chmodSync(roBase, 0o555);

    const provider = new KimiV2Provider();
    await provider.connect({});
    await provider.createSession({
      sessionKey: 'ro-preset',
      cwd: projCwd,
      env: { KIMI_CODE_HOME: roBase },
      kimiLlm: makePreset('ro-preset', 'ro-secret'),
    });
    const roEnv = (mockSpawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env;
    const roShareDir = roEnv.KIMI_SHARE_DIR!;
    expect(roEnv.KIMI_CODE_HOME).toBe(roShareDir);
    expect(readFileSync(path.join(roShareDir, 'config.toml'), 'utf8')).toContain('ro-secret');
    expect(existsSync(path.join(roShareDir, 'credentials', 'kimi-code.json'))).toBe(true);

    // Missing base dir under non-writable parent
    const roParent = path.join(root, 'ro-parent');
    mkdirSync(roParent, { recursive: true });
    chmodSync(roParent, 0o555);
    const missingBase = path.join(roParent, 'missing-kimi-code');
    await provider.createSession({
      sessionKey: 'missing-preset',
      cwd: projCwd,
      env: { KIMI_CODE_HOME: missingBase },
      kimiLlm: makePreset('missing-preset', 'missing-secret'),
    });
    const missingEnv = (mockSpawn.mock.calls[1]![2] as { env: NodeJS.ProcessEnv }).env;
    const missingShareDir = missingEnv.KIMI_SHARE_DIR!;
    expect(missingEnv.KIMI_CODE_HOME).toBe(missingShareDir);
    expect(readFileSync(path.join(missingShareDir, 'config.toml'), 'utf8')).toContain('missing-secret');
    expect(existsSync(path.join(missingShareDir, 'credentials', 'kimi-code.json'))).toBe(true);

    chmodSync(roBase, 0o700);
    chmodSync(roParent, 0o700);
    await provider.disconnect();
  });

  it('falls back to a private 0o600 copy in defaultResumeViewCwd when file symlinks fail (Windows EPERM) and fails loudly if config.toml cannot be copied', async () => {
    const fakeHome = makeTempDir('imcodes-kimi-eperm-home-');
    const projCwd = makeTempDir('imcodes-kimi-eperm-cwd-');
    const kimiCodeDir = path.join(fakeHome, '.kimi-code');
    const pathMd5 = createHash('md5').update(projCwd, 'utf8').digest('hex');
    const srcConfigPath = path.join(kimiCodeDir, 'config.toml');
    const srcMcpPath = path.join(kimiCodeDir, 'mcp.json');
    const originalConfig = 'default_model = "kimi-k2.5"\n';
    const originalMcp = '{"mcpServers":{}}\n';

    mkdirSync(path.join(kimiCodeDir, 'sessions', pathMd5, 'sess-eperm-1'), { recursive: true });
    mkdirSync(path.join(kimiCodeDir, 'credentials'), { recursive: true });
    mkdirSync(path.join(kimiCodeDir, 'logs'), { recursive: true });
    mkdirSync(path.join(kimiCodeDir, 'locks'), { recursive: true });
    writeFileSync(srcConfigPath, originalConfig, { mode: 0o600 });
    writeFileSync(srcMcpPath, originalMcp, { mode: 0o600 });
    writeFileSync(path.join(kimiCodeDir, 'kimi.json'), JSON.stringify({ work_dirs: [] }));

    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    process.env.HOME = fakeHome;
    state.symlinkFileError = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });

    const provider = new KimiV2Provider();
    await provider.connect({});
    await provider.createSession({
      sessionKey: 'resume-eperm',
      cwd: projCwd,
      resumeId: 'sess-eperm-1',
      strictResume: true,
    });

    const resumeEnv = (mockSpawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env;
    const viewDir = resumeEnv.KIMI_SHARE_DIR!;
    expect(resumeEnv.KIMI_CODE_HOME).toBe(viewDir);
    expect(lstatSync(path.join(viewDir, 'sessions')).isSymbolicLink()).toBe(true);
    expect(lstatSync(path.join(viewDir, 'credentials')).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(viewDir, 'logs'))).toBe(false);
    expect(existsSync(path.join(viewDir, 'locks'))).toBe(false);

    const viewConfigPath = path.join(viewDir, 'config.toml');
    const viewMcpPath = path.join(viewDir, 'mcp.json');
    expect(lstatSync(viewConfigPath).isSymbolicLink()).toBe(false);
    expect(statSync(viewConfigPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(viewConfigPath, 'utf8')).toBe(originalConfig);
    expect(lstatSync(viewMcpPath).isSymbolicLink()).toBe(false);
    expect(statSync(viewMcpPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(viewMcpPath, 'utf8')).toBe(originalMcp);

    writeFileSync(viewConfigPath, 'default_model = "mutated"\n', { mode: 0o600 });
    expect(readFileSync(srcConfigPath, 'utf8')).toBe(originalConfig);
    await provider.disconnect();

    // If config.toml cannot be symlinked OR read for copying, fail explicitly instead of booting empty config.
    const viewDirFail = makeTempDir('imcodes-kimi-eperm-fail-');
    state.readFileErrorPath = srcConfigPath;
    expect(() => mirrorKimiResumeViewEntry(kimiCodeDir, viewDirFail, 'config.toml', 'win32'))
      .toThrow(/Failed to mirror Kimi config/i);

    // Auxiliary non-config unreadable files stay non-fatal.
    state.readFileErrorPath = srcMcpPath;
    expect(() => mirrorKimiResumeViewEntry(kimiCodeDir, viewDirFail, 'mcp.json', 'win32')).not.toThrow();
  });

  it('isolates preset credentials/kimi-code.json as standalone 0o600 copies when user credentials already exist', async () => {
    const fakeHome = makeTempDir('imcodes-kimi-cred-iso-home-');
    const projCwd = makeTempDir('imcodes-kimi-cred-iso-cwd-');
    const kimiCodeDir = path.join(fakeHome, '.kimi-code');
    const credsDir = path.join(kimiCodeDir, 'credentials');
    const baseCredPath = path.join(credsDir, 'kimi-code.json');
    const originalCred = JSON.stringify({
      access_token: 'real-user-oauth-token',
      refresh_token: 'real-user-refresh-token',
    });
    mkdirSync(credsDir, { recursive: true });
    mkdirSync(path.join(kimiCodeDir, 'sessions'), { recursive: true });
    writeFileSync(baseCredPath, originalCred, { mode: 0o600 });

    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    process.env.HOME = fakeHome;

    const provider = new KimiV2Provider();
    await provider.connect({});
    await provider.createSession({
      sessionKey: 'preset-cred-a',
      cwd: projCwd,
      kimiLlm: makePreset('preset-cred-a', 'secret-cred-a'),
    });
    await provider.createSession({
      sessionKey: 'preset-cred-b',
      cwd: projCwd,
      kimiLlm: makePreset('preset-cred-b', 'secret-cred-b'),
    });

    const shareDirA = (mockSpawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env.KIMI_SHARE_DIR!;
    const shareDirB = (mockSpawn.mock.calls[1]![2] as { env: NodeJS.ProcessEnv }).env.KIMI_SHARE_DIR!;
    const credA = path.join(shareDirA, 'credentials', 'kimi-code.json');
    const credB = path.join(shareDirB, 'credentials', 'kimi-code.json');

    expect(lstatSync(credA).isSymbolicLink()).toBe(false);
    expect(lstatSync(credB).isSymbolicLink()).toBe(false);
    expect(realpathSync(credA)).not.toBe(realpathSync(baseCredPath));
    expect(realpathSync(credB)).not.toBe(realpathSync(baseCredPath));
    expect(realpathSync(credA)).not.toBe(realpathSync(credB));
    expect(statSync(credA).mode & 0o777).toBe(0o600);
    expect(statSync(credB).mode & 0o777).toBe(0o600);
    expect(readFileSync(credA, 'utf8')).toBe(originalCred);
    expect(readFileSync(credB, 'utf8')).toBe(originalCred);

    // Mutating preset A's credential file cannot affect user's default credential or preset B.
    writeFileSync(credA, '{"access_token":"mutated-by-preset-a"}', { mode: 0o600 });
    expect(readFileSync(baseCredPath, 'utf8')).toBe(originalCred);
    expect(readFileSync(credB, 'utf8')).toBe(originalCred);

    await provider.disconnect();
    expect(readFileSync(baseCredPath, 'utf8')).toBe(originalCred);

    // Unreadable existing credential falls back cleanly to standalone 0o600 placeholder JSON.
    const fallbackTarget = path.join(makeTempDir('imcodes-kimi-cred-fb-'), 'kimi-code.json');
    state.readFileErrorPath = baseCredPath;
    materializeIsolatedKimiCredentialFile(baseCredPath, fallbackTarget);
    expect(lstatSync(fallbackTarget).isSymbolicLink()).toBe(false);
    expect(statSync(fallbackTarget).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(fallbackTarget, 'utf8'))).toMatchObject({ access_token: 'imcodes-preset-local' });
  });
});
