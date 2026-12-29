import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyDaemonLaunchTarget,
  reconcileBundledDaemonOnStartup,
  type BundledDaemonExecResult,
} from '../src/bundled-daemon-sync.js';

function createMemoryFs(initialFiles: Record<string, string | Buffer>) {
  const files = new Map<string, string | Buffer>(
    Object.entries(initialFiles).map(([k, v]) => [k, v]),
  );
  const dirs = new Set<string>();
  const written: Array<{ path: string; data: string | Buffer }> = [];

  return {
    files,
    written,
    existsSync: (filePath: string) => files.has(filePath),
    readFileSync: (filePath: string, _encoding: 'utf8') => {
      const value = files.get(filePath);
      if (value === undefined) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      return typeof value === 'string' ? value : value.toString('utf8');
    },
    writeFileSync: (filePath: string, data: string | Buffer) => {
      files.set(filePath, data);
      written.push({ path: filePath, data });
    },
    mkdirSync: (dirPath: string) => {
      dirs.add(dirPath);
    },
    renameSync: (oldPath: string, newPath: string) => {
      const value = files.get(oldPath);
      if (value === undefined) throw Object.assign(new Error(`ENOENT: ${oldPath}`), { code: 'ENOENT' });
      files.set(newPath, value);
      files.delete(oldPath);
    },
    statSync: (_filePath: string) => ({ mode: 0o100644 }),
  };
}

function makeMacPlist(programArgs: string[], opts: { label?: string; pathEnv?: string } = {}): string {
  const label = opts.label ?? 'imcodes.daemon';
  const pathEnv = opts.pathEnv ?? '/usr/bin:/bin:/usr/sbin:/sbin';
  const argLines = programArgs.map((arg) => `    <string>${arg}</string>`).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${label}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argLines,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${pathEnv}</string>`,
    '    <key>KEEP_ME</key>',
    '    <string>yes</string>',
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

const MAC_RESOURCES = '/Applications/IM.codes.app/Contents/Resources';
const MAC_RT_ROOT = `${MAC_RESOURCES}/daemon-runtime`;
const MAC_NODE = `${MAC_RT_ROOT}/bin/node`;
const MAC_ENTRY = `${MAC_RT_ROOT}/package/dist/src/index.js`;
const MAC_BOOTSTRAP = `${MAC_RT_ROOT}/package/bin/imcodes-launch.mjs`;
const MAC_PKG = `${MAC_RT_ROOT}/package/package.json`;
const MAC_HOME = '/Users/test';
const MAC_IMCODES_HOME = '/Users/test/.imcodes';
const MAC_PLIST = '/Users/test/Library/LaunchAgents/imcodes.daemon.plist';

const WIN_RESOURCES = 'C:\\Program Files\\IM.codes\\resources';
const WIN_RT_ROOT = `${WIN_RESOURCES}\\daemon-runtime`;
const WIN_NODE = `${WIN_RT_ROOT}\\node.exe`;
const WIN_ENTRY = `${WIN_RT_ROOT}\\package\\dist\\src\\index.js`;
const WIN_PKG = `${WIN_RT_ROOT}\\package\\package.json`;
const WIN_HOME = 'C:\\Users\\test';
const WIN_IMCODES_HOME = 'C:\\Users\\test\\.imcodes';
const WIN_WATCHDOG = `${WIN_IMCODES_HOME}\\daemon-watchdog.cmd`;
const WIN_VBS = `${WIN_IMCODES_HOME}\\daemon-launcher.vbs`;

describe('bundled-daemon-sync', () => {
  it('restarts macOS bundled daemon after Squirrel.Mac in-place update when running version is older', async () => {
    const fs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.11337' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [MAC_BOOTSTRAP]: 'mjs',
      [MAC_PLIST]: makeMacPlist([MAC_NODE, MAC_BOOTSTRAP, 'start', '--foreground']),
    });
    const execCalls: Array<{ file: string; args: string[] }> = [];
    const exec = vi.fn(async (file: string, args: string[]): Promise<BundledDaemonExecResult> => {
      execCalls.push({ file, args });
      return { status: 0, stdout: '', stderr: '' };
    });
    const onStateChanged = vi.fn();

    const result = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      uid: 501,
      ...fs,
      isPidAlive: () => true,
      exec,
      onStateChanged,
    });

    expect(result).toEqual({
      action: 'restarted',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.11337',
    });
    expect(execCalls).toEqual([
      { file: 'launchctl', args: ['kickstart', '-k', 'gui/501/imcodes.daemon'] },
    ]);
    expect(fs.written).toHaveLength(0);
    expect(onStateChanged).toHaveBeenCalledTimes(1);
  });

  it('migrates macOS legacy SEA plist to bundled daemon-runtime and preserves user env vars', async () => {
    const legacySea = `${MAC_RESOURCES}/imcodes`;
    const fs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.12000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [MAC_BOOTSTRAP]: 'mjs',
      [`${MAC_RESOURCES}/bin`]: 'dir',
      [legacySea]: 'sea',
      [MAC_PLIST]: makeMacPlist([legacySea, 'start', '--foreground'], {
        pathEnv: '/usr/bin:/bin',
      }),
    });
    const execCalls: Array<{ file: string; args: string[] }> = [];
    const exec = vi.fn(async (file: string, args: string[]): Promise<BundledDaemonExecResult> => {
      execCalls.push({ file, args });
      return { status: 0, stdout: '', stderr: '' };
    });

    const result = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      uid: 501,
      ...fs,
      isPidAlive: () => true,
      exec,
    });

    expect(result).toEqual({
      action: 'refreshed_and_restarted',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.12000',
    });
    const updatedPlist = fs.readFileSync(MAC_PLIST, 'utf8');
    expect(updatedPlist).toContain(`<string>${MAC_NODE}</string>`);
    expect(updatedPlist).toContain(`<string>${MAC_BOOTSTRAP}</string>`);
    expect(updatedPlist).toContain('<key>KEEP_ME</key>');
    expect(updatedPlist).toContain('<string>yes</string>');
    expect(updatedPlist).toContain(`${MAC_RT_ROOT}/bin`);
    expect(updatedPlist).toContain(`${MAC_RESOURCES}/bin`);
    expect(updatedPlist).toContain('/usr/bin:/bin');
    expect(execCalls).toEqual([
      { file: 'launchctl', args: ['bootout', 'gui/501/imcodes.daemon'] },
      { file: 'launchctl', args: ['bootstrap', 'gui/501', MAC_PLIST] },
    ]);
  });

  it('refreshes and restarts Windows bundled daemon when older fallback runtime is running', async () => {
    const oldNode = `${WIN_IMCODES_HOME}\\daemon-runtime\\releases\\2026.12.11000\\node.exe`;
    const oldEntry = `${WIN_IMCODES_HOME}\\daemon-runtime\\releases\\2026.12.11000\\package\\dist\\src\\index.js`;
    const fs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{"serverId":"srv-1"}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [oldNode]: 'old',
      [oldEntry]: 'old',
      [WIN_WATCHDOG]: `@echo off\r\ncall "${oldNode}" "${oldEntry}" start --foreground >> "%IMCODES_HOME%\\watchdog.log" 2>&1\r\n`,
    });
    const execCalls: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const exec = vi.fn(async (file: string, args: string[], opts: { env?: NodeJS.ProcessEnv }): Promise<BundledDaemonExecResult> => {
      execCalls.push({ file, args, env: opts.env });
      return { status: 0, stdout: '', stderr: '' };
    });

    const result = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...fs,
      isPidAlive: () => true,
      exec,
    });

    expect(result).toEqual({
      action: 'refreshed_and_restarted',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.11000',
    });
    // Server binding is untouched.
    expect(fs.readFileSync(`${WIN_IMCODES_HOME}\\server.json`, 'utf8')).toBe('{"serverId":"srv-1"}');
    // Watchdog has NO UTF-8 BOM and points to bundled node.exe + entry.
    const watchdogBytes = fs.files.get(WIN_WATCHDOG);
    expect(typeof watchdogBytes === 'string' && watchdogBytes.startsWith('@echo off')).toBe(true);
    expect(String(watchdogBytes)).toContain(`call "${WIN_NODE}" "${WIN_ENTRY}" start --foreground`);
    // VBS launcher encoded as UTF-16 LE with BOM.
    const vbsBuf = fs.files.get(WIN_VBS) as Buffer;
    expect(vbsBuf.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    // Stop command scopes strictly to bundled runtime roots via env vars (no arbitrary node.exe kill).
    const psCall = execCalls.find((c) => c.file === 'powershell.exe');
    expect(psCall).toBeDefined();
    expect(psCall?.env?.IMCODES_SYNC_RT_PREFIX).toBe(`${WIN_RT_ROOT}\\`);
    expect(psCall?.env?.IMCODES_SYNC_SEA_EXE).toBe(`${WIN_RESOURCES}\\imcodes.exe`);
    expect(psCall?.args.join(' ')).not.toContain('IMCODES_SYNC_PID');
    expect(execCalls.some((c) => c.file === 'schtasks' && c.args.join(' ') === '/Run /TN imcodes-daemon')).toBe(true);
  });

  it('falls back to detached wscript/node start on Windows when schtasks fails', async () => {
    const fs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [WIN_WATCHDOG]: `@echo off\r\ncall "${WIN_NODE}" "${WIN_ENTRY}" start --foreground >> "%IMCODES_HOME%\\watchdog.log" 2>&1\r\n`,
      [WIN_VBS]: 'vbs',
    });
    const spawnDetached = vi.fn();
    const exec = vi.fn(async (file: string): Promise<BundledDaemonExecResult> => {
      if (file === 'schtasks') return { status: 1, stdout: '', stderr: 'not found' };
      return { status: 0, stdout: '', stderr: '' };
    });

    const result = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...fs,
      isPidAlive: () => true,
      exec,
      spawnDetached,
    });

    expect(result.action).toBe('restarted');
    expect(spawnDetached).toHaveBeenCalledWith('wscript.exe', [WIN_VBS], expect.any(Object));
  });

  it('NEVER downgrades when running R2-upgraded ~/.imcodes/daemon-runtime is newer than bundled runtime', async () => {
    const newerNode = `${MAC_IMCODES_HOME}/daemon-runtime/releases/2026.12.13000/bin/node`;
    const newerEntry = `${MAC_IMCODES_HOME}/daemon-runtime/releases/2026.12.13000/package/dist/src/index.js`;
    const originalPlist = makeMacPlist([newerNode, newerEntry, 'start', '--foreground']);
    const fs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.13000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [newerNode]: 'bin',
      [newerEntry]: 'js',
      [MAC_PLIST]: originalPlist,
    });
    const exec = vi.fn(async (): Promise<BundledDaemonExecResult> => ({ status: 0, stdout: '', stderr: '' }));

    const result = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      ...fs,
      isPidAlive: () => true,
      exec,
    });

    expect(result).toEqual({
      action: 'up_to_date',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.13000',
    });
    expect(exec).not.toHaveBeenCalled();
    expect(fs.written).toHaveLength(0);
    expect(fs.readFileSync(MAC_PLIST, 'utf8')).toBe(originalPlist);
  });

  it('NEVER touches global npm i -g imcodes or dev checkout daemons on macOS and Windows', async () => {
    const macGlobalPlist = makeMacPlist([
      '/opt/homebrew/bin/node',
      '/opt/homebrew/lib/node_modules/imcodes/dist/src/index.js',
      'start',
      '--foreground',
    ]);
    const macFs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 1234, version: '2026.12.10000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [MAC_PLIST]: macGlobalPlist,
    });
    const exec = vi.fn(async (): Promise<BundledDaemonExecResult> => ({ status: 0, stdout: '', stderr: '' }));

    const macRes = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      ...macFs,
      isPidAlive: () => true,
      exec,
    });
    expect(macRes.action).toBe('skipped_non_bundled');
    expect(exec).not.toHaveBeenCalled();
    expect(macFs.written).toHaveLength(0);

    const winGlobalWatchdog = '@echo off\r\ncall "C:\\Users\\test\\AppData\\Roaming\\npm\\imcodes.cmd" start --foreground\r\n';
    const winFs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 1234, version: '2026.12.10000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [WIN_WATCHDOG]: winGlobalWatchdog,
    });
    const winRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...winFs,
      isPidAlive: () => true,
      exec,
    });
    expect(winRes.action).toBe('skipped_non_bundled');
    expect(exec).not.toHaveBeenCalled();
    expect(winFs.written).toHaveLength(0);

    // Dev checkout classification safety check
    expect(classifyDaemonLaunchTarget('/home/dev/codedeck/dist/src/index.js', MAC_IMCODES_HOME, MAC_RESOURCES)).toBe('non_bundled');
    expect(classifyDaemonLaunchTarget('/Applications/IM.codes.app/Contents/Resources/daemon-runtime/package/node_modules/imcodes-helper/index.js', MAC_IMCODES_HOME, MAC_RESOURCES)).toBe('bundled');
  });

  it('skips cleanly when an upgrade lock is already active', async () => {
    for (const lockName of ['daemon-runtime-upgrade.lock.d', 'upgrade.lock']) {
      const fs = createMemoryFs({
        [`${MAC_IMCODES_HOME}/server.json`]: '{}',
        [`${MAC_IMCODES_HOME}/${lockName}`]: 'locked',
        [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
        [MAC_NODE]: 'bin',
        [MAC_ENTRY]: 'js',
        [MAC_PLIST]: makeMacPlist([MAC_NODE, MAC_ENTRY, 'start', '--foreground']),
      });
      const exec = vi.fn(async (): Promise<BundledDaemonExecResult> => ({ status: 0, stdout: '', stderr: '' }));
      const res = await reconcileBundledDaemonOnStartup({
        platform: 'darwin',
        resourcesPath: MAC_RESOURCES,
        homeDir: MAC_HOME,
        imcodesHome: MAC_IMCODES_HOME,
        plistPath: MAC_PLIST,
        ...fs,
        exec,
      });
      expect(res.action).toBe('skipped_upgrade_in_progress');
      expect(exec).not.toHaveBeenCalled();
    }
  });

  it('verifies installer.nsh keeps UTF-8 BOM and scopes process stop strictly to $INSTDIR bundled daemon paths', () => {
    const nshPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'installer.nsh');
    const raw = readFileSync(nshPath);
    expect(raw.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const text = raw.toString('utf8');
    expect(text).toContain('!macro customCheckAppRunning');
    expect(text).toContain('StartsWith($$rtPrefix');
    expect(text).toContain('Equals($$seaExe');
    expect(text).toContain('nsis-pc-app-upgrade');
    expect(text).toContain('/TIMEOUT=10000');
    expect(text).toContain('/TIMEOUT=5000');
    expect(text).not.toContain('taskkill /IM node.exe');
    expect(text).not.toContain('taskkill /F /IM node.exe');
  });
});
