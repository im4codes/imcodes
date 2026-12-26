/** Execute the actual detached upgrade against the existing scratch npm prefix.
 * The service manager and platform are isolated; only the global CLI wrapper
 * repair is removed from the generated script because it writes outside HOME.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, existsSync, readFileSync, writeFileSync, copyFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFixture, destroyFixture, type Fixture } from '../helpers/posix-upgrade-fixture.js';
import { buildPosixUpgradeScript, resolveStagedInstallerPath } from '../../src/util/posix-upgrade-script.js';
import { renderRecoveryExecStart, renderRecoveryService, renderRecoveryTimer } from '../../src/util/systemd-unit.js';

let f: Fixture;
let units: string;
let util: string;
let calls: string;
let enabled: string;
let active: string;
const entry = (dir: string) => join(dir, 'dist/src/index.js');

beforeEach(() => {
  f = createFixture();
  f.stateDir = join(f.home, '.imcodes');
  mkdirSync(f.stateDir, { recursive: true });
  units = join(f.home, '.config/systemd/user');
  util = join(f.root, 'shipped-recovery');
  calls = join(f.root, 'systemctl.log');
  enabled = join(f.root, 'enabled');
  active = join(f.root, 'active');
  mkdirSync(units, { recursive: true });
  mkdirSync(util);
  writeFileSync(join(units, 'imcodes.service'), '[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/old/node /old/imcodes start --foreground\nRestart=always\n');
  // Install the real shipped helper modules in fake packages, not a mock of the
  // installation function. Same-version and switching tests can distinguish live/stage.
  for (const name of ['systemd-unit', 'systemd-recovery-install']) {
    const result = ts.transpileModule(readFileSync(join('src/util', name + '.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(util, name + '.js'), result.outputText);
  }
  writeFileSync(join(util, 'package.json'), '{"type":"module"}');
  const npm = join(f.nodeDir, 'npm');
  const original = readFileSync(npm, 'utf8');
  const marker = "  for (const dep of ['sharp',";
  expect(original).toContain(marker);
  writeFileSync(npm, original.replace(marker, `  if (env.FAKE_RECOVERY_UTIL) fs.cpSync(env.FAKE_RECOVERY_UTIL, path.join(dir, 'dist/src/util'), { recursive: true });
${marker}`));
  writeFileSync(join(f.nodeDir, 'uname'), '#!/bin/sh\necho "${FAKE_OS:-Linux}"\n', { mode: 0o755 });
  writeFileSync(join(f.nodeDir, 'systemd-run'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(f.nodeDir, 'systemctl'), `#!/bin/sh
echo "$*" >> "$CALLS"
shift
case "$1" in
  is-enabled)
    if [ "$2" = "$MASKED_UNIT" ]; then echo masked-runtime; exit 1; fi
    if [ "$2" = "imcodes.service" ] || [ -f "$ENABLED" ]; then echo enabled; exit 0; fi
    echo disabled; exit 1;;
  is-active) if [ -f "$ACTIVE" ]; then echo active; exit 0; fi; exit 1;;
  show) echo no;;
  enable) touch "$ENABLED"; if [ "$FAIL_ENABLE" = 1 ]; then exit 1; fi; touch "$ACTIVE";;
esac
`, { mode: 0o755 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  destroyFixture(f, []);
});

function shipLive() {
  const dest = join(f.livePackage, 'dist/src/util');
  mkdirSync(dest, { recursive: true });
  for (const name of ['systemd-unit.js', 'systemd-recovery-install.js', 'package.json']) {
    copyFileSync(join(util, name), join(dest, name));
  }
}

function run(current: string, target: string, env: Record<string, string> = {}, scoped = false, rollback = false, passedStateDir?: string, launchAgentPath?: string) {
  const scriptDir = join(f.root, 'scratch', 'run-' + Math.random().toString(36).slice(2));
  mkdirSync(scriptDir);
  const logFile = join(scriptDir, 'upgrade.log');
  const installer = join(scriptDir, 'staged-package-install.mjs');
  copyFileSync(resolveStagedInstallerPath(), installer);
  const ambientStateDir = scoped ? join(f.root, 'scoped') : f.stateDir;
  const stateDir = passedStateDir ?? ambientStateDir;
  if (rollback) writeFileSync(join(stateDir, 'daemon.pid'), String(process.pid));
  vi.stubEnv('IMCODES_HOME', ambientStateDir);
  vi.stubEnv('IMCODES_DEFAULT_HOME', f.home);
  const script = buildPosixUpgradeScript({
    logFile, scriptDir, statusFile: join(scriptDir, 'status.json'), registryArg: '',
    pkgSpec: 'imcodes@' + target, targetVer: target, currentVer: current,
    oldDaemonPid: rollback ? process.pid : null, nodeBin: join(f.nodeDir, 'node'), nodeDir: f.nodeDir,
    stateDir, launchAgentPath, restartCmd: 'echo restart >> "$CALLS"', cleanupAfterSec: 3600,
    atomicInstallerPath: installer, timing: { settleSec: 0, healthFirstWaitSec: 0, healthExtendedWaitSec: 0 },
    allowDowngrade: true,
  }).replace(/repair_cli_wrappers\(\) \{[\s\S]*?\n\}\n/, 'repair_cli_wrappers() { return 0; }\n');
  // Fail closed if the script's layout changed and global wrapper writes could run.
  expect(script).not.toContain('/usr/local/bin/imcodes');
  const result = spawnSync('/bin/bash', ['-c', script], {
    env: { ...process.env, HOME: f.home, FAKE_PREFIX: f.prefix, CALLS: calls, ENABLED: enabled, ACTIVE: active, ...env },
    encoding: 'utf8', timeout: 35_000,
  });
  const log = readFileSync(logFile, 'utf8');
  expect(result.status, log).toBe(rollback ? 75 : 0);
  return log;
}

const unix = process.platform === 'win32' ? describe.skip : describe;
unix('POSIX upgrade recovery timer repair', () => {
  it('installs from the switched live package and is idempotent on a same-version repair', () => {
    const log = run('1.0.0', '2.0.0', { FAKE_RECOVERY_UTIL: util });
    expect(log).toContain('[recovery] recovery timer installation/repair OK');
    expect(readFileSync(join(units, 'imcodes-recovery.service'), 'utf8')).toContain(
      'ExecStart=' + renderRecoveryExecStart(join(f.nodeDir, 'node'), entry(f.livePackage)),
    );
    expect(readFileSync(join(units, 'imcodes-recovery.timer'), 'utf8')).toContain('Unit=imcodes-recovery.service');
    expect(existsSync(enabled)).toBe(true);
    const before = readFileSync(calls, 'utf8');
    expect(before).toContain('--user enable --now imcodes-recovery.timer');
    expect(run('2.0.0', '2.0.0')).toContain('upgrade complete (no-op)');
    const repeated = readFileSync(calls, 'utf8').slice(before.length);
    expect(repeated).not.toMatch(/restart|daemon-reload|enable --now/);
  }, 60_000);

  it('preserves the custom timer schedule across both upgrade and same-version repair', () => {
    shipLive();
    const timer = renderRecoveryTimer().replace('OnUnitActiveSec=120', 'OnUnitActiveSec=900');
    const timerPath = join(units, 'imcodes-recovery.timer');
    writeFileSync(timerPath, timer);
    writeFileSync(join(units, 'imcodes-recovery.service'), renderRecoveryService(
      renderRecoveryExecStart(join(f.nodeDir, 'node'), entry(f.livePackage))));
    writeFileSync(enabled, ''); writeFileSync(active, '');
    run('1.0.0', '2.0.0', { FAKE_RECOVERY_UTIL: util });
    expect(readFileSync(timerPath, 'utf8')).toBe(timer);
    const before = readFileSync(calls, 'utf8');
    expect(run('2.0.0', '2.0.0')).toContain('upgrade complete (no-op)');
    expect(readFileSync(timerPath, 'utf8')).toBe(timer);
    expect(readFileSync(calls, 'utf8').slice(before.length)).not.toMatch(/restart|daemon-reload|enable --now/);
  }, 60_000);

  it('repairs a missing recovery service without rewriting or re-enabling its healthy timer', () => {
    shipLive();
    const timer = renderRecoveryTimer().replace('OnUnitActiveSec=120', 'OnUnitActiveSec=300');
    writeFileSync(join(units, 'imcodes-recovery.timer'), timer);
    writeFileSync(enabled, ''); writeFileSync(active, '');
    run('1.0.0', '1.0.0');
    expect(readFileSync(join(units, 'imcodes-recovery.timer'), 'utf8')).toBe(timer);
    expect(existsSync(join(units, 'imcodes-recovery.service'))).toBe(true);
    expect(readFileSync(calls, 'utf8')).not.toContain('enable --now');
  }, 60_000);

  it('does not re-enable an explicitly disabled existing timer, while still running independent keepalive backfill', () => {
    shipLive();
    const timer = renderRecoveryTimer();
    const marker = join(f.root, 'keepalive-ran');
    writeFileSync(join(units, 'imcodes-recovery.timer'), timer);
    writeFileSync(
      join(f.livePackage, 'dist/src/util/linux-keepalive.js'),
      `import { writeFileSync } from 'node:fs'; export function ensureLinuxDaemonKeepalive(opts) { writeFileSync(${JSON.stringify(marker)}, JSON.stringify(opts)); }\n`,
    );
    const log = run('1.0.0', '1.0.0');
    expect(log).toContain('timer explicitly disabled');
    expect(log).toContain('[keepalive] linux keepalive backfill OK');
    expect(existsSync(marker)).toBe(true);
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ skipRecovery: true });
    expect(readFileSync(join(units, 'imcodes-recovery.timer'), 'utf8')).toBe(timer);
    expect(existsSync(enabled)).toBe(false);
  }, 60_000);

  it('same-version Darwin repair uses the selected legacy plist and reloads only after a changed repair', () => {
    const plist = join(f.home, 'Library/LaunchAgents/cc.imcodes.daemon.plist');
    mkdirSync(join(plist, '..'), { recursive: true });
    writeFileSync(plist, 'stale');
    const helper = join(f.livePackage, 'dist/src/util/macos-launch-agent-cli.js');
    mkdirSync(join(helper, '..'), { recursive: true });
    writeFileSync(helper, `import('node:fs').then(fs => { const p = process.argv[process.argv.indexOf('--plist')+1]; const changed=fs.readFileSync(p,'utf8')==='stale'; if(changed) fs.writeFileSync(p,'fixed'); console.log(JSON.stringify({changed})); });`);
    expect(run('1.0.0', '1.0.0', { FAKE_OS: 'Darwin' }, false, false, f.stateDir, plist)).toContain('upgrade complete (no-op)');
    expect(readFileSync(plist, 'utf8')).toBe('fixed');
    expect(readFileSync(calls, 'utf8')).toContain('restart');
    const before = readFileSync(calls, 'utf8');
    run('1.0.0', '1.0.0', { FAKE_OS: 'Darwin' }, false, false, f.stateDir, plist);
    expect(readFileSync(calls, 'utf8').slice(before.length)).not.toContain('restart');
  }, 60_000);

  it('repairs the missing timer using a sound live package even if the discarded stage lacks support', () => {
    shipLive();
    expect(run('1.0.0', '1.0.0')).toContain('[recovery] recovery timer installation/repair OK');
    expect(existsSync(enabled)).toBe(true);
    expect(readFileSync(calls, 'utf8')).not.toContain('restart');
  }, 60_000);

  it('accepts the same resolved default state directory without comparing its spelling to HOME', () => {
    shipLive();
    expect(run('1.0.0', '1.0.0', {}, false, false, f.stateDir + '/.')).toContain('[recovery] recovery timer installation/repair OK');
    expect(existsSync(active)).toBe(true);
    expect(readFileSync(calls, 'utf8')).not.toContain('restart');
  }, 60_000);

  it('skips a passed scoped state directory even when the ambient environment selects the default', () => {
    shipLive();
    run('1.0.0', '1.0.0', {}, false, false, join(f.root, 'other-state'));
    expect(existsSync(join(units, 'imcodes-recovery.timer'))).toBe(false);
    expect(existsSync(enabled)).toBe(false);
  }, 60_000);

  it('does not install from a discarded stage when the live package is too old', () => {
    expect(run('1.0.0', '1.0.0', { FAKE_RECOVERY_UTIL: util })).toContain('live package does not ship');
    expect(existsSync(join(units, 'imcodes-recovery.timer'))).toBe(false);
  }, 60_000);

  it('skips a live package with helper files but no recover-service command', () => {
    shipLive();
    writeFileSync(entry(f.livePackage), "if (process.argv[2] === 'recover-service') process.exit(1); console.log('1.0.0');");
    expect(run('1.0.0', '1.0.0')).toContain('does not support recover-service');
    expect(existsSync(join(units, 'imcodes-recovery.timer'))).toBe(false);
  }, 60_000);

  it('logs failure, and retries on the next same-version upgrade without restarting', () => {
    shipLive();
    expect(run('1.0.0', '1.0.0', { FAIL_ENABLE: '1' })).toContain('installation/repair FAILED');
    // systemctl enable --now can enable the symlink but fail to start the timer.
    expect(existsSync(enabled)).toBe(true);
    expect(existsSync(active)).toBe(false);
    expect(run('1.0.0', '1.0.0')).toContain('installation/repair OK');
    expect(existsSync(active)).toBe(true);
    expect(readFileSync(calls, 'utf8')).not.toContain('restart');
  }, 60_000);

  it('does not leave recovery units when the new package is rolled back to an old package', () => {
    expect(run('1.0.0', '2.0.0', { FAKE_RECOVERY_UTIL: util }, false, true)).toContain('upgrade rolled back');
    expect(JSON.parse(readFileSync(join(f.livePackage, 'package.json'), 'utf8')).version).toBe('1.0.0');
    expect(existsSync(join(units, 'imcodes-recovery.timer'))).toBe(false);
    expect(existsSync(enabled)).toBe(false);
  }, 60_000);

  it.each(['scoped', 'Darwin', 'custom', 'absent', 'mask', 'runtime-mask'] as const)('skips recovery for %s', (kind) => {
    shipLive();
    const keepaliveMarker = join(f.root, `keepalive-${kind}`);
    writeFileSync(
      join(f.livePackage, 'dist/src/util/linux-keepalive.js'),
      `import { writeFileSync } from 'node:fs'; export function ensureLinuxDaemonKeepalive(opts) { writeFileSync(${JSON.stringify(keepaliveMarker)}, JSON.stringify(opts)); }\n`,
    );
    if (kind === 'custom') writeFileSync(join(units, 'imcodes.service'), '[Service]\nExecStart=/other/service\n');
    if (kind === 'absent') rmSync(join(units, 'imcodes.service'));
    if (kind === 'mask') symlinkSync('/dev/null', join(units, 'imcodes-recovery.timer'));
    run('1.0.0', '1.0.0', {
      FAKE_OS: kind === 'Darwin' ? 'Darwin' : 'Linux',
      MASKED_UNIT: kind === 'runtime-mask' ? 'imcodes-recovery.service' : '',
    }, kind === 'scoped');
    expect(existsSync(join(units, 'imcodes-recovery.service'))).toBe(false);
    expect(existsSync(enabled)).toBe(false);
    // Masked/symlinked recovery units skip ONLY the recovery layer — independent layers still run!
    if (kind === 'mask' || kind === 'runtime-mask') {
      expect(existsSync(keepaliveMarker)).toBe(true);
      expect(JSON.parse(readFileSync(keepaliveMarker, 'utf8'))).toMatchObject({ skipRecovery: true });
    } else {
      expect(existsSync(keepaliveMarker)).toBe(false);
    }
  }, 60_000);
});
