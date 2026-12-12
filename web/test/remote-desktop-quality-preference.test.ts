import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REMOTE_DESKTOP_QUALITY_MODE,
  REMOTE_DESKTOP_QUALITY_MODE,
  REMOTE_DESKTOP_QUALITY_MODE_FLOORS,
  REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES,
  adaptRemoteDesktopQualityPreference,
  isRemoteDesktopQualityPreference,
  legacyRemoteDesktopQualityPreference,
  normalizeRemoteDesktopQualityPreference,
} from '@shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_QUALITY_STORAGE_KEY,
  loadRemoteDesktopQualityChoice,
  resolveRemoteDesktopQualityPreference,
  saveRemoteDesktopQualityChoice,
} from '../src/remote-desktop-quality-preference.js';

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
}

describe('remote desktop quality choice', () => {
  it('defaults to Balanced and remembers each machine separately', () => {
    const storage = memoryStorage();
    expect(loadRemoteDesktopQualityChoice('mac', storage).mode).toBe(DEFAULT_REMOTE_DESKTOP_QUALITY_MODE);
    expect(DEFAULT_REMOTE_DESKTOP_QUALITY_MODE).toBe(REMOTE_DESKTOP_QUALITY_MODE.BALANCED);

    const custom = { maxHeight: 1440, maxFps: 60, maxBitrateBps: 8_000_000, priority: 'resolution' } as const;
    saveRemoteDesktopQualityChoice('mac', { mode: REMOTE_DESKTOP_QUALITY_MODE.CUSTOM, custom }, storage);
    saveRemoteDesktopQualityChoice('laptop', {
      mode: REMOTE_DESKTOP_QUALITY_MODE.SAVER,
      custom: loadRemoteDesktopQualityChoice('laptop', storage).custom,
    }, storage);

    expect(loadRemoteDesktopQualityChoice('mac', storage)).toEqual({ mode: 'custom', custom });
    expect(resolveRemoteDesktopQualityPreference(loadRemoteDesktopQualityChoice('mac', storage))).toEqual(custom);
    expect(resolveRemoteDesktopQualityPreference(loadRemoteDesktopQualityChoice('laptop', storage)))
      .toEqual(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.saver);
  });

  it('falls back to defaults for corrupt or foreign stored values', () => {
    const storage = memoryStorage();
    storage.setItem(REMOTE_DESKTOP_QUALITY_STORAGE_KEY, '{not json');
    expect(loadRemoteDesktopQualityChoice('mac', storage).mode).toBe('balanced');
    storage.setItem(REMOTE_DESKTOP_QUALITY_STORAGE_KEY, JSON.stringify({
      version: 1,
      machines: {
        mac: { mode: 'hyper', custom: {} },
        pc: { mode: 'custom', custom: { maxHeight: 1080, maxFps: 30, maxBitrateBps: 3_300_000, priority: 'balanced' } },
      },
    }));
    expect(loadRemoteDesktopQualityChoice('mac', storage).mode).toBe('balanced');
    // A bitrate the picker cannot show is replaced, so the select never lies.
    expect(loadRemoteDesktopQualityChoice('pc', storage)).toMatchObject({
      mode: 'custom',
      custom: { maxBitrateBps: 0 },
    });
  });

  it('offers Ultra as 4K with a raised ceiling, and a 4K custom choice that is remembered', () => {
    const ultra = resolveRemoteDesktopQualityPreference({
      mode: REMOTE_DESKTOP_QUALITY_MODE.ULTRA,
      custom: loadRemoteDesktopQualityChoice('any', memoryStorage()).custom,
    });
    expect(ultra).toEqual({ maxHeight: 2160, maxFps: 30, maxBitrateBps: 30_000_000, priority: 'resolution' });
    expect(isRemoteDesktopQualityPreference(ultra)).toBe(true);

    const storage = memoryStorage();
    const custom = { maxHeight: 2160, maxFps: 30, maxBitrateBps: 20_000_000, priority: 'resolution' } as const;
    saveRemoteDesktopQualityChoice('mac', { mode: REMOTE_DESKTOP_QUALITY_MODE.CUSTOM, custom }, storage);
    expect(loadRemoteDesktopQualityChoice('mac', storage)).toEqual({ mode: 'custom', custom });
  });

  it('publishes an explicit resolution and target bitrate floor for every quick mode', () => {
    for (const mode of Object.keys(REMOTE_DESKTOP_QUALITY_MODE_FLOORS) as Array<keyof typeof REMOTE_DESKTOP_QUALITY_MODE_FLOORS>) {
      const floor = REMOTE_DESKTOP_QUALITY_MODE_FLOORS[mode];
      const preference = REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES[mode];
      expect(preference.maxBitrateBps).toBe(floor.targetBitrateBps);
      expect(preference.maxHeight === 0 ? 1080 : preference.maxHeight)
        .toBeGreaterThanOrEqual(floor.minHeight);
    }
  });

  it('asks a worker without Ultra for the same rungs within its own ceiling', () => {
    expect(legacyRemoteDesktopQualityPreference(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.ultra))
      .toEqual({ maxHeight: 0, maxFps: 30, maxBitrateBps: 0, priority: 'resolution' });
    expect(legacyRemoteDesktopQualityPreference(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.unlimited))
      .toEqual({ maxHeight: 0, maxFps: 60, maxBitrateBps: 0, priority: 'balanced' });
    expect(adaptRemoteDesktopQualityPreference(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.unlimited, {
      qualityUltra: true,
      qualityFpsUncapped: false,
    })).toEqual({ maxHeight: 0, maxFps: 60, maxBitrateBps: 0, priority: 'balanced' });
    expect(adaptRemoteDesktopQualityPreference(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.unlimited, {
      qualityUltra: true,
      qualityFpsUncapped: true,
    })).toEqual(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.unlimited);
    // Nothing else changes.
    expect(legacyRemoteDesktopQualityPreference(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.saver))
      .toEqual(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.saver);
  });

  it('offers standalone unlimited mode without altering original presets or custom storage', () => {
    const storage = memoryStorage();
    saveRemoteDesktopQualityChoice('lan-box', {
      mode: REMOTE_DESKTOP_QUALITY_MODE.UNLIMITED,
      custom: loadRemoteDesktopQualityChoice('lan-box', storage).custom,
    }, storage);
    expect(loadRemoteDesktopQualityChoice('lan-box', storage).mode).toBe(REMOTE_DESKTOP_QUALITY_MODE.UNLIMITED);
    expect(resolveRemoteDesktopQualityPreference(loadRemoteDesktopQualityChoice('lan-box', storage))).toEqual({
      maxHeight: 0,
      maxFps: 0,
      maxBitrateBps: 0,
      priority: 'balanced',
    });
    const custom120 = { maxHeight: 0, maxFps: 120, maxBitrateBps: 0, priority: 'framerate' } as const;
    saveRemoteDesktopQualityChoice('lan-box-120', { mode: REMOTE_DESKTOP_QUALITY_MODE.CUSTOM, custom: custom120 }, storage);
    expect(loadRemoteDesktopQualityChoice('lan-box-120', storage)).toEqual({
      mode: REMOTE_DESKTOP_QUALITY_MODE.CUSTOM,
      custom: custom120,
    });
  });

  it('normalizes legacy 720p preferences to the 1080p floor', () => {
    const legacy = { maxHeight: 720, maxFps: 15, maxBitrateBps: 1_800_000, priority: 'balanced' } as const;
    expect(normalizeRemoteDesktopQualityPreference(legacy)).toMatchObject({ maxHeight: 1080 });
    expect(resolveRemoteDesktopQualityPreference({ mode: REMOTE_DESKTOP_QUALITY_MODE.CUSTOM, custom: legacy }))
      .toMatchObject({ maxHeight: 1080 });
    expect(legacyRemoteDesktopQualityPreference(legacy)).toMatchObject({ maxHeight: 1080 });
  });
});
