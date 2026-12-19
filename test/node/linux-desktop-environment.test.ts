import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LINUX_DESKTOP_PROVISION_FAILURE,
  getLinuxDesktopManualInstallCommand,
  linuxGraphicalDisplayAvailable,
  pickLinuxDesktopUser,
  provisionLinuxDesktopEnvironment,
} from '../../src/node/linux-desktop-environment.js';
import { desktopShellFixture } from './linux-desktop-shell-fixture.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function resolveAndLaunchXfceHelper(root: string, url: string, xdgDataHome = join(root, 'home/.local/share')) {
  const helpersRc = await readFile(join(root, 'home/.config/xfce4/helpers.rc'), 'utf8');
  const match = /^WebBrowser=(.+)$/m.exec(helpersRc);
  expect(match?.[1]).toBeTruthy();
  const id = match![1].trim();
  const searchDirs = [
    join(xdgDataHome, 'xfce4/helpers'),
    join(root, 'usr/local/share/xfce4/helpers'),
    join(root, 'usr/share/xfce4/helpers'),
  ];
  const desktopPath = searchDirs.map((dir) => join(dir, `${id}.desktop`)).find((p) => existsSync(p));
  expect(desktopPath).toBeTruthy();
  const desktop = await readFile(desktopPath!, 'utf8');
  expect(desktop).toContain('Type=X-XFCE-Helper');
  expect(desktop).toContain('X-XFCE-Category=WebBrowser');
  const binariesLine = /^X-XFCE-Binaries=(.+)$/m.exec(desktop)?.[1] ?? '';
  const commandLine = /^X-XFCE-CommandsWithParameter=(.+)$/m.exec(desktop)?.[1] ?? '';
  const binary = binariesLine.split(';').map((s) => s.trim()).find((b) => b && existsSync(join(root, 'bin', b)));
  expect(binary).toBeTruthy();
  const resolvedCmd = commandLine.replaceAll('%B', join(root, 'bin', binary!)).replaceAll('%s', url).replaceAll(';', '');
  const run = spawnSync('/bin/sh', ['-c', resolvedCmd], {
    encoding: 'utf8',
    env: { ...process.env, FIXTURE_ROOT: root },
  });
  expect(run.status).toBe(0);
  return { id, desktopPath: desktopPath!, binary: binary! };
}

describe.skipIf(process.platform === 'win32')('real Bash desktop installer (no host commands)', () => {
  const script = join(__dirname, '../../scripts/install-linux-desktop-environment.sh');

  it.each([
    ['default automatic', ['--no-firefox'], false],
    ['optional VNC', ['--no-firefox', '--with-vnc', '--vnc-port', '5999'], true],
    ['existing Firefox', [], false],
  ] as const)('exits zero after %s success', async (_, args, vnc) => {
    const fixture = await desktopShellFixture(dirs, { firefox: true, chrome: true });
    const result = await fixture.run(script, args);
    expect(result.code).toBe(0);
    expect(result.output).toContain('== done ==');
    expect(result.output).toContain('DISPLAY=:99 as user ai');
    expect(result.output.includes('x11vnc listening on 127.0.0.1:5999')).toBe(vnc);
    const calls = await fixture.calls();
    expect(calls).toContain('apt-get install -y -qq xvfb x11-utils x11-xserver-utils xauth dbus-x11 at-spi2-core libx11-6 libxext6 libxtst6 libxfixes3 libxrandr2 xfce4');
    expect(calls).toContain('apt-get install -y -qq mousepad ristretto xarchiver xfce4-taskmanager xfce4-screenshooter unzip zip curl wget ca-certificates xfce4-whiskermenu-plugin fonts-noto-core fonts-noto-color-emoji librsvg2-common -o DPkg::Lock::Timeout=180');
    expect(calls).toContain('apt-get install -y -qq dbus dbus-daemon libatk-adaptor libatk-bridge2.0-0 libatk-bridge2.0-0t64 gir1.2-atspi-2.0 xdotool -o DPkg::Lock::Timeout=180');
    expect(calls).toContain('apt-get install -y -qq pulseaudio -o DPkg::Lock::Timeout=180');
    expect(calls.includes('x11vnc')).toBe(vnc);
    expect(calls).not.toContain('curl -fsSL');
    expect(calls).not.toContain('install -y -qq firefox');
    expect(calls).toContain('modprobe snd-dummy'); // Explicit best effort stays non-fatal.
    const service = await readFile(join(fixture.root, 'etc/systemd/system/imcodes-desktop-session.service'), 'utf8');
    expect(service).toContain('User=ai\nGroup=ai\nEnvironment=XDG_SESSION_TYPE=x11');
    expect(service).not.toContain('Whisker Menu + firefox');
    const session = await readFile(join(fixture.root, 'usr/local/lib/imcodes/imcodes-desktop-session.sh'), 'utf8');
    expect(session).toContain('export XDG_SESSION_TYPE="x11"');
    expect(session).toMatch(/export XDG_DATA_DIRS="\$\{XDG_DATA_DIRS:-.*?usr\/local\/share:\/usr\/share\}"/);
    expect(session).toContain('/var/lib/snapd/desktop');
    expect(session).toContain('/var/lib/flatpak/exports/share');
    expect(session).toContain('/snap/bin');
    expect(session).toContain('export ACCESSIBILITY_ENABLED=1');
    expect(session).toContain('export GNOME_ACCESSIBILITY=1');
    expect(session).toContain('export QT_ACCESSIBILITY=1');
    expect(session).toContain('export QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1');
    expect(session).toContain('export NO_AT_BRIDGE=0');
    expect(session).toContain('atk-bridge');
    expect(session).not.toContain('xfce4-panel --add');
    expect(session).not.toContain('firefox &');
    expect(session).toContain('startxfce4');
    expect((await readFile(join(fixture.root, 'usr/local/lib/imcodes/desktop-display'), 'utf8')).trim()).toBe(':99');
    if (args.length === 0) expect(result.output).toContain('firefox already installed');
  });

  it('configures XDG_DATA_DIRS and PATH in imcodes-desktop-session.sh for snap and flatpak apps', async () => {
    const fixture = await desktopShellFixture(dirs, { firefox: true });
    const result = await fixture.run(script, ['--no-firefox']);
    expect(result.code).toBe(0);

    const sessionPath = join(fixture.root, 'usr/local/lib/imcodes/imcodes-desktop-session.sh');
    const session = await readFile(sessionPath, 'utf8');

    expect(session).toMatch(/export XDG_DATA_DIRS="\$\{XDG_DATA_DIRS:-.*?usr\/local\/share:\/usr\/share\}"/);
    expect(session).toContain('/var/lib/snapd/desktop');
    expect(session).toContain('/var/lib/flatpak/exports/share');
    expect(session).toContain('/snap/bin');

    // Run the environment setup logic extracted from the session script in bash to verify runtime behavior
    const envSetup = session.split('DBUS_DAEMON_PID=""')[0];

    // 1. Default (unset) environment
    const testDefault = spawnSync('bash', ['-euo', 'pipefail', '-c', `
unset PATH
unset XDG_DATA_DIRS
${envSetup}
echo "PATH=$PATH"
echo "XDG_DATA_DIRS=$XDG_DATA_DIRS"
`], { encoding: 'utf8' });
    expect(testDefault.status).toBe(0);
    expect(testDefault.stdout).toContain('PATH=/snap/bin');
    expect(testDefault.stdout).toMatch(/XDG_DATA_DIRS=.*?usr\/local\/share:\/usr\/share:\/var\/lib\/snapd\/desktop:\/var\/lib\/flatpak\/exports\/share/);

    // 2. Existing environment preserving custom dirs without duplicating snap/flatpak entries
    const testExisting = spawnSync('bash', ['-euo', 'pipefail', '-c', `
export PATH="/custom/bin:/snap/bin"
export XDG_DATA_DIRS="/custom/share:/var/lib/snapd/desktop"
${envSetup}
echo "PATH=$PATH"
echo "XDG_DATA_DIRS=$XDG_DATA_DIRS"
`], { encoding: 'utf8' });
    expect(testExisting.status).toBe(0);
    expect(testExisting.stdout).toContain('PATH=/custom/bin:/snap/bin\n');
    expect(testExisting.stdout).toContain('XDG_DATA_DIRS=/custom/share:/var/lib/snapd/desktop:/var/lib/flatpak/exports/share\n');
  });

  it('installs Firefox via Mozilla APT repo with bounded curl timeouts and seeds helpers.rc as target user', async () => {
    const fixture = await desktopShellFixture(dirs, { curlOk: true, primaryGroup: 'users' });
    const result = await fixture.run(script, ['--user', 'ai', '--no-chrome']);
    expect(result.code).toBe(0);
    const calls = await fixture.calls();
    expect(calls).toContain('curl -fsSL --connect-timeout 15 --max-time 60 https://packages.mozilla.org/apt/repo-signing-key.gpg');
    expect(calls).toContain('apt-key-readable');
    expect(calls).toContain('mode=644');
    expect(calls).toContain('apt-get install -y -qq firefox');
    expect(calls).not.toContain('Dir::Etc::preferences=/dev/null');
    expect(existsSync(join(fixture.root, 'bin/firefox'))).toBe(true);
    expect(calls).toContain('runuser -u ai -g users');
    expect(calls).toContain('runuser_exec uid=1001 user=ai group=users');
    expect(calls).not.toContain('chown ai:users');
    expect(calls).not.toContain(`chmod(euid=0) ${join(fixture.root, 'home')}`); // User config writes happen only after dropping UID.
    expect(existsSync(join(fixture.root, 'etc/apt/sources.list.d/mozilla.list'))).toBe(true);
    expect(existsSync(join(fixture.root, 'etc/apt/preferences.d/mozilla'))).toBe(true);
    const helpers = await readFile(join(fixture.root, 'home/.config/xfce4/helpers.rc'), 'utf8');
    expect(helpers).toBe('WebBrowser=firefox\n');

    // Second run with Mozilla broken afterwards must still update base repos strictly and exit 0.
    await writeFile(join(fixture.root, 'mozilla-down'), '1');
    const second = await fixture.run(script, ['--user', 'ai', '--no-chrome']);
    expect(second.code).toBe(0);
    expect(second.output).toContain('firefox already installed');
    expect(await readFile(join(fixture.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=firefox\n');
    expect(existsSync(join(fixture.root, 'etc/apt/sources.list.d/mozilla.list'))).toBe(true);
  });

  it('cleans temp Mozilla files, registers runnable firefox-esr helper, and launches ESR when Mozilla is unreachable', async () => {
    const fixture = await desktopShellFixture(dirs, { curlOk: false });
    // Even if a system firefox.desktop exists without firefox on PATH, ESR-only must register & launch firefox-esr.
    await writeFile(
      join(fixture.root, 'usr/share/xfce4/helpers/firefox.desktop'),
      '[Desktop Entry]\nType=X-XFCE-Helper\nX-XFCE-Category=WebBrowser\nX-XFCE-Binaries=firefox;\nX-XFCE-Commands=%B;\n',
    );
    const result = await fixture.run(script, ['--user', 'ai']);
    expect(result.code).toBe(0);
    expect(result.output).toContain('firefox-esr fallback');
    const calls = await fixture.calls();
    expect(calls).toContain('curl -fsSL --connect-timeout 15 --max-time 60');
    expect(calls).toContain('apt-get install -y -qq firefox-esr');
    expect(existsSync(join(fixture.root, 'etc/apt/sources.list.d/mozilla.list'))).toBe(false);
    expect(existsSync(join(fixture.root, 'etc/apt/preferences.d/mozilla'))).toBe(false);
    expect(existsSync(join(fixture.root, 'etc/apt/keyrings/packages.mozilla.org.asc'))).toBe(false);
    const resolved = await resolveAndLaunchXfceHelper(fixture.root, 'https://example.test');
    expect(resolved.id).toBe('firefox-esr');
    expect(resolved.binary).toBe('firefox-esr');
    expect(await readFile(join(fixture.root, 'launched-browsers'), 'utf8')).toContain('launched firefox-esr https://example.test');
  });

  it('isolates pre-existing Mozilla APT repo failures and preserves admin files byte-for-byte', async () => {
    const fixture = await desktopShellFixture(dirs, { mozillaRepoDown: true });
    const adminList = '# admin custom mozilla source\ndeb [signed-by=/etc/apt/keyrings/packages.mozilla.org.asc] https://packages.mozilla.org/apt mozilla main\n';
    const adminPin = '# admin pin\nPackage: firefox*\nPin: origin packages.mozilla.org\nPin-Priority: 1005\n';
    const adminKey = 'admin-preseeded-key-bytes\n';
    await writeFile(join(fixture.root, 'etc/apt/sources.list.d/mozilla.list'), adminList);
    await writeFile(join(fixture.root, 'etc/apt/preferences.d/mozilla'), adminPin);
    await writeFile(join(fixture.root, 'etc/apt/keyrings/packages.mozilla.org.asc'), adminKey);

    const result = await fixture.run(script, ['--user', 'ai']);
    expect(result.code).toBe(0);
    const calls = await fixture.calls();
    expect(calls).toContain('apt-get install -y -qq xvfb');
    expect(calls).toContain('apt-get install -y -qq firefox-esr');
    expect(await readFile(join(fixture.root, 'etc/apt/sources.list.d/mozilla.list'), 'utf8')).toBe(adminList);
    expect(await readFile(join(fixture.root, 'etc/apt/preferences.d/mozilla'), 'utf8')).toBe(adminPin);
    expect(await readFile(join(fixture.root, 'etc/apt/keyrings/packages.mozilla.org.asc'), 'utf8')).toBe(adminKey);
  });

  it('keeps distro records in mixed .list and .sources files when Mozilla is unreachable', async () => {
    // Case A: mixed .list file (and Mozilla also in main /etc/apt/sources.list)
    const listFixture = await desktopShellFixture(dirs, { mozillaRepoDown: true });
    const mixedMain = [
      'deb http://archive.ubuntu.com/ubuntu noble main universe',
      'deb [signed-by=/etc/apt/keyrings/packages.mozilla.org.asc] https://packages.mozilla.org/apt mozilla main',
      '',
    ].join('\n');
    const mixedList = [
      'deb http://security.ubuntu.com/ubuntu noble-security main',
      'deb [signed-by=/etc/apt/keyrings/packages.mozilla.org.asc] https://packages.mozilla.org/apt mozilla main',
      '',
    ].join('\n');
    const mainPrefs = 'Package: *\nPin: origin security.ubuntu.com\nPin-Priority: 500\n';
    await writeFile(join(listFixture.root, 'etc/apt/sources.list'), mixedMain);
    await writeFile(join(listFixture.root, 'etc/apt/sources.list.d/mixed.list'), mixedList);
    await writeFile(join(listFixture.root, 'etc/apt/preferences'), mainPrefs);

    const resList = await listFixture.run(script, ['--user', 'ai']);
    expect(resList.code).toBe(0);
    const listUpdates = (await readFile(join(listFixture.root, 'apt-update-history'), 'utf8')).split('=== UPDATE ===\n').slice(1);
    expect(listUpdates.length).toBeGreaterThanOrEqual(2);
    expect(listUpdates[0]).toContain('http://archive.ubuntu.com/ubuntu');
    expect(listUpdates[0]).toContain('http://security.ubuntu.com/ubuntu');
    expect(listUpdates[0]).not.toContain('packages.mozilla.org');
    expect(listUpdates[1]).toContain('packages.mozilla.org');
    expect(listUpdates[1]).not.toContain('archive.ubuntu.com');
    const listCalls = await listFixture.calls();
    expect(listCalls).toContain('apt-get install -y -qq xvfb');
    expect(listCalls).toContain('apt-get install -y -qq firefox-esr');
    expect(await readFile(join(listFixture.root, 'etc/apt/sources.list'), 'utf8')).toBe(mixedMain);
    expect(await readFile(join(listFixture.root, 'etc/apt/sources.list.d/mixed.list'), 'utf8')).toBe(mixedList);
    expect(await readFile(join(listFixture.root, 'etc/apt/preferences'), 'utf8')).toBe(mainPrefs);

    // Case B: mixed deb822 .sources file with folded multi-line URIs (both orders & mixed case) + multiline Signed-By
    for (const foldedUris of [
      'URIs: https://packages.mozilla.org/apt\n http://deb.debian.org/debian',
      'URIs: http://deb.debian.org/debian\n https://packages.mozilla.org/apt',
      'URIs:\n http://deb.debian.org/debian\n https://packages.mozilla.org/apt',
      'uris: https://packages.mozilla.org/apt\n http://deb.debian.org/debian',
      'Uris:\n http://deb.debian.org/debian\n https://packages.mozilla.org/apt',
      'uRiS: http://deb.debian.org/debian\n https://packages.mozilla.org/apt',
    ]) {
      const deb822Fixture = await desktopShellFixture(dirs, { mozillaRepoDown: true });
      const mixedSources = [
        'Types: deb',
        foldedUris,
        'Suites: bookworm',
        'Components: main',
        '',
        'Types: deb',
        'URIs: https://packages.mozilla.org/apt',
        'Suites: mozilla',
        'Components: main',
        'Signed-By:',
        ' -----BEGIN PGP PUBLIC KEY BLOCK-----',
        ' .',
        ' dummybase64keyline',
        ' -----END PGP PUBLIC KEY BLOCK-----',
        '',
      ].join('\n');
      await writeFile(join(deb822Fixture.root, 'etc/apt/sources.list'), '');
      await writeFile(join(deb822Fixture.root, 'etc/apt/sources.list.d/mixed.sources'), mixedSources);

      const resDeb822 = await deb822Fixture.run(script, ['--user', 'ai']);
      expect(resDeb822.code).toBe(0);
      const deb822Updates = (await readFile(join(deb822Fixture.root, 'apt-update-history'), 'utf8')).split('=== UPDATE ===\n').slice(1);
      expect(deb822Updates.length).toBeGreaterThanOrEqual(2);
      expect(deb822Updates[0]).toContain('http://deb.debian.org/debian');
      expect(deb822Updates[0]).not.toContain('packages.mozilla.org');
      expect(deb822Updates[1]).toContain('packages.mozilla.org');
      expect(deb822Updates[1]).not.toContain('deb.debian.org');
      expect(deb822Updates[1]).toContain('-----BEGIN PGP PUBLIC KEY BLOCK-----');
      expect(deb822Updates[1]).toContain('dummybase64keyline');
      const deb822Calls = await deb822Fixture.calls();
      expect(deb822Calls).toContain('apt-get install -y -qq xvfb');
      expect(deb822Calls).toContain('apt-get install -y -qq firefox-esr');
      expect(await readFile(join(deb822Fixture.root, 'etc/apt/sources.list.d/mixed.sources'), 'utf8')).toBe(mixedSources);
    }
  });

  it('leaves no broken Mozilla files on apt firefox failure and survives missing optional tools', async () => {
    const fixture = await desktopShellFixture(dirs, {
      curlOk: true,
      chromeDownloadOk: false,
      failPackages: ['firefox', 'firefox-esr', 'ristretto'],
    });
    const result = await fixture.run(script, ['--user', 'ai']);
    expect(result.code).toBe(0);
    expect(existsSync(join(fixture.root, 'etc/apt/sources.list.d/mozilla.list'))).toBe(false);
    expect(existsSync(join(fixture.root, 'etc/apt/preferences.d/mozilla'))).toBe(false);
    expect(existsSync(join(fixture.root, 'etc/apt/keyrings/packages.mozilla.org.asc'))).toBe(false);
    // Per-package fallback still attempted other optional tools such as mousepad.
    expect(await fixture.calls()).toContain('apt-get install -y -qq mousepad');
    expect(existsSync(join(fixture.root, 'home/.config/xfce4/helpers.rc'))).toBe(false);
  });

  it('reuses system firefox.desktop when present and safely skips symlinked or non-regular XFCE config paths', async () => {
    const sysHelper = await desktopShellFixture(dirs);
    await writeFile(join(sysHelper.root, 'bin/firefox'), '#!/bin/sh\necho "launched firefox $*" >> "$FIXTURE_ROOT/launched-browsers"\nexit 0\n', { mode: 0o755 });
    await writeFile(
      join(sysHelper.root, 'usr/share/xfce4/helpers/firefox.desktop'),
      '[Desktop Entry]\nType=X-XFCE-Helper\nX-XFCE-Category=WebBrowser\nX-XFCE-Binaries=firefox;\nX-XFCE-Commands=%B;\nX-XFCE-CommandsWithParameter=%B "%s";\n',
    );
    expect((await sysHelper.run(script, ['--user', 'ai'])).code).toBe(0);
    expect(existsSync(join(sysHelper.root, 'home/.local/share/xfce4/helpers/firefox.desktop'))).toBe(false);
    const resolved = await resolveAndLaunchXfceHelper(sysHelper.root, 'https://system.example');
    expect(resolved.id).toBe('firefox');

    // Symlinked helpers.rc pointing outside $HOME must never overwrite or alter outside target.
    const symlinked = await desktopShellFixture(dirs, { firefox: true });
    const outsideTarget = join(symlinked.root, 'outside-secret');
    await writeFile(outsideTarget, 'OUTSIDE-SECRET\n');
    await mkdir(join(symlinked.root, 'home/.config/xfce4'), { recursive: true });
    await symlink(outsideTarget, join(symlinked.root, 'home/.config/xfce4/helpers.rc'));
    expect((await symlinked.run(script, ['--user', 'ai'])).code).toBe(0);
    expect(lstatSync(join(symlinked.root, 'home/.config/xfce4/helpers.rc')).isSymbolicLink()).toBe(true);
    expect(await readFile(outsideTarget, 'utf8')).toBe('OUTSIDE-SECRET\n');

    // Directory at helpers.rc (unexpected file type) stays intact.
    const dirTarget = await desktopShellFixture(dirs, { firefox: true });
    await mkdir(join(dirTarget.root, 'home/.config/xfce4/helpers.rc'), { recursive: true });
    expect((await dirTarget.run(script, ['--user', 'ai'])).code).toBe(0);
    expect(lstatSync(join(dirTarget.root, 'home/.config/xfce4/helpers.rc')).isDirectory()).toBe(true);
  });

  it('preserves existing WebBrowser= preference and appends cleanly when helpers.rc has other keys', async () => {
    const custom = await desktopShellFixture(dirs, { firefox: true });
    await mkdir(join(custom.root, 'home/.config/xfce4'), { recursive: true });
    await writeFile(join(custom.root, 'home/.config/xfce4/helpers.rc'), 'WebBrowser=chromium\nTerminalEmulator=xfce4-terminal\n');
    expect((await custom.run(script, ['--user', 'ai'])).code).toBe(0);
    expect(await readFile(join(custom.root, 'home/.config/xfce4/helpers.rc'), 'utf8'))
      .toBe('WebBrowser=chromium\nTerminalEmulator=xfce4-terminal\n');

    const partial = await desktopShellFixture(dirs, { firefox: true });
    await mkdir(join(partial.root, 'home/.config/xfce4'), { recursive: true });
    await writeFile(join(partial.root, 'home/.config/xfce4/helpers.rc'), 'TerminalEmulator=xfce4-terminal');
    expect((await partial.run(script, ['--user', 'ai'])).code).toBe(0);
    expect(await readFile(join(partial.root, 'home/.config/xfce4/helpers.rc'), 'utf8'))
      .toBe('TerminalEmulator=xfce4-terminal\nWebBrowser=firefox\n');
  });

  it('installs thunar, mousepad, common tools, and firefox on dnf hosts', async () => {
    const fixture = await desktopShellFixture(dirs, { pkgMgr: 'dnf' });
    const result = await fixture.run(script, ['--user', 'ai']);
    expect(result.code).toBe(0);
    const calls = await fixture.calls();
    expect(calls).toContain('dnf install -y -q xorg-x11-server-Xvfb xorg-x11-xauth xorg-x11-utils dbus-x11 at-spi2-core xfce4-session xfwm4 xfce4-panel xfdesktop xfce4-terminal thunar');
    expect(calls).toContain('dnf install -y -q mousepad ristretto xarchiver xfce4-taskmanager xfce4-screenshooter unzip zip curl wget');
    expect(calls).toContain('dnf install -y -q at-spi2-atk xdotool dbus-daemon dbus');
    expect(calls).toContain('dnf install -y -q firefox');
  });

  it('resolves non-matching primary group, retries transient apt locks, and skips pulseaudio when pipewire-pulse is present', async () => {
    const fixture = await desktopShellFixture(dirs, {
      primaryGroup: 'users',
      pipewirePulse: true,
      aptFailTimes: 2,
    });
    const result = await fixture.run(script, ['--user', 'ai', '--no-firefox']);
    expect(result.code).toBe(0);
    expect(await readFile(join(fixture.root, 'etc/systemd/system/imcodes-desktop-session.service'), 'utf8'))
      .toContain('User=ai\nGroup=users');
    const calls = await fixture.calls();
    expect(calls).toContain('dpkg --configure -a');
    expect(calls).not.toContain('apt-get install -y -qq pulseaudio -o DPkg::Lock::Timeout=180');
  });

  it('auto-creates imcodes-desktop when --ensure-user is passed on a root-only host', async () => {
    const fixture = await desktopShellFixture(dirs, { existingUsers: [] });
    const result = await fixture.run(script, ['--user', 'imcodes-desktop', '--ensure-user', '--no-firefox']);
    expect(result.code).toBe(0);
    expect(await fixture.calls()).toContain('useradd -m -s /bin/bash imcodes-desktop');
  });

  it('retains user/display/resolution arguments and succeeds on the last display probe', async () => {
    const fixture = await desktopShellFixture(dirs, { readyAt: 20 });
    expect((await fixture.run(script, ['--user', 'ai', '--display', ':101', '--resolution', '1280x720x24', '--no-firefox'])).code).toBe(0);
    expect(await readFile(join(fixture.root, 'probes'), 'utf8')).toBe('20');
    expect((await fixture.calls()).match(/sleep 0.5/g)).toHaveLength(19);
    expect(await readFile(join(fixture.root, 'etc/systemd/system/imcodes-desktop-xvfb.service'), 'utf8'))
      .toContain('ExecStart=/usr/bin/Xvfb :101 -screen 0 1280x720x24 -nolisten tcp -ac');
    expect((await readFile(join(fixture.root, 'usr/local/lib/imcodes/desktop-display'), 'utf8')).trim()).toBe(':101');
  });

  it.each(['apt-get update', 'apt-get install', 'systemctl daemon-reload',
    'systemctl enable imcodes-desktop-xvfb.service',
    'systemctl restart imcodes-desktop-xvfb.service',
    'systemctl enable imcodes-desktop-session.service',
    'systemctl restart imcodes-desktop-session.service',
    'systemctl is-active --quiet imcodes-desktop-session.service',
    'systemctl enable imcodes-desktop-vnc.service',
    'systemctl restart imcodes-desktop-vnc.service'])('does not mask %s failure', async (fail) => {
    const fixture = await desktopShellFixture(dirs, { fail });
    const result = await fixture.run(script, ['--no-firefox', '--with-vnc']);
    expect(result.code).toBe(fail.startsWith('apt') ? 100 : (fail.includes('is-active') ? 1 : 7));
    expect(result.output).not.toContain('== done ==');
  });

  it('fails after the bounded display readiness retries without starting a session', async () => {
    const fixture = await desktopShellFixture(dirs, { readyAt: 21 });
    const result = await fixture.run(script, ['--no-firefox']);
    expect(result.code).toBe(1);
    expect(result.output).toContain('Xvfb did not become ready on display :99');
    expect(result.output).not.toContain('== done ==');
    expect(await readFile(join(fixture.root, 'probes'), 'utf8')).toBe('20');
    expect((await fixture.calls()).match(/sleep 0.5/g)).toHaveLength(20);
    expect(await fixture.calls()).not.toContain('enable imcodes-desktop-session');
  });

  it.each([
    [{ apt: false }, [], 'apt-based'],
    [{ euid: 1000 }, [], 'must run as root'],
    [{}, ['--user', 'missing'], 'no such user'],
    [{}, ['--display', '99'], '--display must look like'],
    [{}, ['--unknown'], 'unknown argument'],
    [{}, ['--user'], 'parameter'],
  ])('keeps preflight/argument errors fatal (%s %s)', async (options, args, diagnostic) => {
    const fixture = await desktopShellFixture(dirs, options);
    const result = await fixture.run(script, args);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain(diagnostic);
    expect(await fixture.calls()).not.toContain('apt-get update');
  });

  it.each([undefined, 'apt-get install', 'systemctl restart imcodes-desktop-session.service', 'systemctl is-active --quiet imcodes-desktop-session.service'])
    ('maps actual bundled shell exit to provider result (%s)', async (fail) => {
      const fixture = await desktopShellFixture(dirs, { fail });
      const result = await provisionLinuxDesktopEnvironment({
        supported: () => true, canElevate: async () => true, readPasswd: () => PASSWD, pickUser: () => 'ai',
        run: fixture.run,
      });
      expect(result).toMatchObject(fail
        ? { ok: false, reason: LINUX_DESKTOP_PROVISION_FAILURE.INSTALL_FAILED }
        : { ok: true, user: 'ai' });
    });

  it('installs non-Snap Google Chrome .deb automatically on apt amd64, skips snap, and registers XFCE helper', async () => {
    const fixture = await desktopShellFixture(dirs, { curlOk: false, chromeDownloadOk: true });
    const result = await fixture.run(script, ['--user', 'ai']);
    expect(result.code).toBe(0);
    const calls = await fixture.calls();
    expect(calls).toContain('curl -fsSL --connect-timeout 15 --max-time 180 https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb');
    expect(calls).toContain('google-chrome-stable_current_amd64.deb');
    expect(calls).not.toContain('snap ');
    expect(existsSync(join(fixture.root, 'bin/google-chrome'))).toBe(true);
    expect(await readFile(join(fixture.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=google-chrome\n');
    const resolved = await resolveAndLaunchXfceHelper(fixture.root, 'https://chrome-check.example');
    expect(resolved.id).toBe('google-chrome');
    expect(resolved.binary).toBe('google-chrome-stable');
    expect(await readFile(join(fixture.root, 'launched-browsers'), 'utf8')).toContain('launched google-chrome-stable https://chrome-check.example');
  });

  it('skips Chrome install idempotently when non-Snap Chrome already exists', async () => {
    const fixture = await desktopShellFixture(dirs, { chrome: true, firefox: true });
    const result = await fixture.run(script, ['--user', 'ai']);
    expect(result.code).toBe(0);
    expect(result.output).toContain('chrome/chromium already installed');
    const calls = await fixture.calls();
    expect(calls).not.toContain('dl.google.com');
    expect(calls).not.toContain('snap ');
  });

  it('rejects Ubuntu Snap Firefox and Snap-transitional Chromium fallback, prefers non-Snap Chrome/Firefox', async () => {
    const fixture = await desktopShellFixture(dirs, {
      snapFirefox: true,
      snapChromium: true,
      snapChromiumPkg: true,
      chromeDownloadOk: true,
      curlOk: false,
    });
    const result = await fixture.run(script, ['--user', 'ai']);
    expect(result.code).toBe(0);
    const calls = await fixture.calls();
    expect(calls).not.toContain('snap ');
    expect(calls).toContain('google-chrome-stable_current_amd64.deb');
    expect(await readFile(join(fixture.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=google-chrome\n');

    // When Chrome download fails and apt chromium is Ubuntu Snap-transitional, do NOT install chromium/chromium-browser via apt!
    const snapOnlyFixture = await desktopShellFixture(dirs, {
      snapFirefox: true,
      snapChromiumPkg: true,
      chromeDownloadOk: false,
      curlOk: false,
    });
    const snapOnlyResult = await snapOnlyFixture.run(script, ['--user', 'ai']);
    expect(snapOnlyResult.code).toBe(0);
    expect(snapOnlyResult.output).toContain('refusing Ubuntu Snap-transitional Chromium package');
    const snapOnlyCalls = await snapOnlyFixture.calls();
    expect(snapOnlyCalls).not.toContain('install -y -qq chromium');
    expect(snapOnlyCalls).not.toContain('install -y -qq chromium-browser');
    expect(snapOnlyCalls).not.toContain('snap ');
  });

  it('falls back to native non-Snap Debian chromium on arm64 and registers WebBrowser=chromium', async () => {
    const fixture = await desktopShellFixture(dirs, {
      arch: 'arm64',
      debianChromiumPkg: true,
      curlOk: false,
    });
    const result = await fixture.run(script, ['--user', 'ai', '--no-firefox']);
    expect(result.code).toBe(0);
    const calls = await fixture.calls();
    expect(calls).not.toContain('dl.google.com');
    expect(calls).toContain('apt-get install -y -qq chromium');
    expect(await readFile(join(fixture.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=chromium\n');
    const resolved = await resolveAndLaunchXfceHelper(fixture.root, 'https://debian-arm64.example');
    expect(resolved.id).toBe('chromium');
    expect(resolved.binary).toBe('chromium');
    expect(await readFile(join(fixture.root, 'launched-browsers'), 'utf8')).toContain('launched chromium https://debian-arm64.example');
  });

  it('degrades gracefully when Chrome download fails on apt and attempts native chromium + RPM fallback on dnf', async () => {
    const netDown = await desktopShellFixture(dirs, { chromeDownloadOk: false, curlOk: false });
    const netRes = await netDown.run(script, ['--user', 'ai', '--no-firefox']);
    expect(netRes.code).toBe(0);
    expect(netRes.output).toContain('WARN: Google Chrome .deb download/install failed');
    expect(netRes.output).toContain('== done ==');

    const dnfChromium = await desktopShellFixture(dirs, { pkgMgr: 'dnf' });
    const dnfRes = await dnfChromium.run(script, ['--user', 'ai', '--no-firefox']);
    expect(dnfRes.code).toBe(0);
    expect(await dnfChromium.calls()).toContain('dnf install -y -q chromium');
    expect(await readFile(join(dnfChromium.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=chromium\n');

    const dnfRpmFallback = await desktopShellFixture(dirs, {
      pkgMgr: 'dnf',
      failPackages: ['chromium'],
      chromeDownloadOk: true,
    });
    const rpmRes = await dnfRpmFallback.run(script, ['--user', 'ai', '--no-firefox']);
    expect(rpmRes.code).toBe(0);
    expect(await dnfRpmFallback.calls()).toContain('google-chrome-stable_current_x86_64.rpm');
    expect(await readFile(join(dnfRpmFallback.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=google-chrome\n');
  });

  it('migrates existing Snap-only WebBrowser=firefox preference to installed non-Snap Chrome while preserving healthy/custom prefs', async () => {
    // 1. Existing WebBrowser=firefox where firefox is a Snap wrapper -> migrate to google-chrome while keeping other settings.
    const snapExisting = await desktopShellFixture(dirs, { snapFirefox: true, chromeDownloadOk: true, curlOk: false });
    await mkdir(join(snapExisting.root, 'home/.config/xfce4'), { recursive: true });
    await writeFile(
      join(snapExisting.root, 'home/.config/xfce4/helpers.rc'),
      'TerminalEmulator=xfce4-terminal\nWebBrowser=firefox\nFileManager=thunar\n',
    );
    const snapMigRes = await snapExisting.run(script, ['--user', 'ai']);
    expect(snapMigRes.code).toBe(0);
    expect(await readFile(join(snapExisting.root, 'home/.config/xfce4/helpers.rc'), 'utf8'))
      .toBe('TerminalEmulator=xfce4-terminal\nWebBrowser=google-chrome\nFileManager=thunar\n');
    const resolvedMig = await resolveAndLaunchXfceHelper(snapExisting.root, 'https://migrated.example');
    expect(resolvedMig.id).toBe('google-chrome');
    expect(await readFile(join(snapExisting.root, 'launched-browsers'), 'utf8')).toContain('launched google-chrome-stable https://migrated.example');

    // 2. Existing healthy non-Snap firefox or unrecognized custom WebBrowser preference must be kept untouched.
    const healthyExisting = await desktopShellFixture(dirs, { firefox: true, chromeDownloadOk: true, curlOk: false });
    await mkdir(join(healthyExisting.root, 'home/.config/xfce4'), { recursive: true });
    await writeFile(join(healthyExisting.root, 'home/.config/xfce4/helpers.rc'), 'WebBrowser=firefox\n');
    expect((await healthyExisting.run(script, ['--user', 'ai'])).code).toBe(0);
    expect(await readFile(join(healthyExisting.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=firefox\n');

    const customExisting = await desktopShellFixture(dirs, { snapFirefox: true, chromeDownloadOk: true, curlOk: false });
    await mkdir(join(customExisting.root, 'home/.config/xfce4'), { recursive: true });
    await writeFile(join(customExisting.root, 'home/.config/xfce4/helpers.rc'), 'WebBrowser=custom-browser\n');
    expect((await customExisting.run(script, ['--user', 'ai'])).code).toBe(0);
    expect(await readFile(join(customExisting.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=custom-browser\n');
  });

  it('rejects mixed X-XFCE-Binaries helpers whose first launchable binary is Snap and writes non-Snap binary only', async () => {
    const mixed = await desktopShellFixture(dirs, { snapChromium: true });
    await writeFile(
      join(mixed.root, 'bin/chromium-browser'),
      '#!/bin/sh\necho "launched chromium-browser $*" >> "$FIXTURE_ROOT/launched-browsers"\nexit 0\n',
      { mode: 0o755 },
    );
    await writeFile(
      join(mixed.root, 'usr/share/xfce4/helpers/chromium.desktop'),
      '[Desktop Entry]\nType=X-XFCE-Helper\nX-XFCE-Category=WebBrowser\nX-XFCE-Binaries=chromium;chromium-browser;\nX-XFCE-Commands=%B;\nX-XFCE-CommandsWithParameter=%B "%s";\n',
    );
    const res = await mixed.run(script, ['--user', 'ai', '--no-firefox', '--no-chrome']);
    expect(res.code).toBe(0);
    expect(await readFile(join(mixed.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=chromium\n');
    const userDesktop = await readFile(join(mixed.root, 'home/.local/share/xfce4/helpers/chromium.desktop'), 'utf8');
    expect(userDesktop).toContain('X-XFCE-Binaries=chromium-browser;\n');
    const resolved = await resolveAndLaunchXfceHelper(mixed.root, 'https://mixed-binaries.example');
    expect(resolved.id).toBe('chromium');
    expect(resolved.binary).toBe('chromium-browser');
    expect(await readFile(join(mixed.root, 'launched-browsers'), 'utf8')).toContain('launched chromium-browser https://mixed-binaries.example');
  });

  it('writes generated XFCE helpers under custom XDG_DATA_HOME inside HOME and skips unsafe outside XDG_DATA_HOME', async () => {
    // 1. Custom XDG_DATA_HOME inside $TARGET_HOME writes, verifies, resolves, and launches from that XDG dir.
    const customXdg = await desktopShellFixture(dirs, {
      chromeDownloadOk: true,
      curlOk: false,
      xdgDataHome: 'home/.xdg-custom/data',
    });
    const resCustom = await customXdg.run(script, ['--user', 'ai', '--no-firefox']);
    expect(resCustom.code).toBe(0);
    expect(existsSync(join(customXdg.root, 'home/.local/share/xfce4/helpers/google-chrome.desktop'))).toBe(false);
    expect(existsSync(join(customXdg.root, 'home/.xdg-custom/data/xfce4/helpers/google-chrome.desktop'))).toBe(true);
    expect(await readFile(join(customXdg.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=google-chrome\n');
    const resolvedCustom = await resolveAndLaunchXfceHelper(
      customXdg.root,
      'https://custom-xdg.example',
      join(customXdg.root, 'home/.xdg-custom/data'),
    );
    expect(resolvedCustom.id).toBe('google-chrome');
    expect(await readFile(join(customXdg.root, 'launched-browsers'), 'utf8')).toContain('launched google-chrome-stable https://custom-xdg.example');

    // 2. XDG_DATA_HOME with duplicate slashes ($TARGET_HOME/cache//data/) normalizes cleanly, binds helpers.rc, and launches.
    const dupSlashXdg = await desktopShellFixture(dirs, {
      chromeDownloadOk: true,
      curlOk: false,
      xdgDataHome: 'home/cache//data/',
    });
    expect((await dupSlashXdg.run(script, ['--user', 'ai', '--no-firefox'])).code).toBe(0);
    expect(existsSync(join(dupSlashXdg.root, 'home/cache/data/xfce4/helpers/google-chrome.desktop'))).toBe(true);
    expect(await readFile(join(dupSlashXdg.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=google-chrome\n');
    const resolvedDup = await resolveAndLaunchXfceHelper(
      dupSlashXdg.root,
      'https://dup-slash-xdg.example',
      join(dupSlashXdg.root, 'home/cache/data'),
    );
    expect(resolvedDup.id).toBe('google-chrome');
    expect(await readFile(join(dupSlashXdg.root, 'launched-browsers'), 'utf8')).toContain('launched google-chrome-stable https://dup-slash-xdg.example');

    // 3. XDG_DATA_HOME outside $TARGET_HOME with no visible system helper skips writing outside and keeps existing helpers.rc.
    const outsideXdg = await desktopShellFixture(dirs, {
      snapFirefox: true,
      chromeDownloadOk: true,
      curlOk: false,
      xdgDataHome: 'outside-xdg',
    });
    await mkdir(join(outsideXdg.root, 'outside-xdg'), { recursive: true });
    await mkdir(join(outsideXdg.root, 'home/.config/xfce4'), { recursive: true });
    await writeFile(join(outsideXdg.root, 'home/.config/xfce4/helpers.rc'), 'WebBrowser=firefox\n');
    expect((await outsideXdg.run(script, ['--user', 'ai', '--no-firefox'])).code).toBe(0);
    expect(existsSync(join(outsideXdg.root, 'outside-xdg/xfce4/helpers/google-chrome.desktop'))).toBe(false);
    expect(existsSync(join(outsideXdg.root, 'home/.local/share/xfce4/helpers/google-chrome.desktop'))).toBe(false);
    expect(await readFile(join(outsideXdg.root, 'home/.config/xfce4/helpers.rc'), 'utf8')).toBe('WebBrowser=firefox\n');
  });

  it('installs IM.codes centered SVG wallpaper, librsvg support, and pre-seeds xfce4-desktop.xml only when absent', async () => {
    const fresh = await desktopShellFixture(dirs, { firefox: true, chrome: true });
    const res = await fresh.run(script, ['--no-firefox']);
    expect(res.code).toBe(0);

    const svgPath = join(fresh.root, 'usr/local/share/imcodes/imcodes-wallpaper.svg');
    expect(existsSync(svgPath)).toBe(true);
    const svg = await readFile(svgPath, 'utf8');
    expect(svg).toContain('viewBox="0 0 1920 1080"');
    expect(svg).toContain('#070b12');
    expect(svg).toContain('IM');
    expect(svg).toContain('.codes');
    expect(svg).toContain('POWERED BY IM.codes');
    expect(svg).not.toContain('aiDesk.to');

    const desktopXmlPath = join(fresh.root, 'home/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml');
    expect(existsSync(desktopXmlPath)).toBe(true);
    const xml = await readFile(desktopXmlPath, 'utf8');
    expect(xml).toContain('name="monitorscreen"');
    expect(xml).toContain('name="monitor0"');
    expect(xml).toContain('name="monitorVNC-0"');
    expect(xml).toContain('name="image-style" type="int" value="5"');
    expect(xml).toContain('name="color-style" type="int" value="0"');
    expect(xml).toContain('imcodes-wallpaper.svg');

    // Generated session script must parse cleanly under bash -n.
    const sessionPath = join(fresh.root, 'usr/local/lib/imcodes/imcodes-desktop-session.sh');
    const syntax = spawnSync('bash', ['-n', sessionPath], { encoding: 'utf8' });
    expect(syntax.status).toBe(0);

    // Optional PNG rasterization fallback takes precedence when rsvg-convert produces a non-empty PNG.
    const pngFixture = await desktopShellFixture(dirs, { firefox: true, chrome: true });
    await writeFile(
      join(pngFixture.root, 'bin/rsvg-convert'),
      '#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done\nprintf "PNGDATA" > "$out"\n',
      { mode: 0o755 },
    );
    expect((await pngFixture.run(script, ['--no-firefox'])).code).toBe(0);
    expect(existsSync(join(pngFixture.root, 'usr/local/share/imcodes/imcodes-wallpaper.png'))).toBe(true);
    expect(await readFile(join(pngFixture.root, 'home/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml'), 'utf8'))
      .toContain('imcodes-wallpaper.png');

    // dnf/yum builds include librsvg2 cleanly.
    const dnfFixture = await desktopShellFixture(dirs, { pkgMgr: 'dnf', firefox: true, chrome: true });
    expect((await dnfFixture.run(script, ['--no-firefox'])).code).toBe(0);
    expect(await dnfFixture.calls()).toContain('dnf install -y -q mousepad ristretto xarchiver xfce4-taskmanager xfce4-screenshooter unzip zip curl wget librsvg2');

    // Pre-existing user xfce4-desktop.xml must NEVER be overwritten.
    const existing = await desktopShellFixture(dirs, { firefox: true, chrome: true });
    const existingXmlDir = join(existing.root, 'home/.config/xfce4/xfconf/xfce-perchannel-xml');
    await mkdir(existingXmlDir, { recursive: true });
    const customXml = '<channel name="xfce4-desktop" version="1.0"><property name="last-image" type="string" value="/home/ai/custom.jpg"/></channel>\n';
    await writeFile(join(existingXmlDir, 'xfce4-desktop.xml'), customXml);
    expect((await existing.run(script, ['--no-firefox'])).code).toBe(0);
    expect(await readFile(join(existingXmlDir, 'xfce4-desktop.xml'), 'utf8')).toBe(customXml);

    // Symlinked ~/.config must be refused safely without traversing into outside target
    // and must NOT leave runtime wallpaper updates authorized when session starts.
    const symFixture = await desktopShellFixture(dirs, { firefox: true, chrome: true });
    const outsideTarget = join(symFixture.root, 'outside-config');
    await mkdir(outsideTarget, { recursive: true });
    await symlink(outsideTarget, join(symFixture.root, 'home/.config'));
    expect((await symFixture.run(script, ['--no-firefox'])).code).toBe(0);
    expect(existsSync(join(outsideTarget, 'xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml'))).toBe(false);
    expect(existsSync(join(outsideTarget, 'imcodes/managed-wallpaper'))).toBe(false);

    const symSession = await readFile(join(symFixture.root, 'usr/local/lib/imcodes/imcodes-desktop-session.sh'), 'utf8');
    const symMatch = /run_imcodes_session_body\(\) \{\n([\s\S]*?)\n\}\n\ntrap cleanup_session_processes/.exec(symSession);
    expect(symMatch?.[1]).toBeTruthy();
    const symInner = symMatch![1]
      .replaceAll('  sleep 2', '  sleep 0')
      .replace(/  if \[\[ -n "\$DBUS_DAEMON_PID"[\s\S]*exec startxfce4$/m, '  wait')
      .replace(/\blocal\s+/g, '');
    const symBin = join(symFixture.root, 'sym-mock-bin');
    const symXfLog = join(symFixture.root, 'sym-xfconf-set.log');
    await mkdir(symBin, { recursive: true });
    await writeFile(join(symBin, 'pulseaudio'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(symBin, 'at-spi-bus-launcher'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(symBin, 'xfdesktop'), '#!/bin/sh\necho "reload $*" >> "$XF_LOG"\n', { mode: 0o755 });
    await writeFile(join(symBin, 'xrandr'), '#!/bin/sh\necho "Monitors: 1"\necho " 0: +*Virtual-1 1920/508x1080/285+0+0  Virtual-1"\n', { mode: 0o755 });
    await writeFile(join(symBin, 'xfconf-query'), '#!/bin/sh\ncase "$*" in *xfce4-desktop*) echo "$*" >> "$XF_LOG" ;; esac\nexit 0\n', { mode: 0o755 });
    const symRuntimeRes = spawnSync('bash', ['-c', symInner], {
      encoding: 'utf8',
      env: { PATH: `${symBin}:/usr/bin:/bin`, HOME: join(symFixture.root, 'home'), XF_LOG: symXfLog },
    });
    expect(symRuntimeRes.status).toBe(0);
    expect(existsSync(symXfLog)).toBe(false);
  });

  it('applies session runtime wallpaper only to unset or stock monitors and leaves user configs untouched', async () => {
    const fixture = await desktopShellFixture(dirs, { firefox: true, chrome: true });
    expect((await fixture.run(script, ['--no-firefox'])).code).toBe(0);
    const session = await readFile(join(fixture.root, 'usr/local/lib/imcodes/imcodes-desktop-session.sh'), 'utf8');
    // Extract the inner session body function
    const match = /run_imcodes_session_body\(\) \{\n([\s\S]*?)\n\}\n\ntrap cleanup_session_processes/.exec(session);
    expect(match?.[1]).toBeTruthy();
    const innerBody = match![1]
      .replaceAll('  sleep 2', '  sleep 0')
      .replace(/  if \[\[ -n "\$DBUS_DAEMON_PID"[\s\S]*exec startxfce4$/m, '  wait')
      .replace(/\blocal\s+/g, '');

    const runSessionSnippet = async (
      homeDir: string,
      opts: { failReadCustom?: boolean; failList?: boolean; xdgConfigHome?: string } = {},
    ) => {
      const binDir = join(homeDir, 'mock-bin');
      const xfLog = join(homeDir, `xfconf-set-${Math.random().toString(36).slice(2)}.log`);
      await mkdir(binDir, { recursive: true });
      await writeFile(join(binDir, 'pulseaudio'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await writeFile(join(binDir, 'gsettings'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await writeFile(join(binDir, 'at-spi-bus-launcher'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await writeFile(join(binDir, 'xfdesktop'), '#!/bin/sh\necho "reload $*" >> "$XF_LOG"\n', { mode: 0o755 });
      await writeFile(join(binDir, 'xrandr'), '#!/bin/sh\necho "Monitors: 1"\necho " 0: +*Virtual-1 1920/508x1080/285+0+0  Virtual-1"\n', { mode: 0o755 });
      await writeFile(join(binDir, 'xfconf-query'), `#!/usr/bin/env bash
if [[ "$*" == *" -l"* ]]; then
  if [[ "${opts.failList ? '1' : '0'}" -eq 1 ]]; then
    exit 1
  fi
  echo "/backdrop/screen0/monitorscreen/workspace0/last-image"
  echo "/backdrop/screen0/monitorscreen/workspace0/image-style"
  echo "/backdrop/screen0/monitorCustom/workspace0/last-image"
  echo "/backdrop/screen0/monitorDisabledNone/workspace0/last-image"
  echo "/backdrop/screen0/monitorDisabledNone/workspace0/image-style"
  echo "/backdrop/screen0/monitorStyleReadFail/workspace0/last-image"
  echo "/backdrop/screen0/monitorStyleReadFail/workspace0/image-style"
  exit 0
fi
if [[ "$*" == *" -s "* && "$*" == *"xfce4-desktop"* ]]; then
  echo "$*" >> "$XF_LOG"
  exit 0
fi
if [[ "$*" == *"xfce4-session"* ]]; then
  exit 0
fi
case "$*" in
  *"/monitorscreen/workspace0/last-image"*) echo "${join(fixture.root, 'usr/share/backgrounds/xfce/xfce-stripes.jpg')}" ;;
  *"/monitorscreen/workspace0/image-style"*) echo "5" ;;
  *"/monitorCustom/workspace0/last-image"*)
    if [[ "${opts.failReadCustom ? '1' : '0'}" -eq 1 ]]; then
      exit 1
    fi
    echo "/home/ai/Pictures/mine.png"
    ;;
  *"/monitorDisabledNone/workspace0/last-image"*) echo "${join(fixture.root, 'usr/local/share/imcodes/imcodes-wallpaper.svg')}" ;;
  *"/monitorDisabledNone/workspace0/image-style"*) echo "0" ;;
  *"/monitorStyleReadFail/workspace0/last-image"*) echo "${join(fixture.root, 'usr/local/share/imcodes/imcodes-wallpaper.svg')}" ;;
  *"/monitorStyleReadFail/workspace0/image-style"*) exit 1 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
      const env: Record<string, string> = {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: homeDir,
        XF_LOG: xfLog,
      };
      if (opts.xdgConfigHome !== undefined) env.XDG_CONFIG_HOME = opts.xdgConfigHome;
      const res = spawnSync('bash', ['-c', innerBody], { encoding: 'utf8', env });
      expect(res.status).toBe(0);
      return existsSync(xfLog) ? await readFile(xfLog, 'utf8') : '';
    };

    // 1. Pre-seeded IM.codes config updates stock / discovered monitors, never touches monitorCustom,
    // monitorDisabledNone (image-style=0 even with branded last-image), or monitorStyleReadFail (style read failure)
    const managedLog = await runSessionSnippet(join(fixture.root, 'home'));
    expect(managedLog).toContain('/backdrop/screen0/monitorscreen/workspace0/last-image');
    expect(managedLog).toContain('/backdrop/screen0/monitorVirtual-1/workspace0/last-image');
    expect(managedLog).not.toContain('monitorCustom');
    expect(managedLog).not.toContain('monitorDisabledNone');
    expect(managedLog).not.toContain('monitorStyleReadFail');

    // 2. Counterexample: read failure on an existing property (while writes succeed) MUST NOT treat failure as unset
    const readFailLog = await runSessionSnippet(join(fixture.root, 'home'), { failReadCustom: true });
    expect(readFailLog).toContain('/backdrop/screen0/monitorscreen/workspace0/last-image');
    expect(readFailLog).not.toContain('monitorCustom');

    // 3. Counterexample: xfconf-query -l failure skips all writes rather than creating fallback monitor properties
    const listFailLog = await runSessionSnippet(join(fixture.root, 'home'), { failList: true });
    expect(listFailLog).toBe('');

    // 4. Counterexample: outside XDG_CONFIG_HOME is rejected
    const outsideCfgLog = await runSessionSnippet(join(fixture.root, 'home'), {
      xdgConfigHome: join(fixture.root, 'outside-xdg'),
    });
    expect(outsideCfgLog).toBe('');

    // 5. Pre-existing user xfce4-desktop.xml without managed-wallpaper marker (even containing imcodes-wallpaper text) is untouched
    const userHome = join(fixture.root, 'custom-user-home');
    await mkdir(join(userHome, '.config/xfce4/xfconf/xfce-perchannel-xml'), { recursive: true });
    await writeFile(
      join(userHome, '.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml'),
      '<channel name="xfce4-desktop" version="1.0"><!-- imcodes-wallpaper.svg --><property name="last-image" type="string" value="/home/ai/bg.png"/></channel>\n',
    );
    const customLog = await runSessionSnippet(userHome);
    expect(customLog).toBe('');
  });
});

const PASSWD = [
  'root:x:0:0:root:/root:/bin/bash',
  'daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin',
  'svc:x:998:998::/var/lib/svc:/bin/bash',
  'ghost:x:1000:1000::/home/ghost:/bin/bash',
  'ai:x:1001:1001::/home/ai:/bin/bash',
  'locked:x:1002:1002::/home/locked:/usr/sbin/nologin',
  'nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin',
].join('\n');

describe('linux basic desktop environment', () => {
  it('sees a display only when an X server socket exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-x11-'));
    dirs.push(dir);
    expect(linuxGraphicalDisplayAvailable(dir)).toBe(false);
    await writeFile(join(dir, 'not-a-display'), '');
    expect(linuxGraphicalDisplayAvailable(dir)).toBe(false);
    await writeFile(join(dir, 'X99'), '');
    expect(linuxGraphicalDisplayAvailable(dir)).toBe(true);
    expect(linuxGraphicalDisplayAvailable(join(dir, 'missing'))).toBe(false);
  });

  it('runs the desktop as the primary human login, never root or a service account', () => {
    const homes = new Set(['/home/ai', '/home/locked']);
    expect(pickLinuxDesktopUser(PASSWD, (path) => homes.has(path))).toBe('ai');
    expect(pickLinuxDesktopUser(PASSWD, (path) => path === '/home/ghost' || path === '/home/ai')).toBe('ghost');
    expect(pickLinuxDesktopUser('root:x:0:0:root:/root:/bin/bash', () => true)).toBeNull();
  });

  it('installs the bundled recipe for that user with Firefox enabled by default', async () => {
    let scriptText = '';
    const run = vi.fn(async (scriptPath: string) => {
      scriptText = await readFile(scriptPath, 'utf8');
      return { code: 0, output: '== done ==' };
    });
    const result = await provisionLinuxDesktopEnvironment({
      supported: () => true,
      canElevate: async () => true,
      readPasswd: () => PASSWD,
      pickUser: () => 'ai',
      run,
    });
    expect(result).toEqual({ ok: true, user: 'ai' });
    expect(run).toHaveBeenCalledWith(expect.any(String), ['--user', 'ai']);
    // Byte for byte the operator script: one recipe, not a copy.
    expect(scriptText).toBe(await readFile(join(__dirname, '../../scripts/install-linux-desktop-environment.sh'), 'utf8'));
  });

  it('provisions with imcodes-desktop fallback on root-only hosts and still surfaces distro/install errors', async () => {
    const run = vi.fn(async () => ({ code: 0, output: '== done ==' }));
    await expect(provisionLinuxDesktopEnvironment({ supported: () => false }))
      .resolves.toEqual({ ok: false, reason: LINUX_DESKTOP_PROVISION_FAILURE.UNSUPPORTED_DISTRO });
    await expect(provisionLinuxDesktopEnvironment({
      supported: () => true, canElevate: async () => true, readPasswd: () => PASSWD, pickUser: () => null, run,
    })).resolves.toEqual({ ok: true, user: 'imcodes-desktop' });
    expect(run).toHaveBeenCalledWith(expect.any(String), ['--user', 'imcodes-desktop', '--ensure-user']);
    await expect(provisionLinuxDesktopEnvironment({
      supported: () => true,
      canElevate: async () => true,
      readPasswd: () => PASSWD,
      pickUser: () => 'ai',
      run: async () => ({ code: 100, output: 'E: Unable to locate package xfce4' }),
    })).resolves.toMatchObject({
      ok: false,
      reason: LINUX_DESKTOP_PROVISION_FAILURE.INSTALL_FAILED,
      detail: expect.stringContaining('xfce4'),
    });
    // Negative guard: non-root without passwordless sudo MUST still fail closed with sudo_required.
    const unprivilegedRun = vi.fn(async () => ({ code: 0, output: '== done ==' }));
    await expect(provisionLinuxDesktopEnvironment({
      supported: () => true,
      canElevate: async () => false,
      detectPkgMgr: () => 'apt',
      readPasswd: () => PASSWD,
      pickUser: () => 'ai',
      run: unprivilegedRun,
    })).resolves.toEqual({
      ok: false,
      reason: LINUX_DESKTOP_PROVISION_FAILURE.SUDO_REQUIRED,
      detail: getLinuxDesktopManualInstallCommand('apt'),
    });
    expect(unprivilegedRun).not.toHaveBeenCalled();
    expect(getLinuxDesktopManualInstallCommand('apt')).toContain('mousepad');
    expect(getLinuxDesktopManualInstallCommand('apt')).toContain('at-spi2-core');
    expect(getLinuxDesktopManualInstallCommand('apt')).toContain('libatk-adaptor');
    expect(getLinuxDesktopManualInstallCommand('apt')).toContain('gir1.2-atspi-2.0');
    expect(getLinuxDesktopManualInstallCommand('apt')).toContain('xdotool');
    expect(getLinuxDesktopManualInstallCommand('dnf')).toContain('thunar');
    expect(getLinuxDesktopManualInstallCommand('dnf')).toContain('at-spi2-core at-spi2-atk');
    expect(getLinuxDesktopManualInstallCommand('dnf')).toContain('xdotool');
    expect(getLinuxDesktopManualInstallCommand('yum')).toContain('sudo yum install -y');
    expect(getLinuxDesktopManualInstallCommand('yum')).toContain('at-spi2-core at-spi2-atk');
    expect(getLinuxDesktopManualInstallCommand('yum')).toContain('xdotool');
  });

  it('keeps manual install commands synchronized byte-for-byte with crates/imcodes-edge linux_desktop.rs', async () => {
    const rustSrc = await readFile(
      join(__dirname, '../../crates/imcodes-edge/src/remote_desktop/linux_desktop.rs'),
      'utf8',
    );
    const ubuntuMatch = /pub const UBUNTU_MANUAL_INSTALL_CMD: &str = "([^"]+)";/.exec(rustSrc);
    const centosMatch = /pub const CENTOS_MANUAL_INSTALL_CMD: &str = "([^"]+)";/.exec(rustSrc);
    expect(ubuntuMatch?.[1]).toBe(getLinuxDesktopManualInstallCommand('apt'));
    expect(centosMatch?.[1]).toBe(getLinuxDesktopManualInstallCommand('dnf'));
  });
});

describe.skipIf(process.platform === 'win32')('AT-SPI2 packages, fixed XDG_RUNTIME_DIR/bus, and dbus-launch fallback', () => {
  const script = join(__dirname, '../../scripts/install-linux-desktop-environment.sh');

  it('tolerates distro package name differences in ACCESSIBILITY_PACKAGES on both apt and dnf', async () => {
    const aptPartial = await desktopShellFixture(dirs, {
      pkgMgr: 'apt',
      firefox: true,
      failPackages: ['libatk-bridge2.0-0t64'],
    });
    const aptRes = await aptPartial.run(script, ['--no-firefox']);
    expect(aptRes.code).toBe(0);
    const aptCalls = await aptPartial.calls();
    expect(aptCalls).toContain('apt-get install -y -qq libatk-adaptor -o DPkg::Lock::Timeout=180');
    expect(aptCalls).toContain('apt-get install -y -qq libatk-bridge2.0-0 -o DPkg::Lock::Timeout=180');

    const dnfPartial = await desktopShellFixture(dirs, {
      pkgMgr: 'dnf',
      firefox: true,
      failPackages: ['at-spi2-atk'],
    });
    const dnfRes = await dnfPartial.run(script, ['--no-firefox']);
    expect(dnfRes.code).toBe(0);
    const dnfCalls = await dnfPartial.calls();
    expect(dnfCalls).toContain('dnf install -y -q dbus-daemon');
  });

  it('binds fixed $XDG_RUNTIME_DIR/bus, cleans stale dead socket + spawned processes, exports AT-SPI2 vars without duplicates, and launches at-spi-bus-launcher', async () => {
    const fixture = await desktopShellFixture(dirs, { firefox: true, chrome: true });
    expect((await fixture.run(script, ['--no-firefox'])).code).toBe(0);
    const sessionScript = join(fixture.root, 'usr/local/lib/imcodes/imcodes-desktop-session.sh');

    const work = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'imc-a11y-'));
    dirs.push(work);
    const binDir = join(work, 'bin');
    const xdgDir = join(work, 'xdg');
    const logFile = join(work, 'events.log');
    const capturedEnvFile = join(work, 'xfce-env.txt');
    const daemonPidFile = join(work, 'dbus-daemon.pid');
    await mkdir(binDir, { recursive: true });
    await mkdir(xdgDir, { recursive: true, mode: 0o700 });
    await chmod(xdgDir, 0o700);

    // Pre-create a REAL dead stale Unix socket (rename while listening, then close listener so socket file stays).
    const staleSocketPath = join(xdgDir, 'bus');
    const tmpListenSock = join(work, 'tmp-stale.sock');
    await new Promise<void>((resolve, reject) => {
      const srv = createServer();
      srv.on('error', reject);
      srv.listen(tmpListenSock, () => {
        void rename(tmpListenSock, staleSocketPath)
          .then(() => srv.close(() => resolve()), reject);
      });
    });
    expect(lstatSync(staleSocketPath).isSocket()).toBe(true);

    // Mock dbus-send returning real ECONNREFUSED stderr for dead stale socket probe.
    await writeFile(
      join(binDir, 'dbus-send'),
      `#!/usr/bin/env bash
printf 'Failed to open connection to "session" message bus: Failed to connect to socket %s: Connection refused\\n' "\${DBUS_SESSION_BUS_ADDRESS#unix:path=}" >&2
exit 1
`,
      { mode: 0o755 },
    );
    // Mock --nofork dbus-daemon that creates a real listening unix socket using node and unlinks its bound path on SIGTERM (matching real dbus-daemon).
    const mockDaemonHelper = join(work, 'mock-dbus-daemon.mjs');
    await writeFile(
      mockDaemonHelper,
      `import { createServer } from 'node:net';
import { unlinkSync, writeFileSync } from 'node:fs';
const addrArg = process.argv.find((a) => a.startsWith('--address=unix:path=')) ?? '';
const sock = addrArg.slice('--address=unix:path='.length);
const pidOut = process.env.MOCK_DBUS_PID_FILE;
if (pidOut) writeFileSync(pidOut, String(process.pid));
const srv = createServer();
srv.listen(sock, () => {});
process.on('SIGTERM', () => srv.close(() => {
  try { unlinkSync(sock); } catch {}
  process.exit(0);
}));
setInterval(() => {}, 1000);
`,
    );
    await writeFile(
      join(binDir, 'dbus-daemon'),
      `#!/usr/bin/env bash
printf 'dbus-daemon %s\\n' "$*" >> '${logFile}'
exec "${process.execPath}" '${mockDaemonHelper}' "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(binDir, 'at-spi-bus-launcher'),
      `#!/usr/bin/env bash
printf 'at-spi-bus-launcher %s\\n' "$*" >> '${logFile}'
trap 'printf "at-spi-killed\\n" >> "${logFile}"; exit 0' TERM INT
sleep 30 &
wait $!
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(binDir, 'gsettings'),
      `#!/usr/bin/env bash
printf 'gsettings %s\\n' "$*" >> '${logFile}'
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(binDir, 'xfconf-query'),
      `#!/usr/bin/env bash
printf 'xfconf-query %s\\n' "$*" >> '${logFile}'
`,
      { mode: 0o755 },
    );
    await writeFile(join(binDir, 'pulseaudio'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const sockModeFile = join(work, 'sock-mode.txt');
    await writeFile(
      join(binDir, 'startxfce4'),
      `#!/usr/bin/env bash
env | sort > '${capturedEnvFile}'
{ stat -c '%a' '${staleSocketPath}' 2>/dev/null || stat -f '%Lp' '${staleSocketPath}'; } > '${sockModeFile}'
printf 'startxfce4-ran\\n' >> '${logFile}'
sleep 0.2
`,
      { mode: 0o755 },
    );

    const runRes = spawnSync('bash', [sessionScript], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        XDG_RUNTIME_DIR: xdgDir,
        MOCK_DBUS_PID_FILE: daemonPidFile,
        // Pre-seed GTK_MODULES with gail to verify zero duplicate entries.
        GTK_MODULES: 'canberra-gtk-module:gail',
      },
    });
    expect(runRes.status).toBe(0);

    const logText = await readFile(logFile, 'utf8');
    expect(logText).toContain(`dbus-daemon --session --nofork --address=unix:path=${xdgDir}/.b`);
    expect(logText).toContain('gsettings set org.gnome.desktop.interface toolkit-accessibility true');
    expect(logText).toContain('xfconf-query -c xfce4-session -p /general/StartAssistiveTechnologies');
    expect(logText).toContain('at-spi-bus-launcher --launch-immediately');
    expect(logText).toContain('startxfce4-ran');
    expect(logText).toContain('at-spi-killed');
    expect((await readFile(sockModeFile, 'utf8')).trim()).toBe('600');

    const capturedEnv = await readFile(capturedEnvFile, 'utf8');
    expect(capturedEnv).toContain(`DBUS_SESSION_BUS_ADDRESS=unix:path=${staleSocketPath}\n`);
    expect(capturedEnv).toContain('ACCESSIBILITY_ENABLED=1\n');
    expect(capturedEnv).toContain('GNOME_ACCESSIBILITY=1\n');
    expect(capturedEnv).toContain('QT_ACCESSIBILITY=1\n');
    expect(capturedEnv).toContain('QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1\n');
    expect(capturedEnv).toContain('NO_AT_BRIDGE=0\n');
    const gtkModulesLine = capturedEnv.split('\n').find((l) => l.startsWith('GTK_MODULES=')) ?? '';
    expect(gtkModulesLine).toBe('GTK_MODULES=canberra-gtk-module:gail:atk-bridge');

    // Owned published + private sockets and --nofork dbus-daemon process are cleaned up cleanly on session exit.
    expect(existsSync(staleSocketPath)).toBe(false);
    expect(readdirSync(xdgDir)).toEqual([]);
    const spawnedDaemonPid = Number((await readFile(daemonPidFile, 'utf8')).trim());
    expect(Number.isInteger(spawnedDaemonPid) && spawnedDaemonPid > 0).toBe(true);
    let alive = true;
    try { process.kill(spawnedDaemonPid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  });

  it('preserves live uncertain bus, regular bus file, and replaced socket dev:ino across TERM shutdown', async () => {
    const fixture = await desktopShellFixture(dirs, { firefox: true, chrome: true });
    expect((await fixture.run(script, ['--no-firefox'])).code).toBe(0);
    const sessionScript = join(fixture.root, 'usr/local/lib/imcodes/imcodes-desktop-session.sh');

    const work = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'imc-a11y-p-'));
    dirs.push(work);
    const binDir = join(work, 'bin');
    const xdgUncertain = join(work, 'xdg-uncertain');
    const xdgRegular = join(work, 'xdg-regular');
    const logFile = join(work, 'preserve.log');
    await mkdir(binDir, { recursive: true });
    for (const d of [xdgUncertain, xdgRegular]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
      await chmod(d, 0o700);
    }

    await writeFile(
      join(binDir, 'dbus-launch'),
      `#!/usr/bin/env bash
printf 'dbus-launch %s\\n' "$*" >> '${logFile}'
shift
export DBUS_SESSION_BUS_ADDRESS="unix:abstract=/tmp/preserve-fallback"
exec "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(join(binDir, 'pulseaudio'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(binDir, 'gsettings'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(binDir, 'xfconf-query'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(binDir, 'at-spi-bus-launcher'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // Case 1: Live socket whose dbus-send fails with timeout/uncertain error (NOT Connection refused) -> preserved!
    const liveBus = join(xdgUncertain, 'bus');
    const liveSrv = createServer();
    await new Promise<void>((resolve, reject) => {
      liveSrv.on('error', reject);
      liveSrv.listen(liveBus, () => resolve());
    });
    const liveInoBefore = lstatSync(liveBus).ino;
    await writeFile(
      join(binDir, 'dbus-send'),
      '#!/usr/bin/env bash\necho "Failed to open connection: Connection timed out" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    await writeFile(
      join(binDir, 'dbus-daemon'),
      `#!/usr/bin/env bash
printf 'dbus-daemon-should-not-run\\n' >> '${logFile}'
`,
      { mode: 0o755 },
    );
    await writeFile(join(binDir, 'startxfce4'), '#!/usr/bin/env bash\necho ok > /dev/null\n', { mode: 0o755 });

    try {
      const uncertainRes = spawnSync('bash', [sessionScript], {
        encoding: 'utf8',
        env: { PATH: `${binDir}:/usr/bin:/bin`, XDG_RUNTIME_DIR: xdgUncertain },
      });
      expect(uncertainRes.status).toBe(0);
      expect(lstatSync(liveBus).isSocket()).toBe(true);
      expect(lstatSync(liveBus).ino).toBe(liveInoBefore);
      expect(await readFile(logFile, 'utf8')).not.toContain('dbus-daemon-should-not-run');
    } finally {
      await new Promise<void>((resolve) => liveSrv.close(() => resolve()));
    }

    // Case 2: Regular non-socket file at $XDG_RUNTIME_DIR/bus -> NEVER deleted, falls back to dbus-launch.
    const regFile = join(xdgRegular, 'bus');
    await writeFile(regFile, 'do-not-delete-regular-file');
    const regRes = spawnSync('bash', [sessionScript], {
      encoding: 'utf8',
      env: { PATH: `${binDir}:/usr/bin:/bin`, XDG_RUNTIME_DIR: xdgRegular },
    });
    expect(regRes.status).toBe(0);
    expect(await readFile(regFile, 'utf8')).toBe('do-not-delete-regular-file');

    // Case 3: Replaced socket dev:ino survives BOTH SIGTERM and normal exit (even with real dbus-daemon
    // unlinking its bound private socket on exit), AND startup-time SIGTERM reaps daemon + private socket.
    const useRealDbus = existsSync('/usr/bin/dbus-daemon') && existsSync('/usr/bin/dbus-send');
    const canConnectUnix = (sockPath: string) => new Promise<boolean>((resolve) => {
      const sock = connect(sockPath);
      sock.once('connect', () => { sock.end(); resolve(true); });
      sock.once('error', () => resolve(false));
    });
    const probeBusId = (sockPath: string): string => {
      const res = spawnSync('/usr/bin/dbus-send', [
        '--session', '--dest=org.freedesktop.DBus', '--type=method_call', '--print-reply',
        '/org/freedesktop/DBus', 'org.freedesktop.DBus.GetId',
      ], { encoding: 'utf8', env: { DBUS_SESSION_BUS_ADDRESS: `unix:path=${sockPath}` } });
      expect(res.status).toBe(0);
      const idMatch = /string "([^"]+)"/.exec(res.stdout);
      expect(idMatch?.[1]).toBeTruthy();
      return idMatch![1];
    };

    const runReplacementScenario = async (mode: 'term' | 'normal') => {
      const scenarioWork = await mkdtemp(join(work, `sc-${mode}-`));
      const sBinDir = join(scenarioWork, 'bin');
      const sXdg = join(scenarioWork, 'xdg');
      await mkdir(sBinDir, { recursive: true });
      await mkdir(sXdg, { recursive: true, mode: 0o700 });
      await chmod(sXdg, 0o700);
      await writeFile(join(sBinDir, 'pulseaudio'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await writeFile(join(sBinDir, 'gsettings'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await writeFile(join(sBinDir, 'xfconf-query'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await writeFile(join(sBinDir, 'at-spi-bus-launcher'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const daemonPidFile = join(scenarioWork, 'daemon.pid');
      const mockDaemonHelper = join(scenarioWork, 'mock-dbus.mjs');
      await writeFile(
        mockDaemonHelper,
        `import { createServer } from 'node:net';
import { unlinkSync, writeFileSync } from 'node:fs';
const addrArg = process.argv.find((a) => a.startsWith('--address=unix:path=')) ?? '';
const sock = addrArg.slice('--address=unix:path='.length);
writeFileSync('${daemonPidFile}', String(process.pid));
const srv = createServer();
srv.listen(sock, () => {});
process.on('SIGTERM', () => srv.close(() => {
  try { unlinkSync(sock); } catch {}
  process.exit(0);
}));
setInterval(() => {}, 1000);
`,
      );
      await writeFile(
        join(sBinDir, 'dbus-daemon'),
        useRealDbus
          ? `#!/usr/bin/env bash
printf '%s\n' "$$" > '${daemonPidFile}'
exec /usr/bin/dbus-daemon "$@"
`
          : `#!/usr/bin/env bash
exec "${process.execPath}" '${mockDaemonHelper}' "$@"
`,
        { mode: 0o755 },
      );

      const readyFile = join(scenarioWork, 'xfce-ready');
      const stopFile = join(scenarioWork, 'xfce-stop');
      await writeFile(
        join(sBinDir, 'startxfce4'),
        mode === 'term'
          ? `#!/usr/bin/env bash
touch '${readyFile}'
trap 'exit 0' TERM INT
sleep 30 &
wait $!
`
          : `#!/usr/bin/env bash
touch '${readyFile}'
while [[ ! -f '${stopFile}' ]]; do sleep 0.05; done
exit 0
`,
        { mode: 0o755 },
      );

      const targetBus = join(sXdg, 'bus');
      const replRawSock = join(scenarioWork, 'repl.sock');
      let replProc: ReturnType<typeof spawn> | null = null;
      let replSrv: ReturnType<typeof createServer> | null = null;
      if (useRealDbus) {
        replProc = spawn('/usr/bin/dbus-daemon', ['--session', '--nofork', `--address=unix:path=${replRawSock}`], {
          stdio: 'ignore',
        });
        await vi.waitFor(() => { expect(existsSync(replRawSock)).toBe(true); }, { timeout: 5_000, interval: 20 });
      } else {
        replSrv = createServer();
        await new Promise<void>((resolve, reject) => {
          replSrv!.on('error', reject);
          replSrv!.listen(replRawSock, () => resolve());
        });
      }

      let childStderr = '';
      const child = spawn('bash', [sessionScript], {
        env: { PATH: `${sBinDir}:/usr/bin:/bin`, XDG_RUNTIME_DIR: sXdg },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stderr?.on('data', (d) => { childStderr += d.toString(); });
      try {
        await vi.waitFor(() => {
          if (!existsSync(readyFile) && child.exitCode !== null) {
            throw new Error(`sessionScript exited early code=${child.exitCode} stderr=${childStderr}`);
          }
          expect(existsSync(readyFile)).toBe(true);
        }, { timeout: 5_000, interval: 25 });

        expect(await canConnectUnix(targetBus)).toBe(true);
        const origBusId = useRealDbus ? probeBusId(targetBus) : '';
        const replBusId = useRealDbus ? probeBusId(replRawSock) : '';
        if (useRealDbus) expect(replBusId).not.toBe(origBusId);

        await rename(replRawSock, targetBus);
        const newIno = lstatSync(targetBus).ino;

        if (mode === 'term') {
          child.kill('SIGTERM');
        } else {
          await writeFile(stopFile, 'go');
        }
        const exitCode = await new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
        if (mode === 'normal') expect(exitCode).toBe(0);

        expect(lstatSync(targetBus).isSocket()).toBe(true);
        expect(lstatSync(targetBus).ino).toBe(newIno);
        // Replacement 'bus' remains; private socket (.b*) must have been cleaned up (real dbus-daemon may create dbus-1/).
        expect(readdirSync(sXdg).filter((entry) => entry.startsWith('.b'))).toEqual([]);
        expect(readdirSync(sXdg)).toContain('bus');
        // Replacement bus MUST remain reachable/connectable (not unlinked or broken by old dbus-daemon).
        expect(await canConnectUnix(targetBus)).toBe(true);
        if (useRealDbus) expect(probeBusId(targetBus)).toBe(replBusId);

        const pid = Number((await readFile(daemonPidFile, 'utf8')).trim());
        let daemonAlive = true;
        try { process.kill(pid, 0); } catch { daemonAlive = false; }
        expect(daemonAlive).toBe(false);
      } finally {
        if (replProc && replProc.exitCode === null) {
          replProc.kill('SIGTERM');
          await new Promise<void>((resolve) => replProc!.on('exit', () => resolve()));
        }
        if (replSrv) {
          await new Promise<void>((resolve) => replSrv!.close(() => resolve()));
        }
      }
    };

    await runReplacementScenario('term');
    await runReplacementScenario('normal');

    // Case 3c: SIGTERM during dbus-daemon startup wait loop kills daemon PID and cleans private socket.
    const xdgStartup = join(work, 'xdg-startup-term');
    const binStartup = join(work, 'bin-startup');
    await mkdir(xdgStartup, { recursive: true, mode: 0o700 });
    await chmod(xdgStartup, 0o700);
    await mkdir(binStartup, { recursive: true });
    for (const tool of ['pulseaudio', 'gsettings', 'xfconf-query', 'at-spi-bus-launcher']) {
      await writeFile(join(binStartup, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const startupPidFile = join(work, 'startup-dbus.pid');
    const startupXfceMarker = join(work, 'startup-xfce-ran');
    const startupDaemonHelper = join(work, 'startup-dbus.mjs');
    await writeFile(
      startupDaemonHelper,
      `import { writeFileSync } from 'node:fs';
writeFileSync('${startupPidFile}', String(process.pid));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );
    await writeFile(
      join(binStartup, 'dbus-daemon'),
      `#!/usr/bin/env bash
exec "${process.execPath}" '${startupDaemonHelper}' "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(binStartup, 'startxfce4'),
      `#!/usr/bin/env bash
touch '${startupXfceMarker}'
`,
      { mode: 0o755 },
    );
    const startupChild = spawn('bash', [sessionScript], {
      env: { PATH: `${binStartup}:/usr/bin:/bin`, XDG_RUNTIME_DIR: xdgStartup },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await vi.waitFor(() => { expect(existsSync(startupPidFile)).toBe(true); }, { timeout: 5_000, interval: 20 });
    startupChild.kill('SIGTERM');
    await new Promise<void>((resolve) => startupChild.on('exit', () => resolve()));
    expect(existsSync(startupXfceMarker)).toBe(false);
    expect(readdirSync(xdgStartup)).toEqual([]);
    const startupDaemonPid = Number((await readFile(startupPidFile, 'utf8')).trim());
    let startupDaemonAlive = true;
    try { process.kill(startupDaemonPid, 0); } catch { startupDaemonAlive = false; }
    expect(startupDaemonAlive).toBe(false);
  });

  it('refuses symlinked $XDG_RUNTIME_DIR/bus even when dbus-daemon exists and falls back cleanly', async () => {
    const fixture = await desktopShellFixture(dirs, { firefox: true, chrome: true });
    expect((await fixture.run(script, ['--no-firefox'])).code).toBe(0);
    const sessionScript = join(fixture.root, 'usr/local/lib/imcodes/imcodes-desktop-session.sh');

    const work = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'imc-a11y-sb-'));
    dirs.push(work);
    const binDir = join(work, 'bin');
    const xdgDir = join(work, 'xdg');
    const outsideTarget = join(work, 'outside-bus-target');
    const logFile = join(work, 'symbus.log');
    await mkdir(binDir, { recursive: true });
    await mkdir(xdgDir, { recursive: true, mode: 0o700 });
    await chmod(xdgDir, 0o700);
    await writeFile(outsideTarget, 'keep-me');
    await symlink(outsideTarget, join(xdgDir, 'bus'));

    await writeFile(
      join(binDir, 'dbus-daemon'),
      `#!/usr/bin/env bash
printf 'dbus-daemon-ran\\n' >> '${logFile}'
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(binDir, 'dbus-launch'),
      `#!/usr/bin/env bash
printf 'dbus-launch %s\\n' "$*" >> '${logFile}'
shift
export DBUS_SESSION_BUS_ADDRESS="unix:abstract=/tmp/sym-fallback"
exec "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(join(binDir, 'pulseaudio'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(binDir, 'gsettings'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(binDir, 'xfconf-query'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(binDir, 'at-spi-bus-launcher'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(
      join(binDir, 'startxfce4'),
      `#!/usr/bin/env bash
printf 'xfce addr=%s a11y=%s\\n' "\${DBUS_SESSION_BUS_ADDRESS:-}" "\${ACCESSIBILITY_ENABLED:-}" >> '${logFile}'
`,
      { mode: 0o755 },
    );

    const res = spawnSync('bash', [sessionScript], {
      encoding: 'utf8',
      env: { PATH: `${binDir}:/usr/bin:/bin`, XDG_RUNTIME_DIR: xdgDir },
    });
    expect(res.status).toBe(0);

    expect(lstatSync(join(xdgDir, 'bus')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(xdgDir, 'bus'))).toBe(outsideTarget);
    expect((await stat(outsideTarget)).size).toBe(7);

    const logText = await readFile(logFile, 'utf8');
    expect(logText).not.toContain('dbus-daemon-ran');
    expect(logText).toContain(`dbus-launch --exit-with-session ${sessionScript} --imcodes-inner`);
    expect(logText).toContain('xfce addr=unix:abstract=/tmp/sym-fallback a11y=1');
  });

  it('rejects symlinked or loose-mode XDG_RUNTIME_DIR in both fixed and fallback paths, rejects non-0600 bus socket, and tolerates missing dbus-daemon', async () => {
    const fixture = await desktopShellFixture(dirs, { firefox: true, chrome: true });
    expect((await fixture.run(script, ['--no-firefox'])).code).toBe(0);
    const sessionScript = join(fixture.root, 'usr/local/lib/imcodes/imcodes-desktop-session.sh');
    const relocatedManagedRunDir = join(fixture.root, 'run/imcodes-desktop');
    expect(await readFile(sessionScript, 'utf8')).toContain(relocatedManagedRunDir);

    const work = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'imc-a11y-xs-'));
    dirs.push(work);
    const binDir = join(work, 'bin');
    const outsideDir = join(work, 'outside-dir');
    const symXdg = join(work, 'sym-xdg');
    const looseXdg = join(work, 'loose-xdg');
    const validXdg = join(work, 'valid-xdg');
    const logFile = join(work, 'sec.log');
    await mkdir(binDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true, mode: 0o700 });
    await symlink(outsideDir, symXdg);
    await mkdir(looseXdg, { recursive: true, mode: 0o755 });
    await chmod(looseXdg, 0o755);
    await mkdir(validXdg, { recursive: true, mode: 0o700 });
    await chmod(validXdg, 0o700);

    for (const tool of ['bash', 'id', 'seq', 'sleep', 'grep', 'rm', 'ln']) {
      const candidate = existsSync(`/usr/bin/${tool}`) ? `/usr/bin/${tool}` : `/bin/${tool}`;
      if (existsSync(candidate)) await symlink(candidate, join(binDir, tool));
    }
    const statPath = existsSync('/usr/bin/stat') ? '/usr/bin/stat' : '/bin/stat';
    await symlink(statPath, join(binDir, 'stat'));
    // Mock chmod that refuses to tighten permissions so mode checks see the real mode mismatch!
    await writeFile(join(binDir, 'chmod'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await writeFile(
      join(binDir, 'dbus-launch'),
      `#!/usr/bin/env bash
shift
export DBUS_SESSION_BUS_ADDRESS="unix:abstract=/tmp/sec-fallback"
exec "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(join(binDir, 'pulseaudio'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(binDir, 'gsettings'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(binDir, 'xfconf-query'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(binDir, 'at-spi-bus-launcher'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(
      join(binDir, 'startxfce4'),
      `#!/usr/bin/env bash
printf 'xdg=%s addr=%s a11y=%s\\n' "\${XDG_RUNTIME_DIR:-UNSET}" "\${DBUS_SESSION_BUS_ADDRESS:-}" "\${ACCESSIBILITY_ENABLED:-}" >> '${logFile}'
`,
      { mode: 0o755 },
    );

    // 1. With relocated managed dir absent: symlinked XDG_RUNTIME_DIR -> UNSET (host-independent).
    const symRes = spawnSync('bash', [sessionScript], {
      encoding: 'utf8',
      env: { PATH: binDir, XDG_RUNTIME_DIR: symXdg },
    });
    expect(symRes.status).toBe(0);
    // 2. With relocated managed dir absent: loose-mode XDG_RUNTIME_DIR -> UNSET.
    const looseRes = spawnSync('bash', [sessionScript], {
      encoding: 'utf8',
      env: { PATH: binDir, XDG_RUNTIME_DIR: looseXdg },
    });
    expect(looseRes.status).toBe(0);
    // 3. Valid 0700 XDG_RUNTIME_DIR with missing dbus-daemon -> preserves valid XDG_RUNTIME_DIR and falls back!
    const missingDaemonRes = spawnSync('bash', [sessionScript], {
      encoding: 'utf8',
      env: { PATH: binDir, XDG_RUNTIME_DIR: validXdg },
    });
    expect(missingDaemonRes.status).toBe(0);

    // 4. With valid 0700 relocated managed runtime dir present: invalid XDG_RUNTIME_DIR falls back to managed dir!
    await mkdir(relocatedManagedRunDir, { recursive: true, mode: 0o700 });
    await chmod(relocatedManagedRunDir, 0o700);
    const managedFallbackRes = spawnSync('bash', [sessionScript], {
      encoding: 'utf8',
      env: { PATH: binDir, XDG_RUNTIME_DIR: symXdg },
    });
    expect(managedFallbackRes.status).toBe(0);

    // 5. With symlinked or loose-mode relocated managed runtime dir: rejected too -> UNSET!
    await rm(relocatedManagedRunDir, { recursive: true, force: true });
    await symlink(outsideDir, relocatedManagedRunDir);
    const symManagedRes = spawnSync('bash', [sessionScript], {
      encoding: 'utf8',
      env: { PATH: binDir, XDG_RUNTIME_DIR: looseXdg },
    });
    expect(symManagedRes.status).toBe(0);
    await rm(relocatedManagedRunDir, { recursive: true, force: true });
    await mkdir(relocatedManagedRunDir, { recursive: true, mode: 0o755 });
    await chmod(relocatedManagedRunDir, 0o755);
    const looseManagedRes = spawnSync('bash', [sessionScript], {
      encoding: 'utf8',
      env: { PATH: binDir, XDG_RUNTIME_DIR: symXdg },
    });
    expect(looseManagedRes.status).toBe(0);
    await rm(relocatedManagedRunDir, { recursive: true, force: true });

    const logLines = (await readFile(logFile, 'utf8')).trim().split('\n');
    expect(logLines[0]).toBe('xdg=UNSET addr=unix:abstract=/tmp/sec-fallback a11y=1');
    expect(logLines[1]).toBe('xdg=UNSET addr=unix:abstract=/tmp/sec-fallback a11y=1');
    expect(logLines[2]).toBe(`xdg=${validXdg} addr=unix:abstract=/tmp/sec-fallback a11y=1`);
    expect(logLines[3]).toBe(`xdg=${relocatedManagedRunDir} addr=unix:abstract=/tmp/sec-fallback a11y=1`);
    expect(logLines[4]).toBe('xdg=UNSET addr=unix:abstract=/tmp/sec-fallback a11y=1');
    expect(logLines[5]).toBe('xdg=UNSET addr=unix:abstract=/tmp/sec-fallback a11y=1');

    // 6. Socket chmod 0600 failure -> kills spawned dbus-daemon, unlinks private socket without publishing bus, and falls back!
    const badSockXdg = join(work, 'bad-sock-xdg');
    await mkdir(badSockXdg, { recursive: true, mode: 0o700 });
    await chmod(badSockXdg, 0o700);
    const badPidFile = join(work, 'bad-sock-daemon.pid');
    const badDaemonHelper = join(work, 'bad-sock-dbus.mjs');
    await writeFile(
      badDaemonHelper,
      `import { createServer } from 'node:net';
import { chmodSync, unlinkSync, writeFileSync } from 'node:fs';
const addrArg = process.argv.find((a) => a.startsWith('--address=unix:path=')) ?? '';
const sock = addrArg.slice('--address=unix:path='.length);
writeFileSync('${badPidFile}', String(process.pid));
const srv = createServer();
srv.listen(sock, () => { chmodSync(sock, 0o666); });
process.on('SIGTERM', () => srv.close(() => {
  try { unlinkSync(sock); } catch {}
  process.exit(0);
}));
setInterval(() => {}, 1000);
`,
    );
    await writeFile(
      join(binDir, 'dbus-daemon'),
      `#!/usr/bin/env bash
exec "${process.execPath}" '${badDaemonHelper}' "$@"
`,
      { mode: 0o755 },
    );
    const badSockRes = spawnSync('bash', [sessionScript], {
      encoding: 'utf8',
      env: { PATH: binDir, XDG_RUNTIME_DIR: badSockXdg },
    });
    expect(badSockRes.status).toBe(0);
    expect(existsSync(join(badSockXdg, 'bus'))).toBe(false);
    expect(readdirSync(badSockXdg)).toEqual([]);
    const badDaemonPid = Number((await readFile(badPidFile, 'utf8')).trim());
    let badAlive = true;
    try { process.kill(badDaemonPid, 0); } catch { badAlive = false; }
    expect(badAlive).toBe(false);
    const allLines = (await readFile(logFile, 'utf8')).trim().split('\n');
    expect(allLines[6]).toBe(`xdg=${badSockXdg} addr=unix:abstract=/tmp/sec-fallback a11y=1`);
  });
});
