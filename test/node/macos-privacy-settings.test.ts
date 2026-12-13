import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MACOS_PRIVACY_PANE_URL, REMOTE_DESKTOP_LOCAL_PERMISSION } from '../../shared/remote-desktop-local-management.js';
import {
  consumeQueuedMacosPermissionOnboarding,
  MACOS_AIDESK_APPLICATION_PATH,
  MACOS_PERMISSION_ONBOARDING_PENDING_FILE,
  openMacosPermissionOnboarding,
  openMacosPrivacyPane,
  openOrQueueMacosPermissionOnboarding,
  probeMacosAideskAppPermissionReadiness,
} from '../../src/node/macos-privacy-settings.js';
import { MACOS_REMOTE_DESKTOP_RESPONSIBLE_APP_PATH } from '../../src/node/macos-remote-desktop-responsible-spawn.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('macOS privacy panes', () => {
  it('maps every permission key to exactly one System Settings deep link', () => {
    expect(Object.keys(MACOS_PRIVACY_PANE_URL).sort()).toEqual(Object.values(REMOTE_DESKTOP_LOCAL_PERMISSION).sort());
    for (const url of Object.values(MACOS_PRIVACY_PANE_URL)) expect(url).toMatch(/^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_[A-Za-z]+$/u);
    expect(new Set(Object.values(MACOS_PRIVACY_PANE_URL)).size).toBe(3);
  });
  it('does nothing off macOS and refuses a key that is not in the table', async () => {
    for (const platform of ['win32', 'linux'] as const) expect(await openMacosPrivacyPane('accessibility', platform)).toBe(false);
    expect(await openMacosPrivacyPane('camera' as never, 'darwin')).toBe(false);
    expect(await openMacosPrivacyPane('toString' as never, 'darwin')).toBe(false);
  });

  it('launches aiDesk.to onboarding only on non-scoped macOS when bundle exists and swallows launch failures', () => {
    const launchApp = vi.fn();
    expect(openMacosPermissionOnboarding({ platform: 'linux', exists: () => true, launchApp })).toBe(false);
    expect(openMacosPermissionOnboarding({ platform: 'darwin', env: { IMCODES_HOME: '/tmp/scoped' }, exists: () => true, launchApp })).toBe(false);
    expect(openMacosPermissionOnboarding({ platform: 'darwin', env: {}, exists: () => false, launchApp })).toBe(false);
    expect(launchApp).not.toHaveBeenCalled();

    expect(openMacosPermissionOnboarding({
      platform: 'darwin',
      env: {},
      appPath: MACOS_AIDESK_APPLICATION_PATH,
      exists: () => true,
      launchApp,
    })).toBe(true);
    expect(launchApp).toHaveBeenCalledWith(MACOS_AIDESK_APPLICATION_PATH);

    expect(openMacosPermissionOnboarding({
      platform: 'darwin',
      env: {},
      exists: () => true,
      launchApp: () => { throw new Error('launch failed'); },
    })).toBe(false);
  });

  it('queues onboarding when no aiDesk.to bundle is present yet and consumes it once Application Support or Applications bundle appears', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-queue-'));
    tempDirs.push(fakeHome);
    const markerDir = join(fakeHome, '.imcodes');
    mkdirSync(markerDir, { recursive: true });
    const markerPath = join(markerDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    const env = { HOME: fakeHome };
    const launchApp = vi.fn();
    let appSupportInstalled = false;
    const exists = (p: string) => (
      p === MACOS_REMOTE_DESKTOP_RESPONSIBLE_APP_PATH
        ? appSupportInstalled
        : p === MACOS_AIDESK_APPLICATION_PATH
          ? false
          : existsSync(p)
    );
    const resolveUser = async () => ({ name: 'tester', uid: 501, gid: 20, home: fakeHome, tempDir: fakeHome });
    const launchUserApp = (_user: unknown, appPath: string) => launchApp(appPath);

    // Missing bundle -> writes pending marker, does not launch.
    expect(await openOrQueueMacosPermissionOnboarding({ platform: 'darwin', env, exists, launchApp })).toBe('queued');
    expect(existsSync(markerPath)).toBe(true);
    expect(launchApp).not.toHaveBeenCalled();

    // Still no bundle when consume runs -> keeps marker.
    expect(await consumeQueuedMacosPermissionOnboarding({ platform: 'darwin', env, exists, resolveUser, launchUserApp })).toBe(false);
    expect(existsSync(markerPath)).toBe(true);

    // Delayed bundle installed into /Library/Application Support/aidesk -> consumes marker and launches onboarding.
    appSupportInstalled = true;
    expect(await consumeQueuedMacosPermissionOnboarding({ platform: 'darwin', env, exists, resolveUser, launchUserApp })).toBe(true);
    expect(existsSync(markerPath)).toBe(false);
    expect(launchApp).toHaveBeenCalledWith(MACOS_REMOTE_DESKTOP_RESPONSIBLE_APP_PATH);

    // Scoped IMCODES_HOME must never queue or consume onboarding.
    const scopedEnv = { HOME: fakeHome, IMCODES_HOME: join(fakeHome, 'scoped') };
    expect(await openOrQueueMacosPermissionOnboarding({ platform: 'darwin', env: scopedEnv, exists: () => false, launchApp })).toBe('skipped');
    expect(existsSync(join(scopedEnv.IMCODES_HOME, MACOS_PERMISSION_ONBOARDING_PENDING_FILE))).toBe(false);
  });

  it('claims pending onboarding marker atomically under concurrent consumers and restores marker on launch failure', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-atomic-'));
    tempDirs.push(fakeHome);
    const stateDir = join(fakeHome, '.imcodes');
    mkdirSync(stateDir, { recursive: true });
    const markerPath = join(stateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    const env = { HOME: fakeHome };
    const appExists = (p: string) => p === MACOS_AIDESK_APPLICATION_PATH;
    const resolveUser = async () => ({ name: 'tester', uid: 501, gid: 20, home: fakeHome, tempDir: fakeHome });

    // Queue once, then race two concurrent consumers against the same real marker file.
    expect(await openOrQueueMacosPermissionOnboarding({ platform: 'darwin', env, exists: () => false })).toBe('queued');
    expect(existsSync(markerPath)).toBe(true);
    let launched = 0;
    const [r1, r2] = await Promise.all([
      consumeQueuedMacosPermissionOnboarding({
        platform: 'darwin',
        env,
        exists: appExists,
        resolveUser,
        launchUserApp: async () => {
          launched += 1;
          await new Promise((r) => setTimeout(r, 20));
        },
      }),
      consumeQueuedMacosPermissionOnboarding({
        platform: 'darwin',
        env,
        exists: appExists,
        resolveUser,
        launchUserApp: async () => {
          launched += 1;
        },
      }),
    ]);
    expect([r1, r2].sort()).toEqual([false, true]);
    expect(launched).toBe(1);
    expect(existsSync(markerPath)).toBe(false);

    // If open -a fails, marker MUST be restored so the next retry succeeds once user session accepts it.
    expect(await openOrQueueMacosPermissionOnboarding({ platform: 'darwin', env, exists: () => false })).toBe('queued');
    let shouldFail = true;
    const retryLaunch = vi.fn(async () => {
      if (shouldFail) throw new Error('open_failed');
    });
    expect(await consumeQueuedMacosPermissionOnboarding({
      platform: 'darwin',
      env,
      exists: appExists,
      resolveUser,
      launchUserApp: retryLaunch,
    })).toBe(false);
    expect(existsSync(markerPath)).toBe(true);

    shouldFail = false;
    expect(await consumeQueuedMacosPermissionOnboarding({
      platform: 'darwin',
      env,
      exists: appExists,
      resolveUser,
      launchUserApp: retryLaunch,
    })).toBe(true);
    expect(existsSync(markerPath)).toBe(false);
    expect(retryLaunch).toHaveBeenCalledTimes(2);
  });

  it('probeMacosAideskAppPermissionReadiness reads quiet readiness directly from signed .pkg app bundle without remote-desktop-worker store', async () => {
    const resolveUser = async () => ({ name: 'tester', uid: 501, gid: 20, home: '/Users/tester', tempDir: '/tmp' });
    let nextJson = JSON.stringify({ screenRecording: false, accessibility: false });
    const runAppCommand = vi.fn(async () => ({ stdout: nextJson, stderr: '' }));

    const r1 = await probeMacosAideskAppPermissionReadiness({
      platform: 'darwin',
      exists: (p) => p === MACOS_AIDESK_APPLICATION_PATH,
      resolveUser,
      runAppCommand,
    });
    expect(r1).toEqual({ screenRecording: false, accessibility: false });
    expect(runAppCommand).toHaveBeenCalledWith(expect.objectContaining({
      appPath: MACOS_AIDESK_APPLICATION_PATH,
      args: ['--aidesk-permission-readiness'],
    }));

    nextJson = JSON.stringify({ screenRecording: true, accessibility: true });
    expect(await probeMacosAideskAppPermissionReadiness({
      platform: 'darwin',
      exists: (p) => p === MACOS_AIDESK_APPLICATION_PATH,
      resolveUser,
      runAppCommand,
    })).toEqual({ screenRecording: true, accessibility: true });

    // Malformed output or missing bundle fails safely to null.
    expect(await probeMacosAideskAppPermissionReadiness({
      platform: 'darwin',
      exists: (p) => p === MACOS_AIDESK_APPLICATION_PATH,
      resolveUser,
      runAppCommand: async () => ({ stdout: 'not-json', stderr: '' }),
    })).toBeNull();
    expect(await probeMacosAideskAppPermissionReadiness({
      platform: 'darwin',
      exists: () => false,
      resolveUser,
      runAppCommand,
    })).toBeNull();
  });

  it('recovers pending onboarding after a mid-launch process crash (exit 86) without leaving an orphaned claim', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-crash-'));
    tempDirs.push(fakeHome);
    const stateDir = join(fakeHome, '.imcodes');
    mkdirSync(stateDir, { recursive: true });
    const markerPath = join(stateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    const claimPath = `${markerPath}.claiming`;
    const env = { HOME: fakeHome };
    const appExists = (p: string) => p === MACOS_AIDESK_APPLICATION_PATH;
    const resolveUser = async () => ({ name: 'tester', uid: 501, gid: 20, home: fakeHome, tempDir: fakeHome });

    expect(await openOrQueueMacosPermissionOnboarding({ platform: 'darwin', env, exists: () => false })).toBe('queued');
    expect(existsSync(markerPath)).toBe(true);

    const modUrl = new URL('../../src/node/macos-privacy-settings.ts', import.meta.url).href;
    const tsxLoaderUrl = new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        '--import', tsxLoaderUrl, '--input-type=module', '-e',
        [
          `import { consumeQueuedMacosPermissionOnboarding, MACOS_AIDESK_APPLICATION_PATH } from ${JSON.stringify(modUrl)};`,
          `await consumeQueuedMacosPermissionOnboarding({`,
          `  platform: 'darwin',`,
          `  env: { HOME: ${JSON.stringify(fakeHome)} },`,
          `  exists: (p) => p === MACOS_AIDESK_APPLICATION_PATH,`,
          `  resolveUser: async () => ({ name: 'tester', uid: 501, gid: 20, home: ${JSON.stringify(fakeHome)}, tempDir: ${JSON.stringify(fakeHome)} }),`,
          `  launchUserApp: async () => { process.exit(86); },`,
          `});`,
        ].join('\n'),
      ],
      { encoding: 'utf8' },
    );
    expect(child.status).toBe(86);
    expect(existsSync(markerPath)).toBe(true);
    expect(existsSync(claimPath)).toBe(true);

    // Restarted process detects dead claim PID and consumes the pending onboarding once cleanly.
    const postCrashLaunch = vi.fn(async () => {});
    expect(await consumeQueuedMacosPermissionOnboarding({
      platform: 'darwin',
      env,
      exists: appExists,
      resolveUser,
      launchUserApp: postCrashLaunch,
    })).toBe(true);
    expect(postCrashLaunch).toHaveBeenCalledTimes(1);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(claimPath)).toBe(false);
  });
});
