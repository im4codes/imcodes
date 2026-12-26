/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteVoiceProviderInfo } from '@shared/remote-voice.js';
import type { UseQuickDataResult } from '../src/components/QuickInputPanel.js';

const listeners = new Set<(state: MockVoiceState) => void>();
interface MockVoiceState {
  primaryDeviceId: string | null;
  providers: RemoteVoiceProviderInfo[];
  fallbackNotice: string | null;
}

const mockVoiceState: MockVoiceState = {
  primaryDeviceId: null,
  providers: [],
  fallbackNotice: null,
};

const selectPrimarySpy = vi.fn(async (deviceId: string | null) => {
  mockVoiceState.primaryDeviceId = deviceId;
  for (const cb of listeners) cb({ ...mockVoiceState, providers: [...mockVoiceState.providers] });
});
const invalidateMicCacheSpy = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en', changeLanguage: vi.fn() } }),
}));

vi.mock('../src/remote-voice-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/remote-voice-client.js')>();
  return {
    ...actual,
    getRemoteVoiceState: () => ({
      ...actual.getRemoteVoiceState(),
      ...mockVoiceState,
      providers: [...mockVoiceState.providers],
    }),
    subscribeRemoteVoiceState: (cb: (s: MockVoiceState) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    selectPrimaryRemoteVoiceProvider: (deviceId: string | null) => selectPrimarySpy(deviceId),
    invalidateRemoteMicDeviceCache: () => invalidateMicCacheSpy(),
  };
});

const voicePrewarmSpy = vi.fn(async () => {});
let lastVoiceOnResult: ((text: string, isFinal: boolean) => void) | null = null;
const voiceStartSpy = vi.fn(async (onResult?: (text: string, isFinal: boolean) => void) => {
  lastVoiceOnResult = onResult ?? null;
  return true;
});
const voiceStopSpy = vi.fn<(opts?: { abort?: boolean }) => Promise<void>>(async () => {});
vi.mock('../src/components/VoiceInput.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/VoiceInput.js')>();
  return {
    ...actual,
    isAvailable: () => true,
    prewarm: () => voicePrewarmSpy(),
    startListening: (onResult?: (text: string, isFinal: boolean) => void) => voiceStartSpy(onResult),
    stopListening: (opts?: { abort?: boolean }) => voiceStopSpy(opts),
  };
});

import { SessionControls } from '../src/components/SessionControls.js';

const quickData: UseQuickDataResult = {
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(),
  addCommand: vi.fn(),
  addPhrase: vi.fn(),
  removeCommand: vi.fn(),
  removePhrase: vi.fn(),
  removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(),
  clearHistory: vi.fn(),
  clearSessionHistory: vi.fn(),
};

function renderDesktopControls() {
  const ws = {
    connected: true,
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    send: vi.fn(),
    sendInput: vi.fn(),
    onMessage: vi.fn(() => () => {}),
  } as any;
  return render(
    <SessionControls
      ws={ws}
      activeSession={{
        name: 'deck_app_brain',
        project: 'app',
        role: 'brain',
        state: 'idle',
        projectDir: '/work/app',
      } as never}
      quickData={quickData}
      serverId="srv1"
      sessions={[]}
      subSessions={[]}
      onSend={vi.fn()}
    />,
  );
}

describe('SessionControls desktop voice engine switcher', () => {
  beforeEach(() => {
    listeners.clear();
    mockVoiceState.primaryDeviceId = null;
    mockVoiceState.providers = [];
    mockVoiceState.fallbackNotice = null;
    selectPrimarySpy.mockClear();
    invalidateMicCacheSpy.mockClear();
    voicePrewarmSpy.mockClear();
    voiceStartSpy.mockClear();
    voiceStopSpy.mockClear();
    voiceStopSpy.mockImplementation(async () => {});
    lastVoiceOnResult = null;
    vi.stubGlobal('__IMCODES_PC_APP__', {
      isElectron: true,
      platform: 'darwin',
      voice: {
        available: true,
        isNativeSpeechSupported: () => true,
        getInputDevices: vi.fn(async () => [
          { uid: 'uid-lg', name: 'LG UltraFine Display Audio', transport: 'USB', isDefault: true, isPhysical: true },
        ]),
        getInputDevice: vi.fn(async () => 'auto'),
        setInputDevice: vi.fn(async (uid: string) => uid),
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('hides switcher when no remote providers exist and renders immediately right of desktop mic button when available', async () => {
    const empty = renderDesktopControls();
    expect(empty.queryByTestId('desktop-voice-engine-select')).toBeNull();
    empty.unmount();

    mockVoiceState.providers = [{
      deviceId: 'env-default',
      displayName: 'Official ASR',
      model: 'whisper-1',
      modelLabel: 'Whisper',
      ready: true,
      busy: false,
      shareScope: 'server',
      providerKind: 'http_asr',
      isOwnDevice: false,
    }];
    const { container, getByTestId } = renderDesktopControls();
    const select = getByTestId('desktop-voice-engine-select') as HTMLSelectElement;
    const micBtn = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLElement;
    expect(micBtn).toBeTruthy();
    expect(select.previousElementSibling).toBe(micBtn);
    expect(select.value).toBe('local');
    expect([...select.options].map((o) => o.value)).toEqual(['local', 'remote:env-default']);

    fireEvent.change(select, { target: { value: 'remote:env-default' } });
    await waitFor(() => expect(selectPrimarySpy).toHaveBeenCalledWith('env-default'));
    expect(select.value).toBe('remote:env-default');

    voicePrewarmSpy.mockClear();
    fireEvent.change(select, { target: { value: 'local' } });
    await waitFor(() => expect(selectPrimarySpy).toHaveBeenCalledWith(null));
    expect(voicePrewarmSpy).toHaveBeenCalledTimes(1);
    expect(select.value).toBe('local');

    // Selecting offline remote primary keeps placeholder option so user can always switch back to local.
    mockVoiceState.primaryDeviceId = 'offline-dev';
    mockVoiceState.providers = [];
    for (const cb of listeners) cb({ ...mockVoiceState, providers: [] });
    await waitFor(() => {
      const updated = getByTestId('desktop-voice-engine-select') as HTMLSelectElement;
      expect(updated.value).toBe('remote:offline-dev');
      expect([...updated.options].some((o) => o.textContent === 'voice.shared_provider_offline_option')).toBe(true);
    });
  });

  it('invalidates remote mic cache when pc-voice-mic-select changes', async () => {
    mockVoiceState.providers = [{
      deviceId: 'env-default',
      displayName: 'Official ASR',
      model: 'whisper-1',
      modelLabel: 'Whisper',
      ready: true,
      busy: false,
      shareScope: 'server',
      providerKind: 'http_asr',
      isOwnDevice: false,
    }];
    const { findByTestId } = renderDesktopControls();
    const micSelect = await findByTestId('pc-voice-mic-select') as HTMLSelectElement;
    fireEvent.change(micSelect, { target: { value: 'uid-lg' } });
    await waitFor(() => expect(invalidateMicCacheSpy).toHaveBeenCalledTimes(1));
  });

  it('deduplicates synchronous input+change and smoothly restarts active inline dictation without losing draft text', async () => {
    mockVoiceState.providers = [{
      deviceId: 'env-default',
      displayName: 'Official ASR',
      model: 'whisper-1',
      modelLabel: 'Whisper',
      ready: true,
      busy: false,
      shareScope: 'server',
      providerKind: 'http_asr',
      isOwnDevice: false,
    }];
    const { container, getByRole, getByTestId } = renderDesktopControls();
    const input = getByRole('textbox') as HTMLDivElement;
    input.textContent = 'keep draft text';
    fireEvent.focus(input);
    const sel = window.getSelection();
    const r = document.createRange();
    r.selectNodeContents(input);
    r.collapse(false);
    sel?.removeAllRanges();
    sel?.addRange(r);
    fireEvent.input(input);
    expect(input.textContent).toBe('keep draft text');

    const micBtn = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLElement;
    expect(micBtn.getAttribute('data-voice-intent')).toBe('inline');
    fireEvent.click(micBtn);
    await waitFor(() => expect(voiceStartSpy).toHaveBeenCalledTimes(1));

    const select = getByTestId('desktop-voice-engine-select') as HTMLSelectElement;
    voiceStopSpy.mockClear();
    voiceStartSpy.mockClear();
    selectPrimarySpy.mockClear();

    fireEvent.input(select, { target: { value: 'remote:env-default' } });
    fireEvent.change(select, { target: { value: 'remote:env-default' } });

    await waitFor(() => {
      expect(selectPrimarySpy).toHaveBeenCalledTimes(1);
      expect(selectPrimarySpy).toHaveBeenCalledWith('env-default');
      expect(voiceStopSpy).toHaveBeenCalledWith({ abort: false });
      expect(voiceStartSpy).toHaveBeenCalledTimes(1);
    });
    expect(input.textContent).toBe('keep draft text');
  });

  it('restarts exactly once with the final engine when switching twice while stopListening is pending and keeps trailing text', async () => {
    mockVoiceState.providers = [
      {
        deviceId: 'prov-a',
        displayName: 'Provider A',
        model: 'whisper-1',
        modelLabel: 'Whisper',
        ready: true,
        busy: false,
        shareScope: 'server',
        providerKind: 'http_asr',
        isOwnDevice: false,
      },
      {
        deviceId: 'prov-b',
        displayName: 'Provider B',
        model: 'whisper-1',
        modelLabel: 'Whisper',
        ready: true,
        busy: false,
        shareScope: 'server',
        providerKind: 'http_asr',
        isOwnDevice: false,
      },
    ];
    let resolveDeferredStop!: () => void;
    voiceStopSpy.mockImplementation(() => new Promise<void>((res) => {
      resolveDeferredStop = res;
    }));

    const { container, getByRole, getByTestId } = renderDesktopControls();
    const input = getByRole('textbox') as HTMLDivElement;
    input.textContent = 'draft: ';
    fireEvent.focus(input);
    const sel = window.getSelection();
    const r = document.createRange();
    r.selectNodeContents(input);
    r.collapse(false);
    sel?.removeAllRanges();
    sel?.addRange(r);
    fireEvent.input(input);

    const micBtn = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLElement;
    fireEvent.click(micBtn);
    await waitFor(() => expect(voiceStartSpy).toHaveBeenCalledTimes(1));

    const select = getByTestId('desktop-voice-engine-select') as HTMLSelectElement;
    voiceStopSpy.mockClear();
    voiceStartSpy.mockClear();
    selectPrimarySpy.mockClear();

    // Switch rapidly A -> B while stopListening is still pending.
    fireEvent.change(select, { target: { value: 'remote:prov-a' } });
    fireEvent.change(select, { target: { value: 'remote:prov-b' } });

    expect(voiceStopSpy).toHaveBeenCalledTimes(1);
    expect(voiceStopSpy).toHaveBeenCalledWith({ abort: false });
    expect(voiceStartSpy).not.toHaveBeenCalled();

    // Deliver trailing result from the old engine before stop completes.
    lastVoiceOnResult?.('trailing words', true);
    expect(input.textContent).toContain('draft: ');
    expect(input.textContent).toContain('trailing words');

    resolveDeferredStop();
    await waitFor(() => expect(voiceStartSpy).toHaveBeenCalledTimes(1));
    expect(voiceStopSpy).toHaveBeenCalledTimes(1);
    expect(selectPrimarySpy).toHaveBeenLastCalledWith('prov-b');
    expect(select.value).toBe('remote:prov-b');
    expect(input.textContent).toContain('draft: ');
    expect(input.textContent).toContain('trailing words');
  });
});
