import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import capacitorConfig from '../capacitor.config.js';
import {
  OTA_UPDATE_READY_EVENT,
  applyAppUpdateRequiredNotice,
  applyNativeOtaReadyNotice,
  fetchCurrentAppBuildInfo,
  isAppBuildMismatch,
  isChunkLoadFailure,
  normalizeBuildId,
  resolvePcAppWebBundleUpdateCheck,
  type OtaUpdateReadyDetail,
} from '../src/app-update.js';

const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('app update detection', () => {
  it('normalizes and compares concrete build IDs', () => {
    expect(normalizeBuildId(' abc ')).toBe('abc');
    expect(normalizeBuildId('')).toBeNull();
    expect(isAppBuildMismatch('old', 'new')).toBe(true);
    expect(isAppBuildMismatch('same', 'same')).toBe(false);
    expect(isAppBuildMismatch('old', null)).toBe(false);
  });

  it('detects stale chunk import failures', () => {
    expect(isChunkLoadFailure(new Error('Failed to fetch dynamically imported module'))).toBe(true);
    expect(isChunkLoadFailure({ name: 'ChunkLoadError', message: 'Loading chunk 42 failed' })).toBe(true);
    expect(isChunkLoadFailure(new TypeError('Failed to fetch'))).toBe(true);
    expect(isChunkLoadFailure(new Error('ordinary render failure'))).toBe(false);
  });

  it('fetches current app build info without caching', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ buildId: 'current-build', builtAt: '2026-05-26T00:00:00.000Z', packageVersion: '0.1.2' }),
    });

    await expect(fetchCurrentAppBuildInfo(fetchMock as never)).resolves.toEqual({
      buildId: 'current-build',
      builtAt: '2026-05-26T00:00:00.000Z',
      packageVersion: '0.1.2',
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/app-build', expect.objectContaining({
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    }));
  });

  it('treats unavailable build endpoint as non-blocking', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false });
    await expect(fetchCurrentAppBuildInfo(fetchMock as never)).resolves.toBeNull();
  });

  it('waits for PC App web-bundle download before prompting and falls back when unavailable', async () => {
    const downloadedStatus = {
      state: 'downloaded' as const,
      origin: 'https://desk.im.codes',
      version: 12,
      activeVersion: 11,
      pendingVersion: 12,
      buildTime: '2026-12-09T12:00:00Z',
      error: null,
    };
    const checkDownload = vi.fn(async () => downloadedStatus);
    const downloadingBridge = {
      getStatus: vi.fn(async () => ({ ...downloadedStatus, state: 'downloading' as const, pendingVersion: null })),
      check: checkDownload,
    };
    const readyRes = await resolvePcAppWebBundleUpdateCheck(downloadingBridge, null);
    expect(checkDownload).toHaveBeenCalledTimes(1);
    expect(readyRes).toEqual({ kind: 'ready', status: downloadedStatus });

    const unavailableStatus = {
      state: 'unavailable' as const,
      origin: 'http://localhost:3000',
      version: null,
      activeVersion: null,
      pendingVersion: null,
      buildTime: null,
      error: null,
    };
    const devBridge = {
      getStatus: vi.fn(async () => unavailableStatus),
      check: vi.fn(async () => unavailableStatus),
    };
    const fallbackRes = await resolvePcAppWebBundleUpdateCheck(devBridge, unavailableStatus);
    expect(devBridge.check).toHaveBeenCalledTimes(1);
    expect(fallbackRes).toEqual({ kind: 'fallback', status: unavailableStatus });

    // When bundle check returns up_to_date (including cooldown-cached up_to_date), suppress premature
    // /api/app-build prompts until a subsequent check actually finishes downloading the new bundle.
    const upToDateStatus = { ...downloadedStatus, state: 'up_to_date' as const, pendingVersion: null };
    const laterBridge = {
      getStatus: vi.fn(async () => upToDateStatus),
      check: vi
        .fn()
        .mockResolvedValueOnce(upToDateStatus)
        .mockResolvedValueOnce(downloadedStatus),
    };
    const suppressedRes = await resolvePcAppWebBundleUpdateCheck(laterBridge, upToDateStatus);
    expect(suppressedRes).toEqual({ kind: 'pending', status: upToDateStatus });

    const laterRes = await resolvePcAppWebBundleUpdateCheck(laterBridge, suppressedRes.status);
    expect(laterBridge.check).toHaveBeenCalledTimes(2);
    expect(laterRes).toEqual({ kind: 'ready', status: downloadedStatus });

    const stillDownloading = { ...downloadedStatus, state: 'downloading' as const, pendingVersion: null };
    const pendingRes = await resolvePcAppWebBundleUpdateCheck(
      { check: vi.fn(async () => stillDownloading) },
      stillDownloading,
    );
    expect(pendingRes).toEqual({ kind: 'pending', status: stillDownloading });
  });

  it('exports OTA_UPDATE_READY_EVENT and wires native background-staged OTA notices in app.tsx', () => {
    expect(OTA_UPDATE_READY_EVENT).toBe('imcodes:ota-update-ready');
    const sampleDetail: OtaUpdateReadyDetail = {
      version: 42,
      buildTime: '2026-12-09T00:00:00.000Z',
      origin: 'https://app.im.codes',
    };
    expect(sampleDetail.version).toBe(42);

    const appSource = readFileSync(join(WEB_ROOT, 'src/app.tsx'), 'utf8');
    // Suppresses premature non-blocking /api/app-build reload banners on native Capacitor shells
    expect(appSource).toMatch(/if\s*\(isNative\(\)\s*&&\s*!options\?\.blocking\)\s*return false;/);
    // Listens for OTA_UPDATE_READY_EVENT and checks getPendingOtaUpdateReady() after initUpdateManager()
    expect(appSource).toContain('window.addEventListener(OTA_UPDATE_READY_EVENT, handleOtaReady)');
    expect(appSource).toContain('getPendingOtaUpdateReady');
    // Invokes applyPendingOtaUpdate() when restarting for a staged native OTA update
    expect(appSource).toContain('if (isNative() && appUpdateNotice?.otaReady)');
    expect(appSource).toContain('if (await applyPendingOtaUpdate())');
    expect(appSource).toContain("trans('pc_app_update.restart_and_update'");
  });

  it('clears OTA-only notice and blocking promotion on null invalidation, preserves independent blockers, and scopes dismissal by origin+version', () => {
    const readyA = applyNativeOtaReadyNotice(null, { version: 10, origin: 'https://a.example' }, 'b1');
    expect(readyA?.required).toBe(true);
    expect(readyA?.otaReady).toBe(true);
    expect(readyA?.otaOrigin).toBe('https://a.example');

    // Dismissing (10, a) stays dismissed for (10, a), but resets for (10, b) and (11, a)
    const dismissedA = { ...readyA!, dismissed: true };
    expect(applyNativeOtaReadyNotice(dismissedA, { version: 10, origin: 'https://a.example' }, 'b1')?.dismissed).toBe(true);
    expect(applyNativeOtaReadyNotice(dismissedA, { version: 10, origin: 'https://b.example' }, 'b1')?.dismissed).toBe(false);
    expect(applyNativeOtaReadyNotice(dismissedA, { version: 11, origin: 'https://a.example' }, 'b1')?.dismissed).toBe(false);

    // Promoting an OTA-only notice via showAppUpdateBlocker clears completely on null invalidation
    const promotedFromOta = applyAppUpdateRequiredNotice(
      readyA,
      { reason: 'version_sensitive_feature', featureLabel: 'Files', blocking: true },
      'b1',
      { promoteExistingOnly: true },
    );
    expect(promotedFromOta.blocking).toBe(true);
    expect(promotedFromOta.nonOtaRequired).toBe(false);
    expect(applyNativeOtaReadyNotice(promotedFromOta, null, 'b1')).toBeNull();

    // Independent chunk_load_failed blocker survives null OTA invalidation with otaReady stripped
    const chunkBlocker = applyAppUpdateRequiredNotice(
      null,
      { reason: 'chunk_load_failed', loadedBuildId: 'b1', blocking: true },
      'b1',
    );
    const combined = applyNativeOtaReadyNotice(chunkBlocker, { version: 12, origin: 'https://b.example' }, 'b1');
    expect(combined?.otaReady).toBe(true);
    expect(combined?.blocking).toBe(true);
    expect(combined?.reason).toBe('chunk_load_failed');

    const afterCancel = applyNativeOtaReadyNotice(combined, null, 'b1');
    expect(afterCancel).not.toBeNull();
    expect(afterCancel?.required).toBe(true);
    expect(afterCancel?.blocking).toBe(true);
    expect(afterCancel?.reason).toBe('chunk_load_failed');
    expect(afterCancel?.otaReady).toBe(false);
    expect(afterCancel?.otaVersion).toBeUndefined();
    expect(afterCancel?.otaOrigin).toBeUndefined();
  });

  it('configures CapacitorUpdater appReadyTimeout >= 30000 while preserving manual OTA update flags', () => {
    const updater = capacitorConfig.plugins?.CapacitorUpdater;
    expect(updater?.appReadyTimeout).toBeGreaterThanOrEqual(30_000);
    expect(updater?.autoUpdate).toBe(false);
    expect(updater?.directUpdate).toBe(false);
    expect(updater?.resetWhenUpdate).toBe(true);
  });
});
