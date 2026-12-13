import { describe, expect, it, vi } from 'vitest';
import { MACOS_PRIVACY_PANE_URL, REMOTE_DESKTOP_LOCAL_PERMISSION } from '../../shared/remote-desktop-local-management.js';
import { openMacosPermissionOnboarding, openMacosPrivacyPane } from '../../src/node/macos-privacy-settings.js';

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
      appPath: '/Applications/aiDesk.to by IM.codes.app',
      exists: () => true,
      launchApp,
    })).toBe(true);
    expect(launchApp).toHaveBeenCalledWith('/Applications/aiDesk.to by IM.codes.app');

    expect(openMacosPermissionOnboarding({
      platform: 'darwin',
      env: {},
      exists: () => true,
      launchApp: () => { throw new Error('launch failed'); },
    })).toBe(false);
  });
});
