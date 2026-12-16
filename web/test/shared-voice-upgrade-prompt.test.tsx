/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { RemoteVoiceProviderInfo, RemoteVoiceProvidersSnapshot } from '@shared/remote-voice.js';

const { apiMocks, platformState } = vi.hoisted(() => ({
  apiMocks: {
    fetchRemoteVoiceProviders: vi.fn<(opts?: { signal?: AbortSignal }) => Promise<RemoteVoiceProvidersSnapshot>>(),
    savePrimaryRemoteVoiceProvider: vi.fn<(id: string | null) => Promise<{ ok: boolean; primaryDeviceId: string | null }>>(),
  },
  platformState: {
    isPcApp: false,
    localDeviceId: null as string | null,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && ('device' in opts || 'model' in opts)) {
        return `${key}:${String(opts.device ?? '')}:${String(opts.model ?? '')}`;
      }
      return key;
    },
    i18n: { language: 'en' },
  }),
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    ...apiMocks,
  };
});

vi.mock('../src/native-platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/native-platform.js')>();
  return {
    ...actual,
    isPcAppDesktop: () => platformState.isPcApp,
  };
});

vi.mock('../src/remote-voice-provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/remote-voice-provider.js')>();
  return {
    ...actual,
    getLocalPcAppRemoteDeviceId: () => platformState.localDeviceId,
  };
});

import { SharedVoiceUpgradePrompt } from '../src/components/SharedVoiceUpgradePrompt.js';
import { resetRemoteVoiceClientForTesting, getRemoteVoiceState } from '../src/remote-voice-client.js';
import { SUPPORTED_LOCALES } from '../src/i18n/locales/index.js';

function makeProvider(overrides: Partial<RemoteVoiceProviderInfo> = {}): RemoteVoiceProviderInfo {
  return {
    deviceId: 'pc-studio-1',
    deviceName: 'Mac Studio',
    displayName: 'Mac Studio',
    model: 'qwen3-1.7b',
    modelLabel: 'Qwen3-ASR 1.7B',
    ready: true,
    busy: false,
    shareScope: 'account',
    providerKind: 'pc_app',
    isOwnDevice: true,
    ...overrides,
  };
}

describe('SharedVoiceUpgradePrompt — mobile/web high-accuracy shared voice prompt', () => {
  beforeEach(() => {
    localStorage.clear();
    platformState.isPcApp = false;
    platformState.localDeviceId = null;
    apiMocks.fetchRemoteVoiceProviders.mockReset();
    apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
    resetRemoteVoiceClientForTesting();
  });

  afterEach(() => {
    cleanup();
    resetRemoteVoiceClientForTesting();
  });

  it('does not render when only 0.6b, unready, non-own, local PC self, or already-selected 1.7b providers exist, or on PC App', async () => {
    // 1. Only 0.6b
    resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [makeProvider({ model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' })] });
    const { rerender } = render(<SharedVoiceUpgradePrompt userId="u-1" />);
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

    // 2. 1.7b not ready
    resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [makeProvider({ ready: false })] });
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());

    // 3. Server-shared from another user (isOwnDevice: false)
    resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [makeProvider({ isOwnDevice: false, shareScope: 'server' })] });
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());

    // 4. Primary already points to an active ready own 1.7b provider (even if a second 1.7b PC is also online)
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'pc-studio-1',
      providers: [makeProvider({ deviceId: 'pc-studio-1' }), makeProvider({ deviceId: 'pc-studio-2', displayName: 'Second Mac' })],
    });
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());

    // 5. Matches local PC App self deviceId -> excluded
    platformState.localDeviceId = 'pc-studio-1';
    resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [makeProvider({ deviceId: 'pc-studio-1' })] });
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());

    // 6. On PC App desktop client -> never shown
    platformState.localDeviceId = null;
    platformState.isPcApp = true;
    resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [makeProvider()] });
    rerender(<SharedVoiceUpgradePrompt userId="u-1" />);
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());
  });

  it('prompts when a ready own 1.7b provider exists, preserves loading state during optimistic emit, and handles save success & rollback error', async () => {
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'pc-06b',
      providers: [
        makeProvider({ deviceId: 'pc-06b', model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' }),
        makeProvider({ deviceId: 'pc-17b', displayName: 'Office Mac', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B' }),
      ],
    });

    let rejectSave!: (err: Error) => void;
    apiMocks.savePrimaryRemoteVoiceProvider.mockImplementationOnce(
      () => new Promise((_, rej) => {
        rejectSave = rej;
      }),
    );

    render(<SharedVoiceUpgradePrompt userId="u-1" />);
    expect(screen.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy();
    expect(screen.getByText('settings.shared_voice_upgrade_desc:Office Mac:Qwen3-ASR 1.7B')).toBeTruthy();

    // Click switch: must keep prompt rendered in loading state even while selectPrimaryRemoteVoiceProvider optimistically updates primaryDeviceId
    const switchBtn = screen.getByTestId('shared-voice-upgrade-switch') as HTMLButtonElement;
    fireEvent.click(switchBtn);
    await waitFor(() => {
      expect(screen.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy();
      expect((screen.getByTestId('shared-voice-upgrade-switch') as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByTestId('shared-voice-upgrade-switch') as HTMLButtonElement).textContent).toBe('settings.shared_voice_upgrade_switching');
    });

    // Save rejects -> primaryDeviceId rolls back, error banner shown, user can retry
    rejectSave(new Error('network_error'));
    await waitFor(() => {
      expect(screen.getByTestId('shared-voice-upgrade-error').textContent).toBe('settings.shared_voice_upgrade_error');
      expect((screen.getByTestId('shared-voice-upgrade-switch') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-06b');

    // Retry succeeds -> hides prompt and persists primary selection
    apiMocks.savePrimaryRemoteVoiceProvider.mockResolvedValueOnce({ ok: true, primaryDeviceId: 'pc-17b' });
    fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
    await waitFor(() => {
      expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    });
    expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledWith('pc-17b');
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b');
  });

  it('persists dismissal scoped by (userId, deviceId) so switching accounts or adding a new 1.7b PC still prompts', async () => {
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-a', displayName: 'PC A' })],
    });

    const { rerender } = render(<SharedVoiceUpgradePrompt userId="user-A" />);
    expect(screen.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy();

    fireEvent.click(screen.getByTestId('shared-voice-upgrade-dismiss'));
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

    // Remount same account + device -> remains hidden
    cleanup();
    const res2 = render(<SharedVoiceUpgradePrompt userId="user-A" />);
    expect(res2.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

    // Account switch -> prompts for user-B
    res2.rerender(<SharedVoiceUpgradePrompt userId="user-B" />);
    expect(res2.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy();

    // Back to user-A, new device PC B arrives -> prompts for PC B
    res2.rerender(<SharedVoiceUpgradePrompt userId="user-A" />);
    expect(res2.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [
        makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
        makeProvider({ deviceId: 'pc-b', displayName: 'PC B' }),
      ],
    });
    await waitFor(() => {
      expect(res2.getByText('settings.shared_voice_upgrade_desc:PC B:Qwen3-ASR 1.7B')).toBeTruthy();
    });
    void rerender;
  });

  it('unifies non-PC throttled refresh in app.tsx without concurrent installRemoteVoiceAutoRefresh, and keeps 7-locale parity', async () => {
    const webRoot = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');
    const appSource = readFileSync(join(webRoot, 'src/app.tsx'), 'utf8');

    expect(appSource).toContain('nonPcVoiceRefreshLastAtRef');
    expect(appSource).toContain('if (!isPcAppDesktop()) {\n      return;\n    }\n    void remoteVoiceProvider.start();\n    const stopRefresh = installRemoteVoiceAutoRefresh();');
    expect(appSource).toContain('if (!auth || isPcAppDesktop() || !splashDone || isDocCollaborator)');
    expect(appSource).toContain('refreshRemoteVoiceProviders({ timeoutMs: 4_000 })');
    expect(appSource).toContain('15_000');
    expect(appSource).toContain('<SharedVoiceUpgradePrompt userId={auth.userId} />');

    const keys = [
      'shared_voice_upgrade_title',
      'shared_voice_upgrade_desc',
      'shared_voice_upgrade_switch',
      'shared_voice_upgrade_switching',
      'shared_voice_upgrade_dismiss',
      'shared_voice_upgrade_error',
    ] as const;

    for (const locale of SUPPORTED_LOCALES) {
      const messages = (await import(`../src/i18n/locales/${locale}.json`)).default as {
        settings?: Record<string, string>;
      };
      for (const k of keys) {
        const val = messages.settings?.[k];
        expect(typeof val, `${locale}:settings.${k}`).toBe('string');
        expect(val!.trim().length, `${locale}:settings.${k} non-empty`).toBeGreaterThan(0);
      }
      expect(messages.settings?.shared_voice_upgrade_desc, `${locale}:desc vars`).toContain('{{device}}');
      expect(messages.settings?.shared_voice_upgrade_desc, `${locale}:desc vars`).toContain('{{model}}');
    }
  });
});
