import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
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
  ensureLinuxDaemonKeepalive,
  reconcileKeepaliveCrontab,
} from '../../src/util/linux-keepalive.js';
import {
  RECOVERY_SERVICE_UNIT,
  RECOVERY_TIMER_UNIT,
} from '../../src/util/systemd-unit.js';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const HOME = '/home/tester';
const UNIT_DIR = join(HOME, '.config', 'systemd', 'user');
const UNIT_PATH = join(UNIT_DIR, 'imcodes.service');
const DROPIN_PATH = `/etc/systemd/system/user@1000.service.d/${LINUX_USER_SERVICE_DROPIN_NAME}`;
const ROOT_DROPIN_PATH = `/etc/systemd/system/user@0.service.d/${LINUX_USER_SERVICE_DROPIN_NAME}`;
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
        const err = Object.assign(new Error(`unit ${value}`), { stdout: `${value}\n` });
        throw err;
      }
      return `${value}\n`;
    }
    if (file === 'loginctl' && args[0] === 'show-user') {
      return `${state.lingerValue}\n`;
    }
    if (file === 'sudo') {
      if (state.sudoFails) throw new Error('sudo: a password is required');
      // Mirror drop-in write from argv `[ -n, sh, -c, script, _, dir, content, path ]`.
      if (args[2] === '-c' && typeof args[6] === 'string' && typeof args[7] === 'string') {
        state.files.set(args[7], args[6]);
      }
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
    env: { HOME, USER: 'tester', IMCODES_DEFAULT_HOME: HOME, IMCODES_HOME: join(HOME, '.imcodes') },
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

    // Second pass is strictly idempotent.
    expect(reconcileKeepaliveCrontab(added.next)).toEqual({ next: added.next, changed: false });
  });

  it('replaces a drifted marker line and drops duplicate markers', () => {
    const drifted = [
      '0 1 * * * /bin/true',
      `*/5 * * * * echo old ${LINUX_KEEPALIVE_CRON_MARKER}`,
      `*/1 * * * * echo dup ${LINUX_KEEPALIVE_CRON_MARKER}`,
      '0 2 * * * /bin/echo keep',
      '',
    ].join('\n');
    const reconciled = reconcileKeepaliveCrontab(drifted);
    expect(reconciled.changed).toBe(true);
    expect(reconciled.next).toBe([
      '0 1 * * * /bin/true',
      LINUX_KEEPALIVE_CRON_LINE,
      '0 2 * * * /bin/echo keep',
      '',
    ].join('\n'));
    expect(reconcileKeepaliveCrontab(reconciled.next).changed).toBe(false);
  });

  it('contains no unescaped % (special in POSIX crontab) and never overrides inactive stops', () => {
    expect(LINUX_KEEPALIVE_CRON_LINE).not.toContain('%');
    expect(LINUX_KEEPALIVE_CRON_LINE).toContain('ActiveState --value 2>/dev/null)" = "failed"');
    expect(LINUX_KEEPALIVE_CRON_LINE).toContain(LINUX_KEEPALIVE_CRON_MARKER);
    expect(LINUX_KEEPALIVE_CRON_LINE).not.toContain('inactive');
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

  it('backfills all five layers idempotently and skips sudo/crontab rewrites once present', () => {
    const h = makeHarness();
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
    expect(h.state.crontabText).toBe(`${LINUX_KEEPALIVE_CRON_LINE}\n`);

    // Second run with linger=yes, drop-in present, crontab matching: zero sudo, zero enable-linger, zero crontab write!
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

  it('respects explicitly disabled or masked recovery units without reinstalling them', () => {
    const timerPath = join(UNIT_DIR, RECOVERY_TIMER_UNIT);
    const disabledTimer = makeHarness({
      files: new Map([[UNIT_PATH, MANAGED_UNIT], [timerPath, '[Timer]\n']]),
      enabledMap: { 'imcodes.service': 'enabled', [RECOVERY_TIMER_UNIT]: 'disabled' },
    });
    expect(ensureLinuxDaemonKeepalive(disabledTimer.baseOptions).recoveryStatus).toBe('disabled');
    expect(disabledTimer.recoveryInstalled).toBe(false);

    const maskedService = makeHarness({
      files: new Map([[UNIT_PATH, MANAGED_UNIT], [join(UNIT_DIR, RECOVERY_SERVICE_UNIT), '[Service]\n']]),
      symlinks: new Set([join(UNIT_DIR, RECOVERY_SERVICE_UNIT)]),
    });
    expect(ensureLinuxDaemonKeepalive(maskedService.baseOptions).recoveryStatus).toBe('masked');
    expect(maskedService.recoveryInstalled).toBe(false);
  });

  it('uses per-user log path in scripts/restart-daemon.sh to avoid multi-user /tmp collisions', () => {
    const sh = readFileSync(join(REPO_ROOT, 'scripts', 'restart-daemon.sh'), 'utf8');
    expect(sh).toContain('LOG="${TMPDIR:-/tmp}/imcodes-restart-daemon-$(id -u).log"');
    expect(sh).not.toContain('LOG="${TMPDIR:-/tmp}/imcodes-restart-daemon.log"');
  });
});
