/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const speechApi = vi.hoisted(() => ({
  available: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  addListener: vi.fn(),
  prewarm: vi.fn(),
  releaseAudioSession: vi.fn(),
}));

const remoteState = vi.hoisted(() => ({
  primaryDeviceId: 'remote-dev-1' as string | null,
  providers: [
    {
      deviceId: 'remote-dev-1',
      name: 'Official ASR',
      online: true,
      enabled: true,
      isDefault: true,
    },
  ],
}));

const probeRemoteMicPermissionMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock('@capacitor-community/speech-recognition', () => ({
  SpeechRecognition: speechApi,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => 'ios',
    isPluginAvailable: (name: string) => name === 'StreamingSpeech',
  },
  registerPlugin: () => speechApi,
}));

vi.mock('../src/remote-voice-client.js', async () => {
  const actual = await vi.importActual<typeof import('../src/remote-voice-client.js')>('../src/remote-voice-client.js');
  return {
    ...actual,
    getRemoteVoiceState: () => ({
      primaryDeviceId: remoteState.primaryDeviceId,
      canManageServerSharing: false,
      canShareOwnProviderToServer: false,
      providers: remoteState.providers,
      fetchedAt: Date.now(),
      loading: false,
      fallbackNotice: null,
    }),
    hasOnlinePrimaryRemoteProvider: () => (
      remoteState.primaryDeviceId !== null
      && remoteState.providers.some((p) => p.deviceId === remoteState.primaryDeviceId && p.online)
    ),
    probeRemoteMicPermission: probeRemoteMicPermissionMock,
    isRemoteMicPermissionKnownGranted: () => true,
    canPrimeRemoteMicWithoutPrompt: () => true,
    hasExpiredRemoteMicPermissionCache: () => false,
  };
});

import * as VoiceInput from '../src/components/VoiceInput.js';

describe('VoiceInput.prewarm remote voice guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    };
    localStorage.setItem('imcodes_voice_engine', 'builtin');
    speechApi.available.mockResolvedValue({ available: true });
    speechApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
    speechApi.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
    speechApi.prewarm.mockResolvedValue(undefined);
    speechApi.releaseAudioSession.mockResolvedValue(undefined);
    speechApi.addListener.mockResolvedValue({ remove: vi.fn() });
    probeRemoteMicPermissionMock.mockResolvedValue(true);
    remoteState.primaryDeviceId = 'remote-dev-1';
    remoteState.providers = [{
      deviceId: 'remote-dev-1',
      name: 'Official ASR',
      online: true,
      enabled: true,
      isDefault: true,
    }];
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('skips local StreamingSpeech.prewarm() while remote voice is primary and still probes remote mic permission', async () => {
    await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });

    expect(probeRemoteMicPermissionMock).toHaveBeenCalledTimes(1);
    expect(speechApi.prewarm).not.toHaveBeenCalled();
    expect(speechApi.available).not.toHaveBeenCalled();
  });

  it('also skips local StreamingSpeech.prewarm() when remote voice is primary but temporarily offline', async () => {
    remoteState.providers = [{
      deviceId: 'remote-dev-1',
      name: 'Official ASR',
      online: false,
      enabled: true,
      isDefault: true,
    }];

    await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });

    expect(probeRemoteMicPermissionMock).toHaveBeenCalledTimes(1);
    expect(speechApi.prewarm).not.toHaveBeenCalled();
    expect(speechApi.available).not.toHaveBeenCalled();
  });

  it('still probes remote mic permission and skips local prewarm when remote provider is offline and StreamingSpeech is unavailable', async () => {
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: () => false,
    };
    remoteState.providers = [{
      deviceId: 'remote-dev-1',
      name: 'Official ASR',
      online: false,
      enabled: true,
      isDefault: true,
    }];

    await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });

    expect(probeRemoteMicPermissionMock).toHaveBeenCalledTimes(1);
    expect(speechApi.prewarm).not.toHaveBeenCalled();
    expect(speechApi.available).not.toHaveBeenCalled();
  });

  it('resumes local StreamingSpeech.prewarm() after switching back from remote to local builtin engine', async () => {
    await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
    expect(speechApi.prewarm).not.toHaveBeenCalled();

    remoteState.primaryDeviceId = null;
    await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
    expect(speechApi.prewarm).toHaveBeenCalledTimes(1);
  });
});
