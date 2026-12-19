import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { detectInstalledAgentsWithMetadata } from '../../src/agent/agent-availability.js';
import { planDesktopInstallerCompatibility } from '../../shared/desktop-installer-compatibility.js';
import { probeDesktopInstallEnvironment } from '../../src/node/desktop-installer-probe.js';
// @ts-expect-error ESM script module
import { buildLinuxInstallers } from '../../scripts/build-linux-installer.mjs';
// @ts-expect-error ESM script module
import { buildMacosInstaller, refreshMacosPkgManifest } from '../../scripts/build-macos-installer.mjs';
// @ts-expect-error ESM script module
import {
  assembleAndSignMacosNodeAppBundle,
  renderMacosNodeAppInfoPlist,
} from '../../scripts/build-edge-node.mjs';
// @ts-expect-error ESM script module
import { generateControlledNodeReleaseManifest } from '../../scripts/generate-controlled-node-manifest.mjs';
// @ts-expect-error ESM script module
import {
  CONTROLLED_NODE_MACOS_APP_ARCHIVE_FILENAME,
  CONTROLLED_NODE_MACOS_APP_MANIFEST_FILENAME,
  CONTROLLED_NODE_MACOS_APP_NAME,
  CONTROLLED_NODE_MACOS_BUNDLE_ID,
  CONTROLLED_NODE_MACOS_EXECUTABLE_NAME,
} from '../../shared/controlled-node-macos-app.js';
// @ts-expect-error ESM script module
import {
  buildWindowsInstaller,
  parseCliArgs,
  renderWindowsInnoSetupIss,
  renderWindowsPhaseAInstallerPs1,
  resolveWindowsSigningConfig,
} from '../../scripts/build-windows-installer.mjs';
// @ts-expect-error ESM script module
import {
  renderLinuxControlledNodeSystemdUnit,
  renderMacosControlledNodeLaunchDaemonPlist,
  renderMacosControlledNodeWatchdogLaunchDaemonPlist,
  renderPosixPhaseARunnerScript,
  stageDaemonRuntimePayload,
} from '../../scripts/desktop-installer-shared.mjs';
// @ts-expect-error ESM script module
import { createArchiveFromDir } from '../../scripts/daemon-runtime-artifacts.mjs';
// @ts-expect-error ESM script module
import { selectDeveloperIdSigningIdentity } from '../../scripts/macos-release-signing.mjs';
// @ts-expect-error ESM script module
import { killProcessTree, runBoundedSmoke } from '../../scripts/run-bounded-smoke.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'imcodes-inst-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function readStartTokenForPid(pid: number): string {
  if (process.platform === 'linux') {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const lastParen = stat.lastIndexOf(')');
    const fields = stat.slice(lastParen + 1).trim().split(/\s+/);
    const ticks = fields[19];
    if (!ticks || !/^\d+$/.test(ticks)) {
      throw new Error(`Failed to extract /proc/${pid}/stat starttime`);
    }
    return `linux:${ticks}`;
  }
  const lstart = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' })
    .trim()
    .replace(/\s+/g, ' ');
  return `ps:${lstart}`;
}

async function spawnWorkerNode(script = 'setInterval(() => {}, 1000);') {
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  if (!child.pid) throw new Error('failed to spawn worker node');
  await new Promise((r) => setTimeout(r, 80));
  return child;
}

function isPidAliveNode(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const HAS_DPKG_DEB = (() => {
  try {
    return spawnSync('dpkg-deb', ['--version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
})();

function findDeadPid(start = 9999999): number {
  let candidate = start;
  while (isPidAliveNode(candidate)) {
    candidate += 1;
  }
  return candidate;
}

function createFakeRuntimeDir(
  root: string,
  os: 'linux' | 'darwin' | 'win32',
  version = '0.9.5',
): string {
  const rtDir = join(root, `runtime-${os}`);
  const nodeRel = os === 'win32' ? 'node.exe' : join('bin', 'node');
  const nodePath = join(rtDir, nodeRel);
  mkdirSync(join(nodePath, '..'), { recursive: true });
  mkdirSync(join(rtDir, 'package', 'dist', 'src'), { recursive: true });
  if (os === 'win32') {
    writeFileSync(nodePath, 'fake-node-exe', 'utf8');
  } else {
    writeFileSync(
      nodePath,
      `#!/bin/sh\nprintf 'IMCODES_CLI_EXEC version=%s entry=%s args=%s\\n' "${version}" "$1" "$2"\n`,
      'utf8',
    );
    chmodSync(nodePath, 0o755);
  }
  writeFileSync(
    join(rtDir, 'package', 'package.json'),
    JSON.stringify({ name: 'imcodes', version }),
  );
  writeFileSync(
    join(rtDir, 'package', 'dist', 'src', 'index.js'),
    `console.log("imcodes ${version}");\n`,
  );
  return rtDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AC 3: Three-platform installer builders & CI wiring', () => {
  it('builds Linux .deb + offline .sh, verifies .deb contents, and executes all Phase A + rollback scenarios in isolated temp dir', async () => {
    const root = makeTempDir();
    const runtimeDir = createFakeRuntimeDir(root, 'linux', '0.9.5');
    const fakeNodeExe = join(root, 'imcodes-node-linux');
    writeFileSync(fakeNodeExe, '#!/bin/sh\necho node-exe\n', { mode: 0o755 });
    const outDir = join(root, 'out');

    const res = await buildLinuxInstallers({
      arch: 'x64',
      version: '0.9.5',
      runtimeDir,
      nodeExe: fakeNodeExe,
      outDir,
      skipDeb: !HAS_DPKG_DEB,
    });

    expect(existsSync(res.shPath)).toBe(true);
    expect(existsSync(`${res.shPath}.manifest.json`)).toBe(true);
    const shManifest = JSON.parse(readFileSync(`${res.shPath}.manifest.json`, 'utf8')) as {
      artifact: { sha256: string };
    };
    expect(shManifest.artifact.sha256).toMatch(/^[a-f0-9]{64}$/u);

    if (HAS_DPKG_DEB) {
      expect(existsSync(res.debPath)).toBe(true);
      expect(existsSync(`${res.debPath}.manifest.json`)).toBe(true);

      // Verify .deb structure via dpkg-deb
      const debInfo = execFileSync('dpkg-deb', ['--info', res.debPath], { encoding: 'utf8' });
      expect(debInfo).toContain('Package: imcodes-desktop');
      expect(debInfo).toContain('Architecture: amd64');
      const debContents = execFileSync('dpkg-deb', ['--contents', res.debPath], { encoding: 'utf8' });
      expect(debContents).toContain('./opt/imcodes/daemon-runtime/releases/0.9.5/bin/node');
      expect(debContents).toContain('./usr/lib/systemd/user/imcodes.service');
      expect(debContents).toContain('./usr/share/applications/aidesk.desktop');
      expect(debContents).toContain('./var/lib/imcodes-node/imcodes-node');
    }

    // Scenario 1: Clean isolated install via offline .sh + empty PATH CLI + rollback
    const isoRoot = join(root, 'iso-clean');
    const isoHome = join(root, 'home-clean');
    mkdirSync(isoHome, { recursive: true });
    const dryOut = execFileSync(
      res.shPath,
      ['--isolated-root', isoRoot, '--home', isoHome, '--check'],
      { encoding: 'utf8' },
    );
    expect(dryOut).toContain('PHASE_A_PLAN scenario=clean');

    const installOut = execFileSync(
      res.shPath,
      ['--isolated-root', isoRoot, '--home', isoHome, '--no-service-control'],
      { encoding: 'utf8' },
    );
    expect(installOut).toContain('INSTALL_OK scenario=clean');
    expect(readlinkSync(join(isoRoot, 'daemon-runtime', 'current'))).toBe(
      join(isoRoot, 'daemon-runtime', 'releases', '0.9.5'),
    );
    const cliOut = execFileSync(join(isoRoot, 'bin', 'imcodes'), ['--version'], {
      env: { PATH: '/nonexistent', HOME: isoHome },
      encoding: 'utf8',
    });
    expect(cliOut).toContain('IMCODES_CLI_EXEC version=0.9.5');

    // Rollback clean install -> removes newly created CLI wrapper, systemd unit, and current symlink
    execFileSync(
      res.shPath,
      ['--isolated-root', isoRoot, '--home', isoHome, '--rollback', join(isoRoot, 'rollback-snapshot')],
      { encoding: 'utf8' },
    );
    expect(existsSync(join(isoRoot, 'bin', 'imcodes'))).toBe(false);
    expect(existsSync(join(isoHome, '.config', 'systemd', 'user', 'imcodes.service'))).toBe(false);
    expect(existsSync(join(isoRoot, 'daemon-runtime', 'current'))).toBe(false);

    // Scenario 2: Partial semi-installed (existing server.json + credential.json + sqlite preserved)
    const isoPartial = join(root, 'iso-partial');
    const homePartial = join(root, 'home-partial');
    mkdirSync(join(homePartial, '.imcodes'), { recursive: true });
    mkdirSync(join(isoPartial, 'controlled-node'), { recursive: true });
    const serverJson = join(homePartial, '.imcodes', 'server.json');
    const credJson = join(isoPartial, 'controlled-node', 'credential.json');
    const sqliteFile = join(homePartial, '.imcodes', 'context.sqlite');
    writeFileSync(serverJson, '{"serverId":"srv-p","workerUrl":"https://app.im.codes","token":"tok"}');
    writeFileSync(credJson, '{"nodeId":"9999999999","token":"node-tok"}');
    writeFileSync(sqliteFile, 'sqlite-keep');
    const partialOut = execFileSync(
      res.shPath,
      ['--isolated-root', isoPartial, '--home', homePartial, '--no-service-control'],
      { encoding: 'utf8' },
    );
    expect(partialOut).toContain('INSTALL_OK scenario=partial_preserve');
    expect(readFileSync(credJson, 'utf8')).toBe('{"nodeId":"9999999999","token":"node-tok"}');
    expect(readFileSync(sqliteFile, 'utf8')).toBe('sqlite-keep');

    // Scenario 3: Dev symlink exemption
    const isoDev = join(root, 'iso-dev');
    const homeDev = join(root, 'home-dev');
    const devRepo = join(root, 'dev-repo');
    mkdirSync(join(devRepo, '.git'), { recursive: true });
    mkdirSync(join(devRepo, 'dist', 'src'), { recursive: true });
    mkdirSync(join(isoDev, 'bin'), { recursive: true });
    mkdirSync(homeDev, { recursive: true });
    const devEntry = join(devRepo, 'dist', 'src', 'index.js');
    writeFileSync(devEntry, '#!/bin/sh\necho dev\n', { mode: 0o755 });
    const devCli = join(isoDev, 'bin', 'imcodes');
    symlinkSync(devEntry, devCli);
    const devOut = execFileSync(
      res.shPath,
      ['--isolated-root', isoDev, '--home', homeDev, '--no-service-control'],
      { encoding: 'utf8' },
    );
    expect(devOut).toContain('INSTALL_OK scenario=dev_symlink_exempt preserve_cli=1 preserve_autostart=1');
    expect(lstatSync(devCli).isSymbolicLink()).toBe(true);

    // Scenario 5: Legacy broken (-2147020576) + expired .tmp cleanup + rollback
    const isoLegacy = join(root, 'iso-legacy');
    const homeLegacy = join(root, 'home-legacy');
    const stateLegacy = join(homeLegacy, '.imcodes');
    mkdirSync(join(homeLegacy, '.config', 'systemd', 'user'), { recursive: true });
    mkdirSync(stateLegacy, { recursive: true });
    const keepSrv = join(stateLegacy, 'server.json');
    const keepLock = join(stateLegacy, 'daemon.lock.json');
    const staleTmp = join(stateLegacy, 'broken-upgrade.tmp');
    writeFileSync(keepSrv, '{"serverId":"keep"}');
    writeFileSync(keepLock, JSON.stringify({ pid: findDeadPid() }));
    writeFileSync(join(stateLegacy, 'last-upgrade-error.json'), '{"exitCode":-2147020576}');
    writeFileSync(staleTmp, 'old');
    const threeDaysAgo = (Date.now() - 72 * 3600 * 1000) / 1000;
    utimesSync(staleTmp, threeDaysAgo, threeDaysAgo);
    const legacyEnv = { ...process.env };
    if (process.platform !== 'linux') {
      const emptyProc = join(root, 'empty-proc');
      mkdirSync(emptyProc, { recursive: true });
      legacyEnv.IMCODES_PROC_DIR = emptyProc;
    }
    const legacyOut = execFileSync(
      res.shPath,
      ['--isolated-root', isoLegacy, '--home', homeLegacy, '--no-service-control'],
      { env: legacyEnv, encoding: 'utf8' },
    );
    expect(legacyOut).toContain('INSTALL_OK scenario=legacy_broken_takeover');
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(keepLock)).toBe(true);
    expect(readFileSync(keepSrv, 'utf8')).toBe('{"serverId":"keep"}');
  }, 60_000);

  it('stages macOS .pkg preserving .app seal, validates FDA LaunchAgent preservation, and supports Developer ID Installer signing identity selection', async () => {
    const root = makeTempDir();
    const runtimeDir = createFakeRuntimeDir(root, 'darwin', '0.9.5');
    const appBundle = join(root, 'aiDesk.to by IM.codes.app');
    mkdirSync(join(appBundle, 'Contents', 'MacOS'), { recursive: true });
    const appBinary = join(appBundle, 'Contents', 'MacOS', 'aidesk-agent');
    writeFileSync(appBinary, 'signed-app-binary-bytes');
    const originalDigest = sha256File(appBinary);

    const stageOut = await buildMacosInstaller({
      arch: 'arm64',
      version: '0.9.5',
      runtimeDir,
      appBundle,
      stageDir: join(root, 'mac-stage'),
      emitStageOnly: true,
    });

    const stagedAppBinary = join(
      stageOut.stageDir,
      'app-root',
      'Applications',
      'aiDesk.to by IM.codes.app',
      'Contents',
      'MacOS',
      'aidesk-agent',
    );
    expect(sha256File(stagedAppBinary)).toBe(originalDigest);
    expect(readFileSync(join(stageOut.stageDir, 'app-component.plist'), 'utf8')).toContain(
      '<key>BundleIsRelocatable</key>\n    <false/>',
    );
    expect(readFileSync(stageOut.distributionXmlPath, 'utf8')).toContain('to.aidesk.app');

    // Run generated macOS postinstall script against an isolated HOME having Homebrew LaunchAgent ProgramArguments[0]
    const isoMacRoot = join(root, 'iso-mac');
    const isoMacHome = join(root, 'home-mac');
    const plistDir = join(isoMacHome, 'Library', 'LaunchAgents');
    mkdirSync(plistDir, { recursive: true });
    const plistPath = join(plistDir, 'imcodes.daemon.plist');
    const renderPlist = (programArgs: string[]) =>
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>imcodes.daemon</string>
  <key>ProgramArguments</key>
  <array>
${programArgs.map((arg) => `    <string>${arg}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
</dict></plist>
`;
    const originalPlist = renderPlist(['/opt/homebrew/bin/node']);
    writeFileSync(plistPath, originalPlist);
    const macRunner = join(stageOut.scriptsDir, 'phase-a-runner.sh');
    const macDry = execFileSync(
      macRunner,
      ['--isolated-root', isoMacRoot, '--home', isoMacHome, '--dry-run'],
      { encoding: 'utf8' },
    );
    expect(macDry).toContain('scenario=macos_launchagent_fda_preserve');
    expect(macDry).toContain('preserve_fda=1');

    // Also verify POSIX fallback ignores Homebrew `.git` and `node_modules` boundaries even when `.git` exists on disk
    const fakeBrew = join(root, 'fake-homebrew');
    const fakeBrewPkg = join(fakeBrew, 'lib', 'node_modules', 'imcodes', 'dist', 'src');
    mkdirSync(join(fakeBrew, '.git'), { recursive: true });
    mkdirSync(join(fakeBrew, 'Cellar'), { recursive: true });
    mkdirSync(join(fakeBrew, 'bin'), { recursive: true });
    mkdirSync(fakeBrewPkg, { recursive: true });
    const fakeBrewNode = join(fakeBrew, 'bin', 'node');
    const fakeBrewEntry = join(fakeBrewPkg, 'index.js');
    writeFileSync(fakeBrewNode, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(fakeBrewEntry, 'console.log("brew");\n');
    writeFileSync(plistPath, renderPlist([fakeBrewNode, fakeBrewEntry, 'start', '--foreground']));
    const macBrewDry = execFileSync(
      macRunner,
      ['--isolated-root', isoMacRoot, '--home', isoMacHome, '--dry-run'],
      { encoding: 'utf8' },
    );
    expect(macBrewDry).toContain('scenario=macos_launchagent_fda_preserve');
    expect(macBrewDry).toContain('preserve_fda=1');

    // Positive control on the same multiline plist parser: symlinked npm-link checkout triggers dev_symlink_exempt,
    // proving arg0/arg1 are genuinely parsed by macRunner's awk and evaluated by is_git_checkout_path.
    const devRepo = join(root, 'codedeck-mac-dev');
    mkdirSync(join(devRepo, '.git'), { recursive: true });
    mkdirSync(join(devRepo, 'dist', 'src'), { recursive: true });
    writeFileSync(join(devRepo, 'dist', 'src', 'index.js'), 'console.log("dev");\n');
    const linkedPkg = join(fakeBrew, 'lib', 'node_modules', 'imcodes-linked');
    symlinkSync(devRepo, linkedPkg);
    writeFileSync(
      plistPath,
      renderPlist([fakeBrewNode, join(linkedPkg, 'dist', 'src', 'index.js'), 'start', '--foreground']),
    );
    const macDevDry = execFileSync(
      macRunner,
      ['--isolated-root', isoMacRoot, '--home', isoMacHome, '--dry-run'],
      { encoding: 'utf8' },
    );
    expect(macDevDry).toContain('scenario=dev_symlink_exempt');
    expect(macDevDry).toContain('preserve_autostart=1');

    // Verify macOS postinstall triggers aiDesk.to permission onboarding strictly when non-isolated & APPLY_SERVICES=1,
    // and never runs /usr/bin/open under --isolated-root or --no-service-control.
    const runnerScript = readFileSync(macRunner, 'utf8');
    expect(runnerScript).toContain('if [ -z "$ISOLATED_ROOT" ] && [ "$DRY_RUN" -eq 0 ]; then');
    expect(runnerScript).toContain('aidesk_app="/Applications/aiDesk.to by IM.codes.app"');
    expect(runnerScript).toContain('run_launchctl asuser "$aidesk_uid" /usr/bin/open -a "$aidesk_app"');
    const mockBinDir = join(root, 'mock-launchctl-bin');
    const mockLaunchctlLog = join(root, 'mock-launchctl.log');
    mkdirSync(mockBinDir, { recursive: true });
    const mockLaunchctl = join(mockBinDir, 'launchctl');
    writeFileSync(mockLaunchctl, `#!/bin/sh\necho "$@" >> "${mockLaunchctlLog}"\n`, { mode: 0o755 });
    execFileSync(
      macRunner,
      ['--isolated-root', isoMacRoot, '--home', isoMacHome, '--no-service-control'],
      { encoding: 'utf8', env: { ...process.env, IMCODES_LAUNCHCTL_BIN: mockLaunchctl } },
    );
    execFileSync(
      macRunner,
      ['--isolated-root', isoMacRoot, '--home', isoMacHome, '--apply-services'],
      { encoding: 'utf8', env: { ...process.env, IMCODES_LAUNCHCTL_BIN: mockLaunchctl } },
    );
    const launchctlInvocations = existsSync(mockLaunchctlLog) ? readFileSync(mockLaunchctlLog, 'utf8') : '';
    expect(launchctlInvocations).not.toContain('/usr/bin/open');

    // Verify Developer ID Installer selection works alongside Application selection
    const team = 'M675E26Q67';
    const keychainOut = [
      `  1) ${'A'.repeat(40)} "Developer ID Application: Test (${team})"`,
      `  2) ${'B'.repeat(40)} "Developer ID Installer: Test (${team})"`,
    ].join('\n');
    expect(
      selectDeveloperIdSigningIdentity(keychainOut, { teamId: team, certificateType: 'installer' }).sha1,
    ).toBe('B'.repeat(40));
  });

  it('generates Windows Inno Setup .iss, PowerShell Phase A probe/rollback helper, and imcodes.cmd forwarder', async () => {
    const root = makeTempDir();
    const runtimeDir = createFakeRuntimeDir(root, 'win32', '0.9.5');
    const fakeExe = join(root, 'imcodes-node.exe');
    writeFileSync(fakeExe, 'MZ-fake');
    const outDir = join(root, 'win-out');

    const res = await buildWindowsInstaller({
      version: '0.9.5',
      runtimeDir,
      nodeExe: fakeExe,
      outDir,
    });

    const issText = readFileSync(res.issPath, 'utf8');
    expect(issText).toContain('PrivilegesRequired=admin');
    expect(issText).toContain('SetupIconFile=stage\\controlled-node\\aidesk.ico');
    expect(issText).toContain('UninstallDisplayIcon={commonappdata}\\imcodes-node\\aidesk.ico');
    expect(issText).toContain('Compression=lzma2/fast');
    expect(issText).toContain('SolidCompression=yes');
    expect(issText).toContain('LZMAUseSeparateProcess=yes');
    expect(issText).toContain('LZMANumBlockThreads=4');
    expect(issText).toContain('imcodes-windows-installer.ps1');
    expect(issText).toContain('imcodes-node.exe');
    expect(issText).toContain('controlled-node\\aidesk.ico');
    expect(issText).toContain('[UninstallRun]');
    expect(existsSync(res.ps1Path)).toBe(true);
    expect(existsSync(res.cmdPath)).toBe(true);
    expect(existsSync(`${res.issPath}.manifest.json`)).toBe(true);
    const ps1Text = readFileSync(res.ps1Path, 'utf8');
    expect(ps1Text).toContain('legacy_broken_takeover');
    expect(ps1Text).toContain('$sc.IconLocation = $IconLocation');
    expect(ps1Text).toContain('function Sync-WindowsAideskShortcut');
    expect(ps1Text).toContain("Join-Path $NodeRoot 'aidesk.ico'");
  });

  it('creates missing Windows Start Menu and Desktop shortcuts across clean, legacy_broken_takeover, and partial_preserve while skipping dev_symlink_exempt', () => {
    const ps1Text = renderWindowsPhaseAInstallerPs1({ version: '2026.11.7132-dev.7022', cliWrapperContent: '@echo off\r\n' });

    const shortcutStart = ps1Text.indexOf('# 6. Shortcuts for local panel');
    expect(shortcutStart).toBeGreaterThan(-1);
    const shortcutEnd = ps1Text.indexOf('if ($AllowSystemRoot -and [string]::IsNullOrWhiteSpace($IsolatedRoot))', shortcutStart);
    expect(shortcutEnd).toBeGreaterThan(shortcutStart);
    const shortcutStep = ps1Text.slice(shortcutStart, shortcutEnd);
    expect(shortcutStep).not.toContain("$plan.scenario -eq 'clean'");
    expect(shortcutStep).toContain("$ensureShortcut = ($plan.scenario -ne 'dev_symlink_exempt')");
    expect(shortcutStep).toContain(
      "Sync-WindowsAideskShortcut $StartMenuShortcutPath $installedNodeExe '--open-local-panel' $shortcutIconLocation $ensureShortcut",
    );
    expect(shortcutStep).toContain(
      "Sync-WindowsAideskShortcut $DesktopShortcutPath $installedNodeExe '--open-local-panel' $shortcutIconLocation $ensureShortcut",
    );

    const writeFn = ps1Text.slice(
      ps1Text.indexOf('function Write-WindowsShortcut'),
      ps1Text.indexOf('function Sync-WindowsAideskShortcut'),
    );
    expect(writeFn).toContain('Assert-SafeTargetPath $ShortcutPath $RealProfile -EntryMode');
    expect(writeFn).toContain('$shortcutParent = Split-Path -Parent $ShortcutPath');
    expect(writeFn).toContain(
      'if (-not [string]::IsNullOrWhiteSpace($shortcutParent) -and -not (Test-Path -LiteralPath $shortcutParent -PathType Container))',
    );

    const syncFn = ps1Text.slice(
      ps1Text.indexOf('function Sync-WindowsAideskShortcut'),
      ps1Text.indexOf('function Register-WindowsServices'),
    );
    expect(syncFn).toContain('Assert-SafeTargetPath $ShortcutPath $RealProfile -EntryMode');
    expect(syncFn).toContain('$curTarget.Trim().ToLowerInvariant() -eq $TargetExe.Trim().ToLowerInvariant()');

    if (process.platform === 'win32') {
      const root = makeTempDir('imcodes-win-shortcuts-');
      const ps1Path = join(root, 'imcodes-windows-installer.ps1');
      writeFileSync(ps1Path, ps1Text, 'utf8');

      const readShortcutProps = (lnkPath: string) => {
        const script = `
          $ws = New-Object -ComObject WScript.Shell
          $sc = $ws.CreateShortcut('${lnkPath.replace(/'/g, "''")}')
          [ordered]@{
            target = [string]$sc.TargetPath
            args = [string]$sc.Arguments
            icon = [string]$sc.IconLocation
          } | ConvertTo-Json -Compress
        `;
        return JSON.parse(
          execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim(),
        ) as { target: string; args: string; icon: string };
      };

      const createShortcutProps = (lnkPath: string, target: string, args: string, icon: string) => {
        const script = `
          $parent = Split-Path -Parent '${lnkPath.replace(/'/g, "''")}'
          if ($parent -and -not (Test-Path -LiteralPath $parent -PathType Container)) {
            New-Item -ItemType Directory -Force -Path $parent | Out-Null
          }
          $ws = New-Object -ComObject WScript.Shell
          $sc = $ws.CreateShortcut('${lnkPath.replace(/'/g, "''")}')
          $sc.TargetPath = '${target.replace(/'/g, "''")}'
          $sc.Arguments = '${args.replace(/'/g, "''")}'
          $sc.IconLocation = '${icon.replace(/'/g, "''")}'
          $sc.Save()
        `;
        execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
      };

      const setupIsolatedScenario = (name: string) => {
        const iso = join(root, name);
        const home = join(iso, 'home');
        const userState = join(home, '.imcodes');
        const nodeRoot = join(iso, 'controlled-node');
        const runtimeRoot = join(iso, 'daemon-runtime');
        const relDir = join(runtimeRoot, 'releases', '2026.11.7132-dev.7022');
        mkdirSync(userState, { recursive: true });
        mkdirSync(nodeRoot, { recursive: true });
        mkdirSync(join(relDir, 'package', 'dist', 'src'), { recursive: true });
        writeFileSync(join(nodeRoot, 'imcodes-node.exe'), 'MZ-fake-node');
        writeFileSync(join(nodeRoot, 'aidesk.ico'), 'ICO-fake');
        writeFileSync(join(relDir, 'node.exe'), readFileSync(process.execPath));
        writeFileSync(join(relDir, 'package', 'dist', 'src', 'index.js'), 'console.log("daemon");\n');
        return {
          iso,
          home,
          userState,
          nodeRoot,
          runtimeRoot,
          nodeExe: join(nodeRoot, 'imcodes-node.exe'),
          iconLoc: `${join(nodeRoot, 'aidesk.ico')},0`,
          startMenuLnk: join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'aiDesk.to by IM.codes.lnk'),
          desktopLnk: join(home, 'Desktop', 'aiDesk.to by IM.codes.lnk'),
        };
      };

      const probeScenario = (iso: string) => {
        const out = execFileSync(
          'powershell.exe',
          [
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path,
            '-Mode', 'Plan', '-IsolatedRoot', iso, '-Version', '2026.11.7132-dev.7022',
          ],
          { encoding: 'utf8' },
        );
        return (JSON.parse(out) as { scenario: string }).scenario;
      };

      const runPostInstall = (iso: string, expectedScenario: string) => {
        expect(probeScenario(iso)).toBe(expectedScenario);
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path,
            '-Mode', 'PostInstall', '-SkipOpenCode', '-IsolatedRoot', iso, '-Version', '2026.11.7132-dev.7022',
          ],
          { encoding: 'utf8' },
        );
      };

      // 1. clean
      const clean = setupIsolatedScenario('clean');
      runPostInstall(clean.iso, 'clean');
      expect(existsSync(clean.startMenuLnk)).toBe(true);
      expect(existsSync(clean.desktopLnk)).toBe(true);
      expect(readShortcutProps(clean.startMenuLnk)).toEqual({
        target: clean.nodeExe,
        args: '--open-local-panel',
        icon: clean.iconLoc,
      });

      // 2. legacy_broken_takeover (missing shortcuts)
      const legacy = setupIsolatedScenario('legacy');
      writeFileSync(
        join(legacy.userState, 'last-upgrade-error.json'),
        JSON.stringify({ exitCode: -2147020576, message: 'legacy upgrade -2147020576' }),
        'utf8',
      );
      runPostInstall(legacy.iso, 'legacy_broken_takeover');
      expect(existsSync(legacy.startMenuLnk)).toBe(true);
      expect(existsSync(legacy.desktopLnk)).toBe(true);
      expect(readShortcutProps(legacy.desktopLnk)).toEqual({
        target: legacy.nodeExe,
        args: '--open-local-panel',
        icon: legacy.iconLoc,
      });

      // 3. partial_preserve (missing shortcuts)
      const partialMissing = setupIsolatedScenario('partial-missing');
      writeFileSync(join(partialMissing.nodeRoot, 'credential.json'), JSON.stringify({ nodeId: 'node1', token: 'tok' }), 'utf8');
      runPostInstall(partialMissing.iso, 'partial_preserve');
      expect(existsSync(partialMissing.startMenuLnk)).toBe(true);
      expect(existsSync(partialMissing.desktopLnk)).toBe(true);
      expect(readShortcutProps(partialMissing.startMenuLnk)).toEqual({
        target: partialMissing.nodeExe,
        args: '--open-local-panel',
        icon: partialMissing.iconLoc,
      });
      expect(readShortcutProps(partialMissing.desktopLnk)).toEqual({
        target: partialMissing.nodeExe,
        args: '--open-local-panel',
        icon: partialMissing.iconLoc,
      });

      // 4. partial_preserve (pre-existing custom Desktop shortcut preserved + stale icon Start Menu shortcut updated)
      const partialExisting = setupIsolatedScenario('partial-existing');
      writeFileSync(join(partialExisting.nodeRoot, 'credential.json'), JSON.stringify({ nodeId: 'node1', token: 'tok' }), 'utf8');
      const customTarget = join(root, 'custom-app.exe');
      writeFileSync(customTarget, 'MZ-custom');
      createShortcutProps(partialExisting.desktopLnk, customTarget, '--keep-me', 'C:\\custom\\keep.ico,0');
      createShortcutProps(partialExisting.startMenuLnk, partialExisting.nodeExe, '--existing-arg', 'C:\\old\\stale.ico,0');
      runPostInstall(partialExisting.iso, 'partial_preserve');
      expect(readShortcutProps(partialExisting.desktopLnk)).toEqual({
        target: customTarget,
        args: '--keep-me',
        icon: 'C:\\custom\\keep.ico,0',
      });
      expect(readShortcutProps(partialExisting.startMenuLnk)).toEqual({
        target: partialExisting.nodeExe,
        args: '--existing-arg',
        icon: partialExisting.iconLoc,
      });

      // 5. dev_symlink_exempt (must NOT create shortcuts)
      const devExempt = setupIsolatedScenario('dev-exempt');
      const devRepo = join(root, 'dev-repo');
      const devEntry = join(devRepo, 'dist', 'src', 'index.js');
      mkdirSync(join(devRepo, '.git'), { recursive: true });
      mkdirSync(join(devRepo, 'dist', 'src'), { recursive: true });
      writeFileSync(devEntry, 'console.log("dev");\n', 'utf8');
      mkdirSync(join(devExempt.iso, 'bin'), { recursive: true });
      writeFileSync(join(devExempt.iso, 'bin', 'imcodes.cmd'), `@echo off\r\nnode "${devEntry}" %*\r\n`, 'utf8');
      runPostInstall(devExempt.iso, 'dev_symlink_exempt');
      expect(existsSync(devExempt.startMenuLnk)).toBe(false);
      expect(existsSync(devExempt.desktopLnk)).toBe(false);
    }
  });

  it('integrates Linux, macOS, and Windows unified installer steps into .github/workflows/build-node-exe.yml and ci.yml', () => {
    for (const spec of [
      {
        file: '.github/workflows/build-node-exe.yml',
        jobKey: 'build',
        uploadName: 'Upload executable artifact',
      },
      {
        file: '.github/workflows/ci.yml',
        jobKey: 'controlled-node-executables',
        uploadName: 'Upload controlled-node executable',
      },
    ]) {
      const raw = readFileSync(spec.file, 'utf8');
      const parsed = parseYaml(raw) as {
        jobs: Record<string, { steps: Array<{ name?: string; run?: string; with?: { path?: string } }> }>;
      };
      const steps = parsed.jobs[spec.jobKey].steps;
      const names = steps.map((s) => s.name ?? '');
      expect(names.some((n) => n.includes('Linux unified installers')), spec.file).toBe(true);
      expect(names.some((n) => n.includes('macOS .pkg installer')), spec.file).toBe(true);
      expect(names.some((n) => n.includes('Windows Inno Setup')), spec.file).toBe(true);
      const uploadStep = steps.find((s) => s.name === spec.uploadName);
      expect(uploadStep?.with?.path, spec.file).toContain('dist-node-exe/installers/**');
      expect(uploadStep?.with?.path, spec.file).toContain('dist-node-exe/desktop-release*.manifest.json');

      // F7: macOS CI workflow refreshes pkg manifest after signing and notarizing
      const macStep = steps.find((s) => (s.name ?? '').includes('macOS .pkg installer'));
      expect(macStep?.run, spec.file).toContain('--refresh-manifest');
      expect(macStep?.run, spec.file).toContain('--notarized');

      // F8: Linux CI workflow avoids dpkg-deb --contents | head SIGPIPE under pipefail
      const linuxStep = steps.find((s) => (s.name ?? '').includes('Linux unified installers'));
      expect(linuxStep?.run, spec.file).not.toMatch(/dpkg-deb --contents[^\n]*\|\s*head/u);
      expect(linuxStep?.run, spec.file).toContain('DEB_CONTENTS_TMP=');
    }

    const ciWinSteps = (
      parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
        jobs: { 'controlled-node-executables': { steps: Array<{ name?: string; run?: string }> } };
      }
    ).jobs['controlled-node-executables'].steps;
    const ciWinStep = ciWinSteps.find((s) => (s.name ?? '').includes('Windows Inno Setup'));
    expect(ciWinStep?.run).toContain('--require-iscc');
    expect(ciWinStep?.run).toContain('--runtime-dir');
    expect(ciWinStep?.run).toContain('daemon-runtime-stage');
    expect(ciWinStep?.run).not.toContain('--runtime-archive');
    expect(readFileSync('.dockerignore', 'utf8')).toContain('server/controlled-node-artifacts/installers');
  });

  it('verifies isolated controlled-node and app/helper execution in ci.yml for Linux, macOS, and Windows installers', () => {
    const parsed = parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
      jobs: { 'controlled-node-executables': { steps: Array<{ name?: string; run?: string }> } };
    };
    const steps = parsed.jobs['controlled-node-executables'].steps;

    const linuxRun = steps.find((s) => (s.name ?? '').includes('Linux unified installers'))?.run ?? '';
    expect(linuxRun).toContain("trap 'rm -rf \"$ISO_ROOT\" \"$ISO_HOME\"' EXIT");
    const linuxTimeouts = Array.from(
      linuxRun.matchAll(/run-bounded-smoke\.mjs\s+--timeout-ms\s+(\d+)/gu),
      (m) => Number(m[1]),
    );
    expect(linuxTimeouts).toEqual([60_000, 180_000, 90_000]);
    expect(linuxRun).toContain('"$ISO_ROOT/controlled-node/imcodes-node" --version');
    expect(linuxRun).toContain('$ISO_ROOT/controlled-node/computer-use-helper/linux-x64/open-computer-use');
    expect(linuxRun).toContain('$ISO_ROOT/controlled-node/remote-desktop-worker/linux-x64/imcodes-linux-remote-desktop-worker');
    expect(linuxRun).toContain('$ISO_ROOT/controlled-node/remote-desktop-worker/linux-x64/imcodes-linux-remote-desktop-worker.manifest.json');
    expect(linuxRun).toContain('$ISO_ROOT/controlled-node/imcodes-node.service');
    expect(linuxRun).toContain('$ISO_HOME/.local/share/applications/aidesk.desktop');
    expect(linuxRun.indexOf('"$ISO_ROOT/controlled-node/imcodes-node" --version'))
      .toBeLessThan(linuxRun.indexOf('--rollback "$ISO_ROOT/rollback-snapshot"'));

    const macRun = steps.find((s) => (s.name ?? '').includes('macOS .pkg installer'))?.run ?? '';
    expect(macRun).toContain("trap 'rm -rf \"${EXPAND_DIR:-}\"' EXIT");
    const macTimeouts = Array.from(
      macRun.matchAll(/run-bounded-smoke\.mjs\s+--timeout-ms\s+(\d+)/gu),
      (m) => Number(m[1]),
    );
    expect(macTimeouts).toEqual([180_000, 25_000, 90_000, 180_000, 25_000, 90_000]);
    expect(macRun).toContain('Library/Application Support/imcodes-node');
    expect(macRun).toContain('cc.imcodes.node.plist');
    expect(macRun).toContain('cc.imcodes.node.watchdog.plist');
    expect(macRun).toContain('"$NODE_BIN_INSIDE" --version');
    expect(macRun).toContain('$NODE_PAYLOAD_DIR/remote-desktop-worker/imcodes-remote-desktop-worker');
    expect(macRun).toContain('$NODE_PAYLOAD_DIR/remote-desktop-worker/imcodes-remote-desktop.manifest.json');
    expect(macRun).toContain('Contents/Helpers/OpenComputerUse');
    expect(macRun).toContain('Contents/MacOS/aidesk-agent" --aidesk-ui-log');
    // Host-arch check must never skip Phase A when phase-a-runner.sh is missing from the final pkg.
    expect(macRun).toContain('if [ "$MAC_ARCH" = "$HOST_MAC_ARCH" ]; then');
    expect(macRun).not.toMatch(/if \[ "\$MAC_ARCH" = "\$HOST_MAC_ARCH" \]\s*&&\s*\[ -f .*phase-a-runner\.sh/u);
    const hostBranchIdx = macRun.indexOf('if [ "$MAC_ARCH" = "$HOST_MAC_ARCH" ]; then');
    const phaseARequiredIdx = macRun.indexOf('test -f "$RUNTIME_PKG_DIR/Scripts/phase-a-runner.sh"', hostBranchIdx);
    const preinstallIdx = macRun.indexOf('phase-a-runner.sh" --phase preinstall --isolated-root', hostBranchIdx);
    expect(phaseARequiredIdx).toBeGreaterThan(hostBranchIdx);
    expect(preinstallIdx).toBeGreaterThan(phaseARequiredIdx);
    expect(macRun).toContain('phase-a-runner.sh" --phase postinstall --isolated-root');
    expect(macRun).toContain('phase-a-runner.sh" --rollback');
    const signedMacMatch = /if \[ -n "\$\{IMCODES_MACOS_SIGNING_IDENTITY:-\}" \]; then([\s\S]*?)^\s*fi$/mu.exec(macRun);
    expect(signedMacMatch).not.toBeNull();
    expect(signedMacMatch![1]).toContain('codesign --verify --strict --verbose=2 "$NODE_BIN_INSIDE"');
    expect(signedMacMatch![1]).toContain(
      'codesign --verify --strict --verbose=2 "$NODE_PAYLOAD_DIR/remote-desktop-worker/imcodes-remote-desktop-worker"',
    );
    // Unsigned builds still keep ad-hoc/bundle codesign check outside the release-signing block.
    expect(macRun).toContain('codesign --verify --strict --verbose=2 "$APP_INSIDE"');

    const winRun = steps.find((s) => (s.name ?? '').includes('Windows Inno Setup'))?.run ?? '';
    expect(winRun).toContain('scripts\\run-bounded-smoke.mjs');
    expect(winRun).toContain("$phaseTimeoutMs = if ($smokePhase -eq 'install') { '180000' } else { '25000' }");
    expect(winRun).toContain("'--timeout-ms', $phaseTimeoutMs");
    // Windows smoke runs the compiled Inno Setup .exe directly with a spaced path + quoted params (no raw Copy-Item bypass),
    // keeping $isoRoot short enough so longest node_modules paths stay below Windows MAX_PATH (260).
    expect(winRun).toContain("('imc w-' + [guid]::NewGuid().ToString('N').Substring(0, 6))");
    expect(winRun).toContain('$isoSetupLog =');
    expect(winRun).toContain('"/LOG=""$IsoSetupLog"""');
    expect(winRun).toContain("'installer-preinstall.log'");
    expect(winRun).toContain("'installer-postinstall.log'");
    expect(winRun).toContain('Start-Process -FilePath $ExeInstaller -ArgumentList $instArgs');
    expect(winRun).toContain('"/DIR=""$IsoApp"""');
    expect(winRun).toContain('"/ISOLATEDROOT=""$IsoRoot"""');
    expect(winRun).toContain('"/HOMEDIR=""$IsoHome"""');
    expect(winRun.slice(winRun.indexOf('$isoRoot ='))).not.toContain('Copy-Item');
    expect(winRun).toContain("Join-Path $IsoRoot 'controlled-node'");
    expect(winRun).toContain("Join-Path $isoNodeRoot 'imcodes-node.exe'");
    expect(winRun).toContain("Join-Path $isoNodeRoot 'computer-use-helper\\open-computer-use.exe'");
    expect(winRun).toContain("Join-Path $isoNodeRoot 'remote-desktop-worker\\win32-x64\\imcodes-remote-desktop-worker.exe'");
    expect(winRun).toContain("Join-Path $isoNodeRoot 'aidesk-local-ui\\win32-x64\\aidesk-local-ui.exe'");
    expect(winRun).toContain('& $isoNodeExe --version');
    // Manifest verify runs unconditionally on both signed and unsigned branches; Authenticode verify stays gated on cert SHA-256.
    const uiVerifyIdx = winRun.indexOf('scripts\\aidesk-ui-artifact.mjs verify');
    const certGateIdx = winRun.indexOf('if (-not [string]::IsNullOrWhiteSpace($ExpectedSignerSha256))');
    expect(uiVerifyIdx).toBeGreaterThan(-1);
    expect(certGateIdx).toBeGreaterThan(uiVerifyIdx);
    // UI smoke uses headless --self-check and verifies real LocalAppData\IM.codes is untouched.
    expect(winRun).toContain('& $isoUiExe --self-check');
    expect(winRun).not.toContain('Start-Process -FilePath $isoUiExe');
    expect(winRun).toContain("Join-Path $env:LOCALAPPDATA 'IM.codes'");
    expect(winRun).toContain('$afterLocalSnapshot -ne $realLocalSnapshot');
    expect(winRun).toContain('Remove-Item -LiteralPath $smokeScript -Force');
    expect(winRun).toContain('Remove-Item -LiteralPath $isoSetupLog -Force');
    expect(winRun).toContain('Remove-Item -LiteralPath $isoRoot -Recurse -Force');
    const foreachIdx = winRun.indexOf("foreach ($smokePhase in @('install', 'verify', 'runtime'))");
    const catchIdx = winRun.indexOf('} catch {', foreachIdx);
    const finallyIdx = winRun.indexOf('} finally {', catchIdx);
    expect(foreachIdx).toBeGreaterThan(-1);
    expect(catchIdx).toBeGreaterThan(foreachIdx);
    expect(finallyIdx).toBeGreaterThan(catchIdx);
    const catchBlock = winRun.slice(catchIdx, finallyIdx);
    expect(catchBlock).toContain('$isoSetupLog');
    expect(catchBlock).toContain("Join-Path $isoRoot 'controlled-node'");
    expect(catchBlock).toContain('installer-preinstall.log');
    expect(catchBlock).toContain('installer-postinstall.log');
    expect(winRun.indexOf('& $isoNodeExe --version')).toBeLessThan(winRun.indexOf('-Mode Rollback'));
  });

  it('supports isolated Inno Setup params without uninstall keys and omits missing components from [Files]', () => {
    const fullIss = renderWindowsInnoSetupIss({
      version: '1.2.3',
      arch: 'x64',
      stageDirRelative: 'stage',
      hasNodeExe: true,
      hasRemoteDesktop: true,
      hasComputerUse: true,
      hasLocalUi: true,
      hasAideskIcon: true,
    });
    expect(fullIss).toContain('DefaultDirName={code:GetDefaultAppDir}');
    expect(fullIss).toContain('UsePreviousAppDir=IsNotIsolatedInstall()');
    expect(fullIss).toContain('Uninstallable=IsNotIsolatedInstall()');
    expect(fullIss).toContain('CreateUninstallRegKey=IsNotIsolatedInstall()');
    expect(fullIss).toContain('DestDir: "{code:GetNodeRoot}"');
    expect(fullIss).toContain('DestDir: "{code:GetRuntimeReleaseDir}"');
    expect(fullIss).toContain('Check: IsNotIsolatedInstall');
    expect(fullIss).toContain('Check: IsIsolatedInstall');
    expect(fullIss).toContain('-IsolatedRoot "');
    expect(fullIss).toContain("MatchesOrChildOf(Target, ExpandConstant('{commonappdata}'))");
    expect(fullIss).toContain('not MatchesOrChildOf(HomeDir, Iso)');
    expect(fullIss).toContain("ExpandConstant('{param:DIR|}')");
    expect(fullIss).toContain("ExpandConstant('{app}')");
    expect(fullIss).toContain("RaiseException('Refusing isolated install outside ISOLATEDROOT:");
    expect(fullIss).toContain('stage\\controlled-node\\imcodes-node.exe');
    expect(fullIss).toContain('stage\\controlled-node\\aidesk-local-ui\\*');

    const partialIss = renderWindowsInnoSetupIss({
      version: '1.2.3',
      arch: 'x64',
      stageDirRelative: 'stage',
      hasNodeExe: false,
      hasRemoteDesktop: true,
      hasComputerUse: true,
      hasLocalUi: false,
      hasAideskIcon: false,
    });
    expect(partialIss).not.toContain('stage\\controlled-node\\imcodes-node.exe');
    expect(partialIss).not.toContain('stage\\controlled-node\\aidesk-local-ui\\*');
    expect(partialIss).not.toContain('stage\\controlled-node\\aidesk.ico');
  });

  it('bounds hung smoke processes under deadline, kills child process tree, and passes clean exit codes', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'imcodes-bounded-smoke-test-'));
    try {
      const childPidFile = join(workDir, 'grandchild.pid');
      const hungScript = join(workDir, 'hang.cjs');
      writeFileSync(
        hungScript,
        `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(childPidFile)}, String(gc.pid));
setInterval(() => {}, 1000);
`,
      );
      const startedAt = Date.now();
      const timeoutRun = spawnSync(
        process.execPath,
        ['scripts/run-bounded-smoke.mjs', '--timeout-ms', '600', '--', process.execPath, hungScript],
        { encoding: 'utf8', timeout: 5000 },
      );
      const elapsedMs = Date.now() - startedAt;
      expect(timeoutRun.status).toBe(124);
      expect(elapsedMs).toBeLessThan(3500);
      expect(timeoutRun.stderr).toContain('timed out after 600ms');

      expect(existsSync(childPidFile)).toBe(true);
      const grandchildPid = Number(readFileSync(childPidFile, 'utf8').trim());
      expect(grandchildPid).toBeGreaterThan(0);
      await vi.waitFor(() => {
        expect(() => process.kill(grandchildPid, 0)).toThrow();
      }, { timeout: 2000, interval: 25 });

      const okRun = spawnSync(
        process.execPath,
        ['scripts/run-bounded-smoke.mjs', '--timeout-ms', '2000', '--', process.execPath, '-e', 'process.exit(0)'],
        { encoding: 'utf8', timeout: 5000 },
      );
      expect(okRun.status).toBe(0);

      const failRun = spawnSync(
        process.execPath,
        ['scripts/run-bounded-smoke.mjs', '--timeout-ms', '2000', '--', process.execPath, '-e', 'process.exit(7)'],
        { encoding: 'utf8', timeout: 5000 },
      );
      expect(failRun.status).toBe(7);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('bounds Windows taskkill timeout and falls back cleanly with diagnostics when tree kill fails', () => {
    const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    const childKillSignals: string[] = [];
    const okStderr: string[] = [];
    const okOutcome = killProcessTree(
      {
        pid: 4242,
        exitCode: null,
        signalCode: null,
        kill: (sig?: string) => {
          childKillSignals.push(String(sig));
        },
      },
      {
        platform: 'win32',
        killTimeoutMs: 2500,
        spawnSyncImpl: (cmd: string, args: string[], opts: Record<string, unknown>) => {
          calls.push({ cmd, args, opts });
          return { status: 0, error: undefined, signal: null, stdout: '', stderr: '' };
        },
        stderr: { write: (msg: string) => { okStderr.push(msg); return true; } },
      },
    );
    expect(okOutcome).toMatchObject({ ok: true, method: 'taskkill', status: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe('taskkill.exe');
    expect(calls[0].args).toEqual(['/F', '/T', '/PID', '4242']);
    expect(calls[0].opts.timeout).toBe(2500);
    expect(childKillSignals).toEqual([]);
    expect(okStderr).toEqual([]);

    const failStderr: string[] = [];
    const failOutcome = killProcessTree(
      {
        pid: 9898,
        exitCode: null,
        signalCode: null,
        kill: (sig?: string) => {
          childKillSignals.push(String(sig));
        },
      },
      {
        platform: 'win32',
        killTimeoutMs: 2500,
        spawnSyncImpl: () => ({
          status: null,
          error: Object.assign(new Error('spawnSync taskkill.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }),
          signal: null,
          stdout: '',
          stderr: '',
        }),
        stderr: { write: (msg: string) => { failStderr.push(msg); return true; } },
      },
    );
    expect(failOutcome).toMatchObject({ ok: false, method: 'taskkill_fallback' });
    expect(childKillSignals).toEqual(['SIGKILL']);
    expect(failStderr.join('')).toContain('PID 9898');
    expect(failStderr.join('')).toContain('ETIMEDOUT');
  });

  it('shares one monotonic cleanup deadline across taskkill and exit wait when root never emits exit', async () => {
    const makeFakeChild = (pid: number) => {
      const ee = new EventEmitter() as EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: string | null;
        killCalled: number;
        unrefCalled: number;
        kill: (sig?: string) => boolean;
        unref: () => void;
      };
      ee.pid = pid;
      ee.exitCode = null;
      ee.signalCode = null;
      ee.killCalled = 0;
      ee.unrefCalled = 0;
      ee.kill = () => {
        ee.killCalled += 1;
        // Intentionally never emit 'exit'.
        return true;
      };
      ee.unref = () => {
        ee.unrefCalled += 1;
      };
      return ee;
    };

    vi.useFakeTimers();
    try {
      // Case A: taskkill exhausts the full 150ms cleanup budget and root never emits exit -> zero extra 150ms wait.
      const childA = makeFakeChild(5151);
      const stderrA: string[] = [];
      let virtualNowA = 1_000;
      let settledA: number | undefined;
      const promiseA = runBoundedSmoke({
        timeoutMs: 80,
        killTimeoutMs: 150,
        command: 'powershell.exe',
        args: ['-Command', 'Start-Sleep 60'],
        platform: 'win32',
        nowImpl: () => virtualNowA,
        spawnImpl: () => childA,
        spawnSyncImpl: () => {
          virtualNowA += 155;
          return {
            status: null,
            error: Object.assign(new Error('spawnSync taskkill.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }),
            signal: null,
            stdout: '',
            stderr: '',
          };
        },
        stderr: { write: (msg: string) => { stderrA.push(msg); return true; } },
      }).then((code) => {
        settledA = code;
        return code;
      });
      await vi.advanceTimersByTimeAsync(80);
      expect(settledA).toBe(124);
      expect(vi.getTimerCount()).toBe(0);
      const codeA = await promiseA;
      expect(codeA).toBe(124);
      expect(childA.killCalled).toBe(1);
      expect(childA.unrefCalled).toBe(1);
      expect(stderrA.join('')).toContain('timed out after 80ms');
      expect(stderrA.join('')).toContain('PID 5151');
      expect(stderrA.join('')).toContain('forcing exit 124');

      // Case B: taskkill consumes 5ms while root never emits exit -> waits only remaining 145ms budget (not a fresh 150ms).
      const childB = makeFakeChild(6161);
      const stderrB: string[] = [];
      let virtualNowB = 2_000;
      let settledB: number | undefined;
      const promiseB = runBoundedSmoke({
        timeoutMs: 80,
        killTimeoutMs: 150,
        command: 'powershell.exe',
        args: ['-Command', 'Start-Sleep 60'],
        platform: 'win32',
        nowImpl: () => virtualNowB,
        spawnImpl: () => childB,
        spawnSyncImpl: () => {
          virtualNowB += 5;
          return { status: 0, error: undefined, signal: null, stdout: '', stderr: '' };
        },
        stderr: { write: (msg: string) => { stderrB.push(msg); return true; } },
      }).then((code) => {
        settledB = code;
        return code;
      });
      await vi.advanceTimersByTimeAsync(80);
      expect(settledB).toBeUndefined();
      await vi.advanceTimersByTimeAsync(144);
      expect(settledB).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(settledB).toBe(124);
      const codeB = await promiseB;
      expect(codeB).toBe(124);
      expect(childB.unrefCalled).toBe(1);
      expect(stderrB.join('')).toContain('killOk=true');
      expect(stderrB.join('')).toContain('forcing exit 124');
    } finally {
      vi.useRealTimers();
    }
  });

  it('consumes a retained staged --runtime-dir via CLI args without requiring or extracting a zip archive', async () => {
    const root = makeTempDir();
    const stageRoot = createFakeRuntimeDir(root, 'win32', '0.9.6');
    writeFileSync(join(stageRoot, 'daemon-runtime.files.json'), JSON.stringify({ target: 'win32-x64', files: [] }));
    const fakeExe = join(root, 'imcodes-node.exe');
    writeFileSync(fakeExe, 'MZ-fake');
    const outDir = join(root, 'win-out-cli');
    const workDir = join(root, 'win-work-cli');

    const { buildWindowsInstaller, parseCliArgs } = await import('../../scripts/build-windows-installer.mjs');
    const parsed = parseCliArgs([
      '--version',
      '0.9.6',
      '--runtime-dir',
      stageRoot,
      '--node-exe',
      fakeExe,
      '--out-dir',
      outDir,
    ]);
    expect(parsed.runtimeDir).toBe(stageRoot);
    expect(parsed.runtimeArchive).toBeUndefined();

    const res = await buildWindowsInstaller({ ...parsed, workDir });
    const stagedRuntimeDir = join(workDir, 'stage', 'daemon-runtime');
    expect(existsSync(join(stagedRuntimeDir, 'node.exe'))).toBe(true);
    expect(existsSync(join(stagedRuntimeDir, 'package', 'dist', 'src', 'index.js'))).toBe(true);
    expect(existsSync(join(stagedRuntimeDir, 'daemon-runtime.files.json'))).toBe(true);
    expect(readFileSync(res.issPath, 'utf8')).toContain('daemon-runtime');
  });

  it('embeds self-contained preinst in .deb and cleans up offline .sh extraction TMPDIR (F1, F9)', async () => {
    const root = makeTempDir();
    const runtimeDir = createFakeRuntimeDir(root, 'linux', '0.9.5');
    // Populate >1,500 files so dpkg-deb --contents output exceeds pipe buffer (F8 SIGPIPE test too!)
    const bigAssets = join(runtimeDir, 'many-assets');
    mkdirSync(bigAssets, { recursive: true });
    for (let i = 0; i < 1400; i++) {
      writeFileSync(join(bigAssets, `asset-${String(i).padStart(4, '0')}.txt`), 'x');
    }
    const fakeNode = join(root, 'imcodes-node');
    writeFileSync(fakeNode, '#!/bin/sh\necho "NODE_SERVICE_OK $*"\n');
    chmodSync(fakeNode, 0o755);
    const outDir = join(root, 'out');
    const customTmp = join(root, 'sh-tmp');
    mkdirSync(customTmp, { recursive: true });

    const res = await buildLinuxInstallers({
      version: '0.9.5',
      arch: 'x64',
      runtimeDir,
      nodeExe: fakeNode,
      outDir,
      skipDeb: !HAS_DPKG_DEB,
    });

    if (HAS_DPKG_DEB) {
      // F1: Extract DEBIAN control scripts & verify preinst runs cleanly BEFORE payload unpack!
      const debCtrl = join(root, 'deb-ctrl');
      execFileSync('dpkg-deb', ['-e', res.debPath, debCtrl], { encoding: 'utf8' });
      const preinst = readFileSync(join(debCtrl, 'preinst'), 'utf8');
      expect(preinst).not.toContain('/usr/share/imcodes/phase-a-runner.sh');
      expect(preinst).toContain('base64 -d');

      const debIso = join(root, 'deb-iso');
      execFileSync(
        join(debCtrl, 'preinst'),
        ['install'],
        {
          env: { ...process.env, IMCODES_ISOLATED_ROOT: debIso },
          encoding: 'utf8',
        },
      );
      expect(existsSync(join(debIso, 'rollback-snapshot', 'snapshot.env'))).toBe(true);

      // Unpack .deb payload and verify postinst + large dpkg-deb --contents temp-file pattern (F8)
      const debUnpack = join(root, 'deb-unpack');
      execFileSync('dpkg-deb', ['-x', res.debPath, debUnpack], { encoding: 'utf8' });
      expect(existsSync(join(debUnpack, 'opt', 'imcodes', 'daemon-runtime', 'releases', '0.9.5', 'bin', 'node'))).toBe(true);
      execFileSync(
        'bash',
        ['-euo', 'pipefail', '-c', 'TMPF="$(mktemp)"; dpkg-deb --contents "$1" > "$TMPF"; head -n 40 "$TMPF" >/dev/null; rm -f "$TMPF"', '_', res.debPath],
        { encoding: 'utf8' },
      );
    }

    // F9: Offline .sh cleans TMPDIR extraction directory after --check, --dry-run, and default derived --home (F6)
    const isoSh = join(root, 'sh-iso');
    execFileSync(res.shPath, ['--isolated-root', isoSh, '--check'], {
      env: { ...process.env, TMPDIR: customTmp },
      encoding: 'utf8',
    });
    expect(readdirSync(customTmp).filter((e) => e.startsWith('imcodes-sh.'))).toEqual([]);

    const shNoHomeOut = execFileSync(res.shPath, ['--isolated-root', isoSh, '--dry-run'], {
      env: { ...process.env, TMPDIR: customTmp },
      encoding: 'utf8',
    });
    expect(shNoHomeOut).toContain('scenario=clean');
    expect(readdirSync(customTmp).filter((e) => e.startsWith('imcodes-sh.'))).toEqual([]);
  });

  it('aligns service/watchdog entrypoints with installer templates (F2)', () => {
    // F2: Verify rendered service templates match src/node/installer.ts
    const systemdUnit = renderLinuxControlledNodeSystemdUnit('/var/lib/imcodes-node');
    expect(systemdUnit).toContain('ExecStart=/var/lib/imcodes-node/imcodes-node\n');
    expect(systemdUnit).not.toContain('--run');
    expect(systemdUnit).toContain('NotifyAccess=all');
    expect(systemdUnit).toContain('WatchdogSec=180');
    expect(systemdUnit).toContain('Restart=on-failure');

    const macDaemonPlist = renderMacosControlledNodeLaunchDaemonPlist();
    expect(macDaemonPlist).toContain('<string>/Library/Application Support/imcodes-node/imcodes-node</string>');
    expect(macDaemonPlist).not.toContain('--run');
    expect(macDaemonPlist).toContain('/var/log/imcodes-node.out.log');

    const macWatchdogPlist = renderMacosControlledNodeWatchdogLaunchDaemonPlist();
    expect(macWatchdogPlist).toContain('<string>--health-watchdog</string>');
    expect(macWatchdogPlist).toContain('<key>StartInterval</key>');
  });

  it.runIf(process.platform === 'linux')(
    'enforces minVersion takeover, live Linux /proc lock handling, symlink/dir rollback, and isolated path guards (F2, F3, F4, F6)',
    async () => {
      const root = makeTempDir();
      const runtimeDir = createFakeRuntimeDir(root, 'linux', '0.9.5');
      const fakeNode = join(root, 'imcodes-node');
      writeFileSync(fakeNode, '#!/bin/sh\necho "NODE_SERVICE_OK"\n');
      chmodSync(fakeNode, 0o755);
      const outDir = join(root, 'out');
      const res = await buildLinuxInstallers({
        version: '0.9.5',
        arch: 'x64',
        runtimeDir,
        nodeExe: fakeNode,
        outDir,
        skipDeb: true,
      });

    // Build scenario: old npm CLI at 0.9.4 (< minVersion 0.9.5), global symlink at bin/imcodes, real dir at current, existing file in releases/0.9.5
    const isoRoot = join(root, 'iso-takeover');
    const isoHome = join(root, 'home-takeover');
    const npmPkgDir = join(isoRoot, 'npm-global', 'lib', 'node_modules', 'imcodes');
    mkdirSync(join(npmPkgDir, 'dist', 'src'), { recursive: true });
    writeFileSync(join(npmPkgDir, 'package.json'), JSON.stringify({ name: 'imcodes', version: '0.9.4' }));
    const npmEntry = join(npmPkgDir, 'dist', 'src', 'index.js');
    const npmOrigBytes = '#!/bin/sh\necho "OLD_NPM_BYTES_0_9_4"\n';
    writeFileSync(npmEntry, npmOrigBytes);
    chmodSync(npmEntry, 0o755);
    mkdirSync(join(isoRoot, 'bin'), { recursive: true });
    const cliPath = join(isoRoot, 'bin', 'imcodes');
    symlinkSync(npmEntry, cliPath);

    // Pre-existing non-symlink current dir + pre-existing same-version releases/0.9.5 file
    const runtimeRoot = join(isoRoot, 'daemon-runtime');
    const currentDir = join(runtimeRoot, 'current');
    mkdirSync(join(currentDir, 'legacy'), { recursive: true });
    writeFileSync(join(currentDir, 'legacy', 'marker.txt'), 'real-dir-current');
    mkdirSync(join(runtimeRoot, 'releases', '0.9.5'), { recursive: true });
    writeFileSync(join(runtimeRoot, 'releases', '0.9.5', 'old-same-ver.txt'), 'same-ver-old');

    // Legacy user systemd service
    const systemdUserDir = join(isoHome, '.config', 'systemd', 'user');
    mkdirSync(systemdUserDir, { recursive: true });
    const userSvcPath = join(systemdUserDir, 'imcodes.service');
    writeFileSync(userSvcPath, '[Service]\nExecStart=/usr/bin/node /bad/missing/index.js\n');

    // Mock systemctl binary to record system & user calls
    const systemctlLog = join(root, 'systemctl.log');
    const mockSystemctl = join(root, 'mock-systemctl');
    writeFileSync(mockSystemctl, `#!/bin/sh\necho "SYSTEMCTL:$*" >> "${systemctlLog}"\nexit 0\n`);
    chmodSync(mockSystemctl, 0o755);

    // F3: Live daemon lock with verified startToken whose stop hook fails MUST abort BEFORE modifying CLI symlink or current/!
    const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
    mkdirSync(join(isoHome, '.imcodes'), { recursive: true });
    const lockPath = join(isoHome, '.imcodes', 'daemon.lock.json');
    writeFileSync(
      lockPath,
      JSON.stringify({ version: 1, pid: sleeper.pid, startToken: readStartTokenForPid(sleeper.pid!) }),
    );
    const failStopHook = join(root, 'fail-stop.sh');
    writeFileSync(failStopHook, '#!/bin/sh\nexit 1\n');
    chmodSync(failStopHook, 0o755);

    try {
      let aborted = false;
      try {
        execFileSync(
          res.shPath,
          ['--isolated-root', isoRoot, '--home', isoHome, '--min-version', '0.9.5', '--apply-services'],
          { env: { ...process.env, IMCODES_STOP_DAEMON_HOOK: failStopHook }, encoding: 'utf8' },
        );
      } catch {
        aborted = true;
      }
      expect(aborted).toBe(true);
      // Pre-install state remains completely intact after fail-closed lock abort
      expect(lstatSync(cliPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(currentDir, 'legacy', 'marker.txt'), 'utf8')).toBe('real-dir-current');

      // Now install cleanly using controllable stop hook (kills sleeper or succeeds)
      const okStopHook = join(root, 'ok-stop.sh');
      writeFileSync(okStopHook, '#!/bin/sh\nkill -TERM "$1" 2>/dev/null || true\nsleep 0.2\nexit 0\n');
      chmodSync(okStopHook, 0o755);

      const installOut = execFileSync(
        res.shPath,
        ['--isolated-root', isoRoot, '--home', isoHome, '--min-version', '0.9.5', '--apply-services'],
        {
          env: {
            ...process.env,
            IMCODES_STOP_DAEMON_HOOK: okStopHook,
            IMCODES_SYSTEMCTL_BIN: mockSystemctl,
          },
          encoding: 'utf8',
        },
      );
      expect(installOut).toContain('INSTALL_OK');
      expect(installOut).toContain('scenario=legacy_broken_takeover');
      // F4: Symlink was replaced atomically without modifying npmEntry bytes
      expect(lstatSync(cliPath).isSymbolicLink()).toBe(false);
      expect(readFileSync(npmEntry, 'utf8')).toBe(npmOrigBytes);
      // F2: Service files & systemctl activation logged
      const sysCalls = readFileSync(systemctlLog, 'utf8');
      expect(sysCalls).toContain('enable imcodes-node.service');
      expect(sysCalls).toContain('--user enable imcodes.service');
      expect(lstatSync(join(systemdUserDir, 'default.target.wants', 'imcodes.service')).isSymbolicLink()).toBe(true);

      // Rollback restores npm symlink, real dir current, AND same-version releases/0.9.5!
      execFileSync(
        res.shPath,
        ['--isolated-root', isoRoot, '--home', isoHome, '--rollback'],
        { encoding: 'utf8' },
      );
      expect(lstatSync(cliPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(cliPath)).toBe(npmEntry);
      expect(readFileSync(npmEntry, 'utf8')).toBe(npmOrigBytes);
      expect(lstatSync(currentDir).isDirectory()).toBe(true);
      expect(readFileSync(join(currentDir, 'legacy', 'marker.txt'), 'utf8')).toBe('real-dir-current');
      expect(readFileSync(join(runtimeRoot, 'releases', '0.9.5', 'old-same-ver.txt'), 'utf8')).toBe('same-ver-old');

      // F6: Traversal to system root, real HOME subdir, and --allow-system-root rejected under isolated root
      expect(() =>
        execFileSync(res.shPath, ['--isolated-root', isoRoot, '--home', `${isoRoot}/../../../../var/lib/imcodes-node`, '--dry-run'], {
          encoding: 'utf8',
        }),
      ).toThrow();
      const linkHome = join(root, 'link-home');
      const fakeRealHome = join(root, 'fake-real-home');
      mkdirSync(join(fakeRealHome, '.imcodes'), { recursive: true });
      symlinkSync(join(fakeRealHome, '.imcodes'), linkHome);
      expect(() =>
        execFileSync(res.shPath, ['--isolated-root', isoRoot, '--home', linkHome, '--dry-run'], {
          env: { ...process.env, HOME: fakeRealHome },
          encoding: 'utf8',
        }),
      ).toThrow();
      expect(() =>
        execFileSync(res.shPath, ['--isolated-root', isoRoot, '--allow-system-root', '--dry-run'], {
          encoding: 'utf8',
        }),
      ).toThrow();
    } finally {
      try {
        sleeper.kill('SIGKILL');
      } catch {}
    }
  }, 60_000);

  it('updates macOS pkg manifest sha256 and signing flags via refreshMacosPkgManifest (F7)', async () => {
    const root = makeTempDir();
    const runtimeDir = createFakeRuntimeDir(root, 'darwin', '0.9.5');
    const fakeNode = join(root, 'imcodes-node');
    writeFileSync(fakeNode, '#!/bin/sh\necho node\n');
    chmodSync(fakeNode, 0o755);
    const outDir = join(root, 'mac-out');
    const pkgPath = join(outDir, 'imcodes-desktop-0.9.5-arm64.pkg');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(pkgPath, 'unsigned-pkg-bytes');

    const stageRes = await buildMacosInstaller({
      version: '0.9.5',
      arch: 'arm64',
      runtimeDir,
      nodeExe: fakeNode,
      outDir,
      stageDir: join(root, 'mac-stage'),
      emitStageOnly: true,
    });
    expect(
      readFileSync(
        join(stageRes.stageDir, 'runtime-root', 'Library', 'LaunchDaemons', 'cc.imcodes.node.watchdog.plist'),
        'utf8',
      ),
    ).toContain('--health-watchdog');

    // Simulate signing mutating pkg bytes, then refreshing manifest
    writeFileSync(pkgPath, 'signed-and-notarized-pkg-bytes');
    const expectedSha = sha256File(pkgPath);
    const updatedManifest = await refreshMacosPkgManifest({
      pkgPath,
      version: '0.9.5',
      arch: 'arm64',
      signed: true,
      notarized: true,
      hasAppBundle: false,
      hasNodeBinary: false,
    });
    expect(updatedManifest.manifest.artifact.sha256).toBe(expectedSha);
    expect(updatedManifest.manifest.signed).toBe(true);
    expect(updatedManifest.manifest.notarized).toBe(true);
    const persisted = JSON.parse(readFileSync(`${pkgPath}.manifest.json`, 'utf8'));
    expect(persisted.artifact.sha256).toBe(expectedSha);
    expect(persisted.notarized).toBe(true);
  });

  it('wires Windows PreInstall, Watchdog XML, and linear goto imcodes.cmd wrapper (F2, F5)', async () => {
    const root = makeTempDir();
    const runtimeDir = createFakeRuntimeDir(root, 'win32', '0.9.5');
    const fakeExe = join(root, 'imcodes-node.exe');
    writeFileSync(fakeExe, 'MZ-fake');
    const outDir = join(root, 'win-out');

    const res = await buildWindowsInstaller({
      version: '0.9.5',
      runtimeDir,
      nodeExe: fakeExe,
      outDir,
    });

    const issText = readFileSync(res.issPath, 'utf8');
    expect(issText).toContain('Flags: dontcopy');
    expect(issText).toContain('CurStepChanged(CurStep: TSetupStep)');
    expect(issText).toContain('-Mode PreInstall');
    expect(issText).toContain('-ApplyServices');

    const ps1Text = readFileSync(res.ps1Path, 'utf8');
    expect(ps1Text).toContain(
      "ValidateSet('Probe', 'Plan', 'PreInstall', 'PostInstall', 'InstallOpenCode', 'CleanupTmp', 'Rollback')",
    );
    expect(ps1Text).toContain('imcodes-node-watchdog');
    expect(ps1Text).toContain('Resolve-CanonicalWindowsPath');
    // PowerShell 5.1 NativeCommandError regression: must remove junctions/symlinks/dirs via Remove-PathSafely, never cmd /c rmdir 2>$null
    expect(ps1Text).toContain('function Remove-PathSafely');
    expect(ps1Text).toContain('function New-WindowsReparsePoint');
    expect(ps1Text).toContain("$reparseKind = if ($item.PSIsContainer) { 'junction' } else { 'symlink' }");
    expect(ps1Text).not.toContain('cmd /c rmdir');

    const cmdText = readFileSync(res.cmdPath, 'utf8');
    expect(cmdText).toContain('goto :check_bundled');
    expect(cmdText).toContain('goto :check_npm');
    expect(cmdText).toContain('IMCODES_EXIT=%ERRORLEVEL%');
    // F5: No parenthesized compound if (...) else (...) block prematurely expanding %RESOLVED_NODE%
    expect(cmdText).not.toMatch(/^\s*\(\s*$/m);

    // F3-R2 / F4-R2 / F6-R2 structural checks in Windows PowerShell runner
    expect(ps1Text).toContain('function Get-WindowsLockOwnership');
    expect(ps1Text).toContain('StartTime.ToUniversalTime().Ticks');
    const lockOwnershipBlock = ps1Text.slice(
      ps1Text.indexOf('function Get-WindowsLockOwnership'),
      ps1Text.indexOf('function Get-WindowsServicesSnapshot'),
    );
    expect(lockOwnershipBlock).not.toContain('Win32_Process');
    expect(ps1Text).toContain('function Get-WindowsServicesSnapshot');
    expect(ps1Text).toContain('function Invoke-Schtasks');
    expect(ps1Text).toContain('[string]$SchtasksExe = \'\'');
    expect(ps1Text).toContain('userDaemonWasRunning');
    expect(ps1Text).toContain('canonical_path_symlink_loop');
    // Streaming share-safe SHA-256 + SQLite WAL exclusion + managed node/sidecar stop + logging diagnostics
    expect(ps1Text).not.toContain('ReadAllBytes');
    expect(ps1Text).toContain('[System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete');
    expect(ps1Text).toContain('function Test-DatabaseFileName');
    expect(ps1Text).toContain('preservedDatabases');
    expect(ps1Text).toContain('function Stop-ControlledNodeAndSidecarsForInstall');
    expect(ps1Text).toContain('upgrade-in-progress.json');
    expect(ps1Text).toContain('function Write-InstallerLog');
    expect(ps1Text).toContain('[string]$LogPath = \'\'');
    expect(issText).toContain('installer-preinstall.log');
    expect(issText).toContain('installer-postinstall.log');
    expect(issText).toContain('installer-rollback.log');
    expect(issText).toContain('function ReadInstallerLogTail');
    // PowerShell 5.1 non-BOM UTF-8 guard: generated .ps1 must remain pure ASCII
    expect(ps1Text).not.toMatch(/[^\x00-\x7f]/);
  });

  it('stages Windows remote-desktop-worker/win32-x64, virtual-display extract/pnputil hook, and valid Windows watchdog script', async () => {
    const root = makeTempDir();
    const runtimeDir = createFakeRuntimeDir(root, 'win32', '0.9.5');
    const fakeExe = join(root, 'imcodes-node.exe');
    writeFileSync(fakeExe, 'MZ-fake');

    // Simulate CI passing --remote-desktop-dir .../win32-x64 directly
    const rdPlatformSrc = join(root, 'ci-rd', 'win32-x64');
    mkdirSync(rdPlatformSrc, { recursive: true });
    writeFileSync(join(rdPlatformSrc, 'imcodes-remote-desktop-worker.exe'), 'MZ-worker');
    const signerHex = 'a'.repeat(64);
    writeFileSync(
      join(rdPlatformSrc, 'imcodes-remote-desktop-worker.exe.manifest.json'),
      JSON.stringify({ authenticodeSignerSha256: signerHex }),
    );
    writeFileSync(join(rdPlatformSrc, 'imcodes-virtual-display.zip'), 'PK-zip');

    // Simulate CI passing --local-ui-dir .../win32-x64 directly
    const uiPlatformSrc = join(root, 'ci-ui', 'win32-x64');
    mkdirSync(uiPlatformSrc, { recursive: true });
    writeFileSync(join(uiPlatformSrc, 'aidesk-local-ui.exe'), 'MZ-ui');

    const workDir = join(root, 'win-work');
    const outDir = join(root, 'win-out');
    const res = await buildWindowsInstaller({
      version: '0.9.5',
      runtimeDir,
      nodeExe: fakeExe,
      remoteDesktopDir: rdPlatformSrc,
      localUiDir: uiPlatformSrc,
      workDir,
      keepWorkDir: true,
      outDir,
    });

    expect(
      existsSync(join(workDir, 'stage', 'controlled-node', 'remote-desktop-worker', 'win32-x64', 'imcodes-remote-desktop-worker.exe')),
    ).toBe(true);
    expect(
      existsSync(join(workDir, 'stage', 'controlled-node', 'remote-desktop-worker', 'win32-x64', 'imcodes-virtual-display.zip')),
    ).toBe(true);
    expect(
      existsSync(join(workDir, 'stage', 'controlled-node', 'aidesk-local-ui', 'win32-x64', 'aidesk-local-ui.exe')),
    ).toBe(true);
    expect(
      existsSync(join(workDir, 'stage', 'controlled-node', 'aidesk.ico')),
    ).toBe(true);

    const ps1Text = readFileSync(res.ps1Path, 'utf8');
    expect(ps1Text).toContain('function Ensure-WindowsReleasePublisherTrust');
    expect(ps1Text).toContain(`[string]$TrustedSignerSha256 = "${signerHex}"`);
    expect(ps1Text).toContain("'TrustedPeople', 'TrustedPublisher'");
    expect(ps1Text).toContain('function Install-RemoteDesktopVirtualDisplay');
    expect(ps1Text).toContain('ZipFile]::ExtractToDirectory');
    expect(ps1Text).toContain('pnputil.exe');
    expect(ps1Text).toContain('imcodes-virtual-display.inf');
    expect(ps1Text).toContain('imcodes-node-health-watchdog.ps1');
    expect(ps1Text).not.toContain('--health-watchdog');
    expect(ps1Text).not.toContain("\\$ErrorActionPreference = 'Stop'");
    expect(ps1Text.slice(ps1Text.indexOf('function Get-WindowsLockOwnership'), ps1Text.indexOf('function Get-WindowsServicesSnapshot'))).not.toContain('Win32_Process');
    expect(ps1Text).not.toMatch(/[^\x00-\x7f]/);

    // Also verify parent directory containing win32-x64/ works without double-nesting win32-x64/win32-x64
    const workDir2 = join(root, 'win-work2');
    await buildWindowsInstaller({
      version: '0.9.5',
      runtimeDir,
      nodeExe: fakeExe,
      remoteDesktopDir: join(root, 'ci-rd'),
      workDir: workDir2,
      keepWorkDir: true,
      outDir: join(root, 'win-out2'),
    });
    expect(
      existsSync(join(workDir2, 'stage', 'controlled-node', 'remote-desktop-worker', 'win32-x64', 'imcodes-remote-desktop-worker.exe')),
    ).toBe(true);
    expect(
      existsSync(join(workDir2, 'stage', 'controlled-node', 'remote-desktop-worker', 'win32-x64', 'win32-x64')),
    ).toBe(false);
  });

  it.runIf(process.platform === 'linux')(
    'verifies Linux /proc lock startToken ownership: ignores stale PID reuse, stops matching owner, and fails closed on unknown/unprobeable tokens (F3-R2)',
    async () => {
      const root = makeTempDir();
      const runtimeDir = createFakeRuntimeDir(root, 'linux', '0.9.5');
      const outDir = join(root, 'out-lock');
      const res = await buildLinuxInstallers({
        arch: 'x64',
        version: '0.9.5',
        runtimeDir,
        outDir,
        skipDeb: true,
      });

      // 1) Counterexample regression: unrelated node worker + mismatched startToken=linux:0 must NOT be signaled or passed to stop hook
      const unrelated = await spawnWorkerNode('setInterval(() => {}, 1000); // unrelated-worker');
      const hookLog = join(root, 'hook-calls.log');
      const spyStopHook = join(root, 'spy-stop-hook.sh');
      writeFileSync(spyStopHook, `#!/bin/sh\necho "HOOK:$1" >> "${hookLog}"\nexit 0\n`);
      chmodSync(spyStopHook, 0o755);

      const setupTakeoverRoot = (name: string, lockPayload: unknown) => {
        const iso = join(root, `iso-${name}`);
        const home = join(root, `home-${name}`);
        const stateDir = join(home, '.imcodes');
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(
          join(stateDir, 'last-upgrade-error.json'),
          JSON.stringify({ exitCode: -2147020576 }),
        );
        writeFileSync(join(stateDir, 'daemon.lock.json'), JSON.stringify(lockPayload));
        return { iso, home, stateDir };
      };

      try {
        const stalePre = setupTakeoverRoot('stale-pre', { version: 1, pid: unrelated.pid, startToken: 'linux:0' });
        const preOut = execFileSync(
          res.shPath,
          ['--phase', 'preinstall', '--isolated-root', stalePre.iso, '--home', stalePre.home, '--no-service-control'],
          { env: { ...process.env, IMCODES_STOP_DAEMON_HOOK: spyStopHook }, encoding: 'utf8' },
        );
        expect(preOut).toBe('');
        expect(isPidAliveNode(unrelated.pid!)).toBe(true);
        expect(existsSync(hookLog)).toBe(false);

        const staleFull = setupTakeoverRoot('stale-full', { version: 1, pid: unrelated.pid, startToken: 'linux:0' });
        const fullOut = execFileSync(
          res.shPath,
          ['--isolated-root', staleFull.iso, '--home', staleFull.home, '--no-service-control'],
          { encoding: 'utf8' },
        );
        expect(fullOut).toContain('INSTALL_OK scenario=legacy_broken_takeover');
        expect(isPidAliveNode(unrelated.pid!)).toBe(true);

        // 2) Fail-closed on missing startToken / unknown scheme / cross-scheme / unreadable /proc (even if cmdline contains node/index.js)
        const failWorker = await spawnWorkerNode('setInterval(() => {}, 1000); // /fake/imcodes/index.js');
        try {
          for (const [label, lockObj, extraEnv] of [
            ['missing-token', { version: 1, pid: failWorker.pid }, {}],
            ['unknown-scheme', { version: 1, pid: failWorker.pid, startToken: 'runtime:1234' }, {}],
            ['cross-scheme', { version: 1, pid: failWorker.pid, startToken: 'windows:1234' }, {}],
            [
              'probe-failed',
              { version: 1, pid: failWorker.pid, startToken: readStartTokenForPid(failWorker.pid!) },
              { IMCODES_PROC_DIR: join(root, 'missing-proc') },
            ],
          ] as Array<[string, unknown, Record<string, string>]>) {
            const fc = setupTakeoverRoot(label, lockObj);
            let aborted = false;
            try {
              execFileSync(
                res.shPath,
                ['--phase', 'preinstall', '--isolated-root', fc.iso, '--home', fc.home, '--no-service-control'],
                { env: { ...process.env, ...extraEnv }, encoding: 'utf8' },
              );
            } catch {
              aborted = true;
            }
            expect(aborted).toBe(true);
            expect(isPidAliveNode(failWorker.pid!)).toBe(true);
            expect(existsSync(join(fc.iso, 'daemon-runtime', 'rollback', 'latest', 'snapshot.env'))).toBe(false);
          }
        } finally {
          try {
            failWorker.kill('SIGKILL');
          } catch {}
        }

        // 3) Positive owner match: real matching startToken stops owner cleanly without any hook
        const owner = await spawnWorkerNode('setInterval(() => {}, 1000);');
        try {
          const ownCtx = setupTakeoverRoot('owner-match', {
            version: 1,
            pid: owner.pid,
            startToken: readStartTokenForPid(owner.pid!),
          });
          const ownOut = execFileSync(
            res.shPath,
            ['--isolated-root', ownCtx.iso, '--home', ownCtx.home, '--no-service-control'],
            { encoding: 'utf8' },
          );
          expect(ownOut).toContain('INSTALL_OK scenario=legacy_broken_takeover');
          await new Promise((r) => setTimeout(r, 80));
          expect(isPidAliveNode(owner.pid!)).toBe(false);
        } finally {
          try {
            owner.kill('SIGKILL');
          } catch {}
        }

        // 4) Dead PID and Zombie (Z) proc state proceed without error
        const deadCtx = setupTakeoverRoot('dead-pid', { version: 1, pid: 9999999, startToken: 'linux:123' });
        expect(
          execFileSync(
            res.shPath,
            ['--isolated-root', deadCtx.iso, '--home', deadCtx.home, '--no-service-control'],
            { encoding: 'utf8' },
          ),
        ).toContain('INSTALL_OK');

        const fakeProcDir = join(root, 'fake-proc-z');
        mkdirSync(join(fakeProcDir, String(unrelated.pid!)), { recursive: true });
        writeFileSync(
          join(fakeProcDir, String(unrelated.pid!), 'stat'),
          `${unrelated.pid!} (node) Z 1 1 1 0 -1 0 0 0 0 0 0 0 0 20 0 1 0 999999 0 0`,
        );
        const zombieCtx = setupTakeoverRoot('zombie-pid', {
          version: 1,
          pid: unrelated.pid,
          startToken: 'linux:123',
        });
        expect(
          execFileSync(
            res.shPath,
            ['--isolated-root', zombieCtx.iso, '--home', zombieCtx.home, '--no-service-control'],
            { env: { ...process.env, IMCODES_PROC_DIR: fakeProcDir }, encoding: 'utf8' },
          ),
        ).toContain('INSTALL_OK');
        expect(isPidAliveNode(unrelated.pid!)).toBe(true);
      } finally {
        try {
          unrelated.kill('SIGKILL');
        } catch {}
      }
  }, 60_000);

  it('verifies macOS ps lock startToken ownership: ignores mismatch, fails closed on unknown scheme, and stops matching owner (F3-R2)', async () => {
    const root = makeTempDir();
    const setupTakeoverRoot = (name: string, lockPayload: unknown) => {
      const iso = join(root, `iso-${name}`);
      const home = join(root, `home-${name}`);
      const stateDir = join(home, '.imcodes');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'last-upgrade-error.json'),
        JSON.stringify({ exitCode: -2147020576 }),
      );
      writeFileSync(join(stateDir, 'daemon.lock.json'), JSON.stringify(lockPayload));
      return { iso, home, stateDir };
    };

    const unrelated = await spawnWorkerNode('setInterval(() => {}, 1000); // mac-unrelated-worker');
    try {
      const macRtLock = createFakeRuntimeDir(root, 'darwin', '0.9.5');
      const macStageLock = await buildMacosInstaller({
        arch: 'arm64',
        version: '0.9.5',
        runtimeDir: macRtLock,
        stageDir: join(root, 'mac-lock-stage'),
        emitStageOnly: true,
      });
      const macLockRunner = join(macStageLock.scriptsDir, 'phase-a-runner.sh');
      const fakePs = join(root, 'fake-ps');
      writeFileSync(
        fakePs,
        `#!/bin/sh
for a in "$@"; do last="$a"; done
if [ "$last" = "9999999" ]; then exit 1; fi
if [ -r "/proc/$last/stat" ]; then
  st="$(awk '{ idx=0; for(i=length($0);i>=1;i--) if(substr($0,i,1)==")"){idx=i;break}; rest=substr($0,idx+1); sub(/^[[:space:]]+/,"",rest); split(rest,f,/[[:space:]]+/); print f[1] }' "/proc/$last/stat" 2>/dev/null || true)"
else
  st="$(ps -o state= -p "$last" 2>/dev/null | tr -d '[:space:]' || true)"
  [ -n "$st" ] || exit 1
fi
case "$st" in
  Z*|X*) echo "Z    Sat Nov 14  1:02:03 2026" ;;
  *) echo "Ss   Sat Nov 14  1:02:03 2026" ;;
esac
`,
        { mode: 0o755 },
      );
      const macMismatch = setupTakeoverRoot('mac-mismatch', {
        version: 1,
        pid: unrelated.pid,
        startToken: 'ps:Sat Nov 14 00:00:00 2026',
      });
      expect(
        execFileSync(
          macLockRunner,
          ['--isolated-root', macMismatch.iso, '--home', macMismatch.home, '--confirm-fda-switch', '--no-service-control'],
          { env: { ...process.env, IMCODES_PS_BIN: fakePs }, encoding: 'utf8' },
        ),
      ).toContain('INSTALL_OK');
      expect(isPidAliveNode(unrelated.pid!)).toBe(true);

      const macUnknown = setupTakeoverRoot('mac-unknown', {
        version: 1,
        pid: unrelated.pid,
        startToken: 'linux:123',
      });
      expect(() =>
        execFileSync(
          macLockRunner,
          ['--isolated-root', macUnknown.iso, '--home', macUnknown.home, '--confirm-fda-switch', '--no-service-control'],
          { env: { ...process.env, IMCODES_PS_BIN: fakePs }, encoding: 'utf8' },
        ),
      ).toThrow();
      expect(isPidAliveNode(unrelated.pid!)).toBe(true);

      const macOwner = await spawnWorkerNode('setInterval(() => {}, 1000);');
      try {
        const macOwnCtx = setupTakeoverRoot('mac-owner', {
          version: 1,
          pid: macOwner.pid,
          startToken: 'ps:Sat Nov 14 1:02:03 2026',
        });
        expect(
          execFileSync(
            macLockRunner,
            ['--isolated-root', macOwnCtx.iso, '--home', macOwnCtx.home, '--confirm-fda-switch', '--no-service-control'],
            { env: { ...process.env, IMCODES_PS_BIN: fakePs }, encoding: 'utf8' },
          ),
        ).toContain('INSTALL_OK');
        await new Promise((r) => setTimeout(r, 80));
        expect(isPidAliveNode(macOwner.pid!)).toBe(false);
      } finally {
        try {
          macOwner.kill('SIGKILL');
        } catch {}
      }
    } finally {
      try {
        unrelated.kill('SIGKILL');
      } catch {}
    }
  });

  const createStatefulSystemctl = (
    binDir: string,
    statePath: string,
    logPath: string,
    initial: Record<string, { enabled: boolean; active: boolean }>,
  ) => {
    let initialContent = '';
    for (const [k, v] of Object.entries(initial)) {
      initialContent += `${k} ${v.enabled ? '1' : '0'} ${v.active ? '1' : '0'}\n`;
    }
    writeFileSync(statePath, initialContent);
    const bin = join(binDir, `fake-systemctl-${Math.random().toString(36).slice(2, 8)}.sh`);
    writeFileSync(
      bin,
      `#!/bin/sh
set -e
state_file=${JSON.stringify(statePath)}
log_file=${JSON.stringify(logPath)}

echo "$*" >> "$log_file"

is_user=0
if [ "$1" = "--user" ]; then
  is_user=1
  shift
fi

cmd="$1"
unit="$2"

if [ -n "$unit" ]; then
  if [ "$is_user" -eq 1 ]; then
    key="user:$unit"
  else
    key="sys:$unit"
  fi
else
  key=""
fi

if [ "$cmd" = "daemon-reload" ] || [ "$cmd" = "reset-failed" ]; then
  exit 0
fi

cur_enabled=0
cur_active=0
found=0

if [ -f "$state_file" ] && [ -n "$key" ]; then
  while read -r k en ac || [ -n "$k" ]; do
    if [ "$k" = "$key" ]; then
      cur_enabled="$en"
      cur_active="$ac"
      found=1
      break
    fi
  done < "$state_file"
fi

if [ "$cmd" = "is-enabled" ]; then
  if [ "$found" -eq 1 ] && [ "$cur_enabled" = "1" ]; then
    exit 0
  else
    exit 1
  fi
fi

if [ "$cmd" = "is-active" ]; then
  if [ "$found" -eq 1 ] && [ "$cur_active" = "1" ]; then
    exit 0
  else
    exit 3
  fi
fi

if [ "$cmd" = "enable" ]; then
  cur_enabled=1
elif [ "$cmd" = "disable" ]; then
  cur_enabled=0
elif [ "$cmd" = "start" ] || [ "$cmd" = "restart" ]; then
  cur_active=1
elif [ "$cmd" = "stop" ]; then
  cur_active=0
fi

tmp_file="\${state_file}.tmp.$$"
: > "$tmp_file"
if [ -f "$state_file" ]; then
  while read -r k en ac || [ -n "$k" ]; do
    if [ -n "$k" ] && [ "$k" != "$key" ]; then
      echo "$k $en $ac" >> "$tmp_file"
    fi
  done < "$state_file"
fi
if [ -n "$key" ]; then
  echo "$key $cur_enabled $cur_active" >> "$tmp_file"
fi
mv "$tmp_file" "$state_file"
exit 0
`,
      { mode: 0o755 },
    );
    return bin;
  };

  const readSystemctlState = (statePath: string) => {
    const result: Record<string, { enabled: boolean; active: boolean }> = {};
    if (!existsSync(statePath)) return result;
    const lines = readFileSync(statePath, 'utf8').trim().split('\n').filter(Boolean);
    for (const line of lines) {
      const [key, enabled, active] = line.split(' ');
      result[key] = { enabled: enabled === '1', active: active === '1' };
    }
    return result;
  };

  const createFakeLaunchctl = (
    binDir: string,
    statePath: string,
    logPath: string,
    initial: Record<string, { loaded: boolean; active: boolean; plist?: string }>,
  ) => {
    let initialContent = '';
    for (const [k, v] of Object.entries(initial)) {
      initialContent += `${k} ${v.loaded ? '1' : '0'} ${v.active ? '1' : '0'} ${v.plist || ''}\n`;
    }
    writeFileSync(statePath, initialContent);
    const bin = join(binDir, `fake-launchctl-${Math.random().toString(36).slice(2, 8)}.sh`);
    writeFileSync(
      bin,
      `#!/bin/sh
set -e
state_file=${JSON.stringify(statePath)}
log_file=${JSON.stringify(logPath)}

echo "$*" >> "$log_file"

cmd="$1"

if [ "$cmd" = "print" ]; then
  lbl="$2"
  found=0
  ld=0
  ac=0
  if [ -f "$state_file" ]; then
    while read -r k l a p || [ -n "$k" ]; do
      if [ "$k" = "$lbl" ]; then
        found=1
        ld="$l"
        ac="$a"
        break
      fi
    done < "$state_file"
  fi
  if [ "$found" -ne 1 ] || [ "$ld" -ne 1 ]; then
    exit 113
  fi
  if [ "$ac" = "1" ]; then
    echo "state = running"
  else
    echo "state = not running"
  fi
  exit 0
fi

if [ "$cmd" = "bootout" ]; then
  lbl="$2"
  tmp_file="\${state_file}.tmp.$$"
  : > "$tmp_file"
  if [ -f "$state_file" ]; then
    while read -r k l a p || [ -n "$k" ]; do
      if [ -n "$k" ] && [ "$k" != "$lbl" ]; then
        if [ -n "$p" ]; then
          echo "$k $l $a $p" >> "$tmp_file"
        else
          echo "$k $l $a" >> "$tmp_file"
        fi
      fi
    done < "$state_file"
  fi
  mv "$tmp_file" "$state_file"
  exit 0
fi

if [ "$cmd" = "bootstrap" ]; then
  domain="$2"
  plist="$3"
  extracted_lbl=$(awk '
    /<key>Label<\\/key>/ {
      rest = substr($0, index($0, "<key>Label</key>") + 16);
      if (match(rest, /<string>[^<]+<\\/string>/)) {
        val = substr(rest, RSTART + 8, RLENGTH - 17);
        print val;
        exit;
      }
      saw_label = 1;
      next;
    }
    saw_label && match($0, /<string>[^<]+<\\/string>/) {
      val = substr($0, RSTART + 8, RLENGTH - 17);
      print val;
      exit;
    }
  ' "$plist" 2>/dev/null)
  if [ -n "$extracted_lbl" ]; then
    lbl="$domain/$extracted_lbl"
  else
    lbl="$domain/unknown"
  fi
  tmp_file="\${state_file}.tmp.$$"
  : > "$tmp_file"
  if [ -f "$state_file" ]; then
    while read -r k l a p || [ -n "$k" ]; do
      if [ -n "$k" ] && [ "$k" != "$lbl" ]; then
        if [ -n "$p" ]; then
          echo "$k $l $a $p" >> "$tmp_file"
        else
          echo "$k $l $a" >> "$tmp_file"
        fi
      fi
    done < "$state_file"
  fi
  echo "$lbl 1 0 $plist" >> "$tmp_file"
  mv "$tmp_file" "$state_file"
  exit 0
fi

if [ "$cmd" = "kickstart" ]; then
  for last_arg in "$@"; do :; done
  lbl="$last_arg"
  tmp_file="\${state_file}.tmp.$$"
  : > "$tmp_file"
  if [ -f "$state_file" ]; then
    while read -r k l a p || [ -n "$k" ]; do
      if [ "$k" = "$lbl" ]; then
        if [ -n "$p" ]; then
          echo "$k $l 1 $p" >> "$tmp_file"
        else
          echo "$k $l 1" >> "$tmp_file"
        fi
      elif [ -n "$k" ]; then
        if [ -n "$p" ]; then
          echo "$k $l $a $p" >> "$tmp_file"
        else
          echo "$k $l $a" >> "$tmp_file"
        fi
      fi
    done < "$state_file"
  fi
  mv "$tmp_file" "$state_file"
  exit 0
fi

exit 0
`,
      { mode: 0o755 },
    );
    return bin;
  };

  const readLaunchState = (statePath: string) => {
    const result: Record<string, { loaded: boolean; active: boolean; plist?: string }> = {};
    if (!existsSync(statePath)) return result;
    const lines = readFileSync(statePath, 'utf8').trim().split('\n').filter(Boolean);
    for (const line of lines) {
      const [lbl, loaded, active, plist] = line.split(' ');
      result[lbl] = { loaded: loaded === '1', active: active === '1', plist: plist || '' };
    }
    return result;
  };

  it('snapshots and reconciles Linux systemctl services on rollback on clean system (F4-R2)', async () => {
    const root = makeTempDir('f4-r2-clean-');
    const runtimeDir = createFakeRuntimeDir(root, 'linux', '0.9.5');
    const nodeBin = join(root, 'imcodes-node');
    writeFileSync(nodeBin, '#!/bin/sh\necho node\n', { mode: 0o755 });
    const res = await buildLinuxInstallers({
      arch: 'x64',
      version: '0.9.5',
      runtimeDir,
      nodeExe: nodeBin,
      outDir: join(root, 'out-svc'),
      skipDeb: true,
    });

    const st1 = join(root, 'st-clean.txt');
    const log1 = join(root, 'log-clean.txt');
    const sc1 = createStatefulSystemctl(root, st1, log1, {});
    const iso1 = join(root, 'iso-clean');
    const home1 = join(root, 'home-clean');
    execFileSync(
      res.shPath,
      ['--isolated-root', iso1, '--home', home1, '--apply-services'],
      { env: { ...process.env, IMCODES_SYSTEMCTL_BIN: sc1 }, encoding: 'utf8' },
    );
    expect(readSystemctlState(st1)['user:imcodes.service']).toEqual({ enabled: true, active: true });
    execFileSync(
      res.shPath,
      ['--isolated-root', iso1, '--home', home1, '--rollback'],
      { env: { ...process.env, IMCODES_SYSTEMCTL_BIN: sc1 }, encoding: 'utf8' },
    );
    const afterClean = readSystemctlState(st1);
    expect(afterClean['user:imcodes.service']).toEqual({ enabled: false, active: false });
    expect(existsSync(join(home1, '.config', 'systemd', 'user', 'imcodes.service'))).toBe(false);
    expect(existsSync(join(home1, '.config', 'systemd', 'user', 'default.target.wants', 'imcodes.service'))).toBe(false);
    expect(existsSync(join(iso1, 'controlled-node', 'imcodes-node'))).toBe(false);
    expect(readFileSync(log1, 'utf8')).toContain('reset-failed imcodes.service');
  }, 60_000);

  it('snapshots and reconciles Linux systemctl services on rollback with pre-existing stopped unit (F4-R2)', async () => {
    const root = makeTempDir('f4-r2-stopped-');
    const runtimeDir = createFakeRuntimeDir(root, 'linux', '0.9.5');
    const nodeBin = join(root, 'imcodes-node');
    writeFileSync(nodeBin, '#!/bin/sh\necho node\n', { mode: 0o755 });
    const res = await buildLinuxInstallers({
      arch: 'x64',
      version: '0.9.5',
      runtimeDir,
      nodeExe: nodeBin,
      outDir: join(root, 'out-svc'),
      skipDeb: true,
    });

    const st2 = join(root, 'st-stopped.txt');
    const log2 = join(root, 'log-stopped.txt');
    const sc2 = createStatefulSystemctl(root, st2, log2, {
      'user:imcodes.service': { enabled: false, active: false },
    });
    const iso2 = join(root, 'iso-stopped');
    const home2 = join(root, 'home-stopped');
    mkdirSync(join(home2, '.config', 'systemd', 'user'), { recursive: true });
    const oldUnit = '[Unit]\nDescription=OldStopped\n[Service]\nExecStart=/old/node /old/missing.js\n';
    writeFileSync(join(home2, '.config', 'systemd', 'user', 'imcodes.service'), oldUnit);
    execFileSync(
      res.shPath,
      ['--isolated-root', iso2, '--home', home2, '--force-takeover', '--apply-services'],
      { env: { ...process.env, IMCODES_SYSTEMCTL_BIN: sc2 }, encoding: 'utf8' },
    );
    expect(readSystemctlState(st2)['user:imcodes.service']).toEqual({ enabled: true, active: true });
    execFileSync(
      res.shPath,
      ['--isolated-root', iso2, '--home', home2, '--rollback'],
      { env: { ...process.env, IMCODES_SYSTEMCTL_BIN: sc2 }, encoding: 'utf8' },
    );
    const afterStopped = readSystemctlState(st2);
    expect(afterStopped['user:imcodes.service']).toEqual({ enabled: false, active: false });
    expect(readFileSync(join(home2, '.config', 'systemd', 'user', 'imcodes.service'), 'utf8')).toBe(oldUnit);
  }, 60_000);

  it('snapshots and reconciles Linux systemctl services on rollback with pre-existing active unit (F4-R2)', async () => {
    const root = makeTempDir('f4-r2-active-');
    const runtimeDir = createFakeRuntimeDir(root, 'linux', '0.9.5');
    const nodeBin = join(root, 'imcodes-node');
    writeFileSync(nodeBin, '#!/bin/sh\necho node\n', { mode: 0o755 });
    const res = await buildLinuxInstallers({
      arch: 'x64',
      version: '0.9.5',
      runtimeDir,
      nodeExe: nodeBin,
      outDir: join(root, 'out-svc'),
      skipDeb: true,
    });

    const st3 = join(root, 'st-active.txt');
    const log3 = join(root, 'log-active.txt');
    const sc3 = createStatefulSystemctl(root, st3, log3, {
      'user:imcodes.service': { enabled: true, active: true },
    });
    const iso3 = join(root, 'iso-active');
    const home3 = join(root, 'home-active');
    mkdirSync(join(home3, '.config', 'systemd', 'user'), { recursive: true });
    const oldActiveUnit = '[Unit]\nDescription=OldActive\n[Service]\nExecStart=/old/active/node\n';
    writeFileSync(join(home3, '.config', 'systemd', 'user', 'imcodes.service'), oldActiveUnit);
    execFileSync(
      res.shPath,
      ['--isolated-root', iso3, '--home', home3, '--force-takeover', '--apply-services'],
      { env: { ...process.env, IMCODES_SYSTEMCTL_BIN: sc3 }, encoding: 'utf8' },
    );
    execFileSync(
      res.shPath,
      ['--isolated-root', iso3, '--home', home3, '--rollback'],
      { env: { ...process.env, IMCODES_SYSTEMCTL_BIN: sc3 }, encoding: 'utf8' },
    );
    const afterActive = readSystemctlState(st3);
    expect(afterActive['user:imcodes.service']).toEqual({ enabled: true, active: true });
    expect(readFileSync(join(home3, '.config', 'systemd', 'user', 'imcodes.service'), 'utf8')).toBe(oldActiveUnit);
  }, 60_000);

  it('snapshots and reconciles macOS launchctl services across active and stopped states on rollback (F4-R2)', async () => {
    const root = makeTempDir('f4-r2-macos-');
    const macRt = createFakeRuntimeDir(root, 'darwin', '0.9.5');
    const nodeBin = join(root, 'imcodes-node');
    writeFileSync(nodeBin, '#!/bin/sh\necho node\n', { mode: 0o755 });
    const macStage = await buildMacosInstaller({
      arch: 'arm64',
      version: '0.9.5',
      runtimeDir: macRt,
      nodeExe: nodeBin,
      stageDir: join(root, 'mac-svc-stage'),
      emitStageOnly: true,
    });
    const macRunner = join(macStage.scriptsDir, 'phase-a-runner.sh');
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const daemonLabel = `gui/${uid}/imcodes.daemon`;
    const launchStateFile = join(root, 'launchctl-state.txt');
    const launchLogFile = join(root, 'launchctl-log.txt');
    const fakeLaunchctl = createFakeLaunchctl(root, launchStateFile, launchLogFile, {
      [daemonLabel]: { loaded: true, active: true, plist: '' },
    });

    const isoMac = join(root, 'iso-mac-svc');
    const homeMac = join(root, 'home-mac-svc');
    const macPlistDir = join(homeMac, 'Library', 'LaunchAgents');
    mkdirSync(macPlistDir, { recursive: true });
    const oldMacPlist =
      '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>imcodes.daemon</string><key>ProgramArguments</key><array><string>/old/bin/imcodes</string></array></dict></plist>\n';
    writeFileSync(join(macPlistDir, 'imcodes.daemon.plist'), oldMacPlist);
    execFileSync(
      macRunner,
      ['--isolated-root', isoMac, '--home', homeMac, '--confirm-fda-switch', '--force-takeover', '--apply-services'],
      { env: { ...process.env, IMCODES_LAUNCHCTL_BIN: fakeLaunchctl }, encoding: 'utf8' },
    );
    execFileSync(
      macRunner,
      ['--isolated-root', isoMac, '--home', homeMac, '--rollback'],
      { env: { ...process.env, IMCODES_LAUNCHCTL_BIN: fakeLaunchctl }, encoding: 'utf8' },
    );
    const macStateAfter = readLaunchState(launchStateFile);
    expect(macStateAfter[daemonLabel]?.loaded).toBe(true);
    expect(macStateAfter[daemonLabel]?.active).toBe(true);
    expect(macStateAfter['system/cc.imcodes.node']).toBeUndefined();
    expect(macStateAfter['system/cc.imcodes.node.watchdog']).toBeUndefined();
    expect(readFileSync(join(macPlistDir, 'imcodes.daemon.plist'), 'utf8')).toBe(oldMacPlist);
    expect(readFileSync(launchLogFile, 'utf8')).toContain(`bootout ${daemonLabel}`);
  }, 60_000);

  it('prefers target home owner and non-root caller UID over unrelated macOS /dev/console user while keeping root/SUDO_USER semantics', async () => {
    const root = makeTempDir('macos-target-user-');
    const macRt = createFakeRuntimeDir(root, 'darwin', '0.9.5');
    const nodeBin = join(root, 'imcodes-node');
    writeFileSync(nodeBin, '#!/bin/sh\necho node\n', { mode: 0o755 });
    const macStage = await buildMacosInstaller({
      arch: 'arm64',
      version: '0.9.5',
      runtimeDir: macRt,
      nodeExe: nodeBin,
      stageDir: join(root, 'mac-uid-stage'),
      emitStageOnly: true,
    });
    const macRunner = join(macStage.scriptsDir, 'phase-a-runner.sh');
    const callerUid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const fakeConsoleUid = callerUid === 501 ? 502 : 501;
    const fakeBin = join(root, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      join(fakeBin, 'stat'),
      `#!/bin/sh
if [ "$1" = "-f" ] && [ "$2" = "%Su" ] && [ "$3" = "/dev/console" ]; then
  echo consoleowner
  exit 0
fi
if [ -n "\${FAKE_STAT_HOME:-}" ] && [ "$3" = "$FAKE_STAT_HOME" ]; then
  echo "\${FAKE_STAT_HOME_OWNER:-root}"
  exit 0
fi
exec /usr/bin/stat "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(fakeBin, 'id'),
      `#!/bin/sh
if [ "$1" = "-u" ] && [ "$2" = "consoleowner" ]; then
  echo ${fakeConsoleUid}
  exit 0
fi
if [ "$1" = "-u" ] && [ -z "$2" ] && [ -n "\${FAKE_ID_UID:-}" ]; then
  echo "$FAKE_ID_UID"
  exit 0
fi
if [ "$1" = "-un" ] && [ -n "\${FAKE_ID_USER:-}" ]; then
  echo "$FAKE_ID_USER"
  exit 0
fi
exec /usr/bin/id "$@"
`,
      { mode: 0o755 },
    );
    const shEnv = { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` };

    // 1. End-to-end phase-a-runner.sh as non-root caller with unrelated /dev/console user.
    const daemonLabel = `gui/${callerUid}/imcodes.daemon`;
    const launchStateFile = join(root, 'launchctl-state.txt');
    const launchLogFile = join(root, 'launchctl-log.txt');
    const fakeLaunchctl = createFakeLaunchctl(root, launchStateFile, launchLogFile, {
      [daemonLabel]: { loaded: true, active: true, plist: '' },
    });
    const isoMac = join(root, 'iso-mac-console');
    const homeMac = join(root, 'home-mac-console');
    const macPlistDir = join(homeMac, 'Library', 'LaunchAgents');
    mkdirSync(macPlistDir, { recursive: true });
    writeFileSync(
      join(macPlistDir, 'imcodes.daemon.plist'),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>imcodes.daemon</string></dict></plist>\n',
    );
    const runnerEnv = {
      ...shEnv,
      IMCODES_LAUNCHCTL_BIN: fakeLaunchctl,
      SUDO_USER: 'consoleowner',
      DOAS_USER: 'consoleowner',
      PKEXEC_UID: String(fakeConsoleUid),
    };
    execFileSync(
      macRunner,
      ['--isolated-root', isoMac, '--home', homeMac, '--confirm-fda-switch', '--force-takeover', '--apply-services'],
      { env: runnerEnv, encoding: 'utf8' },
    );
    execFileSync(
      macRunner,
      ['--isolated-root', isoMac, '--home', homeMac, '--rollback'],
      { env: runnerEnv, encoding: 'utf8' },
    );
    const log = readFileSync(launchLogFile, 'utf8');
    expect(log).toContain(`bootout ${daemonLabel}`);
    expect(log).not.toContain(`gui/${fakeConsoleUid}/imcodes.daemon`);

    // 2. Direct unit matrix for resolve_target_unix_user extracted from the generated runner.
    const runnerSrc = readFileSync(macRunner, 'utf8');
    const fnMatch = runnerSrc.match(/resolve_target_unix_user\(\) \{[\s\S]*?\n\}/);
    expect(fnMatch).not.toBeNull();
    const probe = (vars: Record<string, string>) => execFileSync(
      '/bin/sh',
      ['-c', `${fnMatch![0]}\nresolve_target_unix_user`],
      { env: { ...shEnv, PLATFORM: 'darwin', ...vars }, encoding: 'utf8' },
    ).trim();

    const rootOwnedHome = join(root, 'root-owned-home');
    mkdirSync(rootOwnedHome, { recursive: true });
    // Root with SUDO_USER still targets SUDO_USER.
    expect(probe({
      FAKE_ID_UID: '0',
      SUDO_USER: 'sudouser',
      EFF_HOME: rootOwnedHome,
      FAKE_STAT_HOME: rootOwnedHome,
      FAKE_STAT_HOME_OWNER: 'root',
    })).toBe('sudouser');
    // Root without SUDO_USER and root-owned EFF_HOME falls back to /dev/console.
    expect(probe({
      FAKE_ID_UID: '0',
      SUDO_USER: '',
      DOAS_USER: '',
      PKEXEC_UID: '',
      EFF_HOME: rootOwnedHome,
      FAKE_STAT_HOME: rootOwnedHome,
      FAKE_STAT_HOME_OWNER: 'root',
    })).toBe('consoleowner');
    // Non-root caller with self-owned EFF_HOME and inherited SUDO_USER/DOAS_USER/PKEXEC_UID targets itself, never desktop user.
    const selfOwnedHome = join(root, 'self-owned-home');
    mkdirSync(selfOwnedHome, { recursive: true });
    expect(probe({
      FAKE_ID_UID: '550',
      FAKE_ID_USER: 'ci-runner',
      SUDO_USER: 'consoleowner',
      DOAS_USER: 'consoleowner',
      PKEXEC_UID: String(fakeConsoleUid),
      EFF_HOME: selfOwnedHome,
      FAKE_STAT_HOME: selfOwnedHome,
      FAKE_STAT_HOME_OWNER: 'ci-runner',
    })).toBe('ci-runner');
    // Non-root caller with missing EFF_HOME and inherited SUDO_USER still targets itself, never /dev/console.
    expect(probe({
      FAKE_ID_UID: '550',
      FAKE_ID_USER: 'ci-runner',
      SUDO_USER: 'consoleowner',
      DOAS_USER: 'consoleowner',
      PKEXEC_UID: String(fakeConsoleUid),
      EFF_HOME: join(root, 'does-not-exist'),
    })).toBe('ci-runner');
    // Existing EFF_HOME owned by UNKNOWN falls through to non-root caller, not UNKNOWN or SUDO_USER.
    expect(probe({
      FAKE_ID_UID: '550',
      FAKE_ID_USER: 'ci-runner',
      SUDO_USER: 'consoleowner',
      DOAS_USER: 'consoleowner',
      PKEXEC_UID: String(fakeConsoleUid),
      EFF_HOME: rootOwnedHome,
      FAKE_STAT_HOME: rootOwnedHome,
      FAKE_STAT_HOME_OWNER: 'UNKNOWN',
    })).toBe('ci-runner');
  }, 60_000);

  it('rejects POSIX ancestor/leaf symlink cycles and ..-after-symlink escapes cleanly without hanging on Linux and macOS runners (F6-R3)', async () => {
    const root = makeTempDir('imcodes-f6-r3-');
    const linuxRt = createFakeRuntimeDir(root, 'linux', '0.9.5');
    const linuxBuild = await buildLinuxInstallers({
      arch: 'x64',
      version: '0.9.5',
      runtimeDir: linuxRt,
      nodeExe: join(linuxRt, 'bin', 'node'),
      outDir: join(root, 'out-lin'),
      skipDeb: true,
    });
    const macRt = createFakeRuntimeDir(root, 'darwin', '0.9.5');
    const macStage = await buildMacosInstaller({
      arch: 'arm64',
      version: '0.9.5',
      runtimeDir: macRt,
      nodeExe: join(macRt, 'bin', 'node'),
      outDir: join(root, 'out-mac'),
      stageDir: join(root, 'mac-f6-stage'),
      emitStageOnly: true,
    });

    const runners = [
      { platform: 'linux', runner: linuxBuild.shPath },
      { platform: 'darwin', runner: join(macStage.scriptsDir, 'phase-a-runner.sh') },
    ] as const;

    for (const { platform, runner } of runners) {
      const iso = join(root, `iso-${platform}`);
      const callerHome = join(root, `caller-home-${platform}`);
      const callerSub = join(callerHome, 'sub');
      const realHome = join(iso, 'real-home');
      mkdirSync(realHome, { recursive: true });
      mkdirSync(callerSub, { recursive: true });

      // Leaf cycle: leaf-a <-> leaf-b
      symlinkSync(join(iso, 'leaf-b'), join(iso, 'leaf-a'));
      symlinkSync(join(iso, 'leaf-a'), join(iso, 'leaf-b'));

      // Ancestor suffix cycle (R3 counterexample): anc-a -> anc-b/child, anc-b -> anc-a/child
      symlinkSync(join('anc-b', 'child'), join(iso, 'anc-a'));
      symlinkSync(join('anc-a', 'child'), join(iso, 'anc-b'));

      // Multi-hop relative ancestor cycle: dir1/hop2 -> ../hop1/child, hop1 -> dir1/hop2
      mkdirSync(join(iso, 'dir1'), { recursive: true });
      symlinkSync(join('dir1', 'hop2'), join(iso, 'hop1'));
      symlinkSync(join('..', 'hop1', 'child'), join(iso, 'dir1', 'hop2'));

      // `..` after symlink escaping into protected real home subdir (lexically looks like <iso>/.imcodes)
      symlinkSync(callerSub, join(iso, 'sym-real'));

      // Bounded intra-isolated symlink chain positive control
      symlinkSync('real-home', join(iso, 'link-2'));
      symlinkSync('link-2', join(iso, 'link-1'));

      const negativeCases = [
        { label: `${platform}:leaf-cycle`, homeArg: join(iso, 'leaf-a'), expectMsg: /symlink loop/i },
        { label: `${platform}:ancestor-suffix-cycle`, homeArg: join(iso, 'anc-a'), expectMsg: /symlink loop/i },
        { label: `${platform}:ancestor-suffix-nested`, homeArg: join(iso, 'anc-a', 'nested'), expectMsg: /symlink loop/i },
        { label: `${platform}:multihop-rel-cycle`, homeArg: join(iso, 'hop1'), expectMsg: /symlink loop/i },
        {
          label: `${platform}:dotdot-after-symlink-escape`,
          homeArg: `${join(iso, 'sym-real')}/../.imcodes`,
          expectMsg: /real home subdir|unsafe isolated target/i,
        },
      ];

      for (const tc of negativeCases) {
        const started = Date.now();
        const res = spawnSync(
          runner,
          ['--isolated-root', iso, '--home', tc.homeArg, '--no-service-control', '--dry-run'],
          {
            encoding: 'utf8',
            timeout: 5000,
            env: { ...process.env, HOME: callerHome },
          },
        );
        const elapsedMs = Date.now() - started;
        expect(res.signal, tc.label).toBeNull();
        expect(res.status, tc.label).not.toBe(0);
        expect(elapsedMs, tc.label).toBeLessThan(4000);
        expect(res.stderr, tc.label).toMatch(tc.expectMsg);
        expect(existsSync(join(iso, 'rollback-snapshots')), tc.label).toBe(false);
        expect(existsSync(join(iso, 'daemon-runtime')), tc.label).toBe(false);
      }

      const posRes = spawnSync(
        runner,
        ['--isolated-root', iso, '--home', join(iso, 'link-1'), '--no-service-control', '--dry-run'],
        {
          encoding: 'utf8',
          timeout: 15_000,
          env: { ...process.env, HOME: callerHome },
        },
      );
      expect(posRes.signal, `${platform}:positive-bounded-chain`).toBeNull();
      expect(posRes.status, `${platform}:positive-bounded-chain:${posRes.stderr}`).toBe(0);
    }
  }, 30_000);

  it('stages and builds Linux/macOS/Windows installers cleanly from --runtime-archive (tar.gz and zip)', async () => {
    const root = makeTempDir('imcodes-runtime-archive-');

    // Linux tar.gz -> stageDaemonRuntimePayload + buildLinuxInstallers
    const linuxRtDir = createFakeRuntimeDir(root, 'linux', '0.9.5');
    const linuxArchive = join(root, 'daemon-runtime-linux-x64.tar.gz');
    createArchiveFromDir(linuxRtDir, linuxArchive, 'tar.gz');
    const stagedLinux = stageDaemonRuntimePayload({
      runtimeArchive: linuxArchive,
      target: 'linux-x64',
      destReleaseDir: join(root, 'staged-linux'),
    });
    expect(existsSync(join(stagedLinux, 'bin', 'node'))).toBe(true);
    expect(existsSync(join(stagedLinux, 'package', 'dist', 'src', 'index.js'))).toBe(true);

    const linuxBuilt = await buildLinuxInstallers({
      arch: 'x64',
      version: '0.9.5',
      runtimeArchive: linuxArchive,
      outDir: join(root, 'out-linux-archive'),
      skipDeb: true,
    });
    expect(existsSync(linuxBuilt.shPath)).toBe(true);

    // macOS tar.gz -> buildMacosInstaller
    const macRtDir = createFakeRuntimeDir(root, 'darwin', '0.9.5');
    const macArchive = join(root, 'daemon-runtime-darwin-arm64.tar.gz');
    createArchiveFromDir(macRtDir, macArchive, 'tar.gz');
    const macBuilt = await buildMacosInstaller({
      arch: 'arm64',
      version: '0.9.5',
      runtimeArchive: macArchive,
      stageDir: join(root, 'mac-archive-stage'),
      emitStageOnly: true,
    });
    expect(existsSync(join(
      macBuilt.stageDir,
      'runtime-root',
      'Library',
      'Application Support',
      'imcodes',
      'daemon-runtime',
      'releases',
      '0.9.5',
      'bin',
      'node',
    ))).toBe(true);

    // Windows zip -> stageDaemonRuntimePayload + buildWindowsInstaller
    const winRtDir = createFakeRuntimeDir(root, 'win32', '0.9.5');
    const winArchive = join(root, 'daemon-runtime-win32-x64.zip');
    createArchiveFromDir(winRtDir, winArchive, 'zip');
    const winWorkDir = join(root, 'work-win-archive');
    await buildWindowsInstaller({
      version: '0.9.5',
      runtimeArchive: winArchive,
      outDir: join(root, 'out-win-archive'),
      workDir: winWorkDir,
      keepWorkDir: true,
    });
    expect(existsSync(join(winWorkDir, 'stage', 'daemon-runtime', 'node.exe'))).toBe(true);

    // Malformed archive missing expected target binary must fail loudly with diagnostic context
    const emptyArchiveSrc = join(root, 'empty-runtime');
    mkdirSync(join(emptyArchiveSrc, 'package'), { recursive: true });
    writeFileSync(join(emptyArchiveSrc, 'package', 'package.json'), '{}');
    const badArchive = join(root, 'bad-linux.tar.gz');
    createArchiveFromDir(emptyArchiveSrc, badArchive, 'tar.gz');
    expect(() => stageDaemonRuntimePayload({
      runtimeArchive: badArchive,
      target: 'linux-x64',
      destReleaseDir: join(root, 'staged-bad'),
    })).toThrow(/daemon-runtime archive missing bin\/node/);
  });

  it('validates Windows signing config fail-closed across options, CLI flags, and env', () => {
    const thumbprint = '63163EEE65A565328BEDACCB0981C1DE6883FD8C';
    const sha256Upper = 'ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789';
    const sha256Lower = sha256Upper.toLowerCase();

    const prevThumbprint = process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT;
    const prevSha256 = process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256;
    const prevTimestampUrl = process.env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL;
    try {
      delete process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT;
      delete process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256;
      delete process.env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL;

      expect(resolveWindowsSigningConfig({})).toBeNull();

      const cliParsed = parseCliArgs([
        '--signing-thumbprint',
        ` ${thumbprint} `,
        '--expected-signer-sha256',
        ` ${sha256Upper} `,
        '--timestamp-url',
        ' http://timestamp.example.test ',
      ]);
      expect(resolveWindowsSigningConfig(cliParsed)).toEqual({
        mode: 'pfx',
        thumbprint,
        expectedSha256: sha256Lower,
        timestampUrl: 'http://timestamp.example.test',
      });

      expect(() =>
        resolveWindowsSigningConfig({ signingThumbprint: thumbprint }),
      ).toThrow(/IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT and IMCODES_WINDOWS_SIGNING_CERT_SHA256/);
      expect(() =>
        resolveWindowsSigningConfig({ expectedSignerSha256: sha256Upper }),
      ).toThrow(/IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT and IMCODES_WINDOWS_SIGNING_CERT_SHA256/);
      expect(() =>
        resolveWindowsSigningConfig({
          signingThumbprint: 'not-a-thumbprint',
          expectedSignerSha256: sha256Upper,
        }),
      ).toThrow(/40-char(?:acter)? SHA-1 hex/);
      expect(() =>
        resolveWindowsSigningConfig({
          signingThumbprint: thumbprint,
          expectedSignerSha256: 'not-a-sha256',
        }),
      ).toThrow(/64-char(?:acter)? SHA-256 hex/);
    } finally {
      if (prevThumbprint === undefined) delete process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT;
      else process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT = prevThumbprint;
      if (prevSha256 === undefined) delete process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256;
      else process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256 = prevSha256;
      if (prevTimestampUrl === undefined) delete process.env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL;
      else process.env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL = prevTimestampUrl;
    }
  });

  it.runIf(process.platform !== 'win32')(
    'passes -ExpectedSignerSha256 and -TimestampUrl in -Mode Sign, verifies, fails closed when missing, and keeps unsigned builds clean',
    async () => {
      const root = makeTempDir();
      const runtimeDir = createFakeRuntimeDir(root, 'win32', '0.9.5');
      const shimDir = join(root, 'bin');
      mkdirSync(shimDir, { recursive: true });
      const logPath = join(root, 'ps-calls.jsonl');

      const fakeIscc = join(shimDir, 'ISCC.exe');
      writeFileSync(
        fakeIscc,
        `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const outArg = process.argv.find((a) => a.startsWith('/O'));
if (!outArg) process.exit(2);
const outDir = outArg.slice(2);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'imcodes-desktop-0.9.5-win32-x64.exe'), 'MZ-compiled');
`,
      );
      chmodSync(fakeIscc, 0o755);

      const fakePs = join(shimDir, 'powershell.exe');
      writeFileSync(
        fakePs,
        `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const logFile = process.env.TEST_PS_LOG;
if (logFile) appendFileSync(logFile, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv.includes('-PrintSignerSha256') && process.env.TEST_PS_OMIT_SIGNER_SHA256 !== '1') {
  const idx = process.argv.indexOf('-ExpectedSignerSha256');
  const fallback = idx >= 0 ? process.argv[idx + 1] : '';
  const sha = process.env.TEST_PS_SIGNER_SHA256 || fallback;
  if (sha) process.stdout.write('IMCODES_ACTUAL_SIGNER_SHA256=' + sha + '\\n');
}
`,
      );
      chmodSync(fakePs, 0o755);

      const prevPath = process.env.PATH;
      const prevPsLog = process.env.TEST_PS_LOG;
      const prevPsSha = process.env.TEST_PS_SIGNER_SHA256;
      const prevPsOmit = process.env.TEST_PS_OMIT_SIGNER_SHA256;
      const prevThumb = process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT;
      const prevSha = process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256;
      const prevTs = process.env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL;

      const thumbprint = '63163EEE65A565328BEDACCB0981C1DE6883FD8C';
      const sha256Upper = 'FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210';
      const sha256Lower = sha256Upper.toLowerCase();

      try {
        process.env.PATH = `${shimDir}:${prevPath ?? ''}`;
        process.env.TEST_PS_LOG = logPath;
        delete process.env.TEST_PS_SIGNER_SHA256;
        delete process.env.TEST_PS_OMIT_SIGNER_SHA256;

        // 1. Signed build via env vars passes -ExpectedSignerSha256 and -TimestampUrl in -Mode Sign + Verify (-PrintSignerSha256)
        process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT = ` ${thumbprint} `;
        process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256 = ` ${sha256Upper} `;
        delete process.env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL;

        const signedRes = await buildWindowsInstaller({
          version: '0.9.5',
          runtimeDir,
          outDir: join(root, 'out-signed'),
          isccPath: fakeIscc,
        });
        expect(signedRes.signed).toBe(true);
        const signedManifest = JSON.parse(readFileSync(`${signedRes.exePath}.manifest.json`, 'utf8'));
        expect(signedManifest.signed).toBe(true);
        expect(signedManifest.artifact.authenticodeSignerSha256).toBe(sha256Lower);
        expect(signedManifest.artifact.authenticodeSignerIdentity).toBeUndefined();

        const psCalls = readFileSync(logPath, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as string[]);
        expect(psCalls).toHaveLength(2);
        expect(psCalls[0]).toEqual([
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(__dirname, '..', '..', 'scripts', 'windows-sign-release-artifact.ps1'),
          '-Mode',
          'Sign',
          '-ArtifactPath',
          signedRes.exePath,
          '-CodeSigningCertificateThumbprint',
          thumbprint,
          '-ExpectedSignerSha256',
          sha256Lower,
          '-TimestampUrl',
          'http://timestamp.digicert.com',
        ]);
        expect(psCalls[1]).toEqual([
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(__dirname, '..', '..', 'scripts', 'windows-sign-release-artifact.ps1'),
          '-Mode',
          'Verify',
          '-ArtifactPath',
          signedRes.exePath,
          '-ExpectedSignerSha256',
          sha256Lower,
          '-PrintSignerSha256',
        ]);

        // 2. Fail-closed when thumbprint is set without expected SHA-256 (must not call powershell.exe)
        writeFileSync(logPath, '');
        delete process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256;
        await expect(
          buildWindowsInstaller({
            version: '0.9.5',
            runtimeDir,
            outDir: join(root, 'out-missing-sha'),
            isccPath: fakeIscc,
          }),
        ).rejects.toThrow(/IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT and IMCODES_WINDOWS_SIGNING_CERT_SHA256/);
        expect(readFileSync(logPath, 'utf8')).toBe('');

        // 3. Unsigned build when neither thumbprint nor expected SHA-256 is configured
        delete process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT;
        const unsignedRes = await buildWindowsInstaller({
          version: '0.9.5',
          runtimeDir,
          outDir: join(root, 'out-unsigned'),
          isccPath: fakeIscc,
        });
        expect(unsignedRes.signed).toBe(false);
        expect(readFileSync(logPath, 'utf8')).toBe('');
        const unsignedManifest = JSON.parse(readFileSync(`${unsignedRes.exePath}.manifest.json`, 'utf8'));
        expect(unsignedManifest.signed).toBe(false);
        expect(unsignedManifest.artifact.authenticodeSignerSha256).toBeUndefined();
        expect(unsignedManifest.artifact.authenticodeSignerIdentity).toBeUndefined();

        // 4. Azure Artifact Signing mode passes Azure flags in Sign + Verify, captures final EXE leaf SHA-256 (distinct from probe), and records identity
        writeFileSync(logPath, '');
        const prevMode = process.env.IMCODES_WINDOWS_SIGNING_MODE;
        const prevDlib = process.env.IMCODES_AZURE_SIGNING_DLIB_PATH;
        const prevMeta = process.env.IMCODES_AZURE_SIGNING_METADATA_PATH;
        const prevCid = process.env.AZURE_CLIENT_ID;
        const prevTid = process.env.AZURE_TENANT_ID;
        const prevSec = process.env.AZURE_CLIENT_SECRET;
        const probeLeaf = '1'.repeat(64);
        const finalExeLeaf = '2'.repeat(64);
        try {
          process.env.IMCODES_WINDOWS_SIGNING_MODE = 'azure';
          process.env.IMCODES_AZURE_SIGNING_DLIB_PATH = 'C:\\tools\\Azure.CodeSigning.Dlib.dll';
          process.env.IMCODES_AZURE_SIGNING_METADATA_PATH = 'C:\\temp\\metadata.json';
          process.env.AZURE_CLIENT_ID = 'cid';
          process.env.AZURE_TENANT_ID = 'tid';
          process.env.AZURE_CLIENT_SECRET = 'secret';
          process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256 = probeLeaf;
          process.env.TEST_PS_SIGNER_SHA256 = finalExeLeaf;
          const azureRes = await buildWindowsInstaller({
            version: '0.9.5',
            runtimeDir,
            outDir: join(root, 'out-azure'),
            isccPath: fakeIscc,
          });
          expect(azureRes.signed).toBe(true);
          const azureCalls = readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as string[]);
          expect(azureCalls).toHaveLength(2);
          expect(azureCalls[0]).toContain('azure');
          expect(azureCalls[0]).toContain('-AzureDlibPath');
          expect(azureCalls[0]).toContain('http://timestamp.acs.microsoft.com');
          expect(azureCalls[1]).toContain('Verify');
          expect(azureCalls[1]).toContain('azure:e4fb3774-a811-4ea7-a5ff-e64fa131fd69');
          expect(azureCalls[1]).toContain('-PrintSignerSha256');
          const azureManifest = JSON.parse(readFileSync(`${azureRes.exePath}.manifest.json`, 'utf8'));
          expect(azureManifest.signed).toBe(true);
          expect(azureManifest.artifact.authenticodeSignerSha256).toBe(finalExeLeaf);
          expect(azureManifest.artifact.authenticodeSignerSha256).not.toBe(probeLeaf);
          expect(azureManifest.artifact.authenticodeSignerIdentity).toBe('azure:e4fb3774-a811-4ea7-a5ff-e64fa131fd69');

          // 5. Fail closed if Verify succeeds without emitting IMCODES_ACTUAL_SIGNER_SHA256 (never emit signed manifest without leaf pin)
          process.env.TEST_PS_OMIT_SIGNER_SHA256 = '1';
          const failOutDir = join(root, 'out-azure-missing-leaf');
          await expect(
            buildWindowsInstaller({
              version: '0.9.5',
              runtimeDir,
              outDir: failOutDir,
              isccPath: fakeIscc,
            }),
          ).rejects.toThrow(/IMCODES_ACTUAL_SIGNER_SHA256/);
          expect(existsSync(join(failOutDir, 'imcodes-desktop-0.9.5-win32-x64.exe.manifest.json'))).toBe(false);
        } finally {
          if (prevMode === undefined) delete process.env.IMCODES_WINDOWS_SIGNING_MODE;
          else process.env.IMCODES_WINDOWS_SIGNING_MODE = prevMode;
          if (prevDlib === undefined) delete process.env.IMCODES_AZURE_SIGNING_DLIB_PATH;
          else process.env.IMCODES_AZURE_SIGNING_DLIB_PATH = prevDlib;
          if (prevMeta === undefined) delete process.env.IMCODES_AZURE_SIGNING_METADATA_PATH;
          else process.env.IMCODES_AZURE_SIGNING_METADATA_PATH = prevMeta;
          if (prevCid === undefined) delete process.env.AZURE_CLIENT_ID;
          else process.env.AZURE_CLIENT_ID = prevCid;
          if (prevTid === undefined) delete process.env.AZURE_TENANT_ID;
          else process.env.AZURE_TENANT_ID = prevTid;
          if (prevSec === undefined) delete process.env.AZURE_CLIENT_SECRET;
          else process.env.AZURE_CLIENT_SECRET = prevSec;
        }
      } finally {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
        if (prevPsLog === undefined) delete process.env.TEST_PS_LOG;
        else process.env.TEST_PS_LOG = prevPsLog;
        if (prevPsSha === undefined) delete process.env.TEST_PS_SIGNER_SHA256;
        else process.env.TEST_PS_SIGNER_SHA256 = prevPsSha;
        if (prevPsOmit === undefined) delete process.env.TEST_PS_OMIT_SIGNER_SHA256;
        else process.env.TEST_PS_OMIT_SIGNER_SHA256 = prevPsOmit;
        if (prevThumb === undefined) delete process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT;
        else process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT = prevThumb;
        if (prevSha === undefined) delete process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256;
        else process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256 = prevSha;
        if (prevTs === undefined) delete process.env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL;
        else process.env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL = prevTs;
      }
    },
  );

  it('wires Azure Artifact Signing setup before build-windows-installer in CI workflows', () => {
    for (const rel of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const yamlText = readFileSync(join(__dirname, '..', '..', rel), 'utf8');
      const setupIdx = yamlText.indexOf('uses: ./.github/actions/setup-azure-artifact-signing');
      const accountIdx = yamlText.indexOf('AZURE_ARTIFACT_SIGNING_ACCOUNT');
      const buildIdx = yamlText.indexOf('build-windows-installer.mjs');
      const cleanupIdx = yamlText.indexOf('uses: ./.github/actions/cleanup-azure-artifact-signing');
      expect(setupIdx, `${rel} missing setup-azure-artifact-signing`).toBeGreaterThan(-1);
      expect(accountIdx, `${rel} missing AZURE_ARTIFACT_SIGNING_ACCOUNT`).toBeGreaterThan(-1);
      expect(buildIdx, `${rel} missing build-windows-installer.mjs`).toBeGreaterThan(setupIdx);
      expect(cleanupIdx, `${rel} missing cleanup-azure-artifact-signing`).toBeGreaterThan(buildIdx);
    }
  });

  it('stages Linux remote-desktop and computer-use sidecars under linux-<arch> without double-nesting and wires .deb tmux/prerm/postrm', async () => {
    const root = makeTempDir();
    const runtimeDir = createFakeRuntimeDir(root, 'linux', '0.9.5');
    const fakeNodeExe = join(root, 'imcodes-node-linux');
    writeFileSync(fakeNodeExe, '#!/bin/sh\necho node-exe\n', { mode: 0o755 });

    // Simulate CI passing leaf .../linux-x64 sidecar directories
    const rdLeafDir = join(root, 'rd-src', 'linux-x64');
    const cuLeafDir = join(root, 'cu-src', 'linux-x64');
    mkdirSync(rdLeafDir, { recursive: true });
    mkdirSync(cuLeafDir, { recursive: true });
    writeFileSync(join(rdLeafDir, 'imcodes-linux-remote-desktop-worker'), '#!/bin/sh\necho rd\n', { mode: 0o755 });
    writeFileSync(join(cuLeafDir, 'open-computer-use'), '#!/bin/sh\necho cu\n', { mode: 0o755 });

    const outDir = join(root, 'out-leaf');
    const res = await buildLinuxInstallers({
      arch: 'x64',
      version: '0.9.5',
      runtimeDir,
      nodeExe: fakeNodeExe,
      remoteDesktopDir: rdLeafDir,
      computerUseDir: cuLeafDir,
      outDir,
      skipDeb: !HAS_DPKG_DEB,
    });

    const isoRoot = join(root, 'iso-leaf');
    const isoHome = join(root, 'home-leaf');
    mkdirSync(isoHome, { recursive: true });
    execFileSync(
      res.shPath,
      ['--isolated-root', isoRoot, '--home', isoHome, '--no-service-control'],
      { encoding: 'utf8' },
    );
    expect(existsSync(join(isoRoot, 'controlled-node', 'remote-desktop-worker', 'linux-x64', 'imcodes-linux-remote-desktop-worker'))).toBe(true);
    expect(existsSync(join(isoRoot, 'controlled-node', 'computer-use-helper', 'linux-x64', 'open-computer-use'))).toBe(true);
    expect(existsSync(join(isoRoot, 'controlled-node', 'remote-desktop-worker', 'imcodes-linux-remote-desktop-worker'))).toBe(false);
    expect(existsSync(join(isoRoot, 'controlled-node', 'remote-desktop-worker', 'linux-x64', 'linux-x64'))).toBe(false);

    // Also verify passing parent sidecar dir produces identical non-nested layout
    const outParent = join(root, 'out-parent');
    const resParent = await buildLinuxInstallers({
      arch: 'x64',
      version: '0.9.6',
      runtimeDir,
      nodeExe: fakeNodeExe,
      remoteDesktopDir: join(root, 'rd-src'),
      computerUseDir: join(root, 'cu-src'),
      outDir: outParent,
      skipDeb: true,
    });
    const isoParent = join(root, 'iso-parent');
    const homeParent = join(root, 'home-parent');
    mkdirSync(homeParent, { recursive: true });
    execFileSync(
      resParent.shPath,
      ['--isolated-root', isoParent, '--home', homeParent, '--no-service-control'],
      { encoding: 'utf8' },
    );
    expect(existsSync(join(isoParent, 'controlled-node', 'remote-desktop-worker', 'linux-x64', 'imcodes-linux-remote-desktop-worker'))).toBe(true);
    expect(existsSync(join(isoParent, 'controlled-node', 'remote-desktop-worker', 'linux-x64', 'linux-x64'))).toBe(false);

    if (HAS_DPKG_DEB) {
      const debInfo = execFileSync('dpkg-deb', ['--info', res.debPath], { encoding: 'utf8' });
      expect(debInfo).toContain('Depends: systemd | bash, coreutils, tmux');
      const debContents = execFileSync('dpkg-deb', ['--contents', res.debPath], { encoding: 'utf8' });
      expect(debContents).toContain('./var/lib/imcodes-node/remote-desktop-worker/linux-x64/imcodes-linux-remote-desktop-worker');
      expect(debContents).toContain('./var/lib/imcodes-node/computer-use-helper/linux-x64/open-computer-use');
      const ctrlDir = join(root, 'deb-ctrl');
      execFileSync('dpkg-deb', ['--control', res.debPath, ctrlDir], { encoding: 'utf8' });
      expect(readFileSync(join(ctrlDir, 'preinst'), 'utf8')).toContain('--phase preinst');
      expect(readFileSync(join(ctrlDir, 'postinst'), 'utf8')).toContain('--phase postinst');
      expect(readFileSync(join(ctrlDir, 'prerm'), 'utf8')).toContain('--phase prerm-remove');
      expect(readFileSync(join(ctrlDir, 'postrm'), 'utf8')).toContain('/opt/imcodes/daemon-runtime/current');
      expect(readFileSync(join(ctrlDir, 'postrm'), 'utf8')).toContain('/usr/local/bin/imcodes');
    }
  });

  it('handles .deb clean scenario across preinstall->postinstall, systemd/bus-free run_systemctl_user, upgrade restart & prerm-remove', () => {
    const root = makeTempDir();
    const runnerPath = join(root, 'phase-a-runner.sh');
    const runnerText = renderPosixPhaseARunnerScript({
      platform: 'linux',
      version: '0.9.5',
      cliWrapperContent: '#!/bin/sh\necho imcodes-wrapper\n',
      minVersion: '0.9.0',
    });
    writeFileSync(runnerPath, runnerText, { mode: 0o755 });

    // POSIX sh syntax check
    execFileSync('/bin/sh', ['-n', runnerPath], { encoding: 'utf8' });

    // Test 1: .deb clean install sequence where preinstall sees absent node service before dpkg unpacks it,
    // and postinstall sees pre-unpacked node service file on disk yet still reports scenario=clean.
    const debIso = join(root, 'deb-iso');
    const debHome = join(root, 'deb-home');
    const payloadV1 = join(root, 'payload-v1');
    const rtV1 = join(payloadV1, 'daemon-runtime');
    mkdirSync(join(rtV1, 'bin'), { recursive: true });
    mkdirSync(join(rtV1, 'package', 'dist', 'src'), { recursive: true });
    writeFileSync(join(rtV1, 'bin', 'node'), '#!/bin/sh\necho 0.9.5\n', { mode: 0o755 });
    writeFileSync(join(rtV1, 'package', 'package.json'), '{"name":"imcodes","version":"0.9.5"}');
    writeFileSync(join(rtV1, 'package', 'dist', 'src', 'index.js'), '');
    mkdirSync(join(debHome), { recursive: true });

    execFileSync(
      '/bin/sh',
      [
        runnerPath,
        '--phase', 'preinst',
        '--isolated-root', debIso,
        '--home', debHome,
        '--payload', payloadV1,
        '--no-service-control',
      ],
      { encoding: 'utf8' },
    );
    expect(readFileSync(join(debIso, 'rollback-snapshot', 'snapshot.env'), 'utf8')).toContain('NODE_SVC_KIND=absent');

    // Simulate dpkg unpacking imcodes-node.service onto disk between preinst and postinst
    mkdirSync(join(debIso, 'controlled-node'), { recursive: true });
    writeFileSync(join(debIso, 'controlled-node', 'imcodes-node'), '#!/bin/sh\necho node\n', { mode: 0o755 });
    const fakeNodeSvc = join(debIso, 'imcodes-node.service');
    writeFileSync(fakeNodeSvc, '[Unit]\nDescription=unpacked-by-deb\n');
    const preUnpackedRelease = join(debIso, 'daemon-runtime', 'releases', '0.9.5');
    mkdirSync(join(preUnpackedRelease, 'bin'), { recursive: true });
    mkdirSync(join(preUnpackedRelease, 'package', 'dist', 'src'), { recursive: true });
    writeFileSync(join(preUnpackedRelease, 'bin', 'node'), '#!/bin/sh\necho 0.9.5\n', { mode: 0o755 });
    writeFileSync(join(preUnpackedRelease, 'package', 'package.json'), '{"name":"imcodes","version":"0.9.5"}');
    writeFileSync(join(preUnpackedRelease, 'package', 'dist', 'src', 'index.js'), '');

    const postOut = execFileSync(
      '/bin/sh',
      [
        runnerPath,
        '--phase', 'postinst',
        '--isolated-root', debIso,
        '--home', debHome,
        '--node-service', fakeNodeSvc,
        '--no-service-control',
      ],
      { encoding: 'utf8' },
    );
    expect(postOut).toContain('INSTALL_OK scenario=clean');
    expect(existsSync(join(debHome, '.imcodes'))).toBe(true);
    expect(existsSync(join(debHome, '.config', 'systemd', 'user', 'imcodes.service'))).toBe(true);

    // Test 2: Exercise run_systemctl_user root->runuser fallback (when /run/user/$uid/bus is missing)
    // and ensure `shift 3` preserves exact `--user` args instead of leaking helper args.
    const upgRoot = join(root, 'upg');
    const fakeBin = join(upgRoot, 'bin');
    const logFile = join(upgRoot, 'svc.log');
    const homeDir = join(upgRoot, 'home');
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(join(homeDir, '.imcodes'), { recursive: true });

    const sysctlMock = join(fakeBin, 'systemctl');
    writeFileSync(
      sysctlMock,
      `#!/bin/sh
echo "SYSTEMCTL $*" >> "${logFile}"
exit 0
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(fakeBin, 'runuser'),
      `#!/bin/sh
echo "RUNUSER $*" >> "${logFile}"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
exec "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(fakeBin, 'id'),
      `#!/bin/sh
if [ "$1" = "-u" ] && [ "$#" -eq 1 ]; then echo "0"; exit 0; fi
if [ "$1" = "-u" ] && [ "$#" -eq 2 ]; then echo "59999"; exit 0; fi
exec /usr/bin/id "$@"
`,
      { mode: 0o755 },
    );

    const testEnv = {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      IMCODES_SYSTEMCTL_BIN: sysctlMock,
      SUDO_USER: 'tester',
    };

    execFileSync('/bin/sh', ['-c', `
      set -eu
      HELPER_FILE="${join(upgRoot, 'helper.sh')}"
      sed -n '/^resolve_target_unix_user() {/,/^}/p; /^run_systemctl_user() {/,/^}/p' "${runnerPath}" > "$HELPER_FILE"
      ISOLATED_ROOT=""
      TARGET_USER="tester"
      EFF_HOME="${homeDir}"
      . "$HELPER_FILE"
      run_systemctl_user daemon-reload
      run_systemctl_user enable imcodes.service
    `], { env: testEnv, encoding: 'utf8' });

    const runLog = readFileSync(logFile, 'utf8');
    expect(runLog).toContain('RUNUSER -u tester -- sh -c');
    expect(runLog).toContain('SYSTEMCTL --user daemon-reload');
    expect(runLog).toContain('SYSTEMCTL --user enable imcodes.service');
    const systemctlLines = runLog.split('\n').filter((line) => line.startsWith('SYSTEMCTL '));
    expect(systemctlLines).toEqual([
      'SYSTEMCTL --user daemon-reload',
      'SYSTEMCTL --user enable imcodes.service',
    ]);

    // Verify runner script includes persisted user service stop/restart, linger, prerm-remove, and rollback ownership repair
    expect(runnerText).toContain('USER_SVC_STOPPED_BY_INSTALLER=1');
    expect(runnerText).toContain('prerm-remove');
    expect(runnerText).toContain('loginctl enable-linger');
    expect(runnerText).toContain('shift 3');
    expect(runnerText).toContain('\\( -user 0 -o -group 0 \\)');

    // Verify refresh_node_staged_receipt updates stale stagedReceipt hashes after package replacement
    // while leaving unrelated/un-receipted journals untouched
    const receiptRoot = join(root, 'receipt-refresh');
    const recNodeRoot = join(receiptRoot, 'node');
    const recCurBin = join(receiptRoot, 'current', 'bin');
    mkdirSync(recNodeRoot, { recursive: true });
    mkdirSync(recCurBin, { recursive: true });
    symlinkSync(process.execPath, join(recCurBin, 'node'));
    const recNodeExe = join(recNodeRoot, 'imcodes-node');
    writeFileSync(recNodeExe, 'upgraded-node-binary-v2\n', { mode: 0o755 });
    const recJournalPath = join(recNodeRoot, 'install-journal.json');
    writeFileSync(recJournalPath, JSON.stringify({
      version: 1,
      phase: 'service_healthy',
      updatedAt: 1000,
      installId: 'inst-1',
      nodeTokenHash: '0'.repeat(64),
      sourceExePath: recNodeExe,
      stagedExePath: recNodeExe,
      stagedReceipt: {
        path: recNodeExe,
        size: 10,
        sha256: 'a'.repeat(64),
        sourceIdentity: { size: 10, mtimeMs: 1, ctimeMs: 1 },
        stagedIdentity: { size: 10, mtimeMs: 1, ctimeMs: 1 },
      },
      serverId: 'srv-1',
      serviceName: 'imcodes-node.service',
      healthyAt: 1000,
    }));
    execFileSync('/bin/sh', ['-c', `
      set -eu
      HELPER_FILE="${join(receiptRoot, 'receipt-helper.sh')}"
      sed -n '/^refresh_node_staged_receipt() {/,/^}/p' "${runnerPath}" > "$HELPER_FILE"
      NODE_ROOT="${recNodeRoot}"
      CURRENT_LINK="${join(receiptRoot, 'current')}"
      . "$HELPER_FILE"
      refresh_node_staged_receipt
    `], { encoding: 'utf8' });
    const updatedJournal = JSON.parse(readFileSync(recJournalPath, 'utf8')) as {
      stagedReceipt: { path: string; size: number; sha256: string; stagedIdentity: { ino?: number } };
    };
    expect(updatedJournal.stagedReceipt.path).toBe(recNodeExe);
    expect(updatedJournal.stagedReceipt.size).toBe(Buffer.byteLength('upgraded-node-binary-v2\n'));
    expect(updatedJournal.stagedReceipt.sha256).toBe(sha256File(recNodeExe));
    expect(updatedJournal.stagedReceipt.stagedIdentity.ino).toBe(lstatSync(recNodeExe).ino);

    // Replacing the binary with identical bytes at a new inode (dpkg/cp upgrade) must also refresh stagedIdentity.ino
    writeFileSync(`${recNodeExe}.new`, 'upgraded-node-binary-v2\n', { mode: 0o755 });
    execFileSync('/bin/mv', ['-f', `${recNodeExe}.new`, recNodeExe]);
    const newIno = lstatSync(recNodeExe).ino;
    execFileSync('/bin/sh', ['-c', `
      set -eu
      HELPER_FILE="${join(receiptRoot, 'receipt-helper.sh')}"
      NODE_ROOT="${recNodeRoot}"
      CURRENT_LINK="${join(receiptRoot, 'current')}"
      . "$HELPER_FILE"
      refresh_node_staged_receipt
    `], { encoding: 'utf8' });
    const refreshedSameBytes = JSON.parse(readFileSync(recJournalPath, 'utf8')) as {
      stagedReceipt: { stagedIdentity: { ino?: number } };
    };
    expect(refreshedSameBytes.stagedReceipt.stagedIdentity.ino).toBe(newIno);
  });

  it('builds darwin-x64 installer stage with hostArchitectures=x86_64, stops/restarts running bundled daemon in partial_preserve, and injects PATH into imcodes.daemon.plist', async () => {
    const root = makeTempDir('imcodes-darwin-x64-');
    const macRt = createFakeRuntimeDir(root, 'darwin', '0.9.5');
    const stageRes = await buildMacosInstaller({
      arch: 'x64',
      version: '0.9.5',
      runtimeDir: macRt,
      stageDir: join(root, 'mac-x64-stage'),
      emitStageOnly: true,
    });
    const distXml = readFileSync(stageRes.distributionXmlPath, 'utf8');
    expect(distXml).toContain('hostArchitectures="x86_64"');
    expect(distXml).not.toContain('hostArchitectures="arm64"');

    // Verify phase-a-runner.sh parses single-line bundled LaunchAgent plist, stops live daemon,
    // writes PATH including /opt/homebrew/bin:/usr/local/bin into imcodes.daemon.plist, and restarts it via launchctl.
    const runner = join(stageRes.scriptsDir, 'phase-a-runner.sh');
    const iso = join(root, 'iso-x64');
    const home = join(root, 'home-x64');
    const plistDir = join(home, 'Library', 'LaunchAgents');
    const stateDir = join(home, '.imcodes');
    mkdirSync(plistDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(iso, 'daemon-runtime', 'current', 'bin'), { recursive: true });
    writeFileSync(join(iso, 'daemon-runtime', 'current', 'bin', 'node'), '#!/bin/sh\necho node\n', { mode: 0o755 });

    // Single-line LaunchAgent plist pointing to isolated bundled runtime
    const singleLinePlist =
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>imcodes.daemon</string><key>ProgramArguments</key><array><string>${iso}/daemon-runtime/current/bin/node</string><string>${iso}/daemon-runtime/current/package/dist/src/index.js</string></array></dict></plist>\n`;
    writeFileSync(join(plistDir, 'imcodes.daemon.plist'), singleLinePlist);

    const worker = await spawnWorkerNode();
    try {
      const startToken = readStartTokenForPid(worker.pid!);
      writeFileSync(join(stateDir, 'daemon.lock.json'), JSON.stringify({ pid: worker.pid, startToken }));
      const launchLog = join(root, 'launchctl-x64.log');
      const fakeLaunchctl = join(root, 'fake-launchctl.sh');
      writeFileSync(fakeLaunchctl, `#!/bin/sh\necho "$*" >> ${JSON.stringify(launchLog)}\nexit 0\n`, { mode: 0o755 });

      const env = { ...process.env, IMCODES_LAUNCHCTL_BIN: fakeLaunchctl };
      if (process.platform !== 'darwin') {
        const fakePs = join(root, 'fake-ps.sh');
        const lstart = startToken.replace(/^ps:/, '');
        writeFileSync(
          fakePs,
          `#!/bin/sh\necho "S ${lstart}"\n`,
          { mode: 0o755 },
        );
        // On non-darwin tests we only verify plist/ENV structure since runner's platform is darwin
      }
      if (process.platform === 'darwin') {
        const exited = new Promise<void>((resolve) => {
          if (worker.exitCode !== null || worker.signalCode !== null) {
            resolve();
            return;
          }
          worker.once('exit', () => resolve());
        });
        const preOut = execFileSync(
          runner,
          ['--phase', 'preinstall', '--isolated-root', iso, '--home', home, '--apply-services'],
          { env, encoding: 'utf8' },
        );
        expect(preOut).toBe('');
        await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
        expect(isPidAliveNode(worker.pid!)).toBe(false);

        const postOut = execFileSync(
          runner,
          ['--phase', 'postinstall', '--isolated-root', iso, '--home', home, '--apply-services'],
          { env, encoding: 'utf8' },
        );
        expect(postOut).toContain('INSTALL_OK scenario=partial_preserve');
        const writtenPlist = readFileSync(join(plistDir, 'imcodes.daemon.plist'), 'utf8');
        expect(writtenPlist).toContain('<key>PATH</key>');
        expect(writtenPlist).toContain('/opt/homebrew/bin:/usr/local/bin:');
        expect(writtenPlist).toContain('<key>StandardOutPath</key>');
        const logText = readFileSync(launchLog, 'utf8');
        expect(logText).toContain('bootout gui/');
        expect(logText).toContain('bootstrap gui/');
        expect(logText).toContain('kickstart -k gui/');
      } else {
        const dryOut = execFileSync(
          runner,
          ['--isolated-root', iso, '--home', home, '--check'],
          { encoding: 'utf8' },
        );
        expect(dryOut).toContain('PHASE_A_PLAN scenario=partial_preserve preserve_cli=0 preserve_autostart=0');
      }
      } finally {
        try {
          worker.kill('SIGKILL');
        } catch {}
      }
    });

  it('prevents Windows watchdog race, broken backslash escapes, silent PreInstall stalls, and worker manifest skew', () => {
    const ps1Text = renderWindowsPhaseAInstallerPs1({
      version: '2026.11.7132-dev.7022',
      cliWrapperContent: '@echo off\r\n',
    });

    // 1. Valid $RootPath.TrimEnd('\') + '\' and no broken empty TrimEnd('') in rendered PS1
    expect(ps1Text).toContain("$prefix = $RootPath.TrimEnd('\\') + '\\'");
    expect(ps1Text).not.toContain("TrimEnd('')");
    expect(ps1Text).not.toMatch(/[^\x00-\x7f]/);

    // 2. BOM-free upgrade-in-progress.json + independent cmdlet disable/stop + schtasks fallback + active watchdog kill
    const stopBlock = ps1Text.slice(
      ps1Text.indexOf('function Stop-ControlledNodeAndSidecarsForInstall'),
      ps1Text.indexOf('function Save-RollbackSnapshot'),
    );
    expect(stopBlock).toContain('New-Object System.Text.UTF8Encoding($false)');
    expect(stopBlock).toContain('Write-TextAtomic $markerPath $markerJson $utf8NoBom');
    expect(stopBlock).toContain('$useCustomSchtasks = Test-UsingCustomSchtasksExe');
    expect(stopBlock).toContain("Get-Command -Name 'Get-ScheduledTask'");
    expect(stopBlock).toContain("Get-Command -Name 'Disable-ScheduledTask'");
    expect(stopBlock).toContain("Get-Command -Name 'Stop-ScheduledTask'");
    expect(stopBlock).toContain('$taskDisabled = $false');
    expect(stopBlock).toContain('$taskStopped = $false');
    expect(stopBlock).toContain('Disable-ScheduledTask -TaskName $tn -ErrorAction Stop');
    expect(stopBlock).toContain('if (-not $taskDisabled)');
    expect(stopBlock).toContain("Invoke-Schtasks @('/Change', '/TN', $tn, '/DISABLE')");
    expect(stopBlock).toContain('Write-InstallerLog ("schtasks /Change /DISABLE failed for " + $tn');
    expect(stopBlock).toContain('Stop-ScheduledTask -TaskName $tn -ErrorAction Stop');
    expect(stopBlock).toContain('if (-not $taskStopped)');
    expect(stopBlock).toContain("Invoke-Schtasks @('/End', '/TN', $tn)");
    expect(stopBlock).toContain('Write-InstallerLog ("schtasks /End note for " + $tn');
    expect(stopBlock).toContain('Stop-ActiveNodeWatchdogProcesses $NodeRoot');

    const watchdogKillBlock = ps1Text.slice(
      ps1Text.indexOf('function Stop-ActiveNodeWatchdogProcesses'),
      ps1Text.indexOf('function Stop-ControlledNodeAndSidecarsForInstall'),
    );
    expect(watchdogKillBlock).toContain("Get-CimInstance Win32_Process -Filter \"Name='powershell.exe' OR Name='pwsh.exe'\"");
    expect(watchdogKillBlock).toContain('imcodes-node-health-watchdog.ps1');
    expect(watchdogKillBlock).toContain('$rootTrimmed');
    expect(watchdogKillBlock).toContain('$proc.ProcessId');

    // 3. PostInstall checks remote-desktop-worker.exe SHA-256 against manifest and fails closed on missing/invalid hash
    const manifestIntegrityBlock = ps1Text.slice(
      ps1Text.indexOf('function Test-RemoteDesktopWorkerManifestIntegrity'),
      ps1Text.indexOf('Install-RemoteDesktopVirtualDisplay', ps1Text.indexOf('function Test-RemoteDesktopWorkerManifestIntegrity')),
    );
    expect(manifestIntegrityBlock).toContain("$expectedSha -cnotmatch '^[a-f0-9]{64}$'");
    expect(manifestIntegrityBlock).toContain('remote_desktop_worker_manifest_invalid');
    expect(manifestIntegrityBlock).toContain('remote_desktop_worker_manifest_mismatch');
    expect(manifestIntegrityBlock).toContain('Write-InstallerLog ("ERROR: " + $msg)');
    const postInstallTail = ps1Text.slice(ps1Text.lastIndexOf('Install-RemoteDesktopVirtualDisplay'));
    expect(postInstallTail.indexOf('Install-RemoteDesktopVirtualDisplay')).toBeLessThan(
      postInstallTail.indexOf('Test-RemoteDesktopWorkerManifestIntegrity'),
    );
    expect(postInstallTail.indexOf('Test-RemoteDesktopWorkerManifestIntegrity')).toBeLessThan(
      postInstallTail.indexOf('Register-WindowsServices'),
    );

    // 4. Inno Setup updates StatusLabel before PreInstall and extracts controlled-node binaries before daemon-runtime
    const issText = renderWindowsInnoSetupIss({
      version: '2026.11.7132-dev.7022',
      hasNodeExe: true,
      hasRemoteDesktop: true,
      hasComputerUse: true,
      hasLocalUi: true,
    });
    const ssInstallBlock = issText.slice(issText.indexOf('if CurStep = ssInstall then begin'));
    expect(ssInstallBlock).toContain("WizardForm.StatusLabel.Caption := 'Stopping background services and preparing upgrade...';");
    expect(ssInstallBlock).toContain('WizardForm.StatusLabel.Refresh;');
    expect(ssInstallBlock.indexOf('WizardForm.StatusLabel.Caption')).toBeLessThan(ssInstallBlock.indexOf("Exec('powershell.exe'"));

    const filesSection = issText.slice(issText.indexOf('[Files]'), issText.indexOf('[Run]'));
    const idxNodeExe = filesSection.indexOf('controlled-node\\imcodes-node.exe');
    const idxWorker = filesSection.indexOf('controlled-node\\remote-desktop-worker\\*');
    const idxHelper = filesSection.indexOf('controlled-node\\computer-use-helper\\*');
    const idxLocalUi = filesSection.indexOf('controlled-node\\aidesk-local-ui\\*');
    const idxDaemonRuntime = filesSection.indexOf('daemon-runtime\\*');
    expect(idxNodeExe).toBeGreaterThan(-1);
    expect(idxWorker).toBeGreaterThan(-1);
    expect(idxHelper).toBeGreaterThan(-1);
    expect(idxLocalUi).toBeGreaterThan(-1);
    expect(idxNodeExe).toBeLessThan(idxDaemonRuntime);
    expect(idxWorker).toBeLessThan(idxDaemonRuntime);
    expect(idxHelper).toBeLessThan(idxDaemonRuntime);
    expect(idxLocalUi).toBeLessThan(idxDaemonRuntime);
  });

  it.runIf(process.platform === 'win32')(
    'verifies Stop-ScheduledTask fallback to schtasks /End and PostInstall fail-closed manifest integrity on Windows PowerShell',
    () => {
      const root = makeTempDir();
      const ps1Path = join(root, 'imcodes-windows-installer.ps1');
      writeFileSync(
        ps1Path,
        renderWindowsPhaseAInstallerPs1({ version: '2026.11.7132-dev.7022', cliWrapperContent: '@echo off\r\n' }),
        'utf8',
      );
      const isoRoot = join(root, 'iso');
      const nodeRoot = join(isoRoot, 'ProgramData', 'imcodes-node');
      const runtimeRoot = join(isoRoot, 'ProgramFiles', 'IM.codes', 'daemon-runtime');
      const rdDir = join(nodeRoot, 'remote-desktop-worker', 'win32-x64');
      mkdirSync(rdDir, { recursive: true });
      mkdirSync(runtimeRoot, { recursive: true });
      const workerExe = join(rdDir, 'imcodes-remote-desktop-worker.exe');
      const workerManifest = join(rdDir, 'imcodes-remote-desktop-worker.exe.manifest.json');
      writeFileSync(workerExe, 'MZ-worker-payload');

      // 1. Behavioral test for Stop-ScheduledTask missing AND throwing fallback to Invoke-Schtasks /End
      const harnessPath = join(root, 'test-stop-fallback.ps1');
      writeFileSync(
        harnessPath,
        `
$ErrorActionPreference = 'Stop'
$src = Get-Content -LiteralPath '${ps1Path.replace(/'/g, "''")}' -Raw
$idx = $src.IndexOf('function Stop-ActiveNodeWatchdogProcesses')
$endIdx = $src.IndexOf('function Save-RollbackSnapshot')
$fnCode = $src.Substring($idx, $endIdx - $idx)
$script:NodeRoot = '${nodeRoot.replace(/'/g, "''")}'
$script:RuntimeRoot = '${runtimeRoot.replace(/'/g, "''")}'
$script:ApplyServices = $true
$script:logs = @()
$script:schtasksCalls = @()
function Write-TextAtomic([string]$TargetPath, [string]$Content, [System.Text.Encoding]$Encoding) {
  [System.IO.File]::WriteAllText($TargetPath, $Content, $Encoding)
}
function Invoke-ServiceAction([string]$Action, [hashtable]$Payload) { return $false }
function Test-CanControlNativeWindowsTasks { return $true }
function Test-UsingCustomSchtasksExe { return $false }
function Test-PathUnderManagedRoot([string]$CandidatePath, [string]$RootPath) { return $false }
function Write-InstallerLog([string]$Message) { $script:logs += $Message }
function Invoke-Schtasks([string[]]$Arguments) {
  $script:schtasksCalls += ($Arguments -join ' ')
  return [ordered]@{ exitCode = 0; output = 'OK' }
}
Invoke-Expression $fnCode

# Case A: Stop-ScheduledTask throws even though Disable-ScheduledTask succeeds -> must fall back to schtasks /End
function Get-ScheduledTask { param([string]$TaskName) return [pscustomobject]@{ TaskName = $TaskName } }
function Disable-ScheduledTask { param([string]$TaskName) }
function Stop-ScheduledTask { param([string]$TaskName) throw 'stop_failed_simulated' }
Stop-ControlledNodeAndSidecarsForInstall
$bomCheck = [System.IO.File]::ReadAllBytes('${join(nodeRoot, 'upgrade-in-progress.json').replace(/'/g, "''")}')
if ($bomCheck.Length -ge 3 -and $bomCheck[0] -eq 0xEF -and $bomCheck[1] -eq 0xBB -and $bomCheck[2] -eq 0xBF) { throw 'bom_present' }
if (-not ($script:schtasksCalls -contains '/End /TN imcodes-node-watchdog')) { throw 'missing_end_watchdog_on_throw' }
if (-not ($script:schtasksCalls -contains '/End /TN imcodes-node')) { throw 'missing_end_node_on_throw' }

# Case B: Stop-ScheduledTask missing (Get-Command returns $null) -> must fall back to schtasks /End
$script:schtasksCalls = @()
function Get-Command { param([string]$Name) if ($Name -eq 'Stop-ScheduledTask') { return $null }; return [pscustomobject]@{ Name = $Name } }
Stop-ControlledNodeAndSidecarsForInstall
if (-not ($script:schtasksCalls -contains '/End /TN imcodes-node-watchdog')) { throw 'missing_end_watchdog_on_missing_cmdlet' }
if (-not ($script:schtasksCalls -contains '/End /TN imcodes-node')) { throw 'missing_end_node_on_missing_cmdlet' }
`,
        'utf8',
      );
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harnessPath], {
        encoding: 'utf8',
      });

      // 2. PostInstall fails closed on missing sha256, invalid sha256, and mismatched sha256
      for (const [label, payload, expectedErr] of [
        ['missing-sha', JSON.stringify({ workerVersion: '1.0.0' }), 'remote_desktop_worker_manifest_invalid'],
        ['invalid-sha', JSON.stringify({ sha256: 'not-a-valid-hex' }), 'remote_desktop_worker_manifest_invalid'],
        ['mismatch-sha', JSON.stringify({ sha256: '0'.repeat(64) }), 'remote_desktop_worker_manifest_mismatch'],
      ] as Array<[string, string, string]>) {
        writeFileSync(workerManifest, payload, 'utf8');
        const logPath = join(root, `postinstall-${label}.log`);
        let failed = false;
        try {
          execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-File',
              ps1Path,
              '-Mode',
              'PostInstall',
              '-IsolatedRoot',
              isoRoot,
              '-Version',
              '2026.11.7132-dev.7022',
              '-RuntimeRoot',
              runtimeRoot,
              '-NodeRoot',
              nodeRoot,
              '-LogPath',
              logPath,
            ],
            { encoding: 'utf8' },
          );
        } catch {
          failed = true;
        }
        expect(failed, `${label} must fail PostInstall`).toBe(true);
        expect(readFileSync(logPath, 'utf8')).toContain(expectedErr);
      }
    },
  );

  it.each(['linux', 'darwin'] as const)(
    'installs OpenCode CLI idempotently and non-blockingly in POSIX (%s) postinstall before service start',
    async (os) => {
    const root = makeTempDir(`imcodes-oc-${os}-`);
    const rtDir = createFakeRuntimeDir(root, os, '0.9.5');
    mkdirSync(join(rtDir, 'package', 'dist', 'src', 'node'), { recursive: true });
    writeFileSync(join(rtDir, 'package', 'dist', 'src', 'node', 'install-opencode-cli.js'), '// stub\n', 'utf8');

    const runnerPath = join(root, `phase-a-${os}.sh`);
    const scriptText = renderPosixPhaseARunnerScript({
      platform: os,
      version: '0.9.5',
      cliWrapperContent: '#!/bin/sh\necho ok\n',
    });
    writeFileSync(runnerPath, scriptText, { mode: 0o755 });

    expect(scriptText).toContain('install_opencode_cli_best_effort');
    expect(scriptText).toContain('run_as_target_unix_user');
    expect(scriptText).toContain('install-opencode-cli.js" --home "$EFF_HOME" --strict');
    expect(scriptText.lastIndexOf('install_opencode_cli_best_effort\n\nif [ "$CLEAN_EXPIRED_TMP"')).toBeLessThan(
      scriptText.lastIndexOf('if [ "$PRESERVE_AUTOSTART" -eq 0 ]; then'),
    );
    expect(scriptText.lastIndexOf('install_opencode_cli_best_effort\n\nif [ "$CLEAN_EXPIRED_TMP"')).toBeLessThan(
      scriptText.lastIndexOf('if [ "$APPLY_SERVICES" -eq 1 ]; then'),
    );

    // Build fake staged release dir + hook logging invocation order
    const traceFile = join(root, 'trace.log');
    const fakeHook = join(root, 'oc-hook.sh');
    writeFileSync(
      fakeHook,
      `#!/bin/sh
echo "OC_HOOK args=$*" >> "${traceFile}"
home_arg=""
while [ $# -gt 0 ]; do
case "$1" in
  --home) home_arg="$2"; shift 2 ;;
  *) shift ;;
esac
done
mkdir -p "$home_arg/.opencode/bin"
printf '#!/bin/sh\necho 2.4.2\n' > "$home_arg/.opencode/bin/opencode"
chmod 755 "$home_arg/.opencode/bin/opencode"
`,
      { mode: 0o755 },
    );

    const failHook = join(root, 'oc-fail-hook.sh');
    writeFileSync(
      failHook,
      `#!/bin/sh
echo "OC_FAIL_HOOK" >> "${traceFile}"
exit 42
`,
      { mode: 0o755 },
    );

    const fakeSvcBin = join(root, os === 'linux' ? 'fake-systemctl.sh' : 'fake-launchctl.sh');
    writeFileSync(
      fakeSvcBin,
      `#!/bin/sh
echo "SVC args=$*" >> "${traceFile}"
exit 0
`,
      { mode: 0o755 },
    );

    // Case 1: isolated mode with no hook/registry does NOT invoke node installer or create .opencode
    const isoDefault = join(root, 'iso-default');
    const homeDefault = join(root, 'home-default');
    mkdirSync(join(isoDefault, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
    execFileSync('cp', ['-R', `${rtDir}/.`, join(isoDefault, 'daemon-runtime', 'releases', '0.9.5')]);
    const outDefault = execFileSync(
      runnerPath,
      ['--isolated-root', isoDefault, '--home', homeDefault, '--confirm-fda-switch', '--no-service-control'],
      { env: { ...process.env, IMCODES_OPENCODE_INSTALL_HOOK: '', IMCODES_OPENCODE_REGISTRY: '' }, encoding: 'utf8' },
    );
    expect(outDefault).toContain('INSTALL_OK');
    expect(existsSync(join(homeDefault, '.opencode'))).toBe(false);

    // Case 2: hook runs BEFORE service start/restart and installs ~/.opencode/bin/opencode
    const isoHook = join(root, 'iso-hook');
    const homeHook = join(root, 'home-hook');
    mkdirSync(join(isoHook, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
    execFileSync('cp', ['-R', `${rtDir}/.`, join(isoHook, 'daemon-runtime', 'releases', '0.9.5')]);
    const outHook = execFileSync(
      runnerPath,
      ['--isolated-root', isoHook, '--home', homeHook, '--confirm-fda-switch', '--apply-services'],
      {
        env: {
          ...process.env,
          IMCODES_OPENCODE_INSTALL_HOOK: fakeHook,
          ...(os === 'linux' ? { IMCODES_SYSTEMCTL_BIN: fakeSvcBin } : { IMCODES_LAUNCHCTL_BIN: fakeSvcBin }),
        },
        encoding: 'utf8',
      },
    );
    expect(outHook).toContain('INSTALL_OK');
    expect(existsSync(join(homeHook, '.opencode', 'bin', 'opencode'))).toBe(true);
    const traceLines = readFileSync(traceFile, 'utf8').trim().split('\n');
    const ocIdx = traceLines.findIndex((l) => l.startsWith('OC_HOOK'));
    const svcStartIdx = traceLines.findIndex(
      (l) => l.startsWith('SVC') && (l.includes('restart') || l.includes('start') || l.includes('bootstrap') || l.includes('kickstart')),
    );
    expect(ocIdx).toBeGreaterThanOrEqual(0);
    expect(svcStartIdx).toBeGreaterThan(ocIdx);

    // Case 3: IMCODES_SKIP_OPENCODE=1 skips hook cleanly
    const isoSkip = join(root, 'iso-skip');
    const homeSkip = join(root, 'home-skip');
    mkdirSync(join(isoSkip, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
    execFileSync('cp', ['-R', `${rtDir}/.`, join(isoSkip, 'daemon-runtime', 'releases', '0.9.5')]);
    execFileSync(
      runnerPath,
      ['--isolated-root', isoSkip, '--home', homeSkip, '--confirm-fda-switch', '--no-service-control'],
      { env: { ...process.env, IMCODES_SKIP_OPENCODE: '1', IMCODES_OPENCODE_INSTALL_HOOK: fakeHook }, encoding: 'utf8' },
    );
    expect(existsSync(join(homeSkip, '.opencode'))).toBe(false);

    // Case 4: failing OpenCode install stays strictly non-blocking
    const isoFail = join(root, 'iso-fail');
    const homeFail = join(root, 'home-fail');
    mkdirSync(join(isoFail, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
    execFileSync('cp', ['-R', `${rtDir}/.`, join(isoFail, 'daemon-runtime', 'releases', '0.9.5')]);
    const outFail = execFileSync(
      runnerPath,
      ['--isolated-root', isoFail, '--home', homeFail, '--confirm-fda-switch', '--no-service-control'],
      { env: { ...process.env, IMCODES_OPENCODE_INSTALL_HOOK: failHook }, encoding: 'utf8' },
    );
    expect(outFail).toContain('INSTALL_OK');

    // Case 5: default node invocation wires --home "$EFF_HOME" --strict --no-fallback --isolated-test cleanly and stays isolated
    let externalHits = 0;
    const forbiddenExternalSrv = createServer((_req, res) => {
      externalHits += 1;
      res.statusCode = 500;
      res.end('should-never-hit');
    });
    await new Promise<void>((resolve) => forbiddenExternalSrv.listen(0, '127.0.0.1', resolve));
    const externalPort = (forbiddenExternalSrv.address() as { port: number }).port;
    try {
      const isoNode = join(root, 'iso-node');
      const homeNode = join(root, 'home-node');
      mkdirSync(join(isoNode, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
      mkdirSync(join(homeNode, '.imcodes'), { recursive: true });
      writeFileSync(
        join(homeNode, '.imcodes', 'install.json'),
        JSON.stringify({ registry: `http://127.0.0.1:${externalPort}` }),
        'utf8',
      );
      execFileSync('cp', ['-R', `${rtDir}/.`, join(isoNode, 'daemon-runtime', 'releases', '0.9.5')]);
      const nodeExecTrace = join(root, `node-exec-${os}.log`);
      const isoNodeBin = join(isoNode, 'daemon-runtime', 'releases', '0.9.5', 'bin', 'node');
      const compiledOcJs = join(process.cwd(), 'dist', 'src', 'node', 'install-opencode-cli.js');
      if (existsSync(compiledOcJs)) {
        writeFileSync(
          join(isoNode, 'daemon-runtime', 'releases', '0.9.5', 'package', 'dist', 'src', 'node', 'install-opencode-cli.js'),
          readFileSync(compiledOcJs),
        );
        writeFileSync(
          isoNodeBin,
          `#!/bin/sh\necho "NODE_EXEC args=$*" >> "${nodeExecTrace}"\nPATH="" exec "${process.execPath}" "$@"\n`,
          { mode: 0o755 },
        );
      } else {
        writeFileSync(
          isoNodeBin,
          `#!/bin/sh\necho "NODE_EXEC args=$*" >> "${nodeExecTrace}"\nexit 1\n`,
          { mode: 0o755 },
        );
      }
      const resNode = spawnSync(
        runnerPath,
        ['--isolated-root', isoNode, '--home', homeNode, '--confirm-fda-switch', '--no-service-control'],
        {
          env: {
            ...process.env,
            IMCODES_OPENCODE_INSTALL_HOOK: '',
            IMCODES_OPENCODE_REGISTRY: 'http://127.0.0.1:9',
          },
          encoding: 'utf8',
        },
      );
      expect(resNode.status).toBe(0);
      expect(resNode.stdout).toContain('INSTALL_OK');
      expect(resNode.stderr).toContain('WARNING: OpenCode CLI install failed (non-blocking)');
      const nodeTraceText = readFileSync(nodeExecTrace, 'utf8');
      expect(nodeTraceText).toContain('install-opencode-cli.js');
      expect(nodeTraceText).toContain('--strict');
      expect(nodeTraceText).toContain('--isolated-test');
      expect(nodeTraceText).toContain('--no-fallback');
      expect(externalHits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => forbiddenExternalSrv.close(() => resolve()));
    }

    // Case 6: root installer drops privileges via runuser to target user, and warns/skips when no non-root target user resolves
    const realIdBin = execFileSync('which', ['id'], { encoding: 'utf8' }).trim();
    const fakePrivBin = join(root, 'fake-priv-bin');
    mkdirSync(fakePrivBin, { recursive: true });
    const privTrace = join(root, 'priv-trace.log');
    writeFileSync(
      join(fakePrivBin, 'id'),
      `#!/bin/sh
if [ "$1" = "-u" ] && [ "$#" -eq 1 ]; then
echo 0
exit 0
fi
exec "${realIdBin}" "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(fakePrivBin, 'runuser'),
      `#!/bin/sh
if [ "$1" = "-u" ]; then
target="$2"
shift 2
[ "$1" = "--" ] && shift
echo "RUNUSER_DROP user=$target cmd=$*" >> "${privTrace}"
exec "$@"
fi
exit 1
`,
      { mode: 0o755 },
    );
    const isoPriv = join(root, 'iso-priv');
    const homePriv = join(root, 'home-priv');
    mkdirSync(join(isoPriv, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
    execFileSync('cp', ['-R', `${rtDir}/.`, join(isoPriv, 'daemon-runtime', 'releases', '0.9.5')]);
    const outPriv = execFileSync(
      runnerPath,
      ['--isolated-root', isoPriv, '--home', homePriv, '--confirm-fda-switch', '--no-service-control'],
      {
        env: {
          ...process.env,
          PATH: `${fakePrivBin}:${process.env.PATH ?? ''}`,
          SUDO_USER: process.env.USER || execFileSync(realIdBin, ['-un'], { encoding: 'utf8' }).trim(),
          IMCODES_OPENCODE_INSTALL_HOOK: fakeHook,
        },
        encoding: 'utf8',
      },
    );
    expect(outPriv).toContain('INSTALL_OK');
    expect(existsSync(join(homePriv, '.opencode', 'bin', 'opencode'))).toBe(true);
    expect(readFileSync(privTrace, 'utf8')).toContain('RUNUSER_DROP user=');

    // Missing non-root target user warns & skips cleanly when running as simulated uid 0
    const fakeRootOnlyBin = join(root, 'fake-root-only-bin');
    mkdirSync(fakeRootOnlyBin, { recursive: true });
    const realStatBin = execFileSync('which', ['stat'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(fakeRootOnlyBin, 'id'),
      `#!/bin/sh
if [ "$1" = "-u" ]; then echo 0; exit 0; fi
if [ "$1" = "-un" ]; then echo root; exit 0; fi
exec "${realIdBin}" "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(fakeRootOnlyBin, 'stat'),
      `#!/bin/sh
case "$*" in
*"%U"*|*"%Su"*) echo root; exit 0 ;;
esac
exec "${realStatBin}" "$@"
`,
      { mode: 0o755 },
    );
    const isoNoUser = join(root, 'iso-no-user');
    const homeNoUser = join(root, 'home-no-user');
    mkdirSync(join(isoNoUser, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
    execFileSync('cp', ['-R', `${rtDir}/.`, join(isoNoUser, 'daemon-runtime', 'releases', '0.9.5')]);
    const resNoUser = spawnSync(
      runnerPath,
      ['--isolated-root', isoNoUser, '--home', homeNoUser, '--confirm-fda-switch', '--no-service-control'],
      {
        env: {
          ...process.env,
          PATH: `${fakeRootOnlyBin}:${process.env.PATH ?? ''}`,
          SUDO_USER: '',
          USER: 'root',
          LOGNAME: 'root',
          IMCODES_OPENCODE_INSTALL_HOOK: fakeHook,
        },
        encoding: 'utf8',
      },
    );
    expect(resNoUser.status).toBe(0);
    expect(resNoUser.stdout).toContain('INSTALL_OK');
    expect(resNoUser.stderr).toContain('unable to resolve non-root target user');
    expect(existsSync(join(homeNoUser, '.opencode'))).toBe(false);

    // Case 7: symlinked .opencode/bin escaping isolated home is refused non-blockingly without writing outside target
    const isoSym = join(root, 'iso-sym');
    const homeSym = join(root, 'home-sym');
    const outsideSymDir = makeTempDir(`imcodes-oc-outside-${os}-`);
    mkdirSync(join(isoSym, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
    mkdirSync(join(homeSym, '.opencode'), { recursive: true });
    symlinkSync(outsideSymDir, join(homeSym, '.opencode', 'bin'));
    execFileSync('cp', ['-R', `${rtDir}/.`, join(isoSym, 'daemon-runtime', 'releases', '0.9.5')]);
    const resSym = spawnSync(
      runnerPath,
      ['--isolated-root', isoSym, '--home', homeSym, '--confirm-fda-switch', '--no-service-control'],
      {
        env: { ...process.env, IMCODES_OPENCODE_INSTALL_HOOK: fakeHook },
        encoding: 'utf8',
      },
    );
    expect(resSym.status).toBe(0);
    expect(resSym.stdout).toContain('INSTALL_OK');
    expect(resSym.stderr).toContain('refusing symlinked OpenCode target path');
    expect(readdirSync(outsideSymDir)).toEqual([]);

    // Leaf binary symlink escaping home into sentinel file is rejected BEFORE hook runs
    const isoLeaf = join(root, 'iso-leaf');
    const homeLeaf = join(root, 'home-leaf');
    const sentinelDir = makeTempDir(`imcodes-oc-sentinel-${os}-`);
    const sentinelFile = join(sentinelDir, 'sentinel.txt');
    writeFileSync(sentinelFile, 'SENTINEL_UNTOUCHED', 'utf8');
    mkdirSync(join(isoLeaf, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
    mkdirSync(join(homeLeaf, '.opencode', 'bin'), { recursive: true });
    symlinkSync(sentinelFile, join(homeLeaf, '.opencode', 'bin', 'opencode'));
    execFileSync('cp', ['-R', `${rtDir}/.`, join(isoLeaf, 'daemon-runtime', 'releases', '0.9.5')]);
    const resLeaf = spawnSync(
      runnerPath,
      ['--isolated-root', isoLeaf, '--home', homeLeaf, '--confirm-fda-switch', '--no-service-control'],
      {
        env: { ...process.env, IMCODES_OPENCODE_INSTALL_HOOK: fakeHook },
        encoding: 'utf8',
      },
    );
    expect(resLeaf.status).toBe(0);
    expect(resLeaf.stdout).toContain('INSTALL_OK');
    expect(resLeaf.stderr).toContain('refusing symlinked OpenCode target path');
    expect(readFileSync(sentinelFile, 'utf8')).toBe('SENTINEL_UNTOUCHED');

    // Case 8: LaunchAgent plist / Linux systemd inherited PATH extension keeps pre-existing agents AND discovers opencode
    if (os === 'darwin') {
      const plistPath = join(homeHook, 'Library', 'LaunchAgents', 'imcodes.daemon.plist');
      const plistXml = readFileSync(plistPath, 'utf8');
      const pathMatch = plistXml.match(/<key>PATH<\/key>\s*<string>([^<]+)<\/string>/);
      expect(pathMatch).toBeTruthy();
      const plistSparsePath = pathMatch![1];
      expect(plistSparsePath).toContain('/opt/homebrew/bin:/usr/local/bin:');
      expect(plistSparsePath).toContain(join(homeHook, '.opencode', 'bin'));
      const macProbe = await detectInstalledAgentsWithMetadata({
        deps: {
          platform: 'darwin',
          homeDir: homeHook,
          env: { PATH: plistSparsePath },
        },
      });
      expect(macProbe.agents.opencode).toEqual({ installed: true, installable: true });
    } else {
      // Case 8 (Linux): keep direct bundled Node ExecStart so both Node & POSIX upgrade probes recognize
      // imcodes.service (no environment.d / systemctl set-environment writes), while daemon home lookup discovers ~/.opencode/bin
      const isoSys = join(root, 'iso-sys');
      const homeSys = join(root, 'home-sys');
      const nixAgentDir = join(root, 'nix-agents-bin');
      mkdirSync(nixAgentDir, { recursive: true });
      writeFileSync(join(nixAgentDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const envDSentinelDir = makeTempDir('imcodes-envd-sentinel-');
      const envDSentinel = join(envDSentinelDir, 'sentinel.conf');
      writeFileSync(envDSentinel, 'ENVD_UNTOUCHED', 'utf8');
      mkdirSync(join(homeSys, '.config', 'environment.d'), { recursive: true });
      symlinkSync(envDSentinel, join(homeSys, '.config', 'environment.d', '99-imcodes-opencode.conf'));

      mkdirSync(join(isoSys, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
      execFileSync('cp', ['-R', `${rtDir}/.`, join(isoSys, 'daemon-runtime', 'releases', '0.9.5')]);
      execFileSync(
        runnerPath,
        ['--isolated-root', isoSys, '--home', homeSys, '--confirm-fda-switch', '--apply-services'],
        {
          env: { ...process.env, IMCODES_OPENCODE_INSTALL_HOOK: fakeHook, IMCODES_SYSTEMCTL_BIN: fakeSvcBin },
          encoding: 'utf8',
        },
      );
      expect(readFileSync(envDSentinel, 'utf8')).toBe('ENVD_UNTOUCHED');

      const svcPath = join(homeSys, '.config', 'systemd', 'user', 'imcodes.service');
      const unitText = readFileSync(svcPath, 'utf8');
      expect(unitText).not.toContain('Environment="PATH=');
      const expectedNode = join(isoSys, 'daemon-runtime', 'current', 'bin', 'node');
      const expectedEntry = join(isoSys, 'daemon-runtime', 'current', 'package', 'dist', 'src', 'index.js');
      expect(unitText).toContain(`ExecStart=${expectedNode} ${expectedEntry} start --foreground`);

      // Re-running BOTH Node probe/planner and POSIX fallback plan on generated unit preserves bundled upgrade behavior
      const nodeProbe = probeDesktopInstallEnvironment({
        platform: 'linux',
        isolatedRoot: isoSys,
        homeDir: homeSys,
        daemonRuntimeRoot: join(isoSys, 'daemon-runtime'),
        autostartPath: svcPath,
        cliPath: join(isoSys, 'bin', 'imcodes'),
        env: { PATH: `${nixAgentDir}:/usr/bin`, HOME: homeSys },
      });
      const nodePlan = planDesktopInstallerCompatibility(nodeProbe);
      expect(nodePlan.preserveUserDaemonAutostart).toBe(false);
      expect(nodePlan.stopUserDaemonTask).toBe(true);
      expect(nodePlan.switchToBundledRuntime).toBe(true);

      const posixPlanOut = execFileSync(
        runnerPath,
        ['--phase', 'plan', '--isolated-root', isoSys, '--home', homeSys],
        { encoding: 'utf8' },
      );
      expect(posixPlanOut).toContain('preserve_autostart=0');
      expect(posixPlanOut).toContain('stop_daemon=1');

      // Sparse user-service PATH without ~/.opencode/bin discovers BOTH existing agent (codex) AND ~/.opencode/bin/opencode
      const linuxProbe = await detectInstalledAgentsWithMetadata({
        deps: {
          platform: 'linux',
          homeDir: homeSys,
          env: { PATH: `${nixAgentDir}:/usr/bin` },
        },
      });
      expect(linuxProbe.agents.codex).toEqual({ installed: true, installable: true });
      expect(linuxProbe.agents.opencode).toEqual({ installed: true, installable: true });
    }
    },
    60_000,
  );

  it('wires OpenCode CLI auto-install cleanly into Windows installer ps1 and single-transaction PostInstall Inno Setup', async () => {
    const ps1 = renderWindowsPhaseAInstallerPs1({ version: '2026.11.7132-dev.7022', cliWrapperContent: '@echo off\r\n' });
    expect(ps1).toContain('function Install-OpenCodeCliBestEffort');
    expect(ps1).toContain('function Test-IsElevatedOrSystemProcess');
    expect(ps1).toContain('function Test-PathHasReparsePoint');
    expect(ps1.indexOf("if ($Mode -eq 'InstallOpenCode')")).toBeLessThan(
      ps1.indexOf('$plan = Invoke-PhaseAProbe'),
    );
    expect(ps1).toContain("$containerTargets = if ($Mode -eq 'InstallOpenCode')");
    expect(ps1).not.toContain('IMCodesUnElevRunner');
    expect(ps1).not.toContain('Sync-OpenCodeProcessPath');
    expect(ps1).not.toContain('$DeferUserDaemon');
    expect(ps1).not.toContain('$ActivateUserDaemon');
    expect(ps1).toContain('Assert-SafeTargetPath $ocBinDir $RealProfile -EntryMode');
    expect(ps1).toContain('install-opencode-cli.js');
    expect(ps1).toContain('--isolated-test');
    expect(ps1).toContain('--strict');
    expect(ps1).not.toContain('install-opencode-cli.js --home $HomeDir 2>&1 | Out-Null');
    expect(ps1).toContain('IMCODES_SKIP_OPENCODE');
    expect(ps1).toContain('Add-UserPathEntry');
    expect(ps1.indexOf('Install-OpenCodeCliBestEffort\nRemove-Item')).toBeLessThan(
      ps1.indexOf('Register-WindowsServices $plan $stoppedDaemon'),
    );

    const iss = renderWindowsInnoSetupIss({ version: '2026.11.7132-dev.7022' });
    const runSection = iss.slice(iss.indexOf('[Run]'), iss.indexOf('[UninstallRun]'));
    const ocIdx = runSection.indexOf('-Mode InstallOpenCode');
    const postIdx = runSection.indexOf('-Mode PostInstall');
    expect(ocIdx).toBeGreaterThan(-1);
    expect(postIdx).toBeGreaterThan(ocIdx);
    expect(runSection).not.toContain('-Mode ApplyServices');
    expect(runSection).not.toContain('-DeferUserDaemon');
    expect(runSection).not.toContain('-ActivateUserDaemon');
    expect(runSection).toContain('-SkipOpenCode');
    expect(runSection).toContain('-ApplyServices');
    expect(runSection).toContain('runasoriginaluser');

    // Sparse Windows service PATH still resolves %USERPROFILE%\.opencode\bin\opencode.exe via home lookup
    const winHome = 'C:\\Users\\alice';
    const expectedWinOc = 'C:\\Users\\alice\\.opencode\\bin\\opencode.exe';
    const winProbe = await detectInstalledAgentsWithMetadata({
      deps: {
        platform: 'win32',
        homeDir: winHome,
        env: { PATH: 'C:\\Windows\\System32' },
        isElevated: false,
        isExecutableFile: async (p) => p.toLowerCase() === expectedWinOc.toLowerCase(),
      },
    });
    expect(winProbe.agents.opencode).toEqual({ installed: true, installable: true });
  });

  it.skipIf(process.platform !== 'win32')(
    'runs Windows PostInstall OpenCode hook before Register-WindowsServices and handles opt-out & non-blocking failure',
    () => {
      const root = makeTempDir('imcodes-win-oc-');
      const ps1Path = join(root, 'imcodes-windows-installer.ps1');
      writeFileSync(
        ps1Path,
        renderWindowsPhaseAInstallerPs1({ version: '2026.11.7132-dev.7022', cliWrapperContent: '@echo off\r\n' }),
        'utf8',
      );
      const isoRoot = join(root, 'iso');
      const nodeRoot = join(isoRoot, 'ProgramData', 'imcodes-node');
      const runtimeRoot = join(isoRoot, 'ProgramFiles', 'IM.codes', 'daemon-runtime');
      mkdirSync(nodeRoot, { recursive: true });
      mkdirSync(join(runtimeRoot, 'releases', '2026.11.7132-dev.7022'), { recursive: true });

      const tracePath = join(root, 'win-trace.txt');
      const ocHook = join(root, 'oc-hook.ps1');
      writeFileSync(
        ocHook,
        `param([string]$HomeDir)\nAdd-Content -LiteralPath '${tracePath.replace(/'/g, "''")}' -Value "OC:$HomeDir"\n`,
        'utf8',
      );
      const ocFailHook = join(root, 'oc-fail.ps1');
      writeFileSync(
        ocFailHook,
        `param([string]$HomeDir)\nAdd-Content -LiteralPath '${tracePath.replace(/'/g, "''")}' -Value "OC_FAIL:$HomeDir"\nexit 5\n`,
        'utf8',
      );

      execFileSync(
        'powershell.exe',
        [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path,
          '-Mode', 'PostInstall', '-IsolatedRoot', isoRoot, '-Version', '2026.11.7132-dev.7022',
          '-RuntimeRoot', runtimeRoot, '-NodeRoot', nodeRoot, '-OpenCodeInstallHook', ocHook,
        ],
        { encoding: 'utf8' },
      );
      expect(readFileSync(tracePath, 'utf8')).toContain('OC:');

      const logFailPath = join(root, 'win-oc-fail.log');
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path,
          '-Mode', 'PostInstall', '-IsolatedRoot', isoRoot, '-Version', '2026.11.7132-dev.7022',
          '-RuntimeRoot', runtimeRoot, '-NodeRoot', nodeRoot, '-OpenCodeInstallHook', ocFailHook, '-LogPath', logFailPath,
        ],
        { encoding: 'utf8' },
      );
      expect(readFileSync(tracePath, 'utf8')).toContain('OC_FAIL:');
      expect(readFileSync(logFailPath, 'utf8')).toContain('WARNING: OpenCode CLI install hook failed');

      // Failing offline isolated install with install-opencode-cli.js logs warning cleanly in PostInstall log
      const runtimeBinDir = join(runtimeRoot, 'releases', '2026.11.7132-dev.7022');
      const runtimeNode = join(runtimeBinDir, 'node.exe');
      const runtimeOcJs = join(runtimeBinDir, 'package', 'dist', 'src', 'node', 'install-opencode-cli.js');
      mkdirSync(join(runtimeBinDir, 'package', 'dist', 'src', 'node'), { recursive: true });
      writeFileSync(runtimeNode, readFileSync(process.execPath));
      writeFileSync(
        runtimeOcJs,
        `console.error('[opencode-install] WARNING: attempt from http://127.0.0.1:9 failed'); process.exit(process.argv.includes('--strict') ? 1 : 0);\n`,
        'utf8',
      );
      const logOfflinePath = join(root, 'win-oc-offline.log');
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path,
          '-Mode', 'InstallOpenCode', '-IsolatedRoot', isoRoot, '-Version', '2026.11.7132-dev.7022',
          '-RuntimeRoot', runtimeRoot, '-NodeRoot', nodeRoot, '-LogPath', logOfflinePath,
        ],
        {
          env: { ...process.env, IMCODES_OPENCODE_REGISTRY: 'http://127.0.0.1:9' },
          encoding: 'utf8',
        },
      );
      const offlineLog = readFileSync(logOfflinePath, 'utf8');
      expect(offlineLog).toContain('WARNING: OpenCode CLI install failed exit=1');

      // Clean install 2-step sequence matching Inno [Run]:
      // Step 1: non-elevated InstallOpenCode runs WITHOUT touching NodeRoot/snapshot.json
      // Step 2: PostInstall -SkipOpenCode -ApplyServices runs once and calls ActivateUserDaemon once without injecting .opencode\bin into process PATH
      const cleanIso = join(root, 'iso-clean-seq');
      const cleanNode = join(cleanIso, 'ProgramData', 'imcodes-node');
      const cleanRt = join(cleanIso, 'ProgramFiles', 'IM.codes', 'daemon-runtime');
      const cleanRel = join(cleanRt, 'releases', '2026.11.7132-dev.7022');
      mkdirSync(cleanNode, { recursive: true });
      mkdirSync(join(cleanRel, 'package', 'dist', 'src'), { recursive: true });
      writeFileSync(join(cleanRel, 'node.exe'), readFileSync(process.execPath));
      writeFileSync(join(cleanRel, 'package', 'dist', 'src', 'index.js'), 'console.log("daemon");\n');
      const svcTracePath = join(root, 'win-clean-svc-trace.txt');
      const svcHookPath = join(root, 'win-svc-hook.ps1');
      writeFileSync(
        svcHookPath,
        `param([string]$Action, [string]$PayloadJson)
$hasOcInProcPath = ($env:PATH -like '*\\.opencode\\bin*')
Add-Content -LiteralPath '${svcTracePath.replace(/'/g, "''")}' -Value "$Action|ocProcPath=$hasOcInProcPath"
`,
        'utf8',
      );
      const ocPopulateHook = join(root, 'win-oc-populate.ps1');
      writeFileSync(
        ocPopulateHook,
        `param([string]$HomeDir)
$b = Join-Path (Join-Path $HomeDir '.opencode') 'bin'
New-Item -ItemType Directory -Force -Path $b | Out-Null
[System.IO.File]::WriteAllText((Join-Path $b 'opencode.exe'), 'MZ-fake-opencode')
`,
        'utf8',
      );
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path,
          '-Mode', 'InstallOpenCode', '-IsolatedRoot', cleanIso,
          '-Version', '2026.11.7132-dev.7022', '-RuntimeRoot', cleanRt,
          '-OpenCodeInstallHook', ocPopulateHook,
        ],
        { encoding: 'utf8' },
      );
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path,
          '-Mode', 'PostInstall', '-SkipOpenCode', '-ApplyServices', '-IsolatedRoot', cleanIso,
          '-Version', '2026.11.7132-dev.7022', '-RuntimeRoot', cleanRt, '-NodeRoot', cleanNode, '-ServiceHookScript', svcHookPath,
        ],
        { encoding: 'utf8' },
      );
      const svcTraceLines = readFileSync(svcTracePath, 'utf8').trim().split(/\r?\n/);
      const activateLines = svcTraceLines.filter((l) => l.startsWith('ActivateUserDaemon|'));
      expect(activateLines).toHaveLength(1);
      expect(activateLines[0]).toContain('ocProcPath=False');

      // Protected/PermissionDenied NodeRoot MUST NOT abort InstallOpenCode, while PostInstall still runs Invoke-PhaseAProbe
      const lockedIso = join(root, 'iso-locked-node');
      const lockedNode = join(lockedIso, 'ProgramData', 'imcodes-node');
      const lockedRt = join(lockedIso, 'ProgramFiles', 'IM.codes', 'daemon-runtime');
      mkdirSync(lockedNode, { recursive: true });
      mkdirSync(join(lockedRt, 'releases', '2026.11.7132-dev.7022'), { recursive: true });
      const lockedTrace = join(root, 'locked-oc-trace.txt');
      const lockedHook = join(root, 'locked-oc-hook.ps1');
      writeFileSync(
        lockedHook,
        `param([string]$HomeDir)\nAdd-Content -LiteralPath '${lockedTrace.replace(/'/g, "''")}' -Value "LOCKED_OK:$HomeDir"\n`,
        'utf8',
      );
      const acct = `${process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\` : ''}${process.env.USERNAME ?? ''}`;
      if (acct) {
        execFileSync('icacls.exe', [lockedNode, '/deny', `${acct}:(OI)(CI)F`], { stdio: 'ignore' });
      }
      try {
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path,
            '-Mode', 'InstallOpenCode', '-IsolatedRoot', lockedIso,
            '-Version', '2026.11.7132-dev.7022', '-RuntimeRoot', lockedRt, '-NodeRoot', lockedNode,
            '-OpenCodeInstallHook', lockedHook,
          ],
          { encoding: 'utf8' },
        );
        expect(readFileSync(lockedTrace, 'utf8')).toContain('LOCKED_OK:');
      } finally {
        if (acct) {
          execFileSync('icacls.exe', [lockedNode, '/remove:d', acct], { stdio: 'ignore' });
        }
      }
    },
  );

  it('wires default agent CLIs (codex, claude, agy) into POSIX and Windows installer templates cleanly', () => {
    for (const os of ['linux', 'darwin'] as const) {
      const root = makeTempDir(`imcodes-default-clis-${os}-`);
      const rtDir = createFakeRuntimeDir(root, os, '0.9.5');
      mkdirSync(join(rtDir, 'package', 'dist', 'src', 'node'), { recursive: true });
      writeFileSync(join(rtDir, 'package', 'dist', 'src', 'node', 'install-opencode-cli.js'), '// stub\n', 'utf8');
      writeFileSync(join(rtDir, 'package', 'dist', 'src', 'node', 'install-default-agent-clis.js'), '// stub\n', 'utf8');

      const runnerPath = join(root, `phase-a-${os}.sh`);
      const scriptText = renderPosixPhaseARunnerScript({
        platform: os,
        version: '0.9.5',
        cliWrapperContent: '#!/bin/sh\necho ok\n',
      });
      writeFileSync(runnerPath, scriptText, { mode: 0o755 });

      expect(scriptText).toContain('install_default_agent_clis_best_effort()');
      expect(scriptText).toContain('install-default-agent-clis.js" --home "$EFF_HOME" --skip-opencode');
      expect(scriptText).toContain('IMCODES_SKIP_AGENT_CLIS');

      const traceFile = join(root, 'default-clis-trace.log');
      const defaultHook = join(root, 'default-clis-hook.sh');
      writeFileSync(
        defaultHook,
        `#!/bin/sh
echo "DEFAULT_CLIS_HOOK args=$*" >> "${traceFile}"
home_arg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --home) home_arg="$2"; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$home_arg/.codex/bin" "$home_arg/.local/bin"
printf '#!/bin/sh\necho 0.172.0\n' > "$home_arg/.codex/bin/codex"
printf '#!/bin/sh\necho 2.1.332\n' > "$home_arg/.local/bin/claude"
chmod 755 "$home_arg/.codex/bin/codex" "$home_arg/.local/bin/claude"
`,
        { mode: 0o755 },
      );

      // Hook runs non-blockingly and populates .codex/bin/codex + .local/bin/claude even when IMCODES_SKIP_OPENCODE=1
      const isoRun = join(root, 'iso-run');
      const homeRun = join(root, 'home-run');
      mkdirSync(join(isoRun, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
      execFileSync('cp', ['-R', `${rtDir}/.`, join(isoRun, 'daemon-runtime', 'releases', '0.9.5')]);
      const outRun = execFileSync(
        runnerPath,
        ['--isolated-root', isoRun, '--home', homeRun, '--confirm-fda-switch', '--no-service-control'],
        {
          env: {
            ...process.env,
            IMCODES_SKIP_OPENCODE: '1',
            IMCODES_DEFAULT_CLIS_INSTALL_HOOK: defaultHook,
          },
          encoding: 'utf8',
        },
      );
      expect(outRun).toContain('INSTALL_OK');
      expect(existsSync(join(homeRun, '.opencode', 'bin', 'opencode'))).toBe(false);
      expect(existsSync(join(homeRun, '.codex', 'bin', 'codex'))).toBe(true);
      expect(existsSync(join(homeRun, '.local', 'bin', 'claude'))).toBe(true);
      expect(readFileSync(traceFile, 'utf8')).toContain('--skip-opencode');

      // IMCODES_SKIP_AGENT_CLIS=1 skips all CLI installs cleanly
      const isoSkipAll = join(root, 'iso-skip-all');
      const homeSkipAll = join(root, 'home-skip-all');
      mkdirSync(join(isoSkipAll, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
      execFileSync('cp', ['-R', `${rtDir}/.`, join(isoSkipAll, 'daemon-runtime', 'releases', '0.9.5')]);
      execFileSync(
        runnerPath,
        ['--isolated-root', isoSkipAll, '--home', homeSkipAll, '--confirm-fda-switch', '--no-service-control'],
        {
          env: {
            ...process.env,
            IMCODES_SKIP_AGENT_CLIS: '1',
            IMCODES_DEFAULT_CLIS_INSTALL_HOOK: defaultHook,
          },
          encoding: 'utf8',
        },
      );
      expect(existsSync(join(homeSkipAll, '.codex'))).toBe(false);
      expect(existsSync(join(homeSkipAll, '.local', 'bin', 'claude'))).toBe(false);
      expect(existsSync(join(homeSkipAll, '.local', 'bin', 'agy'))).toBe(false);

      // Compiled install-default-agent-clis.js wires --home "$EFF_HOME" --skip-opencode --registry ... --no-fallback --isolated-test
      const isoNode = join(root, 'iso-default-node');
      const homeNode = join(root, 'home-default-node');
      mkdirSync(join(isoNode, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
      execFileSync('cp', ['-R', `${rtDir}/.`, join(isoNode, 'daemon-runtime', 'releases', '0.9.5')]);
      const nodeTrace = join(root, `default-node-${os}.log`);
      writeFileSync(
        join(isoNode, 'daemon-runtime', 'releases', '0.9.5', 'bin', 'node'),
        `#!/bin/sh\necho "NODE_CALL args=$*" >> "${nodeTrace}"\nexit 0\n`,
        { mode: 0o755 },
      );
      const outNode = execFileSync(
        runnerPath,
        ['--isolated-root', isoNode, '--home', homeNode, '--confirm-fda-switch', '--no-service-control'],
        {
          env: {
            ...process.env,
            IMCODES_SKIP_OPENCODE: '1',
            IMCODES_DEFAULT_CLIS_INSTALL_HOOK: '',
            IMCODES_NPM_REGISTRY: 'http://127.0.0.1:9',
            IMCODES_AGY_MANIFEST_BASE_URL: 'http://127.0.0.1:9',
          },
          encoding: 'utf8',
        },
      );
      expect(outNode).toContain('INSTALL_OK');
      const nodeTraceText = readFileSync(nodeTrace, 'utf8');
      expect(nodeTraceText).toContain('install-default-agent-clis.js');
      expect(nodeTraceText).toContain('--skip-opencode');
      expect(nodeTraceText).toContain('--isolated-test');
      expect(nodeTraceText).toContain('--no-fallback');

      // Symlinked .codex target refuses installation cleanly without failing installer
      const isoSym = join(root, 'iso-sym');
      const homeSym = join(root, 'home-sym');
      mkdirSync(join(isoSym, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
      mkdirSync(homeSym, { recursive: true });
      const decoy = join(root, 'decoy');
      mkdirSync(decoy, { recursive: true });
      symlinkSync(decoy, join(homeSym, '.codex'));
      execFileSync('cp', ['-R', `${rtDir}/.`, join(isoSym, 'daemon-runtime', 'releases', '0.9.5')]);
      const symRes = spawnSync(
        runnerPath,
        ['--isolated-root', isoSym, '--home', homeSym, '--confirm-fda-switch', '--no-service-control'],
        { env: { ...process.env, IMCODES_DEFAULT_CLIS_INSTALL_HOOK: defaultHook }, encoding: 'utf8' },
      );
      expect(symRes.status).toBe(0);
      expect(symRes.stderr).toContain('refusing symlinked agent CLI target path');
      expect(existsSync(join(decoy, 'bin', 'codex'))).toBe(false);
    }

    const ps1 = renderWindowsPhaseAInstallerPs1({ version: '2026.11.7132-dev.7022', cliWrapperContent: '@echo off\r\n' });
    expect(ps1).toContain('function Install-DefaultAgentClisBestEffort');
    expect(ps1).toContain('install-default-agent-clis.js');
    expect(ps1).toContain('DefaultAgentClisInstallHook');
    expect(ps1).toContain('IMCODES_SKIP_AGENT_CLIS');
    expect(ps1).toContain("$codexBinDir = Join-Path $codexBaseDir 'bin'");
    expect(ps1).toContain("$localBinDir = Join-Path $localBaseDir 'bin'");
    expect(ps1).toContain('function Test-WindowsCliPathsSafe');
    expect(ps1).toContain('[System.Management.Automation.PowerShell]::Create()');
  });

  it('runs POSIX default agent CLIs concurrently when unified JS is present and isolates single-CLI symlinks without blocking siblings', () => {
    const root = makeTempDir('imcodes-posix-conc-');
    const runnerPath = join(root, 'phase-a-linux.sh');
    writeFileSync(
      runnerPath,
      renderPosixPhaseARunnerScript({
        platform: 'linux',
        version: '0.9.5',
        cliWrapperContent: '#!/bin/sh\necho ok\n',
      }),
      { mode: 0o755 },
    );

    const rtDir = join(root, 'stage-rt');
    mkdirSync(join(rtDir, 'bin'), { recursive: true });
    mkdirSync(join(rtDir, 'package', 'dist', 'src', 'node'), { recursive: true });
    writeFileSync(join(rtDir, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: '0.9.5' }));
    writeFileSync(join(rtDir, 'package', 'dist', 'src', 'index.js'), 'console.log("ok");\n');
    writeFileSync(join(rtDir, 'package', 'dist', 'src', 'node', 'install-opencode-cli.js'), '// oc\n');
    writeFileSync(join(rtDir, 'package', 'dist', 'src', 'node', 'install-default-agent-clis.js'), '// default\n');
    const traceFile = join(root, 'unified-node.log');
    writeFileSync(
      join(rtDir, 'bin', 'node'),
      `#!/bin/sh\necho "NODE_CALL args=$*" >> "${traceFile}"\nexit 0\n`,
      { mode: 0o755 },
    );

    // 1. Symlinked .local/bin/claude only sets --skip-claude; codex, opencode, and agy are still passed to install-default-agent-clis.js!
    const isoSym = join(root, 'iso-single-sym');
    const homeSym = join(root, 'home-single-sym');
    const decoy = join(root, 'decoy');
    mkdirSync(join(isoSym, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
    execFileSync('cp', ['-R', `${rtDir}/.`, join(isoSym, 'daemon-runtime', 'releases', '0.9.5')]);
    mkdirSync(join(homeSym, '.local', 'bin'), { recursive: true });
    mkdirSync(decoy, { recursive: true });
    symlinkSync(decoy, join(homeSym, '.local', 'bin', 'claude'));

    const resSym = spawnSync(
      runnerPath,
      ['--isolated-root', isoSym, '--home', homeSym, '--confirm-fda-switch', '--no-service-control'],
      {
        env: {
          ...process.env,
          IMCODES_OPENCODE_INSTALL_HOOK: '',
          IMCODES_DEFAULT_CLIS_INSTALL_HOOK: '',
          IMCODES_NPM_REGISTRY: 'http://127.0.0.1:9',
          IMCODES_AGY_MANIFEST_BASE_URL: 'http://127.0.0.1:9',
        },
        encoding: 'utf8',
      },
    );
    expect(resSym.status).toBe(0);
    expect(resSym.stderr).toContain('refusing symlinked agent CLI target path (claude:');
    const traceText = readFileSync(traceFile, 'utf8');
    expect(traceText).toContain('install-default-agent-clis.js');
    expect(traceText).toContain('--skip-claude');
    expect(traceText).not.toContain('--skip-codex');
    expect(traceText).not.toContain('--skip-agy');
    expect(traceText).not.toContain('--skip-opencode');

    // 2. Hook mode runs slow OpenCode hook concurrently with fast default-CLIs hook (gate ensures deterministic ordering without fragile sleep race)
    const isoConc = join(root, 'iso-conc');
    const homeConc = join(root, 'home-conc');
    mkdirSync(join(isoConc, 'daemon-runtime', 'releases', '0.9.5'), { recursive: true });
    execFileSync('cp', ['-R', `${rtDir}/.`, join(isoConc, 'daemon-runtime', 'releases', '0.9.5')]);
    const orderFile = join(root, 'hook-order.log');
    const defaultReadyFlag = join(root, 'default-done.flag');
    const slowOcHook = join(root, 'slow-oc-hook.sh');
    const fastDefaultHook = join(root, 'fast-default-hook.sh');
    writeFileSync(
      slowOcHook,
      `#!/bin/sh\ni=0\nwhile [ ! -f "${defaultReadyFlag}" ] && [ "$i" -lt 100 ]; do\n  sleep 0.05\n  i=$((i + 1))\ndone\necho "OC_DONE" >> "${orderFile}"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      fastDefaultHook,
      `#!/bin/sh\necho "DEFAULT_DONE" >> "${orderFile}"\ntouch "${defaultReadyFlag}"\n`,
      { mode: 0o755 },
    );

    const resConc = execFileSync(
      runnerPath,
      ['--isolated-root', isoConc, '--home', homeConc, '--confirm-fda-switch', '--no-service-control'],
      {
        env: {
          ...process.env,
          IMCODES_OPENCODE_INSTALL_HOOK: slowOcHook,
          IMCODES_DEFAULT_CLIS_INSTALL_HOOK: fastDefaultHook,
        },
        encoding: 'utf8',
      },
    );
    expect(resConc).toContain('INSTALL_OK');
    const orderLines = readFileSync(orderFile, 'utf8').trim().split('\n');
    expect(orderLines).toEqual(['DEFAULT_DONE', 'OC_DONE']);

    // Verify Windows Add-InstalledCliUserPathEntries re-validates reparse-point safety before touching User PATH
    const winPs1 = renderWindowsPhaseAInstallerPs1({ version: '2026.11.7132-dev.7022', cliWrapperContent: '@echo off\r\n' });
    const addPathSection = winPs1.slice(
      winPs1.indexOf('function Add-InstalledCliUserPathEntries'),
      winPs1.indexOf('function Install-DefaultAgentClisBestEffort'),
    );
    expect(addPathSection).toContain("Test-WindowsCliPathsSafe 'OpenCode'");
    expect(addPathSection).toContain("Test-WindowsCliPathsSafe 'Codex'");
    expect(addPathSection).toContain("Test-WindowsCliPathsSafe 'Claude'");
    expect(addPathSection).toContain("Test-WindowsCliPathsSafe 'Antigravity'");
    expect(addPathSection).toContain('-Quiet');

    // Host Windows execution test: Add-InstalledCliUserPathEntries must ignore reparse/junction .codex\bin while keeping safe siblings
    if (process.platform === 'win32') {
      const winRoot = makeTempDir('imcodes-win-path-junction-');
      const fakeHome = join(winRoot, 'home');
      const outsideCodexBin = join(winRoot, 'outside-codex-bin');
      mkdirSync(join(fakeHome, '.codex'), { recursive: true });
      mkdirSync(outsideCodexBin, { recursive: true });
      writeFileSync(join(outsideCodexBin, 'codex.exe'), 'evil');
      execFileSync('cmd.exe', ['/c', 'mklink', '/J', join(fakeHome, '.codex', 'bin'), outsideCodexBin]);
      mkdirSync(join(fakeHome, '.local', 'bin'), { recursive: true });
      writeFileSync(join(fakeHome, '.local', 'bin', 'agy.exe'), 'safe');
      const psProbe = `
        $IsolatedRoot = ''
        $AllowSystemRoot = $true
        $RealProfile = '${fakeHome.replace(/'/g, "''")}'
        $recorded = @()
        function Write-InstallerLog([string]$M) {}
        function Add-UserPathEntry([string]$D) { $script:recorded += $D }
        function Test-PathHasReparsePoint([string]$P) {
          if (Test-Path -LiteralPath $P) { return [bool]((Get-Item -LiteralPath $P -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint) }
          return $false
        }
        ${winPs1.slice(winPs1.indexOf('function Test-WindowsCliPathsSafe'), winPs1.indexOf('function Install-DefaultAgentClisBestEffort'))}
        Add-InstalledCliUserPathEntries '${fakeHome.replace(/'/g, "''")}'
        $recorded -join ';'
      `;
      const res = execFileSync('powershell.exe', ['-NoProfile', '-Command', psProbe], { encoding: 'utf8' }).trim();
      expect(res.toLowerCase()).not.toContain('.codex\\bin');
      expect(res.toLowerCase()).toContain('.local\\bin');
    }
  });

  it('preserves non-matching abiProfile binaries in place (same inode/mtime/symlink), rejects corrupt/non-object credentials without parser, respects real nodeAbi, and upgrades edge when --edge-node-exe is staged on Linux .sh and .deb', async () => {
    const root = makeTempDir('imcodes-abi-preserve-');
    const linuxRt = createFakeRuntimeDir(root, 'linux', '1.0.0');
    const modernNodeBin = join(root, 'imcodes-node-modern');
    const edgeNodeBin = join(root, 'imcodes-node-edge');
    const glibcNodeBin = join(root, 'imcodes-node-linux-glibc217');
    writeFileSync(modernNodeBin, '#!/bin/sh\necho MODERN_NODE_1_0_0\n', { mode: 0o755 });
    writeFileSync(edgeNodeBin, '#!/bin/sh\necho EDGE_NODE_1_0_0\n', { mode: 0o755 });
    writeFileSync(glibcNodeBin, '#!/bin/sh\necho GLIBC217_NODE_1_0_0\n', { mode: 0o755 });

    // 1. Standard Linux installer without --edge-node-exe preserves existing edge, linux-glibc217, corrupt, and non-object credential.json binaries IN PLACE (no rewrite)
    const stdOutDir = join(root, 'out-std');
    const stdBuilt = await buildLinuxInstallers({
      arch: 'x64',
      version: '1.0.0',
      runtimeDir: linuxRt,
      nodeExe: modernNodeBin,
      outDir: stdOutDir,
      skipDeb: !HAS_DPKG_DEB,
    });

    for (const [label, credBody] of [
      ['edge', '{"nodeId":"1111111111","token":"t","abiProfile":"edge"}'],
      ['glibc217', '{"nodeId":"2222222222","token":"t","abiProfile":"linux-glibc217"}'],
      ['corrupt', '{corrupt-json'],
      ['scalar', '"edge"'],
      ['array', '["edge"]'],
      ['nullabi', '{"nodeId":"1","abiProfile":null}'],
    ] as const) {
      const iso = join(root, `iso-sh-${label}`);
      const home = join(root, `home-sh-${label}`);
      mkdirSync(join(iso, 'controlled-node'), { recursive: true });
      mkdirSync(home, { recursive: true });
      const existingNode = join(iso, 'controlled-node', 'imcodes-node');
      const sentinelContent = `#!/bin/sh\necho EXISTING_${label.toUpperCase()}\n`;
      writeFileSync(existingNode, sentinelContent, { mode: 0o755 });
      const fixedPast = new Date(Date.now() - 120_000);
      utimesSync(existingNode, fixedPast, fixedPast);
      const beforeStat = lstatSync(existingNode);
      writeFileSync(join(iso, 'controlled-node', 'credential.json'), credBody, 'utf8');

      const out = execFileSync(
        stdBuilt.shPath,
        ['--isolated-root', iso, '--home', home, '--no-service-control'],
        { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' },
      );
      expect(out).toContain('INSTALL_OK');
      const afterStat = lstatSync(existingNode);
      expect(afterStat.ino).toBe(beforeStat.ino);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
      expect(readFileSync(existingNode, 'utf8')).toBe(sentinelContent);
    }

    // Existing symlinked imcodes-node on ABI mismatch must NOT be removed/recreated by .sh
    {
      const isoSym = join(root, 'iso-sh-sym-edge');
      const homeSym = join(root, 'home-sh-sym-edge');
      mkdirSync(join(isoSym, 'controlled-node'), { recursive: true });
      mkdirSync(homeSym, { recursive: true });
      const symTarget = join(isoSym, 'controlled-node', 'imcodes-edge-real');
      writeFileSync(symTarget, '#!/bin/sh\necho SYMLINK_EDGE\n', { mode: 0o755 });
      const existingLink = join(isoSym, 'controlled-node', 'imcodes-node');
      symlinkSync(symTarget, existingLink);
      writeFileSync(
        join(isoSym, 'controlled-node', 'credential.json'),
        '{"nodeId":"sym1","token":"t","abiProfile":"edge"}',
        'utf8',
      );
      const beforeLinkStat = lstatSync(existingLink);
      execFileSync(
        stdBuilt.shPath,
        ['--isolated-root', isoSym, '--home', homeSym, '--no-service-control'],
        { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' },
      );
      const afterLinkStat = lstatSync(existingLink);
      expect(afterLinkStat.isSymbolicLink()).toBe(true);
      expect(afterLinkStat.ino).toBe(beforeLinkStat.ino);
      expect(readlinkSync(existingLink)).toBe(symTarget);
    }

    // Nested metadata.abiProfile without top-level abiProfile resolves to modern (NOT edge) and upgrades normally
    {
      const isoNested = join(root, 'iso-sh-nested');
      const homeNested = join(root, 'home-sh-nested');
      mkdirSync(join(isoNested, 'controlled-node'), { recursive: true });
      mkdirSync(homeNested, { recursive: true });
      const existingNode = join(isoNested, 'controlled-node', 'imcodes-node');
      writeFileSync(existingNode, '#!/bin/sh\necho OLD_MODERN\n', { mode: 0o755 });
      writeFileSync(
        join(isoNested, 'controlled-node', 'credential.json'),
        '{"nodeId":"3333333333","metadata":{"abiProfile":"edge"}}',
        'utf8',
      );
      execFileSync(stdBuilt.shPath, ['--isolated-root', isoNested, '--home', homeNested, '--no-service-control'], {
        env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' },
        encoding: 'utf8',
      });
      expect(readFileSync(existingNode, 'utf8')).toContain('MODERN_NODE_1_0_0');
    }

    // Legacy modern credential.json with linux-glibc217 --node-exe must preserve modern binary instead of mislabeling glibc217 as modern
    const glibcBuilt = await buildLinuxInstallers({
      arch: 'x64',
      version: '1.0.0',
      runtimeDir: linuxRt,
      nodeExe: glibcNodeBin,
      outDir: join(root, 'out-glibc'),
      skipDeb: true,
    });
    {
      const isoModKeep = join(root, 'iso-sh-modern-vs-glibc');
      const homeModKeep = join(root, 'home-sh-modern-vs-glibc');
      mkdirSync(join(isoModKeep, 'controlled-node'), { recursive: true });
      mkdirSync(homeModKeep, { recursive: true });
      const existingNode = join(isoModKeep, 'controlled-node', 'imcodes-node');
      writeFileSync(existingNode, '#!/bin/sh\necho KEEP_MODERN\n', { mode: 0o755 });
      const beforeStat = lstatSync(existingNode);
      writeFileSync(join(isoModKeep, 'controlled-node', 'credential.json'), '{"nodeId":"m1","token":"t"}', 'utf8');
      execFileSync(glibcBuilt.shPath, ['--isolated-root', isoModKeep, '--home', homeModKeep, '--no-service-control'], {
        env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' },
        encoding: 'utf8',
      });
      expect(lstatSync(existingNode).ino).toBe(beforeStat.ino);
      expect(readFileSync(existingNode, 'utf8')).toBe('#!/bin/sh\necho KEEP_MODERN\n');

      // Same glibc217 installer DOES upgrade a linux-glibc217 node
      const isoGlibcUpgrade = join(root, 'iso-sh-glibc-upgrade');
      const homeGlibcUpgrade = join(root, 'home-sh-glibc-upgrade');
      mkdirSync(join(isoGlibcUpgrade, 'controlled-node'), { recursive: true });
      mkdirSync(homeGlibcUpgrade, { recursive: true });
      const upgradeGlibcPath = join(isoGlibcUpgrade, 'controlled-node', 'imcodes-node');
      writeFileSync(upgradeGlibcPath, '#!/bin/sh\necho OLD_GLIBC217\n', { mode: 0o755 });
      writeFileSync(
        join(isoGlibcUpgrade, 'controlled-node', 'credential.json'),
        '{"nodeId":"g1","token":"t","abiProfile":"linux-glibc217"}',
        'utf8',
      );
      execFileSync(glibcBuilt.shPath, ['--isolated-root', isoGlibcUpgrade, '--home', homeGlibcUpgrade, '--no-service-control'], {
        env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' },
        encoding: 'utf8',
      });
      expect(readFileSync(upgradeGlibcPath, 'utf8')).toContain('GLIBC217_NODE_1_0_0');
    }

    // 2. Linux installer WITH --edge-node-exe upgrades abiProfile=edge and supports rollback
    const edgeOutDir = join(root, 'out-edge');
    const edgeBuilt = await buildLinuxInstallers({
      arch: 'x64',
      version: '1.0.0',
      runtimeDir: linuxRt,
      nodeExe: modernNodeBin,
      edgeNodeExe: edgeNodeBin,
      outDir: edgeOutDir,
      skipDeb: !HAS_DPKG_DEB,
    });

    const isoUpgrade = join(root, 'iso-sh-edge-upgrade');
    const homeUpgrade = join(root, 'home-sh-edge-upgrade');
    mkdirSync(join(isoUpgrade, 'controlled-node'), { recursive: true });
    mkdirSync(homeUpgrade, { recursive: true });
    const upgradeNodePath = join(isoUpgrade, 'controlled-node', 'imcodes-node');
    const oldEdgeContent = '#!/bin/sh\necho OLD_EDGE\n';
    writeFileSync(upgradeNodePath, oldEdgeContent, { mode: 0o755 });
    writeFileSync(
      join(isoUpgrade, 'controlled-node', 'credential.json'),
      '{"nodeId":"4444444444","token":"t","abiProfile":"edge"}',
      'utf8',
    );
    execFileSync(
      edgeBuilt.shPath,
      ['--isolated-root', isoUpgrade, '--home', homeUpgrade, '--no-service-control'],
      { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' },
    );
    expect(readFileSync(upgradeNodePath, 'utf8')).toContain('EDGE_NODE_1_0_0');
    execFileSync(
      edgeBuilt.shPath,
      ['--isolated-root', isoUpgrade, '--home', homeUpgrade, '--rollback', join(isoUpgrade, 'rollback-snapshot')],
      { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' },
    );
    expect(readFileSync(upgradeNodePath, 'utf8')).toBe(oldEdgeContent);

    if (HAS_DPKG_DEB && stdBuilt.debPath && edgeBuilt.debPath) {
      const debContents = execFileSync('dpkg-deb', ['--contents', edgeBuilt.debPath], { encoding: 'utf8' });
      expect(debContents).toContain('./var/lib/imcodes-node/imcodes-node');
      expect(debContents).toContain('./usr/share/imcodes/controlled-node-staging/imcodes-node.abi');
      expect(debContents).toContain('./usr/share/imcodes/controlled-node-staging/imcodes-node-edge');

      // Simulate dpkg preinst -> Payload unpack overwrite -> postinst for standard .deb (preserves edge)
      const debExtract = join(root, 'deb-extract-std');
      const debControl = join(root, 'deb-control-std');
      execFileSync('dpkg-deb', ['-x', stdBuilt.debPath, debExtract]);
      execFileSync('dpkg-deb', ['-e', stdBuilt.debPath, debControl]);
      const isoDeb = join(root, 'iso-deb-edge');
      const homeDeb = join(root, 'home-deb-edge');
      mkdirSync(join(isoDeb, 'controlled-node'), { recursive: true });
      mkdirSync(homeDeb, { recursive: true });
      const debNodePath = join(isoDeb, 'controlled-node', 'imcodes-node');
      const debOldEdge = '#!/bin/sh\necho DEB_OLD_EDGE\n';
      writeFileSync(debNodePath, debOldEdge, { mode: 0o755 });
      writeFileSync(
        join(isoDeb, 'controlled-node', 'credential.json'),
        '{"nodeId":"6666666666","token":"t","abiProfile":"edge"}',
        'utf8',
      );
      execFileSync(
        '/bin/sh',
        [join(debControl, 'preinst'), '--isolated-root', isoDeb, '--home', homeDeb, '--no-service-control'],
        { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' },
      );
      mkdirSync(join(isoDeb, 'daemon-runtime', 'releases', '1.0.0'), { recursive: true });
      execFileSync('cp', ['-Rp', `${join(debExtract, 'opt', 'imcodes', 'daemon-runtime', 'releases', '1.0.0')}/.`, join(isoDeb, 'daemon-runtime', 'releases', '1.0.0')]);
      execFileSync('cp', ['-Rp', `${join(debExtract, 'usr', 'share', 'imcodes', 'controlled-node-staging')}`, join(isoDeb, 'controlled-node-staging')]);
      writeFileSync(debNodePath, readFileSync(join(debExtract, 'var', 'lib', 'imcodes-node', 'imcodes-node')));
      execFileSync(
        '/bin/sh',
        [
          join(debExtract, 'usr', 'share', 'imcodes', 'phase-a-runner.sh'),
          '--phase',
          'postinst',
          '--isolated-root',
          isoDeb,
          '--home',
          homeDeb,
          '--probe-runtime-dir',
          join(isoDeb, 'daemon-runtime', 'releases', '1.0.0'),
          '--no-service-control',
        ],
        { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' },
      );
      expect(readFileSync(debNodePath, 'utf8')).toBe(debOldEdge);
    }
  }, 120_000);

  it('fails closed to unknown in POSIX runner when no JSON parser is available on PATH (preserving existing imcodes-node)', () => {
    const root = makeTempDir('imcodes-posix-noparser-');
    const fakeRt = createFakeRuntimeDir(root, 'linux', '1.0.0');
    const runnerPath = join(root, 'phase-a-runner.sh');
    writeFileSync(
      runnerPath,
      renderPosixPhaseARunnerScript({ platform: 'linux', version: '1.0.0', cliWrapperContent: '#!/bin/sh\n' }),
      { mode: 0o755 },
    );

    const stagedDefault = join(root, 'staged-modern');
    const stagingDir = join(root, 'controlled-node-staging');
    writeFileSync(stagedDefault, '#!/bin/sh\necho NEW_MODERN\n', { mode: 0o755 });
    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(
      join(stagingDir, 'staged-node.json'),
      JSON.stringify({ schemaVersion: 1, hasDefault: true, defaultAbi: 'modern', hasEdge: false }),
      'utf8',
    );

    // Copy only sh/cp/mv/chmod/tr/mkdir/grep/dirname/pwd/uname/id/rm/ln/readlink into isolated PATH so neither node nor python3 exists
    const minimalBin = join(root, 'min-bin');
    mkdirSync(minimalBin, { recursive: true });
    for (const tool of ['sh', 'cp', 'mv', 'chmod', 'tr', 'mkdir', 'grep', 'dirname', 'basename', 'pwd', 'uname', 'id', 'rm', 'ln', 'readlink', 'cat', 'find', 'sed', 'awk', 'base64', 'cut', 'stat', 'sleep', 'ps', 'kill', 'expr', 'wc']) {
      for (const dir of ['/bin', '/usr/bin']) {
        if (existsSync(join(dir, tool))) {
          symlinkSync(join(dir, tool), join(minimalBin, tool));
          break;
        }
      }
    }

    for (const [label, credBody] of [
      ['broken', '{broken'],
      ['nested', '{"metadata":{"abiProfile":"edge"}}'],
      ['valid-noprofile', '{"nodeId":"1"}'],
    ] as const) {
      const iso = join(root, `iso-${label}`);
      const home = join(root, `home-${label}`);
      mkdirSync(join(iso, 'controlled-node'), { recursive: true });
      mkdirSync(join(iso, 'daemon-runtime', 'releases', '1.0.0'), { recursive: true });
      execFileSync('cp', ['-Rp', `${fakeRt}/.`, join(iso, 'daemon-runtime', 'releases', '1.0.0')]);
      mkdirSync(home, { recursive: true });
      const nodePath = join(iso, 'controlled-node', 'imcodes-node');
      const sentinel = `#!/bin/sh\necho KEEP_${label}\n`;
      writeFileSync(nodePath, sentinel, { mode: 0o755 });
      const beforeStat = lstatSync(nodePath);
      writeFileSync(join(iso, 'controlled-node', 'credential.json'), credBody, 'utf8');

      const out = execFileSync(
        '/bin/sh',
        [
          runnerPath,
          '--phase',
          'postinstall',
          '--isolated-root',
          iso,
          '--home',
          home,
          '--probe-runtime-dir',
          join(iso, 'daemon-runtime', 'releases', '1.0.0'),
          '--staged-node-dir',
          stagingDir,
          '--staged-default-node',
          stagedDefault,
          '--node-preserve-in-place',
          '--no-service-control',
        ],
        {
          env: { PATH: minimalBin, HOME: process.env.HOME ?? '/tmp', IMCODES_SKIP_AGENT_CLIS: '1' },
          encoding: 'utf8',
        },
      );
      expect(out).toContain('INSTALL_OK');
      expect(lstatSync(nodePath).ino).toBe(beforeStat.ino);
      expect(readFileSync(nodePath, 'utf8')).toBe(sentinel);
    }

    // Explicit clean install (NO credential.json) MUST still install default --node-exe even with staged-node.json present and no JSON parser on PATH
    {
      const isoClean = join(root, 'iso-clean-noparser');
      const homeClean = join(root, 'home-clean-noparser');
      mkdirSync(join(isoClean, 'controlled-node'), { recursive: true });
      mkdirSync(join(isoClean, 'daemon-runtime', 'releases', '1.0.0'), { recursive: true });
      execFileSync('cp', ['-Rp', `${fakeRt}/.`, join(isoClean, 'daemon-runtime', 'releases', '1.0.0')]);
      mkdirSync(homeClean, { recursive: true });
      writeFileSync(join(stagingDir, 'imcodes-node.abi'), 'modern\n', 'utf8');

      const outClean = execFileSync(
        '/bin/sh',
        [
          runnerPath,
          '--phase',
          'postinstall',
          '--isolated-root',
          isoClean,
          '--home',
          homeClean,
          '--probe-runtime-dir',
          join(isoClean, 'daemon-runtime', 'releases', '1.0.0'),
          '--staged-node-dir',
          stagingDir,
          '--staged-default-node',
          stagedDefault,
          '--node-preserve-in-place',
          '--no-service-control',
        ],
        {
          env: { PATH: minimalBin, HOME: process.env.HOME ?? '/tmp', IMCODES_SKIP_AGENT_CLIS: '1' },
          encoding: 'utf8',
        },
      );
      expect(outClean).toContain('INSTALL_OK scenario=clean');
      const installedCleanBin = join(isoClean, 'controlled-node', 'imcodes-node');
      expect(existsSync(installedCleanBin)).toBe(true);
      expect(readFileSync(installedCleanBin, 'utf8')).toContain('NEW_MODERN');
    }
  });

  it('preserves edge binary on macOS .pkg install without --edge-node-exe, ignores leftover edge binary, and upgrades when --edge-node-exe is staged', async () => {
    const root = makeTempDir('imcodes-mac-abi-preserve-');
    const modernNodeBin = join(root, 'imcodes-node-modern');
    const edgeNodeBin = join(root, 'imcodes-node-edge');
    writeFileSync(modernNodeBin, '#!/bin/sh\necho MODERN_NODE_1_0_0\n', { mode: 0o755 });
    writeFileSync(edgeNodeBin, '#!/bin/sh\necho EDGE_NODE_1_0_0\n', { mode: 0o755 });
    const macRt = createFakeRuntimeDir(root, 'darwin', '1.0.0');
    const macStdStage = await buildMacosInstaller({
      arch: 'arm64',
      version: '1.0.0',
      runtimeDir: macRt,
      nodeExe: modernNodeBin,
      stageDir: join(root, 'mac-stage-std'),
      emitStageOnly: true,
    });
    expect(
      readFileSync(
        join(macStdStage.stageDir, 'runtime-root', 'Library', 'Application Support', 'imcodes', 'controlled-node-staging', 'imcodes-node.abi'),
        'utf8',
      ).trim(),
    ).toBe('modern');
    expect(
      existsSync(
        join(macStdStage.stageDir, 'runtime-root', 'Library', 'Application Support', 'imcodes', 'controlled-node-staging', 'imcodes-node-edge'),
      ),
    ).toBe(false);

    const macEdgeStage = await buildMacosInstaller({
      arch: 'arm64',
      version: '1.0.0',
      runtimeDir: macRt,
      nodeExe: modernNodeBin,
      edgeNodeExe: edgeNodeBin,
      stageDir: join(root, 'mac-stage-edge'),
      emitStageOnly: true,
    });
    expect(
      existsSync(
        join(macEdgeStage.stageDir, 'runtime-root', 'Library', 'Application Support', 'imcodes', 'controlled-node-staging', 'imcodes-node-edge'),
      ),
    ).toBe(true);

    // Simulate Apple Installer preinstall -> payload unpack overwrite -> postinstall on macOS edge node (standard pkg without edge payload)
    const macIso = join(root, 'mac-iso-edge');
    const macHome = join(root, 'mac-home-edge');
    mkdirSync(join(macIso, 'controlled-node'), { recursive: true });
    mkdirSync(join(macIso, 'daemon-runtime', 'releases', '1.0.0'), { recursive: true });
    mkdirSync(macHome, { recursive: true });
    const macNodePath = join(macIso, 'controlled-node', 'imcodes-node');
    const macOldEdge = '#!/bin/sh\necho MAC_OLD_EDGE\n';
    writeFileSync(macNodePath, macOldEdge, { mode: 0o755 });
    writeFileSync(
      join(macIso, 'controlled-node', 'credential.json'),
      '{"nodeId":"5555555555","token":"t","abiProfile":"edge"}',
      'utf8',
    );
    const macRunner = join(macStdStage.scriptsDir, 'phase-a-runner.sh');
    execFileSync(
      '/bin/sh',
      [macRunner, '--phase', 'preinstall', '--isolated-root', macIso, '--home', macHome, '--probe-runtime-dir', join(macIso, 'daemon-runtime', 'releases', '1.0.0'), '--no-service-control'],
      { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' },
    );
    // Simulate pkg Payload unpack overwriting imcodes-node with modern binary (using standard pkg staged-node.json with hasEdge=false)
    // Even if a leftover imcodes-node-edge exists on disk from a prior install, hasEdge: false must NOT install it!
    execFileSync('cp', ['-Rp', `${macRt}/.`, join(macIso, 'daemon-runtime', 'releases', '1.0.0')]);
    writeFileSync(macNodePath, '#!/bin/sh\necho MODERN_OVERWRITE\n', { mode: 0o755 });
    execFileSync('cp', [
      '-Rp',
      join(macStdStage.stageDir, 'runtime-root', 'Library', 'Application Support', 'imcodes', 'controlled-node-staging'),
      join(macIso, 'controlled-node-staging'),
    ]);
    writeFileSync(join(macIso, 'controlled-node-staging', 'imcodes-node-edge'), '#!/bin/sh\necho LEFTOVER_EDGE\n', {
      mode: 0o755,
    });
    execFileSync(
      '/bin/sh',
      [macRunner, '--phase', 'postinstall', '--isolated-root', macIso, '--home', macHome, '--probe-runtime-dir', join(macIso, 'daemon-runtime', 'releases', '1.0.0'), '--no-service-control'],
      { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' },
    );
    expect(readFileSync(macNodePath, 'utf8')).toBe(macOldEdge);

    // Now simulate upgrade with --edge-node-exe package (staged-node.json hasEdge=true)
    rmSync(join(macIso, 'controlled-node-staging'), { recursive: true, force: true });
    execFileSync('cp', [
      '-Rp',
      join(macEdgeStage.stageDir, 'runtime-root', 'Library', 'Application Support', 'imcodes', 'controlled-node-staging'),
      join(macIso, 'controlled-node-staging'),
    ]);
    execFileSync(
      '/bin/sh',
      [macRunner, '--phase', 'postinstall', '--isolated-root', macIso, '--home', macHome, '--probe-runtime-dir', join(macIso, 'daemon-runtime', 'releases', '1.0.0'), '--no-service-control'],
      { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' },
    );
    expect(readFileSync(macNodePath, 'utf8')).toContain('EDGE_NODE_1_0_0');

    // Verify P0-5: postinstall reads /dev/console directly (ignoring env overrides / SUDO_USER / DOAS_USER) via stubbed stat/id on PATH.
    const macScript = readFileSync(macRunner, 'utf8');
    expect(macScript).toContain('aidesk_uid="$(resolve_macos_console_gui_uid)"');
    expect(macScript).toContain('run_launchctl asuser "$aidesk_uid" /usr/bin/open -a "$aidesk_app"');
    expect(macScript).not.toContain('IMCODES_CONSOLE_USER');
    const resolveFn = macScript.slice(
      macScript.indexOf('resolve_macos_console_gui_uid() {'),
      macScript.indexOf('resolve_target_owner_spec() {'),
    );
    const consoleStubDir = join(root, 'console-stubs');
    mkdirSync(consoleStubDir, { recursive: true });
    writeFileSync(
      join(consoleStubDir, 'stat'),
      '#!/bin/sh\nif [ "$*" = "-f %Su /dev/console" ]; then printf "%s\\n" "${TEST_FAKE_CONSOLE_OWNER:-}"; exit 0; fi\nexec /usr/bin/stat "$@"\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(consoleStubDir, 'id'),
      '#!/bin/sh\nif [ "$1" = "-u" ] && [ "$2" = "alice" ]; then printf "502\\n"; exit 0; fi\nif [ "$1" = "-u" ] && [ "$2" = "root" ]; then printf "0\\n"; exit 0; fi\nexit 1\n',
      { mode: 0o755 },
    );
    const stubPath = `${consoleStubDir}:/usr/bin:/bin`;
    for (const badConsoleOwner of ['', 'root', 'loginwindow', '_mbsetupuser', 'unknown_user']) {
      expect(() => execFileSync('/bin/sh', ['-c', `PLATFORM=darwin\n${resolveFn}\nresolve_macos_console_gui_uid`], {
        env: { ...process.env, PATH: stubPath, SUDO_USER: 'alice', DOAS_USER: 'alice', IMCODES_CONSOLE_USER: 'alice', TEST_FAKE_CONSOLE_OWNER: badConsoleOwner },
        encoding: 'utf8',
      })).toThrow();
    }
    const gotUid = execFileSync('/bin/sh', ['-c', `PLATFORM=darwin\n${resolveFn}\nresolve_macos_console_gui_uid`], {
      env: { ...process.env, PATH: stubPath, SUDO_USER: 'different_sudo_user', DOAS_USER: 'different_doas_user', IMCODES_CONSOLE_USER: 'root', TEST_FAKE_CONSOLE_OWNER: 'alice' },
      encoding: 'utf8',
    }).trim();
    expect(gotUid).toBe('502');
  });

  it('stages Windows controlled-node-staging, restores IsIsolatedInstall direct [Files], rejects non-object credentials, and tracks --edge-node-exe / --node-abi cleanly', async () => {
    expect(parseCliArgs(['--edge-node-exe', 'C:\\tmp\\edge.exe', '--node-abi', 'linux-glibc217'])).toMatchObject({
      edgeNodeExe: 'C:\\tmp\\edge.exe',
      nodeAbi: 'linux-glibc217',
    });

    const root = makeTempDir('imcodes-win-abi-shortcuts-');
    const winRt = createFakeRuntimeDir(root, 'win32', '1.0.0');
    const modernExe = join(root, 'imcodes-node.exe');
    const edgeExe = join(root, 'imcodes-node-edge.exe');
    const compatExe = join(root, 'imcodes-node-linux-glibc217');
    writeFileSync(modernExe, 'modern-win-exe');
    writeFileSync(edgeExe, 'edge-win-exe');
    writeFileSync(compatExe, 'glibc217-exe');
    writeFileSync(
      `${compatExe}.manifest.json`,
      JSON.stringify({ schemaVersion: 1, artifact: { fileName: 'imcodes-node-linux-glibc217', abiProfile: 'linux-glibc217' } }),
      'utf8',
    );

    const stdBuilt = await buildWindowsInstaller({
      version: '1.0.0',
      runtimeDir: winRt,
      nodeExe: modernExe,
      outDir: join(root, 'win-out-std'),
    });
    const stdIss = readFileSync(stdBuilt.issPath, 'utf8');
    expect(stdIss).toContain('Source: "stage\\controlled-node\\imcodes-node.exe"; DestDir: "{code:GetNodeRoot}"; Flags: ignoreversion; Check: IsIsolatedInstall');
    expect(stdIss).toContain('Source: "stage\\controlled-node\\imcodes-node.exe"; DestDir: "{app}\\controlled-node-staging"; Flags: ignoreversion; Check: IsNotIsolatedInstall');
    expect(stdIss).toContain('Type: files; Name: "{app}\\controlled-node-staging\\imcodes-node-edge.exe"; Check: IsNotIsolatedInstall');
    expect(stdIss).toContain('-DefaultNodeAbi ""modern""');
    expect(stdIss).not.toContain('-AllowStagedEdgeNode');

    const edgeBuilt = await buildWindowsInstaller({
      version: '1.0.0',
      runtimeDir: winRt,
      nodeExe: modernExe,
      edgeNodeExe: edgeExe,
      outDir: join(root, 'win-out-edge'),
    });
    const edgeIss = readFileSync(edgeBuilt.issPath, 'utf8');
    expect(edgeIss).toContain('Source: "stage\\controlled-node-staging\\imcodes-node-edge.exe"; DestDir: "{app}\\controlled-node-staging"; Flags: ignoreversion; Check: IsNotIsolatedInstall');
    expect(edgeIss).toContain('-AllowStagedEdgeNode');
    expect(edgeIss).toContain('-StartMenuShortcutPath ""{userprograms}\\aiDesk.to by IM.codes.lnk""');
    expect(edgeIss).toContain('-DesktopShortcutPath ""{userdesktop}\\aiDesk.to by IM.codes.lnk""');
    expect(edgeIss).toContain("ExpandConstant('{userprograms}\\aiDesk.to by IM.codes.lnk')");
    expect(edgeIss).toContain("ExpandConstant('{userdesktop}\\aiDesk.to by IM.codes.lnk')");

    const compatBuilt = await buildWindowsInstaller({
      version: '1.0.0',
      runtimeDir: winRt,
      nodeExe: compatExe,
      outDir: join(root, 'win-out-compat'),
    });
    expect(readFileSync(compatBuilt.issPath, 'utf8')).toContain('-DefaultNodeAbi ""linux-glibc217""');

    const ps1Text = readFileSync(edgeBuilt.ps1Path, 'utf8');
    expect(ps1Text).toContain('PSCustomObject');
    expect(ps1Text).toContain('IDictionary');
    expect(ps1Text).toContain("$_.Name -ceq 'abiProfile'");
    expect(ps1Text).toContain("$entry.Key -ceq 'abiProfile'");
    expect(ps1Text).toContain('function Install-ControlledNodeBinary');
    expect(ps1Text).toContain('$ensureShortcut = ($plan.scenario -ne \'dev_symlink_exempt\')');
    expect(ps1Text).toContain('Sync-WindowsAideskShortcut $StartMenuShortcutPath $installedNodeExe \'--open-local-panel\' $shortcutIconLocation $ensureShortcut');
    expect(ps1Text).toContain('Sync-WindowsAideskShortcut $DesktopShortcutPath $installedNodeExe \'--open-local-panel\' $shortcutIconLocation $ensureShortcut');
  });

  it.runIf(process.platform === 'win32')(
    'runs Windows PostInstall & Rollback for ABI preservation (edge/glibc217/non-object/leftover-edge), --edge-node-exe upgrade, and partial_preserve/legacy_broken_takeover/dev_symlink_exempt shortcuts',
    async () => {
      const root = makeTempDir('imcodes-win-runtime-abi-');
      const winRt = createFakeRuntimeDir(root, 'win32', '1.0.0');
      const modernExe = join(root, 'imcodes-node.exe');
      const edgeExe = join(root, 'imcodes-node-edge.exe');
      writeFileSync(modernExe, 'modern-win-exe');
      writeFileSync(edgeExe, 'edge-win-exe');
      const built = await buildWindowsInstaller({
        version: '1.0.0',
        runtimeDir: winRt,
        nodeExe: modernExe,
        edgeNodeExe: edgeExe,
        outDir: join(root, 'win-out'),
      });
      const stagedDir = join(root, 'staged-node');
      mkdirSync(stagedDir, { recursive: true });
      writeFileSync(join(stagedDir, 'imcodes-node.exe'), 'modern-staged');
      writeFileSync(join(stagedDir, 'imcodes-node-edge.exe'), 'new-edge-binary');

      const setupWinCase = (name: string) => {
        const iso = join(root, `iso-${name}`);
        const home = join(root, `home-${name}`);
        mkdirSync(join(iso, 'controlled-node'), { recursive: true });
        mkdirSync(join(iso, 'daemon-runtime', 'releases', '1.0.0'), { recursive: true });
        execFileSync('cmd.exe', ['/c', 'xcopy', '/E', '/I', '/Y', winRt, join(iso, 'daemon-runtime', 'releases', '1.0.0')]);
        mkdirSync(join(home, '.imcodes'), { recursive: true });
        return {
          iso,
          home,
          nodeExe: join(iso, 'controlled-node', 'imcodes-node.exe'),
          credPath: join(iso, 'controlled-node', 'credential.json'),
          startSc: join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'aiDesk.to by IM.codes.lnk'),
          deskSc: join(home, 'Desktop', 'aiDesk.to by IM.codes.lnk'),
        };
      };

      // 1. partial_preserve + edge/glibc217/non-object/corrupt WITHOUT -AllowStagedEdgeNode (even with imcodes-node-edge.exe present on disk!)
      for (const [label, credBody] of [
        ['edge', '{"nodeId":"123","token":"tok","abiProfile":"edge"}'],
        ['glibc217', '{"nodeId":"124","token":"tok","abiProfile":"linux-glibc217"}'],
        ['scalar', '"edge"'],
        ['corrupt', '{broken'],
      ] as const) {
        const c = setupWinCase(`partial-${label}`);
        writeFileSync(c.nodeExe, `keep-${label}`);
        writeFileSync(c.credPath, credBody);
        writeFileSync(join(c.home, '.imcodes', 'server.json'), '{"serverId":"s","workerUrl":"https://app.im.codes","token":"t"}');
        const out = execFileSync('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', built.ps1Path,
          '-Mode', 'PostInstall', '-SkipOpenCode', '-IsolatedRoot', c.iso, '-HomeDir', c.home,
          '-StagedNodeDir', stagedDir, '-DefaultNodeAbi', 'modern',
          '-StartMenuShortcutPath', c.startSc, '-DesktopShortcutPath', c.deskSc,
        ], { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' });
        expect((JSON.parse(out.trim()) as { scenario: string }).scenario).toBe('partial_preserve');
        expect(readFileSync(c.nodeExe, 'utf8')).toBe(`keep-${label}`);
        expect(existsSync(c.startSc)).toBe(true);
        expect(existsSync(c.deskSc)).toBe(true);
      }

      // 1b. Wrong-cased AbiProfile field is ignored just like Node runtime (treated as modern even when -AllowStagedEdgeNode is set)
      {
        const c = setupWinCase('partial-wrongcase-abi');
        writeFileSync(c.nodeExe, 'old-modern');
        writeFileSync(c.credPath, '{"nodeId":"125","token":"tok","AbiProfile":"edge"}');
        writeFileSync(join(c.home, '.imcodes', 'server.json'), '{"serverId":"s","workerUrl":"https://app.im.codes","token":"t"}');
        const out = execFileSync('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', built.ps1Path,
          '-Mode', 'PostInstall', '-SkipOpenCode', '-IsolatedRoot', c.iso, '-HomeDir', c.home,
          '-StagedNodeDir', stagedDir, '-DefaultNodeAbi', 'modern', '-AllowStagedEdgeNode',
          '-StartMenuShortcutPath', c.startSc, '-DesktopShortcutPath', c.deskSc,
        ], { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' });
        expect((JSON.parse(out.trim()) as { scenario: string }).scenario).toBe('partial_preserve');
        expect(readFileSync(c.nodeExe, 'utf8')).toBe('modern-staged');
      }

      // 2. partial_preserve + modern node vs DefaultNodeAbi=linux-glibc217 must preserve modern binary
      {
        const c = setupWinCase('modern-vs-glibc');
        writeFileSync(c.nodeExe, 'keep-modern');
        writeFileSync(c.credPath, '{"nodeId":"m1","token":"t"}');
        writeFileSync(join(c.home, '.imcodes', 'server.json'), '{"serverId":"s","workerUrl":"https://app.im.codes","token":"t"}');
        const out = execFileSync('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', built.ps1Path,
          '-Mode', 'PostInstall', '-SkipOpenCode', '-IsolatedRoot', c.iso, '-HomeDir', c.home,
          '-StagedNodeDir', stagedDir, '-DefaultNodeAbi', 'linux-glibc217',
        ], { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' });
        expect((JSON.parse(out.trim()) as { scenario: string }).scenario).toBe('partial_preserve');
        expect(readFileSync(c.nodeExe, 'utf8')).toBe('keep-modern');
      }

      // 3. With -AllowStagedEdgeNode: upgrades edge binary and rollback restores original binary + removes shortcuts
      {
        const c = setupWinCase('edge-upgrade');
        writeFileSync(c.nodeExe, 'existing-edge-binary');
        writeFileSync(c.credPath, '{"nodeId":"123","token":"tok","abiProfile":"edge"}');
        writeFileSync(join(c.home, '.imcodes', 'server.json'), '{"serverId":"s","workerUrl":"https://app.im.codes","token":"t"}');
        const out = execFileSync('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', built.ps1Path,
          '-Mode', 'PostInstall', '-SkipOpenCode', '-IsolatedRoot', c.iso, '-HomeDir', c.home,
          '-StagedNodeDir', stagedDir, '-DefaultNodeAbi', 'modern', '-AllowStagedEdgeNode',
          '-StartMenuShortcutPath', c.startSc, '-DesktopShortcutPath', c.deskSc,
        ], { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' });
        expect((JSON.parse(out.trim()) as { scenario: string }).scenario).toBe('partial_preserve');
        expect(readFileSync(c.nodeExe, 'utf8')).toBe('new-edge-binary');
        expect(existsSync(c.startSc)).toBe(true);
        expect(existsSync(c.deskSc)).toBe(true);

        execFileSync('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', built.ps1Path,
          '-Mode', 'Rollback', '-IsolatedRoot', c.iso, '-HomeDir', c.home,
        ]);
        expect(readFileSync(c.nodeExe, 'utf8')).toBe('existing-edge-binary');
        expect(existsSync(c.startSc)).toBe(false);
        expect(existsSync(c.deskSc)).toBe(false);
      }

      // 4. legacy_broken_takeover creates missing shortcuts
      {
        const c = setupWinCase('legacy-takeover');
        writeFileSync(c.nodeExe, 'legacy-node');
        writeFileSync(join(c.home, '.imcodes', 'last-upgrade-error.json'), '{"exitCode":-2147020576}', 'utf8');
        const out = execFileSync('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', built.ps1Path,
          '-Mode', 'PostInstall', '-SkipOpenCode', '-IsolatedRoot', c.iso, '-HomeDir', c.home,
          '-StartMenuShortcutPath', c.startSc, '-DesktopShortcutPath', c.deskSc,
        ], { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' });
        expect((JSON.parse(out.trim()) as { scenario: string }).scenario).toBe('legacy_broken_takeover');
        expect(existsSync(c.startSc)).toBe(true);
        expect(existsSync(c.deskSc)).toBe(true);
      }

      // 5. dev_symlink_exempt must NOT create missing shortcuts
      {
        const c = setupWinCase('dev-exempt');
        writeFileSync(c.nodeExe, 'dev-node');
        const devRepo = join(root, 'win-dev-repo');
        const devEntry = join(devRepo, 'dist', 'src', 'index.js');
        mkdirSync(join(devRepo, '.git'), { recursive: true });
        mkdirSync(join(devRepo, 'dist', 'src'), { recursive: true });
        writeFileSync(devEntry, 'console.log("dev");\n', 'utf8');
        mkdirSync(join(c.iso, 'bin'), { recursive: true });
        writeFileSync(join(c.iso, 'bin', 'imcodes.cmd'), `@echo off\r\nnode "${devEntry}" %*\r\n`, 'utf8');
        const out = execFileSync('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', built.ps1Path,
          '-Mode', 'PostInstall', '-SkipOpenCode', '-IsolatedRoot', c.iso, '-HomeDir', c.home,
          '-StartMenuShortcutPath', c.startSc, '-DesktopShortcutPath', c.deskSc,
        ], { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' }, encoding: 'utf8' });
        expect((JSON.parse(out.trim()) as { scenario: string }).scenario).toBe('dev_symlink_exempt');
        expect(existsSync(c.startSc)).toBe(false);
        expect(existsSync(c.deskSc)).toBe(false);
      }
    },
  );
});

describe('macOS IM.codes Node.app packaging, manifest, and installer reconciliation', () => {
  it('renders canonical Info.plist fields for IM.codes Node.app', () => {
    const plist = renderMacosNodeAppInfoPlist('0.2.5');
    expect(plist).toContain(`<key>CFBundleIdentifier</key>\n  <string>${CONTROLLED_NODE_MACOS_BUNDLE_ID}</string>`);
    expect(plist).toContain(`<key>CFBundleExecutable</key>\n  <string>${CONTROLLED_NODE_MACOS_EXECUTABLE_NAME}</string>`);
    expect(plist).toContain('<key>CFBundlePackageType</key>\n  <string>APPL</string>');
    expect(plist).toContain('<key>LSUIElement</key>\n  <true/>');
    expect(plist).toContain('<key>LSMinimumSystemVersion</key>\n  <string>12.0</string>');
  });

  it('adds node-macos-app to controlled-node manifest while preserving bare imcodes-edge-macos', () => {
    const dir = makeTempDir('imcodes-app-manifest-');
    const bareBytes = Buffer.from('#!/bin/sh\necho bare\n');
    writeFileSync(join(dir, 'imcodes-edge-macos'), bareBytes);
    writeFileSync(
      join(dir, 'imcodes-edge-macos.manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        build: { version: '0.3.0' },
        artifact: {
          fileName: 'imcodes-edge-macos',
          os: 'mac',
          arch: 'universal',
          abiProfile: 'edge',
          size: bareBytes.length,
          sha256: createHash('sha256').update(bareBytes).digest('hex'),
        },
      }),
    );

    const withoutApp = generateControlledNodeReleaseManifest({ artifactsDir: dir, version: '0.3.0' });
    expect(withoutApp.manifest.artifacts['node:mac:universal:edge']?.assetFilename).toBe('imcodes-edge-macos');
    expect(withoutApp.manifest.artifacts['node-macos-app:mac:universal:edge']).toBeUndefined();

    const zipBytes = Buffer.from('PK\x03\x04fakezip');
    writeFileSync(join(dir, CONTROLLED_NODE_MACOS_APP_ARCHIVE_FILENAME), zipBytes);
    writeFileSync(
      join(dir, CONTROLLED_NODE_MACOS_APP_MANIFEST_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        build: { version: '0.3.0' },
        artifact: {
          fileName: CONTROLLED_NODE_MACOS_APP_ARCHIVE_FILENAME,
          os: 'mac',
          arch: 'universal',
          abiProfile: 'edge',
          size: zipBytes.length,
          sha256: createHash('sha256').update(zipBytes).digest('hex'),
        },
      }),
    );

    const withApp = generateControlledNodeReleaseManifest({ artifactsDir: dir, version: '0.3.0' });
    expect(withApp.manifest.artifacts['node:mac:universal:edge']?.assetFilename).toBe('imcodes-edge-macos');
    expect(withApp.manifest.artifacts['node-macos-app:mac:universal:edge']).toMatchObject({
      asset: 'node-macos-app',
      os: 'mac',
      arch: 'universal',
      abiProfile: 'edge',
      assetFilename: CONTROLLED_NODE_MACOS_APP_ARCHIVE_FILENAME,
      sizeBytes: zipBytes.length,
    });
  });

  it.runIf(process.platform === 'darwin')(
    'stages IM.codes Node.app in macOS installer, migrates bare edge plists, and rolls back cleanly',
    async () => {
      const root = makeTempDir('imcodes-mac-app-inst-');
      const edgeOutDir = join(root, 'edge-out');
      mkdirSync(edgeOutDir, { recursive: true });
      const bareSrc = join(edgeOutDir, 'imcodes-edge-macos');
      // Copy a real signed Mach-O binary (/bin/echo) or simple executable: assembleAndSignMacosNodeAppBundle ad-hoc signs Mach-O cleanly;
      // use /bin/sleep? Wait: Mach-O binary in /bin/echo supports `--version`? No, compile a tiny universal/native C stub with cc so `--version` prints 0.4.0!
      const cSrc = join(root, 'stub.c');
      writeFileSync(
        cSrc,
        '#include <stdio.h>\n#include <string.h>\nint main(int argc, char **argv){ if (argc > 1 && strcmp(argv[1], "--version") == 0) { puts("0.4.0"); return 0; } puts("EDGE_OK"); return 0; }\n',
      );
      execFileSync('/usr/bin/cc', [cSrc, '-o', bareSrc]);
      chmodSync(bareSrc, 0o755);

      const assembled = await assembleAndSignMacosNodeAppBundle({
        outDir: edgeOutDir,
        version: '0.4.0',
        universalBinaryPath: bareSrc,
        smoke: true,
      });
      expect(existsSync(assembled.bundlePath)).toBe(true);
      expect(existsSync(assembled.archivePath)).toBe(true);
      expect(existsSync(assembled.manifestPath)).toBe(true);
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', assembled.bundlePath]);

      const runtimeDir = createFakeRuntimeDir(root, 'darwin', '0.4.0');
      const pkgOutDir = join(root, 'pkg-out');
      const stageDir = join(root, 'pkg-stage');
      await buildMacosInstaller({
        version: '0.4.0',
        arch: process.arch === 'arm64' ? 'arm64' : 'x64',
        runtimeDir,
        edgeNodeExe: bareSrc,
        edgeNodeApp: assembled.bundlePath,
        outDir: pkgOutDir,
        stageDir,
        emitStageOnly: true,
      });

      const stagedApp = join(
        stageDir,
        'runtime-root',
        'Library',
        'Application Support',
        'imcodes',
        'controlled-node-staging',
        CONTROLLED_NODE_MACOS_APP_NAME,
      );
      expect(existsSync(join(stagedApp, 'Contents', 'Info.plist'))).toBe(true);
      expect(existsSync(join(stagedApp, 'Contents', 'MacOS', CONTROLLED_NODE_MACOS_EXECUTABLE_NAME))).toBe(true);

      // Simulate upgrading an existing bare edge installation inside an isolated root
      const isoRoot = join(root, 'iso-root');
      const isoHome = join(root, 'iso-home');
      const nodeSupportDir = join(isoRoot, 'controlled-node');
      const probeRtDir = join(isoRoot, 'daemon-runtime', 'releases', '0.4.0');
      mkdirSync(nodeSupportDir, { recursive: true });
      mkdirSync(probeRtDir, { recursive: true });
      mkdirSync(join(isoHome, '.imcodes'), { recursive: true });
      execFileSync('/bin/cp', ['-Rp', `${runtimeDir}/.`, probeRtDir]);

      const oldBareExe = join(nodeSupportDir, 'imcodes-node');
      copyFileSync(bareSrc, oldBareExe);
      chmodSync(oldBareExe, 0o755);
      writeFileSync(
        join(nodeSupportDir, 'credential.json'),
        JSON.stringify({ nodeId: '1234567890', token: 'tok', abiProfile: 'edge' }),
      );
      const mainPlistPath = join(nodeSupportDir, 'cc.imcodes.node.plist');
      const wdPlistPath = join(nodeSupportDir, 'cc.imcodes.node.watchdog.plist');
      const origMainPlist = renderMacosControlledNodeLaunchDaemonPlist(
        'cc.imcodes.node',
        oldBareExe,
      );
      const origWdPlist = renderMacosControlledNodeWatchdogLaunchDaemonPlist(
        'cc.imcodes.node.watchdog',
        oldBareExe,
      );
      writeFileSync(mainPlistPath, origMainPlist);
      writeFileSync(wdPlistPath, origWdPlist);

      // Copy staged controlled-node-staging into isoRoot/controlled-node-staging as installer unpack does
      const stagedNodeSrc = join(stageDir, 'runtime-root', 'Library', 'Application Support', 'imcodes', 'controlled-node-staging');
      const isoStagingDir = join(isoRoot, 'controlled-node-staging');
      execFileSync('/usr/bin/ditto', [stagedNodeSrc, isoStagingDir]);

      const runnerPath = join(stageDir, 'runtime-scripts', 'phase-a-runner.sh');
      execFileSync('/bin/sh', [
        runnerPath,
        '--phase',
        'preinstall',
        '--isolated-root',
        isoRoot,
        '--home',
        isoHome,
        '--probe-runtime-dir',
        probeRtDir,
        '--no-service-control',
      ], { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' } });
      execFileSync('/bin/sh', [
        runnerPath,
        '--phase',
        'postinstall',
        '--isolated-root',
        isoRoot,
        '--home',
        isoHome,
        '--probe-runtime-dir',
        probeRtDir,
        '--no-service-control',
      ], { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' } });

      const installedApp = join(nodeSupportDir, CONTROLLED_NODE_MACOS_APP_NAME);
      const installedAppExe = join(installedApp, 'Contents', 'MacOS', CONTROLLED_NODE_MACOS_EXECUTABLE_NAME);
      expect(existsSync(installedAppExe)).toBe(true);
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', installedApp]);
      expect(readFileSync(mainPlistPath, 'utf8')).toContain(installedAppExe);
      expect(readFileSync(wdPlistPath, 'utf8')).toContain(installedAppExe);

      // Verify rollback removes IM.codes Node.app and restores original bare plists + binary
      execFileSync('/bin/sh', [
        runnerPath,
        '--rollback',
        '--isolated-root',
        isoRoot,
        '--home',
        isoHome,
        '--no-service-control',
      ], { env: { ...process.env, IMCODES_SKIP_AGENT_CLIS: '1' } });
      expect(existsSync(installedApp)).toBe(false);
      expect(existsSync(oldBareExe)).toBe(true);
      expect(readFileSync(mainPlistPath, 'utf8')).toBe(origMainPlist);
      expect(readFileSync(wdPlistPath, 'utf8')).toBe(origWdPlist);
    },
  );
});
