import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => '/home/tester',
}));

import {
  LINUX_KEEPALIVE_CRON_LINE,
  LINUX_KEEPALIVE_CRON_MARKER,
  LINUX_USER_SERVICE_DROPIN_CONTENT,
  LINUX_USER_SERVICE_DROPIN_NAME,
  LINUX_USER_SERVICE_DROPIN_PENDING_FILE,
  buildLinuxKeepaliveCronLine,
  ensureLinuxDaemonKeepalive,
  isManagedKeepaliveCronLine,
  reconcileKeepaliveCrontab,
  spawnDaemonKeepaliveBackfill,
} from '../../src/util/linux-keepalive.js';
import {
  RECOVERY_SERVICE_UNIT,
  RECOVERY_TIMER_UNIT,
} from '../../src/util/systemd-unit.js';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const HOME = '/home/tester';
const STATE_HOME = join(HOME, '.imcodes');
const UNIT_DIR = join(HOME, '.config', 'systemd', 'user');
const UNIT_PATH = join(UNIT_DIR, 'imcodes.service');
const DROPIN_PATH = `/etc/systemd/system/user@1000.service.d/${LINUX_USER_SERVICE_DROPIN_NAME}`;
const ROOT_DROPIN_PATH = `/etc/systemd/system/user@0.service.d/${LINUX_USER_SERVICE_DROPIN_NAME}`;
const PENDING_RELOAD_PATH = join(STATE_HOME, LINUX_USER_SERVICE_DROPIN_PENDING_FILE);
const MANAGED_UNIT = [
  '[Unit]',
  'Description=IM.codes Daemon',
  '[Service]',
  'ExecStart=/opt/imcodes/bin/imcodes-launch.sh start --foreground',
  'Restart=on-failure',
  '',
].join('\n');

interface MockState {
  files: Map<string, string>;
  symlinks: Set<string>;
  calls: Array<{ file: string; args: readonly string[]; input?: string }>;
  enabledMap: Record<string, string>;
  lingerValue: string;
  crontabText: string | 'NO_CRONTAB' | 'ERROR';
  sudoFails: boolean;
  failDaemonReload: boolean;
  writeDropinBeforeReloadFail: boolean;
}

function makeHarness(overrides: Partial<MockState> = {}) {
  const state: MockState = {
    files: overrides.files ?? new Map([[UNIT_PATH, MANAGED_UNIT]]),
    symlinks: overrides.symlinks ?? new Set(),
    calls: overrides.calls ?? [],
    enabledMap: overrides.enabledMap ?? { 'imcodes.service': 'enabled' },
    lingerValue: overrides.lingerValue ?? 'no',
    crontabText: overrides.crontabText ?? 'NO_CRONTAB',
    sudoFails: overrides.sudoFails ?? false,
    failDaemonReload: overrides.failDaemonReload ?? false,
    writeDropinBeforeReloadFail: overrides.writeDropinBeforeReloadFail ?? false,
  };

  let recoveryInstalled = false;
  let repairedCount = 0;
  let lingerCalls = 0;

  const execFileSync = (file: string, args: readonly string[], opts?: { input?: unknown }) => {
    const input = typeof opts?.input === 'string' ? opts.input : undefined;
    state.calls.push({ file, args, ...(input !== undefined ? { input } : {}) });
    if (file === 'systemctl' && args[0] === '--user' && args[1] === 'is-enabled') {
      const unit = args[2]!;
      const value = state.enabledMap[unit] ?? '';
      if (value === 'disabled' || value === 'masked' || value === 'masked-runtime') {
        throw Object.assign(new Error(`unit ${value}`), { stdout: `${value}\n` });
      }
      return `${value}\n`;
    }
    if (file === 'systemctl' && args[0] === 'daemon-reload') {
      if (state.failDaemonReload) throw new Error('daemon-reload failed');
      return '';
    }
    if (file === 'loginctl' && args[0] === 'show-user') {
      return `${state.lingerValue}\n`;
    }
    if (file === 'sudo') {
      if (args[2] === '-c' && typeof args[6] === 'string' && typeof args[7] === 'string') {
        if (state.writeDropinBeforeReloadFail) state.files.set(args[7], args[6]);
        if (state.sudoFails || state.failDaemonReload) throw new Error('sudo failed');
        state.files.set(args[7], args[6]);
        return '';
      }
      if (state.sudoFails || state.failDaemonReload) throw new Error('sudo failed');
      return '';
    }
    if (file === 'crontab' && args[0] === '-l') {
      if (state.crontabText === 'NO_CRONTAB') {
        throw Object.assign(new Error('crontab failed'), { stderr: 'no crontab for tester\n' });
      }
      if (state.crontabText === 'ERROR') {
        throw Object.assign(new Error('crontab unavailable'), { stderr: 'permission denied\n' });
      }
      return state.crontabText;
    }
    if (file === 'crontab' && args[0] === '-') {
      state.crontabText = input ?? '';
      return '';
    }
    return '';
  };

  const baseOptions = {
    platform: 'linux' as const,
    env: { HOME, USER: 'tester', IMCODES_DEFAULT_HOME: HOME, IMCODES_HOME: STATE_HOME },
    uid: 1000,
    user: 'tester',
    nodePath: '/usr/local/bin/node',
    entryPath: '/opt/imcodes/dist/src/index.js',
    allowInTest: true,
    readFileSync: (p: string) => {
      const value = state.files.get(p);
      if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return value;
    },
    writeFileSync: (p: string, content: string) => { state.files.set(p, content); },
    removeFileSync: (p: string) => { state.files.delete(p); },
    mkdirSync: () => {},
    existsSync: (p: string) => state.files.has(p),
    isSymlink: (p: string) => state.symlinks.has(p),
    execFileSync: execFileSync as never,
    repairUnit: () => { repairedCount++; return { changed: true, reason: 'patched' as const, unitPath: UNIT_PATH }; },
    installRecovery: () => { recoveryInstalled = true; return { serviceWritten: true, timerWritten: true, reloaded: true, enabled: true }; },
    enableLinger: () => { lingerCalls++; return { ok: true, user: 'tester', method: 'loginctl' as const, error: null }; },
  };

  return {
    state,
    baseOptions,
    get recoveryInstalled() { return recoveryInstalled; },
    get repairedCount() { return repairedCount; },
    get lingerCalls() { return lingerCalls; },
  };
}

describe('reconcileKeepaliveCrontab', () => {
  it('appends cleanly to empty or existing crontabs while preserving user entries verbatim', () => {
    const empty = reconcileKeepaliveCrontab('');
    expect(empty.changed).toBe(true);
    expect(empty.next).toBe(`${LINUX_KEEPALIVE_CRON_LINE}\n`);

    const existing = 'MAILTO=ops@example.com\n# nightly backup\n0 3 * * * /usr/local/bin/backup.sh\n';
    const added = reconcileKeepaliveCrontab(existing);
    expect(added.changed).toBe(true);
    expect(added.next).toBe(`${existing}${LINUX_KEEPALIVE_CRON_LINE}\n`);
    expect(reconcileKeepaliveCrontab(added.next)).toEqual({ next: added.next, changed: false });
  });

  it('replaces only genuine managed lines and never clobbers comments, substrings, or user commands', () => {
    const oldManaged = `*/5 * * * * XDG_RUNTIME_DIR="/run/user/$(id -u)" echo old ${LINUX_KEEPALIVE_CRON_MARKER}`;
    const dupManaged = `*/1 * * * * XDG_RUNTIME_DIR="/run/user/$(id -u)" echo dup ${LINUX_KEEPALIVE_CRON_MARKER}`;
    const userComment = `# reminder about ${LINUX_KEEPALIVE_CRON_MARKER}`;
    const similarSubstring = "0 5 * * * /bin/echo '# imcodes-keepalive-status'";
    const userCommandSameTrailer = `0 6 * * * /bin/echo custom ${LINUX_KEEPALIVE_CRON_MARKER}`;
    const input = [userComment, similarSubstring, userCommandSameTrailer, oldManaged, dupManaged, ''].join('\n');

    expect(isManagedKeepaliveCronLine(userComment)).toBe(false);
    expect(isManagedKeepaliveCronLine(similarSubstring)).toBe(false);
    expect(isManagedKeepaliveCronLine(userCommandSameTrailer)).toBe(false);
    expect(isManagedKeepaliveCronLine(oldManaged)).toBe(true);

    const reconciled = reconcileKeepaliveCrontab(input);
    expect(reconciled.changed).toBe(true);
    expect(reconciled.next).toBe([
      userComment,
      similarSubstring,
      userCommandSameTrailer,
      LINUX_KEEPALIVE_CRON_LINE,
      '',
    ].join('\n'));
    expect(reconcileKeepaliveCrontab(reconciled.next).changed).toBe(false);
  });

  it('revives dead user manager, delegates to guarded recover-service, revives enabled timer, and avoids %', () => {
    const line = buildLinuxKeepaliveCronLine({
      nodePath: '/usr/local/bin/node',
      entryPath: '/opt/imcodes/dist/src/index.js',
    });
    expect(line).not.toContain('%');
    expect(line).toContain('systemctl start "user@$u.service"');
    expect(line).toContain('sudo -n systemctl start "user@$u.service"');
    expect(line).toContain("'\\''/usr/local/bin/node'\\'' '\\''/opt/imcodes/dist/src/index.js'\\'' recover-service");
    expect(line).toContain('elif [ "$ts" = "inactive" ]; then systemctl --user start imcodes-recovery.timer');
    expect(line.endsWith(` ${LINUX_KEEPALIVE_CRON_MARKER}`)).toBe(true);
  });
});

describe('ensureLinuxDaemonKeepalive', () => {
  it('skips non-linux, test-env, scoped homes, missing/unmanaged/symlink units, and disabled/masked services', () => {
    const h = makeHarness();
    expect(ensureLinuxDaemonKeepalive({ ...h.baseOptions, platform: 'darwin' })).toMatchObject({ skipped: true, reason: 'non-linux' });
    expect(ensureLinuxDaemonKeepalive({ ...h.baseOptions, allowInTest: false, env: { ...h.baseOptions.env, VITEST: '1' } })).toMatchObject({ skipped: true, reason: 'test-env' });
    expect(ensureLinuxDaemonKeepalive({ ...h.baseOptions, env: { ...h.baseOptions.env, IMCODES_HOME: '/home/tester/.imcodes-scoped' } })).toMatchObject({ skipped: true, reason: 'scoped' });

    const missing = makeHarness({ files: new Map() });
    expect(ensureLinuxDaemonKeepalive(missing.baseOptions)).toMatchObject({ skipped: true, reason: 'no-managed-unit' });

    const sym = makeHarness({ symlinks: new Set([UNIT_PATH]) });
    expect(ensureLinuxDaemonKeepalive(sym.baseOptions)).toMatchObject({ skipped: true, reason: 'no-managed-unit' });

    const unmanaged = makeHarness({ files: new Map([[UNIT_PATH, '[Service]\nExecStart=/usr/bin/node /srv/other/index.js start\n']]) });
    expect(ensureLinuxDaemonKeepalive(unmanaged.baseOptions)).toMatchObject({ skipped: true, reason: 'no-managed-unit' });

    const disabled = makeHarness({ enabledMap: { 'imcodes.service': 'disabled' } });
    expect(ensureLinuxDaemonKeepalive(disabled.baseOptions)).toMatchObject({ skipped: true, reason: 'service-disabled' });
    expect(disabled.repairedCount).toBe(0);
    expect(disabled.recoveryInstalled).toBe(false);
    expect(disabled.state.calls.some((c) => c.file === 'sudo' || c.file === 'crontab')).toBe(false);

    const masked = makeHarness({ enabledMap: { 'imcodes.service': 'masked-runtime' } });
    expect(ensureLinuxDaemonKeepalive(masked.baseOptions)).toMatchObject({ skipped: true, reason: 'service-masked' });
  });

  it('backfills all five layers idempotently and skips sudo/crontab rewrites once applied', () => {
    const h = makeHarness();
    const expectedCron = buildLinuxKeepaliveCronLine({
      nodePath: h.baseOptions.nodePath,
      entryPath: h.baseOptions.entryPath,
    });
    const first = ensureLinuxDaemonKeepalive(h.baseOptions);
    expect(first).toEqual({
      skipped: false,
      unitRepaired: true,
      recoveryStatus: 'ok',
      lingerStatus: 'enabled',
      dropinStatus: 'installed',
      crontabStatus: 'updated',
    });
    expect(h.repairedCount).toBe(1);
    expect(h.recoveryInstalled).toBe(true);
    expect(h.lingerCalls).toBe(1);
    expect(h.state.files.get(DROPIN_PATH)).toBe(LINUX_USER_SERVICE_DROPIN_CONTENT);
    expect(h.state.crontabText).toBe(`${expectedCron}\n`);

    h.state.lingerValue = 'yes';
    h.state.calls.length = 0;
    const second = ensureLinuxDaemonKeepalive(h.baseOptions);
    expect(second).toMatchObject({
      skipped: false,
      lingerStatus: 'already-enabled',
      dropinStatus: 'already-present',
      crontabStatus: 'already-present',
    });
    expect(h.lingerCalls).toBe(1);
    expect(h.state.calls.some((c) => c.file === 'sudo')).toBe(false);
    expect(h.state.calls.some((c) => c.file === 'crontab' && c.args[0] === '-')).toBe(false);
  });

  it('tracks pending daemon-reload separately so a write+reload-failure is retried instead of reporting already-present', () => {
    const h = makeHarness({ writeDropinBeforeReloadFail: true, failDaemonReload: true });
    expect(ensureLinuxDaemonKeepalive(h.baseOptions).dropinStatus).toBe('failed');
    expect(h.state.files.get(DROPIN_PATH)).toBe(LINUX_USER_SERVICE_DROPIN_CONTENT);
    expect(h.state.files.has(PENDING_RELOAD_PATH)).toBe(true);

    // Next run sees pending marker and retries `sudo -n systemctl daemon-reload`.
    h.state.failDaemonReload = false;
    h.state.calls.length = 0;
    expect(ensureLinuxDaemonKeepalive(h.baseOptions).dropinStatus).toBe('installed');
    expect(h.state.files.has(PENDING_RELOAD_PATH)).toBe(false);
    expect(h.state.calls.some((c) => c.file === 'sudo' && c.args.join(' ') === '-n systemctl daemon-reload')).toBe(true);

    // Third run is zero-sudo fast path again.
    h.state.calls.length = 0;
    expect(ensureLinuxDaemonKeepalive(h.baseOptions).dropinStatus).toBe('already-present');
    expect(h.state.calls.some((c) => c.file === 'sudo')).toBe(false);
  });

  it('writes drop-in directly as root (no sudo) and degrades cleanly when sudo/crontab fail', () => {
    const rootHarness = makeHarness();
    const rootRes = ensureLinuxDaemonKeepalive({ ...rootHarness.baseOptions, uid: 0 });
    expect(rootRes.dropinStatus).toBe('installed');
    expect(rootHarness.state.files.get(ROOT_DROPIN_PATH)).toBe(LINUX_USER_SERVICE_DROPIN_CONTENT);
    expect(rootHarness.state.calls.some((c) => c.file === 'sudo')).toBe(false);
    expect(rootHarness.state.calls.some((c) => c.file === 'systemctl' && c.args[0] === 'daemon-reload')).toBe(true);

    const noSudo = makeHarness({ sudoFails: true, crontabText: 'ERROR' });
    const degraded = ensureLinuxDaemonKeepalive(noSudo.baseOptions);
    expect(degraded).toMatchObject({
      skipped: false,
      dropinStatus: 'failed',
      crontabStatus: 'failed',
    });
  });

  it('respects explicitly disabled or masked recovery units while still backfilling independent layers', () => {
    const timerPath = join(UNIT_DIR, RECOVERY_TIMER_UNIT);
    const disabledTimer = makeHarness({
      files: new Map([[UNIT_PATH, MANAGED_UNIT], [timerPath, '[Timer]\n']]),
      enabledMap: { 'imcodes.service': 'enabled', [RECOVERY_TIMER_UNIT]: 'disabled' },
    });
    const res = ensureLinuxDaemonKeepalive(disabledTimer.baseOptions);
    expect(res.recoveryStatus).toBe('disabled');
    expect(res.dropinStatus).toBe('installed');
    expect(res.crontabStatus).toBe('updated');
    expect(disabledTimer.recoveryInstalled).toBe(false);

    const maskedService = makeHarness({
      files: new Map([[UNIT_PATH, MANAGED_UNIT], [join(UNIT_DIR, RECOVERY_SERVICE_UNIT), '[Service]\n']]),
      symlinks: new Set([join(UNIT_DIR, RECOVERY_SERVICE_UNIT)]),
    });
    expect(ensureLinuxDaemonKeepalive(maskedService.baseOptions).recoveryStatus).toBe('masked');
    expect(maskedService.recoveryInstalled).toBe(false);
  });

  it('persists pending reload marker BEFORE writing drop-in so a crash before daemon-reload converges on next run', () => {
    const writeOrder: string[] = [];
    const h = makeHarness({ writeDropinBeforeReloadFail: true, failDaemonReload: true });
    const origWrite = h.baseOptions.writeFileSync;
    const opts = {
      ...h.baseOptions,
      uid: 0,
      writeFileSync: (p: string, content: string) => {
        writeOrder.push(p);
        origWrite(p, content);
      },
    };
    expect(ensureLinuxDaemonKeepalive(opts).dropinStatus).toBe('failed');
    expect(writeOrder).toEqual([PENDING_RELOAD_PATH, ROOT_DROPIN_PATH]);
    expect(h.state.files.get(ROOT_DROPIN_PATH)).toBe(LINUX_USER_SERVICE_DROPIN_CONTENT);
    expect(h.state.files.has(PENDING_RELOAD_PATH)).toBe(true);

    // Next run retries `systemctl daemon-reload` and clears marker.
    h.state.failDaemonReload = false;
    h.state.calls.length = 0;
    expect(ensureLinuxDaemonKeepalive(opts).dropinStatus).toBe('installed');
    expect(h.state.files.has(PENDING_RELOAD_PATH)).toBe(false);
    expect(h.state.calls.some((c) => c.file === 'systemctl' && c.args[0] === 'daemon-reload')).toBe(true);

    // Third run is zero-sudo / zero-reload fast path.
    h.state.calls.length = 0;
    expect(ensureLinuxDaemonKeepalive(opts).dropinStatus).toBe('already-present');
    expect(h.state.calls.some((c) => c.file === 'sudo' || (c.file === 'systemctl' && c.args[0] === 'daemon-reload'))).toBe(false);
  });

  it('executes the full unmodified generated cron script against an isolated socket for missing, revived, enabled, and disabled bus/timer states', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-cron-test-'));
    const server = createServer();
    try {
      const binDir = join(dir, 'bin');
      const logFile = join(dir, 'calls.log');
      const fakeNode = join(binDir, 'fake-node');
      const fakeEntry = join(dir, 'index.js');
      const isolatedBus = join(dir, 'isolated.bus');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(fakeEntry, '// entry\n');
      writeFileSync(fakeNode, `#!/bin/sh\necho "node:$*" >> "${logFile}"\n`, { mode: 0o755 });
      writeFileSync(join(binDir, 'id'), '#!/bin/sh\necho 1000\n', { mode: 0o755 });
      writeFileSync(join(binDir, 'sleep'), '#!/bin/sh\n/bin/sleep 0.05\n', { mode: 0o755 });
      writeFileSync(join(binDir, 'sudo'), `#!/bin/sh
echo "sudo:$*" >> "${logFile}"
if [ -n "\${CREATE_BUS_ON_SUDO:-}" ]; then
  ${JSON.stringify(process.execPath)} -e 'const s=require("node:net").createServer().listen(process.argv[1],()=>{setTimeout(()=>{s.close();process.exit(0);},3000);});' "\${CREATE_BUS_ON_SUDO}" >/dev/null 2>&1 &
  i=0; while [ ! -S "\${CREATE_BUS_ON_SUDO}" ] && [ "$i" -lt 40 ]; do /bin/sleep 0.05; i=$((i+1)); done
fi
exit 0
`, { mode: 0o755 });
      writeFileSync(join(binDir, 'systemctl'), `#!/bin/sh
echo "systemctl:$*" >> "${logFile}"
if [ "$1" = "--user" ] && [ "$2" = "is-enabled" ]; then echo "\${FAKE_TIMER_ENABLED:-enabled}"; fi
if [ "$1" = "--user" ] && [ "$2" = "show" ]; then echo "\${FAKE_TIMER_ACTIVE:-inactive}"; fi
exit 0
`, { mode: 0o755 });

      const line = buildLinuxKeepaliveCronLine({ nodePath: fakeNode, entryPath: fakeEntry, busPath: isolatedBus });
      const cmd = line.replace(/^\*\/2 \* \* \* \* /, '').replace(` ${LINUX_KEEPALIVE_CRON_MARKER}`, '');

      // 1. Bus missing and stays missing: attempts sudo revival and exits cleanly without calling systemctl --user or node.
      writeFileSync(logFile, '');
      execFileSync('/bin/sh', ['-c', cmd], { env: { PATH: `${binDir}:/usr/bin:/bin` } });
      const missingBusLog = readFileSync(logFile, 'utf8');
      expect(missingBusLog).toContain('sudo:-n systemctl start user@1000.service');
      expect(missingBusLog).not.toContain('systemctl:--user');
      expect(missingBusLog).not.toContain('node:');

      // 2. Bus missing, sudo revival creates the isolated Unix socket -> full unmodified script proceeds to recover-service and revives enabled timer.
      writeFileSync(logFile, '');
      execFileSync('/bin/sh', ['-c', cmd], {
        env: { PATH: `${binDir}:/usr/bin:/bin`, CREATE_BUS_ON_SUDO: isolatedBus, FAKE_TIMER_ENABLED: 'enabled', FAKE_TIMER_ACTIVE: 'inactive' },
      });
      const revivedLog = readFileSync(logFile, 'utf8');
      expect(revivedLog).toContain('sudo:-n systemctl start user@1000.service');
      expect(revivedLog).toContain(`node:${fakeEntry} recover-service`);
      expect(revivedLog).toContain('systemctl:--user start imcodes-recovery.timer');

      // 3. Bus already present (real Unix socket) + disabled timer: skips sudo, runs recover-service, leaves disabled timer untouched.
      const existingBus = join(dir, 'existing.bus');
      await new Promise<void>((resolve) => server.listen(existingBus, resolve));
      const existingLine = buildLinuxKeepaliveCronLine({ nodePath: fakeNode, entryPath: fakeEntry, busPath: existingBus });
      const existingCmd = existingLine.replace(/^\*\/2 \* \* \* \* /, '').replace(` ${LINUX_KEEPALIVE_CRON_MARKER}`, '');
      writeFileSync(logFile, '');
      execFileSync('/bin/sh', ['-c', existingCmd], {
        env: { PATH: `${binDir}:/usr/bin:/bin`, FAKE_TIMER_ENABLED: 'disabled', FAKE_TIMER_ACTIVE: 'inactive' },
      });
      const disabledLog = readFileSync(logFile, 'utf8');
      expect(disabledLog).not.toContain('sudo:');
      expect(disabledLog).toContain(`node:${fakeEntry} recover-service`);
      expect(disabledLog).not.toContain('start imcodes-recovery.timer');
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spawns keepalive backfill detached/unref without blocking the caller event loop', () => {
    const calls: Array<{ file: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    let unrefCount = 0;
    const spawned = spawnDaemonKeepaliveBackfill({
      platform: 'linux',
      env: { HOME },
      spawnFn: ((file: string, args: readonly string[], opts: Record<string, unknown>) => {
        calls.push({ file, args, opts });
        return { unref: () => { unrefCount++; } };
      }) as never,
    });
    expect(spawned).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.opts).toMatchObject({ detached: true, stdio: 'ignore' });
    expect(calls[0]!.args).toContain('ensureLinuxDaemonKeepalive');
    expect(unrefCount).toBe(1);

    // Strictly skipped on macOS and in test env.
    expect(spawnDaemonKeepaliveBackfill({ platform: 'darwin', env: { HOME } })).toBe(false);
    expect(spawnDaemonKeepaliveBackfill({ platform: 'linux', env: { HOME, VITEST: '1' } })).toBe(false);
  });

  it('uses per-user log path in scripts/restart-daemon.sh to avoid multi-user /tmp collisions', () => {
    const sh = readFileSync(join(REPO_ROOT, 'scripts', 'restart-daemon.sh'), 'utf8');
    expect(sh).toContain('LOG="${TMPDIR:-/tmp}/imcodes-restart-daemon-${EUID:-${UID:-0}}.log"');
    expect(sh).not.toContain('LOG="${TMPDIR:-/tmp}/imcodes-restart-daemon.log"');
  });
});
