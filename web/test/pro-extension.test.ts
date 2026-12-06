/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkCanAddCustomServer,
  hasNativeProPlugin,
  openNativeProPaywall,
  openNativeProSettings,
  polishTranscriptViaNativePro,
  readSyncedCustomServersFromNativePro,
  subscribeNativeProEvents,
  syncCustomServersToNativePro,
  triggerNativeProHapticSignature,
  updateNativeProLiveActivity,
  type NativeProPluginContract,
} from '../src/pro-extension.js';

describe('pro-extension thin Capacitor bridge', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fails open and executes zero-cost no-ops when Capacitor.Plugins.ImcodesPro is absent', async () => {
    expect(hasNativeProPlugin()).toBe(false);
    expect(await checkCanAddCustomServer(5)).toEqual({ allowed: true });
    expect(await openNativeProPaywall('server_limit')).toEqual({});
    expect(await openNativeProSettings()).toBe(false);
    expect(await readSyncedCustomServersFromNativePro()).toEqual([]);
    expect(await polishTranscriptViaNativePro('raw voice input')).toBe('raw voice input');
    await expect(syncCustomServersToNativePro(['https://s1.example.com'])).resolves.toBeUndefined();
    await expect(updateNativeProLiveActivity({ runningCount: 1, waitingCount: 0, updatedAt: 1 })).resolves.toBeUndefined();
    await expect(triggerNativeProHapticSignature('success')).resolves.toBeUndefined();

    const dispose = subscribeNativeProEvents(vi.fn());
    expect(() => dispose()).not.toThrow();
  });

  it('stays disabled when isNativePlatform() returns false even if Plugins contains ImcodesPro', async () => {
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => false,
      Plugins: {
        ImcodesPro: {
          canAddCustomServer: vi.fn(async () => ({ allowed: false })),
        },
      },
    });
    expect(hasNativeProPlugin()).toBe(false);
    expect(await checkCanAddCustomServer(1)).toEqual({ allowed: true });
  });

  it('stays disabled on web/desktop when isNativePlatform is absent even if Plugins contains ImcodesPro', async () => {
    const canAddCustomServer = vi.fn(async () => ({ allowed: false }));
    vi.stubGlobal('Capacitor', {
      Plugins: {
        ImcodesPro: {
          canAddCustomServer,
        },
      },
    });
    expect(hasNativeProPlugin()).toBe(false);
    expect(await checkCanAddCustomServer(1)).toEqual({ allowed: true });
    expect(canAddCustomServer).not.toHaveBeenCalled();
  });

  it('forwards plugin calls, validates URLs, bounds polish timeout to 1500ms, and fails open on errors', async () => {
    const handlers = new Map<string, (payload: Record<string, unknown>) => void>();
    const removeSpy = vi.fn(async () => undefined);
    const mockPlugin: Required<NativeProPluginContract> = {
      canAddCustomServer: vi.fn(async ({ count }) => ({ allowed: count < 1, reason: count >= 1 ? 'server_limit' : undefined })),
      openPaywall: vi.fn(async () => ({ unlocked: true })),
      openSettings: vi.fn(async () => ({ opened: true })),
      syncCustomServers: vi.fn(async () => undefined),
      getSyncedCustomServers: vi.fn(async () => ({
        urls: [
          'https://a.example.com/',
          'http://insecure.example.com',
          'http://localhost:8080/',
          'https://a.example.com',
          'javascript:alert(1)',
        ],
      })),
      polishTranscript: vi.fn(async ({ text }) => ({ text: `${text} (polished)`, polished: true })),
      updateLiveActivity: vi.fn(async () => undefined),
      triggerHapticSignature: vi.fn(async () => undefined),
      addListener: vi.fn(async (eventName, fn) => {
        handlers.set(eventName, fn);
        return { remove: removeSpy };
      }),
    };

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: mockPlugin },
    });

    expect(hasNativeProPlugin()).toBe(true);
    expect(await checkCanAddCustomServer(0)).toEqual({ allowed: true });
    expect(await checkCanAddCustomServer(1)).toEqual({ allowed: false, reason: 'server_limit' });
    expect(await openNativeProPaywall('server_limit')).toEqual({ unlocked: true });
    expect(await openNativeProSettings()).toBe(true);

    await syncCustomServersToNativePro([
      'https://b.example.com/',
      'http://bad.example.com',
      'https://b.example.com',
    ]);
    expect(mockPlugin.syncCustomServers).toHaveBeenCalledWith({ urls: ['https://b.example.com'] });

    expect(await readSyncedCustomServersFromNativePro()).toEqual([
      'https://a.example.com',
      'http://localhost:8080',
    ]);

    expect(
      await polishTranscriptViaNativePro('fix bug', { language: 'en', project: 'p1', hotwords: ['IMCodes'] }),
    ).toBe('fix bug (polished)');
    expect(mockPlugin.polishTranscript).toHaveBeenCalledWith({
      text: 'fix bug',
      language: 'en',
      project: 'p1',
      hotwords: ['IMCodes'],
    });

    await updateNativeProLiveActivity({
      runningCount: 2,
      waitingCount: 1,
      activeLabel: 'Brain',
      urgentPrompt: 'Approve?',
      updatedAt: 123,
    });
    expect(mockPlugin.updateLiveActivity).toHaveBeenCalledWith({
      runningCount: 2,
      waitingCount: 1,
      activeLabel: 'Brain',
      urgentPrompt: 'Approve?',
      updatedAt: 123,
    });

    await updateNativeProLiveActivity({
      runningCount: 2,
      totalCount: 5,
      waitingCount: 1,
      activeLabel: 'Brain',
      urgentPrompt: 'Approve?',
      locale: 'zh-CN',
      updatedAt: 456,
    });
    expect(mockPlugin.updateLiveActivity).toHaveBeenCalledWith({
      runningCount: 2,
      totalCount: 5,
      waitingCount: 1,
      activeLabel: 'Brain',
      urgentPrompt: 'Approve?',
      locale: 'zh-CN',
      updatedAt: 456,
    });

    await triggerNativeProHapticSignature('warning');
    expect(mockPlugin.triggerHapticSignature).toHaveBeenCalledWith({ kind: 'warning' });

    const received: unknown[] = [];
    const dispose = subscribeNativeProEvents((evt) => received.push(evt));
    await vi.waitFor(() => expect(handlers.size).toBe(3));
    handlers.get('proOpenSession')?.({ serverId: 'srv-1', sessionName: 'deck_app_brain' });
    handlers.get('proOpenVoice')?.({ sessionName: 'deck_app_brain' });
    handlers.get('proEntitlementChanged')?.({ active: true });
    expect(received).toEqual([
      { event: 'proOpenSession', payload: { serverId: 'srv-1', sessionName: 'deck_app_brain' } },
      { event: 'proOpenVoice', payload: { sessionName: 'deck_app_brain' } },
      { event: 'proEntitlementChanged', payload: { active: true } },
    ]);
    dispose();
    expect(removeSpy).toHaveBeenCalledTimes(3);

    // Timeout and rejection fallback for transcript polish
    vi.useFakeTimers();
    vi.mocked(mockPlugin.polishTranscript).mockImplementationOnce(
      () => new Promise(() => { /* never resolves */ }),
    );
    const pendingPolish = polishTranscriptViaNativePro('keep raw text');
    await vi.advanceTimersByTimeAsync(1500);
    await expect(pendingPolish).resolves.toBe('keep raw text');

    vi.useRealTimers();
    vi.mocked(mockPlugin.polishTranscript).mockRejectedValueOnce(new Error('boom'));
    expect(await polishTranscriptViaNativePro('fallback on err')).toBe('fallback on err');
    vi.mocked(mockPlugin.polishTranscript).mockResolvedValueOnce({ text: '   ', polished: false });
    expect(await polishTranscriptViaNativePro('fallback on blank')).toBe('fallback on blank');
    vi.mocked(mockPlugin.canAddCustomServer).mockRejectedValueOnce(new Error('bridge error'));
    expect(await checkCanAddCustomServer(99)).toEqual({ allowed: true });
  });
});
