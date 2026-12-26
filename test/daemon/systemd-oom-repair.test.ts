import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SYSTEMD_DAEMON_KILL_MODE,
  SYSTEMD_DAEMON_OOM_POLICY,
  SYSTEMD_DAEMON_RESTART,
  SYSTEMD_DAEMON_RESTART_SEC,
  SYSTEMD_DAEMON_SEND_SIGKILL,
  SYSTEMD_DAEMON_TIMEOUT_STOP_SEC,
  isManagedImcodesSystemdUnit,
  patchSystemdServiceUnit,
} from '../../src/util/systemd-unit.js';
import { repairInstalledSystemdServiceUnit } from '../../src/util/systemd-unit-repair.js';
import {
  prepareServiceLaunchTarget,
  updateSystemdExecStartContent,
} from '../../src/daemon/daemon-runtime-switch-helper.mjs';
import { buildPosixUpgradeScript } from '../../src/util/posix-upgrade-script.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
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

function extractRestartDaemonUnitPatchBlock(): string {
  const sh = readFileSync(join(REPO_ROOT, 'scripts', 'restart-daemon.sh'), 'utf8');
  const start = sh.indexOf('  is_managed_imcodes_unit() {');
  const end = sh.indexOf('\n# Spawn the restart fully detached:', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const block = sh.slice(start, end);
  // Strip trailing `fi` closing the outer `if [[ "$(uname -s)" == "Linux" ]]; then`
  const lastFi = block.lastIndexOf('\nfi\n');
  expect(lastFi).toBeGreaterThan(0);
  return block.slice(0, lastFi);
}

describe('systemd unit OOMPolicy=continue patching & ownership', () => {
  it('recognizes historical and scoped IM.codes units and rejects generic custom Node/wrapper units', () => {
    // Managed historical & scoped shapes
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart=/opt/imcodes/bin/imcodes-launch.sh start --foreground\n')).toBe(true);
    expect(isManagedImcodesSystemdUnit('[Unit]\nDescription=IM.codes Daemon (/home/k/.imcodes-work)\n[Service]\nExecStart="/opt/my app/bin/imcodes-launch.sh" start --foreground\n')).toBe(true);
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart=/usr/bin/node /opt/imcodes/dist/src/index.js start\n')).toBe(true);
    expect(isManagedImcodesSystemdUnit('[Unit]\nDescription=IM.codes Daemon (/home/k/.imcodes-test)\n[Service]\nExecStart=/usr/bin/node /home/k/codedeck/codedeck/dist/src/index.js start --foreground\n')).toBe(true);
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart=/usr/local/bin/imcodes start\n')).toBe(true);
    expect(isManagedImcodesSystemdUnit('[Unit]\nDescription=imcodes\n[Service]\nExecStart=/opt/imcodes/daemon-runtime/current/bin/node /opt/imcodes/daemon-runtime/current/package/dist/src/index.js start --foreground\n')).toBe(true);

    // Custom / non-IM.codes units MUST be rejected
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart=/usr/bin/node /srv/custom/index.js start --foreground\n')).toBe(false);
    expect(isManagedImcodesSystemdUnit('[Unit]\nDescription=My Custom Service\n[Service]\nExecStart=/usr/bin/node /srv/custom/index.js start --foreground\n')).toBe(false);
    expect(isManagedImcodesSystemdUnit('[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/usr/bin/node /srv/custom/index.js start --foreground\n')).toBe(false);
    expect(isManagedImcodesSystemdUnit('[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/usr/local/bin/custom-wrapper.sh --serve\n')).toBe(false);
    expect(isManagedImcodesSystemdUnit('[Unit]\nDescription=Custom App\n[Service]\nExecStart=/opt/imcodes/bin/imcodes-launch.sh start --foreground\n')).toBe(false);
    expect(isManagedImcodesSystemdUnit('[Unit]\nDescription=IM.codes Daemon\n')).toBe(false);
    // Multi-command / Type=oneshot / reset ExecStart units MUST be rejected
    expect(isManagedImcodesSystemdUnit('[Service]\nType=oneshot\nExecStart=/usr/local/bin/custom-prepare\nExecStart=/usr/local/bin/imcodes start --foreground\n')).toBe(false);
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart=/usr/local/bin/custom-prepare\nExecStart=/usr/local/bin/imcodes start --foreground\n')).toBe(false);
    expect(isManagedImcodesSystemdUnit('[Service]\nExecStart=/usr/local/bin/custom-prepare\nExecStart=\nExecStart=/usr/local/bin/imcodes start --foreground\n')).toBe(false);
    expect(isManagedImcodesSystemdUnit('[Service]\nType=oneshot\nExecStart=/usr/local/bin/imcodes start --foreground\n')).toBe(false);
    expect(isManagedImcodesSystemdUnit('[Unit]\nDescription=IM.codes Daemon\n[Service]\nType=simple\nExecStart=/opt/imcodes/bin/imcodes-launch.sh start --foreground\n')).toBe(true);
  });

  it('normalizes whitespace around = and eliminates shadowed OOMPolicy = stop while keeping non-[Service] sections untouched', () => {
    const shadowed = [
      '[Unit]',
      'Description=IM.codes daemon',
      'OOMPolicy = stop',
      '',
      '[Service]',
      'ExecStart = /opt/imcodes/bin/imcodes-launch.sh start',
      'Restart = on-failure',
      'Restart = no',
      'RestartSec = 30',
      'KillMode = process',
      'OOMPolicy=continue',
      'OOMPolicy = stop',
      'TimeoutStopSec = 10s',
      'SendSIGKILL = no',
      '',
      '[Install]',
      'OOMPolicy=continue',
      'WantedBy=default.target',
      '',
    ].join('\n');

    const once = patchSystemdServiceUnit(shadowed, { ensureForeground: true });
    const serviceSection = once.slice(once.indexOf('[Service]'), once.indexOf('[Install]'));
    expect(serviceSection).toContain('ExecStart=/opt/imcodes/bin/imcodes-launch.sh start --foreground');
    expect(serviceSection.match(/^Restart=/gm)).toHaveLength(1);
    expect(serviceSection).toContain(SYSTEMD_DAEMON_RESTART);
    expect(serviceSection.match(/^RestartSec=/gm)).toHaveLength(1);
    expect(serviceSection).toContain(SYSTEMD_DAEMON_RESTART_SEC);
    expect(serviceSection).not.toContain('on-failure');
    expect(serviceSection.match(/OOMPolicy/g)).toHaveLength(1);
    expect(serviceSection).toContain(SYSTEMD_DAEMON_OOM_POLICY);
    expect(serviceSection).not.toContain('stop');
    expect(serviceSection).toContain(SYSTEMD_DAEMON_KILL_MODE);
    expect(serviceSection).toContain(SYSTEMD_DAEMON_TIMEOUT_STOP_SEC);
    expect(serviceSection).toContain(SYSTEMD_DAEMON_SEND_SIGKILL);
    // Out-of-section directives preserved verbatim
    expect(once.slice(0, once.indexOf('[Service]'))).toContain('OOMPolicy = stop');
    expect(once.slice(once.indexOf('[Install]'))).toContain('OOMPolicy=continue');
    // Second pass is strictly idempotent
    expect(patchSystemdServiceUnit(once, { ensureForeground: true })).toBe(once);
  });

  it('normalizes conflicting or duplicate OOMPolicy= entries inside [Service] and preserves CRLF', () => {
    const crlf = [
      '[Unit]',
      'Description=IM.codes daemon',
      '[Service]',
      'ExecStart=/opt/imcodes/bin/imcodes-launch.sh start --foreground',
      'OOMPolicy=kill',
      'OOMPolicy = stop',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\r\n');

    const patched = patchSystemdServiceUnit(crlf);
    expect(patched).toContain('\r\n');
    expect(patched.match(/OOMPolicy=/g)).toHaveLength(1);
    expect(patched).toContain('OOMPolicy=continue\r\n');
    expect(patched).not.toContain('stop');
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
    writeFileSync(unitPath, [
      '[Unit]',
      'Description=IM.codes daemon',
      '',
      '[Service]',
      'ExecStart=/opt/imcodes/bin/imcodes-launch.sh start',
      'OOMPolicy=continue',
      'OOMPolicy = stop',
      'Restart=always',
      '',
    ].join('\n'), 'utf8');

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
    expect(afterFirst.match(/OOMPolicy/g)).toHaveLength(1);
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

    // Generic custom Node unit and custom wrapper unit remain untouched byte-for-byte
    const customNodePath = join(dir, 'custom-node.service');
    const customNodeOriginal = '[Service]\nExecStart=/usr/bin/node /srv/custom/index.js start --foreground\n';
    writeFileSync(customNodePath, customNodeOriginal, 'utf8');
    expect(repairInstalledSystemdServiceUnit({
      unitPath: customNodePath,
      platform: 'linux',
      execDaemonReload: () => { reloadCalls++; },
    })).toEqual({ changed: false, reason: 'unmanaged', unitPath: customNodePath });
    expect(readFileSync(customNodePath, 'utf8')).toBe(customNodeOriginal);

    const customWrapperPath = join(dir, 'custom-wrapper.service');
    const customWrapperOriginal = '[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/usr/local/bin/my-custom-daemon\n';
    writeFileSync(customWrapperPath, customWrapperOriginal, 'utf8');
    expect(repairInstalledSystemdServiceUnit({
      unitPath: customWrapperPath,
      platform: 'linux',
      execDaemonReload: () => { reloadCalls++; },
    })).toEqual({ changed: false, reason: 'unmanaged', unitPath: customWrapperPath });
    expect(readFileSync(customWrapperPath, 'utf8')).toBe(customWrapperOriginal);

    const oneshotMultiPath = join(dir, 'oneshot-multi.service');
    const oneshotMultiOriginal = '[Service]\nType=oneshot\nExecStart=/usr/local/bin/custom-prepare\nExecStart=/usr/local/bin/imcodes start --foreground\n';
    writeFileSync(oneshotMultiPath, oneshotMultiOriginal, 'utf8');
    expect(repairInstalledSystemdServiceUnit({
      unitPath: oneshotMultiPath,
      platform: 'linux',
      execDaemonReload: () => { reloadCalls++; },
    })).toEqual({ changed: false, reason: 'unmanaged', unitPath: oneshotMultiPath });
    expect(readFileSync(oneshotMultiPath, 'utf8')).toBe(oneshotMultiOriginal);
    expect(reloadCalls).toBe(1);
  });
});

describe('bundled runtime upgrade systemd OOMPolicy=continue support', () => {
  it('adds OOMPolicy=continue, drops shadowed OOMPolicy = stop, and skips symlinks/custom Node units', () => {
    const dir = makeTempDir('imcodes-rt-oom-');
    const unitPath = join(dir, 'imcodes.service');
    const newExec = '/opt/imcodes/runtime/1.2.0/bin/node /opt/imcodes/runtime/1.2.0/dist/src/index.js start --foreground';
    writeFileSync(unitPath, [
      '[Unit]',
      'Description=imcodes',
      'OOMPolicy = stop',
      '[Service]',
      'ExecStart = /old/node /old/imcodes/dist/src/index.js start --foreground',
      'OOMPolicy=continue',
      'OOMPolicy = stop',
      '',
    ].join('\n'), 'utf8');

    const backup = prepareServiceLaunchTarget({
      kind: 'systemd',
      filePath: unitPath,
      execStart: newExec,
    });
    expect(backup).not.toBeNull();
    const updated = readFileSync(unitPath, 'utf8');
    expect(updated.slice(0, updated.indexOf('[Service]'))).toContain('OOMPolicy = stop');
    const svcPart = updated.slice(updated.indexOf('[Service]'));
    expect(svcPart).toContain(`ExecStart=${newExec}`);
    expect(svcPart.match(/OOMPolicy/g)).toHaveLength(1);
    expect(svcPart).toContain('OOMPolicy=continue');
    expect(svcPart).not.toContain('OOMPolicy = stop');

    // Already up-to-date returns null (idempotent)
    expect(prepareServiceLaunchTarget({
      kind: 'systemd',
      filePath: unitPath,
      execStart: newExec,
    })).toBeNull();

    // Symlink is skipped
    const symTarget = join(dir, 'real.service');
    const symPath = join(dir, 'link.service');
    writeFileSync(symTarget, '[Service]\nExecStart=/old/node /old/imcodes/dist/src/index.js start\n', 'utf8');
    symlinkSync(symTarget, symPath);
    expect(prepareServiceLaunchTarget({
      kind: 'systemd',
      filePath: symPath,
      execStart: newExec,
    })).toBeNull();
    expect(lstatSync(symPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(symTarget, 'utf8')).not.toContain('OOMPolicy=continue');

    // Custom generic Node unit is skipped byte-for-byte
    const customNodePath = join(dir, 'custom-node.service');
    const customNodeText = '[Service]\nExecStart=/usr/bin/node /srv/custom/index.js start --foreground\n';
    writeFileSync(customNodePath, customNodeText, 'utf8');
    expect(prepareServiceLaunchTarget({
      kind: 'systemd',
      filePath: customNodePath,
      execStart: newExec,
    })).toBeNull();
    expect(readFileSync(customNodePath, 'utf8')).toBe(customNodeText);

    // Custom wrapper unit with IM.codes Description is also skipped byte-for-byte
    const customWrapperPath = join(dir, 'custom-wrapper.service');
    const customWrapperText = '[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/usr/local/bin/custom-wrapper\n';
    writeFileSync(customWrapperPath, customWrapperText, 'utf8');
    expect(prepareServiceLaunchTarget({
      kind: 'systemd',
      filePath: customWrapperPath,
      execStart: newExec,
    })).toBeNull();
    expect(readFileSync(customWrapperPath, 'utf8')).toBe(customWrapperText);

    // Multi-command Type=oneshot unit with trailing imcodes start is skipped byte-for-byte
    const oneshotMultiPath = join(dir, 'oneshot-multi.service');
    const oneshotMultiText = '[Service]\nType=oneshot\nExecStart=/usr/local/bin/custom-prepare\nExecStart=/usr/local/bin/imcodes start --foreground\n';
    writeFileSync(oneshotMultiPath, oneshotMultiText, 'utf8');
    expect(prepareServiceLaunchTarget({
      kind: 'systemd',
      filePath: oneshotMultiPath,
      execStart: newExec,
    })).toBeNull();
    expect(readFileSync(oneshotMultiPath, 'utf8')).toBe(oneshotMultiText);

    // CRLF preservation with [Service] + non-[Service] safety
    const crlfUnit = '[Unit]\r\nDescription=imcodes\r\n[Service]\r\nExecStart=/old/node /old/imcodes/dist/src/index.js start\r\n';
    const crlfUpdated = updateSystemdExecStartContent(crlfUnit, newExec);
    expect(crlfUpdated).toContain(`ExecStart=${newExec}\r\n`);
    expect(crlfUpdated).toContain('OOMPolicy=continue\r\n');
    expect(crlfUpdated).not.toMatch(/[^\r]\n/);
    expect(updateSystemdExecStartContent('[Unit]\r\nDescription=raw', newExec)).toBe(`[Unit]\r\nDescription=raw\r\nExecStart=${newExec}`);
  });
});

describe('POSIX upgrade script regenerate_launch_chain OOMPolicy=continue support', () => {
  function runPosixRegenerate(
    initialUnit: string | { symlinkTo: string },
    options?: { useCurrentLauncher?: boolean; runs?: number },
  ): { unit: string; target?: string; calls: string[] } {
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
    const launcherPath = join(pkgDir, 'bin', 'imcodes-launch.sh');
    writeFileSync(launcherPath, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(pkgDir, 'dist', 'src', 'index.js'), '// entry\n');

    const resolvedContent = typeof initialUnit === 'string'
      ? initialUnit.replaceAll('__LAUNCHER__', launcherPath)
      : initialUnit.symlinkTo.replaceAll('__LAUNCHER__', launcherPath);

    const svcPath = join(homeDir, '.config', 'systemd', 'user', 'imcodes.service');
    let targetPath: string | undefined;
    if (typeof initialUnit === 'string') {
      writeFileSync(svcPath, resolvedContent, 'utf8');
    } else {
      targetPath = join(fakeRoot, 'external-target.service');
      writeFileSync(targetPath, resolvedContent, 'utf8');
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
    const repeatCount = options?.runs ?? 1;
    const invocations = Array.from({ length: repeatCount }, () => 'regenerate_launch_chain');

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
      ...invocations,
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

  it('eliminates shadowed OOMPolicy = stop when ExecStart is current, preserves out-of-section directives, and is idempotent', () => {
    const res = runPosixRegenerate(
      [
        '[Unit]',
        'Description=IM.codes Daemon (/home/k/.imcodes-scoped)',
        'OOMPolicy = stop',
        '[Service]',
        'ExecStart=__LAUNCHER__ start --foreground',
        'Restart=always',
        'KillMode=control-group',
        'OOMPolicy=continue',
        'OOMPolicy = stop',
        'Environment=CUSTOM_FOO=bar',
        '[Install]',
        'OOMPolicy=continue',
        'WantedBy=default.target',
        '',
      ].join('\n'),
      { runs: 2 },
    );
    expect(res.unit.slice(0, res.unit.indexOf('[Service]'))).toContain('OOMPolicy = stop');
    const svc = res.unit.slice(res.unit.indexOf('[Service]'), res.unit.indexOf('[Install]'));
    expect(svc.match(/OOMPolicy/g)).toHaveLength(1);
    expect(svc).toContain('OOMPolicy=continue');
    expect(svc).not.toContain('stop');
    expect(svc).toContain('Environment=CUSTOM_FOO=bar');
    expect(svc).toContain('KillMode=control-group');
    // Second run did not rewrite or invoke daemon-reload again
    expect(res.calls).toEqual(['--user daemon-reload']);
  });

  it('preserves symlinks, generic custom Node units, and custom ExecStart units byte-for-byte without daemon-reload', () => {
    const symlinkRes = runPosixRegenerate({
      symlinkTo: '[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/old/node /old/imcodes/dist/src/index.js start\n',
    });
    expect(symlinkRes.target).toBe('[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/old/node /old/imcodes/dist/src/index.js start\n');
    expect(symlinkRes.calls).toEqual([]);

    const customNodeUnit = '[Service]\nExecStart=/usr/bin/node /srv/custom/index.js start --foreground\n';
    const customNodeRes = runPosixRegenerate(customNodeUnit);
    expect(customNodeRes.unit).toBe(customNodeUnit);
    expect(customNodeRes.calls).toEqual([]);

    const customWrapperUnit = '[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/usr/local/bin/my-custom-daemon\n';
    const customWrapperRes = runPosixRegenerate(customWrapperUnit);
    expect(customWrapperRes.unit).toBe(customWrapperUnit);
    expect(customWrapperRes.calls).toEqual([]);

    const oneshotMultiUnit = '[Service]\nType=oneshot\nExecStart=/usr/local/bin/custom-prepare\nExecStart=/usr/local/bin/imcodes start --foreground\n';
    const oneshotMultiRes = runPosixRegenerate(oneshotMultiUnit);
    expect(oneshotMultiRes.unit).toBe(oneshotMultiUnit);
    expect(oneshotMultiRes.calls).toEqual([]);
  });
});

describe('scripts/restart-daemon.sh systemd patcher safety & OOMPolicy=continue', () => {
  function runRestartUnitPatch(initialUnit: string | { symlinkTo: string }, runs = 1): { unit: string; stdout: string } {
    const dir = makeTempDir('imcodes-restart-patch-');
    const unitPath = join(dir, 'imcodes.service');
    const projectRoot = join(dir, 'project');
    mkdirSync(projectRoot, { recursive: true });
    let targetPath: string | undefined;
    if (typeof initialUnit === 'string') {
      writeFileSync(unitPath, initialUnit, 'utf8');
    } else {
      targetPath = join(dir, 'target.service');
      writeFileSync(targetPath, initialUnit.symlinkTo, 'utf8');
      symlinkSync(targetPath, unitPath);
    }

    const block = extractRestartDaemonUnitPatchBlock();
    const repeat = Array.from({ length: runs }, () => block).join('\n');
    const harness = [
      'set -euo pipefail',
      `USER_SERVICE=${JSON.stringify(unitPath)}`,
      `PROJECT_ROOT=${JSON.stringify(projectRoot)}`,
      // Stub systemd-analyze so unit tests never depend on user dbus
      'systemd-analyze() { return 0; }',
      repeat,
    ].join('\n');

    const stdout = execFileSync('bash', ['-c', harness], { encoding: 'utf8' });
    return {
      unit: readFileSync(targetPath ?? unitPath, 'utf8'),
      stdout,
    };
  }

  it('patches managed unit with shadowed OOMPolicy = stop and is idempotent on second run', () => {
    const res = runRestartUnitPatch([
      '[Unit]',
      'Description=IM.codes Daemon',
      'OOMPolicy = stop',
      '',
      '[Service]',
      'ExecStart=/old/imcodes/bin/imcodes-launch.sh start --foreground',
      'KillMode=control-group',
      'OOMPolicy=continue',
      'OOMPolicy = stop',
      'TimeoutStopSec=45s',
      'SendSIGKILL=yes',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'), 2);

    const svc = res.unit.slice(res.unit.indexOf('[Service]'), res.unit.indexOf('[Install]'));
    expect(svc.match(/OOMPolicy/g)).toHaveLength(1);
    expect(svc).toContain('OOMPolicy=continue');
    expect(svc).not.toContain('stop');
    expect(res.unit.slice(0, res.unit.indexOf('[Service]'))).toContain('OOMPolicy = stop');
    // Only patched once across 2 runs
    expect(res.stdout.match(/Patched systemd ExecStart/g)).toHaveLength(1);
  });

  it('leaves custom Node entrypoints, custom wrappers, and symlinks untouched byte-for-byte', () => {
    const customNode = '[Service]\nExecStart=/usr/bin/node /srv/custom/index.js start --foreground\n';
    expect(runRestartUnitPatch(customNode).unit).toBe(customNode);

    const customWrapper = '[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/usr/local/bin/custom-wrapper\n';
    expect(runRestartUnitPatch(customWrapper).unit).toBe(customWrapper);

    const symOriginal = '[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/old/imcodes/bin/imcodes-launch.sh start\n';
    expect(runRestartUnitPatch({ symlinkTo: symOriginal }).unit).toBe(symOriginal);

    const oneshotMulti = '[Service]\nType=oneshot\nExecStart=/usr/local/bin/custom-prepare\nExecStart=/usr/local/bin/imcodes start --foreground\n';
    expect(runRestartUnitPatch(oneshotMulti).unit).toBe(oneshotMulti);
  });

  it('executes owned_systemd_launch_chain and is_managed_imcodes_unit cleanly under host awk across managed and custom boundary units', () => {
    const dir = makeTempDir('imcodes-awk-ownership-');
    const generated = buildPosixUpgradeScript({
      logFile: join(dir, 'upgrade.log'),
      scriptDir: dir,
      statusFile: join(dir, 'status.json'),
      registryArg: '',
      pkgSpec: 'imcodes@2.0.0',
      targetVer: '2.0.0',
      currentVer: '1.0.0',
      oldDaemonPid: null,
      restartCmd: 'true',
      launchAgentPath: join(dir, 'Library/LaunchAgents/imcodes.daemon.plist'),
      cleanupAfterSec: 3600,
      stateDir: join(dir, 'state'),
      nodeBin: '/usr/bin/node',
      nodeDir: '/usr/bin',
      atomicInstallerPath: join(dir, 'staged.mjs'),
    });
    const ownedFnStart = generated.indexOf('owned_systemd_launch_chain()');
    const ownedFnEnd = generated.indexOf('\n}\n', ownedFnStart) + 3;
    const ownedFn = generated.slice(ownedFnStart, ownedFnEnd);
    expect(ownedFn).toContain('\\/');
    expect(ownedFn).toContain('[^\\/]');
    expect(ownedFn).not.toContain('[/]');
    expect(ownedFn).not.toContain('[^/]');
    expect(ownedFn).not.toContain('\\\\/');

    const restartText = readFileSync(join(REPO_ROOT, 'scripts', 'restart-daemon.sh'), 'utf8');
    const managedFnStart = restartText.indexOf('is_managed_imcodes_unit()');
    const managedFnEnd = restartText.indexOf('\n  }\n', managedFnStart) + 5;
    const managedFn = restartText.slice(managedFnStart, managedFnEnd);
    expect(managedFn).toContain('\\/');
    expect(managedFn).toContain('[^\\/]');
    expect(managedFn).not.toContain('[/]');
    expect(managedFn).not.toContain('[^/]');

    const cases: Array<{ name: string; content: string; expected: boolean }> = [
      {
        name: 'bare imcodes binary',
        content: '[Service]\nExecStart=imcodes start --foreground\n',
        expected: true,
      },
      {
        name: 'launcher binary',
        content: '[Service]\nExecStart=/usr/local/bin/imcodes-launch.sh start --foreground\n',
        expected: true,
      },
      {
        name: 'quoted path with spaces',
        content: '[Unit]\nDescription=IM.codes Daemon (/home/k/.imcodes-work)\n[Service]\nExecStart="/opt/my app/bin/imcodes-launch.sh" start --foreground\n',
        expected: true,
      },
      {
        name: 'node with .imcodes path',
        content: '[Service]\nExecStart=/usr/local/bin/node20 /home/k/.imcodes/pkg/index.js start\n',
        expected: true,
      },
      {
        name: 'node with imcodes-hyphenated path',
        content: '[Service]\nExecStart="/opt/node dir/bin/node" "/opt/imcodes-dev/dist/imcodes.js" start --foreground\n',
        expected: true,
      },
      {
        name: 'trusted desc with dist/src/index.js',
        content: '[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/usr/bin/node /srv/work/dist/src/index.js start --foreground\n',
        expected: true,
      },
      {
        name: 'custom node script rejected',
        content: '[Service]\nExecStart=/usr/local/bin/node /srv/my-app/index.js start\n',
        expected: false,
      },
      {
        name: 'extra slash after node rejected',
        content: '[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/usr/bin/node/evil /opt/imcodes/dist/src/index.js start --foreground\n',
        expected: false,
      },
      {
        name: 'untrusted dist/src/index.js without Description rejected',
        content: '[Service]\nExecStart=/usr/bin/node /srv/other/dist/src/index.js start --foreground\n',
        expected: false,
      },
    ];

    for (const [idx, c] of cases.entries()) {
      const unitPath = join(dir, `unit-${idx}.service`);
      writeFileSync(unitPath, c.content, 'utf8');
      for (const fnBody of [ownedFn, managedFn]) {
        const fnName = fnBody.startsWith('owned_systemd_launch_chain')
          ? 'owned_systemd_launch_chain'
          : 'is_managed_imcodes_unit';
        let status = 0;
        let stderr = '';
        try {
          execFileSync('bash', ['-c', `${fnBody}\n${fnName} "$1"`, 'bash', unitPath], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (err) {
          const e = err as { status?: number; stderr?: string };
          status = e.status ?? 1;
          stderr = e.stderr ?? '';
        }
        expect(stderr, `${c.name} (${fnName}) stderr`).toBe('');
        expect(status, `${c.name} (${fnName}) exit`).toBe(c.expected ? 0 : 1);
      }
    }
  });
});
