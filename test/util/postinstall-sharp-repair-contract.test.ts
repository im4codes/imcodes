import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { spawnSyncMock, fakeWindowsCliPaths } = vi.hoisted(() => ({
  spawnSyncMock: vi.fn(),
  fakeWindowsCliPaths: new Set<string>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    // Windows candidates are synthetic; don't accidentally use the CI
    // runner's real npm-cli.js at a conventional installation path.
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      typeof path === 'string' && path.endsWith('\\npm-cli.js')
        ? fakeWindowsCliPaths.has(path) : actual.existsSync(path),
  };
});

vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}));

let pkgRoot: string;
let npmCli: string;
const requiredDeps = ['sharp', 'detect-libc', 'semver', '@img/colour'];
const importFailure = { status: 1, signal: null, stderr: "Cannot find package 'sharp'", stdout: '' };
const importOk = { status: 0, signal: null, stderr: '', stdout: '' };
const npmArgs = () => ['install', '--no-save', '--ignore-scripts', '--global=false', '--prefix', pkgRoot,
  '--include=optional', '--no-audit', '--no-fund', '--omit=dev', 'sharp@0.35.5'];

function writeDepPackage(dep: string) {
  const depDir = join(pkgRoot, 'node_modules', dep);
  mkdirSync(depDir, { recursive: true });
  writeFileSync(join(depDir, 'package.json'), JSON.stringify({ name: dep }));
}

async function importScriptExpectExit() {
  await expect(import('../../src/util/postinstall-sharp-repair.js')).rejects.toThrow('exit:0');
}

describe('postinstall sharp repair contracts', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    fakeWindowsCliPaths.clear();
    pkgRoot = mkdtempSync(join(tmpdir(), 'imc-sharp-repair-'));
    npmCli = join(pkgRoot, 'fake-npm-cli.js');
    vi.spyOn(process, 'cwd').mockReturnValue(pkgRoot);
    vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    delete process.env.npm_execpath;
    delete process.env.IMCODES_NPM_BIN;
    delete process.env.IMCODES_POSTINSTALL_DEBUG;
    spawnSyncMock.mockReturnValue({ status: 0, signal: null, error: undefined, stdout: Buffer.from(''), stderr: Buffer.from('') });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(pkgRoot, { recursive: true, force: true });
  });

  it('skips repair inside a development checkout', async () => {
    mkdirSync(join(pkgRoot, '.git'), { recursive: true });
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });

    await importScriptExpectExit();

    expect(console.log).toHaveBeenCalledWith('[imcodes:postinstall] dev checkout detected — skipping sharp repair');
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('skips repair when the published package dist marker is absent', async () => {
    await importScriptExpectExit();

    expect(console.log).toHaveBeenCalledWith(`[imcodes:postinstall] no dist/ at cwd=${pkgRoot} — skipping`);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('does not spawn npm when every sharp runtime dependency is present', async () => {
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    for (const dep of requiredDeps) writeDepPackage(dep);

    await importScriptExpectExit();

    expect(spawnSyncMock).toHaveBeenCalledTimes(1); // actual import probe, not npm
  });

  it('repairs missing sharp dependencies using npm_execpath through the current node binary', async () => {
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    mkdirSync(join(pkgRoot, 'node_modules', 'sharp'), { recursive: true });
    writeDepPackage('semver');
    process.env.npm_execpath = npmCli;
    spawnSyncMock.mockReturnValueOnce(importFailure);

    await importScriptExpectExit();

    expect(existsSync(join(pkgRoot, 'node_modules', 'sharp'))).toBe(false);
    expect(spawnSyncMock).toHaveBeenCalledWith(
      process.execPath,
      [npmCli, ...npmArgs()],
      expect.objectContaining({
        cwd: pkgRoot,
        shell: false,
      }),
    );
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('sharp subtree broken'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('transformers import verified'));
  });

  it.each([
    ['npm', 'npm', ''],
    ['npm.cmd', 'npm.cmd', ''],
    ['C:\\Program Files\\nodejs\\npm.cmd', 'npm.cmd', 'C:\\Program Files\\nodejs'],
    ['D:\\custom tools\\npm.bat', 'npm.bat', 'D:\\custom tools'],
    ['', 'npm.cmd', ''],
  ])('uses Windows shell PATH lookup for %s and logs non-fatal repair failures', async (configured, command, directory) => {
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    if (configured) vi.stubEnv('IMCODES_NPM_BIN', configured);
    vi.stubEnv('PATH', undefined);
    vi.stubEnv('Path', 'C:\\Windows\\System32');
    vi.stubEnv('NPM_CONFIG_PREFIX', 'C:\\unrelated prefix');
    spawnSyncMock.mockReturnValueOnce(importFailure).mockReturnValueOnce({ status: 7, signal: null, stderr: '' });
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    await importScriptExpectExit();

    const call = spawnSyncMock.mock.calls[1];
    expect(call[0]).toBe(command);
    expect(call[1]).toEqual(npmArgs().filter((_, i) => i !== 4 && i !== 5));
    expect(call[2]).toMatchObject({
      cwd: pkgRoot, shell: true,
      env: {
        PATH: directory ? `${directory};C:\\Windows\\System32` : 'C:\\Windows\\System32',
        npm_config_prefix: pkgRoot,
      },
    });
    expect(Object.keys(call[2].env).filter(k => k.toLowerCase() === 'path')).toEqual(['PATH']);
    expect(Object.keys(call[2].env).filter(k => k.toLowerCase() === 'npm_config_prefix')).toEqual(['npm_config_prefix']);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('sharp repair FAILED'));
  });

  it.each([
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
    'C:\\Program Files\\lib\\node_modules\\npm\\bin\\npm-cli.js',
  ])('prefers the actual npm-cli.js in either Windows installation layout (%s)', async (cli) => {
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    vi.stubEnv('IMCODES_NPM_BIN', 'C:\\Program Files\\nodejs\\npm.cmd');
    fakeWindowsCliPaths.add(cli);
    spawnSyncMock.mockReturnValueOnce(importFailure);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    await importScriptExpectExit();

    expect(spawnSyncMock).toHaveBeenCalledWith(process.execPath, [cli, ...npmArgs()], expect.objectContaining({ shell: false, cwd: pkgRoot }));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('transformers import verified'));
  });

  it.each(['C:\\Program Files\\npm.exe', 'D:\\tools\\npm.com'])('preserves direct spawning of Windows native executable %s', async command => {
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    vi.stubEnv('IMCODES_NPM_BIN', command);
    spawnSyncMock.mockReturnValueOnce(importFailure);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    await importScriptExpectExit();

    expect(spawnSyncMock).toHaveBeenCalledWith(command, npmArgs(), expect.objectContaining({ shell: false, cwd: pkgRoot }));
  });

  it('detects a missing platform binary even with every package.json present, and requires a successful re-import', async () => {
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    for (const dep of requiredDeps) writeDepPackage(dep);
    spawnSyncMock.mockReturnValueOnce({ ...importFailure, stderr: 'Could not load the sharp module using the linux-x64 runtime' })
      .mockReturnValueOnce(importOk).mockReturnValueOnce(importFailure);
    await importScriptExpectExit();
    expect(spawnSyncMock).toHaveBeenCalledTimes(3);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Transformers import still fails'));
  });

  it('does not reinstall sharp for an unrelated missing module', async () => {
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    spawnSyncMock.mockReturnValueOnce({ ...importFailure, stderr: "Cannot find package '@huggingface/transformers'" });
    await importScriptExpectExit();
    expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Cannot find package '@huggingface/transformers'"));
  });

  it('does not claim success on a denied npm spawn and returns a strict failure for upgrade/manual repair', async () => {
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    spawnSyncMock.mockReturnValueOnce(importFailure).mockReturnValueOnce({
      status: null, signal: null, stderr: '', error: Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
    });
    const originalArgv = process.argv;
    process.argv = [...originalArgv, '--strict'];
    try {
      await expect(import('../../src/util/postinstall-sharp-repair.js')).rejects.toThrow('exit:1');
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('EACCES: permission denied'));
    } finally {
      process.argv = originalArgv;
    }
  });
});
