import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyDaemonLaunchTarget,
  reconcileBundledDaemonOnStartup,
  type BundledDaemonExecResult,
} from '../src/bundled-daemon-sync.js';
import {
  buildWindowsInspectProcessScript,
  buildWindowsStopDaemonScript,
} from '../src/bundled-daemon-sync-helpers.js';

/**
 * Strict PowerShell lexical/quote/delimiter validator (catches backslash-escaped
 * quotes like `\"` inside double-quoted strings, which PowerShell treats as a
 * literal closing quote instead of an escape!).
 */
function assertValidPowerShellSyntax(script: string): void {
  const stack: string[] = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (script[i + 1] === "'") {
          i += 1; // PowerShell escaped single quote ''
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '`') {
        i += 1; // PowerShell backtick escape
        continue;
      }
      if (ch === '\\' && script[i + 1] === '"') {
        throw new Error(`Invalid backslash-escaped quote inside PowerShell double-quoted string at index ${i}: ${script.slice(Math.max(0, i - 25), i + 25)}`);
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '(' || ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === ')' || ch === '}' || ch === ']') {
      const expected = ch === ')' ? '(' : ch === '}' ? '{' : '[';
      const top = stack.pop();
      if (top !== expected) {
        throw new Error(`Mismatched PowerShell delimiter '${ch}' at index ${i} (expected match for '${top ?? 'none'}')`);
      }
    }
  }
  if (inSingle) throw new Error('Unclosed PowerShell single-quoted string');
  if (inDouble) throw new Error('Unclosed PowerShell double-quoted string');
  if (stack.length > 0) throw new Error(`Unclosed PowerShell delimiter(s): ${stack.join(', ')}`);
}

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
    readFileBuffer: (filePath: string) => {
      const value = files.get(filePath);
      if (value === undefined) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      return Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value, 'utf8');
    },
    writeFileSync: (filePath: string, data: string | Buffer) => {
      files.set(filePath, data);
      written.push({ path: filePath, data });
    },
    mkdirSync: (dirPath: string, opts?: { recursive?: boolean }) => {
      if (opts?.recursive === false && dirs.has(dirPath)) {
        throw Object.assign(new Error(`EEXIST: ${dirPath}`), { code: 'EEXIST' });
      }
      dirs.add(dirPath);
      files.set(dirPath, '<dir>');
    },
    rmdirSync: (dirPath: string) => {
      for (const key of files.keys()) {
        if (key !== dirPath && (key.startsWith(`${dirPath}/`) || key.startsWith(`${dirPath}\\`))) {
          throw Object.assign(new Error(`ENOTEMPTY: ${dirPath}`), { code: 'ENOTEMPTY' });
        }
      }
      files.delete(dirPath);
      dirs.delete(dirPath);
    },
    rmSync: (targetPath: string, opts?: { recursive?: boolean; force?: boolean }) => {
      if (opts?.recursive) {
        const prefix = targetPath.endsWith('/') || targetPath.endsWith('\\') ? targetPath : `${targetPath}`;
        for (const key of [...files.keys()]) {
          if (key === prefix || key.startsWith(`${prefix}/`) || key.startsWith(`${prefix}\\`)) {
            files.delete(key);
          }
        }
        dirs.delete(targetPath);
        return;
      }
      files.delete(targetPath);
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

function makeMacPlist(
  programArgs: string[],
  opts: { label?: string; pathEnv?: string; imcodesHome?: string } = {},
): string {
  const label = opts.label ?? 'imcodes.daemon';
  const pathEnv = opts.pathEnv ?? '/usr/bin:/bin:/usr/sbin:/sbin';
  const argLines = programArgs.map((arg) => `    <string>${arg}</string>`).join('\n');
  const homeEntry = opts.imcodesHome
    ? `\n    <key>IMCODES_HOME</key>\n    <string>${opts.imcodesHome}</string>`
    : '';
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
    `    <key>KEEP_ME</key>`,
    `    <string>yes</string>${homeEntry}`,
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function makeLaunchctlPrint(opts: { path: string; program: string; args: string[] }): string {
  return [
    `gui/501/imcodes.daemon = {`,
    `  path = ${opts.path}`,
    `  program = ${opts.program}`,
    `  arguments = {`,
    ...opts.args.map((a) => `    ${a}`),
    `  }`,
    `}`,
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

function createWindowsMockExec(opts: {
  taskStatus?: 'owned' | 'missing' | 'foreign' | 'disabled';
  stopOutput?: string;
  stopStatus?: number;
  schtasksStatus?: number;
} = {}) {
  const calls: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const exec = vi.fn(async (file: string, args: string[], execOpts: { env?: NodeJS.ProcessEnv }): Promise<BundledDaemonExecResult> => {
    calls.push({ file, args, env: execOpts.env });
    if (file === 'powershell.exe') {
      const cmd = args.join(' ');
      if (cmd.includes('Schedule.Service')) {
        return { status: 0, stdout: JSON.stringify({ status: opts.taskStatus ?? 'owned' }), stderr: '' };
      }
      if (cmd.includes('Get-MatchedDaemonProcs')) {
        return { status: opts.stopStatus ?? 0, stdout: opts.stopOutput ?? 'STOPPED_CLEAN=1\n', stderr: '' };
      }
    }
    if (file === 'schtasks') {
      return { status: opts.schtasksStatus ?? 0, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  return { calls, exec };
}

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
      if (args[0] === 'print') {
        return {
          status: 0,
          stdout: makeLaunchctlPrint({
            path: MAC_PLIST,
            program: MAC_NODE,
            args: [MAC_NODE, MAC_BOOTSTRAP, 'start', '--foreground'],
          }),
          stderr: '',
        };
      }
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
      inspectProcess: () => ({ commandLine: `${MAC_NODE} ${MAC_BOOTSTRAP} start --foreground` }),
      confirmStarted: async () => true,
      exec,
      onStateChanged,
    });

    expect(result).toEqual({
      action: 'restarted',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.11337',
    });
    expect(execCalls).toEqual([
      { file: 'launchctl', args: ['print', 'gui/501/imcodes.daemon'] },
      { file: 'launchctl', args: ['kickstart', '-k', 'gui/501/imcodes.daemon'] },
    ]);
    expect(fs.written.every((w) => w.path.includes('.owner-') && w.path.endsWith('.tmp'))).toBe(true);
    expect([...fs.files.keys()].some((k) => k.includes('.owner-'))).toBe(false);
    expect(fs.files.has(`${MAC_IMCODES_HOME}/daemon-runtime-upgrade.lock.d`)).toBe(false);
    expect(onStateChanged).toHaveBeenCalledTimes(1);
  });

  it('switches a STOPPED older macOS release plist to the new bundled runtime even when old files still exist', async () => {
    const oldRoot = `${MAC_IMCODES_HOME}/daemon-runtime/releases/2026.12.11000`;
    const oldNode = `${oldRoot}/bin/node`;
    const oldEntry = `${oldRoot}/package/dist/src/index.js`;
    const oldPkg = `${oldRoot}/package/package.json`;
    const fs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.11000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [MAC_BOOTSTRAP]: 'mjs',
      [oldNode]: 'old',
      [oldEntry]: 'old',
      [oldPkg]: JSON.stringify({ version: '2026.12.11000' }),
      [MAC_PLIST]: makeMacPlist([oldNode, oldEntry, 'start', '--foreground']),
    });
    const execCalls: Array<{ file: string; args: string[] }> = [];
    const exec = vi.fn(async (file: string, args: string[]): Promise<BundledDaemonExecResult> => {
      execCalls.push({ file, args });
      if (args[0] === 'print') return { status: 113, stdout: '', stderr: 'not loaded' };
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
      isPidAlive: () => false,
      confirmStarted: async () => true,
      exec,
    });

    expect(result).toEqual({
      action: 'refreshed_and_restarted',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.11000',
    });
    const updatedPlist = fs.readFileSync(MAC_PLIST, 'utf8');
    expect(updatedPlist).toContain(`<string>${MAC_NODE}</string>`);
    expect(updatedPlist).toContain(`<string>${MAC_BOOTSTRAP}</string>`);
    expect(execCalls.some((c) => c.args[0] === 'bootstrap')).toBe(true);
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
      [MAC_PLIST]: makeMacPlist([legacySea, 'start', '--foreground'], { pathEnv: '/usr/bin:/bin' }),
    });
    const execCalls: Array<{ file: string; args: string[] }> = [];
    const exec = vi.fn(async (file: string, args: string[]): Promise<BundledDaemonExecResult> => {
      execCalls.push({ file, args });
      if (args[0] === 'print') {
        return {
          status: 0,
          stdout: makeLaunchctlPrint({ path: MAC_PLIST, program: legacySea, args: [legacySea, 'start', '--foreground'] }),
          stderr: '',
        };
      }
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
      inspectProcess: () => ({ commandLine: `${legacySea} start --foreground` }),
      confirmStarted: async () => true,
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
    expect(updatedPlist).toContain(`${MAC_RT_ROOT}/bin`);
    expect(updatedPlist).toContain(`${MAC_RESOURCES}/bin`);
  });

  it('rolls back macOS plist and returns error when all launchctl reload commands fail', async () => {
    const legacySea = `${MAC_RESOURCES}/imcodes`;
    const originalPlist = makeMacPlist([legacySea, 'start', '--foreground']);
    const fs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.11000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [MAC_BOOTSTRAP]: 'mjs',
      [legacySea]: 'sea',
      [MAC_PLIST]: originalPlist,
    });
    const exec = vi.fn(async (_f: string, args: string[]): Promise<BundledDaemonExecResult> => {
      if (args[0] === 'print') return { status: 113, stdout: '', stderr: 'Could not find service' };
      return { status: 1, stdout: '', stderr: 'failed' };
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
      isPidAlive: () => false,
      exec,
      onStateChanged,
    });

    expect(result).toEqual({
      action: 'error',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.11000',
      detail: 'launchctl_reload_failed',
    });
    expect(fs.readFileSync(MAC_PLIST, 'utf8')).toBe(originalPlist);
    expect(onStateChanged).not.toHaveBeenCalled();
  });

  it('skips macOS when loaded launchd service mismatches disk plist or IMCODES_HOME', async () => {
    const fs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.11000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [MAC_PLIST]: makeMacPlist([MAC_NODE, MAC_ENTRY, 'start', '--foreground']),
    });
    const exec = vi.fn(async (_file: string, args: string[]): Promise<BundledDaemonExecResult> => {
      if (args[0] === 'print') {
        return {
          status: 0,
          stdout: makeLaunchctlPrint({
            path: '/Users/other/Library/LaunchAgents/imcodes.daemon.plist',
            program: '/opt/homebrew/bin/node',
            args: ['/opt/homebrew/bin/node', '/opt/homebrew/lib/node_modules/imcodes/dist/src/index.js'],
          }),
          stderr: '',
        };
      }
      return { status: 0, stdout: '', stderr: '' };
    });

    const mismatch = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      uid: 501,
      ...fs,
      exec,
    });
    expect(mismatch).toEqual({
      action: 'skipped_non_bundled',
      bundledVersion: '2026.12.12000',
      detail: 'loaded_service_path_mismatch',
    });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('NEVER downgrades running newer daemon even when launcher target is missing or legacy SEA (macOS & Windows)', async () => {
    const newerNode = `${MAC_IMCODES_HOME}/daemon-runtime/releases/2026.12.13000/bin/node`;
    const newerEntry = `${MAC_IMCODES_HOME}/daemon-runtime/releases/2026.12.13000/package/dist/src/index.js`;
    // Missing entry file on disk while live daemon runs 2026.12.13000 > bundled 2026.12.12000.
    const macPlist = makeMacPlist([newerNode, newerEntry, 'start', '--foreground']);
    const macFs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.13000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [newerNode]: 'bin',
      // newerEntry intentionally missing!
      [MAC_PLIST]: macPlist,
    });
    const macExec = vi.fn(async (_f: string, args: string[]): Promise<BundledDaemonExecResult> => {
      if (args[0] === 'print') return { status: 113, stdout: '', stderr: '' };
      throw new Error(`must not mutate newer daemon: ${args.join(' ')}`);
    });
    const macRes = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      ...macFs,
      isPidAlive: () => true,
      inspectProcess: () => ({ commandLine: `${newerNode} ${newerEntry} start --foreground` }),
      exec: macExec,
    });
    expect(macRes).toEqual({
      action: 'up_to_date',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.13000',
      detail: 'running_newer_than_bundled',
    });
    expect(macFs.written).toHaveLength(0);

    // Windows live newer version with legacy SEA launcher must also NEVER downgrade.
    const winLegacySea = `${WIN_RESOURCES}\\imcodes.exe`;
    const winWatchdog = `@echo off\r\ncall "${winLegacySea}" start --foreground\r\n`;
    const winFs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.13000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [winLegacySea]: 'sea',
      [WIN_WATCHDOG]: winWatchdog,
    });
    const { exec: winExec, calls: winCalls } = createWindowsMockExec({ taskStatus: 'owned' });
    const winRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...winFs,
      isPidAlive: () => true,
      inspectProcess: () => ({ executablePath: winLegacySea, commandLine: `"${winLegacySea}" start --foreground` }),
      exec: winExec,
    });
    expect(winRes).toEqual({
      action: 'up_to_date',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.13000',
      detail: 'running_newer_than_bundled',
    });
    expect(winFs.written).toHaveLength(0);
    expect(winCalls.some((c) => c.file === 'schtasks' || c.args.join(' ').includes('Stop-Process'))).toBe(false);
  });

  it('refreshes and restarts Windows bundled daemon using exact exe+entry matching and skips custom IMCODES_HOME / foreign task', async () => {
    const oldNode = `${WIN_IMCODES_HOME}\\daemon-runtime\\releases\\2026.12.11000\\node.exe`;
    const oldEntry = `${WIN_IMCODES_HOME}\\daemon-runtime\\releases\\2026.12.11000\\package\\dist\\src\\index.js`;
    const oldPkg = `${WIN_IMCODES_HOME}\\daemon-runtime\\releases\\2026.12.11000\\package\\package.json`;
    const fs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{"serverId":"srv-1"}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [oldNode]: 'old',
      [oldEntry]: 'old',
      [oldPkg]: JSON.stringify({ version: '2026.12.11000' }),
      [WIN_WATCHDOG]: `@echo off\r\ncall "${oldNode}" "${oldEntry}" start --foreground >> "%IMCODES_HOME%\\watchdog.log" 2>&1\r\n`,
    });
    const { calls, exec } = createWindowsMockExec({ taskStatus: 'owned' });

    const result = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...fs,
      isPidAlive: () => true,
      inspectProcess: () => ({
        executablePath: oldNode,
        commandLine: `"${oldNode}" "${oldEntry}" start --foreground`,
        creationDate: '2026-12-29T18:00:00.0000000Z',
      }),
      confirmStarted: async () => true,
      exec,
    });

    expect(result).toEqual({
      action: 'refreshed_and_restarted',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.11000',
    });
    const stopCall = calls.find((c) => c.args.join(' ').includes('Get-MatchedDaemonProcs'));
    expect(stopCall?.env?.IMCODES_SYNC_TARGET_PID).toBe('9001');
    expect(stopCall?.env?.IMCODES_SYNC_TARGET_CREATED).toBe('2026-12-29T18:00:00.0000000Z');
    expect(stopCall?.env?.IMCODES_SYNC_WATCHDOG_PATH).toBe(WIN_WATCHDOG);
    expect(stopCall?.args.join(' ')).toContain('Test-ExactWatchdogCmd');
    expect(stopCall?.args.join(' ')).not.toContain('.IndexOf($wd');
    expect(String(fs.files.get(WIN_WATCHDOG))).toContain(`call "${WIN_NODE}" "${WIN_ENTRY}" start --foreground`);
    expect((fs.files.get(WIN_VBS) as Buffer).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));

    // Custom IMCODES_HOME must be skipped cleanly (never touching default task/home).
    const customHome = 'D:\\isolated\\.imcodes';
    const customFs = createMemoryFs({
      [`${customHome}\\server.json`]: '{}',
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
    });
    const customExec = vi.fn(async (): Promise<BundledDaemonExecResult> => ({ status: 0, stdout: '', stderr: '' }));
    const customRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: customHome,
      ...customFs,
      exec: customExec,
    });
    expect(customRes).toEqual({
      action: 'skipped_non_bundled',
      bundledVersion: '2026.12.12000',
      detail: 'custom_imcodes_home_unsupported',
    });
    expect(customExec).not.toHaveBeenCalled();

    // Foreign Scheduled Task must be skipped cleanly.
    const foreignMock = createWindowsMockExec({ taskStatus: 'foreign' });
    const foreignFs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [WIN_WATCHDOG]: `@echo off\r\ncall "${WIN_NODE}" "${WIN_ENTRY}" start --foreground\r\n`,
    });
    const foreignRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...foreignFs,
      exec: foreignMock.exec,
    });
    expect(foreignRes.detail).toBe('windows_task_foreign');
    expect(foreignFs.written).toHaveLength(0);
  });

  it('aborts Windows rewrite on lingering stale PID and rolls back when both schtasks and detached start fail', async () => {
    const oldNode = `${WIN_IMCODES_HOME}\\daemon-runtime\\releases\\2026.12.11000\\node.exe`;
    const oldEntry = `${WIN_IMCODES_HOME}\\daemon-runtime\\releases\\2026.12.11000\\package\\dist\\src\\index.js`;
    const origWatchdog = `@echo off\r\ncall "${oldNode}" "${oldEntry}" start --foreground\r\n`;
    const fs1 = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [oldNode]: 'old',
      [oldEntry]: 'old',
      [WIN_WATCHDOG]: origWatchdog,
    });
    const stuckMock = createWindowsMockExec({ taskStatus: 'owned', stopStatus: 2, stopOutput: 'STILL_RUNNING=1\n' });
    const stuckRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...fs1,
      isPidAlive: () => true,
      inspectProcess: () => ({
        executablePath: oldNode,
        commandLine: `"${oldNode}" "${oldEntry}" start --foreground`,
        creationTicks: '638712864000000001',
      }),
      exec: stuckMock.exec,
    });
    expect(stuckRes).toEqual({
      action: 'error',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.11000',
      detail: 'stale_daemon_still_running',
    });
    expect(fs1.readFileSync(WIN_WATCHDOG, 'utf8')).toBe(origWatchdog);

    // Rollback when schtasks fails AND detached spawn fails.
    const fs2 = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [oldNode]: 'old',
      [oldEntry]: 'old',
      [WIN_WATCHDOG]: origWatchdog,
      [WIN_VBS]: 'orig-vbs',
    });
    const failStartMock = createWindowsMockExec({ taskStatus: 'owned', schtasksStatus: 1 });
    const failRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...fs2,
      isPidAlive: () => false,
      exec: failStartMock.exec,
      spawnDetached: async () => false,
    });
    expect(failRes).toEqual({
      action: 'error',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.11000',
      detail: 'windows_start_failed',
    });
    expect(fs2.readFileSync(WIN_WATCHDOG, 'utf8')).toBe(origWatchdog);
  });

  it('NEVER touches global npm i -g imcodes or dev checkout daemons, skips active locks, and handles reused PIDs safely', async () => {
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
    expect((await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      ...macFs,
      exec,
    })).action).toBe('skipped_non_bundled');

    const winGlobalWatchdog = '@echo off\r\ncall "C:\\Users\\test\\AppData\\Roaming\\npm\\imcodes.cmd" start --foreground\r\n';
    const winFs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 1234, version: '2026.12.10000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [WIN_WATCHDOG]: winGlobalWatchdog,
    });
    expect((await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...winFs,
      exec,
    })).action).toBe('skipped_non_bundled');
    expect(exec).not.toHaveBeenCalled();

    // Active upgrade locks skip cleanly
    for (const lockName of ['daemon-runtime-upgrade.lock.d', 'upgrade.lock']) {
      const lockFs = createMemoryFs({
        [`${MAC_IMCODES_HOME}/server.json`]: '{}',
        [`${MAC_IMCODES_HOME}/${lockName}`]: 'locked',
        [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
        [MAC_NODE]: 'bin',
        [MAC_ENTRY]: 'js',
        [MAC_PLIST]: makeMacPlist([MAC_NODE, MAC_ENTRY, 'start', '--foreground']),
      });
      expect((await reconcileBundledDaemonOnStartup({
        platform: 'darwin',
        resourcesPath: MAC_RESOURCES,
        homeDir: MAC_HOME,
        imcodesHome: MAC_IMCODES_HOME,
        plistPath: MAC_PLIST,
        ...lockFs,
        exec,
      })).action).toBe('skipped_upgrade_in_progress');
    }

    // Reused PID (points to unrelated Safari) must NOT prevent restarting stopped older bundled daemon.
    const oldRoot = `${MAC_IMCODES_HOME}/daemon-runtime/releases/2026.12.11000`;
    const reuseFs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 7777, version: '2026.12.13000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [`${oldRoot}/bin/node`]: 'old',
      [`${oldRoot}/package/dist/src/index.js`]: 'old',
      [`${oldRoot}/package/package.json`]: JSON.stringify({ version: '2026.12.11000' }),
      [MAC_PLIST]: makeMacPlist([`${oldRoot}/bin/node`, `${oldRoot}/package/dist/src/index.js`, 'start', '--foreground']),
    });
    const reuseExec = vi.fn(async (_f: string, args: string[]): Promise<BundledDaemonExecResult> => {
      if (args[0] === 'print') return { status: 113, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    });
    const reuseRes = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      ...reuseFs,
      isPidAlive: () => true,
      inspectProcess: () => ({ commandLine: '/Applications/Safari.app/Contents/MacOS/Safari' }),
      confirmStarted: async () => true,
      exec: reuseExec,
    });
    expect(reuseRes).toEqual({
      action: 'refreshed_and_restarted',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.11000',
    });

    expect(classifyDaemonLaunchTarget('/home/dev/codedeck/dist/src/index.js', MAC_IMCODES_HOME, MAC_RESOURCES)).toBe('non_bundled');
    expect(classifyDaemonLaunchTarget('/Applications/IM.codes.app/Contents/Resources/daemon-runtime/package/node_modules/imcodes-helper/index.js', MAC_IMCODES_HOME, MAC_RESOURCES)).toBe('bundled');
  });

  it('verifies installer.nsh keeps UTF-8 BOM, replaces broad StartsWith kill, aborts before old uninstaller on LOCK_BUSY, and protects uninstaller', () => {
    const nshPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'installer.nsh');
    const raw = readFileSync(nshPath);
    expect(raw.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const text = raw.toString('utf8');
    expect(text).toContain('!macro customCheckAppRunning');
    expect(text).not.toContain('!insertmacro _CHECK_APP_RUNNING');
    expect(text).toContain('IMCODES_NSIS_APP_EXE');
    expect(text).toContain('daemon-runtime-upgrade.lock.d');
    expect(text).toContain('[IO.FileMode]::CreateNew');
    expect(text).toContain('IMCODES_NSIS_LOCK_TOKEN');
    expect(text).toContain('RESTART_ELIGIBLE=1');
    expect(text).toContain('SetErrorLevel 2');
    expect(text).toContain('pc-app-uninst-close-exact.ps1');
    expect(text).toContain('Function .onInstFailed');
    expect(text).toContain('Function .onGUIEnd');
    expect(text).toContain('StartsWith($$rtPrefix');
    expect(text).toContain('Equals($$seaExe');
    expect(text).not.toContain('taskkill /IM node.exe');
    expect(text).not.toContain('taskkill /F /IM node.exe');
  });

  it('protects newer disk current/ target even when an older live process is still running (macOS & Windows)', async () => {
    const currentRoot = `${MAC_IMCODES_HOME}/daemon-runtime/current`;
    const currentNode = `${currentRoot}/bin/node`;
    const currentEntry = `${currentRoot}/package/dist/src/index.js`;
    const currentPkg = `${currentRoot}/package/package.json`;
    const macPlist = makeMacPlist([currentNode, currentEntry, 'start', '--foreground']);
    const macFs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.11000' }),
      [`${MAC_IMCODES_HOME}/daemon-runtime/package/package.json`]: JSON.stringify({ version: '2026.12.11000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [currentNode]: 'bin',
      [currentEntry]: 'js',
      [currentPkg]: JSON.stringify({ version: '2026.12.13000' }),
      [MAC_PLIST]: macPlist,
    });
    const macExec = vi.fn(async (_f: string, args: string[]): Promise<BundledDaemonExecResult> => {
      if (args[0] === 'print') return { status: 113, stdout: '', stderr: 'Could not find service' };
      throw new Error(`must not rewrite newer current target: ${args.join(' ')}`);
    });
    const macRes = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      ...macFs,
      isPidAlive: () => true,
      inspectProcess: () => ({ commandLine: `${currentNode} ${currentEntry} start --foreground` }),
      exec: macExec,
    });
    expect(macRes).toEqual({
      action: 'up_to_date',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.13000',
      detail: 'launcher_newer_than_bundled',
    });
    expect(macFs.readFileSync(MAC_PLIST, 'utf8')).toBe(macPlist);

    // Windows same scenario
    const winCurrentRoot = `${WIN_IMCODES_HOME}\\daemon-runtime\\current`;
    const winCurrentNode = `${winCurrentRoot}\\node.exe`;
    const winCurrentEntry = `${winCurrentRoot}\\package\\dist\\src\\index.js`;
    const winCurrentPkg = `${winCurrentRoot}\\package\\package.json`;
    const winWd = `@echo off\r\ncall "${winCurrentNode}" "${winCurrentEntry}" start --foreground\r\n`;
    const winFs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000' }),
      [`${WIN_IMCODES_HOME}\\daemon-runtime\\package\\package.json`]: JSON.stringify({ version: '2026.12.11000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [winCurrentNode]: 'exe',
      [winCurrentEntry]: 'js',
      [winCurrentPkg]: JSON.stringify({ version: '2026.12.13000' }),
      [WIN_WATCHDOG]: winWd,
      [WIN_VBS]: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ok', 'utf16le')]),
    });
    const winMock = createWindowsMockExec({ taskStatus: 'owned' });
    const winRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...winFs,
      isPidAlive: () => true,
      inspectProcess: () => ({ executablePath: winCurrentNode, commandLine: `"${winCurrentNode}" "${winCurrentEntry}" start --foreground` }),
      exec: winMock.exec,
    });
    expect(winRes).toEqual({
      action: 'up_to_date',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.13000',
      detail: 'launcher_newer_than_bundled',
    });
    expect(winFs.readFileSync(WIN_WATCHDOG, 'utf8')).toBe(winWd);
  });

  it('aborts on active global live process, launchctl print timeout, and mid-probe upgrade lock race', async () => {
    const originalPlist = makeMacPlist([MAC_NODE, MAC_ENTRY, 'start', '--foreground']);
    const macFs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.11000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [MAC_PLIST]: originalPlist,
    });
    // Global daemon running even though disk plist looks bundled -> MUST abort!
    const globalExec = vi.fn(async (_f: string, args: string[]): Promise<BundledDaemonExecResult> => {
      if (args[0] === 'print') return { status: 113, stdout: '', stderr: 'Could not find service' };
      throw new Error(`must not touch global daemon: ${args.join(' ')}`);
    });
    const globalRes = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      ...macFs,
      isPidAlive: () => true,
      inspectProcess: () => ({ commandLine: '/opt/homebrew/bin/node /opt/homebrew/lib/node_modules/imcodes/dist/src/index.js start --foreground' }),
      exec: globalExec,
    });
    expect(globalRes.detail).toBe('live_process_foreign');

    // launchctl print timeout/indeterminate -> MUST abort!
    const timeoutExec = vi.fn(async (): Promise<BundledDaemonExecResult> => ({ status: null, stdout: '', stderr: 'ETIMEDOUT' }));
    const timeoutRes = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      ...macFs,
      isPidAlive: () => false,
      exec: timeoutExec,
    });
    expect(timeoutRes.detail).toBe('launchctl_print_indeterminate');

    // Upgrade lock appearing mid-probe during launchctl print -> zero writes, zero bootout, other lock preserved!
    const raceFs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.11000' }),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [MAC_PLIST]: originalPlist,
    });
    const raceLockDir = `${MAC_IMCODES_HOME}/daemon-runtime-upgrade.lock.d`;
    const raceExec = vi.fn(async (_f: string, args: string[]): Promise<BundledDaemonExecResult> => {
      if (args[0] === 'print') {
        raceFs.files.set(raceLockDir, '<dir>');
        raceFs.files.set(`${raceLockDir}/owner.json`, JSON.stringify({ token: 'other-owner' }));
        return { status: 113, stdout: '', stderr: 'Could not find service' };
      }
      throw new Error(`must not run after mid-probe lock: ${args.join(' ')}`);
    });
    const raceRes = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      ...raceFs,
      isPidAlive: () => false,
      exec: raceExec,
    });
    expect(raceRes.action).toBe('skipped_upgrade_in_progress');
    expect(raceFs.files.has(raceLockDir)).toBe(true);
    expect(raceFs.written.filter((w) => !w.path.endsWith('/owner.json'))).toHaveLength(0);
  });

  it('preserves UTF-16LE BOM VBS bytes on Windows rollback, removes newly created VBS, repairs missing VBS, and checks post-start confirm', async () => {
    const winLegacySea = `${WIN_RESOURCES}\\imcodes.exe`;
    const origWd = `@echo off\r\ncall "${winLegacySea}" start --foreground\r\n`;
    const origVbs = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('On Error Resume Next\r\n\' 中文路径保留\r\nSet s = CreateObject("WScript.Shell")\r\n', 'utf16le'),
    ]);
    const fs1 = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [winLegacySea]: 'sea',
      [WIN_WATCHDOG]: origWd,
      [WIN_VBS]: Buffer.from(origVbs),
    });
    const failMock = createWindowsMockExec({ taskStatus: 'owned', schtasksStatus: 1 });
    const failRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...fs1,
      isPidAlive: () => false,
      exec: failMock.exec,
      spawnDetached: async () => false,
    });
    expect(failRes.detail).toBe('windows_start_failed');
    expect(Buffer.compare(fs1.files.get(WIN_VBS) as Buffer, origVbs)).toBe(0);

    // Missing VBS on current watchdog -> recreated; when confirmStarted fails, newly created VBS is deleted!
    const currentWd = `@echo off\r\ncall "${WIN_NODE}" "${WIN_ENTRY}" start --foreground\r\n`;
    const fs2 = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.12000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [WIN_WATCHDOG]: currentWd,
      // VBS intentionally missing!
    });
    const okMock = createWindowsMockExec({ taskStatus: 'owned', schtasksStatus: 0 });
    const unconfirmedRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...fs2,
      isPidAlive: () => true,
      inspectProcess: () => ({
        executablePath: WIN_NODE,
        commandLine: `"${WIN_NODE}" "${WIN_ENTRY}" start --foreground`,
        creationTicks: '638712864000000001',
      }),
      confirmStarted: async () => false,
      exec: okMock.exec,
    });
    expect(unconfirmedRes.detail).toBe('windows_start_not_confirmed');
    expect(fs2.files.has(WIN_VBS)).toBe(false);
  });

  it('uses production default post-start confirmation (no confirmStarted stub): fails & rolls back on no-op / stale version, succeeds on delayed start', async () => {
    const winLegacySea = `${WIN_RESOURCES}\\imcodes.exe`;
    const origWd = `@echo off\r\ncall "${winLegacySea}" start --foreground\r\n`;
    const origVbs = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('On Error Resume Next\r\n\' 保留原字节\r\n', 'utf16le'),
    ]);

    // 1. /Run returns 0, no new process & stale metadata -> MUST fail & roll back VBS byte-for-byte!
    const fsNoStart = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000', startedAt: 100 }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [winLegacySea]: 'sea',
      [WIN_WATCHDOG]: origWd,
      [WIN_VBS]: Buffer.from(origVbs),
    });
    const noStartMock = createWindowsMockExec({ taskStatus: 'owned', schtasksStatus: 0 });
    const noStartRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      confirmTimeoutMs: 40,
      confirmPollMs: 10,
      sleep: async () => {},
      ...fsNoStart,
      isPidAlive: () => false,
      exec: noStartMock.exec,
    });
    expect(noStartRes).toEqual({
      action: 'error',
      bundledVersion: '2026.12.12000',
      runningVersion: '2026.12.11000',
      detail: 'windows_start_not_confirmed',
    });
    expect(Buffer.compare(fsNoStart.files.get(WIN_VBS) as Buffer, origVbs)).toBe(0);
    expect(fsNoStart.readFileSync(WIN_WATCHDOG, 'utf8')).toBe(origWd);

    // 2. /Run returns 0, delayed startup updates daemon-runtime.json + daemon.lock.json on poll #2 -> confirms & succeeds!
    const fsDelayed = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000', startedAt: 100 }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [WIN_WATCHDOG]: `@echo off\r\ncall "${WIN_NODE}" "${WIN_ENTRY}" start --foreground\r\n`,
      [WIN_VBS]: Buffer.from(origVbs),
    });
    let pollCount = 0;
    const delayedMock = createWindowsMockExec({ taskStatus: 'owned', schtasksStatus: 0 });
    const delayedRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      confirmTimeoutMs: 200,
      confirmPollMs: 10,
      sleep: async () => {
        pollCount += 1;
        if (pollCount === 2) {
          fsDelayed.files.set(
            `${WIN_IMCODES_HOME}\\daemon-runtime.json`,
            JSON.stringify({ pid: 9002, version: '2026.12.12000', startedAt: 200 }),
          );
          fsDelayed.files.set(
            `${WIN_IMCODES_HOME}\\daemon.lock.json`,
            JSON.stringify({ pid: 9002, startToken: 'windows:638712864000000002' }),
          );
        }
      },
      ...fsDelayed,
      isPidAlive: (pid) => pid === 9002,
      inspectProcess: (pid) => pid === 9002
        ? {
          executablePath: WIN_NODE,
          commandLine: `"${WIN_NODE}" "${WIN_ENTRY}" start --foreground`,
          creationTicks: '638712864000000002',
          startToken: 'windows:638712864000000002',
        }
        : null,
      exec: delayedMock.exec,
    });
    expect(delayedRes).toEqual({
      action: 'restarted',
      bundledVersion: '2026.12.12000',
      // Stopped daemon resolves effectiveVersion from the watchdog target package (2026.12.12000) rather than stale runtime metadata.
      runningVersion: '2026.12.12000',
    });
    expect(pollCount).toBeGreaterThanOrEqual(2);
  });

  it('aborts on daemon-runtime.json vs daemon.lock.json PID conflict and fails closed with empty-dir cleanup on lock owner.json ENOSPC', async () => {
    // 1. Conflicting PID between daemon-runtime.json (9999) and daemon.lock.json (9998) -> zero stop, zero write!
    const conflictFs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9999, version: '2026.12.11000' }),
      [`${WIN_IMCODES_HOME}\\daemon.lock.json`]: JSON.stringify({ pid: 9998, startToken: 'tok-9998' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [WIN_WATCHDOG]: `@echo off\r\ncall "${WIN_NODE}" "${WIN_ENTRY}" start --foreground\r\n`,
      [WIN_VBS]: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ok', 'utf16le')]),
    });
    const conflictExec = vi.fn(async (): Promise<BundledDaemonExecResult> => {
      throw new Error('must not stop or start on PID conflict');
    });
    const conflictRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...conflictFs,
      isPidAlive: () => true,
      exec: conflictExec,
    });
    expect(conflictRes).toEqual({
      action: 'skipped_non_bundled',
      bundledVersion: '2026.12.12000',
      detail: 'daemon_pid_metadata_conflict',
    });
    expect(conflictExec).not.toHaveBeenCalled();

    // 2. owner.json write fails (ENOSPC) -> removes empty lock dir, zero stop/start, next retry succeeds!
    const enospcFs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000' }),
      [`${WIN_IMCODES_HOME}\\daemon.lock.json`]: JSON.stringify({ pid: 9001, startToken: 'tok-1' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [WIN_WATCHDOG]: `@echo off\r\ncall "${WIN_NODE}" "${WIN_ENTRY}" start --foreground\r\n`,
      [WIN_VBS]: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ok', 'utf16le')]),
    });
    const lockDir = `${WIN_IMCODES_HOME}\\daemon-runtime-upgrade.lock.d`;
    let failOwnerWrite = true;
    const enospcMock = createWindowsMockExec({ taskStatus: 'owned', schtasksStatus: 0 });
    const enospcWrite = (filePath: string, data: string | Buffer) => {
      if (failOwnerWrite && (filePath.endsWith('owner.json') || filePath.includes('.owner-'))) {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      enospcFs.writeFileSync(filePath, data);
    };
    const firstTry = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...enospcFs,
      writeFileSync: enospcWrite,
      isPidAlive: () => false,
      exec: enospcMock.exec,
    });
    expect(firstTry).toEqual({
      action: 'error',
      bundledVersion: '2026.12.12000',
      // Stopped daemon resolves effectiveVersion from the watchdog target package (2026.12.12000) rather than stale runtime metadata.
      runningVersion: '2026.12.12000',
      detail: 'upgrade_lock_owner_write_failed',
    });
    expect(enospcFs.files.has(lockDir)).toBe(false);
    expect(enospcMock.calls.some((c) => c.file === 'schtasks' || c.args.join(' ').includes('Stop-Process'))).toBe(false);

    // Retry succeeds cleanly once disk space recovers!
    failOwnerWrite = false;
    const retryRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...enospcFs,
      writeFileSync: enospcWrite,
      isPidAlive: () => false,
      confirmStarted: async () => true,
      exec: enospcMock.exec,
    });
    expect(retryRes.action).toBe('restarted');
    expect(enospcFs.files.has(lockDir)).toBe(false);
  });

  it('generates syntactically valid PowerShell scripts and matches exact cmd /c watchdog paths (spaces, nested quotes, .bak rejected)', async () => {
    const stopScript = buildWindowsStopDaemonScript();
    const inspectScript = buildWindowsInspectProcessScript(9001);
    assertValidPowerShellSyntax(stopScript);
    assertValidPowerShellSyntax(inspectScript);

    // Capture the real Scheduled Task ownership PowerShell command too.
    const capturedCommands: string[] = [];
    const fs = createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.12000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [WIN_WATCHDOG]: `@echo off\r\ncall "${WIN_NODE}" "${WIN_ENTRY}" start --foreground\r\n`,
      [WIN_VBS]: 'vbs',
    });
    await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...fs,
      isPidAlive: () => false,
      confirmStarted: async () => true,
      exec: async (file, args) => {
        if (file === 'powershell.exe') {
          const cmdIdx = args.indexOf('-Command');
          if (cmdIdx >= 0 && args[cmdIdx + 1]) capturedCommands.push(args[cmdIdx + 1]!);
          return { status: 0, stdout: '{"status":"owned"}\n', stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    expect(capturedCommands.length).toBeGreaterThan(0);
    for (const cmd of capturedCommands) assertValidPowerShellSyntax(cmd);

    // Extract the EXACT regex literal from Test-ExactWatchdogCmd and verify path parsing cases.
    const regexMatch = /\[regex\]::Match\(\$cl, '([^']+)'\)/u.exec(stopScript);
    expect(regexMatch).not.toBeNull();
    const pattern = regexMatch![1]!.replace(/^\(\?i\)/u, '');
    const exactMatcher = new RegExp(pattern, 'i');
    const targetWd = 'C:\\Users\\Alice Bob\\.imcodes\\watchdog.cmd';
    const matchWatchdog = (cl: string): boolean => {
      const m = exactMatcher.exec(cl);
      if (!m) return false;
      const arg = m[1] || m[2] || '';
      return path.win32.resolve(arg).toLowerCase() === path.win32.resolve(targetWd).toLowerCase();
    };
    expect(matchWatchdog(`cmd.exe /c "${targetWd}"`)).toBe(true);
    expect(matchWatchdog(`cmd.exe /k ""${targetWd}" --flag"`)).toBe(true);
    expect(matchWatchdog('cmd.exe /c C:\\Users\\Alice\\.imcodes\\watchdog.cmd')).toBe(false);
    expect(matchWatchdog('C:\\Windows\\System32\\cmd.exe /c C:\\Users\\Alice\\.imcodes\\watchdog.cmd')).toBe(false);
    const simpleTargetWd = 'C:\\Users\\Alice\\.imcodes\\watchdog.cmd';
    const matchSimple = (cl: string): boolean => {
      const m = exactMatcher.exec(cl);
      if (!m) return false;
      const arg = m[1] || m[2] || '';
      return path.win32.resolve(arg).toLowerCase() === path.win32.resolve(simpleTargetWd).toLowerCase();
    };
    expect(matchSimple(`cmd.exe /c ${simpleTargetWd}`)).toBe(true);
    expect(matchWatchdog(`cmd.exe /c "${targetWd}.bak"`)).toBe(false);
    expect(matchWatchdog(`cmd.exe /c "C:\\Users\\Alice Bob\\.imcodes\\other.cmd" "${targetWd}"`)).toBe(false);
    expect(stopScript).not.toContain('-not $targetCreated');
    expect(stopScript).not.toContain('-not $item.Created');
    expect(stopScript).toContain('Test-SameIdentity');
  });

  it('verifies daemon.lock.json startToken against live process ticks on Windows and lstart on macOS before stopping', async () => {
    const oldNode = `${WIN_IMCODES_HOME}\\daemon-runtime\\releases\\2026.12.11000\\node.exe`;
    const oldEntry = `${WIN_IMCODES_HOME}\\daemon-runtime\\releases\\2026.12.11000\\package\\dist\\src\\index.js`;
    const oldPkg = `${WIN_IMCODES_HOME}\\daemon-runtime\\releases\\2026.12.11000\\package\\package.json`;
    const makeWinFs = () => createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9999, version: '2026.12.11000' }),
      [`${WIN_IMCODES_HOME}\\daemon.lock.json`]: JSON.stringify({ pid: 9999, startToken: 'windows:638712864000000000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [oldNode]: 'old',
      [oldEntry]: 'old',
      [oldPkg]: JSON.stringify({ version: '2026.12.11000' }),
      [WIN_WATCHDOG]: `@echo off\r\ncall "${oldNode}" "${oldEntry}" start --foreground\r\n`,
      [WIN_VBS]: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ok', 'utf16le')]),
    });

    // 1. Same PID 9999, different startToken ticks -> MUST abort with zero stop!
    const mismatchFs = makeWinFs();
    const mismatchMock = createWindowsMockExec({ taskStatus: 'owned' });
    const mismatchRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...mismatchFs,
      isPidAlive: () => true,
      inspectProcess: () => ({
        executablePath: oldNode,
        commandLine: `"${oldNode}" "${oldEntry}" start --foreground`,
        creationTicks: '638712864009999999',
        creationDate: '2026-12-29T18:00:00.0000000Z',
      }),
      exec: mismatchMock.exec,
    });
    expect(mismatchRes).toEqual({
      action: 'skipped_non_bundled',
      bundledVersion: '2026.12.12000',
      detail: 'live_process_identity_mismatch',
    });
    expect(mismatchMock.calls.some((c) => c.args.join(' ').includes('Get-MatchedDaemonProcs'))).toBe(false);

    // 2. Same PID 9999, missing live CreationTicks (only ISO CreationDate) -> MUST fail closed with zero stop!
    const missingTicksFs = makeWinFs();
    const missingTicksMock = createWindowsMockExec({ taskStatus: 'owned' });
    const missingTicksRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...missingTicksFs,
      isPidAlive: () => true,
      inspectProcess: () => ({
        executablePath: oldNode,
        commandLine: `"${oldNode}" "${oldEntry}" start --foreground`,
        creationDate: '2026-12-29T18:00:00.0000000Z',
      }),
      exec: missingTicksMock.exec,
    });
    expect(missingTicksRes).toEqual({
      action: 'skipped_non_bundled',
      bundledVersion: '2026.12.12000',
      detail: 'live_process_identity_mismatch',
    });
    expect(missingTicksMock.calls.some((c) => c.args.join(' ').includes('Get-MatchedDaemonProcs'))).toBe(false);

    // 3. Same PID 9999, matching startToken ticks -> proceeds and passes exact IMCODES_SYNC_TARGET_TICKS!
    const matchFs = makeWinFs();
    const matchMock = createWindowsMockExec({ taskStatus: 'owned' });
    const matchRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...matchFs,
      isPidAlive: () => true,
      inspectProcess: () => ({
        executablePath: oldNode,
        commandLine: `"${oldNode}" "${oldEntry}" start --foreground`,
        creationTicks: '638712864000000000',
        startToken: 'windows:638712864000000000',
      }),
      confirmStarted: async () => true,
      exec: matchMock.exec,
    });
    expect(matchRes.action).toBe('refreshed_and_restarted');
    const stopCall = matchMock.calls.find((c) => c.args.join(' ').includes('Get-MatchedDaemonProcs'));
    expect(stopCall?.env?.IMCODES_SYNC_TARGET_TICKS).toBe('638712864000000000');

    // 4. macOS same PID, different ps lstart token -> MUST fail closed with zero bootout!
    const macFs = createMemoryFs({
      [`${MAC_IMCODES_HOME}/server.json`]: '{}',
      [`${MAC_IMCODES_HOME}/daemon-runtime.json`]: JSON.stringify({ pid: 4321, version: '2026.12.11000' }),
      [`${MAC_IMCODES_HOME}/daemon.lock.json`]: JSON.stringify({ pid: 4321, startToken: 'ps:Tue Dec 29 18:00:00 2026' }),
      [MAC_PLIST]: makeMacPlist([MAC_NODE, MAC_BOOTSTRAP, 'start', '--foreground']),
      [MAC_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [MAC_NODE]: 'bin',
      [MAC_ENTRY]: 'js',
      [MAC_BOOTSTRAP]: 'mjs',
    });
    const macCalls: string[] = [];
    const macRes = await reconcileBundledDaemonOnStartup({
      platform: 'darwin',
      resourcesPath: MAC_RESOURCES,
      homeDir: MAC_HOME,
      imcodesHome: MAC_IMCODES_HOME,
      plistPath: MAC_PLIST,
      uid: 501,
      ...macFs,
      isPidAlive: () => true,
      inspectProcess: () => ({
        commandLine: `${MAC_NODE} ${MAC_BOOTSTRAP} start --foreground`,
        startToken: 'ps:Tue Dec 29 19:00:00 2026',
      }),
      exec: async (file, args) => {
        macCalls.push(`${file} ${args.join(' ')}`);
        if (file === 'launchctl' && args[0] === 'print') {
          return { status: 0, stdout: `path = ${MAC_PLIST}\nprogram = ${MAC_NODE}\n`, stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    expect(macRes).toEqual({
      action: 'skipped_non_bundled',
      bundledVersion: '2026.12.12000',
      detail: 'live_process_identity_mismatch',
    });
    expect(macCalls.some((c) => c.includes('bootout') || c.includes('kickstart'))).toBe(false);
  });

  it('stages owner.json outside lock dir so zero-byte/partial write or rename failure never leaves a blocking lock dir', async () => {
    const lockDir = `${WIN_IMCODES_HOME}\\daemon-runtime-upgrade.lock.d`;
    const makeBaseFs = () => createMemoryFs({
      [`${WIN_IMCODES_HOME}\\server.json`]: '{}',
      [`${WIN_IMCODES_HOME}\\daemon-runtime.json`]: JSON.stringify({ pid: 9001, version: '2026.12.11000' }),
      [WIN_PKG]: JSON.stringify({ version: '2026.12.12000' }),
      [WIN_NODE]: 'exe',
      [WIN_ENTRY]: 'js',
      [WIN_WATCHDOG]: `@echo off\r\ncall "${WIN_NODE}" "${WIN_ENTRY}" start --foreground\r\n`,
      [WIN_VBS]: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ok', 'utf16le')]),
    });

    // 1. Real-world zero-byte creation followed by ENOSPC -> no lockDir created, no .tmp leftover, next retry succeeds!
    const zeroByteFs = makeBaseFs();
    const zeroMock = createWindowsMockExec({ taskStatus: 'owned', schtasksStatus: 0 });
    let failMode: 'zero' | 'partial' | 'none' = 'zero';
    const faultWrite = (filePath: string, data: string | Buffer) => {
      if (filePath.includes('.owner-') && failMode === 'zero') {
        zeroByteFs.files.set(filePath, Buffer.alloc(0));
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      if (filePath.includes('.owner-') && failMode === 'partial') {
        zeroByteFs.files.set(filePath, String(data).slice(0, 12));
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      zeroByteFs.writeFileSync(filePath, data);
    };
    const zeroRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...zeroByteFs,
      writeFileSync: faultWrite,
      isPidAlive: () => false,
      exec: zeroMock.exec,
    });
    expect(zeroRes.detail).toBe('upgrade_lock_owner_write_failed');
    expect(zeroByteFs.files.has(lockDir)).toBe(false);
    expect([...zeroByteFs.files.keys()].some((k) => k.includes('.owner-'))).toBe(false);

    // 2. Partial write -> cleaned up, no lockDir created!
    failMode = 'partial';
    const partialRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...zeroByteFs,
      writeFileSync: faultWrite,
      isPidAlive: () => false,
      exec: zeroMock.exec,
    });
    expect(partialRes.detail).toBe('upgrade_lock_owner_write_failed');
    expect(zeroByteFs.files.has(lockDir)).toBe(false);
    expect([...zeroByteFs.files.keys()].some((k) => k.includes('.owner-'))).toBe(false);

    // 3. Recovery retry succeeds!
    failMode = 'none';
    const okRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...zeroByteFs,
      writeFileSync: faultWrite,
      isPidAlive: () => false,
      confirmStarted: async () => true,
      exec: zeroMock.exec,
    });
    expect(okRes.action).toBe('restarted');
    expect(zeroByteFs.files.has(lockDir)).toBe(false);

    // 4. renameSync fails after another holder populated a replacement lock dir -> MUST NOT recursively delete their lock!
    const raceFs = makeBaseFs();
    const raceMock = createWindowsMockExec({ taskStatus: 'owned', schtasksStatus: 0 });
    const otherOwnerKey = `${lockDir}\\owner.json`;
    const raceRes = await reconcileBundledDaemonOnStartup({
      platform: 'win32',
      resourcesPath: WIN_RESOURCES,
      homeDir: WIN_HOME,
      imcodesHome: WIN_IMCODES_HOME,
      ...raceFs,
      renameSync: (oldPath, newPath) => {
        if (oldPath.includes('.owner-')) {
          raceFs.files.set(otherOwnerKey, JSON.stringify({ token: 'other-holder' }));
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        raceFs.renameSync(oldPath, newPath);
      },
      isPidAlive: () => false,
      exec: raceMock.exec,
    });
    expect(raceRes.detail).toBe('upgrade_lock_owner_write_failed');
    expect(raceFs.files.has(lockDir)).toBe(true);
    expect(raceFs.files.get(otherOwnerKey)).toBe(JSON.stringify({ token: 'other-holder' }));
    expect([...raceFs.files.keys()].some((k) => k.includes('.owner-'))).toBe(false);
  });
});
