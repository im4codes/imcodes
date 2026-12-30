/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act, cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProximityPresenceStatus } from '../src/plugins/proximity-presence.js';

const mockPlugin = vi.hoisted(() => ({
  getStatus: vi.fn<() => Promise<ProximityPresenceStatus>>(),
  setEnabled: vi.fn<(opts: { enabled: boolean }) => Promise<ProximityPresenceStatus>>(),
  savePairing: vi.fn<(opts: { pcId: string; pcName: string; secretBase64Url: string }) => Promise<ProximityPresenceStatus>>(),
  listPairings: vi.fn(),
  removePairing: vi.fn<(opts: { pcId: string }) => Promise<ProximityPresenceStatus>>(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => 'ios',
    isPluginAvailable: (name: string) => name === 'ProximityPresence',
  },
  registerPlugin: () => mockPlugin,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

import {
  removeProximityPairing,
  saveProximityPairing,
  setProximityPresenceEnabled,
  subscribeProximityPresenceStatus,
} from '../src/plugins/proximity-presence.js';
import { ProximityPresenceSettingsCard } from '../src/components/ProximityPresenceSettingsCard.js';

function makeStatus(overrides: Partial<ProximityPresenceStatus> = {}): ProximityPresenceStatus {
  return {
    supported: true,
    platform: 'ios',
    enabled: true,
    advertising: true,
    bluetoothState: 'powered_on',
    pairings: [],
    ...overrides,
  };
}

function extractSwiftBlock(source: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(source);
  if (!match) {
    throw new Error(`Could not find Swift block matching ${headerPattern}`);
  }
  const openBrace = source.indexOf('{', match.index);
  if (openBrace < 0) {
    throw new Error(`Could not find opening brace for ${headerPattern}`);
  }
  let depth = 0;
  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBrace + 1, i);
    }
  }
  throw new Error(`Unbalanced braces for ${headerPattern}`);
}

describe('iOS NativeQrScannerPlugin deinit weak-self safety guard', () => {
  const swiftPath = path.resolve(__dirname, '../ios/App/App/NativeQrScannerPlugin.swift');
  const swiftSource = readFileSync(swiftPath, 'utf8');
  const vcStart = swiftSource.indexOf('private final class NativeQrScannerViewController');
  const vcSource = vcStart >= 0 ? swiftSource.slice(vcStart) : '';

  it('prevents deinit from calling setTorch/stopSessionAndTorch, touching UIKit, or forming [weak self]', () => {
    expect(vcStart).toBeGreaterThan(0);
    const deinitBody = extractSwiftBlock(vcSource, /\bdeinit\s*\{/);

    expect(deinitBody).not.toMatch(/\bsetTorch\s*\(/);
    expect(deinitBody).not.toMatch(/\bstopSessionAndTorch\s*\(/);
    expect(deinitBody).not.toMatch(/\bremoveObservers\s*\(/);
    expect(deinitBody).not.toMatch(/\[\s*weak\s+self\s*\]/);
    expect(deinitBody).not.toMatch(/\btorchButton\b/);
    expect(deinitBody).toContain('backgroundObserver');
    expect(deinitBody).toContain('foregroundObserver');
    expect(deinitBody).toContain('runtimeErrorObserver');
    expect(deinitBody).toContain('NotificationCenter.default');
    expect(deinitBody).toContain('removeObserver(');
    expect(deinitBody).toContain('Self.teardownCaptureAndTorch(');
  });

  it('uses a pure static teardown helper guarded by turnOffTorch and locks videoDevice/isTorchOn cross-thread access', () => {
    const teardownBody = extractSwiftBlock(vcSource, /private\s+static\s+func\s+teardownCaptureAndTorch\s*\(/);
    expect(teardownBody).not.toMatch(/\bself\b/);
    expect(teardownBody).not.toMatch(/\[\s*weak\s+self\s*\]/);
    expect(teardownBody).toContain('if turnOffTorch, let device, device.hasTorch');
    expect(teardownBody).toContain('device.isTorchModeSupported(.off)');
    expect(teardownBody).toContain('device.torchMode = .off');
    expect(teardownBody).toContain('if captureSession.isRunning');
    expect(teardownBody).toContain('captureSession.stopRunning()');

    const setTorchBody = extractSwiftBlock(vcSource, /private\s+func\s+setTorch\s*\(/);
    const stopBody = extractSwiftBlock(vcSource, /private\s+func\s+stopSessionAndTorch\s*\(/);
    expect(setTorchBody).not.toMatch(/\[\s*weak\s+self\s*\]/);
    expect(stopBody).not.toMatch(/\[\s*weak\s+self\s*\]/);
    expect(vcSource).toContain('private let stateLock = NSLock()');
    expect(vcSource).toContain('private func currentVideoDevice() -> AVCaptureDevice?');
    expect(vcSource).toContain('private func setVideoDevice(_ device: AVCaptureDevice?)');
    expect(vcSource).toContain('private func takeTeardownState()');
    expect(vcSource).not.toMatch(/self\.videoDevice\b/);
    expect(vcSource).not.toMatch(/=\s*videoDevice\b(?!\s*$)/m);
  });
});

describe('ProximityPresence status subscription & settings card refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('notifies subscribers on save/enable/remove success, isolates listener exceptions, and skips failures', async () => {
    const seen: ProximityPresenceStatus[] = [];
    const unsubThrow = subscribeProximityPresenceStatus(() => {
      throw new Error('listener_boom');
    });
    const unsub = subscribeProximityPresenceStatus((s) => seen.push(s));

    try {
      const savedStatus = makeStatus({
        pairings: [{ pcId: 'pc-1', pcName: 'Work Mac', createdAtMs: 100 }],
      });
      mockPlugin.savePairing.mockResolvedValueOnce(savedStatus);
      const saveRes = await saveProximityPairing({
        pcId: 'pc-1',
        pcName: 'Work Mac',
        secretBase64Url: 'abc123',
      });
      expect(saveRes).toEqual({ ok: true, status: savedStatus });
      expect(seen).toEqual([savedStatus]);

      const disabledStatus = makeStatus({ enabled: false, advertising: false, pairings: savedStatus.pairings });
      mockPlugin.setEnabled.mockResolvedValueOnce(disabledStatus);
      expect(await setProximityPresenceEnabled(false)).toEqual(disabledStatus);
      expect(seen).toEqual([savedStatus, disabledStatus]);

      const removedStatus = makeStatus({ enabled: false, advertising: false, pairings: [] });
      mockPlugin.removePairing.mockResolvedValueOnce(removedStatus);
      expect(await removeProximityPairing('pc-1')).toEqual(removedStatus);
      expect(seen).toEqual([savedStatus, disabledStatus, removedStatus]);

      // Failures must NOT emit stale or bogus notifications.
      mockPlugin.savePairing.mockRejectedValueOnce(new Error('boom'));
      expect(await saveProximityPairing({ pcId: 'pc-2', pcName: 'Bad', secretBase64Url: 'xyz' })).toEqual({
        ok: false,
        error: 'boom',
      });
      expect(seen).toHaveLength(3);

      unsub();
      mockPlugin.setEnabled.mockResolvedValueOnce(makeStatus({ enabled: true }));
      await setProximityPresenceEnabled(true);
      expect(seen).toHaveLength(3);
    } finally {
      unsubThrow();
      unsub();
    }
  });

  it('refreshes ProximityPresenceSettingsCard immediately after QR pairing save, ignores stale initial refresh, and unsubscribes on unmount', async () => {
    let resolveInitial!: (status: ProximityPresenceStatus) => void;
    mockPlugin.getStatus.mockImplementationOnce(
      () => new Promise<ProximityPresenceStatus>((resolve) => { resolveInitial = resolve; }),
    );
    const { container, unmount } = render(<ProximityPresenceSettingsCard />);

    const pairedStatus = makeStatus({
      pairings: [{ pcId: 'pc-new-1', pcName: 'Studio Mac', createdAtMs: 200 }],
    });
    mockPlugin.savePairing.mockResolvedValueOnce(pairedStatus);
    await act(async () => {
      await saveProximityPairing({
        pcId: 'pc-new-1',
        pcName: 'Studio Mac',
        secretBase64Url: 'secret-value',
      });
    });

    await waitFor(() => {
      expect(container.textContent).toContain('Studio Mac');
      expect(container.textContent).toContain('pc-new-1');
    });

    // Late initial empty status MUST NOT clobber the newly saved pairing.
    await act(async () => {
      resolveInitial(makeStatus({ pairings: [] }));
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Studio Mac');
    expect(container.textContent).toContain('pc-new-1');

    // Unmount removes listener cleanly.
    unmount();
    const afterUnmountStatus = makeStatus({
      pairings: [{ pcId: 'pc-after', pcName: 'Ghost PC', createdAtMs: 300 }],
    });
    mockPlugin.savePairing.mockResolvedValueOnce(afterUnmountStatus);
    await saveProximityPairing({
      pcId: 'pc-after',
      pcName: 'Ghost PC',
      secretBase64Url: 'secret-2',
    });
    expect(container.textContent).not.toContain('Ghost PC');
  });
});
