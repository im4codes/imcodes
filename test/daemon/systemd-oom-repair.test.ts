import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SYSTEMD_DAEMON_KILL_MODE,
  SYSTEMD_DAEMON_OOM_POLICY,
  SYSTEMD_DAEMON_SEND_SIGKILL,
  SYSTEMD_DAEMON_TIMEOUT_STOP_SEC,
  isManagedImcodesSystemdUnit,
  patchSystemdServiceUnit,
  repairInstalledSystemdServiceUnit,
} from '../../src/util/systemd-unit.js';
import {
  prepareServiceLaunchTarget,
  updateSystemdExecStartContent,
} from '../../src/daemon/daemon-runtime-switch-helper.mjs';
import { buildPosixUpgradeScript } from '../../src/util/posix-upgrade-script.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('systemd unit OOMPolicy=continue patching', () => {
  it('detects managed IM.codes systemd units and ignores custom launchers', () => {
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart=/opt/imcodes/bin/imcodes-launch.sh start --foreground\n')).toBe(true);
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart="/opt/my app/bin/imcodes-launch.sh" start --foreground\n')).toBe(true);
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart=/usr/bin/node /opt/imcodes/dist/src/index.js start\n')).toBe(true);
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart=/usr/local/bin/imcodes start\n')).toBe(true);
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart=/usr/local/bin/custom-wrapper.sh --serve\n')).toBe(false);
    expect(isManagedImcodesSystemdUnit('[Unit]\nDescription=IM.codes daemon\n')).toBe(false);
  });

  it('idempotently inserts OOMPolicy=continue and bounded shutdown directives inside [Service] only', () => {
    const input = [
      '[Unit]',
      'Description=IM.codes daemon',
      'OOMPolicy=stop',
      '',
      '[Service]',
      'ExecStart=/opt/imcodes/bin/imcodes-launch.sh start',
      'Restart=always',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');

    const once = patchSystemdServiceUnit(input, { ensureForeground: true });
    expect(once).toContain('ExecStart=/opt/imcodes/bin/imcodes-launch.sh start --foreground');
    expect(once).toContain(SYSTEMD_DAEMON_OOM_POLICY);
    expect(once).toContain(SYSTEMD_DAEMON_KILL_MODE);
    expect(once).toContain(SYSTEMD_DAEMON_TIMEOUT_STOP_SEC);
    expect(once).toContain(SYSTEMD_DAEMON_SEND_SIGKILL);
    // [Unit] OOMPolicy=stop outside [Service] is untouched
    expect(once.slice(0, once.indexOf('[Service]'))).toContain('OOMPolicy=stop');
    // Idempotent on second pass
    expect(patchSystemdServiceUnit(once, { ensureForeground: true })).toBe(once);
  });

  it('normalizes conflicting or duplicate OOMPolicy= entries inside [Service] and preserves CRLF', () => {
    const crlf = [
      '[Unit]',
      'Description=IM.codes daemon',
      '[Service]',
      'ExecStart=/opt/imcodes/bin/imcodes-launch.sh start --foreground',
      'OOMPolicy=kill',
      'OOMPolicy=stop',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\r\n');

    const patched = patchSystemdServiceUnit(crlf);
    expect(patched).toContain('\r\n');
    expect(patched.match(/OOMPolicy=/g)).toHaveLength(1);
    expect(patched).toContain(`OOMPolicy=continue\r\n`);
    expect(patchSystemdServiceUnit(patched)).toBe(patched);
  });

  it('leaves files without a [Service] section untouched', () => {
    const noService = '[Unit]\nDescription=Nothing\n';
    expect(patchSystemdServiceUnit(noService)).toBe(noService);
  });
});

describe('repairInstalledSystemdServiceUnit', () => {
  it('patches managed unit atomically, triggers daemon-reload only on change, and skips symlinks/unmanaged/non-linux', () => {
    const dir = makeTempDir('imcodes-oom-repair-');
    const unitPath = join(dir, 'imcodes.service');
    writeFileSync(unitPath, '[Unit]\nDescription=IM.codes daemon\n\n[Service]\nExecStart=/opt/imcodes/bin/imcodes-launch.sh start\nRestart=always\n', 'utf8');

    let reloadCalls = 0;
    const first = repairInstalledSystemdServiceUnit({
      unitPath,
      platform: 'linux',
      ensureForeground: true,
      execDaemonReload: () => { reloadCalls++; },
    });
    expect(first).toEqual({ changed: true, reason: 'patched', unitPath });
    expect(reloadCalls).toBe(1);
    const afterFirst = readFileSync(unitPath, 'utf8');
    expect(afterFirst).toContain(SYSTEMD_DAEMON_OOM_POLICY);
    expect(afterFirst).toContain('ExecStart=/opt/imcodes/bin/imcodes-launch.sh start --foreground');

    // Second call is a no-op with zero daemon-reload calls
    const second = repairInstalledSystemdServiceUnit({
      unitPath,
      platform: 'linux',
      ensureForeground: true,
      execDaemonReload: () => { reloadCalls++; },
    });
    expect(second).toEqual({ changed: false, reason: 'unchanged', unitPath });
    expect(reloadCalls).toBe(1);

    // Non-linux skips
    expect(repairInstalledSystemdServiceUnit({
      unitPath,
      platform: 'darwin',
      execDaemonReload: () => { reloadCalls++; },
    })).toEqual({ changed: false, reason: 'non-linux' });

    // Missing unit skips
    expect(repairInstalledSystemdServiceUnit({
      unitPath: join(dir, 'missing.service'),
      platform: 'linux',
      execDaemonReload: () => { reloadCalls++; },
    }).reason).toBe('missing');

    // Symlink target is untouched
    const targetFile = join(dir, 'target.service');
    const symlinkPath = join(dir, 'symlink.service');
    const targetOriginal = '[Service]\nExecStart=/opt/imcodes/bin/imcodes-launch.sh start\n';
    writeFileSync(targetFile, targetOriginal, 'utf8');
    symlinkSync(targetFile, symlinkPath);
    expect(repairInstalledSystemdServiceUnit({
      unitPath: symlinkPath,
      platform: 'linux',
      execDaemonReload: () => { reloadCalls++; },
    })).toEqual({ changed: false, reason: 'symlink', unitPath: symlinkPath });
    expect(readFileSync(targetFile, 'utf8')).toBe(targetOriginal);

    // Unmanaged custom unit is untouched
    const customPath = join(dir, 'custom.service');
    const customOriginal = '[Service]\nExecStart=/usr/local/bin/my-custom-daemon\n';
    writeFileSync(customPath, customOriginal, 'utf8');
    expect(repairInstalledSystemdServiceUnit({
      unitPath: customPath,
      platform: 'linux',
      execDaemonReload: () => { reloadCalls++; },
    })).toEqual({ changed: false, reason: 'unmanaged', unitPath: customPath });
    expect(readFileSync(customPath, 'utf8')).toBe(customOriginal);
    expect(reloadCalls).toBe(1);
  });
});

describe('bundled runtime upgrade systemd OOMPolicy=continue support', () => {
  it('adds OOMPolicy=continue alongside ExecStart update and skips symlinks/unmanaged units', () => {
    const dir = makeTempDir('imcodes-rt-oom-');
    const unitPath = join(dir, 'imcodes.service');
    const newExec = '/opt/imcodes/runtime/1.2.0/bin/node /opt/imcodes/runtime/1.2.0/dist/src/index.js start --foreground';
    writeFileSync(unitPath, '[Unit]\nDescription=imcodes\n[Service]\nExecStart=/old/node /old/dist/src/index.js start --foreground\nOOMPolicy=stop\n', 'utf8');

    const backup = prepareServiceLaunchTarget({
      kind: 'systemd',
      filePath: unitPath,
      execStart: newExec,
    });
    expect(backup).not.toBeNull();
    const updated = readFileSync(unitPath, 'utf8');
    expect(updated).toContain(`ExecStart=${newExec}`);
    expect(updated).toContain('OOMPolicy=continue');
    expect(updated).not.toContain('OOMPolicy=stop');

    // Already up-to-date returns null (idempotent)
    expect(prepareServiceLaunchTarget({
      kind: 'systemd',
      filePath: unitPath,
      execStart: newExec,
    })).toBeNull();

    // Symlink is skipped
    const symTarget = join(dir, 'real.service');
    const symPath = join(dir, 'link.service');
    writeFileSync(symTarget, '[Service]\nExecStart=/old/node /old/dist/src/index.js start\n', 'utf8');
    symlinkSync(symTarget, symPath);
    expect(prepareServiceLaunchTarget({
      kind: 'systemd',
      filePath: symPath,
      execStart: newExec,
    })).toBeNull();
    expect(lstatSync(symPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(symTarget, 'utf8')).not.toContain('OOMPolicy=continue');

    // Custom unmanaged unit is skipped
    const customPath = join(dir, 'custom.service');
    const customText = '[Service]\nExecStart=/usr/local/bin/custom-wrapper\n';
    writeFileSync(customPath, customText, 'utf8');
    expect(prepareServiceLaunchTarget({
      kind: 'systemd',
      filePath: customPath,
      execStart: newExec,
    })).toBeNull();
    expect(readFileSync(customPath, 'utf8')).toBe(customText);

    // CRLF preservation with [Service] + non-[Service] safety
    const crlfUnit = '[Unit]\r\nDescription=imcodes\r\n[Service]\r\nExecStart=/old/node /old/index.js start\r\n';
    const crlfUpdated = updateSystemdExecStartContent(crlfUnit, newExec);
    expect(crlfUpdated).toContain(`ExecStart=${newExec}\r\n`);
    expect(crlfUpdated).toContain('OOMPolicy=continue\r\n');
    expect(crlfUpdated).not.toMatch(/[^\r]\n/);
    expect(updateSystemdExecStartContent('[Unit]\r\nDescription=raw', newExec)).toBe(`[Unit]\r\nDescription=raw\r\nExecStart=${newExec}`);
  });
});

function extractPosixUnitRepairFunctions(script: string): string {
  const ownedStart = script.indexOf('owned_systemd_launch_chain()');
  const ownedEnd = script.indexOf('\n}\n', ownedStart);
  const regenStart = script.indexOf('regenerate_launch_chain()');
  const regenEnd = script.indexOf('\nregenerate_launch_chain\n', regenStart);
  expect(ownedStart).toBeGreaterThan(-1);
  expect(ownedEnd).toBeGreaterThan(ownedStart);
  expect(regenStart).toBeGreaterThan(ownedEnd);
  expect(regenEnd).toBeGreaterThan(regenStart);
  return `${script.slice(ownedStart, ownedEnd + 3)}\nrepair_macos_launch_agent() { :; }\n${script.slice(regenStart, regenEnd)}`;
}

describe('POSIX upgrade script regenerate_launch_chain OOMPolicy=continue support', () => {
  function runPosixRegenerate(initialUnit: string | { symlinkTo: string }): { unit: string; target?: string; calls: string[] } {
    const fakeRoot = makeTempDir('imcodes-posix-oom-');
    const homeDir = join(fakeRoot, 'home');
    const binDir = join(fakeRoot, 'bin');
    const pkgDir = join(fakeRoot, 'pkg', 'imcodes');
    const logFile = join(fakeRoot, 'upgrade.log');
    const callsFile = join(fakeRoot, 'systemctl.calls');
    mkdirSync(join(homeDir, '.config', 'systemd', 'user'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(pkgDir, 'bin'), { recursive: true });
    mkdirSync(join(pkgDir, 'dist', 'src'), { recursive: true });
    writeFileSync(join(pkgDir, 'bin', 'imcodes-launch.sh'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(pkgDir, 'dist', 'src', 'index.js'), '// entry\n');

    const svcPath = join(homeDir, '.config', 'systemd', 'user', 'imcodes.service');
    let targetPath: string | undefined;
    if (typeof initialUnit === 'string') {
      writeFileSync(svcPath, initialUnit, 'utf8');
    } else {
      targetPath = join(fakeRoot, 'external-target.service');
      writeFileSync(targetPath, initialUnit.symlinkTo, 'utf8');
      symlinkSync(targetPath, svcPath);
    }

    const systemctlStub = join(binDir, 'systemctl');
    writeFileSync(systemctlStub, `#!/bin/sh\necho "$*" >> "${callsFile}"\n`, { mode: 0o755 });
    chmodSync(systemctlStub, 0o755);

    const script = buildPosixUpgradeScript({
      logFile,
      scriptDir: fakeRoot,
      statusFile: join(fakeRoot, 'status.json'),
      registryArg: '',
      pkgSpec: 'imcodes@1.2.3',
      targetVer: '1.2.3',
      currentVer: '1.2.2',
      oldDaemonPid: null,
      nodeBin: process.execPath,
      nodeDir: join(fakeRoot, 'node-bin'),
      stateDir: join(homeDir, '.imcodes'),
      launchAgentPath: null,
      restartCmd: 'true',
      cleanupAfterSec: 60,
      atomicInstallerPath: join(fakeRoot, 'staged.mjs'),
    });
    const fnBody = extractPosixUnitRepairFunctions(script);

    const harness = [
      'set -e',
      `HOME=${JSON.stringify(homeDir)}`,
      `PATH=${JSON.stringify(binDir)}:/usr/bin:/bin`,
      `LOG=${JSON.stringify(logFile)}`,
      `NEW_LAUNCHER=${JSON.stringify(join(pkgDir, 'bin', 'imcodes-launch.sh'))}`,
      `NEW_IMCODES_SCRIPT=${JSON.stringify(join(pkgDir, 'dist', 'src', 'index.js'))}`,
      `NODE=${JSON.stringify(process.execPath)}`,
      'SKIP_LAUNCH_CHAIN=0',
      'log() { echo "$*" >> "$LOG"; }',
      'uname() { echo Linux; }',
      fnBody,
      'regenerate_launch_chain',
    ].join('\n');

    execFileSync('bash', ['-c', harness], { env: { PATH: `${binDir}:/usr/bin:/bin` } });

    const calls = (() => {
      try {
        return readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean);
      } catch {
        return [];
      }
    })();

    return {
      unit: readFileSync(targetPath ?? svcPath, 'utf8'),
      target: targetPath ? readFileSync(targetPath, 'utf8') : undefined,
      calls,
    };
  }

  it('patches OOMPolicy=continue even when ExecStart is already current, normalizes OOMPolicy=stop, and preserves custom directives', () => {
    const fakeRoot = makeTempDir('imcodes-posix-current-');
    const homeDir = join(fakeRoot, 'home');
    const binDir = join(fakeRoot, 'bin');
    const pkgDir = join(fakeRoot, 'pkg', 'imcodes');
    const logFile = join(fakeRoot, 'upgrade.log');
    const callsFile = join(fakeRoot, 'systemctl.calls');
    mkdirSync(join(homeDir, '.config', 'systemd', 'user'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(pkgDir, 'bin'), { recursive: true });
    mkdirSync(join(pkgDir, 'dist', 'src'), { recursive: true });
    const launcherPath = join(pkgDir, 'bin', 'imcodes-launch.sh');
    writeFileSync(launcherPath, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(pkgDir, 'dist', 'src', 'index.js'), '// entry\n');
    const svcPath = join(homeDir, '.config', 'systemd', 'user', 'imcodes.service');
    writeFileSync(svcPath, [
      '[Unit]',
      'Description=IM.codes daemon',
      '[Service]',
      `ExecStart=${launcherPath} start --foreground`,
      'Restart=always',
      'KillMode=control-group',
      'OOMPolicy=stop',
      'Environment=CUSTOM_FOO=bar',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'), 'utf8');
    writeFileSync(join(binDir, 'systemctl'), `#!/bin/sh\necho "$*" >> "${callsFile}"\n`, { mode: 0o755 });

    const script = buildPosixUpgradeScript({
      logFile,
      scriptDir: fakeRoot,
      statusFile: join(fakeRoot, 'status.json'),
      registryArg: '',
      pkgSpec: 'imcodes@1.2.3',
      targetVer: '1.2.3',
      currentVer: '1.2.2',
      oldDaemonPid: null,
      nodeBin: process.execPath,
      nodeDir: join(fakeRoot, 'node-bin'),
      stateDir: join(homeDir, '.imcodes'),
      launchAgentPath: null,
      restartCmd: 'true',
      cleanupAfterSec: 60,
      atomicInstallerPath: join(fakeRoot, 'staged.mjs'),
    });
    const fnBody = extractPosixUnitRepairFunctions(script);
    const harness = [
      'set -e',
      `HOME=${JSON.stringify(homeDir)}`,
      `PATH=${JSON.stringify(binDir)}:/usr/bin:/bin`,
      `LOG=${JSON.stringify(logFile)}`,
      `NEW_LAUNCHER=${JSON.stringify(launcherPath)}`,
      `NEW_IMCODES_SCRIPT=${JSON.stringify(join(pkgDir, 'dist', 'src', 'index.js'))}`,
      `NODE=${JSON.stringify(process.execPath)}`,
      'SKIP_LAUNCH_CHAIN=0',
      'log() { echo "$*" >> "$LOG"; }',
      'uname() { echo Linux; }',
      fnBody,
      'regenerate_launch_chain',
      'regenerate_launch_chain',
    ].join('\n');

    execFileSync('bash', ['-c', harness], { env: { PATH: `${binDir}:/usr/bin:/bin` } });
    const updated = readFileSync(svcPath, 'utf8');
    expect(updated).toContain('OOMPolicy=continue');
    expect(updated).not.toContain('OOMPolicy=stop');
    expect(updated).toContain('Environment=CUSTOM_FOO=bar');
    expect(updated).toContain('KillMode=control-group');
    // Second run is idempotent -> daemon-reload invoked only once
    expect(readFileSync(callsFile, 'utf8').trim().split('\n')).toEqual(['--user daemon-reload']);
  });

  it('preserves symlinks and unmanaged custom units without calling daemon-reload', () => {
    const symlinkRes = runPosixRegenerate({
      symlinkTo: '[Service]\nExecStart=/old/node /old/index.js start\n',
    });
    expect(symlinkRes.target).toBe('[Service]\nExecStart=/old/node /old/index.js start\n');
    expect(symlinkRes.calls).toEqual([]);

    const customUnit = '[Service]\nExecStart=/usr/local/bin/my-custom-daemon\n';
    const customRes = runPosixRegenerate(customUnit);
    expect(customRes.unit).toBe(customUnit);
    expect(customRes.calls).toEqual([]);
  });
});
