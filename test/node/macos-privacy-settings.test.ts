import { afterEach, describe, expect, it, vi } from 'vitest';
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
});
