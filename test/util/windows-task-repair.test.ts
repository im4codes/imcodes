import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { win32 } from 'node:path';
import { regenerateAllArtifacts, resolveLaunchPaths, windowsDaemonTaskName } from '../../src/util/windows-launch-artifacts.js';
import { classifyWindowsDaemonTask } from '../../src/util/windows-daemon-watchdog.mjs';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(), exec: vi.fn(), read: vi.fn(), exists: vi.fn(), write: vi.fn(), writeSync: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFileSync: mocks.execFile, execSync: mocks.exec }));
vi.mock('node:fs', () => ({
  readFileSync: mocks.read, existsSync: mocks.exists, writeFileSync: mocks.writeSync,
  mkdtempSync: vi.fn(() => 'C:\\fixture\\task-xml'), rmSync: vi.fn(),
}));
vi.mock('fs/promises', () => ({
  writeFile: mocks.write, mkdir: vi.fn(), stat: vi.fn(async () => ({ size: 0 })), truncate: vi.fn(),
}));

const profile = "C:\\Users\\O'Neil Test";
const home = win32.join(profile, '.imcodes');
let paths: ReturnType<typeof resolveLaunchPaths>;
let registration: Record<string, unknown>;
const files = new Map<string, Buffer>();
const key = (p: string) => win32.normalize(p).toLowerCase();
const scripts = () => mocks.execFile.mock.calls.filter(([cmd]) => cmd === 'powershell.exe')
  .map(([, args]) => Buffer.from(args.at(-1), 'base64').toString('utf16le'));
const registrations = () => mocks.execFile.mock.calls.filter(([cmd]) => cmd === 'schtasks');
function managedArtifacts() {
  files.set(key(paths.vbsPath), Buffer.from(`WshShell.Run """${paths.watchdogPath}""", 0, True\r\n`));
  files.set(key(paths.watchdogPath), Buffer.from('fixture'));
}

describe('Windows repair preserves existing task definitions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('IMCODES_HOME', home);
    vi.stubEnv('IMCODES_DEFAULT_HOME', profile);
    vi.stubEnv('APPDATA', win32.join(profile, 'AppData', 'Roaming'));
    files.clear();
    paths = resolveLaunchPaths();
    registration = {
      status: 'present', xml: '<Task>custom settings and original StartBoundary</Task>',
      enabled: true, ownerMatches: true, logonType: 3, runLevel: 1,
      actions: [{ type: 0, command: 'WScript.EXE', args: `"${paths.vbsPath.toUpperCase()}"` }],
      triggers: [
        { type: 8, enabled: true },
        { type: 9, enabled: true, sameUser: true },
        { type: 1, enabled: true, interval: 'PT1M', startBoundary: '2024-01-01T00:00:00', duration: '', endBoundary: '' },
      ],
      allowStartOnDemand: true, restartInterval: 'PT1M', restartCount: 255,
      executionTimeLimit: 'PT0S', multipleInstances: 2, description: 'IM.codes daemon watchdog',
    };
    mocks.read.mockImplementation((p: string) => {
      const data = files.get(key(p));
      if (!data) throw new Error('missing');
      return data;
    });
    mocks.exists.mockImplementation((p: string) => files.has(key(p)) || p.endsWith('imcodes.cmd'));
    mocks.exec.mockReturnValue('');
    mocks.execFile.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === 'powershell.exe') {
        const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
        return script.includes('RegisterTaskDefinition') ? 'updated' : JSON.stringify(registration);
      }
      return '';
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('leaves a healthy registration untouched across repeated repairs', async () => {
    const first = await regenerateAllArtifacts();
    const second = await regenerateAllArtifacts();
    // This assertion fails on the old unconditional /Create /F repair.
    expect(registrations()).toEqual([]);
    expect(scripts().every(script => !script.includes('RegisterTaskDefinition'))).toBe(true);
    expect(first).toEqual({ registration: 'healthy', launchMode: 'scheduled' });
    expect(second).toEqual(first);
    expect(mocks.write).toHaveBeenCalledTimes(4);
  });

  it('preserves operator changes even when modern trigger settings differ', async () => {
    registration.triggers = [{ type: 9, enabled: true, sameUser: true }];
    registration.restartCount = 0;
    expect(await regenerateAllArtifacts()).toEqual({ registration: 'custom', launchMode: 'scheduled' });
    expect(registrations()).toEqual([]);
    expect(scripts().every(script => !script.includes('RegisterTaskDefinition'))).toBe(true);
  });

  it.each(['disabled', 'manual', 'foreign', 'unknown', 'denied'] as const)('does not overwrite %s registration', async (kind) => {
    if (kind === 'disabled') registration.enabled = false;
    if (kind === 'manual') registration.allowStartOnDemand = false;
    if (kind === 'foreign') registration.ownerMatches = false;
    if (kind === 'unknown') registration.actions = [{ type: 0, command: 'wscript.exe', args: '"C:\\Other\\daemon-launcher.vbs"' }];
    if (kind === 'denied') mocks.execFile.mockImplementation(() => { throw new Error('access denied'); });
    managedArtifacts();
    expect((await regenerateAllArtifacts()).launchMode).toBeNull();
    expect(registrations()).toEqual([]);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('does not treat a malformed unquoted argument or different executable as owned', () => {
    registration.actions = [{ type: 0, command: 'wscript.exe', args: paths.vbsPath }];
    expect(classifyWindowsDaemonTask(registration, paths.vbsPath)).toBe('foreign');
    registration.actions = [{ type: 0, command: 'C:\\Other\\wscript.exe', args: `"${paths.vbsPath}"` }];
    expect(classifyWindowsDaemonTask(registration, paths.vbsPath, 'C:\\Windows')).toBe('foreign');
  });

  it('leaves a missing manual registration untouched, even for a different scoped launcher', async () => {
    registration = { status: 'missing' };
    files.set(key(paths.vbsPath), Buffer.from('WshShell.Run """C:\\Other\\daemon-watchdog.cmd""", 0, True'));
    expect(await regenerateAllArtifacts()).toEqual({ registration: 'manual', launchMode: null });
    expect(registrations()).toEqual([]);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('preserves the existing managed Startup fallback without creating a scheduled task', async () => {
    registration = { status: 'missing' };
    managedArtifacts();
    const startup = win32.join(profile, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    files.set(key(win32.join(startup, windowsDaemonTaskName(paths) + '.cmd')), Buffer.from(`start "" /min wscript "${paths.vbsPath}"\r\n`));
    expect(await regenerateAllArtifacts()).toEqual({ registration: 'startup', launchMode: 'startup' });
    expect(registrations()).toEqual([]);
  });

  it('repairs a known missing managed registration without using force', async () => {
    registration = { status: 'missing' };
    managedArtifacts();
    expect(await regenerateAllArtifacts()).toEqual({ registration: 'created', launchMode: 'scheduled' });
    expect(registrations()).toHaveLength(1);
    expect(registrations()[0][1]).toContain('/Create');
    expect(registrations()[0][1]).not.toContain('/F');
  });

  it('recognizes a legacy login-only registration, but never force-creates over it', async () => {
    registration.triggers = [{ type: 9, enabled: true, sameUser: true, delay: 'PT0S' }];
    registration.description = '';
    registration.restartCount = 0;
    expect(await regenerateAllArtifacts()).toEqual({ registration: 'repaired', launchMode: 'scheduled' });
    expect(registrations()).toEqual([]);
    expect(scripts().filter(script => script.includes('RegisterTaskDefinition'))).toHaveLength(1);
    const update = scripts().find(script => script.includes('RegisterTaskDefinition'))!;
    expect(update).toContain('$task.Xml -cne $expectedXml');
    expect(update).toContain('$definition.Principal.UserId');
    expect(update).toContain('$descriptor');
    registration.description = 'IM.codes daemon watchdog';
    expect(await regenerateAllArtifacts()).toEqual({ registration: 'custom', launchMode: 'scheduled' });
    expect(scripts().filter(script => script.includes('RegisterTaskDefinition'))).toHaveLength(1);
  });

  it('does not fall back to force-overwrite when a managed missing registration cannot be created', async () => {
    registration = { status: 'missing' };
    managedArtifacts();
    mocks.execFile.mockImplementation((cmd: string) => {
      if (cmd === 'powershell.exe') return JSON.stringify(registration);
      if (cmd === 'schtasks') throw new Error('access denied');
      return '';
    });
    expect(await regenerateAllArtifacts()).toEqual({ registration: 'repair_failed', launchMode: null });
    expect(registrations()).toHaveLength(1);
    expect(registrations()[0][1]).toContain('/Create');
    expect(registrations()[0][1]).not.toContain('/F');
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
