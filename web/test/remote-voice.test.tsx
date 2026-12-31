/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { RemoteVoiceProvidersSnapshot } from '@shared/remote-voice.js';
import { AUTH_IDENTITY_ERRORS } from '@shared/auth-identity.js';

const { streamingBridge, platformBridge, apiMocks } = vi.hoisted(() => {
  const make = () => ({
    available: vi.fn(),
    checkPermissions: vi.fn(),
    requestPermissions: vi.fn(),
    prewarm: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    addListener: vi.fn(),
    listeners: {} as Record<string, (data: unknown) => void>,
  });
  return {
    streamingBridge: make(),
    platformBridge: make(),
    apiMocks: {
      fetchRemoteVoiceWsTicket: vi.fn<(opts?: { signal?: AbortSignal }) => Promise<{ ticket: string }>>(),
      fetchRemoteVoiceProviders: vi.fn<(opts?: { signal?: AbortSignal }) => Promise<RemoteVoiceProvidersSnapshot>>(),
      savePrimaryRemoteVoiceProvider: vi.fn<(id: string | null) => Promise<{ ok: boolean; primaryDeviceId: string | null }>>(),
      saveRemoteVoiceProviderNickname: vi.fn<(id: string, nick: string | null) => Promise<{ ok: boolean; deviceId: string; nickname: string | null }>>(),
      setServerSharedRemoteVoiceProvider: vi.fn<(id: string, shared: boolean) => Promise<{ ok: boolean; deviceId: string; shared: boolean; nickname: string | null }>>(),
      fetchServerAsrServices: vi.fn<() => Promise<{ services: any[]; envDefault: any; encryptionAvailable: boolean }>>(),
      createServerAsrService: vi.fn<(input: any) => Promise<any>>(),
      updateServerAsrService: vi.fn<(id: string, input: any) => Promise<any>>(),
      deleteServerAsrService: vi.fn<(id: string) => Promise<any>>(),
      getApiBaseUrl: vi.fn(() => 'https://relay.example'),
    },
  };
});

vi.mock('@capacitor/core', () => ({ registerPlugin: () => streamingBridge }));
vi.mock('@capgo/capacitor-speech-recognition', () => ({ SpeechRecognition: platformBridge }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' } }),
}));
vi.mock('../src/screen-awake.js', () => ({
  holdScreenAwake: () => () => {},
}));
vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    ...apiMocks,
  };
});

import * as VoiceInput from '../src/components/VoiceInput.js';
import { ApiError, configure as configureApi, configureExpectedUserId } from '../src/api.js';
import { VoiceOverlay } from '../src/components/VoiceOverlay.js';
import { SessionControls } from '../src/components/SessionControls.js';
import { SharedVoiceSection } from '../src/components/SharedVoiceSection.js';
import {
  resetVoiceHotwordsScopeForTesting,
  setActiveVoiceHotwordProject,
  setProjectVoiceHotwordsRaw,
  setShareHotwordsWithOthers,
  setVoiceHotwordsAuthScope,
} from '../src/voice-hotwords.js';
import {
  RemoteVoiceProviderController,
  setLocalPcAppRemoteDeviceIdForTesting,
} from '../src/remote-voice-provider.js';
import {
  StreamingPcmResampler,
  awaitPendingRemoteNativeMicRelease,
  cancelRemoteVoiceCapturePrime,
  clearPendingRemoteNativeMicRelease,
  decodeBase64ToInt16Pcm,
  drainRemoteVoiceCapturePrimePcm,
  downsampleFloat32ToInt16Le,
  encodeInt16PcmToBase64,
  finishRemoteVoiceCapturePrime,
  getActiveRemoteVoiceCapturePrimeOwnerToken,
  getRemoteVoiceState,
  hasOnlinePrimaryRemoteProvider,
  isPrimaryRemoteProviderInCooldown,
  isPrimaryRemoteProviderPendingRecovery,
  REMOTE_VOICE_CLIENT_PRE_READY_TIMEOUT_MS,
  REMOTE_VOICE_CLIENT_READY_TIMEOUT_MS,
  REMOTE_VOICE_FRESHNESS_TIMEOUT_MS,
  REMOTE_MIC_RESOLVE_TIMEOUT_MS,
  REMOTE_MIC_STARTUP_WATCHDOG_MS,
  REMOTE_MIC_UNMATCHED_CACHE_TTL_MS,
  REMOTE_VOICE_OFFLINE_COOLDOWN_MS,
  REMOTE_VOICE_STALE_CACHE_CHECK_TIMEOUT_MS,
  acquireRemoteMicStream,
  formatMicCaptureErrorReason,
  hasGrantedWebAudioCapture,
  hasRemoteVoiceCapturePrime,
  invalidateRemoteMicDeviceCache,
  isNativeRawPcmPermissionKnownGranted,
  isPendingRemoteNativeMicRelease,
  isRemoteMicPermissionKnownGranted,
  isWebMicPermissionKnownGranted,
  markNativeRawPcmPermissionKnownGranted,
  markWebMicPermissionKnownGranted,
  matchPcAppMicDeviceId,
  primeRemoteVoiceCapture,
  probeRemoteMicPermission,
  refreshRemoteVoiceProviders,
  resetRemoteVoiceClientForTesting,
  resolvePcAppPhysicalFallbackDeviceId,
  resolveRemoteVoiceRoute,
  selectPreferredBuiltInMicDeviceId,
  selectPrimaryRemoteVoiceProvider,
  startRemoteVoiceSession,
  syncRemoteVoiceClientIdentity,
  type ActiveRemoteVoiceSessionHandle,
} from '../src/remote-voice-client.js';
import { getNativeRawPcmCapture } from '../src/voice-recognition-backend.js';
import { createRemoteVoiceOpusEncoder } from '../src/remote-voice-opus.js';
import type { PcAppRemoteVoiceEvent, PcAppRemoteVoiceProviderInfo } from '../src/native-platform.js';

import { FakeWebSocket } from './helpers/remote-voice-websocket.js';

beforeAll(async () => {
  // Warm up lazy libopus-wasm initialization under real timers so fake-timer
  // remote voice tests do not race cold WASM compilation before WS creation.
  const encoder = await createRemoteVoiceOpusEncoder();
  encoder?.free();
});

function resetBridge(b: typeof streamingBridge) {
  b.listeners = {};
  b.available.mockReset().mockResolvedValue({ available: true });
  b.checkPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
  b.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
  b.prewarm.mockReset().mockResolvedValue(undefined);
  b.start.mockReset().mockImplementation(async () => {
    b.listeners.listeningState?.({ status: 'started' });
  });
  b.stop.mockReset().mockImplementation(async () => {
    b.listeners.listeningState?.({ status: 'stopped' });
  });
  b.addListener.mockReset().mockImplementation(async (name: string, fn: (data: unknown) => void) => {
    b.listeners[name] = fn;
    return { remove: vi.fn(async () => {}) };
  });
}

function setupFakeWebAudio(options: { sampleRate?: number; throwOnOptions?: boolean } = {}) {
  const stopTrack = vi.fn();
  const fakeStream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
  const getUserMedia = vi.fn(async () => fakeStream);
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia },
    maxTouchPoints: 0,
    language: 'en-US',
    languages: ['en-US'],
  });

  const closeCtx = vi.fn(async () => {});
  const contextCtorArgs: unknown[] = [];
  const scriptProcessorBufferSizes: number[] = [];
  let processCb: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null = null;
  class FakeAudioContext {
    sampleRate = options.sampleRate ?? 48_000;
    state = 'running';
    destination = {};
    close = closeCtx;
    constructor(opts?: AudioContextOptions) {
      contextCtorArgs.push(opts);
      if (options.throwOnOptions && opts !== undefined) {
        throw new Error('sampleRate option unsupported');
      }
      if (opts?.sampleRate && options.sampleRate === undefined) {
        this.sampleRate = opts.sampleRate;
      }
    }
    createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
    createScriptProcessor = (bufferSize = 2048) => {
      scriptProcessorBufferSizes.push(bufferSize);
      const node = {
        connect: vi.fn(),
        disconnect: vi.fn(),
        set onaudioprocess(fn: typeof processCb) { processCb = fn; },
        get onaudioprocess() { return processCb; },
      };
      return node;
    };
    createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
  }
  vi.stubGlobal('AudioContext', FakeAudioContext);
  return {
    getUserMedia,
    stopTrack,
    closeCtx,
    contextCtorArgs,
    scriptProcessorBufferSizes,
    emitSamples: (samples: Float32Array) => {
      processCb?.({ inputBuffer: { getChannelData: () => samples } });
    },
  };
}

describe('Phase 2 Shared Remote Voice Recognition', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (globalThis as Record<string, unknown>).__IMCODES_PC_APP__;
    FakeWebSocket.instances = [];
    setLocalPcAppRemoteDeviceIdForTesting(null);
    resetRemoteVoiceClientForTesting();
    resetBridge(streamingBridge);
    resetBridge(platformBridge);
    apiMocks.fetchRemoteVoiceWsTicket.mockReset().mockResolvedValue({ ticket: 'tkt-1' });
    apiMocks.fetchServerAsrServices.mockReset().mockResolvedValue({
      services: [],
      envDefault: null,
      encryptionAvailable: true,
    });
    apiMocks.createServerAsrService.mockReset();
    apiMocks.updateServerAsrService.mockReset();
    apiMocks.deleteServerAsrService.mockReset();
    apiMocks.fetchRemoteVoiceProviders.mockReset().mockResolvedValue({
      primaryDeviceId: null,
      canManageServerSharing: false,
      providers: [],
    });
    apiMocks.savePrimaryRemoteVoiceProvider.mockReset().mockImplementation(async (id) => ({
      ok: true,
      primaryDeviceId: id,
    }));
    apiMocks.saveRemoteVoiceProviderNickname.mockReset().mockImplementation(async (deviceId, nickname) => ({
      ok: true,
      deviceId,
      nickname,
    }));
    apiMocks.setServerSharedRemoteVoiceProvider.mockReset().mockImplementation(async (deviceId, shared) => ({
      ok: true,
      deviceId,
      shared,
      nickname: null,
    }));
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
    try { localStorage.clear(); } catch { /* ignore */ }
  });

  afterEach(async () => {
    cleanup();
    await VoiceInput.stopListening({ abort: true });
    setLocalPcAppRemoteDeviceIdForTesting(null);
    resetRemoteVoiceClientForTesting();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('PC App provider registers minimal metadata only when Qwen3 model is ready, unregisters on null, and relays PCM sessions', async () => {
    let ipcListener: ((ev: PcAppRemoteVoiceEvent) => void) | null = null;
    let currentInfo: PcAppRemoteVoiceProviderInfo | null = null;
    const startRemoteSessionMock = vi.fn(async () => ({ ok: true }));
    const pushRemotePcmMock = vi.fn(async () => ({ ok: true }));
    const stopRemoteSessionMock = vi.fn(async () => ({ ok: true }));

    const controller = new RemoteVoiceProviderController({
      isSupported: () => true,
      getWsBaseUrl: () => 'https://relay.example',
      fetchTicket: async () => ({ ticket: 'prov-tkt' }),
      getBridge: () => ({
        voice: {
          getRemoteProviderInfo: async () => currentInfo,
          startRemoteSession: startRemoteSessionMock,
          pushRemotePcm: pushRemotePcmMock,
          stopRemoteSession: stopRemoteSessionMock,
          subscribeRemoteEvents: (cb) => {
            ipcListener = cb;
            return () => { ipcListener = null; };
          },
        },
      }),
    });

    // Initially null (system speech / unready): must NOT open WS or register
    await controller.start();
    expect(FakeWebSocket.instances).toHaveLength(0);

    // Model becomes ready -> connects and sends ONLY opaque register fields
    currentInfo = {
      deviceId: 'dev-mac-1',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
      busy: false,
    };
    ipcListener?.({ type: 'provider.info', info: currentInfo });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe('wss://relay.example/api/ws/voice-relay?ticket=prov-tkt');
    ws.emitOpen();
    expect(JSON.parse(ws.sent[0]!)).toEqual({
      type: 'voice.provider.register',
      deviceId: 'dev-mac-1',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
      busy: false,
    });

    // Updating provider.info with resolved machine deviceName, hostname, and localServerId re-sends them in register frame
    ipcListener?.({
      type: 'provider.info',
      info: {
        deviceId: 'dev-mac-1',
        deviceName: 'DEV’s MacBook Pro (1118)',
        hostname: 'm3-macbook',
        localServerId: 'srv-m3-host',
        model: 'qwen3-1.7b',
        modelLabel: 'Qwen3-ASR 1.7B',
        ready: true,
        busy: false,
      },
    });
    expect(JSON.parse(ws.sent[1]!)).toEqual({
      type: 'voice.provider.register',
      deviceId: 'dev-mac-1',
      deviceName: 'DEV’s MacBook Pro (1118)',
      hostname: 'm3-macbook',
      localServerId: 'srv-m3-host',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
      busy: false,
    });

    // Handles remote start/audio/stop and forwards ready/result/end without logging transcript
    const logSpy = vi.spyOn(console, 'log');
    ws.emitMessage({ type: 'voice.session.start', sessionId: 's1', locale: 'zh-Hans', sampleRate: 16000 });
    await waitFor(() => expect(startRemoteSessionMock).toHaveBeenCalledWith({ sessionId: 's1', locale: 'zh-Hans' }));
    ipcListener?.({ type: 'voice.session.ready', sessionId: 's1' });
    ws.emitMessage({ type: 'voice.session.audio', sessionId: 's1', pcmBase64: 'AAAA' });
    await waitFor(() => expect(pushRemotePcmMock).toHaveBeenCalledWith({ sessionId: 's1', pcmBase64: 'AAAA' }));
    ipcListener?.({ type: 'voice.session.result', sessionId: 's1', text: '绝密语音文本', isFinal: true });
    ws.emitMessage({ type: 'voice.session.stop', sessionId: 's1' });
    await waitFor(() => expect(stopRemoteSessionMock).toHaveBeenCalledWith({ sessionId: 's1', abort: false }));
    ipcListener?.({ type: 'voice.session.end', sessionId: 's1' });

    const rawAfterRegister = ws.sent.slice(2).map((s) => JSON.parse(s));
    const opusRegisters = rawAfterRegister.filter((frame) => frame.type === 'voice.provider.register');
    for (const frame of opusRegisters) {
      expect(frame).toMatchObject({ deviceId: 'dev-mac-1', supportedCodecs: ['opus', 'pcm16'] });
    }
    const sentFrames = rawAfterRegister.filter((frame) => frame.type !== 'voice.provider.register');
    expect(sentFrames).toEqual([
      { type: 'voice.session.ready', sessionId: 's1' },
      { type: 'voice.session.result', sessionId: 's1', text: '绝密语音文本', isFinal: true },
      { type: 'voice.session.end', sessionId: 's1' },
    ]);
    expect(logSpy).not.toHaveBeenCalled();

    // Switching back to system (provider.info: null) closes WS cleanly
    ipcListener?.({ type: 'provider.info', info: null });
    expect(ws.closedWith).not.toBeNull();
    controller.stop();
  });

  it('aborts orphaned main-process remote session on fresh start when provider reports busy with no active renderer session', async () => {
    let busyState = true;
    const stopRemoteSessionMock = vi.fn(async ({ sessionId, abort }: { sessionId: string; abort?: boolean }) => {
      if (sessionId === '*' && abort) {
        busyState = false;
      }
      return { ok: true };
    });

    const controller = new RemoteVoiceProviderController({
      isSupported: () => true,
      getWsBaseUrl: () => 'https://relay.example',
      fetchTicket: async () => ({ ticket: 'prov-tkt-recover' }),
      getBridge: () => ({
        voice: {
          getRemoteProviderInfo: async () => ({
            deviceId: 'dev-mac-orphan',
            model: 'qwen3-1.7b',
            modelLabel: 'Qwen3-ASR 1.7B',
            ready: true,
            busy: busyState,
          }),
          stopRemoteSession: stopRemoteSessionMock,
          subscribeRemoteEvents: () => () => {},
        },
      }),
    });

    await controller.start();
    expect(stopRemoteSessionMock).toHaveBeenCalledWith({ sessionId: '*', abort: true });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    expect(JSON.parse(ws.sent[0]!)).toEqual({
      type: 'voice.provider.register',
      deviceId: 'dev-mac-orphan',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
      busy: false,
    });
    controller.stop();
  });

  it('downsamples 48kHz audio cleanly to 16kHz Int16LE and routes remote -> failback -> auto-switchback when primary returns online', async () => {
    const downsampled = downsampleFloat32ToInt16Le(new Float32Array(480).fill(0.5), 48_000, 16_000);
    expect(downsampled).toHaveLength(160);
    expect(downsampled[0]).toBeGreaterThan(16_000);

    VoiceInput.setVoiceRecognitionEngine('builtin');
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    const audio = setupFakeWebAudio();

    // Step 1: Primary device is configured but currently OFFLINE -> fails back transparently to local 'builtin' WITHOUT clearing primaryDeviceId
    resetRemoteVoiceClientForTesting({ primaryDeviceId: 'dev-mac-1', providers: [], fetchedAt: 0 });
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: 'dev-mac-1',
      canManageServerSharing: false,
      providers: [],
    });

    const results: Array<{ text: string; isFinal: boolean }> = [];
    const okFallback = await VoiceInput.startListening((t, f) => results.push({ text: t, isFinal: f }));
    expect(okFallback).toBe(true);
    expect(streamingBridge.start).toHaveBeenCalledTimes(1);
    expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-mac-1');
    expect(getRemoteVoiceState().fallbackNotice).toBe('provider_offline');
    await VoiceInput.stopListening();

    // Step 2: Primary device comes BACK ONLINE -> next startListening() automatically switches back to remote provider!
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: 'dev-mac-1',
      canManageServerSharing: false,
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'K · Qwen3-ASR 1.7B',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });

    const levels: number[] = [];
    VoiceInput.onAudioLevel((l) => levels.push(l));

    const startPromise = VoiceInput.startListening((t, f) => results.push({ text: t, isFinal: f }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const clientWs = FakeWebSocket.instances[0]!;
    clientWs.emitOpen();
    const startFrame = JSON.parse(clientWs.sent[0]!) as Record<string, unknown>;
    expect(startFrame).toMatchObject({
      type: 'voice.session.start',
      targetDeviceId: 'dev-mac-1',
      sampleRate: 16_000,
    });
    expect(Object.keys(startFrame).sort()).toEqual(['locale', 'sampleRate', 'sessionId', 'supportedCodecs', 'targetDeviceId', 'type']);
    expect(startFrame.supportedCodecs).toEqual(['opus', 'pcm16']);

    clientWs.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
    expect(await startPromise).toBe(true);
    expect(streamingBridge.start).toHaveBeenCalledTimes(1); // local was NOT called!
    expect(getRemoteVoiceState().fallbackNotice).toBeNull();

    // Emit >= 3200 downsampled samples (~9600+ input @ 48kHz) -> sends PCM frame + drives level meter
    audio.emitSamples(new Float32Array(12_000).fill(0.25));
    expect(levels.length).toBeGreaterThan(0);
    expect(clientWs.sent.some((raw) => JSON.parse(raw).type === 'voice.session.audio')).toBe(true);

    clientWs.emitMessage({ type: 'voice.session.result', sessionId: startFrame.sessionId, text: '远程识别成功', isFinal: false });
    clientWs.emitMessage({ type: 'voice.session.result', sessionId: startFrame.sessionId, text: 'language None<asr_text>', isFinal: false });
    clientWs.emitMessage({ type: 'voice.session.result', sessionId: startFrame.sessionId, text: 'language Chinese<asr_text>继续追加', isFinal: false });
    expect(results).toEqual([
      { text: '远程识别成功', isFinal: false },
      { text: '继续追加', isFinal: false },
    ]);

    const stopP = VoiceInput.stopListening();
    await waitFor(() => expect(clientWs.sent.some((raw) => JSON.parse(raw).type === 'voice.session.stop')).toBe(true));
    clientWs.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
    await stopP;
    expect(audio.stopTrack).toHaveBeenCalled();
    expect(audio.closeCtx).toHaveBeenCalled();
  });

  it('defaults iOS remote-voice fallback to Apple built-in SpeechRecognition without prewarming or starting StreamingSpeech', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    setupFakeWebAudio();
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'K · Qwen3-ASR 1.7B',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
      fetchedAt: Date.now(),
    });
    apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(new Error('provider_offline'));

    const view = render(<VoiceOverlay open initialText="" onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    await waitFor(() => expect(platformBridge.start).toHaveBeenCalledTimes(1));
    expect(VoiceInput.getVoiceRecognitionEngine()).toBe('system');
    expect(streamingBridge.prewarm).not.toHaveBeenCalled();
    expect(streamingBridge.start).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByTestId('voice-overlay-service-badge').textContent).toBe('voice.engine_apple (voice.service_fallback_tag)');
    });
    fireEvent.click(screen.getByLabelText('common.close'));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
    view.unmount();
  });

  it('skips remote self-loop on host PC and cancels cleanly without fallback when aborted mid-connect', async () => {
    VoiceInput.setVoiceRecognitionEngine('builtin');
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });

    // Self-loop guard: local PC device matches primaryDeviceId -> uses local directly, zero WS opened
    setLocalPcAppRemoteDeviceIdForTesting('dev-self');
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-self',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-self',
          displayName: 'K · Qwen3-ASR 1.7B',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    expect(await VoiceInput.startListening(vi.fn())).toBe(true);
    expect(streamingBridge.start).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(0);
    await VoiceInput.stopListening();

    // Clean cancellation during 1.5s connect/ready window: NO local fallback!
    setLocalPcAppRemoteDeviceIdForTesting(null);
    const audio = setupFakeWebAudio();
    const abortCtrl = new AbortController();
    const sessionPromise = startRemoteVoiceSession({
      targetDeviceId: 'dev-remote',
      onResult: vi.fn(),
      signal: abortCtrl.signal,
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    abortCtrl.abort();
    const outcome = await sessionPromise;
    expect(outcome).toEqual({ ok: false, cancelled: true, reason: 'cancelled' });
    expect(audio.stopTrack).toHaveBeenCalled();
    expect(audio.closeCtx).toHaveBeenCalled();

    // Audio track cleanup causal test 1: getUserMedia succeeds, ws-ticket fails -> track MUST stop
    const stopTrackTicketFail = vi.fn();
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrackTicketFail }] }) as unknown as MediaStream),
      },
      maxTouchPoints: 0,
      language: 'en-US',
      languages: ['en-US'],
    });
    const ticketFailRes = await startRemoteVoiceSession({
      targetDeviceId: 'dev-remote',
      onResult: vi.fn(),
      fetchTicket: async () => { throw new Error('ticket_network_error'); },
    });
    expect(ticketFailRes).toEqual({ ok: false, cancelled: false, reason: 'ticket_network_error' });
    expect(stopTrackTicketFail).toHaveBeenCalledTimes(1);

    // Audio track cleanup causal test 2: ws-ticket rejects BEFORE slow getUserMedia resolves -> track STILL stops
    const stopTrackDelayedMic = vi.fn();
    let resolveDelayedMic!: (stream: MediaStream) => void;
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(() => new Promise<MediaStream>((res) => { resolveDelayedMic = res; })),
      },
      maxTouchPoints: 0,
      language: 'en-US',
      languages: ['en-US'],
    });
    const delayedResPromise = startRemoteVoiceSession({
      targetDeviceId: 'dev-remote',
      onResult: vi.fn(),
      fetchTicket: async () => { throw new Error('ticket_fast_fail'); },
    });
    const delayedRes = await delayedResPromise;
    expect(delayedRes).toEqual({ ok: false, cancelled: false, reason: 'ticket_fast_fail' });
    resolveDelayedMic({ getTracks: () => [{ stop: stopTrackDelayedMic }] } as unknown as MediaStream);
    await waitFor(() => expect(stopTrackDelayedMic).toHaveBeenCalledTimes(1));
  });

  it('VoiceOverlay renders unified selector with visible model names, switches to remote preserving local preference, and shows fallback banner', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: null,
      canManageServerSharing: false,
      providers: [
        {
          deviceId: 'dev-17b',
          displayName: '客厅主机',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
          customNickname: '客厅主机',
        },
      ],
    });

    render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('客厅主机 (Qwen3-ASR 1.7B)')).toBeTruthy());

    const select = screen.getByLabelText('voice.engine_label') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'remote:dev-17b' } });

    await waitFor(() => {
      expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-17b');
      expect(apiMocks.savePrimaryRemoteVoiceProvider).not.toHaveBeenCalled();
      expect(VoiceInput.getVoiceRecognitionEngine()).toBe('system'); // Default Apple preference preserved!
    });

    // Offline fallback notice displays cleanly
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-17b',
      providers: [],
      fallbackNotice: 'provider_offline',
    });
    await waitFor(() => expect(screen.getByTestId('voice-remote-fallback-notice')).toBeTruthy());

    // Explicit 'builtin' preference is also preserved when switching back to remote
    fireEvent.change(select, { target: { value: 'builtin' } });
    fireEvent.change(select, { target: { value: 'remote:dev-17b' } });
    await waitFor(() => expect(VoiceInput.getVoiceRecognitionEngine()).toBe('builtin'));
  });

  it('SharedVoiceSection renders modelLabel badges, hides admin toggle for non-admins, and lets desktop PC App users edit nicknames & toggle server sharing', async () => {
    vi.stubGlobal('__IMCODES_PC_APP__', { isElectron: true });
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: 'dev-own',
      canManageServerSharing: false,
      providers: [
        {
          deviceId: 'dev-own',
          deviceName: 'DEV’s MacBook Pro (1118)',
          displayName: 'My Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
          customNickname: 'My Studio',
        },
        {
          deviceId: 'dev-shared',
          displayName: 'Desktop · Qwen3-ASR 0.6B',
          model: 'qwen3-0.6b',
          modelLabel: 'Qwen3-ASR 0.6B',
          ready: true,
          busy: false,
          shareScope: 'server',
          isOwnDevice: false,
        },
      ],
    });

    const view = render(<SharedVoiceSection />);
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-model-dev-own').textContent).toBe('Qwen3-ASR 1.7B'));
    expect(screen.getByTestId('settings-shared-voice-device-dev-own').textContent).toBe('DEV’s MacBook Pro (1118)');
    expect(screen.getByTestId('settings-shared-voice-model-dev-shared').textContent).toBe('Qwen3-ASR 0.6B');
    expect(screen.queryByTestId('settings-shared-voice-device-dev-shared')).toBeNull();
    // Non-admin does NOT see relay-server-wide sharing toggle
    expect(screen.queryByTestId('settings-shared-voice-server-toggle-dev-own')).toBeNull();
    view.unmount();

    // Sequential unbounded refreshRemoteVoiceProviders() calls must not get stuck on stale _inFlightRefresh
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
      primaryDeviceId: 'dev-seq-1',
      canManageServerSharing: false,
      providers: [],
    });
    await refreshRemoteVoiceProviders();
    expect(getRemoteVoiceState().providers).toEqual([]);

    apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
      primaryDeviceId: 'dev-seq-1',
      canManageServerSharing: false,
      providers: [
        {
          deviceId: 'dev-seq-1',
          displayName: 'K · Qwen3-ASR 1.7B',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    await refreshRemoteVoiceProviders();
    expect(getRemoteVoiceState().providers).toHaveLength(1);

    // Active non-admin sees and can toggle server-wide sharing for own PC device while admin ASR panel stays hidden
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: 'dev-nonadmin',
      canManageServerSharing: false,
      canShareOwnProviderToServer: true,
      providers: [
        {
          deviceId: 'dev-nonadmin',
          displayName: 'Bob · Qwen3-ASR 1.7B',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
          customNickname: null,
        },
      ],
    });
    const nonAdminView = render(<SharedVoiceSection />);
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-server-toggle-dev-nonadmin')).toBeTruthy());
    expect(screen.queryByTestId('settings-shared-voice-asr-section')).toBeNull();
    expect(apiMocks.fetchServerAsrServices).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('settings-shared-voice-server-toggle-dev-nonadmin'));
    await waitFor(() => expect(apiMocks.setServerSharedRemoteVoiceProvider).toHaveBeenCalledWith('dev-nonadmin', true, undefined));
    nonAdminView.unmount();

    // Legacy server snapshot omitting canShareOwnProviderToServer falls back cleanly to canManageServerSharing
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
      primaryDeviceId: 'dev-legacy-user',
      canManageServerSharing: false,
      providers: [
        {
          deviceId: 'dev-legacy-user',
          displayName: 'Legacy · Qwen3-ASR 1.7B',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    const legacyNonAdminView = render(<SharedVoiceSection />);
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-model-dev-legacy-user')).toBeTruthy());
    expect(getRemoteVoiceState().canShareOwnProviderToServer).toBe(false);
    expect(screen.queryByTestId('settings-shared-voice-server-toggle-dev-legacy-user')).toBeNull();
    legacyNonAdminView.unmount();

    // Admin sees toggle & can edit nickname and toggle server sharing (including when canShareOwnProviderToServer is omitted)
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: 'dev-own',
      canManageServerSharing: true,
      providers: [
        {
          deviceId: 'dev-own',
          displayName: 'K · Qwen3-ASR 1.7B',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
          customNickname: null,
        },
      ],
    });

    render(<SharedVoiceSection />);
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-server-toggle-dev-own')).toBeTruthy());

    fireEvent.click(screen.getByTestId('settings-shared-voice-edit-nick-dev-own'));
    const input = screen.getByTestId('settings-shared-voice-nick-input-dev-own') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'Lab Mac' } });
    fireEvent.click(screen.getByTestId('settings-shared-voice-save-nick-dev-own'));
    await waitFor(() => expect(apiMocks.saveRemoteVoiceProviderNickname).toHaveBeenCalledWith('dev-own', 'Lab Mac'));

    fireEvent.click(screen.getByTestId('settings-shared-voice-server-toggle-dev-own'));
    await waitFor(() => expect(apiMocks.setServerSharedRemoteVoiceProvider).toHaveBeenCalledWith('dev-own', true, undefined));
  });

  it('hides server-wide sharing toggle on mobile Capacitor (iOS/Android) and non-PC-App browsers while preserving provider selection and admin ASR section', async () => {
    const mobileSnapshot: RemoteVoiceProvidersSnapshot = {
      primaryDeviceId: null,
      canManageServerSharing: false,
      canShareOwnProviderToServer: true,
      providers: [
        {
          deviceId: 'dev-own-mac',
          displayName: 'Studio Mac · Qwen3-ASR 1.7B',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
          customNickname: 'Studio Mac',
        },
      ],
    };

    // 1. iOS Capacitor app (no __IMCODES_PC_APP__): toggle hidden, badges visible, primary selection works
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'ios' });
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(mobileSnapshot);
    const iosView = render(<SharedVoiceSection />);
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-model-dev-own-mac').textContent).toBe('Qwen3-ASR 1.7B'));
    expect(screen.getByTestId('settings-shared-voice-scope-dev-own-mac').textContent).toBe('settings.shared_voice_scope_account');
    expect(screen.queryByTestId('settings-shared-voice-server-toggle-dev-own-mac')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-shared-voice-select-dev-own-mac'));
    await waitFor(() => expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-own-mac'));
    expect(apiMocks.savePrimaryRemoteVoiceProvider).not.toHaveBeenCalled();
    iosView.unmount();

    // 2. Android Capacitor app even with admin account & canShareOwnProviderToServer=true: toggle still hidden, admin ASR section preserved
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'android' });
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      ...mobileSnapshot,
      canManageServerSharing: true,
      canShareOwnProviderToServer: true,
    });
    const androidAdminView = render(<SharedVoiceSection />);
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-asr-section')).toBeTruthy());
    expect(screen.queryByTestId('settings-shared-voice-server-toggle-dev-own-mac')).toBeNull();
    androidAdminView.unmount();

    // 3. Designed-for-iPad-on-Mac (native iOS on MacIntel, no __IMCODES_PC_APP__): toggle hidden
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      maxTouchPoints: 5,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'ios' });
    const ipadOnMacView = render(<SharedVoiceSection />);
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-model-dev-own-mac')).toBeTruthy());
    expect(screen.queryByTestId('settings-shared-voice-server-toggle-dev-own-mac')).toBeNull();
    ipadOnMacView.unmount();

    // 4. Non-PC-App web browser (no Capacitor, no __IMCODES_PC_APP__), even with legacy fallback omitted canShareOwnProviderToServer: toggle hidden
    vi.stubGlobal('Capacitor', undefined);
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: null,
      canManageServerSharing: true,
      providers: mobileSnapshot.providers,
    });
    const webBrowserView = render(<SharedVoiceSection />);
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-asr-section')).toBeTruthy());
    expect(screen.queryByTestId('settings-shared-voice-server-toggle-dev-own-mac')).toBeNull();
    webBrowserView.unmount();
  });

  it('hides Server ASR admin UI and makes zero admin calls for non-admins, and lets admins manage ASR services', async () => {
    // Non-admin view with http_asr provider in provider list
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: 'env-default',
      canManageServerSharing: false,
      providers: [
        {
          deviceId: 'env-default',
          displayName: 'OpenAI Whisper',
          model: 'whisper-1',
          modelLabel: 'whisper-1',
          ready: true,
          busy: false,
          shareScope: 'server',
          providerKind: 'http_asr',
          isOwnDevice: false,
        },
      ],
    });

    const nonAdminView = render(<SharedVoiceSection />);
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-model-env-default').textContent).toBe('whisper-1'));
    expect(screen.getByTestId('settings-shared-voice-scope-env-default').textContent).toBe('settings.shared_voice_scope_server');
    expect(screen.queryByTestId('settings-shared-voice-asr-section')).toBeNull();
    expect(apiMocks.fetchServerAsrServices).not.toHaveBeenCalled();
    nonAdminView.unmount();

    // Admin view loads /api/voice/server-asr-services, displays envDefault + services, and handles add/edit/toggle/delete
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: 'asr_1',
      canManageServerSharing: true,
      providers: [],
    });
    apiMocks.fetchServerAsrServices.mockResolvedValue({
      envDefault: {
        id: 'env-default',
        name: 'Env Whisper',
        baseUrl: 'https://api.openai.com/v1',
        hasApiKey: true,
        apiKeyMasked: 'sk-e...9999',
        model: 'whisper-1',
        enabled: true,
        source: 'env',
      },
      services: [
        {
          id: 'asr_1',
          name: 'Groq Whisper',
          baseUrl: 'https://api.groq.com/openai/v1',
          hasApiKey: true,
          apiKeyMasked: 'gsk-...1234',
          model: 'whisper-large-v3',
          enabled: true,
          source: 'admin',
        },
      ],
      encryptionAvailable: true,
    });
    apiMocks.createServerAsrService.mockResolvedValue({
      ok: true,
      service: {
        id: 'asr_2',
        name: 'Local Faster-Whisper',
        baseUrl: 'http://127.0.0.1:8000',
        hasApiKey: false,
        apiKeyMasked: null,
        model: 'large-v3',
        enabled: true,
        source: 'admin',
      },
      envDefault: null,
      services: [
        {
          id: 'asr_1',
          name: 'Groq Whisper',
          baseUrl: 'https://api.groq.com/openai/v1',
          hasApiKey: true,
          apiKeyMasked: 'gsk-...1234',
          model: 'whisper-large-v3',
          enabled: true,
          source: 'admin',
        },
        {
          id: 'asr_2',
          name: 'Local Faster-Whisper',
          baseUrl: 'http://127.0.0.1:8000',
          hasApiKey: false,
          apiKeyMasked: null,
          model: 'large-v3',
          enabled: true,
          source: 'admin',
        },
      ],
      encryptionAvailable: true,
    });
    apiMocks.updateServerAsrService.mockResolvedValue({
      ok: true,
      service: {
        id: 'asr_1',
        name: 'Groq Whisper Updated',
        baseUrl: 'https://api.groq.com/openai/v1',
        hasApiKey: false,
        apiKeyMasked: null,
        model: 'whisper-large-v3',
        enabled: false,
        source: 'admin',
      },
      envDefault: null,
      services: [
        {
          id: 'asr_2',
          name: 'Local Faster-Whisper',
          baseUrl: 'http://127.0.0.1:8000',
          hasApiKey: false,
          apiKeyMasked: null,
          model: 'large-v3',
          enabled: true,
          source: 'admin',
        },
      ],
      encryptionAvailable: true,
    });
    apiMocks.deleteServerAsrService.mockResolvedValue({
      ok: true,
      deletedId: 'asr_2',
      envDefault: null,
      services: [],
      encryptionAvailable: true,
    });

    render(<SharedVoiceSection />);
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-asr-item-env-default')).toBeTruthy());
    expect(screen.getByTestId('settings-shared-voice-asr-item-asr_1')).toBeTruthy();

    // Add service
    fireEvent.click(screen.getByTestId('settings-shared-voice-asr-add-btn'));
    fireEvent.input(screen.getByTestId('settings-shared-voice-asr-input-name'), { target: { value: 'Local Faster-Whisper' } });
    fireEvent.input(screen.getByTestId('settings-shared-voice-asr-input-base-url'), { target: { value: 'http://127.0.0.1:8000' } });
    fireEvent.input(screen.getByTestId('settings-shared-voice-asr-input-model'), { target: { value: 'large-v3' } });
    fireEvent.click(screen.getByTestId('settings-shared-voice-asr-save'));
    await waitFor(() => expect(apiMocks.createServerAsrService).toHaveBeenCalledWith({
      name: 'Local Faster-Whisper',
      baseUrl: 'http://127.0.0.1:8000',
      model: 'large-v3',
      enabled: true,
    }));

    // Edit service and clear saved key
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-asr-edit-asr_1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('settings-shared-voice-asr-edit-asr_1'));
    fireEvent.click(screen.getByTestId('settings-shared-voice-asr-clear-key'));
    fireEvent.click(screen.getByTestId('settings-shared-voice-asr-save'));
    await waitFor(() => expect(apiMocks.updateServerAsrService).toHaveBeenCalledWith('asr_1', expect.objectContaining({
      name: 'Groq Whisper',
      apiKey: '',
    })));

    // Delete remaining service
    await waitFor(() => expect(screen.getByTestId('settings-shared-voice-asr-delete-asr_2')).toBeTruthy());
    fireEvent.click(screen.getByTestId('settings-shared-voice-asr-delete-asr_2'));
    await waitFor(() => expect(apiMocks.deleteServerAsrService).toHaveBeenCalledWith('asr_2'));
  });

  it('waits longer than 5s stop drain for http_asr providers and delivers delayed final transcript', async () => {
    vi.useFakeTimers();
    try {
      const audio = setupFakeWebAudio();
      resetRemoteVoiceClientForTesting({ primaryDeviceId: 'asr_1', providers: [], fetchedAt: 0 });
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
        primaryDeviceId: 'asr_1',
        canManageServerSharing: false,
        providers: [
          {
            deviceId: 'asr_1',
            displayName: 'OpenAI Whisper',
            model: 'whisper-1',
            modelLabel: 'whisper-1',
            ready: true,
            busy: false,
            shareScope: 'server',
            providerKind: 'http_asr',
            isOwnDevice: false,
          },
        ],
      });

      const results: Array<{ text: string; isFinal: boolean }> = [];
      const startPromise = VoiceInput.startListening((t, f) => results.push({ text: t, isFinal: f }));
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(5);
      }
      expect(FakeWebSocket.instances).toHaveLength(1);
      const clientWs = FakeWebSocket.instances[0]!;
      clientWs.emitOpen();
      const startFrame = JSON.parse(clientWs.sent[0]!) as Record<string, unknown>;
      clientWs.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
      expect(await startPromise).toBe(true);

      audio.emitSamples(new Float32Array(12_000).fill(0.25));

      let stopped = false;
      const stopPromise = VoiceInput.stopListening().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(5);
      expect(clientWs.sent.some((raw) => JSON.parse(raw).type === 'voice.session.stop')).toBe(true);

      // Advance past standard 5s PC-App drain timeout -> must STILL wait for http_asr up to 28s
      await vi.advanceTimersByTimeAsync(7_000);
      expect(stopped).toBe(false);

      // Server finishes transcription at 7s -> result delivered and stop resolves cleanly
      clientWs.emitMessage({
        type: 'voice.session.result',
        sessionId: startFrame.sessionId,
        text: 'Long HTTP ASR transcript',
        isFinal: true,
      });
      clientWs.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
      await vi.advanceTimersByTimeAsync(0);
      await stopPromise;
      expect(stopped).toBe(true);
      expect(results).toContainEqual({ text: 'Long HTTP ASR transcript', isFinal: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ships complete shared-voice and fallback i18n keys across all 7 locale files', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'ru'];
    const requiredVoiceKeys = ['engine_local', 'shared_provider_offline_option', 'remote_fallback_notice', 'preparing_wait'];
    const requiredSettingsKeys = [
      'shared_voice_title',
      'shared_voice_desc',
      'shared_voice_refresh',
      'shared_voice_primary_offline',
      'shared_voice_use_local',
      'shared_voice_local_default',
      'shared_voice_local_desc',
      'shared_voice_active',
      'shared_voice_use_this',
      'shared_voice_empty',
      'shared_voice_status_not_ready',
      'shared_voice_status_busy',
      'shared_voice_status_ready',
      'shared_voice_scope_server',
      'shared_voice_scope_account',
      'shared_voice_this_device',
      'shared_voice_nickname_label',
      'shared_voice_nickname_default',
      'shared_voice_nickname_placeholder',
      'shared_voice_nickname_reset',
      'shared_voice_server_share_toggle',
      'shared_voice_server_share_desc',
      'shared_voice_saved',
      'shared_voice_save_error',
      'shared_voice_asr_title',
      'shared_voice_asr_desc',
      'shared_voice_asr_add',
      'shared_voice_asr_edit',
      'shared_voice_asr_delete',
      'shared_voice_asr_env_badge',
      'shared_voice_asr_env_readonly',
      'shared_voice_asr_empty',
      'shared_voice_asr_name_label',
      'shared_voice_asr_name_placeholder',
      'shared_voice_asr_base_url_label',
      'shared_voice_asr_base_url_placeholder',
      'shared_voice_asr_api_key_label',
      'shared_voice_asr_api_key_placeholder',
      'shared_voice_asr_api_key_keep',
      'shared_voice_asr_api_key_clear',
      'shared_voice_asr_model_label',
      'shared_voice_asr_model_placeholder',
      'shared_voice_asr_enabled_label',
      'shared_voice_asr_encryption_warn',
      'shared_voice_asr_saved',
      'shared_voice_asr_deleted',
      'shared_voice_asr_error',
    ];
    for (const loc of locales) {
      const json = JSON.parse(
        readFileSync(resolve(import.meta.dirname, `../src/i18n/locales/${loc}.json`), 'utf8'),
      ) as { voice: Record<string, string>; settings: Record<string, string> };
      for (const k of requiredVoiceKeys) {
        expect(typeof json.voice[k], `${loc}.voice.${k}`).toBe('string');
        expect(json.voice[k]!.length, `${loc}.voice.${k} non-empty`).toBeGreaterThan(0);
      }
      for (const k of requiredSettingsKeys) {
        expect(typeof json.settings[k], `${loc}.settings.${k}`).toBe('string');
        expect(json.settings[k]!.length, `${loc}.settings.${k} non-empty`).toBeGreaterThan(0);
      }
    }
  });

  it('StreamingPcmResampler preserves exact samples across 48kHz blocks, smoothly resamples 44.1kHz, and encodes Int16LE explicitly', () => {
    // 48kHz -> 16kHz across 3 x 4096 callbacks = 12288 samples -> exact 4096 output samples (0 dropped!)
    const resampler48 = new StreamingPcmResampler(48_000, 16_000);
    const out48Chunks: Int16Array[] = [];
    for (let b = 0; b < 3; b += 1) {
      const block = new Float32Array(4096);
      for (let i = 0; i < block.length; i += 1) {
        const globalIdx = b * 4096 + i;
        block[i] = 0.5 * Math.sin((2 * Math.PI * 1_000 * globalIdx) / 48_000);
      }
      out48Chunks.push(resampler48.push(block));
    }
    const tail48 = resampler48.flush();
    const total48 = out48Chunks.reduce((acc, c) => acc + c.length, 0) + tail48.length;
    expect(total48).toBe(4096);

    // 44.1kHz -> 16kHz continuous 1kHz sine wave across multiple 2048-sample callbacks: zero phase discontinuities
    const resampler44 = new StreamingPcmResampler(44_100, 16_000);
    const out44: number[] = [];
    for (let b = 0; b < 10; b += 1) {
      const block = new Float32Array(2048);
      for (let i = 0; i < block.length; i += 1) {
        const globalIdx = b * 2048 + i;
        block[i] = 0.5 * Math.sin((2 * Math.PI * 1_000 * globalIdx) / 44_100);
      }
      const chunk = resampler44.push(block);
      for (let i = 0; i < chunk.length; i += 1) out44.push(chunk[i]!);
    }
    const flushed44 = resampler44.flush();
    for (let i = 0; i < flushed44.length; i += 1) out44.push(flushed44[i]!);
    const expected44 = Math.round((10 * 2048 * 16_000) / 44_100);
    expect(Math.abs(out44.length - expected44)).toBeLessThanOrEqual(2);
    // Max adjacent sample step at 1kHz @ 16kHz (0.5 amplitude): <= 2*pi*1000/16000 * 0.5 * 32768 ~ 6434 (allow small margin)
    for (let i = 20; i < out44.length; i += 1) {
      expect(Math.abs(out44[i]! - out44[i - 1]!)).toBeLessThan(8_500);
    }

    // Explicit little-endian Int16 encoding even on subarrays
    const base = Int16Array.from([0x1234, -0x0102, 0x7fff]);
    const sub = base.subarray(1, 2);
    const decoded = Uint8Array.from(atob(encodeInt16PcmToBase64(sub)), (c) => c.charCodeAt(0));
    const view = new DataView(decoded.buffer);
    expect(view.getInt16(0, true)).toBe(-0x0102);
  });

  it('starts mic capture immediately while ticket/WS handshake is pending, preserves pre-ready audio on early stop(false), and cleans up on abort', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    let resolveTicket!: (v: { ticket: string }) => void;
    const ticketPromise = new Promise<{ ticket: string }>((res) => { resolveTicket = res; });
    const levels: number[] = [];
    const results: Array<{ text: string; isFinal: boolean }> = [];
    let capturedHandle: { stop: (abort?: boolean) => Promise<void> } | null = null;

    const sessionPromise = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      onResult: (t, f) => results.push({ text: t, isFinal: f }),
      onLevel: (l) => levels.push(l),
      onCaptureStarted: (h) => { capturedHandle = h; },
      fetchTicket: () => ticketPromise,
    });

    // Mic capture starts immediately BEFORE fetchTicket or WebSocket resolves!
    await waitFor(() => expect(capturedHandle).not.toBeNull());
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(audio.getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: true,
      },
    });
    expect(audio.contextCtorArgs[0]).toEqual({ sampleRate: 16_000 });
    expect(audio.scriptProcessorBufferSizes[0]).toBe(1024);

    // Emit audio BEFORE ticket/ready -> drives waveform level and buffers PCM
    audio.emitSamples(new Float32Array(2_000).fill(0.25));
    expect(levels.length).toBeGreaterThan(0);

    // Release hold-to-talk (stop(false)) BEFORE voice.session.ready arrives!
    const stopPromise = capturedHandle!.stop(false);
    expect(audio.stopTrack).toHaveBeenCalledTimes(1);

    // Now ticket + WS open + voice.session.ready complete -> buffered PCM must flush before voice.session.stop!
    resolveTicket({ ticket: 'tkt-delayed' });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    const startFrame = JSON.parse(ws.sent[0]!) as Record<string, unknown>;
    expect(startFrame.type).toBe('voice.session.start');

    ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
    await expect(sessionPromise).resolves.toMatchObject({ ok: true });

    await waitFor(() => expect(ws.sent.some((raw) => JSON.parse(raw).type === 'voice.session.stop')).toBe(true));
    const sentTypes = ws.sent.map((raw) => JSON.parse(raw).type);
    const audioIdx = sentTypes.indexOf('voice.session.audio');
    const stopIdx = sentTypes.indexOf('voice.session.stop');
    expect(audioIdx).toBeGreaterThan(0);
    expect(audioIdx).toBeLessThan(stopIdx);

    ws.emitMessage({ type: 'voice.session.result', sessionId: startFrame.sessionId, text: '提前录音成功', isFinal: true });
    ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
    await stopPromise;
    expect(results).toEqual([{ text: '提前录音成功', isFinal: true }]);
    expect(audio.closeCtx).toHaveBeenCalled();

    // Test AudioContext fallback when options bag is rejected + adaptive 2048 buffer @ 48kHz + abort during pending ticket
    const audioFallback = setupFakeWebAudio({ sampleRate: 48_000, throwOnOptions: true });
    const abortCtrl = new AbortController();
    const abortedSessionP = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      onResult: vi.fn(),
      signal: abortCtrl.signal,
      fetchTicket: () => new Promise(() => {}),
    });
    await waitFor(() => expect(audioFallback.scriptProcessorBufferSizes[0]).toBe(2048));
    expect(audioFallback.contextCtorArgs).toEqual([{ sampleRate: 16_000 }, undefined]);
    abortCtrl.abort();
    await expect(abortedSessionP).resolves.toEqual({ ok: false, cancelled: true, reason: 'cancelled' });
    expect(audioFallback.stopTrack).toHaveBeenCalledTimes(1);
    expect(audioFallback.closeCtx).toHaveBeenCalledTimes(1);
  });

  it('resolveRemoteVoiceRoute returns immediately on fresh cache and performs bounded check on stale cache', async () => {
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(), // fresh (<= 5s)
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    apiMocks.fetchRemoteVoiceProviders.mockImplementation(
      () => new Promise<RemoteVoiceProvidersSnapshot>(() => {}),
    );

    // Fresh cache returns immediately with zero network fetches
    const freshDecision = await resolveRemoteVoiceRoute();
    expect(freshDecision).toMatchObject({ route: 'remote', targetDeviceId: 'dev-mac-1' });
    expect(apiMocks.fetchRemoteVoiceProviders).not.toHaveBeenCalled();

    // Stale (> 15s) cached ready provider whose refresh takes 900ms (cellular/proxy RTT + preflight)
    // succeeds instead of aborting at the old 400ms cap, while hanging past 1500ms still degrades cleanly
    vi.useFakeTimers();
    try {
      const readySnap: RemoteVoiceProvidersSnapshot = {
        primaryDeviceId: 'dev-mac-1',
        canManageServerSharing: false,
        providers: [
          {
            deviceId: 'dev-mac-1',
            displayName: 'Mac Studio',
            model: 'qwen3-1.7b',
            modelLabel: 'Qwen3-ASR 1.7B',
            ready: true,
            busy: false,
            shareScope: 'account',
            isOwnDevice: true,
          },
        ],
      };

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: Date.now() - 60_000,
        providers: readySnap.providers,
      });
      apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(
        (opts?: { signal?: AbortSignal }) => new Promise<RemoteVoiceProvidersSnapshot>((resolve, reject) => {
          const t = setTimeout(() => resolve(readySnap), 900);
          opts?.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new Error('aborted'));
          }, { once: true });
        }),
      );
      const slowButOnlineP = resolveRemoteVoiceRoute();
      await vi.advanceTimersByTimeAsync(900);
      await expect(slowButOnlineP).resolves.toMatchObject({ route: 'remote', targetDeviceId: 'dev-mac-1' });
      expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(1);

      apiMocks.fetchRemoteVoiceProviders.mockClear();
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: Date.now() - 60_000,
        providers: readySnap.providers,
      });
      apiMocks.fetchRemoteVoiceProviders.mockImplementation(() => new Promise<RemoteVoiceProvidersSnapshot>(() => {}));
      const staleTimeoutP = resolveRemoteVoiceRoute();
      await vi.advanceTimersByTimeAsync(REMOTE_VOICE_STALE_CACHE_CHECK_TIMEOUT_MS + 10);
      await expect(staleTimeoutP).resolves.toEqual({ route: 'local_fallback', reason: 'provider_offline' });
      expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    expect(REMOTE_VOICE_STALE_CACHE_CHECK_TIMEOUT_MS).toBe(3_500);
    expect(REMOTE_VOICE_FRESHNESS_TIMEOUT_MS).toBe(4_000);

    // 10s-old cache stays within the 15s freshness window (zero blocking fetch)
    apiMocks.fetchRemoteVoiceProviders.mockClear();
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now() - 10_000,
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    const withinFreshWindowDecision = await resolveRemoteVoiceRoute();
    expect(withinFreshWindowDecision).toMatchObject({ route: 'remote', targetDeviceId: 'dev-mac-1' });
    expect(apiMocks.fetchRemoteVoiceProviders).not.toHaveBeenCalled();

    // When cached primary is busy or not ready, resolveRemoteVoiceRoute MUST await bounded refresh to detect recovery
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: false,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
      primaryDeviceId: 'dev-mac-1',
      canManageServerSharing: false,
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    const recovered = await resolveRemoteVoiceRoute();
    expect(recovered).toMatchObject({ route: 'remote', targetDeviceId: 'dev-mac-1' });
  });

  it('VoiceInput sets listening active on mic capture before voice.session.ready and drains short utterances released before ready', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });

    const results: Array<{ text: string; isFinal: boolean }> = [];
    const listeningStates: boolean[] = [];
    const levels: number[] = [];
    VoiceInput.onAudioLevel((l) => levels.push(l));

    const startPromise = VoiceInput.startListening(
      (t, f) => results.push({ text: t, isFinal: f }),
      (l) => listeningStates.push(l),
    );

    // Listening UI becomes active BEFORE voice.session.ready arrives
    await waitFor(() => expect(listeningStates).toEqual([true]));
    audio.emitSamples(new Float32Array(2_000).fill(0.25));
    expect(levels.length).toBeGreaterThan(0);

    // User releases hold-to-talk BEFORE voice.session.ready arrives!
    const stopPromise = VoiceInput.stopListening();
    await waitFor(() => expect(listeningStates).toEqual([true, false]));

    // Handshake finishes afterward -> buffered PCM must still transmit and deliver final transcript!
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    const startFrame = JSON.parse(ws.sent[0]!) as Record<string, unknown>;
    ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
    await expect(startPromise).resolves.toBe(true);

    await waitFor(() => expect(ws.sent.some((raw) => JSON.parse(raw).type === 'voice.session.stop')).toBe(true));
    ws.emitMessage({ type: 'voice.session.result', sessionId: startFrame.sessionId, text: '松手也不断句', isFinal: true });
    ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
    await stopPromise;
    expect(results).toEqual([{ text: '松手也不断句', isFinal: true }]);
    expect(streamingBridge.start).not.toHaveBeenCalled();
  });

  it('primes remote capture only when mic permission is known granted, preserves all pre-roll PCM on adoption, bounds buffer, and cleans up cancelled primes', async () => {
    // 1. Permission unknown or prompt -> primeRemoteVoiceCapture refuses synchronously without calling getUserMedia
    const audioPrompt = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: vi.fn(async () => ({ state: 'prompt' })) },
    });
    expect(primeRemoteVoiceCapture()).toBe(false);
    await probeRemoteMicPermission();
    expect(primeRemoteVoiceCapture()).toBe(false);
    expect(audioPrompt.getUserMedia).not.toHaveBeenCalled();

    // 2. Permission granted -> prime starts local PCM capture immediately with zero ticket/WS calls and adopts with 0 lost audio
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: vi.fn(async () => ({ state: 'granted' })) },
    });
    await probeRemoteMicPermission();
    expect(primeRemoteVoiceCapture()).toBe(true);
    await waitFor(() => expect(audioPrompt.getUserMedia).toHaveBeenCalledTimes(1));
    expect(apiMocks.fetchRemoteVoiceWsTicket).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(0);

    // Emit pre-roll exceeding 15s cap (240_000 samples) -> must stay bounded and deliver non-zero audio
    audioPrompt.emitSamples(new Float32Array(250_000).fill(0.25));

    const levels: number[] = [];
    let capturedHandle: { stop: (abort?: boolean) => Promise<void> } | null = null;
    const sessionPromise = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      onResult: vi.fn(),
      onLevel: (lvl) => levels.push(lvl),
      onCaptureStarted: (h) => { capturedHandle = h; },
      fetchTicket: async () => ({ ticket: 'tkt-prime' }),
    });

    // Must reuse existing getUserMedia capture immediately without calling getUserMedia a second time
    expect(audioPrompt.getUserMedia).toHaveBeenCalledTimes(1);
    expect(capturedHandle).not.toBeNull();
    expect(levels.length).toBeGreaterThan(0);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    const startFrame = JSON.parse(ws.sent[0]!) as Record<string, unknown>;
    ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
    await expect(sessionPromise).resolves.toMatchObject({ ok: true });

    const audioFrames = ws.sent
      .map((raw) => JSON.parse(raw) as { type: string; pcmBase64?: string })
      .filter((f) => f.type === 'voice.session.audio');
    const totalSamplesFlushed = audioFrames.reduce(
      (sum, f) => sum + Math.floor(atob(f.pcmBase64!).length / 2),
      0,
    );
    expect(totalSamplesFlushed).toBeGreaterThan(0);
    expect(totalSamplesFlushed).toBeLessThanOrEqual(16_000 * 15);

    ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
    await capturedHandle!.stop(false);
    expect(audioPrompt.stopTrack).toHaveBeenCalledTimes(1);
    expect(audioPrompt.closeCtx).toHaveBeenCalledTimes(1);

    // 3. Cancel while getUserMedia is still pending stops resolved tracks immediately and creates no AudioContext
    let resolvePendingMic!: (stream: MediaStream) => void;
    const pendingStopTrack = vi.fn();
    const pendingAudio = setupFakeWebAudio({ sampleRate: 16_000 });
    pendingAudio.getUserMedia.mockImplementationOnce(
      () => new Promise<MediaStream>((res) => { resolvePendingMic = res; }),
    );
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: vi.fn(async () => ({ state: 'granted' })) },
    });
    await probeRemoteMicPermission();
    expect(primeRemoteVoiceCapture()).toBe(true);
    cancelRemoteVoiceCapturePrime();
    resolvePendingMic({ getTracks: () => [{ stop: pendingStopTrack }] } as unknown as MediaStream);
    await new Promise((r) => setTimeout(r, 0));
    expect(pendingStopTrack).toHaveBeenCalledTimes(1);
    expect(pendingAudio.contextCtorArgs).toHaveLength(0);

    // 4. Adoption while getUserMedia is still pending waits on the single primed request without invoking getUserMedia twice
    let resolveDelayedMic!: (stream: MediaStream) => void;
    const delayedStopTrack = vi.fn();
    const delayedAudio = setupFakeWebAudio({ sampleRate: 16_000 });
    delayedAudio.getUserMedia.mockImplementationOnce(
      () => new Promise<MediaStream>((res) => { resolveDelayedMic = res; }),
    );
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: vi.fn(async () => ({ state: 'granted' })) },
    });
    await probeRemoteMicPermission();
    expect(primeRemoteVoiceCapture()).toBe(true);
    let delayedHandle: { stop: (abort?: boolean) => Promise<void> } | null = null;
    const delayedSessionP = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      onResult: vi.fn(),
      onCaptureStarted: (h) => { delayedHandle = h; },
      fetchTicket: async () => ({ ticket: 'tkt-delayed-prime' }),
    });
    expect(delayedAudio.getUserMedia).toHaveBeenCalledTimes(1);
    expect(delayedHandle).toBeNull();
    resolveDelayedMic({ getTracks: () => [{ stop: delayedStopTrack }] } as unknown as MediaStream);
    await waitFor(() => expect(delayedHandle).not.toBeNull());
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    const startFrame2 = JSON.parse(ws2.sent[0]!) as Record<string, unknown>;
    ws2.emitMessage({ type: 'voice.session.ready', sessionId: startFrame2.sessionId });
    await expect(delayedSessionP).resolves.toMatchObject({ ok: true });
    ws2.emitMessage({ type: 'voice.session.end', sessionId: startFrame2.sessionId });
    await delayedHandle!.stop(false);
    expect(delayedStopTrack).toHaveBeenCalledTimes(1);
  });

  it('sanitizes incoming voice.session.result repetition loops and suppresses pure-hallucination partials before onResult', async () => {
    setupFakeWebAudio({ sampleRate: 16_000 });
    const delivered: Array<{ text: string; isFinal: boolean }> = [];
    let handle: { stop: (abort?: boolean) => Promise<void> } | null = null;

    const sessionP = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      onResult: (text, isFinal) => delivered.push({ text, isFinal }),
      onCaptureStarted: (h) => { handle = h; },
      fetchTicket: async () => ({ ticket: 'tkt-sanitize' }),
    });

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    const startFrame = JSON.parse(ws.sent[0]!) as { sessionId: string };
    ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
    await expect(sessionP).resolves.toMatchObject({ ok: true });

    // Pure hallucination partial suppressed cleanly
    ws.emitMessage({
      type: 'voice.session.result',
      sessionId: startFrame.sessionId,
      text: '想，他'.repeat(60),
      isFinal: false,
    });
    expect(delivered).toHaveLength(0);

    // Normal expression untouched, mixed trailing loop stripped
    ws.emitMessage({
      type: 'voice.session.result',
      sessionId: startFrame.sessionId,
      text: '哈哈哈哈',
      isFinal: false,
    });
    ws.emitMessage({
      type: 'voice.session.result',
      sessionId: startFrame.sessionId,
      text: '明天开会讨论方案，' + '想，他'.repeat(6),
      isFinal: true,
    });

    expect(delivered).toEqual([
      { text: '哈哈哈哈', isFinal: false },
      { text: '明天开会讨论方案，', isFinal: true },
    ]);

    ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
    await handle!.stop(false);
  });

  it('preserves prior non-empty partial across tag-only isFinal without borrowing across sessions', async () => {
    setupFakeWebAudio({ sampleRate: 16_000 });
    const delivered1: Array<{ text: string; isFinal: boolean }> = [];
    let handle1: { stop: (abort?: boolean) => Promise<void> } | null = null;
    const p1 = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      onResult: (text, isFinal) => delivered1.push({ text, isFinal }),
      onCaptureStarted: (h) => { handle1 = h; },
      fetchTicket: async () => ({ ticket: 'tkt-tag-final-1' }),
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
    ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
    await expect(p1).resolves.toMatchObject({ ok: true });

    ws1.emitMessage({ type: 'voice.session.result', sessionId: s1.sessionId, text: '第一段', isFinal: false });
    ws1.emitMessage({ type: 'voice.session.result', sessionId: s1.sessionId, text: 'language None<asr_text>', isFinal: true });
    ws1.emitMessage({ type: 'voice.session.end', sessionId: s1.sessionId });
    await handle1!.stop(false);

    expect(delivered1).toEqual([
      { text: '第一段', isFinal: false },
      { text: '第一段', isFinal: true },
    ]);
    expect(delivered1.filter((item) => item.isFinal)).toHaveLength(1);

    // Second session receiving only tag-only final must not reuse '第一段'
    const delivered2: Array<{ text: string; isFinal: boolean }> = [];
    let handle2: { stop: (abort?: boolean) => Promise<void> } | null = null;
    const p2 = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      onResult: (text, isFinal) => delivered2.push({ text, isFinal }),
      onCaptureStarted: (h) => { handle2 = h; },
      fetchTicket: async () => ({ ticket: 'tkt-tag-final-2' }),
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    const s2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
    ws2.emitMessage({ type: 'voice.session.ready', sessionId: s2.sessionId });
    await expect(p2).resolves.toMatchObject({ ok: true });

    ws2.emitMessage({ type: 'voice.session.result', sessionId: s2.sessionId, text: 'language\r\nNone<asr_text>', isFinal: true });
    ws2.emitMessage({ type: 'voice.session.end', sessionId: s2.sessionId });
    await handle2!.stop(false);

    expect(delivered2).toEqual([{ text: '', isFinal: true }]);
  });

  it('prefers physical built-in mic over Bluetooth/AirPods via enumerateDevices without brittle exact constraint', async () => {
    expect(
      selectPreferredBuiltInMicDeviceId([
        { kind: 'audiooutput', deviceId: 'spk-1', label: 'Built-in Speaker' },
        { kind: 'audioinput', deviceId: 'bt-1', label: 'AirPods Pro Hands-Free' },
        { kind: 'audioinput', deviceId: 'mic-1', label: 'iPhone Microphone' },
      ]),
    ).toBe('mic-1');

    expect(
      selectPreferredBuiltInMicDeviceId([
        { kind: 'audioinput', deviceId: 'bt-1', label: 'WH-1000XM5 (Bluetooth)' },
        { kind: 'audioinput', deviceId: 'mic-fallback', label: 'camcorder microphone' },
      ]),
    ).toBe('mic-fallback');

    // Empty labels before permission must return undefined so default constraints stay unconstrained.
    expect(
      selectPreferredBuiltInMicDeviceId([
        { kind: 'audioinput', deviceId: 'default', label: '' },
      ]),
    ).toBeUndefined();

    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: vi.fn(async () => [
        { kind: 'audioinput', deviceId: 'bt-1', label: 'AirPods Pro' },
        { kind: 'audioinput', deviceId: 'builtin-phone', label: 'Built-in Microphone' },
      ]),
    });

    await probeRemoteMicPermission();
    let handle: { stop: (abort?: boolean) => Promise<void> } | null = null;
    const sessionP = startRemoteVoiceSession({
      targetDeviceId: 'pc-1',
      onResult: () => {},
      onCaptureStarted: (h) => { handle = h; },
      getWsBaseUrl: () => 'https://relay.example',
    });

    await vi.waitFor(() => {
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1);
    });
    expect(fake.getUserMedia.mock.calls[0]?.[0]).toEqual({
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: true,
        deviceId: { ideal: 'builtin-phone' },
      },
    });

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    const startFrame = JSON.parse(ws.sent[0]!) as { sessionId: string };
    ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
    await expect(sessionP).resolves.toMatchObject({ ok: true });
    ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
    await handle!.stop(false);
  });

  it.each(['legacy', 'without-prompt'])('uses native StreamingSpeech raw PCM capture (%s), adopts pre-roll and drains tail', async (mode) => {
    const fast = mode === 'without-prompt';
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      ...(fast ? { PluginHeaders: [{ name: 'StreamingSpeech', methods: [
        { name: 'startRawPcmCapture' }, { name: 'stopRawPcmCapture' }, { name: 'startRawPcmCaptureWithoutPrompt' },
      ] }] } : {}),
    });
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    const removeRawListener = vi.fn(async () => {});
    const startRawPcmCapture = vi.fn(async () => {});
    const stopRawPcmCapture = vi.fn(async () => {
      // Simulate emitting one tail chunk during native drain.
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([300, -300, 150, -150])),
        level: 0.4,
      });
    });
    let acknowledgeListener!: () => void;
    const listenerAcknowledged = new Promise<void>((resolve) => { acknowledgeListener = resolve; });
    streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
      streamingBridge.listeners[name] = fn;
      if (fast && name === 'rawPcmChunk') await listenerAcknowledged;
      return { remove: name === 'rawPcmChunk' ? removeRawListener : vi.fn(async () => {}) };
    });
    const ordinaryStart = fast ? vi.fn(async () => {}) : startRawPcmCapture;
    Object.assign(streamingBridge, { startRawPcmCapture: ordinaryStart, stopRawPcmCapture,
      ...(fast ? { startRawPcmCaptureWithoutPrompt: startRawPcmCapture } : {}),
    });

    try {
      await probeRemoteMicPermission();
      expect(streamingBridge.checkPermissions).toHaveBeenCalled();
      expect(fake.getUserMedia).not.toHaveBeenCalled();

      streamingBridge.checkPermissions.mockClear();
      // Pre-roll during prime adopts into session without opening getUserMedia or calling startRawPcmCapture twice.
      expect(primeRemoteVoiceCapture()).toBe(true);
      await vi.waitFor(() => {
        expect(startRawPcmCapture).toHaveBeenCalledTimes(1);
      });
      if (fast) {
        expect(streamingBridge.checkPermissions).not.toHaveBeenCalled();
        expect(ordinaryStart).not.toHaveBeenCalled();
      }
      const preRollPcm = new Int16Array([100, -100, 200, -200]);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(preRollPcm),
        level: 0.25,
      });

      acknowledgeListener();
      const levels: number[] = [];
      let handle: { stop: (abort?: boolean) => Promise<void> } | null = null;
      const sessionP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        onResult: () => {},
        onLevel: (lvl) => levels.push(lvl),
        onCaptureStarted: (h) => { handle = h; },
        getWsBaseUrl: () => 'https://relay.example',
      });

      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const startFrame = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
      await expect(sessionP).resolves.toMatchObject({ ok: true });
      expect(startRawPcmCapture).toHaveBeenCalledTimes(1);
      expect(fake.getUserMedia).not.toHaveBeenCalled();

      // Pre-roll flushed once ready.
      const framesBeforeLive = ws.sent.slice(1).map((s) => JSON.parse(s) as { type: string; pcmBase64?: string });
      const firstAudio = framesBeforeLive.find((f) => f.type === 'voice.session.audio');
      expect(firstAudio?.pcmBase64).toBeTruthy();
      expect(Array.from(decodeBase64ToInt16Pcm(firstAudio!.pcmBase64!))).toEqual([100, -100, 200, -200]);

      // Live native chunk while active.
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([42, -42])),
        level: 0.5,
      });

      const stopPromise = handle!.stop(false);
      await waitFor(() => {
        expect(stopRawPcmCapture).toHaveBeenCalledTimes(1);
        expect(ws.sent.some((s) => JSON.parse(s).type === 'voice.session.stop')).toBe(true);
      });
      const sentTypes = ws.sent.map((s) => JSON.parse(s) as { type: string; pcmBase64?: string });
      const streamedSamples = sentTypes
        .filter((f) => f.type === 'voice.session.audio' && typeof f.pcmBase64 === 'string')
        .flatMap((f) => Array.from(decodeBase64ToInt16Pcm(f.pcmBase64!)));
      expect(streamedSamples).toEqual([100, -100, 200, -200, 42, -42, 300, -300, 150, -150]);
      expect(sentTypes.some((f) => f.type === 'voice.session.stop')).toBe(true);
      expect(levels).toContain(0.5);

      ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
      await stopPromise;
      expect(removeRawListener).toHaveBeenCalled();
      if (fast) {
        markNativeRawPcmPermissionKnownGranted(true);
        startRawPcmCapture.mockRejectedValueOnce(new Error('Microphone permission denied'));
        streamingBridge.checkPermissions.mockClear();
        const onError = vi.fn();
        expect(primeRemoteVoiceCapture({ allowPrompt: false, onError })).toBe(true);
        await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringMatching(/permission denied/i), true));
        expect(isNativeRawPcmPermissionKnownGranted()).toBe(false);
        expect(streamingBridge.checkPermissions).not.toHaveBeenCalled();
        expect(streamingBridge.requestPermissions).not.toHaveBeenCalled();
        expect(ordinaryStart).not.toHaveBeenCalled();
        expect(fake.getUserMedia).not.toHaveBeenCalled();
      }
    } finally {
      acknowledgeListener();
      delete (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
    }
  });

  it('falls back to getUserMedia with built-in mic preference if native startRawPcmCapture rejects as unimplemented', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'android',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: vi.fn(async () => [
        { kind: 'audioinput', deviceId: 'bt-sco', label: 'Galaxy Buds Bluetooth' },
        { kind: 'audioinput', deviceId: 'android-builtin', label: 'Android Built-in Mic' },
      ]),
    });
    Object.assign(streamingBridge, {
      startRawPcmCapture: vi.fn(async () => {
        throw new Error('Plugin method startRawPcmCapture is not implemented');
      }),
      stopRawPcmCapture: vi.fn(async () => {}),
    });

    try {
      let handle: { stop: (abort?: boolean) => Promise<void> } | null = null;
      const sessionP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        onResult: () => {},
        onCaptureStarted: (h) => { handle = h; },
        getWsBaseUrl: () => 'https://relay.example',
      });

      await vi.waitFor(() => {
        expect(fake.getUserMedia).toHaveBeenCalledTimes(1);
      });
      expect(fake.getUserMedia.mock.calls[0]?.[0]).toEqual({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true,
          deviceId: { ideal: 'android-builtin' },
        },
      });

      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const startFrame = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
      await expect(sessionP).resolves.toMatchObject({ ok: true });
      // Direct UNIMPLEMENTED fallback must latch native raw PCM unsupported and stream actual PCM frames.
      expect(getNativeRawPcmCapture()).toBeNull();
      fake.emitSamples(new Float32Array(2048).fill(0.25));
      const audioFrames = ws.sent
        .map((raw) => JSON.parse(raw) as { type: string; sessionId: string; pcmBase64?: string })
        .filter((f) => f.type === 'voice.session.audio' && f.sessionId === startFrame.sessionId);
      expect(audioFrames.length).toBeGreaterThan(0);
      const sentPcm = decodeBase64ToInt16Pcm(audioFrames[0]!.pcmBase64!);
      expect(sentPcm.some((sample) => sample > 4000)).toBe(true);
      ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
      await handle!.stop(false);
    } finally {
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
    }
  });

  it('requests Android native mic permission cleanly for both local and remote hold-to-talk and updates cached remote mic permission', async () => {
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    const prevAddListener = streamingBridge.addListener;
    Object.assign(streamingBridge, {
      startRawPcmCapture: vi.fn(async () => {}),
      stopRawPcmCapture: vi.fn(async () => {}),
      addListener: vi.fn(async () => ({ remove: async () => {} })),
    });

    try {
      VoiceInput.setVoiceRecognitionEngine('builtin');
      // 1. Remote shared voice enabled: prompt -> grant -> updates isRemoteMicPermissionKnownGranted()
      resetRemoteVoiceClientForTesting({ primaryDeviceId: 'pc-1' });
      streamingBridge.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'prompt' });
      streamingBridge.requestPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      const grantedOutcome = await VoiceInput.ensureNativeMicPermissionForHold();
      expect(grantedOutcome).toEqual({ granted: true, prompted: true });
      expect(streamingBridge.requestPermissions).toHaveBeenCalledTimes(1);
      expect(isRemoteMicPermissionKnownGranted()).toBe(true);

      // 2. Subsequent hold returns cached granted without prompting again
      const cachedOutcome = await VoiceInput.ensureNativeMicPermissionForHold();
      expect(cachedOutcome).toEqual({ granted: true, prompted: false });
      expect(streamingBridge.requestPermissions).toHaveBeenCalledTimes(1);

      // 3. Local voice when denied -> returns { granted: false, prompted: true }
      VoiceInput.setVoiceRecognitionEngine('builtin');
      resetRemoteVoiceClientForTesting({ primaryDeviceId: null });
      streamingBridge.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'denied' });
      streamingBridge.requestPermissions.mockResolvedValueOnce({ speechRecognition: 'denied' });
      const deniedOutcome = await VoiceInput.ensureNativeMicPermissionForHold();
      expect(deniedOutcome).toEqual({ granted: false, prompted: true });
      expect(isRemoteMicPermissionKnownGranted()).toBe(false);
    } finally {
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      streamingBridge.addListener = prevAddListener;
    }
  });

  it('tracks remote desktop, http_asr, and live remote->local fallback service names in VoiceInput and VoiceOverlay', async () => {
    VoiceInput.setVoiceRecognitionEngine('builtin');
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    setupFakeWebAudio({ sampleRate: 16_000 });

    // 1. Shared desktop provider shown immediately on start
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'K · Qwen3-ASR 1.7B',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
        {
          deviceId: 'srv-asr-1',
          displayName: 'OpenAI Whisper',
          model: 'whisper-1',
          modelLabel: 'whisper-1',
          ready: true,
          busy: false,
          shareScope: 'server',
          providerKind: 'http_asr',
          isOwnDevice: false,
        },
      ],
    });

    const view = render(<VoiceOverlay open initialText="" onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect((await screen.findByTestId('voice-overlay-service-badge')).textContent).toBe('K · Qwen3-ASR 1.7B');

    // Emit ready then trigger live mid-session fallback -> updates immediately to Built-in model (Fallback)
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    const start1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
    ws1.emitMessage({ type: 'voice.session.ready', sessionId: start1.sessionId });
    ws1.emitMessage({ type: 'voice.session.error', sessionId: start1.sessionId, code: 'provider_offline' });

    await waitFor(() => {
      expect(screen.getByTestId('voice-overlay-service-badge').textContent).toBe('voice.engine_builtin (voice.service_fallback_tag)');
    });

    fireEvent.click(screen.getByLabelText('common.close'));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
    view.unmount();

    // 2. Relay HTTP ASR provider displays its configured service displayName
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'srv-asr-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'srv-asr-1',
          displayName: 'OpenAI Whisper',
          model: 'whisper-1',
          modelLabel: 'whisper-1',
          ready: true,
          busy: false,
          shareScope: 'server',
          providerKind: 'http_asr',
          isOwnDevice: false,
        },
      ],
    });
    const startP = VoiceInput.startListening(vi.fn());
    expect(VoiceInput.getActiveVoiceService()).toEqual({ kind: 'remote_http_asr', label: 'OpenAI Whisper' });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    const start2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
    ws2.emitMessage({ type: 'voice.session.ready', sessionId: start2.sessionId });
    await expect(startP).resolves.toBe(true);
    await VoiceInput.stopListening({ abort: true });
    expect(VoiceInput.getActiveVoiceService()).toBeNull();
  });

  it('opens utterance #2 mic immediately while utterance #1 WS is still draining, isolates #1 transcript, and flushes #2 pre-roll on WS #2 ready', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });

    const results1: Array<{ text: string; isFinal: boolean }> = [];
    const start1 = VoiceInput.startListening((t, f) => results1.push({ text: t, isFinal: f }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    const frame1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
    ws1.emitMessage({ type: 'voice.session.ready', sessionId: frame1.sessionId });
    await expect(start1).resolves.toBe(true);

    // Stop utterance #1: mic releases immediately, but ws1 deliberately stays open draining transcript.
    const stop1 = VoiceInput.stopListening();
    await waitFor(() => expect(audio.stopTrack).toHaveBeenCalledTimes(1));
    expect(ws1.sent.some((raw) => JSON.parse(raw).type === 'voice.session.stop')).toBe(true);

    // Utterance #2 begins IMMEDIATELY while ws1 is still draining: local mic opens AND old stop is aborted/detached so WS #2 opens right away!
    const results2: Array<{ text: string; isFinal: boolean }> = [];
    const listening2: boolean[] = [];
    const levels2: number[] = [];
    VoiceInput.onAudioLevel((l) => levels2.push(l));

    const start2 = VoiceInput.startListening(
      (t, f) => results2.push({ text: t, isFinal: f }),
      (l) => listening2.push(l),
    );
    await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(listening2).toEqual([true]));
    audio.emitSamples(new Float32Array(2_000).fill(0.3));
    expect(levels2.length).toBeGreaterThan(0);

    // WS #2 opens immediately without waiting behind ws1 drain
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    // Delayed final transcript on WS #1 must never cross-talk into results2 even after ws1 emits late
    ws1.emitMessage({ type: 'voice.session.result', sessionId: frame1.sessionId, text: '第一句收尾', isFinal: true });
    ws1.emitMessage({ type: 'voice.session.end', sessionId: frame1.sessionId });
    await stop1;
    expect(results2).toEqual([]);

    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    const frame2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
    ws2.emitMessage({ type: 'voice.session.ready', sessionId: frame2.sessionId });
    await expect(start2).resolves.toBe(true);
    expect(ws2.sent.some((raw) => JSON.parse(raw).type === 'voice.session.audio')).toBe(true);

    ws2.emitMessage({ type: 'voice.session.result', sessionId: frame2.sessionId, text: '第二句不丢开头', isFinal: true });
    ws2.emitMessage({ type: 'voice.session.end', sessionId: frame2.sessionId });
    await VoiceInput.stopListening();
    expect(results2).toEqual([{ text: '第二句不丢开头', isFinal: true }]);
  });

  it('resolveRemoteVoiceRoute does not block on fresh/busy cached primary and getUserMedia never blocks on hung enumerateDevices', async () => {
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: true,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    apiMocks.fetchRemoteVoiceProviders.mockImplementation(() => new Promise(() => {}));

    const route = await resolveRemoteVoiceRoute();
    expect(route).toMatchObject({ route: 'remote', targetDeviceId: 'dev-mac-1' });
    expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(1);

    // Even if enumerateDevices never resolves, startRemoteVoiceSession & primeRemoteVoiceCapture call getUserMedia immediately
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: vi.fn(() => new Promise(() => {})),
    });

    expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
    await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(1));
    cancelRemoteVoiceCapturePrime();

    let handle: { stop: (abort?: boolean) => Promise<void> } | null = null;
    const sessionP = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      onResult: () => {},
      onCaptureStarted: (h) => { handle = h; },
      getWsBaseUrl: () => 'https://relay.example',
    });
    await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    const startFrame = JSON.parse(ws.sent[0]!) as { sessionId: string };
    ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
    await expect(sessionP).resolves.toMatchObject({ ok: true });
    ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
    await handle!.stop(false);
  });

  it('preserves early-released pre-roll PCM before WS ready, aborts cleanly on cancel, and avoids double permission prompts on denial', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    // Permission is uncached initially -> must NOT prime on pointerdown tap, then flips true after affirmative PermissionStatus grant
    let webPermState: 'prompt' | 'granted' = 'prompt';
    (navigator as unknown as { permissions: { query: ReturnType<typeof vi.fn> } }).permissions = {
      query: vi.fn(async () => ({ state: webPermState })),
    };
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);

    // 1. Hold -> capture starts immediately while ticket HTTP is still pending -> user releases BEFORE ticket/WS open
    let resolveTicket!: (res: { ticket: string }) => void;
    apiMocks.fetchRemoteVoiceWsTicket.mockImplementationOnce(
      () => new Promise<{ ticket: string }>((res) => { resolveTicket = res; }),
    );
    const results: Array<{ text: string; isFinal: boolean }> = [];
    const listening: boolean[] = [];
    webPermState = 'granted';
    const startP = VoiceInput.startListening(
      (t, f) => results.push({ text: t, isFinal: f }),
      (l) => listening.push(l),
    );
    await waitFor(() => expect(listening).toEqual([true]));
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
    audio.emitSamples(new Float32Array(2_000).fill(0.2));

    const stopSendP = VoiceInput.stopListening({ abort: false });
    await waitFor(() => expect(listening).toEqual([true, false]));
    await waitFor(() => expect(audio.stopTrack).toHaveBeenCalledTimes(1));

    // Ticket resolves AFTER release -> WS opens, flushes preserved pre-roll, drains transcript
    resolveTicket({ ticket: 'ticket-early-release' });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    const startFrame = JSON.parse(ws.sent[0]!) as { sessionId: string };
    ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
    await expect(startP).resolves.toBe(true);
    await waitFor(() => expect(ws.sent.some((raw) => JSON.parse(raw).type === 'voice.session.audio')).toBe(true));
    await waitFor(() => expect(ws.sent.some((raw) => JSON.parse(raw).type === 'voice.session.stop')).toBe(true));
    ws.emitMessage({ type: 'voice.session.result', sessionId: startFrame.sessionId, text: '早松手完整发送', isFinal: true });
    ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
    await stopSendP;
    expect(results).toEqual([{ text: '早松手完整发送', isFinal: true }]);

    // 1b. Subsequent hold with known-granted permission primes at t=0 and preserves t=0 PCM across delayed hold startListening() without reopening mic
    audio.getUserMedia.mockClear();
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(1));
    audio.emitSamples(new Float32Array(1_600).fill(0.3));
    const adoptListening: boolean[] = [];
    const adoptStartP = VoiceInput.startListening(vi.fn(), (l) => adoptListening.push(l));
    await waitFor(() => expect(adoptListening).toEqual([true]));
    expect(audio.getUserMedia).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const wsAdopt = FakeWebSocket.instances[1]!;
    wsAdopt.emitOpen();
    const adoptFrame = JSON.parse(wsAdopt.sent[0]!) as { sessionId: string };
    wsAdopt.emitMessage({ type: 'voice.session.ready', sessionId: adoptFrame.sessionId });
    await expect(adoptStartP).resolves.toBe(true);
    await waitFor(() => expect(wsAdopt.sent.some((raw) => JSON.parse(raw).type === 'voice.session.audio')).toBe(true));
    const stopAdoptP = VoiceInput.stopListening({ abort: true });
    wsAdopt.emitMessage({ type: 'voice.session.end', sessionId: adoptFrame.sessionId });
    await stopAdoptP;

    // 2. Abort before WS opens -> tears down mic cleanly, cancels ticket/WS, sends no text or audio
    apiMocks.fetchRemoteVoiceWsTicket.mockImplementationOnce(() => new Promise(() => {}));
    const abortListening: boolean[] = [];
    const abortResults: Array<{ text: string; isFinal: boolean }> = [];
    const startAbortP = VoiceInput.startListening(
      (t, f) => abortResults.push({ text: t, isFinal: f }),
      (l) => abortListening.push(l),
    );
    await waitFor(() => expect(abortListening).toEqual([true]));
    audio.emitSamples(new Float32Array(1_600).fill(0.25));
    await VoiceInput.stopListening({ abort: true });
    await expect(startAbortP).resolves.toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(abortResults).toEqual([]);

    // 3. Permission denial in eager prime cleans up permission cache and avoids double-prompting getUserMedia
    audio.getUserMedia.mockClear();
    const deniedErr = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    audio.getUserMedia.mockRejectedValueOnce(deniedErr);
    vi.stubGlobal('Capacitor', { isNativePlatform: () => false });
    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', undefined);
    const errors: string[] = [];
    const deniedOk = await VoiceInput.startListening(vi.fn(), undefined, (e) => errors.push(e));
    expect(deniedOk).toBe(false);
    expect(audio.getUserMedia).toHaveBeenCalledTimes(1);
    expect(isRemoteMicPermissionKnownGranted()).toBe(false);
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('adopts already-finished eager prime capture on early release while #1 drains without losing #2 PCM or leaking listening state', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });

    // Utterance #1: open and speak, then release to send while WS #1 stays open draining.
    const r1: Array<{ text: string; isFinal: boolean }> = [];
    const l1: boolean[] = [];
    const start1P = VoiceInput.startListening((t, f) => r1.push({ text: t, isFinal: f }), (l) => l1.push(l));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
    ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
    await expect(start1P).resolves.toBe(true);
    expect(l1).toEqual([true]);

    const stop1P = VoiceInput.stopListening({ abort: false });
    await waitFor(() => expect(l1).toEqual([true, false]));

    // Utterance #2 starts and finishes immediately while #1 WS is still open, without blocking on #1 drain.
    const r2: Array<{ text: string; isFinal: boolean }> = [];
    const l2: boolean[] = [];
    const start2P = VoiceInput.startListening((t, f) => r2.push({ text: t, isFinal: f }), (l) => l2.push(l));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    const s2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
    ws2.emitMessage({ type: 'voice.session.ready', sessionId: s2.sessionId });
    await expect(start2P).resolves.toBe(true);
    expect(l2).toEqual([true]);

    // Late #1 transcript must not leak into r2; #2 finishes independently.
    ws1.emitMessage({ type: 'voice.session.result', sessionId: s1.sessionId, text: '第一句', isFinal: true });
    ws1.emitMessage({ type: 'voice.session.end', sessionId: s1.sessionId });
    await stop1P;
    expect(r2).toEqual([]);

    audio.emitSamples(new Float32Array(1_600).fill(0.3));
    const stop2P = VoiceInput.stopListening({ abort: false });
    await waitFor(() => expect(l2).toEqual([true, false]));
    await waitFor(() => expect(ws2.sent.some((raw) => JSON.parse(raw).type === 'voice.session.audio')).toBe(true));
    await waitFor(() => expect(ws2.sent.some((raw) => JSON.parse(raw).type === 'voice.session.stop')).toBe(true));
    ws2.emitMessage({ type: 'voice.session.result', sessionId: s2.sessionId, text: '第二句不丢失', isFinal: true });
    ws2.emitMessage({ type: 'voice.session.end', sessionId: s2.sessionId });
    await stop2P;

    expect(r1).toEqual([]);
    expect(r2).toEqual([{ text: '第二句不丢失', isFinal: true }]);
    expect(VoiceInput.isListening()).toBe(false);
  });

  it('aborts prior pending remote start/stop unconditionally when utterance #3 starts immediately', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });

    // Utterance #1 draining
    const r1: Array<{ text: string; isFinal: boolean }> = [];
    const start1P = VoiceInput.startListening((t, f) => r1.push({ text: t, isFinal: f }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
    ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
    await expect(start1P).resolves.toBe(true);
    const stop1P = VoiceInput.stopListening({ abort: false });

    // Utterance #2 captured and released, then interrupted by #3 immediately
    const r2: Array<{ text: string; isFinal: boolean }> = [];
    const l2: boolean[] = [];
    const start2P = VoiceInput.startListening((t, f) => r2.push({ text: t, isFinal: f }), (l) => l2.push(l));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    const s2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
    ws2.emitMessage({ type: 'voice.session.ready', sessionId: s2.sessionId });
    await expect(start2P).resolves.toBe(true);
    audio.emitSamples(new Float32Array(1_600).fill(0.22));
    const stop2P = VoiceInput.stopListening({ abort: false });

    // User immediately starts utterance #3 -> aborts/detaches #2 stop drain and opens WS #3 right away
    const r3: Array<{ text: string; isFinal: boolean }> = [];
    const l3: boolean[] = [];
    const start3P = VoiceInput.startListening((t, f) => r3.push({ text: t, isFinal: f }), (l) => l3.push(l));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(3));
    const ws3 = FakeWebSocket.instances[2]!;
    ws3.emitOpen();
    const s3 = JSON.parse(ws3.sent[0]!) as { sessionId: string };
    ws3.emitMessage({ type: 'voice.session.ready', sessionId: s3.sessionId });
    await expect(start3P).resolves.toBe(true);
    audio.emitSamples(new Float32Array(1_600).fill(0.28));

    // Late drain completion from #1/#2 must never pollute #3
    ws1.emitMessage({ type: 'voice.session.end', sessionId: s1.sessionId });
    ws2.emitMessage({ type: 'voice.session.end', sessionId: s2.sessionId });
    await Promise.all([stop1P, stop2P]);

    const stop3P = VoiceInput.stopListening({ abort: false });
    await waitFor(() => expect(l3).toEqual([true, false]));
    ws3.emitMessage({ type: 'voice.session.result', sessionId: s3.sessionId, text: '第三句正常', isFinal: true });
    ws3.emitMessage({ type: 'voice.session.end', sessionId: s3.sessionId });
    await stop3P;

    expect(r3).toEqual([{ text: '第三句正常', isFinal: true }]);
    expect(VoiceInput.isListening()).toBe(false);
  });

  it('resets listening HUD to false when eager remote capture falls back to local speech and local permission fails', async () => {
    setupFakeWebAudio({ sampleRate: 16_000 });
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    // Force ticket failure so remote session triggers fallback to local speech after eager capture started.
    apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(new Error('provider_offline'));

    VoiceInput.setVoiceRecognitionEngine('builtin');
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    streamingBridge.available.mockResolvedValue({ available: true });
    streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'denied' });
    platformBridge.available.mockResolvedValue({ available: false });

    const listening: boolean[] = [];
    const errors: string[] = [];
    const ok = await VoiceInput.startListening(
      vi.fn(),
      (l) => listening.push(l),
      (err) => errors.push(err),
    );
    expect(ok).toBe(false);
    expect(listening).toEqual([true, false]);
    expect(VoiceInput.isListening()).toBe(false);
    expect(errors).toEqual(['permission_denied']);

    // Also verify Web Speech fallback permission/start failure (async onerror/onend and sync throw) cleans up eager listening HUD
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(new Error('provider_offline'));
    vi.stubGlobal('Capacitor', { isNativePlatform: () => false });
    class AsyncFailingWebSpeechRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onerror: ((ev: { error?: string }) => void) | null = null;
      onend: (() => void) | null = null;
      start(): void {
        queueMicrotask(() => {
          this.onerror?.({ error: 'not-allowed' });
          this.onend?.();
        });
      }
      stop(): void {}
      abort(): void {}
    }
    vi.stubGlobal('SpeechRecognition', AsyncFailingWebSpeechRecognition);
    vi.stubGlobal('webkitSpeechRecognition', undefined);

    const webListening: boolean[] = [];
    const webErrors: string[] = [];
    const webOk = await VoiceInput.startListening(
      vi.fn(),
      (l) => webListening.push(l),
      (err) => webErrors.push(err),
    );
    expect(webOk).toBe(true);
    await waitFor(() => expect(webListening).toEqual([true, false]));
    expect(VoiceInput.isListening()).toBe(false);
    expect(webErrors).toEqual(['permission_denied']);

    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(new Error('provider_offline'));
    class SyncFailingWebSpeechRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      start(): void {
        throw new Error('Permission denied');
      }
      stop(): void {}
      abort(): void {}
    }
    vi.stubGlobal('SpeechRecognition', SyncFailingWebSpeechRecognition);

    const syncWebListening: boolean[] = [];
    const syncWebErrors: string[] = [];
    const syncWebOk = await VoiceInput.startListening(
      vi.fn(),
      (l) => syncWebListening.push(l),
      (err) => syncWebErrors.push(err),
    );
    expect(syncWebOk).toBe(false);
    expect(syncWebListening).toEqual([true, false]);
    expect(VoiceInput.isListening()).toBe(false);
    expect(syncWebErrors).toEqual(['permission_denied']);
  });

  it('preserves primed and bounded fallback PCM across pre-ready/mid-session/post-stop failures and clears after transcript or abort', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });

    // 1. drainRemoteVoiceCapturePrimePcm returns captured PCM in order without losing pre-fallback speech.
    expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
    await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(1));
    audio.emitSamples(new Float32Array([0.1, -0.1, 0.2, -0.2]));
    const drained = await drainRemoteVoiceCapturePrimePcm();
    expect(Array.from(drained).length).toBeGreaterThanOrEqual(4);
    expect(Array.from(drained).slice(0, 4)).toEqual([3277, -3277, 6553, -6554]);
    expect(await drainRemoteVoiceCapturePrimePcm()).toHaveLength(0);

    // 2. Pre-ready ticket failure returns bufferedPcm containing [primed] + [pre-ready] samples.
    expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
    await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(2));
    audio.emitSamples(new Float32Array([0.25, -0.25]));
    const ticketDeferred = new Promise<{ ticket: string }>((_res, rej) => {
      setTimeout(() => rej(new Error('ws_ticket_failed')), 20);
    });
    const preReadyRes = await startRemoteVoiceSession({
      targetDeviceId: 'pc-1',
      onResult: () => {},
      fetchTicket: () => ticketDeferred,
      getWsBaseUrl: () => 'https://relay.example',
      createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    expect(preReadyRes.ok).toBe(false);
    if (!preReadyRes.ok) {
      expect(preReadyRes.bufferedPcm).toBeDefined();
      expect(Array.from(preReadyRes.bufferedPcm!).slice(0, 2)).toEqual([8192, -8192]);
    }

    // 3. Post-ready fallback preserves 30s-capped PCM even after voice.session.audio flushed, AND works on stoppedByCaller=true.
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValue({ ticket: 't-post-stop' });
    let handle: { stop: (abort?: boolean) => Promise<void> } | null = null;
    let fallbackReason = '';
    let fallbackInfo: { bufferedPcm?: Int16Array; stoppedByCaller?: boolean } | undefined;
    const sessionP = startRemoteVoiceSession({
      targetDeviceId: 'pc-1',
      onResult: () => {},
      onCaptureStarted: (h) => { handle = h; },
      onFallback: (reason, info) => {
        fallbackReason = reason;
        fallbackInfo = info;
      },
      getWsBaseUrl: () => 'https://relay.example',
      createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
    ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
    await expect(sessionP).resolves.toMatchObject({ ok: true });

    // Emit >30s total samples (500k samples): first 20k should trim out leaving 480k cap ending with latest marker!
    const largeChunk = new Float32Array(250_000).fill(0.05);
    largeChunk[0] = 0.9;
    audio.emitSamples(largeChunk);
    const secondChunk = new Float32Array(250_000).fill(-0.05);
    secondChunk[secondChunk.length - 1] = 0.5;
    audio.emitSamples(secondChunk);

    const stopP = handle!.stop(false);
    await waitFor(() => expect(ws1.sent.some((s) => JSON.parse(s).type === 'voice.session.stop')).toBe(true));
    ws1.emitMessage({ type: 'voice.session.error', sessionId: s1.sessionId, code: 'helper_error' });
    await stopP;

    expect(fallbackReason).toBe('helper_error');
    expect(fallbackInfo?.stoppedByCaller).toBe(true);
    expect(fallbackInfo?.bufferedPcm?.length).toBe(480_000);
    expect(fallbackInfo?.bufferedPcm?.[479_999]).toBe(16384);

    // 4. Transcript delivered: late isFinal without server audio offset retains rolling 30s-capped PCM so already-flushed subsequent speech is never trimmed away; mid-session error invokes onFallback and falls back to onError only if unhandled.
    FakeWebSocket.instances.length = 0;
    const onFallbackAfterTx = vi.fn(() => false);
    const onErrorAfterTx = vi.fn();
    const session2P = startRemoteVoiceSession({
      targetDeviceId: 'pc-1',
      onResult: () => {},
      onFallback: onFallbackAfterTx,
      onError: onErrorAfterTx,
      getWsBaseUrl: () => 'https://relay.example',
      createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws2 = FakeWebSocket.instances[0]!;
    ws2.emitOpen();
    const s2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
    ws2.emitMessage({ type: 'voice.session.ready', sessionId: s2.sessionId });
    await expect(session2P).resolves.toMatchObject({ ok: true });
    audio.emitSamples(new Float32Array(100_000).fill(0.2));
    ws2.emitMessage({ type: 'voice.session.result', sessionId: s2.sessionId, text: '已出字', isFinal: true });
    // Subsequent unfinalized speech appends onto bounded rolling 30s buffer without 5s truncation loss
    audio.emitSamples(new Float32Array(800).fill(0.4));
    ws2.emitMessage({ type: 'voice.session.error', sessionId: s2.sessionId, code: 'provider_offline' });
    expect(onFallbackAfterTx).toHaveBeenCalledTimes(1);
    expect(onFallbackAfterTx).toHaveBeenCalledWith('provider_offline', {
      bufferedPcm: expect.any(Int16Array),
      stoppedByCaller: false,
    });
    expect((onFallbackAfterTx.mock.calls[0]?.[1] as { bufferedPcm?: Int16Array } | undefined)?.bufferedPcm?.length).toBe(100_800);
    expect(onErrorAfterTx).toHaveBeenCalledWith('provider_offline');

    // 5. Explicit abort cancels without invoking onFallback.
    FakeWebSocket.instances.length = 0;
    let h3: { stop: (abort?: boolean) => Promise<void> } | null = null;
    const onFallbackAbort = vi.fn();
    const session3P = startRemoteVoiceSession({
      targetDeviceId: 'pc-1',
      onResult: () => {},
      onCaptureStarted: (h) => { h3 = h; },
      onFallback: onFallbackAbort,
      getWsBaseUrl: () => 'https://relay.example',
      createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws3 = FakeWebSocket.instances[0]!;
    ws3.emitOpen();
    const s3 = JSON.parse(ws3.sent[0]!) as { sessionId: string };
    ws3.emitMessage({ type: 'voice.session.ready', sessionId: s3.sessionId });
    await expect(session3P).resolves.toMatchObject({ ok: true });
    audio.emitSamples(new Float32Array(1_600).fill(0.2));
    await h3!.stop(true);
    expect(onFallbackAbort).not.toHaveBeenCalled();
  });

  it('forwards preserved PCM on route/pre-ready/mid-session/post-stop fallbacks across mobile Qwen3, old shell, system engine, and PC App', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const transcribePcm = vi.fn(async (_opts: { pcmBase64: string; language?: string; hotwords?: string[] }) => ({ text: '离线兜底识别结果' }));

    const setupMobileCaps = (withTranscribePcm: boolean) => {
      VoiceInput.setVoiceRecognitionEngine('builtin');
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              ...(withTranscribePcm ? [{ name: 'transcribePcm', rtype: 'promise' }] : []),
            ],
          },
        ],
      });
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.start.mockResolvedValue({});
      streamingBridge.stop.mockResolvedValue(undefined);
      if (withTranscribePcm) {
        (streamingBridge as Record<string, unknown>).transcribePcm = transcribePcm;
      } else {
        delete (streamingBridge as Record<string, unknown>).transcribePcm;
      }
    };

    try {
      setProjectVoiceHotwordsRaw('proj-pcm-hw', 'Kubernetes\n库伯 => Kubernetes');
      setActiveVoiceHotwordProject('proj-pcm-hw');

      // Case A: route local_fallback preserves eager pre-roll PCM into StreamingSpeech.start({ initialPcmBase64 })
      setupMobileCaps(true);
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: 0,
        providers: [
          { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      let routeStartResolve!: () => void;
      apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(() => new Promise((res) => {
        routeStartResolve = () => res({
          primaryDeviceId: 'dev-mac-1',
          canManageServerSharing: false,
          canShareOwnProviderToServer: false,
          providers: [
            { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: false, busy: false, shareScope: 'account', isOwnDevice: true },
          ],
        });
      }));
      const lRoute: boolean[] = [];
      const routeStartP = VoiceInput.startListening(vi.fn(), (l) => lRoute.push(l));
      await waitFor(() => expect(lRoute).toEqual([true]));
      audio.emitSamples(new Float32Array([0.2, -0.2, 0.3, -0.3]));
      routeStartResolve();
      await expect(routeStartP).resolves.toBe(true);
      expect(streamingBridge.start).toHaveBeenCalledTimes(1);
      const startOptsA = streamingBridge.start.mock.calls[0]?.[0] as { initialPcmBase64?: string };
      expect(startOptsA?.initialPcmBase64).toBeTruthy();
      expect(Array.from(decodeBase64ToInt16Pcm(startOptsA!.initialPcmBase64!)).slice(0, 4)).toEqual([6553, -6554, 9830, -9830]);
      await VoiceInput.stopListening({ abort: true });

      // Case B: mid-session onFallback keeps hold-to-talk listening=true and passes initialPcmBase64
      streamingBridge.start.mockClear();
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-mid' });
      const lMid: boolean[] = [];
      const midStartP = VoiceInput.startListening(vi.fn(), (l) => lMid.push(l));
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsMid = FakeWebSocket.instances[0]!;
      wsMid.emitOpen();
      const sMid = JSON.parse(wsMid.sent[0]!) as { sessionId: string };
      wsMid.emitMessage({ type: 'voice.session.ready', sessionId: sMid.sessionId });
      await expect(midStartP).resolves.toBe(true);
      audio.emitSamples(new Float32Array([0.125, -0.125]));
      wsMid.emitMessage({ type: 'voice.session.error', sessionId: sMid.sessionId, code: 'helper_error' });
      await waitFor(() => expect(streamingBridge.start).toHaveBeenCalledTimes(1));
      expect(lMid).toEqual([true]); // Never flashed false during mid-session fallback!
      const startOptsB = streamingBridge.start.mock.calls[0]?.[0] as { initialPcmBase64?: string };
      expect(startOptsB?.initialPcmBase64).toBeTruthy();
      expect(Array.from(decodeBase64ToInt16Pcm(startOptsB!.initialPcmBase64!)).slice(0, 2)).toEqual([4096, -4096]);
      await VoiceInput.stopListening({ abort: true });

      // Case C: post-stop fallback before transcript uses mobile transcribePcm without calling start()
      streamingBridge.start.mockClear();
      transcribePcm.mockClear();
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-fin-mob' });
      const rFin: Array<{ text: string; isFinal: boolean }> = [];
      const finStartP = VoiceInput.startListening((t, f) => rFin.push({ text: t, isFinal: f }));
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsFin = FakeWebSocket.instances[0]!;
      wsFin.emitOpen();
      const sFin = JSON.parse(wsFin.sent[0]!) as { sessionId: string };
      wsFin.emitMessage({ type: 'voice.session.ready', sessionId: sFin.sessionId });
      await expect(finStartP).resolves.toBe(true);
      audio.emitSamples(new Float32Array([0.25, -0.25]));
      const stopFinP = VoiceInput.stopListening({ abort: false });
      await waitFor(() => expect(wsFin.sent.some((s) => JSON.parse(s).type === 'voice.session.stop')).toBe(true));
      wsFin.emitMessage({ type: 'voice.session.error', sessionId: sFin.sessionId, code: 'helper_error' });
      await stopFinP;
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).toHaveBeenCalledTimes(1);
      expect(transcribePcm).toHaveBeenCalledWith(
        expect.objectContaining({ hotwords: ['Kubernetes', '库伯'] }),
      );
      expect(rFin).toEqual([{ text: '离线兜底识别结果', isFinal: true }]);

      // Case D: older mobile shell without transcribePcm in PluginHeaders never invokes transcribePcm and never hangs stopListening
      setupMobileCaps(false);
      transcribePcm.mockClear();
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-old-shell' });
      const oldStartP = VoiceInput.startListening(vi.fn());
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsOld = FakeWebSocket.instances[0]!;
      wsOld.emitOpen();
      const sOld = JSON.parse(wsOld.sent[0]!) as { sessionId: string };
      wsOld.emitMessage({ type: 'voice.session.ready', sessionId: sOld.sessionId });
      await expect(oldStartP).resolves.toBe(true);
      audio.emitSamples(new Float32Array([0.25, -0.25]));
      const stopOldP = VoiceInput.stopListening({ abort: false });
      await waitFor(() => expect(wsOld.sent.some((s) => JSON.parse(s).type === 'voice.session.stop')).toBe(true));
      wsOld.emitMessage({ type: 'voice.session.error', sessionId: sOld.sessionId, code: 'helper_error' });
      await expect(stopOldP).resolves.toBeUndefined();
      expect(transcribePcm).not.toHaveBeenCalled();

      // Case E: PC App post-stop fallback routes via startListening({ initialPcmBase64, finalizeOnly: true })
      const pcEvents: Set<(ev: any) => void> = new Set();
      const pcStartListening = vi.fn(async () => {
        queueMicrotask(() => {
          for (const cb of pcEvents) {
            cb({ type: 'start' });
            cb({ type: 'result', text: 'PC 本地兜底结果', isFinal: true });
            cb({ type: 'end' });
          }
        });
        return { ok: true };
      });
      vi.stubGlobal('Capacitor', { isNativePlatform: () => false });
      (globalThis as any).__IMCODES_PC_APP__ = {
        isElectron: true,
        voice: {
          isNativeSpeechSupported: () => true,
          supportsPcmFinalize: true,
          getPermissions: async () => ({ mic: 'granted', speech: 'granted', speechAvailable: true }),
          requestPermissions: async () => ({ mic: 'granted', speech: 'granted', speechAvailable: true }),
          startListening: pcStartListening,
          stopListening: vi.fn(async () => {}),
          subscribe: (cb: (ev: any) => void) => {
            pcEvents.add(cb);
            return () => pcEvents.delete(cb);
          },
        },
      };
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-pc-fin' });
      const rPc: Array<{ text: string; isFinal: boolean }> = [];
      const pcStartP = VoiceInput.startListening((t, f) => rPc.push({ text: t, isFinal: f }));
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsPc = FakeWebSocket.instances[0]!;
      wsPc.emitOpen();
      const sPc = JSON.parse(wsPc.sent[0]!) as { sessionId: string };
      wsPc.emitMessage({ type: 'voice.session.ready', sessionId: sPc.sessionId });
      await expect(pcStartP).resolves.toBe(true);
      audio.emitSamples(new Float32Array([0.1, -0.1]));
      const stopPcP = VoiceInput.stopListening({ abort: false });
      await waitFor(() => expect(wsPc.sent.some((s) => JSON.parse(s).type === 'voice.session.stop')).toBe(true));
      wsPc.emitMessage({ type: 'voice.session.error', sessionId: sPc.sessionId, code: 'helper_error' });
      await stopPcP;
      expect(pcStartListening).toHaveBeenCalledWith(
        expect.objectContaining({
          finalizeOnly: true,
          initialPcmBase64: expect.any(String),
          hotwords: ['Kubernetes', '库伯'],
        }),
      );
      expect(rPc).toEqual([{ text: 'PC 本地兜底结果', isFinal: true }]);
    } finally {
      delete (streamingBridge as Record<string, unknown>).transcribePcm;
      delete (globalThis as any).__IMCODES_PC_APP__;
      VoiceInput.setVoiceRecognitionEngine('builtin');
      resetVoiceHotwordsScopeForTesting();
      await VoiceInput.stopListening({ abort: true });
    }
  });

  it('preserves speech across delayed route, pre-ready errors, repeated stop during native prime drain, tail rawPcmChunk drain, and old/system PC bridges', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const transcribePcm = vi.fn(async (opts: { pcmBase64: string; language?: string }) => {
      const pcm = decodeBase64ToInt16Pcm(opts.pcmBase64);
      return { text: `pcm:${pcm.length}:${pcm[0] ?? 0}:${pcm[pcm.length - 1] ?? 0}` };
    });

    const installMobileShell = () => {
      VoiceInput.setVoiceRecognitionEngine('builtin');
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'transcribePcm', rtype: 'promise' },
              { name: 'startRawPcmCapture', rtype: 'promise' },
              { name: 'stopRawPcmCapture', rtype: 'promise' },
            ],
          },
        ],
      });
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.start.mockResolvedValue({});
      streamingBridge.stop.mockResolvedValue(undefined);
      (streamingBridge as Record<string, unknown>).transcribePcm = transcribePcm;
    };

    try {
      // 1A. P0-1a (route unresolved -> release -> remote WS pre-ready error): must invoke transcribePcm ONCE.
      installMobileShell();
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: 0,
        providers: [
          { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: false, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      let resolveDelayedRoute!: () => void;
      apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(() => new Promise((res) => {
        resolveDelayedRoute = () => res({
          primaryDeviceId: 'dev-mac-1',
          canManageServerSharing: false,
          canShareOwnProviderToServer: false,
          providers: [
            { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
          ],
        });
      }));
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-pre-ready-err' });
      const resultsPreReady: Array<{ text: string; isFinal: boolean }> = [];
      const startPreP = VoiceInput.startListening((t, f) => resultsPreReady.push({ text: t, isFinal: f }));
      await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(1));
      audio.emitSamples(new Float32Array([0.5, -0.5]));
      // User releases button normally BEFORE route resolves or WS reaches ready!
      const stopPreP = VoiceInput.stopListening({ abort: false });
      resolveDelayedRoute();
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsPre = FakeWebSocket.instances[0]!;
      wsPre.emitOpen();
      const sPre = JSON.parse(wsPre.sent[0]!) as { sessionId: string };
      wsPre.emitMessage({ type: 'voice.session.error', sessionId: sPre.sessionId, code: 'helper_error' });
      await expect(startPreP).resolves.toBe(false);
      await expect(stopPreP).resolves.toBeUndefined();
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).toHaveBeenCalledTimes(1);
      expect(resultsPreReady).toHaveLength(1);
      expect(resultsPreReady[0]!.isFinal).toBe(true);
      expect(resultsPreReady[0]!.text).toContain('16384:-16384');

      // 1B. P0-1a (captureStarted already fired while WS awaiting ready -> user releases -> pre-ready voice.session.error):
      // Must ALSO invoke transcribePcm ONCE without opening live local mic!
      FakeWebSocket.instances.length = 0;
      transcribePcm.mockClear();
      streamingBridge.start.mockClear();
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-capture-started-pre-ready-err' });
      const resultsCapStarted: Array<{ text: string; isFinal: boolean }> = [];
      const startCapP = VoiceInput.startListening((t, f) => resultsCapStarted.push({ text: t, isFinal: f }));
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsCap = FakeWebSocket.instances[0]!;
      wsCap.emitOpen();
      audio.emitSamples(new Float32Array([0.375, -0.375]));
      // User releases BEFORE voice.session.ready (after onCaptureStarted already promoted _activeRemoteSession)
      const stopCapP = VoiceInput.stopListening({ abort: false });
      const sCap = JSON.parse(wsCap.sent[0]!) as { sessionId: string };
      wsCap.emitMessage({ type: 'voice.session.error', sessionId: sCap.sessionId, code: 'helper_error' });
      await expect(startCapP).resolves.toBe(false);
      await expect(stopCapP).resolves.toBeUndefined();
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).toHaveBeenCalledTimes(1);
      expect(resultsCapStarted).toHaveLength(1);
      expect(resultsCapStarted[0]!.text).toContain('12288:-12288');

      // 2. P0-1b & P0-2: Native rawPcmCapture with deferred stopRawPcmCapture emitting final tail chunk + repeated stopListening({ abort: false }) during drain.
      FakeWebSocket.instances.length = 0;
      transcribePcm.mockClear();
      streamingBridge.start.mockClear();
      let resolveNativeStop!: () => void;
      const tailChunk = new Int16Array([777, -888]);
      const startRawPcmCapture = vi.fn(async () => {});
      const stopRawPcmCapture = vi.fn(() => new Promise<void>((res) => {
        resolveNativeStop = () => {
          streamingBridge.listeners.rawPcmChunk?.({
            pcmBase64: encodeInt16PcmToBase64(tailChunk),
            level: 0.3,
          });
          res();
        };
      }));
      streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
        streamingBridge.listeners[name] = fn;
        return { remove: vi.fn(async () => {}) };
      });
      Object.assign(streamingBridge, { startRawPcmCapture, stopRawPcmCapture });

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: 0,
        providers: [
          { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: false, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      let resolveRouteLocal!: () => void;
      apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(() => new Promise((res) => {
        resolveRouteLocal = () => res({
          primaryDeviceId: 'dev-mac-1',
          canManageServerSharing: false,
          canShareOwnProviderToServer: false,
          providers: [
            { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: false, busy: false, shareScope: 'account', isOwnDevice: true },
          ],
        });
      }));
      const resultsSlowDrain: Array<{ text: string; isFinal: boolean }> = [];
      const slowStartP = VoiceInput.startListening((t, f) => resultsSlowDrain.push({ text: t, isFinal: f }));
      await waitFor(() => expect(startRawPcmCapture).toHaveBeenCalledTimes(1));
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([111, -111])),
        level: 0.2,
      });
      // Release normally, AND trigger a duplicate normal stopListening({ abort: false }) while stopRawPcmCapture is still pending.
      const stop1P = VoiceInput.stopListening({ abort: false });
      const stop2P = VoiceInput.stopListening({ abort: false });
      resolveRouteLocal();
      await waitFor(() => expect(stopRawPcmCapture).toHaveBeenCalledTimes(1));
      resolveNativeStop();
      await expect(slowStartP).resolves.toBe(false);
      await Promise.all([stop1P, stop2P]);
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).toHaveBeenCalledTimes(1);
      // Tail chunk emitted inside stopRawPcmCapture MUST be present alongside pre-stop chunk!
      expect(resultsSlowDrain).toEqual([{ text: 'pcm:4:111:-888', isFinal: true }]);

      // 3. P0-2 mid-session ws.close fallback also drains tail rawPcmChunk emitted inside stopRawPcmCapture.
      FakeWebSocket.instances.length = 0;
      transcribePcm.mockClear();
      streamingBridge.start.mockClear();
      const midTail = new Int16Array([999, -999]);
      (streamingBridge as Record<string, unknown>).stopRawPcmCapture = vi.fn(async () => {
        streamingBridge.listeners.rawPcmChunk?.({
          pcmBase64: encodeInt16PcmToBase64(midTail),
          level: 0.25,
        });
      });
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-mid-tail' });
      const midTailStartP = VoiceInput.startListening(vi.fn());
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsMidTail = FakeWebSocket.instances[0]!;
      wsMidTail.emitOpen();
      const sMidTail = JSON.parse(wsMidTail.sent[0]!) as { sessionId: string };
      wsMidTail.emitMessage({ type: 'voice.session.ready', sessionId: sMidTail.sessionId });
      await expect(midTailStartP).resolves.toBe(true);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([222, -222])),
        level: 0.2,
      });
      wsMidTail.close(1006, 'drop');
      await waitFor(() => expect(streamingBridge.start).toHaveBeenCalledTimes(1));
      const midPcm = decodeBase64ToInt16Pcm((streamingBridge.start.mock.calls[0]?.[0] as { initialPcmBase64: string }).initialPcmBase64);
      expect(Array.from(midPcm)).toEqual([222, -222, 999, -999]);
      await VoiceInput.stopListening({ abort: true });

      // 4. P0-1 abort while native prime drain is pending must NOT run local transcription.
      transcribePcm.mockClear();
      let resolveAbortDrain!: () => void;
      (streamingBridge as Record<string, unknown>).startRawPcmCapture = vi.fn(async () => {});
      (streamingBridge as Record<string, unknown>).stopRawPcmCapture = vi.fn(() => new Promise<void>((res) => {
        resolveAbortDrain = () => {
          streamingBridge.listeners.rawPcmChunk?.({
            pcmBase64: encodeInt16PcmToBase64(new Int16Array([333, -333])),
            level: 0.2,
          });
          res();
        };
      }));
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: 0,
        providers: [
          { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: false, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
        primaryDeviceId: 'dev-mac-1',
        canManageServerSharing: false,
        canShareOwnProviderToServer: false,
        providers: [
          { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: false, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      const abortStartP = VoiceInput.startListening(vi.fn());
      await waitFor(() => expect((streamingBridge as any).startRawPcmCapture).toHaveBeenCalledTimes(1));
      const abortStopP = VoiceInput.stopListening({ abort: true });
      await waitFor(() => expect((streamingBridge as any).stopRawPcmCapture).toHaveBeenCalledTimes(1));
      resolveAbortDrain();
      await abortStartP;
      await abortStopP;
      expect(transcribePcm).not.toHaveBeenCalled();

      // 5. P0-3: Old PC App bridge without supportsPcmFinalize/finalizePcmListening NEVER calls startListening/requestPermissions on post-stop fallback;
      // and new PC App bridge uses finalizePcmListening directly (except 'system' speech model).
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      vi.stubGlobal('Capacitor', { isNativePlatform: () => false });
      const oldPcStart = vi.fn(async () => ({ ok: true }));
      const oldPcReqPerm = vi.fn(async () => ({ mic: 'granted', speech: 'granted', speechAvailable: true }));
      (globalThis as any).__IMCODES_PC_APP__ = {
        isElectron: true,
        voice: {
          isNativeSpeechSupported: () => true,
          getPermissions: async () => ({ mic: 'granted', speech: 'granted', speechAvailable: true }),
          requestPermissions: oldPcReqPerm,
          startListening: oldPcStart,
          stopListening: vi.fn(async () => {}),
          subscribe: () => () => {},
        },
      };
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-old-pc' });
      const oldPcStartP = VoiceInput.startListening(vi.fn());
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsOldPc = FakeWebSocket.instances[0]!;
      wsOldPc.emitOpen();
      const sOldPc = JSON.parse(wsOldPc.sent[0]!) as { sessionId: string };
      wsOldPc.emitMessage({ type: 'voice.session.ready', sessionId: sOldPc.sessionId });
      await expect(oldPcStartP).resolves.toBe(true);
      audio.emitSamples(new Float32Array([0.2, -0.2]));
      const oldPcStopP = VoiceInput.stopListening({ abort: false });
      await waitFor(() => expect(wsOldPc.sent.some((s) => JSON.parse(s).type === 'voice.session.stop')).toBe(true));
      wsOldPc.emitMessage({ type: 'voice.session.error', sessionId: sOldPc.sessionId, code: 'helper_error' });
      await expect(oldPcStopP).resolves.toBeUndefined();
      expect(oldPcStart).not.toHaveBeenCalled();
      expect(oldPcReqPerm).not.toHaveBeenCalled();

      // New PC App bridge: prefers finalizePcmListening over startListening, and skips when PC speech model is 'system'.
      setProjectVoiceHotwordsRaw('proj-pcm-hw', 'Kubernetes\n库伯 => Kubernetes');
      setActiveVoiceHotwordProject('proj-pcm-hw');
      let pcModelChoice: 'qwen3-0.6b' | 'system' = 'qwen3-0.6b';
      const newPcEvents = new Set<(ev: any) => void>();
      const newPcStart = vi.fn(async () => ({ ok: true }));
      const newPcFinalize = vi.fn(async () => {
        queueMicrotask(() => {
          for (const cb of newPcEvents) {
            cb({ type: 'start' });
            cb({ type: 'result', text: 'PC finalizePcmListening result', isFinal: true });
            cb({ type: 'end' });
          }
        });
        return { ok: true };
      });
      (globalThis as any).__IMCODES_PC_APP__ = {
        isElectron: true,
        voice: {
          isNativeSpeechSupported: () => true,
          supportsPcmFinalize: true,
          getSpeechModel: async () => pcModelChoice,
          getPermissions: async () => ({ mic: 'granted', speech: 'granted', speechAvailable: true }),
          requestPermissions: oldPcReqPerm,
          startListening: newPcStart,
          finalizePcmListening: newPcFinalize,
          stopListening: vi.fn(async () => {}),
          subscribe: (cb: (ev: any) => void) => {
            newPcEvents.add(cb);
            return () => newPcEvents.delete(cb);
          },
        },
      };
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-new-pc' });
      const newPcRes: Array<{ text: string; isFinal: boolean }> = [];
      const newPcStartP = VoiceInput.startListening((t, f) => newPcRes.push({ text: t, isFinal: f }));
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsNewPc = FakeWebSocket.instances[0]!;
      wsNewPc.emitOpen();
      const sNewPc = JSON.parse(wsNewPc.sent[0]!) as { sessionId: string };
      wsNewPc.emitMessage({ type: 'voice.session.ready', sessionId: sNewPc.sessionId });
      await expect(newPcStartP).resolves.toBe(true);
      audio.emitSamples(new Float32Array([0.3, -0.3]));
      const newPcStopP = VoiceInput.stopListening({ abort: false });
      await waitFor(() => expect(wsNewPc.sent.some((s) => JSON.parse(s).type === 'voice.session.stop')).toBe(true));
      wsNewPc.emitMessage({ type: 'voice.session.error', sessionId: sNewPc.sessionId, code: 'helper_error' });
      await newPcStopP;
      expect(newPcFinalize).toHaveBeenCalledTimes(1);
      expect(newPcFinalize).toHaveBeenCalledWith(
        expect.objectContaining({ hotwords: ['Kubernetes', '库伯'] }),
      );
      expect(newPcStart).not.toHaveBeenCalled();
      expect(newPcRes).toEqual([{ text: 'PC finalizePcmListening result', isFinal: true }]);

      // 'system' model never enters offline PCM finalize path on PC App.
      newPcFinalize.mockClear();
      pcModelChoice = 'system';
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-sys-skip' });
      const sysStartP = VoiceInput.startListening(vi.fn());
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsSys = FakeWebSocket.instances[0]!;
      wsSys.emitOpen();
      const sSys = JSON.parse(wsSys.sent[0]!) as { sessionId: string };
      wsSys.emitMessage({ type: 'voice.session.ready', sessionId: sSys.sessionId });
      await expect(sysStartP).resolves.toBe(true);
      audio.emitSamples(new Float32Array([0.3, -0.3]));
      const sysStopP = VoiceInput.stopListening({ abort: false });
      await waitFor(() => expect(wsSys.sent.some((s) => JSON.parse(s).type === 'voice.session.stop')).toBe(true));
      wsSys.emitMessage({ type: 'voice.session.error', sessionId: sSys.sessionId, code: 'helper_error' });
      await expect(sysStopP).resolves.toBeUndefined();
      expect(newPcFinalize).not.toHaveBeenCalled();
      expect(newPcStart).not.toHaveBeenCalled();

      // Direct PC App voice.startListening receives hotwords [规范词, 触发词]
      resetRemoteVoiceClientForTesting(null);
      const directPcStartP = VoiceInput.startListening(vi.fn());
      await waitFor(() => expect(newPcStart).toHaveBeenCalledTimes(1));
      expect(newPcStart).toHaveBeenCalledWith(
        expect.objectContaining({ hotwords: ['Kubernetes', '库伯'] }),
      );
      await VoiceInput.stopListening({ abort: true });
    } finally {
      delete (streamingBridge as Record<string, unknown>).transcribePcm;
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      delete (globalThis as any).__IMCODES_PC_APP__;
      VoiceInput.setVoiceRecognitionEngine('builtin');
      resetVoiceHotwordsScopeForTesting();
      await VoiceInput.stopListening({ abort: true });
    }
  });

  it('locks terminal failure across native drain against late voice.session.ready, late result, and async prime startup', async () => {
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-1',
      fetchedAt: Date.now(),
      providers: [
        { deviceId: 'dev-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
      ],
    });
    const listeners = new Map<string, Array<(ev: any) => void>>();
    let resolveStop!: () => void;
    let resolveStart!: () => void;
    let deferredStart = false;
    const prevAddListener = streamingBridge.addListener.getMockImplementation();
    const stopRawPcmCapture = vi.fn(() => new Promise<void>((res) => { resolveStop = res; }));
    const startRawPcmCapture = vi.fn(() => {
      if (!deferredStart) return Promise.resolve();
      return new Promise<void>((res) => { resolveStart = res; });
    });
    streamingBridge.addListener.mockImplementation(async (eventName: string, cb: (ev: any) => void) => {
      const list = listeners.get(eventName) ?? [];
      list.push(cb);
      listeners.set(eventName, list);
      return {
        remove: vi.fn(async () => {
          const cur = listeners.get(eventName) ?? [];
          listeners.set(eventName, cur.filter((x) => x !== cb));
        }),
      };
    });
    Object.assign(streamingBridge, { startRawPcmCapture, stopRawPcmCapture });
    const emitChunk = (samples: number[]) => {
      const pcmBase64 = encodeInt16PcmToBase64(Int16Array.from(samples));
      for (const cb of [...(listeners.get('rawPcmChunk') ?? [])]) {
        cb({ pcmBase64, level: 0.4 });
      }
    };
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });

    try {
      // A: Auditor's exact P0-1 repro: readyTimeoutMs=100 fires and sends abort; while native stopRawPcmCapture
      // is still pending, a late voice.session.ready arrives, followed by a tail [777, -888] chunk before resolveStop().
      // Expected: { ok: false, reason: 'ready_timeout', bufferedPcm: Int16Array([111, -111, 777, -888]) } (NOT { ok: true }).
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-late-ready' });
      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      await waitFor(() => expect(startRawPcmCapture).toHaveBeenCalledTimes(1));
      emitChunk([111, -111]);

      const sessionP = startRemoteVoiceSession({
        targetDeviceId: 'dev-1',
        readyTimeoutMs: 100,
        onResult: vi.fn(),
        onError: vi.fn(),
        onEnd: vi.fn(),
        onFallback: vi.fn(),
      });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };

      await waitFor(() => expect(ws1.sent.some((raw) => JSON.parse(raw).type === 'voice.session.abort')).toBe(true));
      expect(stopRawPcmCapture).toHaveBeenCalledTimes(1);

      // Late ready arrives DURING native drain -> must be ignored because termination was already locked.
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
      emitChunk([777, -888]);
      resolveStop();

      const res1 = await sessionP;
      expect(res1.ok).toBe(false);
      if (!res1.ok) {
        expect(res1.reason).toBe('ready_timeout');
        expect(Array.from(res1.bufferedPcm ?? [])).toEqual([111, -111, 777, -888]);
      }

      // B: Async native startRawPcmCapture() inside prime where voice.session.error arrives BEFORE start resolves.
      // Must preserve pre-error & drain-tail chunks without setupFailed clearing prime.pcmQueue prematurely.
      listeners.clear();
      startRawPcmCapture.mockClear();
      stopRawPcmCapture.mockClear();
      deferredStart = true;
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-async-prime' });
      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      await waitFor(() => expect(startRawPcmCapture).toHaveBeenCalledTimes(1));

      const asyncPrimeP = startRemoteVoiceSession({
        targetDeviceId: 'dev-1',
        readyTimeoutMs: 2000,
        onResult: vi.fn(),
        onError: vi.fn(),
        onEnd: vi.fn(),
        onFallback: vi.fn(),
      });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws2 = FakeWebSocket.instances[0]!;
      ws2.emitOpen();
      const s2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };

      // Emit pre-error chunk while startRawPcmCapture is still pending, then fail WS before ready.
      emitChunk([111, -111]);
      ws2.emitMessage({ type: 'voice.session.error', sessionId: s2.sessionId, code: 'upstream_down' });
      // Resolve async native start; stopRawPcmCapture runs inside prime.stopOnReady drain, receives tail, then resolves.
      resolveStart();
      await waitFor(() => expect(stopRawPcmCapture).toHaveBeenCalledTimes(1));
      emitChunk([777, -888]);
      resolveStop();

      const res2 = await asyncPrimeP;
      expect(res2.ok).toBe(false);
      if (!res2.ok) {
        expect(res2.reason).toBe('upstream_down');
        expect(Array.from(res2.bufferedPcm ?? [])).toEqual([111, -111, 777, -888]);
      }

      // C: Mid-session error followed by late voice.session.result during native drain does NOT wipe fallbackPcmQueue.
      listeners.clear();
      startRawPcmCapture.mockClear();
      stopRawPcmCapture.mockClear();
      deferredStart = false;
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-late-result' });
      const onResultC = vi.fn();
      const onFallbackC = vi.fn(() => true);
      const midSessionP = startRemoteVoiceSession({
        targetDeviceId: 'dev-1',
        readyTimeoutMs: 2000,
        onResult: onResultC,
        onError: vi.fn(),
        onEnd: vi.fn(),
        onFallback: onFallbackC,
      });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws3 = FakeWebSocket.instances[0]!;
      ws3.emitOpen();
      const s3 = JSON.parse(ws3.sent[0]!) as { sessionId: string };
      ws3.emitMessage({ type: 'voice.session.ready', sessionId: s3.sessionId });
      await expect(midSessionP).resolves.toMatchObject({ ok: true });
      await waitFor(() => expect(startRawPcmCapture).toHaveBeenCalledTimes(1));
      emitChunk([222, -222]);

      ws3.emitMessage({ type: 'voice.session.error', sessionId: s3.sessionId, code: 'asr_crash' });
      // Late result during drain must be ignored so onFallback receives preserved PCM.
      ws3.emitMessage({ type: 'voice.session.result', sessionId: s3.sessionId, text: 'stale late text', isFinal: true });
      emitChunk([333, -333]);
      resolveStop();

      await waitFor(() => expect(onFallbackC).toHaveBeenCalledTimes(1));
      expect(onResultC).not.toHaveBeenCalled();
      expect(Array.from(onFallbackC.mock.calls[0]?.[1]?.bufferedPcm ?? [])).toEqual([222, -222, 333, -333]);
    } finally {
      if (prevAddListener) {
        streamingBridge.addListener.mockImplementation(prevAddListener);
      }
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      vi.unstubAllGlobals();
    }
  });

  it('latches unsupported on Capacitor UNIMPLEMENTED inside primeRemoteVoiceCapture, completes via getUserMedia without local fallback, and skips native probe on subsequent utterances', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    const startRawPcmCapture = vi.fn(async () => {
      const err = new Error('"StreamingSpeech.startRawPcmCapture()" is not implemented on ios') as Error & { code?: string };
      err.code = 'UNIMPLEMENTED';
      throw err;
    });
    const stopRawPcmCapture = vi.fn(async () => {});
    Object.assign(streamingBridge, { startRawPcmCapture, stopRawPcmCapture });

    try {
      // Utterance 1: prime hits UNIMPLEMENTED -> latches unsupported + seamlessly falls back to getUserMedia -> WS session succeeds without onFallback
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-unimpl-1' });
      const onPrimeErr = vi.fn();
      const onFallback = vi.fn(() => true);
      const onResult = vi.fn();
      expect(primeRemoteVoiceCapture({ allowPrompt: true, onError: onPrimeErr })).toBe(true);

      const sessionP1 = startRemoteVoiceSession({
        targetDeviceId: 'dev-m3',
        onResult,
        onError: vi.fn(),
        onEnd: vi.fn(),
        onFallback,
        getWsBaseUrl: () => 'https://relay.example',
      });

      await waitFor(() => expect(startRawPcmCapture).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(fake.getUserMedia).toHaveBeenCalledTimes(1));
      expect(getNativeRawPcmCapture()).toBeNull();
      expect(onPrimeErr).not.toHaveBeenCalled();

      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const start1 = JSON.parse(ws1.sent[0]!) as { type: string; sessionId: string };
      expect(start1.type).toBe('voice.session.start');
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: start1.sessionId });
      const res1 = await sessionP1;
      expect(res1.ok).toBe(true);
      if (res1.ok) {
        fake.emitSamples(new Float32Array(2048).fill(0.25));
        const audioFrames = ws1.sent
          .map((raw) => JSON.parse(raw) as { type: string; sessionId: string; pcmBase64?: string })
          .filter((f) => f.type === 'voice.session.audio' && f.sessionId === start1.sessionId);
        expect(audioFrames.length).toBeGreaterThan(0);
        const streamedPcm = audioFrames.flatMap((f) => Array.from(decodeBase64ToInt16Pcm(f.pcmBase64!)));
        expect(streamedPcm.length).toBeGreaterThanOrEqual(1600);
        expect(streamedPcm.every((sample) => sample > 7000 && sample < 9000)).toBe(true);
        ws1.emitMessage({ type: 'voice.session.result', sessionId: start1.sessionId, text: 'hello m3', isFinal: true });
        ws1.emitMessage({ type: 'voice.session.end', sessionId: start1.sessionId });
        await res1.handle.stop(false);
      }
      expect(onResult).toHaveBeenCalledWith('hello m3', true);
      expect(onFallback).not.toHaveBeenCalled();

      // Utterance 2: subsequent prime + session skip startRawPcmCapture entirely and open getUserMedia directly
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-unimpl-2' });
      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      const sessionP2 = startRemoteVoiceSession({
        targetDeviceId: 'dev-m3',
        onResult: vi.fn(),
        onError: vi.fn(),
        onEnd: vi.fn(),
        onFallback: vi.fn(),
        getWsBaseUrl: () => 'https://relay.example',
      });
      await waitFor(() => expect(fake.getUserMedia).toHaveBeenCalledTimes(2));
      expect(startRawPcmCapture).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws2 = FakeWebSocket.instances[0]!;
      ws2.emitOpen();
      const start2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
      ws2.emitMessage({ type: 'voice.session.ready', sessionId: start2.sessionId });
      await expect(sessionP2).resolves.toMatchObject({ ok: true });
      if ((await sessionP2).ok) {
        await (await sessionP2 as { ok: true; handle: { stop: (a?: boolean) => Promise<void> } }).handle.stop(true);
      }
    } finally {
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      vi.unstubAllGlobals();
    }
  });

  it('respects permission denial, abort teardown, and quick tap stopOnReady boundaries during native UNIMPLEMENTED fallback', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'android',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    const stopRawPcmCapture = vi.fn(async () => {});

    try {
      // A: Permission denied in native prime must NOT latch unsupported and must NOT call getUserMedia
      const startPermDenied = vi.fn(async () => {
        throw new Error('Microphone permission denied');
      });
      Object.assign(streamingBridge, { startRawPcmCapture: startPermDenied, stopRawPcmCapture });
      const onPrimeErrA = vi.fn();
      expect(primeRemoteVoiceCapture({ allowPrompt: true, onError: onPrimeErrA })).toBe(true);
      await waitFor(() => expect(onPrimeErrA).toHaveBeenCalledWith('Microphone permission denied', true));
      expect(fake.getUserMedia).not.toHaveBeenCalled();
      expect(getNativeRawPcmCapture()).not.toBeNull();

      // B: Cancellation while getUserMedia fallback is pending stops acquired tracks immediately without leaking mic
      resetRemoteVoiceClientForTesting();
      let resolveNativeUnimpl!: () => void;
      const startDeferredUnimpl = vi.fn(() => new Promise<void>((_, rej) => {
        resolveNativeUnimpl = () => rej(Object.assign(new Error('not implemented'), { code: 'UNIMPLEMENTED' }));
      }));
      let resolveGum!: (stream: MediaStream) => void;
      const leakedTrackStop = vi.fn();
      const delayedStream = { getTracks: () => [{ stop: leakedTrackStop }] } as unknown as MediaStream;
      fake.getUserMedia.mockImplementationOnce(() => new Promise((res) => { resolveGum = res; }));
      Object.assign(streamingBridge, { startRawPcmCapture: startDeferredUnimpl, stopRawPcmCapture });

      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      await waitFor(() => expect(startDeferredUnimpl).toHaveBeenCalledTimes(1));
      resolveNativeUnimpl();
      await waitFor(() => expect(fake.getUserMedia).toHaveBeenCalledTimes(1));
      cancelRemoteVoiceCapturePrime();
      resolveGum(delayedStream);
      await waitFor(() => expect(leakedTrackStop).toHaveBeenCalledTimes(1));

      // C: Quick tap (finishRemoteVoiceCapturePrime -> stopOnReady) closes capture irreversibly:
      // even if native UNIMPLEMENTED rejects late after release, it MUST NOT call getUserMedia to start a new mic after release,
      // while preserving any already-captured pre-roll PCM if adopted by startRemoteVoiceSession.
      resetRemoteVoiceClientForTesting();
      let resolveNativeQuickTap!: () => void;
      const startQuickTap = vi.fn(() => new Promise<void>((_, rej) => {
        resolveNativeQuickTap = () => rej(Object.assign(new Error('is not implemented'), { code: 'UNIMPLEMENTED' }));
      }));
      Object.assign(streamingBridge, { startRawPcmCapture: startQuickTap, stopRawPcmCapture });
      const prevAudioContextCtor = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext!;
      vi.stubGlobal('AudioContext', class QuickTapAudioContext extends prevAudioContextCtor {});

      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      await waitFor(() => expect(startQuickTap).toHaveBeenCalledTimes(1));
      // Emit pre-roll sample from native chunk before quick tap release
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array(1600).fill(16000)),
        level: 0.5,
      });
      const finishP = finishRemoteVoiceCapturePrime();
      resolveNativeQuickTap();
      await finishP;
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1); // NEVER re-acquires Web mic after release-to-send!

      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-quick-tap' });
      const quickTapSessionP = startRemoteVoiceSession({
        targetDeviceId: 'dev-m3',
        onResult: vi.fn(),
        onError: vi.fn(),
        onEnd: vi.fn(),
        onFallback: vi.fn(),
        getWsBaseUrl: () => 'https://relay.example',
      });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsQuick = FakeWebSocket.instances[0]!;
      wsQuick.emitOpen();
      const startQuick = JSON.parse(wsQuick.sent[0]!) as { sessionId: string };
      wsQuick.emitMessage({ type: 'voice.session.ready', sessionId: startQuick.sessionId });
      const quickRes = await quickTapSessionP;
      expect(quickRes.ok).toBe(true);
      const quickAudioFrames = wsQuick.sent
        .map((raw) => JSON.parse(raw) as { type: string; sessionId: string; pcmBase64?: string })
        .filter((f) => f.type === 'voice.session.audio' && f.sessionId === startQuick.sessionId);
      expect(quickAudioFrames.length).toBeGreaterThan(0);
      const quickPcm = quickAudioFrames.flatMap((f) => Array.from(decodeBase64ToInt16Pcm(f.pcmBase64!)));
      expect(quickPcm.length).toBeGreaterThanOrEqual(1600);
      expect(quickPcm.every((sample) => sample > 15000 && sample < 17000)).toBe(true);
      if (quickRes.ok) {
        await quickRes.handle.stop(true);
      }
    } finally {
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      vi.unstubAllGlobals();
    }
  });

  it('stops acquired MediaStream tracks and cleans up partial AudioContext nodes when buildRemoteAudioGraph throws after native UNIMPLEMENTED fallback', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    const stopTrackA = vi.fn();
    const stopTrackB = vi.fn();
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce({ getTracks: () => [{ stop: stopTrackA }] } as unknown as MediaStream)
      .mockResolvedValueOnce({ getTracks: () => [{ stop: stopTrackB }] } as unknown as MediaStream);
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia },
      maxTouchPoints: 0,
      language: 'en-US',
      languages: ['en-US'],
    });
    const startRawPcmCapture = vi.fn(async () => {
      throw Object.assign(new Error('"StreamingSpeech.startRawPcmCapture()" is not implemented on ios'), { code: 'UNIMPLEMENTED' });
    });
    const stopRawPcmCapture = vi.fn(async () => {});
    Object.assign(streamingBridge, { startRawPcmCapture, stopRawPcmCapture });

    try {
      // Case 1: prime fallback -> getUserMedia succeeds -> AudioContext constructor throws twice -> tracks stopped exactly once & error reported
      vi.stubGlobal('AudioContext', class ThrowingAudioContext {
        constructor() {
          throw new Error('audio_graph_failed');
        }
      });
      const onPrimeError = vi.fn();
      expect(primeRemoteVoiceCapture({ allowPrompt: true, onError: onPrimeError })).toBe(true);
      await waitFor(() => expect(onPrimeError).toHaveBeenCalledWith('audio_graph_failed', false));
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expect(stopTrackA).toHaveBeenCalledTimes(1);
      expect(getNativeRawPcmCapture()).toBeNull();
      expect(isRemoteMicPermissionKnownGranted()).toBe(true);
      cancelRemoteVoiceCapturePrime();
      expect(stopTrackA).toHaveBeenCalledTimes(1);

      // Case 2: direct startRemoteVoiceSession -> native UNIMPLEMENTED -> getUserMedia succeeds -> connect() throws mid-graph -> nodes disconnected, ctx closed, tracks stopped once
      resetRemoteVoiceClientForTesting();
      const disconnectSource = vi.fn();
      const disconnectProc = vi.fn();
      const disconnectGain = vi.fn();
      const closeCtx = vi.fn(async () => {});
      vi.stubGlobal('AudioContext', class PartialFailAudioContext {
        sampleRate = 16_000;
        state = 'running';
        destination = {};
        close = closeCtx;
        createMediaStreamSource = () => ({
          connect: () => { throw new Error('connect_failed'); },
          disconnect: disconnectSource,
        });
        createScriptProcessor = () => ({
          connect: vi.fn(),
          disconnect: disconnectProc,
          onaudioprocess: null,
        });
        createGain = () => ({
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: disconnectGain,
        });
      });

      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-graph-fail' });
      const res = await startRemoteVoiceSession({
        targetDeviceId: 'dev-m3',
        onResult: vi.fn(),
        onError: vi.fn(),
        onEnd: vi.fn(),
        onFallback: vi.fn(),
        getWsBaseUrl: () => 'https://relay.example',
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('connect_failed');
      }
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(stopTrackB).toHaveBeenCalledTimes(1);
      expect(disconnectSource).toHaveBeenCalledTimes(1);
      expect(disconnectProc).toHaveBeenCalledTimes(1);
      expect(disconnectGain).toHaveBeenCalledTimes(1);
      expect(closeCtx).toHaveBeenCalledTimes(1);
    } finally {
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      vi.unstubAllGlobals();
    }
  });

  it('uses 5000ms ready timeout, retries constrained getUserMedia once on non-permission errors, never retries permission denials, and preserves error names + sanitized fallbackNotice in VoiceOverlay', async () => {
    expect(REMOTE_VOICE_CLIENT_READY_TIMEOUT_MS).toBe(5_000);

    // 1. formatMicCaptureErrorReason preserves err.name on Error, DOMException-like objects, and plain objects
    expect(formatMicCaptureErrorReason(Object.assign(new Error('Invalid constraint'), { name: 'OverconstrainedError' }))).toBe(
      'OverconstrainedError: Invalid constraint',
    );
    expect(formatMicCaptureErrorReason({ name: 'NotFoundError', message: '' })).toBe('NotFoundError');
    expect(formatMicCaptureErrorReason(new Error('plain failure'))).toBe('plain failure');
    expect(formatMicCaptureErrorReason(null)).toBe('mic_unavailable');

    // 2. acquireRemoteMicStream retries once with { audio: true } on non-permission rejection, never on NotAllowedError/PermissionDeniedError or cancelled predicate
    const fallbackStream = { getTracks: () => [] } as unknown as MediaStream;
    const gumRetry = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Constraint failed'), { name: 'OverconstrainedError' }))
      .mockResolvedValueOnce(fallbackStream);
    await expect(acquireRemoteMicStream({ getUserMedia: gumRetry }, 'usb-mic-1')).resolves.toBe(fallbackStream);
    expect(gumRetry).toHaveBeenCalledTimes(2);
    expect(gumRetry).toHaveBeenNthCalledWith(2, { audio: true });

    for (const permName of ['NotAllowedError', 'PermissionDeniedError'] as const) {
      const gumDenied = vi.fn().mockRejectedValueOnce(
        Object.assign(new Error('Permission denied'), { name: permName }),
      );
      await expect(acquireRemoteMicStream({ getUserMedia: gumDenied }, 'usb-mic-1')).rejects.toMatchObject({
        name: permName,
      });
      expect(gumDenied).toHaveBeenCalledTimes(1);
    }

    const gumCancelledHelper = vi.fn().mockRejectedValueOnce(
      Object.assign(new Error('Constraint failed'), { name: 'OverconstrainedError' }),
    );
    await expect(
      acquireRemoteMicStream({ getUserMedia: gumCancelledHelper }, 'usb-mic-1', () => false),
    ).rejects.toMatchObject({ name: 'OverconstrainedError' });
    expect(gumCancelledHelper).toHaveBeenCalledTimes(1);

    // 2b. Entry-level primeRemoteVoiceCapture & startRemoteVoiceSession cancellation/timeout guards
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Studio Mac',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
        },
      ],
    });

    // Delayed rejection AFTER primeRemoteVoiceCapture is cancelled -> must NOT trigger { audio: true } retry
    let rejectDelayedPrime!: (err: unknown) => void;
    audio.getUserMedia.mockImplementationOnce(
      () => new Promise<MediaStream>((_res, rej) => { rejectDelayedPrime = rej; }),
    );
    const { cancelRemoteVoiceCapturePrime } = await import('../src/remote-voice-client.js');
    const primeErrs: string[] = [];
    expect(primeRemoteVoiceCapture({
      allowPrompt: true,
      onError: (r) => primeErrs.push(r),
    })).toBe(true);
    await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(1));
    cancelRemoteVoiceCapturePrime();
    rejectDelayedPrime(Object.assign(new Error('Constraint failed'), { name: 'OverconstrainedError' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(audio.getUserMedia).toHaveBeenCalledTimes(1);

    // Delayed rejection AFTER AbortSignal cancels startRemoteVoiceSession -> must NOT trigger { audio: true } retry
    audio.getUserMedia.mockClear();
    let rejectDelayedAbortSession!: (err: unknown) => void;
    audio.getUserMedia.mockImplementationOnce(
      () => new Promise<MediaStream>((_res, rej) => { rejectDelayedAbortSession = rej; }),
    );
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-abort-late' });
    const abortCtrl = new AbortController();
    const abortedSessionP = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      signal: abortCtrl.signal,
      onResult: vi.fn(),
      onError: vi.fn(),
      onEnd: vi.fn(),
      getWsBaseUrl: () => 'https://relay.example',
    });
    await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(1));
    abortCtrl.abort();
    await expect(abortedSessionP).resolves.toMatchObject({ ok: false, cancelled: true });
    rejectDelayedAbortSession(Object.assign(new Error('Constraint failed'), { name: 'OverconstrainedError' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(audio.getUserMedia).toHaveBeenCalledTimes(1);

    // Delayed rejection AFTER readyTimeoutMs terminates startRemoteVoiceSession -> must NOT trigger { audio: true } retry
    audio.getUserMedia.mockClear();
    FakeWebSocket.instances.length = 0;
    let rejectDelayedTimeoutSession!: (err: unknown) => void;
    audio.getUserMedia.mockImplementationOnce(
      () => new Promise<MediaStream>((_res, rej) => { rejectDelayedTimeoutSession = rej; }),
    );
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-timeout-late' });
    const timeoutSessionP = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      readyTimeoutMs: 40,
      onResult: vi.fn(),
      onError: vi.fn(),
      onEnd: vi.fn(),
      getWsBaseUrl: () => 'https://relay.example',
    });
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1), { interval: 5 });
    FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!.emitOpen();
    await expect(timeoutSessionP).resolves.toMatchObject({ ok: false, reason: 'ready_timeout' });
    rejectDelayedTimeoutSession(Object.assign(new Error('Constraint failed'), { name: 'OverconstrainedError' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(audio.getUserMedia).toHaveBeenCalledTimes(1);

    // Active primeRemoteVoiceCapture retries once on OverconstrainedError and succeeds, while PermissionDeniedError requests once
    audio.getUserMedia.mockClear();
    const primeFallbackStop = vi.fn();
    audio.getUserMedia
      .mockRejectedValueOnce(Object.assign(new Error('bad sample rate'), { name: 'OverconstrainedError' }))
      .mockResolvedValueOnce({ getTracks: () => [{ stop: primeFallbackStop }] } as unknown as MediaStream);
    const activePrimeStarted = vi.fn();
    expect(primeRemoteVoiceCapture({ allowPrompt: true, onCaptureStarted: activePrimeStarted })).toBe(true);
    await waitFor(() => expect(activePrimeStarted).toHaveBeenCalledTimes(1));
    expect(audio.getUserMedia).toHaveBeenCalledTimes(2);
    cancelRemoteVoiceCapturePrime();
    expect(primeFallbackStop).toHaveBeenCalledTimes(1);

    audio.getUserMedia.mockClear();
    audio.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('Denied'), { name: 'PermissionDeniedError' }));
    const permDeniedCb = vi.fn();
    expect(primeRemoteVoiceCapture({ allowPrompt: true, onError: permDeniedCb })).toBe(true);
    await waitFor(() => expect(permDeniedCb).toHaveBeenCalledWith('PermissionDeniedError: Denied', true));
    expect(audio.getUserMedia).toHaveBeenCalledTimes(1);

    // 3. startRemoteVoiceSession recovers seamlessly when constrained capture rejects non-permission and { audio: true } succeeds
    audio.getUserMedia.mockClear();
    FakeWebSocket.instances.length = 0;
    audio.getUserMedia
      .mockRejectedValueOnce(Object.assign(new Error('sampleRate unsupported'), { name: 'OverconstrainedError' }))
      .mockResolvedValueOnce({ getTracks: () => [{ stop: audio.stopTrack }] } as unknown as MediaStream);
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Studio Mac',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
        },
      ],
    });
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-retry-ok' });
    const onFallback = vi.fn();
    const onResult = vi.fn();
    const sessionP = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      onResult,
      onError: vi.fn(),
      onEnd: vi.fn(),
      onFallback,
      getWsBaseUrl: () => 'https://relay.example',
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    await waitFor(() => expect(ws.sent.length).toBeGreaterThanOrEqual(1));
    const startFrame = JSON.parse(ws.sent[0]!) as { sessionId: string };
    ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
    const res = await sessionP;
    expect(res.ok).toBe(true);
    expect(audio.getUserMedia).toHaveBeenCalledTimes(2);
    expect(onFallback).not.toHaveBeenCalled();
    ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });

    // 4. When both constrained + unconstrained fail, err.name is preserved in startRemoteVoiceSession reason
    audio.getUserMedia
      .mockRejectedValueOnce(Object.assign(new Error('bad constraint'), { name: 'OverconstrainedError' }))
      .mockRejectedValueOnce(Object.assign(new Error('device busy'), { name: 'NotReadableError' }));
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-retry-fail' });
    const failRes = await startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      onResult: vi.fn(),
      onError: vi.fn(),
      onEnd: vi.fn(),
      onFallback,
      getWsBaseUrl: () => 'https://relay.example',
    });
    expect(failRes).toMatchObject({ ok: false, reason: 'NotReadableError: device busy' });

    // 5. VoiceOverlay allowlists protocol codes / standard browser error names, strips URLs/tickets & long unspaced text, and preserves localized notice
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      providers: [],
      fallbackNotice: 'NotReadableError: https://example.invalid/?ticket=TEST_ONLY',
    });
    const overlay = render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('voice-remote-fallback-reason')).toBeTruthy());
    const reasonNode = screen.getByTestId('voice-remote-fallback-reason');
    expect(reasonNode.textContent).toBe('NotReadableError');
    expect(reasonNode.textContent).not.toContain('TEST_ONLY');
    expect(reasonNode.textContent).not.toContain('example.invalid');
    expect(screen.getByTestId('voice-remote-fallback-notice').textContent).toContain('voice.remote_fallback_notice');

    // Unknown raw URL / unbroken long string collapses to controlled generic code 'remote_start_failed'
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      providers: [],
      fallbackNotice: `https://example.invalid/?ticket=${'a'.repeat(120)}`,
    });
    await waitFor(() => expect(screen.getByTestId('voice-remote-fallback-reason').textContent).toBe('remote_start_failed'));

    // Known protocol code renders cleanly and wrapping CSS stays wired
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      providers: [],
      fallbackNotice: 'provider_offline',
    });
    await waitFor(() => expect(screen.getByTestId('voice-remote-fallback-reason').textContent).toBe('provider_offline'));
    expect(reasonNode.className).toContain('voice-remote-fallback-reason');

    // Whitespace-only / cleared notice omits empty reason badge without breaking banner
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      providers: [],
      fallbackNotice: '   \n  ',
    });
    await waitFor(() => expect(screen.queryByTestId('voice-remote-fallback-reason')).toBeNull());
    overlay.unmount();
  });

  it('detects half-open provider WS via pongTimeoutMs, handles voice.provider.ping, recovers on online/visibilitychange, and aborts deferred start on disconnect', async () => {
    vi.useFakeTimers();
    try {
      FakeWebSocket.instances.length = 0;
      let deferredResolve: ((v: { ok: boolean }) => void) | null = null;
      let startCallCount = 0;
      const startRemoteSessionMock = vi.fn(async () => {
        startCallCount += 1;
        if (startCallCount === 1) {
          return new Promise<{ ok: boolean }>((resolve) => { deferredResolve = resolve; });
        }
        return { ok: true };
      });
      const stopRemoteSessionMock = vi.fn(async () => ({ ok: true }));
      let ipcListener: ((ev: PcAppRemoteVoiceEvent) => void) | null = null;

      const controller = new RemoteVoiceProviderController({
        isSupported: () => true,
        getWsBaseUrl: () => 'https://relay.example',
        fetchTicket: async () => ({ ticket: 't-liveness' }),
        pingIntervalMs: 100,
        pongTimeoutMs: 250,
        getBridge: () => ({
          voice: {
            getRemoteProviderInfo: async () => ({
              deviceId: 'dev-half-open',
              model: 'qwen3-1.7b',
              modelLabel: 'Qwen3-ASR 1.7B',
              ready: true,
              busy: false,
            }),
            startRemoteSession: startRemoteSessionMock,
            stopRemoteSession: stopRemoteSessionMock,
            subscribeRemoteEvents: (cb) => {
              ipcListener = cb;
              return () => { ipcListener = null; };
            },
          },
        }),
      });

      await controller.start();
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(1);
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();

      // App probe ping -> immediately sends voice.provider.pong
      ws1.emitMessage({ type: 'voice.provider.ping' });
      expect(ws1.sent.some((raw) => JSON.parse(raw).type === 'voice.provider.pong')).toBe(true);

      // Healthy pong keeps ws1 alive past pongTimeoutMs (250ms)
      await vi.advanceTimersByTimeAsync(110);
      expect(ws1.sent.some((raw) => JSON.parse(raw).type === 'ping')).toBe(true);
      ws1.emitMessage({ type: 'pong' });
      await vi.advanceTimersByTimeAsync(160);
      expect(ws1.closedWith).toBeNull();
      expect(FakeWebSocket.instances).toHaveLength(1);

      // Start an in-flight session whose native startRemoteSession IPC is still pending when half-open timeout triggers!
      ws1.emitMessage({ type: 'voice.session.start', sessionId: 's-deferred', locale: 'zh-Hans', sampleRate: 16000 });
      expect(startRemoteSessionMock).toHaveBeenCalledTimes(1);

      // Stop replying pong -> after >= 250ms from last activity (voice.session.start at t=280), next pingTimer tick detects half-open WS, aborts orphaned session, closes ws1(4000), and reconnects!
      await vi.advanceTimersByTimeAsync(360);
      expect(ws1.closedWith).toMatchObject({ code: 4000, reason: 'heartbeat_timeout' });
      expect(stopRemoteSessionMock).toHaveBeenCalledWith({ sessionId: 's-deferred', abort: true });
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(2);
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.emitOpen();
      const ws2SentBeforeDeferred = ws2.sent.length;

      // Late deferred startRemoteSession resolves { ok: true } AFTER disconnect & reconnect -> triggers compensating abort and sends NOTHING to ws2!
      deferredResolve!({ ok: true });
      await vi.advanceTimersByTimeAsync(10);
      expect(stopRemoteSessionMock).toHaveBeenCalledTimes(2);
      expect(stopRemoteSessionMock).toHaveBeenLastCalledWith({ sessionId: 's-deferred', abort: true });
      ipcListener?.({ type: 'voice.session.ready', sessionId: 's-deferred' });
      ipcListener?.({ type: 'voice.session.result', sessionId: 's-deferred', text: 'stale', isFinal: true });
      expect(ws2.sent.length).toBe(ws2SentBeforeDeferred);

      // Disconnected socket waiting on backoff recovers immediately on window 'online'
      ws2.close();
      expect(FakeWebSocket.instances).toHaveLength(2);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(3);
      const ws3 = FakeWebSocket.instances[2]!;
      ws3.emitOpen();

      // And also recovers on document 'visibilitychange' while visible
      ws3.close();
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(4);
      const ws4 = FakeWebSocket.instances[3]!;
      ws4.emitOpen();

      // stop() removes window/document wake listeners cleanly
      controller.stop();
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans up CLOSING socket active session before online/visibilitychange replacement and ignores delayed old close/IPC', async () => {
    vi.useFakeTimers();
    try {
      FakeWebSocket.instances.length = 0;
      const startRemoteSessionMock = vi.fn(async () => ({ ok: true }));
      const stopRemoteSessionMock = vi.fn(async () => ({ ok: true }));
      let ipcListener: ((ev: PcAppRemoteVoiceEvent) => void) | null = null;

      const controller = new RemoteVoiceProviderController({
        isSupported: () => true,
        getWsBaseUrl: () => 'https://relay.example',
        fetchTicket: async () => ({ ticket: 't-closing-race' }),
        pingIntervalMs: 100,
        pongTimeoutMs: 250,
        getBridge: () => ({
          voice: {
            getRemoteProviderInfo: async () => ({
              deviceId: 'dev-closing-race',
              model: 'qwen3-1.7b',
              modelLabel: 'Qwen3-ASR 1.7B',
              ready: true,
              busy: false,
            }),
            startRemoteSession: startRemoteSessionMock,
            stopRemoteSession: stopRemoteSessionMock,
            subscribeRemoteEvents: (cb) => {
              ipcListener = cb;
              return () => { ipcListener = null; };
            },
          },
        }),
      });

      await controller.start();
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(1);
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();

      // Active session on ws1, then ws1 enters CLOSING (2) before its close event fires
      ws1.emitMessage({ type: 'voice.session.start', sessionId: 's-closing-1', locale: 'zh-Hans', sampleRate: 16000 });
      await vi.advanceTimersByTimeAsync(0);
      ws1.readyState = 2; // CLOSING, close event delayed until after replacement socket opens

      window.dispatchEvent(new Event('online'));
      expect(stopRemoteSessionMock).toHaveBeenCalledTimes(1);
      expect(stopRemoteSessionMock).toHaveBeenCalledWith({ sessionId: 's-closing-1', abort: true });

      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(2);
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.emitOpen();
      ws2.emitMessage({ type: 'voice.session.start', sessionId: 's-new-2', locale: 'zh-Hans', sampleRate: 16000 });
      await vi.advanceTimersByTimeAsync(0);
      const ws2SentBeforeDelayedEvents = ws2.sent.length;

      // Delayed close and delayed IPC for s-closing-1 arrive AFTER ws2 + s-new-2 are live
      ws1.readyState = FakeWebSocket.CLOSED;
      ws1.emit('close', {});
      ipcListener?.({ type: 'voice.session.ready', sessionId: 's-closing-1' });
      ipcListener?.({ type: 'voice.session.result', sessionId: 's-closing-1', text: 'stale-old', isFinal: true });
      await vi.advanceTimersByTimeAsync(20);

      expect(stopRemoteSessionMock).toHaveBeenCalledTimes(1);
      expect(ws2.closedWith).toBeNull();
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(ws2.sent.slice(ws2SentBeforeDelayedEvents)).toEqual([]);

      // s-new-2 still works normally on ws2, then visibilitychange while ws2 is CLOSING cleans up s-new-2 cleanly too
      ipcListener?.({ type: 'voice.session.ready', sessionId: 's-new-2' });
      expect(ws2.sent.slice(ws2SentBeforeDelayedEvents).map((raw) => JSON.parse(raw))).toEqual([
        { type: 'voice.session.ready', sessionId: 's-new-2' },
      ]);
      ws2.readyState = 2; // CLOSING
      document.dispatchEvent(new Event('visibilitychange'));
      expect(stopRemoteSessionMock).toHaveBeenCalledTimes(2);
      expect(stopRemoteSessionMock).toHaveBeenLastCalledWith({ sessionId: 's-new-2', abort: true });

      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(3);
      const ws3 = FakeWebSocket.instances[2]!;
      ws3.emitOpen();
      const ws3SentBefore = ws3.sent.length;
      ws2.readyState = FakeWebSocket.CLOSED;
      ws2.emit('close', {});
      ipcListener?.({ type: 'voice.session.result', sessionId: 's-new-2', text: 'stale-2', isFinal: true });
      await vi.advanceTimersByTimeAsync(20);
      expect(stopRemoteSessionMock).toHaveBeenCalledTimes(2);
      expect(FakeWebSocket.instances).toHaveLength(3);
      expect(ws3.sent.slice(ws3SentBefore)).toEqual([]);

      controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('distinguishes ws_open_timeout (socket never opens) from ready_timeout (socket opened without ready) in startRemoteVoiceSession', async () => {
    const audio = setupFakeWebAudio();
    FakeWebSocket.instances.length = 0;

    // 1. Socket stays CONNECTING past readyTimeoutMs -> 'ws_open_timeout'
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-never-open' });
    const openTimeoutP = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      readyTimeoutMs: 100,
      onResult: vi.fn(),
      onError: vi.fn(),
      onEnd: vi.fn(),
      getWsBaseUrl: () => 'https://relay.example',
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1), { interval: 5 });
    await expect(openTimeoutP).resolves.toMatchObject({ ok: false, reason: 'ws_open_timeout' });

    // 2. Socket opens and sends voice.session.start, provider never sends ready -> 'ready_timeout'
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-opened-no-ready' });
    const readyTimeoutP = startRemoteVoiceSession({
      targetDeviceId: 'dev-mac-1',
      readyTimeoutMs: 100,
      onResult: vi.fn(),
      onError: vi.fn(),
      onEnd: vi.fn(),
      getWsBaseUrl: () => 'https://relay.example',
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2), { interval: 5 });
    FakeWebSocket.instances[1]!.emitOpen();
    await expect(readyTimeoutP).resolves.toMatchObject({ ok: false, reason: 'ready_timeout' });
    expect(audio.stopTrack).toHaveBeenCalled();
  });

  it('enforces cross-account privacy gating on voice.session.start while always applying deterministic post-processing and forwarding in RemoteVoiceProviderController', async () => {
    const audio = setupFakeWebAudio();
    FakeWebSocket.instances.length = 0;
    setProjectVoiceHotwordsRaw('proj-voice', 'IM.codes\nworktree\n库伯 => Kubernetes');
    setActiveVoiceHotwordProject('proj-voice');

    // 1. Others' shared PC App + privacy OFF (default): omits hotwords in voice.session.start, still post-processes returned results
    setShareHotwordsWithOthers(false);
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'other-mac',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'other-mac',
          displayName: 'Shared Mac',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'server',
          providerKind: 'pc_app',
          isOwnDevice: false,
        },
      ],
    });
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: 'other-mac',
      canManageServerSharing: false,
      canShareOwnProviderToServer: false,
      providers: [
        {
          deviceId: 'other-mac',
          displayName: 'Shared Mac',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'server',
          providerKind: 'pc_app',
          isOwnDevice: false,
        },
      ],
    });
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-other-private' });

    const privateResults: Array<{ text: string; isFinal: boolean }> = [];
    const start1 = VoiceInput.startListening(
      (text, isFinal) => privateResults.push({ text, isFinal }),
      undefined,
      undefined,
      { projectKey: 'proj-voice' },
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1), { interval: 5 });
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    const startFrame1 = JSON.parse(ws1.sent[0]!) as Record<string, unknown>;
    expect(startFrame1.hotwords).toBeUndefined();
    expect(startFrame1.allowSharedHotwords).toBeUndefined();
    ws1.emitMessage({ type: 'voice.session.ready', sessionId: startFrame1.sessionId });
    await expect(start1).resolves.toBe(true);
    ws1.emitMessage({
      type: 'voice.session.result',
      sessionId: startFrame1.sessionId,
      text: '在库伯里用WorkTree测试',
      isFinal: true,
    });
    expect(privateResults).toEqual([{ text: '在Kubernetes里用worktree测试', isFinal: true }]);
    ws1.emitMessage({ type: 'voice.session.end', sessionId: startFrame1.sessionId });
    await VoiceInput.stopListening({ abort: true });

    // 2. Others' shared PC App + privacy ON: sends hotwords cleanly
    setShareHotwordsWithOthers(true);
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-other-shared' });
    const start2 = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: 'proj-voice' });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2), { interval: 5 });
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    const startFrame2 = JSON.parse(ws2.sent[0]!) as Record<string, unknown>;
    expect(startFrame2.hotwords).toEqual(['IM.codes', 'worktree', 'Kubernetes', '库伯']);
    expect(startFrame2.allowSharedHotwords).toBe(true);
    ws2.emitMessage({ type: 'voice.session.ready', sessionId: startFrame2.sessionId });
    await expect(start2).resolves.toBe(true);
    ws2.emitMessage({ type: 'voice.session.end', sessionId: startFrame2.sessionId });
    await VoiceInput.stopListening({ abort: true });

    // 3. Own device / HTTP ASR with privacy OFF: sends hotwords cleanly
    setShareHotwordsWithOthers(false);
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'env-default',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'env-default',
          displayName: 'Server ASR',
          model: 'whisper-1',
          modelLabel: 'Server ASR',
          ready: true,
          busy: false,
          shareScope: 'server',
          providerKind: 'http_asr',
          isOwnDevice: false,
        },
      ],
    });
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
      primaryDeviceId: 'env-default',
      canManageServerSharing: false,
      canShareOwnProviderToServer: false,
      providers: [
        {
          deviceId: 'env-default',
          displayName: 'Server ASR',
          model: 'whisper-1',
          modelLabel: 'Server ASR',
          ready: true,
          busy: false,
          shareScope: 'server',
          providerKind: 'http_asr',
          isOwnDevice: false,
        },
      ],
    });
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-http-asr' });
    const start3 = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: 'proj-voice' });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(3), { interval: 5 });
    const ws3 = FakeWebSocket.instances[2]!;
    ws3.emitOpen();
    const startFrame3 = JSON.parse(ws3.sent[0]!) as Record<string, unknown>;
    expect(startFrame3.hotwords).toEqual(['IM.codes', 'worktree', 'Kubernetes', '库伯']);
    ws3.emitMessage({ type: 'voice.session.ready', sessionId: startFrame3.sessionId });
    await expect(start3).resolves.toBe(true);
    ws3.emitMessage({ type: 'voice.session.end', sessionId: startFrame3.sessionId });
    await VoiceInput.stopListening({ abort: true });

    // 4. RemoteVoiceProviderController forwards hotwords from voice.session.start to voice.startRemoteSession
    const startRemoteSessionMock = vi.fn(async () => ({ ok: true }));
    const controller = new RemoteVoiceProviderController({
      isSupported: () => true,
      getBridge: () => ({
        voice: {
          getRemoteProviderInfo: async () => ({
            deviceId: 'dev-prov-hw',
            model: 'qwen3-1.7b',
            modelLabel: 'Qwen3-ASR 1.7B',
            ready: true,
            busy: false,
          }),
          subscribeRemoteEvents: () => () => {},
          startRemoteSession: startRemoteSessionMock,
          stopRemoteSession: async () => ({ ok: true }),
        },
      }),
      getWsBaseUrl: () => 'https://relay.example',
      fetchTicket: async () => ({ ticket: 'tkt-prov-hw' }),
      createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    await controller.start();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(4), { interval: 5 });
    const provWs = FakeWebSocket.instances[3]!;
    provWs.emitOpen();
    provWs.emitMessage({
      type: 'voice.session.start',
      sessionId: 'sess-prov-hw',
      locale: 'zh-Hans',
      sampleRate: 16000,
      hotwords: ['IM.codes', 'worktree'],
    });
    await waitFor(() => expect(startRemoteSessionMock).toHaveBeenCalledWith({
      sessionId: 'sess-prov-hw',
      locale: 'zh-Hans',
      hotwords: ['IM.codes', 'worktree'],
    }));
    controller.stop();
    expect(audio.stopTrack).toHaveBeenCalled();
  });

  it('aborts remote voice start on async account switch or logout and re-evaluates live sharing consent at WS open', async () => {
    setupFakeWebAudio();
    FakeWebSocket.instances.length = 0;

    try {
      const sharedProvider: RemoteVoiceProvidersSnapshot['providers'][number] = {
        deviceId: 'other-mac',
        displayName: 'Shared Mac',
        model: 'qwen3-1.7b',
        modelLabel: 'Qwen3-ASR 1.7B',
        ready: true,
        busy: false,
        shareScope: 'server',
        providerKind: 'pc_app',
        isOwnDevice: false,
      };
      const snapshot: RemoteVoiceProvidersSnapshot = {
        primaryDeviceId: 'other-mac',
        canManageServerSharing: false,
        canShareOwnProviderToServer: false,
        providers: [sharedProvider],
      };

      const authA = { userId: 'user-a', baseUrl: 'https://relay.example' };
      const authB = { userId: 'user-b', baseUrl: 'https://relay.example' };

      // Setup Account A (sharing disabled) and Account B (sharing enabled)
      setVoiceHotwordsAuthScope(authB);
      setShareHotwordsWithOthers(true);
      setProjectVoiceHotwordsRaw('proj-a', 'BetaB');

      setVoiceHotwordsAuthScope(authA);
      setShareHotwordsWithOthers(false);
      setProjectVoiceHotwordsRaw('proj-a', 'SecretA');

      // 1a. Switch A -> B while resolveRemoteVoiceRoute (fetchRemoteVoiceProviders) is suspended
      resetRemoteVoiceClientForTesting({ primaryDeviceId: 'other-mac', fetchedAt: 0, providers: [] });
      let resolveProviders!: (snap: RemoteVoiceProvidersSnapshot) => void;
      apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(
        () => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveProviders = res; }),
      );
      const startDuringRoute = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: 'proj-a' });
      await waitFor(() => expect(resolveProviders).toBeTypeOf('function'));
      setVoiceHotwordsAuthScope(authB);
      resolveProviders(snapshot);
      await expect(startDuringRoute).resolves.toBe(false);
      expect(apiMocks.fetchRemoteVoiceWsTicket).not.toHaveBeenCalled();
      expect(FakeWebSocket.instances).toHaveLength(0);

      // 1b. Switch A -> B while fetchRemoteVoiceWsTicket is suspended (after capturing A's hotwords):
      //     no WebSocket or voice.session.start is sent with A's hotwords + B's consent.
      setVoiceHotwordsAuthScope(authA);
      resetRemoteVoiceClientForTesting({ primaryDeviceId: 'other-mac', fetchedAt: Date.now(), providers: [sharedProvider] });
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(snapshot);
      let resolveTicket1!: (v: { ticket: string }) => void;
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementationOnce(
        () => new Promise<{ ticket: string }>((res) => { resolveTicket1 = res; }),
      );
      const startDuringTicket = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: 'proj-a' });
      await waitFor(() => expect(resolveTicket1).toBeTypeOf('function'));
      setVoiceHotwordsAuthScope(authB);
      resolveTicket1({ ticket: 'tkt-race-ab' });
      await expect(startDuringTicket).resolves.toBe(false);
      expect(FakeWebSocket.instances).toHaveLength(0);

      // 1c. Logout (user-a -> null) after WS created but before open: voice.session.start is never sent
      setVoiceHotwordsAuthScope(authA);
      setShareHotwordsWithOthers(true);
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-logout-open' });
      const startBeforeOpen = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: 'proj-a' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsLogout = FakeWebSocket.instances[0]!;
      setVoiceHotwordsAuthScope(null);
      wsLogout.emitOpen();
      await expect(startBeforeOpen).resolves.toBe(false);
      expect(wsLogout.sent).toEqual([]);

      // 2. Same account toggles sharing true -> false while fetchTicket is suspended:
      //    voice.session.start reads live privacy flag at WS open and omits hotwords & allowSharedHotwords.
      setVoiceHotwordsAuthScope(authA);
      setShareHotwordsWithOthers(true);
      let resolveTicket2!: (v: { ticket: string }) => void;
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementationOnce(
        () => new Promise<{ ticket: string }>((res) => { resolveTicket2 = res; }),
      );
      const startConsentRevoke = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: 'proj-a' });
      await waitFor(() => expect(resolveTicket2).toBeTypeOf('function'));
      setShareHotwordsWithOthers(false);
      resolveTicket2({ ticket: 'tkt-consent-revoked' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
      const wsConsent = FakeWebSocket.instances[1]!;
      wsConsent.emitOpen();
      const consentFrame = JSON.parse(wsConsent.sent[0]!) as Record<string, unknown>;
      expect(consentFrame.hotwords).toBeUndefined();
      expect(consentFrame.allowSharedHotwords).toBeUndefined();
      wsConsent.emitMessage({ type: 'voice.session.ready', sessionId: consentFrame.sessionId });
      await expect(startConsentRevoke).resolves.toBe(true);
      wsConsent.emitMessage({ type: 'voice.session.end', sessionId: consentFrame.sessionId });
      await VoiceInput.stopListening({ abort: true });

      // 3. Active remote session reuse rejects project/hotword mismatch: switching proj-a -> proj-b
      //    stops the active proj-a session cleanly and starts a fresh WS session with proj-b hotwords.
      setProjectVoiceHotwordsRaw('proj-b', 'OnlyB');
      setShareHotwordsWithOthers(true);
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-proj-a' });
      const startProjA = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: 'proj-a' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(3));
      const wsProjA = FakeWebSocket.instances[2]!;
      wsProjA.emitOpen();
      const frameA = JSON.parse(wsProjA.sent[0]!) as Record<string, unknown>;
      expect(frameA.hotwords).toEqual(['SecretA']);
      wsProjA.emitMessage({ type: 'voice.session.ready', sessionId: frameA.sessionId });
      await expect(startProjA).resolves.toBe(true);

      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-proj-b' });
      const startProjB = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: 'proj-b' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(4));
      expect(wsProjA.closedWith).not.toBeNull();
      const wsProjB = FakeWebSocket.instances[3]!;
      wsProjB.emitOpen();
      const frameB = JSON.parse(wsProjB.sent[0]!) as Record<string, unknown>;
      expect(frameB.hotwords).toEqual(['OnlyB']);
      wsProjB.emitMessage({ type: 'voice.session.ready', sessionId: frameB.sessionId });
      await expect(startProjB).resolves.toBe(true);
      wsProjB.emitMessage({ type: 'voice.session.end', sessionId: frameB.sessionId });
      await VoiceInput.stopListening({ abort: true });
    } finally {
      resetVoiceHotwordsScopeForTesting();
    }
  });

  it('syncs auth scope synchronously on configureExpectedUserId, aborts in-flight ready waits, and keeps single hotword snapshot per remote recording', async () => {
    setupFakeWebAudio();
    FakeWebSocket.instances.length = 0;

    try {
      const sharedProvider: RemoteVoiceProvidersSnapshot['providers'][number] = {
        deviceId: 'other-mac',
        displayName: 'Shared Mac',
        model: 'qwen3-1.7b',
        modelLabel: 'Qwen3-ASR 1.7B',
        ready: true,
        busy: false,
        shareScope: 'server',
        providerKind: 'pc_app',
        isOwnDevice: false,
      };
      const snapshot: RemoteVoiceProvidersSnapshot = {
        primaryDeviceId: 'other-mac',
        canManageServerSharing: false,
        canShareOwnProviderToServer: false,
        providers: [sharedProvider],
      };
      resetRemoteVoiceClientForTesting({ primaryDeviceId: 'other-mac', fetchedAt: Date.now(), providers: [sharedProvider] });
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(snapshot);

      // 1. Synchronous configureExpectedUserId transition (no direct setVoiceHotwordsAuthScope)
      //    immediately invalidates an in-flight ticket before WebSocket connects.
      configureApi('https://relay.example');
      configureExpectedUserId('user-a');
      setProjectVoiceHotwordsRaw('proj-a', 'SecretA');
      setShareHotwordsWithOthers(true);

      let resolveTicketSync!: (v: { ticket: string }) => void;
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementationOnce(
        () => new Promise<{ ticket: string }>((res) => { resolveTicketSync = res; }),
      );
      const startSyncSwitch = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: 'proj-a' });
      await waitFor(() => expect(resolveTicketSync).toBeTypeOf('function'));
      configureExpectedUserId('user-b');
      resolveTicketSync({ ticket: 'tkt-sync-auth' });
      await expect(startSyncSwitch).resolves.toBe(false);
      expect(FakeWebSocket.instances).toHaveLength(0);

      // 2. Account switch AFTER voice.session.start was sent while awaiting voice.session.ready:
      //    immediately aborts WS, blocks late ready/result frames, and never triggers local fallback.
      configureExpectedUserId('user-a');
      setProjectVoiceHotwordsRaw('proj-a', 'SecretA');
      setShareHotwordsWithOthers(true);
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-mid-ready' });
      const onResMid = vi.fn();
      const onListenMid = vi.fn();
      const startMidReady = VoiceInput.startListening(onResMid, onListenMid, undefined, { projectKey: 'proj-a' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsMid = FakeWebSocket.instances[0]!;
      wsMid.emitOpen();
      const frameMid = JSON.parse(wsMid.sent[0]!) as Record<string, unknown>;
      expect(frameMid.type).toBe('voice.session.start');

      configureExpectedUserId('user-b');
      expect(wsMid.closedWith).not.toBeNull();
      expect(wsMid.sent.some((raw) => JSON.parse(raw).type === 'voice.session.abort')).toBe(true);
      wsMid.emitMessage({ type: 'voice.session.ready', sessionId: frameMid.sessionId });
      wsMid.emitMessage({ type: 'voice.session.result', sessionId: frameMid.sessionId, text: 'SecretA leak', isFinal: true });
      await expect(startMidReady).resolves.toBe(false);
      expect(onResMid).not.toHaveBeenCalled();
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(platformBridge.start).not.toHaveBeenCalled();

      // 3. Hotwords edited X -> Y while fetchRemoteVoiceWsTicket is suspended:
      //    sent frame, post-processing, and active-handle reuse key all stay bound to snapshot X,
      //    then next recording for Y closes X and starts Y.
      configureExpectedUserId('user-a');
      setShareHotwordsWithOthers(true);
      setProjectVoiceHotwordsRaw('proj-a', 'OldTerm\nold alias => OldTerm');

      let resolveTicketEdit!: (v: { ticket: string }) => void;
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementationOnce(
        () => new Promise<{ ticket: string }>((res) => { resolveTicketEdit = res; }),
      );
      const resX = vi.fn();
      const startX = VoiceInput.startListening(resX, undefined, undefined, { projectKey: 'proj-a' });
      await waitFor(() => expect(resolveTicketEdit).toBeTypeOf('function'));

      // User updates proj-a from X -> Y before ticket returns
      setProjectVoiceHotwordsRaw('proj-a', 'NewTerm\nnew alias => NewTerm');
      resolveTicketEdit({ ticket: 'tkt-edit-xy' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
      const wsX = FakeWebSocket.instances[1]!;
      wsX.emitOpen();
      const frameX = JSON.parse(wsX.sent[0]!) as Record<string, unknown>;
      expect(frameX.hotwords).toEqual(['OldTerm', 'old alias']);
      wsX.emitMessage({ type: 'voice.session.ready', sessionId: frameX.sessionId });
      await expect(startX).resolves.toBe(true);
      wsX.emitMessage({ type: 'voice.session.result', sessionId: frameX.sessionId, text: 'run old alias', isFinal: true });
      expect(resX).toHaveBeenLastCalledWith('run OldTerm', true);

      // Next start sees Y !== X (no stale reuse of active wsX), closes wsX, and sends Y
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-edit-y' });
      const resY = vi.fn();
      const startY = VoiceInput.startListening(resY, undefined, undefined, { projectKey: 'proj-a' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(3));
      expect(wsX.closedWith).not.toBeNull();
      const wsY = FakeWebSocket.instances[2]!;
      wsY.emitOpen();
      const frameY = JSON.parse(wsY.sent[0]!) as Record<string, unknown>;
      expect(frameY.hotwords).toEqual(['NewTerm', 'new alias']);
      wsY.emitMessage({ type: 'voice.session.ready', sessionId: frameY.sessionId });
      await expect(startY).resolves.toBe(true);
      wsY.emitMessage({ type: 'voice.session.result', sessionId: frameY.sessionId, text: 'run new alias', isFinal: true });
      expect(resY).toHaveBeenLastCalledWith('run NewTerm', true);
      wsY.emitMessage({ type: 'voice.session.end', sessionId: frameY.sessionId });
      await VoiceInput.stopListening({ abort: true });
    } finally {
      configureExpectedUserId(null);
      configureApi('');
      resetVoiceHotwordsScopeForTesting();
    }
  });

  it('cancels standalone remote prime and in-flight normal stop mic drain on account switch with zero leaked PCM or stop frames', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    setupFakeWebAudio({ sampleRate: 16_000 });
    FakeWebSocket.instances.length = 0;

    const removeRawListener = vi.fn(async () => {});
    const startRawPcmCapture = vi.fn(async () => {});
    const stopRawPcmCapture = vi.fn(async () => {});
    streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
      streamingBridge.listeners[name] = fn;
      return { remove: name === 'rawPcmChunk' ? removeRawListener : vi.fn(async () => {}) };
    });
    Object.assign(streamingBridge, { startRawPcmCapture, stopRawPcmCapture });

    try {
      const sharedProvider: RemoteVoiceProvidersSnapshot['providers'][number] = {
        deviceId: 'other-mac',
        displayName: 'Shared Mac',
        model: 'qwen3-1.7b',
        modelLabel: 'Qwen3-ASR 1.7B',
        ready: true,
        busy: false,
        shareScope: 'server',
        providerKind: 'pc_app',
        isOwnDevice: false,
      };
      const snapshot: RemoteVoiceProvidersSnapshot = {
        primaryDeviceId: 'other-mac',
        canManageServerSharing: false,
        canShareOwnProviderToServer: false,
        providers: [sharedProvider],
      };
      resetRemoteVoiceClientForTesting({ primaryDeviceId: 'other-mac', fetchedAt: Date.now(), providers: [sharedProvider] });
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(snapshot);
      await probeRemoteMicPermission();

      // 1. Account A runs standalone primeVoiceGesture() with pre-roll PCM, then switches synchronously to B
      //    before any startListening: B's session must discard A's primed PCM and stream only B's pre-roll.
      configureApi('https://relay.example');
      configureExpectedUserId('user-a');
      expect(VoiceInput.primeVoiceGesture()).toBe(true);
      await waitFor(() => expect(startRawPcmCapture).toHaveBeenCalledTimes(1));
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([9999, -9999])),
        level: 0.5,
      });

      configureExpectedUserId('user-b');
      await waitFor(() => expect(stopRawPcmCapture).toHaveBeenCalledTimes(1));

      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-b-after-prime' });
      const startB = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: null });
      await waitFor(() => expect(startRawPcmCapture).toHaveBeenCalledTimes(2));
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([111, -111])),
        level: 0.2,
      });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsB = FakeWebSocket.instances[0]!;
      wsB.emitOpen();
      const frameB = JSON.parse(wsB.sent[0]!) as { sessionId: string };
      wsB.emitMessage({ type: 'voice.session.ready', sessionId: frameB.sessionId });
      await expect(startB).resolves.toBe(true);

      const streamedB = wsB.sent
        .map((s) => JSON.parse(s) as { type: string; pcmBase64?: string })
        .filter((f) => f.type === 'voice.session.audio' && typeof f.pcmBase64 === 'string')
        .flatMap((f) => Array.from(decodeBase64ToInt16Pcm(f.pcmBase64!)));
      expect(streamedB).toEqual([111, -111]);
      expect(streamedB).not.toContain(9999);

      wsB.emitMessage({ type: 'voice.session.end', sessionId: frameB.sessionId });
      await VoiceInput.stopListening({ abort: true });

      // 2. Account A is in normal stopListening({ abort: false }) suspended inside mic drain,
      //    then switches to B: sends voice.session.abort immediately and sends zero tail PCM/stop on drain release.
      configureExpectedUserId('user-a');
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-a-drain' });
      const startA = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: null });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
      const wsA = FakeWebSocket.instances[1]!;
      wsA.emitOpen();
      const frameA = JSON.parse(wsA.sent[0]!) as { sessionId: string };
      wsA.emitMessage({ type: 'voice.session.ready', sessionId: frameA.sessionId });
      await expect(startA).resolves.toBe(true);

      let resolveDrain!: () => void;
      stopRawPcmCapture.mockImplementationOnce(
        () => new Promise<void>((res) => { resolveDrain = res; }),
      );
      const stopPromiseA = VoiceInput.stopListening({ abort: false });
      await waitFor(() => expect(resolveDrain).toBeTypeOf('function'));

      configureExpectedUserId('user-b');
      expect(wsA.closedWith).not.toBeNull();
      expect(wsA.sent.some((raw) => JSON.parse(raw).type === 'voice.session.abort')).toBe(true);
      const sentCountAtAbort = wsA.sent.length;

      // Release suspended mic drain with late tail PCM -> must flush neither tail audio nor voice.session.stop
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([7777, -7777])),
        level: 0.4,
      });
      resolveDrain();
      await stopPromiseA;
      expect(wsA.sent).toHaveLength(sentCountAtAbort);
    } finally {
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      configureExpectedUserId(null);
      configureApi('');
      resetVoiceHotwordsScopeForTesting();
    }
  });

  it('bounds hung native startRawPcmCapture() and stopRawPcmCapture() promises while preserving non-timeout WebAudio fallback after stopOnReady', async () => {
    vi.useFakeTimers();
    const {
      REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS,
      REMOTE_VOICE_NATIVE_CAPTURE_STOP_TIMEOUT_MS,
    } = await import('../src/remote-voice-client.js');

    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });

    let fakeAudio = setupFakeWebAudio();

    try {
      // Case 1A (counterexample): Once release-to-send (stopOnReady) closes capture, even a late non-timeout
      // native rejection ("Raw PCM capture could not start") MUST NOT call getUserMedia to start a new mic after release,
      // while preserving already-buffered pre-roll PCM.
      let rejectGenericStart!: () => void;
      const startGenericFail = vi.fn(() => new Promise<void>((_, rej) => {
        rejectGenericStart = () => rej(new Error('Raw PCM capture could not start'));
      }));
      const stopNoop = vi.fn(async () => {});
      Object.assign(streamingBridge, { startRawPcmCapture: startGenericFail, stopRawPcmCapture: stopNoop });

      const onGenericPrimeError = vi.fn();
      const genericTok = Symbol('generic-preroll');
      expect(primeRemoteVoiceCapture({ ownerToken: genericTok, allowPrompt: true, onError: onGenericPrimeError })).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(startGenericFail).toHaveBeenCalledTimes(1);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([44, -44])),
        level: 0.2,
      });
      const finishGenericP = finishRemoteVoiceCapturePrime(genericTok);
      rejectGenericStart();
      await finishGenericP;

      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();
      expect(onGenericPrimeError).not.toHaveBeenCalled();
      expect(Array.from(await drainRemoteVoiceCapturePrimePcm(genericTok))).toEqual([44, -44]);

      // Case 1B (counterexample): Hung native startRawPcmCapture() WITH WebAudio available (canWebAudio === true)
      // times out at REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS after stopOnReady, cleans up native, completes finish,
      // and MUST NOT call getUserMedia to start a late mic after release.
      resetRemoteVoiceClientForTesting();
      fakeAudio = setupFakeWebAudio();
      const stopRawPcmCapture = vi.fn(() => new Promise<void>(() => {}));
      const startRawPcmCapture = vi.fn(() => new Promise<void>(() => {}));
      Object.assign(streamingBridge, { startRawPcmCapture, stopRawPcmCapture });

      const onPrimeError = vi.fn();
      expect(primeRemoteVoiceCapture({ allowPrompt: true, onError: onPrimeError })).toBe(true);
      const finishP = finishRemoteVoiceCapturePrime();

      await vi.advanceTimersByTimeAsync(REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS + 50);
      await finishP;

      expect(startRawPcmCapture).toHaveBeenCalledTimes(1);
      expect(stopRawPcmCapture).toHaveBeenCalledTimes(1);
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();
      expect(onPrimeError).toHaveBeenCalledWith('NativeRawPcmTimeoutError: native_raw_pcm_start_timeout', false);

      // Case 2: Hung startRawPcmCapture in direct startRemoteVoiceSession fails boundedly with native_raw_pcm_start_timeout
      resetRemoteVoiceClientForTesting();
      vi.stubGlobal('AudioContext', undefined);
      FakeWebSocket.instances.length = 0;
      startRawPcmCapture.mockClear();
      stopRawPcmCapture.mockClear();
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-start-hang' });

      const directHangP = startRemoteVoiceSession({
        targetDeviceId: 'dev-m3',
        readyTimeoutMs: 20_000,
        onResult: vi.fn(),
        onError: vi.fn(),
        onEnd: vi.fn(),
        getWsBaseUrl: () => 'https://relay.example',
      });
      await vi.advanceTimersByTimeAsync(1);
      const wsHang = FakeWebSocket.instances[0]!;
      wsHang.emitOpen();
      await vi.advanceTimersByTimeAsync(REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS + 50);
      await expect(directHangP).resolves.toMatchObject({
        ok: false,
        reason: 'NativeRawPcmTimeoutError: native_raw_pcm_start_timeout',
      });
      expect(stopRawPcmCapture).toHaveBeenCalledTimes(1);

      // Case 3: Native start succeeds, then stopRawPcmCapture hangs forever -> handle.stop() completes within stop timeout and releases state
      resetRemoteVoiceClientForTesting();
      FakeWebSocket.instances.length = 0;
      const resolvedStart = vi.fn(async () => {});
      const hungStop = vi.fn(() => new Promise<void>(() => {}));
      Object.assign(streamingBridge, { startRawPcmCapture: resolvedStart, stopRawPcmCapture: hungStop });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-stop-hang' });

      const onOkResult = vi.fn();
      const okStartP = startRemoteVoiceSession({
        targetDeviceId: 'dev-m3',
        onResult: onOkResult,
        onError: vi.fn(),
        onEnd: vi.fn(),
        getWsBaseUrl: () => 'https://relay.example',
      });
      await vi.advanceTimersByTimeAsync(1);
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const startOkMsg = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: startOkMsg.sessionId });
      const started = await okStartP;
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      let stopResolved = false;
      const stopP = started.handle.stop(false).then((r) => {
        stopResolved = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(REMOTE_VOICE_NATIVE_CAPTURE_STOP_TIMEOUT_MS - 100);
      expect(hungStop).toHaveBeenCalledTimes(1);
      expect(stopResolved).toBe(false);

      await vi.advanceTimersByTimeAsync(200);
      ws.emitMessage({ type: 'voice.session.result', sessionId: startOkMsg.sessionId, text: 'ok', isFinal: true });
      ws.emitMessage({ type: 'voice.session.end', sessionId: startOkMsg.sessionId });
      await stopP;
      expect(stopResolved).toBe(true);
      expect(onOkResult).toHaveBeenCalledWith('ok', true);
    } finally {
      vi.useRealTimers();
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      vi.unstubAllGlobals();
    }
  });

  it('suppresses silent-audio single hotword and multi-term hotword hallucination results over remote voice while preserving spoken hotwords', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    setupFakeWebAudio({ sampleRate: 16_000 });
    FakeWebSocket.instances.length = 0;

    const removeRawListener = vi.fn(async () => {});
    const startRawPcmCapture = vi.fn(async () => {});
    const stopRawPcmCapture = vi.fn(async () => {});
    streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
      streamingBridge.listeners[name] = fn;
      return { remove: name === 'rawPcmChunk' ? removeRawListener : vi.fn(async () => {}) };
    });
    Object.assign(streamingBridge, { startRawPcmCapture, stopRawPcmCapture });

    try {
      const ownMac: RemoteVoiceProvidersSnapshot['providers'][number] = {
        deviceId: 'own-mac',
        displayName: 'Own Mac',
        model: 'qwen3-1.7b',
        modelLabel: 'Qwen3-ASR 1.7B',
        ready: true,
        busy: false,
        shareScope: 'none',
        providerKind: 'pc_app',
        isOwnDevice: true,
      };
      const snapshot: RemoteVoiceProvidersSnapshot = {
        primaryDeviceId: 'own-mac',
        canManageServerSharing: false,
        canShareOwnProviderToServer: false,
        providers: [ownMac],
      };
      resetRemoteVoiceClientForTesting({ primaryDeviceId: 'own-mac', fetchedAt: Date.now(), providers: [ownMac] });
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(snapshot);
      await probeRemoteMicPermission();

      configureApi('https://relay.example');
      configureExpectedUserId('user-guard');
      setProjectVoiceHotwordsRaw('proj-remote-guard', 'IM.codes\nCodex');

      // 1. Silent mic (< 0.03 level) + remote returns single hotword "IM.codes" -> suppressed
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-silent' });
      const onSilentRes = vi.fn();
      const startSilent = VoiceInput.startListening(onSilentRes, undefined, undefined, { projectKey: 'proj-remote-guard' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const frame1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: frame1.sessionId });
      await expect(startSilent).resolves.toBe(true);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array(160)),
        level: 0.01,
      });
      ws1.emitMessage({ type: 'voice.session.result', sessionId: frame1.sessionId, text: 'IM.codes', isFinal: true });
      ws1.emitMessage({ type: 'voice.session.end', sessionId: frame1.sessionId });
      await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
      expect(onSilentRes).not.toHaveBeenCalled();

      // 2. Normal speech (>= 0.03 level) + remote returns single "IM.codes" -> preserved
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-spoken' });
      const onSpokenRes = vi.fn();
      const startSpoken = VoiceInput.startListening(onSpokenRes, undefined, undefined, { projectKey: 'proj-remote-guard' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.emitOpen();
      const frame2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
      ws2.emitMessage({ type: 'voice.session.ready', sessionId: frame2.sessionId });
      await expect(startSpoken).resolves.toBe(true);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([4000, -4000])),
        level: 0.2,
      });
      ws2.emitMessage({ type: 'voice.session.result', sessionId: frame2.sessionId, text: 'IM.codes', isFinal: true });
      ws2.emitMessage({ type: 'voice.session.end', sessionId: frame2.sessionId });
      await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
      expect(onSpokenRes).toHaveBeenCalledWith('IM.codes', true);

      // 3. Unpatched-server provisional interim "IM.codes" followed by empty final "" (or end-only)
      //    is held back by client resolveSessionTranscriptResult so "IM.codes" never emits or resurrects.
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-retract' });
      const onRetractRes = vi.fn();
      const startRetract = VoiceInput.startListening(onRetractRes, undefined, undefined, { projectKey: 'proj-remote-guard' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(3));
      const ws3 = FakeWebSocket.instances[2]!;
      ws3.emitOpen();
      const frame3 = JSON.parse(ws3.sent[0]!) as { sessionId: string };
      ws3.emitMessage({ type: 'voice.session.ready', sessionId: frame3.sessionId });
      await expect(startRetract).resolves.toBe(true);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([4000, -4000])),
        level: 0.2,
      });
      ws3.emitMessage({ type: 'voice.session.result', sessionId: frame3.sessionId, text: 'IM.codes', isFinal: false });
      ws3.emitMessage({ type: 'voice.session.result', sessionId: frame3.sessionId, text: '', isFinal: true });
      ws3.emitMessage({ type: 'voice.session.end', sessionId: frame3.sessionId });
      await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
      expect(onRetractRes.mock.calls).toEqual([
        ['', true],
      ]);

      // 3b. Provisional interim "IM.codes" followed by echo interim + end-only never surfaces "IM.codes"
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-end-only' });
      const onEndOnlyRes = vi.fn();
      const startEndOnly = VoiceInput.startListening(onEndOnlyRes, undefined, undefined, { projectKey: 'proj-remote-guard' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(4));
      const ws3b = FakeWebSocket.instances[3]!;
      ws3b.emitOpen();
      const frame3b = JSON.parse(ws3b.sent[0]!) as { sessionId: string };
      ws3b.emitMessage({ type: 'voice.session.ready', sessionId: frame3b.sessionId });
      await expect(startEndOnly).resolves.toBe(true);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([4000, -4000])),
        level: 0.2,
      });
      ws3b.emitMessage({ type: 'voice.session.result', sessionId: frame3b.sessionId, text: 'IM.codes', isFinal: false });
      ws3b.emitMessage({ type: 'voice.session.result', sessionId: frame3b.sessionId, text: 'IM.codes，IM.codes。', isFinal: false });
      ws3b.emitMessage({ type: 'voice.session.end', sessionId: frame3b.sessionId });
      await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
      expect(onEndOnlyRes).not.toHaveBeenCalled();

      // 4. Real sentence interim "打开 IM.codes" followed by empty final "" preserves "打开 IM.codes"
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-preserve' });
      const onPreserveRes = vi.fn();
      const startPreserve = VoiceInput.startListening(onPreserveRes, undefined, undefined, { projectKey: 'proj-remote-guard' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(5));
      const ws4 = FakeWebSocket.instances[4]!;
      ws4.emitOpen();
      const frame4 = JSON.parse(ws4.sent[0]!) as { sessionId: string };
      ws4.emitMessage({ type: 'voice.session.ready', sessionId: frame4.sessionId });
      await expect(startPreserve).resolves.toBe(true);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([4000, -4000])),
        level: 0.2,
      });
      ws4.emitMessage({ type: 'voice.session.result', sessionId: frame4.sessionId, text: '打开 IM.codes', isFinal: false });
      ws4.emitMessage({ type: 'voice.session.result', sessionId: frame4.sessionId, text: '', isFinal: true });
      ws4.emitMessage({ type: 'voice.session.end', sessionId: frame4.sessionId });
      await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
      expect(onPreserveRes.mock.calls).toEqual([
        ['打开 IM.codes', false],
        ['打开 IM.codes', true],
      ]);

      // 5. Edge repeated-hotword hallucinations around real speech are stripped on VoiceInput owner emit
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-edge-strip' });
      const onEdgeRes = vi.fn();
      const startEdge = VoiceInput.startListening(onEdgeRes, undefined, undefined, { projectKey: 'proj-remote-guard' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(6));
      const ws5 = FakeWebSocket.instances[5]!;
      ws5.emitOpen();
      const frame5 = JSON.parse(ws5.sent[0]!) as { sessionId: string };
      ws5.emitMessage({ type: 'voice.session.ready', sessionId: frame5.sessionId });
      await expect(startEdge).resolves.toBe(true);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([4000, -4000])),
        level: 0.2,
      });
      ws5.emitMessage({ type: 'voice.session.result', sessionId: frame5.sessionId, text: 'IM.codes，IM.codes。你答的对，就这么来。', isFinal: false });
      ws5.emitMessage({ type: 'voice.session.result', sessionId: frame5.sessionId, text: '我们是桌面端，在乎那几十兆，不在乎的，我要的是速度。IM.codes，IM.codes。', isFinal: true });
      ws5.emitMessage({ type: 'voice.session.end', sessionId: frame5.sessionId });
      await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
      expect(onEdgeRes.mock.calls).toEqual([
        ['你答的对，就这么来。', false],
        ['我们是桌面端，在乎那几十兆，不在乎的，我要的是速度。', true],
      ]);

      // 6. Round 4 cross-sentence body-mention single hotwords ("我常用 IM.codes。IM.codes", "IM.codes。IM.codes 很好用。")
      //    must survive remote owner VoiceInput untouched while standalone two-sentence hotwords ("A。A。正文") still strip cleanly
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 'tkt-preserve-cross' });
      const onCrossRes = vi.fn();
      const startCross = VoiceInput.startListening(onCrossRes, undefined, undefined, { projectKey: 'proj-remote-guard' });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(7));
      const ws6 = FakeWebSocket.instances[6]!;
      ws6.emitOpen();
      const frame6 = JSON.parse(ws6.sent[0]!) as { sessionId: string };
      ws6.emitMessage({ type: 'voice.session.ready', sessionId: frame6.sessionId });
      await expect(startCross).resolves.toBe(true);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([4000, -4000])),
        level: 0.2,
      });
      ws6.emitMessage({ type: 'voice.session.result', sessionId: frame6.sessionId, text: '我常用 IM.codes。IM.codes', isFinal: false });
      ws6.emitMessage({ type: 'voice.session.result', sessionId: frame6.sessionId, text: 'IM.codes。IM.codes 很好用。', isFinal: false });
      ws6.emitMessage({ type: 'voice.session.result', sessionId: frame6.sessionId, text: 'IM.codes。IM.codes。你好', isFinal: true });
      ws6.emitMessage({ type: 'voice.session.end', sessionId: frame6.sessionId });
      await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
      expect(onCrossRes.mock.calls).toEqual([
        ['我常用 IM.codes。IM.codes', false],
        ['IM.codes。IM.codes 很好用。', false],
        ['你好', true],
      ]);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      configureExpectedUserId(null);
      configureApi('');
      resetVoiceHotwordsScopeForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('counterexample (P0 #1 remote+native): preserves active TTS on deferAudioPause taps without calling startRawPcmCapture, using non-preemptive Web Audio pre-roll when granted', async () => {
    const tts = await import('../src/tts.js');
    await tts.__resetTtsForTests();
    vi.stubGlobal('speechSynthesis', { speak: vi.fn(), cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class {
      text: string;
      lang = '';
      rate = 1;
      onend: (() => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      constructor(text: string) { this.text = text; }
    });
    const fakeAudio = setupFakeWebAudio({ sampleRate: 16_000 });
    const startRawPcmCapture = vi.fn(async () => {});
    const stopRawPcmCapture = vi.fn(async () => {});
    Object.assign(streamingBridge, { startRawPcmCapture, stopRawPcmCapture });
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    };
    streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
    streamingBridge.available.mockResolvedValue({ available: true });
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    markNativeRawPcmPermissionKnownGranted(true);
    try {
      await expect(tts.speakText('Remote TTS playing', { messageId: 'tts-remote-1', lang: 'en-US' })).resolves.toEqual({ started: true });

      // A. Native granted ONLY (WebAudio not granted) -> must NOT prime at t=0 during active TTS
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(false);
      expect(startRawPcmCapture).not.toHaveBeenCalled();
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();
      expect(tts.getTtsState().status).toBe('speaking');

      // B. WebAudio ALSO granted (live PermissionStatus='granted') -> primeVoiceGesture({ deferAudioPause: true }) captures continuously
      //    via non-preemptive WebAudio ONLY (zero stop/reopen gap before startListening), keeping startRawPcmCapture uncalled and TTS speaking;
      //    confirmed startListening() adopts the same WebAudio stream + pre-roll PCM and stops TTS.
      (navigator as unknown as { permissions: { query: ReturnType<typeof vi.fn> } }).permissions = {
        query: vi.fn(async () => ({ state: 'granted' })),
      };
      await probeRemoteMicPermission({ forceRefresh: true });
      expect(hasGrantedWebAudioCapture()).toBe(true);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await waitFor(() => expect(fakeAudio.getUserMedia).toHaveBeenCalledTimes(1));
      expect(startRawPcmCapture).not.toHaveBeenCalled();
      expect(fakeAudio.stopTrack).not.toHaveBeenCalled();
      expect(tts.getTtsState().status).toBe('speaking');
      fakeAudio.emitSamples(new Float32Array(1_600).fill(0.3));

      const startP = VoiceInput.startListening(vi.fn());
      await waitFor(() => expect(tts.getTtsState().status).toBe('idle'));
      expect(fakeAudio.getUserMedia).toHaveBeenCalledTimes(1);
      expect(fakeAudio.stopTrack).not.toHaveBeenCalled();
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const frame = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: frame.sessionId });
      await expect(startP).resolves.toBe(true);
      await waitFor(() => expect(ws.sent.some((raw) => JSON.parse(raw).type === 'voice.session.audio')).toBe(true));
      const stopP = VoiceInput.stopListening({ abort: true });
      ws.emitMessage({ type: 'voice.session.end', sessionId: frame.sessionId });
      await stopP;

      // C. Mid-await TTS guard: TTS starts WHILE native checkPermissions() is pending during auto prime ->
      //    must NEVER invoke startRawPcmCapture(), pivoting to safe WebAudio when granted (or aborting when ungranted).
      (navigator as unknown as { permissions: { query: ReturnType<typeof vi.fn> } }).permissions = {
        query: vi.fn(async () => ({ state: 'granted' })),
      };
      await probeRemoteMicPermission();
      fakeAudio.getUserMedia.mockClear();
      startRawPcmCapture.mockClear();
      let resolveMidPerms!: (v: { speechRecognition: string }) => void;
      streamingBridge.checkPermissions.mockReturnValueOnce(
        new Promise<{ speechRecognition: string }>((res) => { resolveMidPerms = res; }),
      );
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await expect(tts.speakText('Started mid native check', { messageId: 'tts-remote-2', lang: 'en-US' })).resolves.toEqual({ started: true });
      resolveMidPerms({ speechRecognition: 'granted' });
      await waitFor(() => expect(fakeAudio.getUserMedia).toHaveBeenCalledTimes(1));
      expect(startRawPcmCapture).not.toHaveBeenCalled();
      expect(tts.getTtsState().status).toBe('speaking');
      VoiceInput.cancelVoiceGesturePrime();

      // C2. Ungranted WebAudio -> mid-await TTS starts while native checkPermissions() is pending
      //     and aborts BEFORE startRawPcmCapture with zero getUserMedia/startRawPcmCapture
      await tts.__resetTtsForTests();
      markWebMicPermissionKnownGranted(false);
      fakeAudio.getUserMedia.mockClear();
      let resolveMidPerms2!: (v: { speechRecognition: string }) => void;
      streamingBridge.checkPermissions.mockReturnValueOnce(
        new Promise<{ speechRecognition: string }>((res) => { resolveMidPerms2 = res; }),
      );
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await expect(tts.speakText('Started mid native check 2', { messageId: 'tts-remote-3', lang: 'en-US' })).resolves.toEqual({ started: true });
      resolveMidPerms2({ speechRecognition: 'granted' });
      await new Promise((r) => setTimeout(r, 0));
      expect(startRawPcmCapture).not.toHaveBeenCalled();
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();
      expect(tts.getTtsState().status).toBe('speaking');
      VoiceInput.cancelVoiceGesturePrime();
    } finally {
      await VoiceInput.stopListening({ abort: true });
      await tts.__resetTtsForTests();
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      vi.unstubAllGlobals();
    }
  });

  it('counterexample (P0 #2 remote+native): separates native/Web permissions, re-validates native grant on allowPrompt=false, and clears stale grant on forceRefresh', async () => {
    const fakeAudio = setupFakeWebAudio({ sampleRate: 16_000 });
    const startRawPcmCapture = vi.fn(async () => {
      throw Object.assign(new Error('"StreamingSpeech.startRawPcmCapture()" is not implemented on ios'), { code: 'UNIMPLEMENTED' });
    });
    const stopRawPcmCapture = vi.fn(async () => {});
    Object.assign(streamingBridge, { startRawPcmCapture, stopRawPcmCapture });
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    };
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    try {
      // A. Native checkPermissions='granted' sets native flag ONLY; WebView flag remains ungranted,
      //    so allowPrompt=false prime rejection of startRawPcmCapture MUST NOT prompt via getUserMedia().
      (navigator as unknown as { permissions: { query: ReturnType<typeof vi.fn> } }).permissions = {
        query: vi.fn(async () => ({ state: 'prompt' })),
      };
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      await probeRemoteMicPermission({ forceRefresh: true });
      expect(isNativeRawPcmPermissionKnownGranted()).toBe(true);
      expect(isWebMicPermissionKnownGranted()).toBe(false);

      const errors: Array<{ reason: string; isPermissionDenied?: boolean }> = [];
      expect(
        primeRemoteVoiceCapture({
          allowPrompt: false,
          onError: (reason, isPermissionDenied) => errors.push({ reason, isPermissionDenied }),
        }),
      ).toBe(true);
      await waitFor(() => expect(startRawPcmCapture).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(errors.length).toBeGreaterThan(0));
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();

      // Reset raw-PCM unsupported sticky state for B & C checks
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: Date.now(),
        providers: [
          {
            deviceId: 'dev-mac-1',
            displayName: 'Mac Studio',
            model: 'qwen3-1.7b',
            modelLabel: 'Qwen3-ASR 1.7B',
            ready: true,
            busy: false,
            shareScope: 'account',
            isOwnDevice: true,
          },
        ],
      });
      startRawPcmCapture.mockReset().mockResolvedValue(undefined);
      Object.assign(streamingBridge, { startRawPcmCapture, stopRawPcmCapture });
      (navigator as unknown as { permissions: { query: ReturnType<typeof vi.fn> } }).permissions = {
        query: vi.fn(async () => ({ state: 'prompt' })),
      };

      // B. Pre-start checkPermissions revocation on allowPrompt=false aborts WITHOUT calling startRawPcmCapture
      markNativeRawPcmPermissionKnownGranted(true);
      streamingBridge.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'denied' });
      const revokedErrors: Array<{ reason: string; isPermissionDenied?: boolean }> = [];
      expect(
        primeRemoteVoiceCapture({
          allowPrompt: false,
          onError: (reason, isPermissionDenied) => revokedErrors.push({ reason, isPermissionDenied }),
        }),
      ).toBe(true);
      await waitFor(() => expect(revokedErrors.length).toBe(1));
      expect(revokedErrors[0]?.isPermissionDenied).toBe(true);
      expect(revokedErrors[0]?.reason).toMatch(/NotAllowedError|Permission denied/);
      expect(startRawPcmCapture).not.toHaveBeenCalled();
      expect(isNativeRawPcmPermissionKnownGranted()).toBe(false);

      // C. probeRemoteMicPermission({ forceRefresh: true }) clears cached grant synchronously while async probe is pending
      markNativeRawPcmPermissionKnownGranted(true);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
      let resolveProbe!: (v: { speechRecognition: string }) => void;
      streamingBridge.checkPermissions.mockReturnValueOnce(
        new Promise<{ speechRecognition: string }>((res) => { resolveProbe = res; }),
      );
      const refreshP = probeRemoteMicPermission({ forceRefresh: true });
      expect(isNativeRawPcmPermissionKnownGranted()).toBe(false);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
      resolveProbe({ speechRecognition: 'denied' });
      await refreshP;
      expect(isNativeRawPcmPermissionKnownGranted()).toBe(false);

      // D. Web PermissionStatus change listener + allowPrompt=false live query check on pure Web route
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      (globalThis as Record<string, unknown>).Capacitor = { isNativePlatform: () => false };
      let changeListener: (() => void) | null = null;
      const permStatus = {
        state: 'granted',
        addEventListener: vi.fn((ev: string, fn: () => void) => {
          if (ev === 'change') changeListener = fn;
        }),
        removeEventListener: vi.fn(),
      };
      (navigator as unknown as { permissions: { query: ReturnType<typeof vi.fn> } }).permissions = {
        query: vi.fn(async () => permStatus),
      };
      await probeRemoteMicPermission({ forceRefresh: true });
      expect(isWebMicPermissionKnownGranted()).toBe(true);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

      // D1. Revoking via PermissionStatus change immediately clears grant even before TTL expiry
      permStatus.state = 'prompt';
      changeListener?.();
      expect(isWebMicPermissionKnownGranted()).toBe(false);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(false);
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();

      // D2. Even if stale web grant flag is set while observed PermissionStatus state is 'prompt' (without change event),
      //     primeRemoteVoiceCapture({ allowPrompt: false }) refuses synchronously without calling getUserMedia().
      markWebMicPermissionKnownGranted(true);
      expect(
        primeRemoteVoiceCapture({
          allowPrompt: false,
        }),
      ).toBe(false);
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();

      // D3. Even with no prior probe (_observedWebPermissionStatus === null), allowPrompt=false queries permissions before getUserMedia().
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: Date.now(),
        providers: [
          {
            deviceId: 'dev-mac-1',
            displayName: 'Mac Studio',
            model: 'qwen3-1.7b',
            modelLabel: 'Qwen3-ASR 1.7B',
            ready: true,
            busy: false,
            shareScope: 'account',
            isOwnDevice: true,
          },
        ],
      });
      markWebMicPermissionKnownGranted(true);
      expect(
        primeRemoteVoiceCapture({
          allowPrompt: false,
        }),
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();
      expect(isWebMicPermissionKnownGranted()).toBe(false);
    } finally {
      cancelRemoteVoiceCapturePrime();
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      vi.unstubAllGlobals();
    }
  });

  it('counterexample (Round 3 P0 #1 old WebView fail-closed): refuses allowPrompt=false getUserMedia when Permissions API is missing, throws synchronously, or rejects Promise even after prior capture succeeded', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    const runConfirmedHoldOnce = async (wsIndex: number) => {
      const startP = VoiceInput.startListening(vi.fn());
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(wsIndex + 1));
      const ws = FakeWebSocket.instances[wsIndex]!;
      ws.emitOpen();
      const frame = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: frame.sessionId });
      await expect(startP).resolves.toBe(true);
      const stopP = VoiceInput.stopListening({ abort: true });
      ws.emitMessage({ type: 'voice.session.end', sessionId: frame.sessionId });
      await stopP;
    };

    try {
      // 1. No navigator.permissions at all: prior confirmed hold succeeds via getUserMedia,
      //    but subsequent short tap (allowPrompt=false) MUST fail closed (0 getUserMedia calls).
      await runConfirmedHoldOnce(0);
      expect(audio.getUserMedia).toHaveBeenCalledTimes(1);
      expect(hasGrantedWebAudioCapture()).toBe(false);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(false);
      await new Promise((r) => setTimeout(r, 0));
      expect(audio.getUserMedia).toHaveBeenCalledTimes(1);

      // 2. Permissions API throws synchronously -> fail closed even if runtime cache existed
      (navigator as unknown as { permissions: { query: ReturnType<typeof vi.fn> } }).permissions = {
        query: vi.fn(() => {
          throw new Error('Permissions API unsupported sync throw');
        }),
      };
      markWebMicPermissionKnownGranted(true);
      expect(primeRemoteVoiceCapture({ allowPrompt: false })).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(audio.getUserMedia).toHaveBeenCalledTimes(1);
      expect(isWebMicPermissionKnownGranted()).toBe(false);

      // 3. Permissions API rejects Promise (e.g. Safari/WKWebView) -> fail closed on tap, confirmed hold still works
      (navigator as unknown as { permissions: { query: ReturnType<typeof vi.fn> } }).permissions = {
        query: vi.fn(async () => {
          throw new Error('NotSupportedError: query rejected');
        }),
      };
      markWebMicPermissionKnownGranted(true);
      expect(primeRemoteVoiceCapture({ allowPrompt: false })).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(audio.getUserMedia).toHaveBeenCalledTimes(1);
      expect(isWebMicPermissionKnownGranted()).toBe(false);

      // Confirmed hold still succeeds via getUserMedia(allowPrompt=true)
      await runConfirmedHoldOnce(1);
      expect(audio.getUserMedia).toHaveBeenCalledTimes(2);
    } finally {
      cancelRemoteVoiceCapturePrime();
      await VoiceInput.stopListening({ abort: true });
      vi.unstubAllGlobals();
    }
  });

  it('counterexample (P0 #3 remote while WS #1 still draining): allows t=0 pointerdown pre-roll and short-tap cancel once mic is released, then flushes #2 opening PCM cleanly after #1 drains', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    (navigator as unknown as { permissions: { query: ReturnType<typeof vi.fn> } }).permissions = {
      query: vi.fn(async () => ({ state: 'granted' })),
    };
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-mac-1',
      fetchedAt: Date.now(),
      providers: [
        {
          deviceId: 'dev-mac-1',
          displayName: 'Mac Studio',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        },
      ],
    });
    await probeRemoteMicPermission({ forceRefresh: true });

    // Utterance #1 records and stops normally -> hardware mic releases immediately, while WS #1 intentionally stays draining.
    const r1: Array<{ text: string; isFinal: boolean }> = [];
    const l1: boolean[] = [];
    const start1P = VoiceInput.startListening((t, f) => r1.push({ text: t, isFinal: f }), (l) => l1.push(l));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
    ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
    await expect(start1P).resolves.toBe(true);

    const stop1P = VoiceInput.stopListening({ abort: false });
    await waitFor(() => expect(l1).toEqual([true, false]));
    await waitFor(() => expect(audio.stopTrack).toHaveBeenCalledTimes(1));

    // A. While WS #1 is STILL open draining: short tap on #2 primes at t=0 (getUserMedia opens immediately!)
    //    and cancelVoiceGesturePrime() stops only #2 without aborting WS #1 draining result.
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(2));
    audio.emitSamples(new Float32Array(800).fill(0.15));
    VoiceInput.cancelVoiceGesturePrime();
    await waitFor(() => expect(audio.stopTrack).toHaveBeenCalledTimes(2));
    expect(FakeWebSocket.instances).toHaveLength(1);

    // B. Second finger down while WS #1 is STILL draining: primes #2 at t=0 immediately, buffers opening PCM,
    //    adopts on startListening() without reopening mic, then flushes #2 opening PCM once WS #1 finishes.
    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(3));
    audio.emitSamples(new Float32Array(1_600).fill(0.4));

    const r2: Array<{ text: string; isFinal: boolean }> = [];
    const l2: boolean[] = [];
    const start2P = VoiceInput.startListening((t, f) => r2.push({ text: t, isFinal: f }), (l) => l2.push(l));
    await waitFor(() => expect(l2).toEqual([true]));
    expect(audio.getUserMedia).toHaveBeenCalledTimes(3);

    ws1.emitMessage({ type: 'voice.session.end', sessionId: s1.sessionId });
    await stop1P;
    expect(r1).toEqual([]);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    const s2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
    ws2.emitMessage({ type: 'voice.session.ready', sessionId: s2.sessionId });
    await expect(start2P).resolves.toBe(true);
    await waitFor(() => expect(ws2.sent.some((raw) => JSON.parse(raw).type === 'voice.session.audio')).toBe(true));

    const stop2P = VoiceInput.stopListening({ abort: true });
    ws2.emitMessage({ type: 'voice.session.end', sessionId: s2.sessionId });
    await stop2P;
  });

  it('recovers recorded PCM via Apple transcribeSystemPcm on iOS default across post-stop stopDrain timeout, released pre-ready/route failures, and mid-hold handoff with 0 Qwen calls, while failing closed on old shells', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const transcribePcm = vi.fn(async () => ({ text: 'SHOULD_NOT_CALL_QWEN' }));
    const transcribeSystemPcm = vi.fn(async () => ({ text: '苹果默认兜底文本' }));
    const platformListeners: Record<string, (ev: any) => void> = {};
    const prevPlatformAddListener = platformBridge.addListener.getMockImplementation();
    const prevStreamingAddListener = streamingBridge.addListener.getMockImplementation();
    try {
      const installDefaultIosShell = (withSystemPcm: boolean) => {
        localStorage.clear(); // No stored voice engine preference -> iOS defaults to 'system'
        vi.stubGlobal('Capacitor', {
          getPlatform: () => 'ios',
          isNativePlatform: () => true,
          isPluginAvailable: (name: string) => name === 'StreamingSpeech',
          PluginHeaders: [
            {
              name: 'StreamingSpeech',
              methods: [
                { name: 'available', rtype: 'promise' },
                { name: 'checkPermissions', rtype: 'promise' },
                { name: 'requestPermissions', rtype: 'promise' },
                { name: 'start', rtype: 'promise' },
                { name: 'stop', rtype: 'promise' },
                { name: 'transcribePcm', rtype: 'promise' },
                ...(withSystemPcm ? [{ name: 'transcribeSystemPcm', rtype: 'promise' }] : []),
              ],
            },
          ],
        });
        platformBridge.available.mockResolvedValue({ available: true });
        platformBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
        platformBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
        platformBridge.start.mockResolvedValue({});
        platformBridge.stop.mockImplementation(async () => {
          platformListeners.listeningState?.({ status: 'stopped' });
        });
        platformBridge.addListener.mockImplementation(async (eventName: string, cb: (ev: any) => void) => {
          platformListeners[eventName] = cb;
          return { remove: vi.fn() };
        });
        (streamingBridge as Record<string, unknown>).transcribePcm = transcribePcm;
        if (withSystemPcm) {
          (streamingBridge as Record<string, unknown>).transcribeSystemPcm = transcribeSystemPcm;
        } else {
          delete (streamingBridge as Record<string, unknown>).transcribeSystemPcm;
        }
      };

      installDefaultIosShell(true);
      expect(VoiceInput.getVoiceRecognitionEngine()).toBe('system');

      // 1. Post-stop stopDrainMs timeout on unpersisted iOS -> transcribes buffered PCM via Apple transcribeSystemPcm, 0 Qwen calls
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      FakeWebSocket.instances.length = 0;
      const drainResults: Array<{ text: string; isFinal: boolean }> = [];
      const drainErrors: string[] = [];
      const startDrainP = VoiceInput.startListening(
        (t, f) => drainResults.push({ text: t, isFinal: f }),
        undefined,
        (e) => drainErrors.push(e),
      );
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const wsDrain = FakeWebSocket.instances[0]!;
      wsDrain.emitOpen();
      const sDrain = JSON.parse(wsDrain.sent[0]!) as { sessionId: string };
      wsDrain.emitMessage({ type: 'voice.session.ready', sessionId: sDrain.sessionId });
      expect(await startDrainP).toBe(true);
      audio.emitSamples(new Float32Array(1_600).fill(0.3));

      let stopDrainDone = false;
      const stopDrainP = VoiceInput.stopListening({ abort: false }).then(() => { stopDrainDone = true; });
      await vi.advanceTimersByTimeAsync(20);
      expect(stopDrainDone).toBe(false);
      await vi.advanceTimersByTimeAsync(5_500);
      await stopDrainP;
      expect(stopDrainDone).toBe(true);
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      expect(drainResults).toContainEqual({ text: '苹果默认兜底文本', isFinal: true });
      expect(drainErrors).toEqual([]);
      expect(streamingBridge.prewarm).not.toHaveBeenCalled();
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).not.toHaveBeenCalled();
      expect(platformBridge.start).not.toHaveBeenCalled();

      // 2. Released during pre-ready WS failure -> transcribes buffered PCM via Apple transcribeSystemPcm, 0 Qwen calls
      transcribeSystemPcm.mockClear();
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      transcribeSystemPcm.mockResolvedValueOnce({ text: '松手预备阶段兜底' });
      const preReadyResults: Array<{ text: string; isFinal: boolean }> = [];
      const startPreP = VoiceInput.startListening((t, f) => preReadyResults.push({ text: t, isFinal: f }));
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const wsPre = FakeWebSocket.instances[0]!;
      audio.emitSamples(new Float32Array(1_600).fill(0.3));
      const stopPreP = VoiceInput.stopListening({ abort: false });
      wsPre.emitOpen();
      const sPre = JSON.parse(wsPre.sent[0]!) as { sessionId: string };
      wsPre.emitMessage({ type: 'voice.session.error', sessionId: sPre.sessionId, code: 'provider_offline' });
      await expect(startPreP).resolves.toBe(false);
      await expect(stopPreP).resolves.toBeUndefined();
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      expect(preReadyResults).toContainEqual({ text: '松手预备阶段兜底', isFinal: true });
      expect(streamingBridge.prewarm).not.toHaveBeenCalled();
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).not.toHaveBeenCalled();

      // 3. Released during route resolution falling back to local -> transcribes initialPcm via Apple transcribeSystemPcm
      transcribeSystemPcm.mockClear();
      transcribeSystemPcm.mockResolvedValueOnce({ text: '路由回退松手兜底' });
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: false, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: 0,
      });
      let resolveRoute!: () => void;
      apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(() => new Promise((res) => {
        resolveRoute = () => res({
          primaryDeviceId: 'pc-1',
          canManageServerSharing: false,
          canShareOwnProviderToServer: false,
          providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: false, busy: false, shareScope: 'account', isOwnDevice: true }],
        });
      }));
      const routeReleaseResults: Array<{ text: string; isFinal: boolean }> = [];
      const routeReleaseStartP = VoiceInput.startListening((t, f) => routeReleaseResults.push({ text: t, isFinal: f }));
      await vi.advanceTimersByTimeAsync(10);
      audio.emitSamples(new Float32Array(800).fill(0.3));
      const routeReleaseStopP = VoiceInput.stopListening({ abort: false });
      resolveRoute();
      await expect(routeReleaseStartP).resolves.toBe(false);
      await expect(routeReleaseStopP).resolves.toBeUndefined();
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      expect(routeReleaseResults).toContainEqual({ text: '路由回退松手兜底', isFinal: true });
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).not.toHaveBeenCalled();

      // 4. Mid-hold handoff on unpersisted iOS: remote prefix + buffered pre-handoff PCM (via Apple transcribeSystemPcm) + live Apple SpeechRecognition merge cleanly
      transcribeSystemPcm.mockClear();
      platformBridge.start.mockClear();
      FakeWebSocket.instances.length = 0;
      let resolvePreRoll!: (v: { text: string }) => void;
      transcribeSystemPcm.mockImplementationOnce(() => new Promise<{ text: string }>((res) => {
        resolvePreRoll = res;
      }));
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-apple-mid' });
      const midResults: Array<{ text: string; isFinal: boolean }> = [];
      const midStartP = VoiceInput.startListening((t, f) => midResults.push({ text: t, isFinal: f }));
      await vi.advanceTimersByTimeAsync(10);
      const wsMid = FakeWebSocket.instances[0]!;
      wsMid.emitOpen();
      const sMid = JSON.parse(wsMid.sent[0]!) as { sessionId: string };
      wsMid.emitMessage({ type: 'voice.session.ready', sessionId: sMid.sessionId });
      expect(await midStartP).toBe(true);

      wsMid.emitMessage({ type: 'voice.session.result', sessionId: sMid.sessionId, text: '第一句。', isFinal: true });
      audio.emitSamples(new Float32Array(1_600).fill(0.25));
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(20);
      expect(platformBridge.start).toHaveBeenCalledTimes(1);
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      platformListeners.listeningState?.({ status: 'started' });
      platformListeners.partialResults?.({ matches: ['第三句'], isFinal: false });
      expect(midResults[midResults.length - 1]).toEqual({ text: '第一句。第三句', isFinal: false });

      resolvePreRoll({ text: '第二句。' });
      await vi.advanceTimersByTimeAsync(0);
      expect(midResults[midResults.length - 1]).toEqual({ text: '第一句。第二句。第三句', isFinal: false });

      const midStopP = VoiceInput.stopListening({ abort: false });
      platformListeners.partialResults?.({ matches: ['第三句完成'], isFinal: true });
      await midStopP;
      expect(midResults[midResults.length - 1]).toEqual({ text: '第一句。第二句。第三句完成', isFinal: true });
      expect(streamingBridge.prewarm).not.toHaveBeenCalled();
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).not.toHaveBeenCalled();

      // 5. Old iOS shell missing transcribeSystemPcm on default iOS -> never silently calls Qwen transcribePcm
      installDefaultIosShell(false);
      transcribeSystemPcm.mockClear();
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-old-ios-sys' });
      const oldSysStartP = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(10);
      const wsOldSys = FakeWebSocket.instances[0]!;
      wsOldSys.emitOpen();
      const sOldSys = JSON.parse(wsOldSys.sent[0]!) as { sessionId: string };
      wsOldSys.emitMessage({ type: 'voice.session.ready', sessionId: sOldSys.sessionId });
      expect(await oldSysStartP).toBe(true);
      audio.emitSamples(new Float32Array(800).fill(0.25));
      const oldSysStopP = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(20);
      wsOldSys.emitMessage({ type: 'voice.session.error', sessionId: sOldSys.sessionId, code: 'helper_error' });
      await expect(oldSysStopP).resolves.toBeUndefined();
      expect(transcribePcm).not.toHaveBeenCalled();
      expect(transcribeSystemPcm).not.toHaveBeenCalled();
    } finally {
      delete (streamingBridge as Record<string, unknown>).transcribePcm;
      delete (streamingBridge as Record<string, unknown>).transcribeSystemPcm;
      if (prevPlatformAddListener) platformBridge.addListener.mockImplementation(prevPlatformAddListener);
      if (prevStreamingAddListener) streamingBridge.addListener.mockImplementation(prevStreamingAddListener);
      vi.useRealTimers();
    }
  });

  it('counterexample (Round 2 P0): preserves buffered Apple PCM recovery across normal release during pending mid-hold handoff/permission/start while ignoring late results on abort:true or owner switch', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const transcribePcm = vi.fn(async () => ({ text: 'SHOULD_NOT_CALL_QWEN' }));
    const transcribeSystemPcm = vi.fn();
    const platformListeners: Record<string, (ev: any) => void> = {};
    const prevPlatformAddListener = platformBridge.addListener.getMockImplementation();
    const prevStreamingAddListener = streamingBridge.addListener.getMockImplementation();
    try {
      const setupIosDefaultWithSystemPcm = () => {
        localStorage.clear();
        vi.stubGlobal('Capacitor', {
          getPlatform: () => 'ios',
          isNativePlatform: () => true,
          isPluginAvailable: (name: string) => name === 'StreamingSpeech',
          PluginHeaders: [
            {
              name: 'StreamingSpeech',
              methods: [
                { name: 'available', rtype: 'promise' },
                { name: 'checkPermissions', rtype: 'promise' },
                { name: 'requestPermissions', rtype: 'promise' },
                { name: 'start', rtype: 'promise' },
                { name: 'stop', rtype: 'promise' },
                { name: 'transcribePcm', rtype: 'promise' },
                { name: 'transcribeSystemPcm', rtype: 'promise' },
              ],
            },
          ],
        });
        platformBridge.available.mockResolvedValue({ available: true });
        platformBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
        platformBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
        platformBridge.start.mockResolvedValue({});
        platformBridge.stop.mockImplementation(async () => {
          platformListeners.listeningState?.({ status: 'stopped' });
        });
        platformBridge.addListener.mockImplementation(async (eventName: string, cb: (ev: any) => void) => {
          platformListeners[eventName] = cb;
          return { remove: vi.fn() };
        });
        (streamingBridge as Record<string, unknown>).transcribePcm = transcribePcm;
        (streamingBridge as Record<string, unknown>).transcribeSystemPcm = transcribeSystemPcm;
      };

      const startRemoteAndTriggerMidHoldOffline = async () => {
        FakeWebSocket.instances.length = 0;
        resetRemoteVoiceClientForTesting({
          primaryDeviceId: 'pc-1',
          providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
          fetchedAt: Date.now(),
        });
        apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-mid-stop' });
        const results: Array<{ text: string; isFinal: boolean }> = [];
        const listeningStates: boolean[] = [];
        const errors: string[] = [];
        const startP = VoiceInput.startListening(
          (t, f) => results.push({ text: t, isFinal: f }),
          (l) => listeningStates.push(l),
          (e) => errors.push(e),
        );
        for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
          await vi.advanceTimersByTimeAsync(5);
        }
        const ws = FakeWebSocket.instances[0]!;
        ws.emitOpen();
        const session = JSON.parse(ws.sent[0]!) as { sessionId: string };
        ws.emitMessage({ type: 'voice.session.ready', sessionId: session.sessionId });
        expect(await startP).toBe(true);
        ws.emitMessage({ type: 'voice.session.result', sessionId: session.sessionId, text: '第一句。', isFinal: true });
        audio.emitSamples(new Float32Array(1_600).fill(0.3));
        return { results, listeningStates, errors };
      };

      // Case 1: local platformBridge.start() hung + Apple transcribeSystemPcm pending -> normal stop({abort:false}) -> resolve Apple PCM -> merged final text, 0 Qwen, no extra live capture
      setupIosDefaultWithSystemPcm();
      let resolveSystemPcm1!: (v: { text: string }) => void;
      transcribeSystemPcm.mockImplementationOnce(() => new Promise((res) => { resolveSystemPcm1 = res; }));
      platformBridge.start.mockReturnValueOnce(new Promise(() => {})); // hung live start
      const c1 = await startRemoteAndTriggerMidHoldOffline();
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(10);
      expect(platformBridge.start).toHaveBeenCalledTimes(1);
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);

      let stop1Done = false;
      const stop1P = VoiceInput.stopListening({ abort: false }).then(() => { stop1Done = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(c1.listeningStates[c1.listeningStates.length - 1]).toBe(false);
      expect(stop1Done).toBe(false);

      resolveSystemPcm1({ text: '第二句。' });
      await stop1P;
      expect(stop1Done).toBe(true);
      expect(c1.errors).toEqual([]);
      expect(c1.results[c1.results.length - 1]).toEqual({ text: '第一句。第二句。', isFinal: true });
      expect(platformBridge.start).toHaveBeenCalledTimes(1);
      expect(streamingBridge.prewarm).not.toHaveBeenCalled();
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).not.toHaveBeenCalled();

      // Case 2: local requestPermissions() hung + Apple transcribeSystemPcm pending -> normal stop({abort:false}) -> resolve Apple PCM -> merged final text, 0 live start even if permission later resolves
      await VoiceInput.stopListening({ abort: true });
      platformBridge.start.mockClear();
      transcribeSystemPcm.mockClear();
      let resolvePerm2!: (v: { speechRecognition: string }) => void;
      platformBridge.requestPermissions.mockReturnValueOnce(new Promise((res) => { resolvePerm2 = res; }));
      let resolveSystemPcm2!: (v: { text: string }) => void;
      transcribeSystemPcm.mockImplementationOnce(() => new Promise((res) => { resolveSystemPcm2 = res; }));
      const c2 = await startRemoteAndTriggerMidHoldOffline();
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(10);
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      expect(platformBridge.start).not.toHaveBeenCalled();

      let stop2Done = false;
      const stop2P = VoiceInput.stopListening({ abort: false }).then(() => { stop2Done = true; });
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_UNSTARTED_STOP_DRAIN_MS);
      expect(stop2Done).toBe(false);
      resolveSystemPcm2({ text: '权限挂起兜底。' });
      await stop2P;
      expect(stop2Done).toBe(true);
      expect(c2.errors).toEqual([]);
      expect(c2.results[c2.results.length - 1]).toEqual({ text: '第一句。权限挂起兜底。', isFinal: true });
      resolvePerm2({ speechRecognition: 'granted' });
      await vi.advanceTimersByTimeAsync(10);
      expect(platformBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).not.toHaveBeenCalled();

      // Case 3: normal stop({abort:false}) arrives BEFORE local owner is created (same tick as mid-hold offline) -> finalizeBufferedSpeechOnOwner path recovers PCM without opening live mic
      await VoiceInput.stopListening({ abort: true });
      platformBridge.start.mockClear();
      transcribeSystemPcm.mockClear();
      let resolveSystemPcm3!: (v: { text: string }) => void;
      transcribeSystemPcm.mockImplementationOnce(() => new Promise((res) => { resolveSystemPcm3 = res; }));
      const c3 = await startRemoteAndTriggerMidHoldOffline();
      window.dispatchEvent(new Event('offline'));
      const stop3P = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(10);
      expect(platformBridge.start).not.toHaveBeenCalled();
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      resolveSystemPcm3({ text: '秒松手兜底。' });
      await stop3P;
      expect(c3.results[c3.results.length - 1]).toEqual({ text: '第一句。秒松手兜底。', isFinal: true });
      expect(platformBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).not.toHaveBeenCalled();

      // Case 4: Same pending scenario with stopListening({ abort: true }) -> late Apple PCM resolution MUST be ignored
      await VoiceInput.stopListening({ abort: true });
      platformBridge.start.mockClear();
      transcribeSystemPcm.mockClear();
      let resolveSystemPcm4!: (v: { text: string }) => void;
      transcribeSystemPcm.mockImplementationOnce(() => new Promise((res) => { resolveSystemPcm4 = res; }));
      let resolvePerm4!: (v: { speechRecognition: string }) => void;
      platformBridge.requestPermissions.mockReturnValueOnce(new Promise((res) => { resolvePerm4 = res; }));
      const c4 = await startRemoteAndTriggerMidHoldOffline();
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(10);
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      const abort4P = VoiceInput.stopListening({ abort: true });
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_ABORT_DRAIN_MS + 100);
      await abort4P;
      resolvePerm4({ speechRecognition: 'granted' });
      resolveSystemPcm4({ text: 'ABORT_SHOULD_IGNORE' });
      await vi.advanceTimersByTimeAsync(10);
      expect(c4.results.some((r) => r.text.includes('ABORT_SHOULD_IGNORE'))).toBe(false);

      // Case 5: Same pending scenario where normal stop({abort:false}) is waiting on Apple PCM, then owner switches (new startListening) before Apple PCM resolves -> late result MUST be ignored
      await VoiceInput.stopListening({ abort: true });
      platformBridge.start.mockClear();
      transcribeSystemPcm.mockClear();
      let resolveSystemPcm5!: (v: { text: string }) => void;
      transcribeSystemPcm.mockImplementationOnce(() => new Promise((res) => { resolveSystemPcm5 = res; }));
      let resolveStart5!: (v: Record<string, never>) => void;
      platformBridge.start.mockReturnValueOnce(new Promise((res) => { resolveStart5 = res; }));
      const c5 = await startRemoteAndTriggerMidHoldOffline();
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(10);
      const stop5P = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(0);

      // Switch owner before resolveSystemPcm5 arrives
      const nextOwnerResults: Array<{ text: string; isFinal: boolean }> = [];
      const nextOwnerStartP = VoiceInput.startListening((t, f) => nextOwnerResults.push({ text: t, isFinal: f }));
      resolveSystemPcm5({ text: 'OWNER_SWITCH_LATE_IGNORED' });
      resolveStart5({});
      await stop5P;
      await vi.advanceTimersByTimeAsync(10);
      expect(c5.results.some((r) => r.text.includes('OWNER_SWITCH_LATE_IGNORED'))).toBe(false);
      expect(nextOwnerResults.some((r) => r.text.includes('OWNER_SWITCH_LATE_IGNORED'))).toBe(false);
      const cleanupStopP = VoiceInput.stopListening({ abort: true });
      await vi.advanceTimersByTimeAsync(10);
      await cleanupStopP;
      await nextOwnerStartP.catch(() => false);
      expect(streamingBridge.prewarm).not.toHaveBeenCalled();
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).not.toHaveBeenCalled();

      // Case 6 (Round 3 P0): Apple emits listeningState 'started' BEFORE platformBridge.start() Promise settles ->
      // normal stopListening({abort:false}) -> start() resolves (clearing _nativeSession=null in stale-start cleanup) ->
      // stop MUST still await Apple transcribeSystemPcm, deliver merged final text once, remove listeners, and retire owner
      await VoiceInput.stopListening({ abort: true });
      platformBridge.start.mockClear();
      platformBridge.stop.mockClear();
      transcribeSystemPcm.mockClear();
      const removeSpies6: Array<ReturnType<typeof vi.fn>> = [];
      platformBridge.addListener.mockImplementation(async (eventName: string, cb: (ev: any) => void) => {
        platformListeners[eventName] = cb;
        const remove = vi.fn(async () => undefined);
        removeSpies6.push(remove);
        return { remove };
      });
      let resolveSystemPcm6!: (v: { text: string }) => void;
      transcribeSystemPcm.mockImplementationOnce(() => new Promise((res) => { resolveSystemPcm6 = res; }));
      let resolveStart6!: (v: Record<string, never>) => void;
      platformBridge.start.mockReturnValueOnce(new Promise((res) => { resolveStart6 = res; }));

      const c6 = await startRemoteAndTriggerMidHoldOffline();
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(10);
      expect(platformBridge.start).toHaveBeenCalledTimes(1);
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);

      // Native plugin fires listeningState 'started' BEFORE start() Promise resolves
      platformListeners.listeningState?.({ status: 'started' });
      expect(VoiceInput.isListening()).toBe(true);

      let stop6Done = false;
      const stop6P = VoiceInput.stopListening({ abort: false }).then(() => { stop6Done = true; });
      await vi.advanceTimersByTimeAsync(0);
      // Resolve start() while stop is draining -> triggers startListeningInternal stale-start cleanup (_nativeSession = null)
      resolveStart6({});
      await vi.advanceTimersByTimeAsync(10);
      // stop MUST still wait for unresolved Apple transcribeSystemPcm instead of returning early!
      expect(stop6Done).toBe(false);

      resolveSystemPcm6({ text: '异步启动完成补录。' });
      await stop6P;
      expect(stop6Done).toBe(true);
      expect(c6.errors).toEqual([]);
      const final6RecoveryEmissions = c6.results.filter((r) => r.isFinal && r.text.includes('异步启动完成补录'));
      expect(final6RecoveryEmissions).toHaveLength(1);
      expect(c6.results[c6.results.length - 1]).toEqual({ text: '第一句。异步启动完成补录。', isFinal: true });
      expect(c6.listeningStates[c6.listeningStates.length - 1]).toBe(false);
      expect(VoiceInput.isListening()).toBe(false);
      expect(removeSpies6.length).toBeGreaterThan(0);
      for (const remove of removeSpies6) {
        expect(remove).toHaveBeenCalledTimes(1);
      }

      // Subsequent fresh local start works cleanly with zero leaked old owner
      const freshResults: Array<{ text: string; isFinal: boolean }> = [];
      resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [], fetchedAt: Date.now() });
      const freshStartP = VoiceInput.startListening((t, f) => freshResults.push({ text: t, isFinal: f }));
      await expect(freshStartP).resolves.toBe(true);
      platformListeners.partialResults?.({ matches: ['新会话正常'], isFinal: true });
      expect(freshResults).toEqual([{ text: '新会话正常', isFinal: true }]);
      expect(c6.results.some((r) => r.text.includes('新会话正常'))).toBe(false);
      await VoiceInput.stopListening({ abort: false });
      expect(streamingBridge.prewarm).not.toHaveBeenCalled();
      expect(streamingBridge.start).not.toHaveBeenCalled();
      expect(transcribePcm).not.toHaveBeenCalled();
    } finally {
      delete (streamingBridge as Record<string, unknown>).transcribePcm;
      delete (streamingBridge as Record<string, unknown>).transcribeSystemPcm;
      if (prevPlatformAddListener) platformBridge.addListener.mockImplementation(prevPlatformAddListener);
      if (prevStreamingAddListener) streamingBridge.addListener.mockImplementation(prevStreamingAddListener);
      vi.useRealTimers();
    }
  });

  it('triggers local buffered fallback on stopDrainMs timeout without voice.session.end, preserves delivered transcript on timeout error, and stays silent on abort', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const transcribePcm = vi.fn(async () => ({ text: '本地超时兜底文本' }));
    try {
      VoiceInput.setVoiceRecognitionEngine('builtin');
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'transcribePcm', rtype: 'promise' },
            ],
          },
        ],
      });
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.start.mockResolvedValue({});
      streamingBridge.stop.mockResolvedValue(undefined);
      (streamingBridge as Record<string, unknown>).transcribePcm = transcribePcm;

      // 1. VoiceInput end-to-end: stopDrainMs expires without voice.session.end -> local transcribePcm runs before stopListening resolves
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      const viResults: Array<{ text: string; isFinal: boolean }> = [];
      const viErrors: string[] = [];
      const startP = VoiceInput.startListening((t, f) => viResults.push({ text: t, isFinal: f }), undefined, (e) => viErrors.push(e));
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(5);
      }
      expect(FakeWebSocket.instances).toHaveLength(1);
      const wsVi = FakeWebSocket.instances[0]!;
      wsVi.emitOpen();
      const sVi = JSON.parse(wsVi.sent[0]!) as { sessionId: string };
      wsVi.emitMessage({ type: 'voice.session.ready', sessionId: sVi.sessionId });
      expect(await startP).toBe(true);
      audio.emitSamples(new Float32Array(1_600).fill(0.3));

      let viStopDone = false;
      const stopP = VoiceInput.stopListening({ abort: false }).then(() => { viStopDone = true; });
      await vi.advanceTimersByTimeAsync(20);
      expect(viStopDone).toBe(false);
      await vi.advanceTimersByTimeAsync(5_500);
      await stopP;
      expect(viStopDone).toBe(true);
      expect(transcribePcm).toHaveBeenCalledTimes(1);
      expect(viResults).toContainEqual({ text: '本地超时兜底文本', isFinal: true });
      expect(viErrors).toEqual([]);

      // 2. Direct startRemoteVoiceSession: !hasDeliveredTranscript & unhandled fallback -> falls back to onError('stop_drain_timeout')
      FakeWebSocket.instances.length = 0;
      let h1: { stop: (abort?: boolean) => Promise<void> } | null = null;
      const fb1 = vi.fn(() => false);
      const err1 = vi.fn();
      const p1 = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        stopDrainMs: 200,
        onResult: () => {},
        onCaptureStarted: (h) => { h1 = h; },
        onFallback: fb1,
        onError: err1,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(20);
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
      await expect(p1).resolves.toMatchObject({ ok: true });
      audio.emitSamples(new Float32Array(800).fill(0.25));

      const s1Stop = h1!.stop(false);
      await vi.advanceTimersByTimeAsync(250);
      await s1Stop;
      expect(fb1).toHaveBeenCalledWith('stop_drain_timeout', expect.objectContaining({ stoppedByCaller: true, bufferedPcm: expect.any(Int16Array) }));
      expect(err1).toHaveBeenCalledWith('stop_drain_timeout');

      // 3. Direct startRemoteVoiceSession: hasDeliveredTranscript === true -> invokes onError('stop_drain_timeout') without onFallback
      FakeWebSocket.instances.length = 0;
      let h2: { stop: (abort?: boolean) => Promise<void> } | null = null;
      const fb2 = vi.fn();
      const err2 = vi.fn();
      const res2: Array<{ text: string; isFinal: boolean }> = [];
      const p2 = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        stopDrainMs: 200,
        onResult: (text, isFinal) => res2.push({ text, isFinal }),
        onCaptureStarted: (h) => { h2 = h; },
        onFallback: fb2,
        onError: err2,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(20);
      const ws2 = FakeWebSocket.instances[0]!;
      ws2.emitOpen();
      const s2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
      ws2.emitMessage({ type: 'voice.session.ready', sessionId: s2.sessionId });
      await expect(p2).resolves.toMatchObject({ ok: true });
      ws2.emitMessage({ type: 'voice.session.result', sessionId: s2.sessionId, text: '已识别部分', isFinal: false });
      const s2Stop = h2!.stop(false);
      await vi.advanceTimersByTimeAsync(250);
      await s2Stop;
      expect(res2).toEqual([{ text: '已识别部分', isFinal: false }]);
      expect(fb2).not.toHaveBeenCalled();
      expect(err2).toHaveBeenCalledWith('stop_drain_timeout');

      // 4. Explicit stop(true) abort invokes neither onFallback nor onError
      FakeWebSocket.instances.length = 0;
      let h3: { stop: (abort?: boolean) => Promise<void> } | null = null;
      const fb3 = vi.fn();
      const err3 = vi.fn();
      const p3 = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        stopDrainMs: 200,
        onResult: () => {},
        onCaptureStarted: (h) => { h3 = h; },
        onFallback: fb3,
        onError: err3,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(20);
      const ws3 = FakeWebSocket.instances[0]!;
      ws3.emitOpen();
      const s3 = JSON.parse(ws3.sent[0]!) as { sessionId: string };
      ws3.emitMessage({ type: 'voice.session.ready', sessionId: s3.sessionId });
      await expect(p3).resolves.toMatchObject({ ok: true });
      await h3!.stop(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(fb3).not.toHaveBeenCalled();
      expect(err3).not.toHaveBeenCalled();
    } finally {
      delete (streamingBridge as Record<string, unknown>).transcribePcm;
      vi.useRealTimers();
    }
  });

  it('preserves delivered transcript across mid-session remote error and across empty local interim/final after mid-session fallback', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevAddListener = streamingBridge.addListener.getMockImplementation();
    const nativeListeners: Record<string, (ev: any) => void> = {};
    try {
      VoiceInput.setVoiceRecognitionEngine('builtin');
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
            ],
          },
        ],
      });
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.start.mockResolvedValue({});
      streamingBridge.stop.mockImplementation(async () => {
        nativeListeners.listeningState?.({ status: 'stopped' });
      });
      streamingBridge.addListener.mockImplementation(async (eventName: string, cb: (ev: any) => void) => {
        nativeListeners[eventName] = cb;
        return { remove: vi.fn() };
      });

      // Case 1: Remote already delivered partial text, then WS closes abnormally after caller stop without voice.session.end ->
      // never triggers onEnd (must surface ws_closed via onError so partial speech is rescued instead of auto-sent)
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      const rDelivered: Array<{ text: string; isFinal: boolean }> = [];
      const eDelivered: string[] = [];
      const pDelivered = VoiceInput.startListening(
        (text, isFinal) => rDelivered.push({ text, isFinal }),
        undefined,
        (err) => eDelivered.push(err),
      );
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsA = FakeWebSocket.instances[0]!;
      wsA.emitOpen();
      const sA = JSON.parse(wsA.sent[0]!) as { sessionId: string };
      wsA.emitMessage({ type: 'voice.session.ready', sessionId: sA.sessionId });
      await expect(pDelivered).resolves.toBe(true);
      wsA.emitMessage({ type: 'voice.session.result', sessionId: sA.sessionId, text: '已出字前缀', isFinal: false });
      const stopDeliveredP = VoiceInput.stopListening({ abort: false });
      await waitFor(() => expect(wsA.sent.some((raw) => JSON.parse(raw).type === 'voice.session.stop')).toBe(true));
      wsA.close(1006, 'unexpected_drop');
      await stopDeliveredP;
      // On normal caller release with trusted partial text and no PCM finalize, VoiceInput settles text as final
      // (direct startRemoteVoiceSession below still surfaces ws_closed via onError instead of onEnd).
      expect(eDelivered).toEqual([]);
      expect(rDelivered).toEqual([
        { text: '已出字前缀', isFinal: false },
        { text: '已出字前缀', isFinal: true },
      ]);

      // Direct startRemoteVoiceSession close without voice.session.end also triggers onError('ws_closed') instead of onEnd
      FakeWebSocket.instances.length = 0;
      const directEnd = vi.fn();
      const directErr = vi.fn();
      const directP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        onResult: () => {},
        onEnd: directEnd,
        onError: directErr,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const wsDirect = FakeWebSocket.instances[0]!;
      wsDirect.emitOpen();
      const sDirect = JSON.parse(wsDirect.sent[0]!) as { sessionId: string };
      wsDirect.emitMessage({ type: 'voice.session.ready', sessionId: sDirect.sessionId });
      await expect(directP).resolves.toMatchObject({ ok: true });
      wsDirect.emitMessage({ type: 'voice.session.result', sessionId: sDirect.sessionId, text: '半截远程转写', isFinal: false });
      wsDirect.close(1006, 'drop');
      await waitFor(() => expect(directErr).toHaveBeenCalledWith('ws_closed'));
      expect(directEnd).not.toHaveBeenCalled();

      // Case 2: Real FakeWebSocket -> VoiceInput -> mid-hold provider failure after remote partial hands off seamlessly to live local capture,
      // deduplicates seam overlap ('系统设置'), ignores empty updates, and preserves merged text across subsequent local recognitionError
      await VoiceInput.stopListening({ abort: true });
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      FakeWebSocket.instances.length = 0;
      const results: Array<{ text: string; isFinal: boolean }> = [];
      const listeningStates: boolean[] = [];
      const errors: string[] = [];
      const startP = VoiceInput.startListening(
        (text, isFinal) => results.push({ text, isFinal }),
        (listening) => listeningStates.push(listening),
        (err) => errors.push(err),
      );
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const s = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: s.sessionId });
      await expect(startP).resolves.toBe(true);

      audio.emitSamples(new Float32Array(800).fill(0.2));
      ws.emitMessage({ type: 'voice.session.result', sessionId: s.sessionId, text: '打开系统设置', isFinal: false });
      ws.emitMessage({ type: 'voice.session.error', sessionId: s.sessionId, code: 'provider_offline' });

      await waitFor(() => expect(streamingBridge.start).toHaveBeenCalledTimes(1));
      expect(listeningStates).toEqual([true]);
      nativeListeners.listeningState?.({ status: 'started' });

      // Empty local interim must NOT erase '打开系统设置'
      nativeListeners.partialResults?.({ matches: [''], isFinal: false });
      expect(results).toEqual([{ text: '打开系统设置', isFinal: false }]);

      // Local suffix overlaps prefix tail ('系统设置') -> stripped at seam cleanly
      nativeListeners.partialResults?.({ matches: ['系统设置里的网络选项'], isFinal: false });
      expect(results[results.length - 1]).toEqual({ text: '打开系统设置里的网络选项', isFinal: false });

      // Subsequent local failure preserves merged text in results and notifies error cleanly
      nativeListeners.recognitionError?.({ message: 'local_decoder_failed' });
      expect(errors).toEqual(['local_decoder_failed']);
      expect(results[results.length - 1]).toEqual({ text: '打开系统设置里的网络选项', isFinal: false });

      // Case 3: English boundary-aware seam merge across FakeWebSocket -> VoiceInput -> local handoff:
      // keeps short prefixes ('I', 'Go') intact while deduplicating true word-boundary overlap ('we should check the' + 'the auth flow')
      const assertEnglishSeamMerge = async (remotePrefix: string, localSuffix: string, expectedMerged: string) => {
        await VoiceInput.stopListening({ abort: true });
        resetRemoteVoiceClientForTesting({
          primaryDeviceId: 'pc-1',
          providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
          fetchedAt: Date.now(),
        });
        FakeWebSocket.instances.length = 0;
        const seamResults: Array<{ text: string; isFinal: boolean }> = [];
        const seamStartP = VoiceInput.startListening((text, isFinal) => seamResults.push({ text, isFinal }));
        await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
        const seamWs = FakeWebSocket.instances[0]!;
        seamWs.emitOpen();
        const seamStart = JSON.parse(seamWs.sent[0]!) as { sessionId: string };
        seamWs.emitMessage({ type: 'voice.session.ready', sessionId: seamStart.sessionId });
        await expect(seamStartP).resolves.toBe(true);

        const prevStarts = streamingBridge.start.mock.calls.length;
        seamWs.emitMessage({ type: 'voice.session.result', sessionId: seamStart.sessionId, text: remotePrefix, isFinal: false });
        seamWs.emitMessage({ type: 'voice.session.error', sessionId: seamStart.sessionId, code: 'provider_offline' });
        await waitFor(() => expect(streamingBridge.start.mock.calls.length).toBeGreaterThan(prevStarts));
        nativeListeners.listeningState?.({ status: 'started' });
        nativeListeners.partialResults?.({ matches: [localSuffix], isFinal: false });
        expect(seamResults[seamResults.length - 1]).toEqual({ text: expectedMerged, isFinal: false });
      };

      await assertEnglishSeamMerge('I', 'imagine it will work', 'I imagine it will work');
      await assertEnglishSeamMerge('Go', 'good morning', 'Go good morning');
      await assertEnglishSeamMerge('we should check the', 'the auth flow', 'we should check the auth flow');
    } finally {
      await VoiceInput.stopListening({ abort: true });
      streamingBridge.addListener.mockImplementation(prevAddListener);
    }
  });

  it('rescues baseText + remote prefix in real SessionControls when remote fails over to started Web Speech across pre-release onend and post-release timeout, while still sending when local continues', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const webInstances: Array<{
      onstart: (() => void) | null;
      onaudiostart: (() => void) | null;
      onresult: ((e: unknown) => void) | null;
      onend: (() => void) | null;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      abort: ReturnType<typeof vi.fn>;
    }> = [];
    class MockWebSpeech {
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onstart: (() => void) | null = null;
      onaudiostart: (() => void) | null = null;
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start = vi.fn();
      stop = vi.fn();
      abort = vi.fn();
      constructor() {
        webInstances.push(this);
      }
    }
    vi.stubGlobal('SpeechRecognition', MockWebSpeech);
    vi.stubGlobal('webkitSpeechRecognition', undefined);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    try {
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      render(
        <SessionControls
          ws={ws}
          activeSession={{
            name: 'deck_main',
            project: 'main',
            role: 'main',
            agentType: 'claude-code-sdk',
            state: 'idle',
            runtimeType: 'transport',
            projectDir: '/tmp/project',
          }}
          quickData={{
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
          } as any}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );

      const driveRemoteToStartedWebFallback = async (pointerId: number, baseText: string, remotePrefix: string) => {
        resetRemoteVoiceClientForTesting({
          primaryDeviceId: 'pc-1',
          providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
          fetchedAt: Date.now(),
        });
        await probeRemoteMicPermission({ forceRefresh: true });
        FakeWebSocket.instances.length = 0;

        const input = document.querySelector('.controls-input') as HTMLElement;
        input.textContent = baseText;
        fireEvent.input(input);
        input.blur();
        fireEvent.blur(input);
        await vi.advanceTimersByTimeAsync(0);

        fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
          clientX: 180, clientY: 500, pointerId, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
        }));
        await vi.advanceTimersByTimeAsync(360);
        for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
          await vi.advanceTimersByTimeAsync(5);
        }
        expect(FakeWebSocket.instances).toHaveLength(1);
        const clientWs = FakeWebSocket.instances[0]!;
        clientWs.emitOpen();
        const startFrame = JSON.parse(clientWs.sent[0]!) as { sessionId: string };
        clientWs.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
        await vi.advanceTimersByTimeAsync(20);
        audio.emitSamples(new Float32Array(800).fill(0.25));

        const prevCount = webInstances.length;
        clientWs.emitMessage({ type: 'voice.session.result', sessionId: startFrame.sessionId, text: remotePrefix, isFinal: false });
        clientWs.emitMessage({ type: 'voice.session.error', sessionId: startFrame.sessionId, code: 'provider_offline' });
        for (let i = 0; i < 10 && webInstances.length === prevCount; i++) {
          await vi.advanceTimersByTimeAsync(10);
        }
        expect(webInstances).toHaveLength(prevCount + 1);
        const rec = webInstances[webInstances.length - 1]!;
        expect(rec.start).toHaveBeenCalledTimes(1);
        rec.onstart?.();
        return { input, rec };
      };

      // 1. Pre-release natural browser onend (captureStarted=true, zero local words) -> rescues once, zero send even after pointerup
      const c1 = await driveRemoteToStartedWebFallback(101, 'Remote base:', 'remote partial prefix');
      c1.rec.onend?.();
      await vi.advanceTimersByTimeAsync(0);
      fireEvent(c1.input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 101, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(300);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      expect(c1.input.textContent).toBe('Remote base: remote partial prefix');
      expect(document.querySelector('.voice-hold-hud')).toBeNull();

      // 2. Post-release WEB_FINAL_DRAIN_MS timeout after started Web Speech with zero local words -> rescues once, zero send
      const c2 = await driveRemoteToStartedWebFallback(102, 'Drain base:', 'remote prefix before drain');
      fireEvent(c2.input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 102, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(VoiceInput.WEB_FINAL_DRAIN_MS + 100);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      expect(c2.input.textContent).toBe('Drain base: remote prefix before drain');
      expect(document.querySelector('.voice-hold-hud')).toBeNull();

      // 3. Normal continuation with local words + natural onend -> sends combined text cleanly
      const c3 = await driveRemoteToStartedWebFallback(103, 'Send base:', 'remote hello');
      c3.rec.onresult?.({
        results: { length: 1, 0: { 0: { transcript: 'local world' }, isFinal: true } },
      });
      await vi.advanceTimersByTimeAsync(0);
      fireEvent(c3.input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 103, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      c3.rec.onend?.();
      await vi.advanceTimersByTimeAsync(300);
      expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: 'Send base: remote hello local world',
      }));
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
    }
  });

  it('guards fetchTicket under readyTimeoutMs, detects post-ready WS heartbeat/bufferedAmount/offline failures, and hands off mid-session even with empty preFallbackText', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevAddListener = streamingBridge.addListener.getMockImplementation();
    const nativeListeners: Record<string, (ev: any) => void> = {};

    try {
      // 1. Production fetchRemoteVoiceWsTicket boundary receives AbortSignal and aborts actual request on ws_ticket_timeout (and pre-ready offline/cancel)
      const receivedSignals: AbortSignal[] = [];
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementationOnce((opts?: { signal?: AbortSignal }) => {
        if (opts?.signal) receivedSignals.push(opts.signal);
        return new Promise(() => {});
      });
      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      audio.emitSamples(new Float32Array([0.1, -0.1]));
      const ticketHangP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        readyTimeoutMs: 120,
        onResult: () => {},
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(150);
      const ticketHangRes = await ticketHangP;
      expect(ticketHangRes.ok).toBe(false);
      expect(receivedSignals).toHaveLength(1);
      expect(receivedSignals[0]!.aborted).toBe(true);
      if (!ticketHangRes.ok) {
        expect(ticketHangRes.reason).toBe('ws_ticket_timeout');
        expect(ticketHangRes.bufferedPcm?.length).toBeGreaterThanOrEqual(2);
      }
      // Also verify real api.ts fetchRemoteVoiceWsTicket passes AbortSignal directly to fetch()
      const actualApi = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ticket: 't-real' }), { status: 200 }));
      const prevFetch = globalThis.fetch;
      vi.stubGlobal('fetch', fetchSpy);
      try {
        const directCtrl = new AbortController();
        await actualApi.fetchRemoteVoiceWsTicket({ signal: directCtrl.signal });
        expect(fetchSpy).toHaveBeenCalledWith(
          expect.stringContaining('/api/voice/ws-ticket'),
          expect.objectContaining({ method: 'POST', signal: directCtrl.signal }),
        );
      } finally {
        vi.stubGlobal('fetch', prevFetch);
      }

      // 1b. P0 #3 counterexample: pre-ready PCM + initial flush throw OR bufferedAmount stall during voice.session.ready settles readyPromise cleanly without double callback
      FakeWebSocket.instances.length = 0;
      const initFailFb = vi.fn();
      const initFailErr = vi.fn();
      const initThrowP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        readyTimeoutMs: 500,
        onResult: () => {},
        onFallback: initFailFb,
        onError: initFailErr,
        fetchTicket: async () => ({ ticket: 't-init-throw' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsInitThrow = FakeWebSocket.instances[0]!;
      wsInitThrow.emitOpen();
      const sInitThrow = JSON.parse(wsInitThrow.sent[0]!) as { sessionId: string };
      audio.emitSamples(new Float32Array(2_000).fill(0.2));
      const origSend = wsInitThrow.send.bind(wsInitThrow);
      wsInitThrow.send = (data: string) => {
        if (data.includes('voice.session.audio')) throw new Error('socket_broken');
        origSend(data);
      };
      wsInitThrow.emitMessage({ type: 'voice.session.ready', sessionId: sInitThrow.sessionId });
      const initThrowRes = await initThrowP;
      expect(initThrowRes.ok).toBe(false);
      if (!initThrowRes.ok) {
        expect(initThrowRes.reason).toBe('ws_send_failed');
        expect(initThrowRes.bufferedPcm?.length).toBe(2_000);
      }
      expect(initFailFb).not.toHaveBeenCalled();
      expect(initFailErr).not.toHaveBeenCalled();

      FakeWebSocket.instances.length = 0;
      const initStallFb = vi.fn();
      const initStallP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        readyTimeoutMs: 500,
        maxBufferedBytes: 1_024,
        onResult: () => {},
        onFallback: initStallFb,
        fetchTicket: async () => ({ ticket: 't-init-stall' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsInitStall = FakeWebSocket.instances[0]!;
      wsInitStall.emitOpen();
      const sInitStall = JSON.parse(wsInitStall.sent[0]!) as { sessionId: string };
      audio.emitSamples(new Float32Array(2_000).fill(0.2));
      wsInitStall.bufferedAmount = 2_048;
      wsInitStall.emitMessage({ type: 'voice.session.ready', sessionId: sInitStall.sessionId });
      const initStallRes = await initStallP;
      expect(initStallRes.ok).toBe(false);
      if (!initStallRes.ok) {
        expect(initStallRes.reason).toBe('ws_send_stalled');
        expect(initStallRes.bufferedPcm?.length).toBe(2_000);
      }
      expect(initStallFb).not.toHaveBeenCalled();

      // 2. Post-ready ping/pong keeps WS alive; missing pong triggers ws_heartbeat_timeout + onFallback
      FakeWebSocket.instances.length = 0;
      const hbFallback = vi.fn();
      const hbP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        pingIntervalMs: 50,
        pongTimeoutMs: 120,
        onResult: () => {},
        onFallback: hbFallback,
        fetchTicket: async () => ({ ticket: 't-hb' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsHb = FakeWebSocket.instances[0]!;
      wsHb.emitOpen();
      const sHb = JSON.parse(wsHb.sent[0]!) as { sessionId: string };
      wsHb.emitMessage({ type: 'voice.session.ready', sessionId: sHb.sessionId });
      await expect(hbP).resolves.toMatchObject({ ok: true });

      await vi.advanceTimersByTimeAsync(60);
      expect(wsHb.sent.some((raw) => JSON.parse(raw).type === 'ping')).toBe(true);
      wsHb.emitMessage({ type: 'pong' });
      await vi.advanceTimersByTimeAsync(70);
      expect(hbFallback).not.toHaveBeenCalled();

      // Stop replying pong -> triggers ws_heartbeat_timeout
      await vi.advanceTimersByTimeAsync(150);
      expect(hbFallback).toHaveBeenCalledWith('ws_heartbeat_timeout', expect.objectContaining({ stoppedByCaller: false }));

      // 3. bufferedAmount stall triggers ws_send_stalled
      FakeWebSocket.instances.length = 0;
      const stallFallback = vi.fn();
      const stallP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        pingIntervalMs: 40,
        pongTimeoutMs: 5_000,
        sendStallTimeoutMs: 90,
        maxBufferedBytes: 50_000,
        onResult: () => {},
        onFallback: stallFallback,
        fetchTicket: async () => ({ ticket: 't-stall' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsStall = FakeWebSocket.instances[0]!;
      wsStall.emitOpen();
      const sStall = JSON.parse(wsStall.sent[0]!) as { sessionId: string };
      wsStall.emitMessage({ type: 'voice.session.ready', sessionId: sStall.sessionId });
      await expect(stallP).resolves.toMatchObject({ ok: true });
      wsStall.bufferedAmount = 8_192;
      audio.emitSamples(new Float32Array(1_600).fill(0.15));
      await vi.advanceTimersByTimeAsync(120);
      expect(stallFallback).toHaveBeenCalledWith('ws_send_stalled', expect.objectContaining({ stoppedByCaller: false }));

      // 4. window 'offline' triggers immediate network_offline fallback, and listener cleans up cleanly on session end
      FakeWebSocket.instances.length = 0;
      const offlineFallback = vi.fn();
      const offP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        onResult: () => {},
        onFallback: offlineFallback,
        fetchTicket: async () => ({ ticket: 't-off' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsOff = FakeWebSocket.instances[0]!;
      wsOff.emitOpen();
      const sOff = JSON.parse(wsOff.sent[0]!) as { sessionId: string };
      wsOff.emitMessage({ type: 'voice.session.ready', sessionId: sOff.sessionId });
      await expect(offP).resolves.toMatchObject({ ok: true });
      audio.emitSamples(new Float32Array(400).fill(0.3));
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(0);
      expect(offlineFallback).toHaveBeenCalledWith('network_offline', expect.objectContaining({
        stoppedByCaller: false,
        bufferedPcm: expect.any(Int16Array),
      }));

      // 5. VoiceInput hands off to local on mid-session network drop even when preFallbackText is empty, AND preserves prior finalized text when non-empty
      VoiceInput.setVoiceRecognitionEngine('builtin');
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{
          name: 'StreamingSpeech',
          methods: ['available', 'checkPermissions', 'requestPermissions', 'start', 'stop'].map((name) => ({ name, rtype: 'promise' })),
        }],
      });
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.start.mockResolvedValue({});
      streamingBridge.stop.mockImplementation(async () => {
        nativeListeners.listeningState?.({ status: 'stopped' });
      });
      streamingBridge.addListener.mockImplementation(async (eventName: string, cb: (ev: any) => void) => {
        nativeListeners[eventName] = cb;
        return { remove: vi.fn() };
      });
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      FakeWebSocket.instances.length = 0;
      const viResults: Array<{ text: string; isFinal: boolean }> = [];
      const viStartP = VoiceInput.startListening((text, isFinal) => viResults.push({ text, isFinal }));
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const wsVi = FakeWebSocket.instances[0]!;
      wsVi.emitOpen();
      const sVi = JSON.parse(wsVi.sent[0]!) as { sessionId: string };
      wsVi.emitMessage({ type: 'voice.session.ready', sessionId: sVi.sessionId });
      expect(await viStartP).toBe(true);

      // P0 #4 counterexample: record Sentence 1 AND Sentence 2 (sent + queued) BEFORE Sentence 1's async final arrives, then immediately go offline
      wsVi.emitMessage({ type: 'voice.session.result', sessionId: sVi.sessionId, text: '第一句', isFinal: false });
      audio.emitSamples(new Float32Array(1_600).fill(0.25)); // flushed sent tail of Sentence 2
      audio.emitSamples(new Float32Array(400).fill(0.35)); // unsent remainder in pcmQueue of Sentence 2
      wsVi.emitMessage({ type: 'voice.session.result', sessionId: sVi.sessionId, text: '第一句。', isFinal: true });
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(20);
      expect(streamingBridge.start).toHaveBeenCalledTimes(1);
      const initialB64 = (streamingBridge.start.mock.calls[0]?.[0] as { initialPcmBase64?: string } | undefined)?.initialPcmBase64;
      expect(initialB64).toBeTruthy();
      expect(atob(initialB64!).length).toBeGreaterThanOrEqual(4_000); // >= 2000 Int16 samples preserved across async final
      nativeListeners.listeningState?.({ status: 'started' });
      nativeListeners.partialResults?.({ matches: ['第一句。第二句'], isFinal: true });
      expect(viResults[viResults.length - 1]).toEqual({ text: '第一句。第二句', isFinal: true });

      // Empty preFallbackText after ready -> mid-session network drop still hands off to local
      await VoiceInput.stopListening({ abort: true });
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      FakeWebSocket.instances.length = 0;
      const emptyResults: Array<{ text: string; isFinal: boolean }> = [];
      const emptyStartP = VoiceInput.startListening((text, isFinal) => emptyResults.push({ text, isFinal }));
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const wsEmpty = FakeWebSocket.instances[0]!;
      wsEmpty.emitOpen();
      const sEmpty = JSON.parse(wsEmpty.sent[0]!) as { sessionId: string };
      wsEmpty.emitMessage({ type: 'voice.session.ready', sessionId: sEmpty.sessionId });
      expect(await emptyStartP).toBe(true);
      wsEmpty.close(1006, 'drop');
      await vi.advanceTimersByTimeAsync(20);
      expect(streamingBridge.start).toHaveBeenCalledTimes(2);
      nativeListeners.listeningState?.({ status: 'started' });
      nativeListeners.partialResults?.({ matches: ['本地兜底继续识别'], isFinal: true });
      expect(emptyResults[emptyResults.length - 1]).toEqual({ text: '本地兜底继续识别', isFinal: true });

      // 6. P0 #5 counterexample: real SessionControls + real VoiceInput when local fallback is UNAVAILABLE -> mid-session drop auto-stops, keeps transcript, and displays network warning
      await VoiceInput.stopListening({ abort: true });
      vi.stubGlobal('Capacitor', { isNativePlatform: () => false, getPlatform: () => 'web', isPluginAvailable: () => false });
      vi.stubGlobal('SpeechRecognition', undefined);
      vi.stubGlobal('webkitSpeechRecognition', undefined);
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      FakeWebSocket.instances.length = 0;
      const realWs = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      const realView = render(
        <SessionControls
          ws={realWs}
          activeSession={{
            name: 'deck_brain',
            project: 'proj',
            role: 'brain',
            agentType: 'codex-sdk',
            state: 'idle',
            runtimeType: 'transport',
            projectDir: '/tmp/project',
          } as any}
          quickData={{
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
          } as any}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      try {
        const realInput = realView.getByRole('textbox') as HTMLDivElement;
        act(() => realInput.focus());
        const realMic = realView.container.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
        expect(realMic).toBeTruthy();
        fireEvent.click(realMic);
        for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
          await vi.advanceTimersByTimeAsync(5);
        }
        expect(FakeWebSocket.instances).toHaveLength(1);
        const wsReal = FakeWebSocket.instances[0]!;
        wsReal.emitOpen();
        const sReal = JSON.parse(wsReal.sent[0]!) as { sessionId: string };
        wsReal.emitMessage({ type: 'voice.session.ready', sessionId: sReal.sessionId });
        await vi.advanceTimersByTimeAsync(10);
        wsReal.emitMessage({ type: 'voice.session.result', sessionId: sReal.sessionId, text: '远程识别前半句', isFinal: true });
        await vi.advanceTimersByTimeAsync(10);
        expect(realInput.textContent).toBe('远程识别前半句');

        await act(async () => {
          wsReal.close(1006, 'drop');
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(VoiceInput.getLastError()).toBe('ws_closed');
        expect(realView.container.textContent).toContain('voice.network_error_stopped');
        expect(realMic.isConnected).toBe(true);
        expect(realMic.classList.contains('btn-voice-inline-active')).toBe(false);
        expect(realMic.getAttribute('aria-pressed')).toBe('false');
        expect(realInput.textContent).toBe('远程识别前半句');
        expect(realMic.getAttribute('aria-pressed')).toBe('false');
        expect(realInput.textContent).toBe('远程识别前半句');
        expect(realView.container.textContent).toContain('voice.network_error_stopped');
      } finally {
        realView.unmount();
      }
    } finally {
      await VoiceInput.stopListening({ abort: true });
      streamingBridge.addListener.mockImplementation(prevAddListener);
      vi.useRealTimers();
    }
  });

  it('decouples startup failures from unstarted mic/native primes, preserves terminalReason over HTTP AbortError, keeps 30s rolling PCM across late final, and merges post-stop fallback onto prior remote transcript', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevAddListener = streamingBridge.addListener.getMockImplementation();
    const prevTranscribePcm = (streamingBridge as Record<string, unknown>).transcribePcm;
    const prevStartRaw = (streamingBridge as Record<string, unknown>).startRawPcmCapture;
    const prevStopRaw = (streamingBridge as Record<string, unknown>).stopRawPcmCapture;

    try {
      // Counterexample 1a (Round 2 P0 #1): hanging getUserMedia prime + fetch rejecting on AbortSignal settles within readyTimeoutMs with ws_ticket_timeout and stops late stream tracks
      let resolveLateMic!: (stream: MediaStream) => void;
      const lateTrackStop = vi.fn();
      const pendingMicP = new Promise<MediaStream>((res) => {
        resolveLateMic = res;
      });
      audio.getUserMedia.mockImplementationOnce(() => pendingMicP);
      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);

      const ticketSignals: AbortSignal[] = [];
      const hangWithAbortP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        readyTimeoutMs: 120,
        onResult: () => {},
        fetchTicket: (opts?: { signal?: AbortSignal }) => {
          if (opts?.signal) ticketSignals.push(opts.signal);
          return new Promise<{ ticket: string }>((_res, rej) => {
            opts?.signal?.addEventListener('abort', () => {
              rej(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
            }, { once: true });
          });
        },
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(150);
      const hangWithAbortRes = await hangWithAbortP;
      expect(ticketSignals).toHaveLength(1);
      expect(ticketSignals[0]!.aborted).toBe(true);
      expect(hangWithAbortRes.ok).toBe(false);
      if (!hangWithAbortRes.ok) {
        expect(hangWithAbortRes.reason).toBe('ws_ticket_timeout');
      }
      // When the browser permission dialog finally resolves late, the acquired mic stream MUST be stopped immediately
      resolveLateMic({ getTracks: () => [{ stop: lateTrackStop }] } as unknown as MediaStream);
      await vi.advanceTimersByTimeAsync(0);
      expect(lateTrackStop).toHaveBeenCalledTimes(1);

      // Counterexample 1b (Round 2 P0 #1): offline event during ticket fetch rejects fetch with AbortError -> network_offline wins over AbortError
      let offlineSignal: AbortSignal | undefined;
      audio.getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>(() => {}));
      const offlineAbortP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        readyTimeoutMs: 5_000,
        onResult: () => {},
        fetchTicket: (opts?: { signal?: AbortSignal }) => {
          offlineSignal = opts?.signal;
          return new Promise<{ ticket: string }>((_res, rej) => {
            opts?.signal?.addEventListener('abort', () => {
              rej(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
            }, { once: true });
          });
        },
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(0);
      const offlineAbortRes = await offlineAbortP;
      expect(offlineSignal?.aborted).toBe(true);
      expect(offlineAbortRes.ok).toBe(false);
      if (!offlineAbortRes.ok) {
        expect(offlineAbortRes.reason).toBe('network_offline');
      }

      // Counterexample 1c (Round 2 P0 #1): hanging direct native raw PCM start never blocks ws_ticket_timeout settlement
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{
          name: 'StreamingSpeech',
          methods: [
            'available', 'checkPermissions', 'requestPermissions', 'start', 'stop',
            'startRawPcmCapture', 'stopRawPcmCapture', 'transcribePcm',
          ].map((name) => ({ name, rtype: 'promise' })),
        }],
      });
      (streamingBridge as Record<string, unknown>).startRawPcmCapture = vi.fn(() => new Promise(() => {}));
      (streamingBridge as Record<string, unknown>).stopRawPcmCapture = vi.fn(async () => {});
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.addListener.mockResolvedValue({ remove: vi.fn() });
      const nativeHangP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        readyTimeoutMs: 120,
        onResult: () => {},
        fetchTicket: (opts?: { signal?: AbortSignal }) => new Promise<{ ticket: string }>((_res, rej) => {
          opts?.signal?.addEventListener('abort', () => {
            rej(Object.assign(new Error('AbortError'), { name: 'AbortError' }));
          }, { once: true });
        }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(150);
      const nativeHangRes = await nativeHangP;
      expect(nativeHangRes.ok).toBe(false);
      if (!nativeHangRes.ok) {
        expect(nativeHangRes.reason).toBe('ws_ticket_timeout');
      }

      // Counterexample 1d (Round 3 P0 #1): PRIME first -> adopt native prime BEFORE startRawPcmCapture completes -> ws_ticket_timeout and offline settle immediately without waiting on 4s/10s native start timeout!
      const primeStopSpy = vi.fn(async () => {});
      let resolveAdoptedNativeStart!: () => void;
      const adoptedNativeStartSpy = vi.fn(() => new Promise<void>((res) => {
        resolveAdoptedNativeStart = res;
      }));
      (streamingBridge as Record<string, unknown>).startRawPcmCapture = adoptedNativeStartSpy;
      (streamingBridge as Record<string, unknown>).stopRawPcmCapture = primeStopSpy;
      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(adoptedNativeStartSpy).toHaveBeenCalledTimes(1);

      const adoptedNativeTimeoutP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        readyTimeoutMs: 120,
        onResult: () => {},
        fetchTicket: (opts?: { signal?: AbortSignal }) => new Promise<{ ticket: string }>((_res, rej) => {
          opts?.signal?.addEventListener('abort', () => {
            rej(Object.assign(new Error('AbortError'), { name: 'AbortError' }));
          }, { once: true });
        }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(150);
      const adoptedNativeTimeoutRes = await adoptedNativeTimeoutP;
      expect(adoptedNativeTimeoutRes.ok).toBe(false);
      if (!adoptedNativeTimeoutRes.ok) {
        expect(adoptedNativeTimeoutRes.reason).toBe('ws_ticket_timeout');
      }
      expect(primeStopSpy).toHaveBeenCalledTimes(1);

      // Counterexample 1e (Round 3 P0 #2): late native start resolution AFTER timeout/cancel invokes stopRawPcmCapture cleanly without disturbing a later local ASR session; and when superseded by a newer attempt, stale resolution does not stop the newer session
      resolveAdoptedNativeStart();
      await vi.advanceTimersByTimeAsync(0);
      expect(primeStopSpy).toHaveBeenCalledTimes(2);

      // Also test offline + adopted unstarted native prime, then local ASR starts cleanly, and a superseded stale native start never calls stopRawPcmCapture on the newer attempt
      primeStopSpy.mockClear();
      let resolveStaleAttempt!: () => void;
      let startAttemptCallCount = 0;
      (streamingBridge as Record<string, unknown>).startRawPcmCapture = vi.fn(() => {
        startAttemptCallCount += 1;
        if (startAttemptCallCount === 1) {
          return new Promise<void>((res) => {
            resolveStaleAttempt = res;
          });
        }
        return Promise.resolve();
      });
      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      const adoptedOfflineP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        readyTimeoutMs: 5_000,
        onResult: () => {},
        fetchTicket: () => new Promise<{ ticket: string }>(() => {}),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(0);
      const adoptedOfflineRes = await adoptedOfflineP;
      expect(adoptedOfflineRes.ok).toBe(false);
      if (!adoptedOfflineRes.ok) {
        expect(adoptedOfflineRes.reason).toBe('network_offline');
      }
      expect(primeStopSpy).toHaveBeenCalledTimes(1);
      // Newer prime starts attempt #2 BEFORE stale attempt #1 resolves -> stale resolution must NOT stop attempt #2!
      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(startAttemptCallCount).toBe(2);
      resolveStaleAttempt();
      await vi.advanceTimersByTimeAsync(0);
      expect(primeStopSpy).toHaveBeenCalledTimes(1);
      cancelRemoteVoiceCapturePrime();

      // End-to-end VoiceInput check: timeout while raw PCM permission is pending hands off to local ASR (StreamingSpeech.start), and stale raw PCM start rejecting/resolving never interrupts the active local session
      VoiceInput.setVoiceRecognitionEngine('builtin');
      let resolveDelayedRawPerm!: () => void;
      (streamingBridge as Record<string, unknown>).startRawPcmCapture = vi.fn(() => new Promise<void>((res) => {
        resolveDelayedRawPerm = res;
      }));
      const stopRawForVi = vi.fn(async () => {});
      (streamingBridge as Record<string, unknown>).stopRawPcmCapture = stopRawForVi;
      const viListeners: Record<string, (ev: any) => void> = {};
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.start.mockResolvedValue({});
      streamingBridge.stop.mockImplementation(async () => {
        viListeners.listeningState?.({ status: 'stopped' });
      });
      streamingBridge.addListener.mockImplementation(async (eventName: string, cb: (ev: any) => void) => {
        viListeners[eventName] = cb;
        return { remove: vi.fn() };
      });
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementationOnce((opts?: { signal?: AbortSignal }) => new Promise(() => {
        opts?.signal?.addEventListener('abort', () => {}, { once: true });
      }));
      const viLocalResults: Array<{ text: string; isFinal: boolean }> = [];
      const viLocalErrors: string[] = [];
      const viStartRawP = VoiceInput.startListening(
        (text, isFinal) => viLocalResults.push({ text, isFinal }),
        undefined,
        (err) => viLocalErrors.push(err),
      );
      await vi.advanceTimersByTimeAsync(5_100); // > REMOTE_VOICE_CLIENT_READY_TIMEOUT_MS (5000ms) without waiting on 4s/10s native timeout
      expect(await viStartRawP).toBe(true);
      expect(stopRawForVi).toHaveBeenCalledTimes(1);
      expect(streamingBridge.start).toHaveBeenCalledTimes(1);
      // Now stale permission arrives -> local ASR session MUST continue uninterrupted and emit final result!
      resolveDelayedRawPerm();
      await vi.advanceTimersByTimeAsync(10);
      expect(streamingBridge.stop).not.toHaveBeenCalled();
      viListeners.listeningState?.({ status: 'started' });
      viListeners.partialResults?.({ matches: ['本地回退继续识别完成'], isFinal: true });
      expect(viLocalResults).toEqual([{ text: '本地回退继续识别完成', isFinal: true }]);
      expect(viLocalErrors).toEqual([]);
      await VoiceInput.stopListening({ abort: true });

      // Restore web capture for Counterexamples 2 & 3
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{
          name: 'StreamingSpeech',
          methods: ['available', 'checkPermissions', 'requestPermissions', 'start', 'stop', 'transcribePcm']
            .map((name) => ({ name, rtype: 'promise' })),
        }],
      });
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;

      // Counterexample 2 (Round 2 P0 #2): >5s of Sentence 2 is already flushed out of pcmQueue BEFORE late isFinal arrives for Sentence 1 -> all samples within 30s cap survive
      FakeWebSocket.instances.length = 0;
      const lateFinalFb = vi.fn();
      const lateFinalP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        onResult: () => {},
        onFallback: lateFinalFb,
        fetchTicket: async () => ({ ticket: 't-late-final' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsLate = FakeWebSocket.instances[0]!;
      wsLate.emitOpen();
      const sLate = JSON.parse(wsLate.sent[0]!) as { sessionId: string };
      wsLate.emitMessage({ type: 'voice.session.ready', sessionId: sLate.sessionId });
      await expect(lateFinalP).resolves.toMatchObject({ ok: true });
      const sentence1Pcm = new Float32Array(32_000).fill(0.1);
      sentence1Pcm[0] = 0.25;
      audio.emitSamples(sentence1Pcm);
      const sentence2FlushedPcm = new Float32Array(120_000).fill(0.3); // 7.5s > 5s, flushed out of pcmQueue immediately over WS
      sentence2FlushedPcm[0] = 0.75; // earliest sample of Sentence 2 (previously dropped by 5s truncation)
      sentence2FlushedPcm[119_999] = 0.5;
      audio.emitSamples(sentence2FlushedPcm);
      // Late final for Sentence 1 arrives AFTER Sentence 2's 7.5s was already flushed
      wsLate.emitMessage({ type: 'voice.session.result', sessionId: sLate.sessionId, text: '第一句。', isFinal: true });
      wsLate.emitMessage({ type: 'voice.session.error', sessionId: sLate.sessionId, code: 'provider_offline' });
      expect(lateFinalFb).toHaveBeenCalledTimes(1);
      const retainedPcm = (lateFinalFb.mock.calls[0]?.[1] as { bufferedPcm?: Int16Array } | undefined)?.bufferedPcm;
      expect(retainedPcm).toBeDefined();
      expect(retainedPcm!.length).toBe(152_000);
      expect(retainedPcm![32_000]).toBe(24575); // 0.75 * 32767 preserved intact
      expect(retainedPcm![151_999]).toBe(16384); // latest sample preserved

      // Counterexample 3 (Round 2 P0 #3): real VoiceInput stopListening({ abort: false }) drain failure -> post-stop local finalize merges tail onto prior remote transcript without overwriting or duplicating it
      const nativeListeners: Record<string, (ev: any) => void> = {};
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.start.mockResolvedValue({});
      streamingBridge.stop.mockImplementation(async () => {
        nativeListeners.listeningState?.({ status: 'stopped' });
      });
      streamingBridge.addListener.mockImplementation(async (eventName: string, cb: (ev: any) => void) => {
        nativeListeners[eventName] = cb;
        return { remove: vi.fn() };
      });
      const transcribeTailOnly = vi.fn(async () => ({ text: '第二句。' }));
      (streamingBridge as Record<string, unknown>).transcribePcm = transcribeTailOnly;

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValue({ ticket: 't-post-stop-merge' });
      FakeWebSocket.instances.length = 0;

      const mergedResults: Array<{ text: string; isFinal: boolean }> = [];
      const startPostStopP = VoiceInput.startListening((text, isFinal) => mergedResults.push({ text, isFinal }));
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const wsMerge = FakeWebSocket.instances[0]!;
      wsMerge.emitOpen();
      const sMerge = JSON.parse(wsMerge.sent[0]!) as { sessionId: string };
      wsMerge.emitMessage({ type: 'voice.session.ready', sessionId: sMerge.sessionId });
      expect(await startPostStopP).toBe(true);

      // Deliver Sentence 1 remotely, speak Sentence 2 tail, then caller stops and network drops mid-drain
      wsMerge.emitMessage({ type: 'voice.session.result', sessionId: sMerge.sessionId, text: '第一句。', isFinal: true });
      audio.emitSamples(new Float32Array(2_000).fill(0.2));
      const stopMergeP = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(10);
      wsMerge.close(1006, 'drop_during_stop_drain');
      await stopMergeP;

      expect(transcribeTailOnly).toHaveBeenCalledTimes(1);
      expect(mergedResults).toEqual([
        { text: '第一句。', isFinal: true },
        { text: '第一句。第二句。', isFinal: true },
      ]);
    } finally {
      cancelRemoteVoiceCapturePrime();
      await VoiceInput.stopListening({ abort: true });
      streamingBridge.addListener.mockImplementation(prevAddListener);
      if (prevTranscribePcm !== undefined) {
        (streamingBridge as Record<string, unknown>).transcribePcm = prevTranscribePcm;
      } else {
        delete (streamingBridge as Record<string, unknown>).transcribePcm;
      }
      if (prevStartRaw !== undefined) {
        (streamingBridge as Record<string, unknown>).startRawPcmCapture = prevStartRaw;
      } else {
        delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      }
      if (prevStopRaw !== undefined) {
        (streamingBridge as Record<string, unknown>).stopRawPcmCapture = prevStopRaw;
      } else {
        delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      }
      vi.useRealTimers();
    }
  });

  it('awaits _pendingRemoteStop before querying providers and recovers from transient provider_busy across VoiceInput and startRemoteVoiceSession', async () => {
    vi.useFakeTimers();
    try {
      const audio = setupFakeWebAudio({ sampleRate: 16_000 });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValue({ ticket: 't-busy-recovery' });

      // Part 1: VoiceInput back-to-back utterances must finish _pendingRemoteStop BEFORE querying stale /providers
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      FakeWebSocket.instances.length = 0;

      let utterance1Ended = false;
      const providerFetchesDuringStop: boolean[] = [];
      apiMocks.fetchRemoteVoiceProviders.mockImplementation(async () => {
        providerFetchesDuringStop.push(utterance1Ended);
        return {
          primaryDeviceId: 'pc-1',
          canManageServerSharing: false,
          providers: [{
            deviceId: 'pc-1',
            displayName: 'PC',
            model: 'm',
            modelLabel: 'm',
            ready: true,
            busy: !utterance1Ended,
            shareScope: 'account',
            isOwnDevice: true,
          }],
        };
      });

      const r1: string[] = [];
      const s1P = VoiceInput.startListening((t, f) => { if (f) r1.push(t); });
      await vi.advanceTimersByTimeAsync(10);
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const f1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: f1.sessionId });
      expect(await s1P).toBe(true);

      // Begin stopping #1 (ws1 stays open draining) AND mark cache stale right as #2 starts
      const stop1P = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(5);
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: false, busy: true, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now() - 60_000,
      });

      const r2: string[] = [];
      const s2P = VoiceInput.startListening((t, f) => { if (f) r2.push(t); });
      await vi.advanceTimersByTimeAsync(10);
      // Starts immediately without waiting behind ws1 drain; queries /providers right away.
      expect(providerFetchesDuringStop).toEqual([false]);

      // Once provider frees on ws1 end, #2's transient busy retry connects ws2 immediately cleanly.
      utterance1Ended = true;
      ws1.emitMessage({ type: 'voice.session.end', sessionId: f1.sessionId });
      await stop1P;
      await vi.advanceTimersByTimeAsync(260);
      expect(FakeWebSocket.instances).toHaveLength(2);
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.emitOpen();
      const f2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
      ws2.emitMessage({ type: 'voice.session.ready', sessionId: f2.sessionId });
      expect(await s2P).toBe(true);
      expect(getRemoteVoiceState().fallbackNotice).toBeNull();
      ws2.emitMessage({ type: 'voice.session.result', sessionId: f2.sessionId, text: '二句直通', isFinal: true });
      ws2.emitMessage({ type: 'voice.session.end', sessionId: f2.sessionId });
      await VoiceInput.stopListening({ abort: false });
      expect(r2).toEqual(['二句直通']);

      // Part 2: VoiceInput bounded route re-check recovers when initial /providers reports provider_busy then frees
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: false, busy: true, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now() - 60_000,
      });
      FakeWebSocket.instances.length = 0;
      let routeCalls = 0;
      apiMocks.fetchRemoteVoiceProviders.mockImplementation(async () => {
        routeCalls += 1;
        return {
          primaryDeviceId: 'pc-1',
          canManageServerSharing: false,
          providers: [{
            deviceId: 'pc-1',
            displayName: 'PC',
            model: 'm',
            modelLabel: 'm',
            ready: true,
            busy: routeCalls < 2,
            shareScope: 'account',
            isOwnDevice: true,
          }],
        };
      });
      const rRecover: string[] = [];
      const recoverP = VoiceInput.startListening((t, f) => { if (f) rRecover.push(t); });
      await vi.advanceTimersByTimeAsync(300);
      expect(FakeWebSocket.instances).toHaveLength(1);
      const wsRecover = FakeWebSocket.instances[0]!;
      wsRecover.emitOpen();
      const fRecover = JSON.parse(wsRecover.sent[0]!) as { sessionId: string };
      wsRecover.emitMessage({ type: 'voice.session.ready', sessionId: fRecover.sessionId });
      expect(await recoverP).toBe(true);
      wsRecover.emitMessage({ type: 'voice.session.end', sessionId: fRecover.sessionId });
      await VoiceInput.stopListening({ abort: false });

      // Part 3: startRemoteVoiceSession pre-ready provider_busy retries with fresh sessionId + preserves buffered PCM
      FakeWebSocket.instances.length = 0;
      const retrySessionP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        onResult: () => {},
        busyRetryDelayMs: 100,
        maxBusyRetries: 2,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsRetry = FakeWebSocket.instances[0]!;
      wsRetry.emitOpen();
      audio.emitSamples(new Float32Array([0.5, -0.5]));
      const start1 = JSON.parse(wsRetry.sent[0]!) as { sessionId: string; type: string };
      expect(start1.type).toBe('voice.session.start');
      wsRetry.emitMessage({ type: 'voice.session.error', sessionId: start1.sessionId, code: 'provider_busy' });

      // Advance retry delay -> sends second voice.session.start with a NEW sessionId!
      await vi.advanceTimersByTimeAsync(110);
      const start2 = JSON.parse(wsRetry.sent[1]!) as { sessionId: string; type: string };
      expect(start2.type).toBe('voice.session.start');
      expect(start2.sessionId).not.toBe(start1.sessionId);
      wsRetry.emitMessage({ type: 'voice.session.ready', sessionId: start2.sessionId });
      const retryOutcome = await retrySessionP;
      expect(retryOutcome).toMatchObject({ ok: true });
      // Flushed pre-roll audio onto the recovered sessionId
      const audioFrames = wsRetry.sent
        .map((raw) => JSON.parse(raw) as { type: string; sessionId?: string })
        .filter((f) => f.type === 'voice.session.audio');
      expect(audioFrames.some((f) => f.sessionId === start2.sessionId)).toBe(true);
      if (retryOutcome.ok) {
        const stopDone = retryOutcome.handle.stop(false);
        wsRetry.emitMessage({ type: 'voice.session.end', sessionId: start2.sessionId });
        await stopDone;
      }

      // Part 4: Genuine long-lived provider_busy (> maxBusyRetries) fails cleanly with bufferedPcm,
      // and handle.stop(false) mid-retry settles IMMEDIATELY without waiting out busyRetryDelayMs!
      FakeWebSocket.instances.length = 0;
      const failBusyP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        onResult: () => {},
        busyRetryDelayMs: 50,
        maxBusyRetries: 1,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsFail = FakeWebSocket.instances[0]!;
      wsFail.emitOpen();
      audio.emitSamples(new Float32Array([0.25, -0.25]));
      const sf1 = JSON.parse(wsFail.sent[0]!) as { sessionId: string };
      wsFail.emitMessage({ type: 'voice.session.error', sessionId: sf1.sessionId, code: 'provider_busy' });
      await vi.advanceTimersByTimeAsync(60);
      const sf2 = JSON.parse(wsFail.sent[1]!) as { sessionId: string };
      wsFail.emitMessage({ type: 'voice.session.error', sessionId: sf2.sessionId, code: 'provider_busy' });
      const exhausted = await failBusyP;
      expect(exhausted).toMatchObject({ ok: false, cancelled: false, reason: 'provider_busy' });
      if (!exhausted.ok) {
        expect(exhausted.bufferedPcm?.length).toBeGreaterThan(0);
      }

      // Release mid-retry cancels wait timer immediately (even with 5000ms delay!)
      FakeWebSocket.instances.length = 0;
      let releaseHandle: { stop: (abort?: boolean) => Promise<void> } | null = null;
      const cancelMidRetryP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        onResult: () => {},
        onCaptureStarted: (h) => { releaseHandle = h; },
        busyRetryDelayMs: 5_000,
        maxBusyRetries: 2,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsCancel = FakeWebSocket.instances[0]!;
      wsCancel.emitOpen();
      audio.emitSamples(new Float32Array([0.2, -0.2]));
      const sc1 = JSON.parse(wsCancel.sent[0]!) as { sessionId: string };
      wsCancel.emitMessage({ type: 'voice.session.error', sessionId: sc1.sessionId, code: 'provider_busy' });
      await releaseHandle!.stop(false);
      const midCancelRes = await cancelMidRetryP;
      expect(midCancelRes).toMatchObject({ ok: false, cancelled: false, reason: 'provider_busy' });
      expect(wsCancel.sent.filter((raw) => JSON.parse(raw).type === 'voice.session.start')).toHaveLength(1);
    } finally {
      cancelRemoteVoiceCapturePrime();
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
    }
  });

  it('counterexample (Round 1 P0 #1): VoiceInput aborts HTTP busy-recheck immediately on release and prevents late aborted eager from clearing next utterance prime PCM', async () => {
    vi.useFakeTimers();
    const prevTranscribePcm = (streamingBridge as Record<string, unknown>).transcribePcm;
    const prevAddListener = streamingBridge.addListener.getMockImplementation();
    try {
      const audio = setupFakeWebAudio({ sampleRate: 16_000 });
      const transcribePcm = vi.fn(async () => ({ text: '释放立即本地兜底' }));
      VoiceInput.setVoiceRecognitionEngine('builtin');
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'transcribePcm', rtype: 'promise' },
            ],
          },
        ],
      });
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.start.mockResolvedValue({});
      streamingBridge.stop.mockResolvedValue(undefined);
      (streamingBridge as Record<string, unknown>).transcribePcm = transcribePcm;

      // Case A: Release during hung HTTP busy-recheck exits immediately without waiting for HTTP and finalizes PCM locally!
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: false, busy: true, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now() - 60_000,
      });
      let fetchCalls = 0;
      let resolveHungRecheck!: (snap: RemoteVoiceProvidersSnapshot) => void;
      apiMocks.fetchRemoteVoiceProviders.mockImplementation(async () => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          return {
            primaryDeviceId: 'pc-1',
            canManageServerSharing: false,
            providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: true, shareScope: 'account', isOwnDevice: true }],
          };
        }
        return new Promise<RemoteVoiceProvidersSnapshot>((res) => {
          resolveHungRecheck = res;
        });
      });

      const releaseResults: Array<{ text: string; isFinal: boolean }> = [];
      const startReleaseP = VoiceInput.startListening((t, f) => releaseResults.push({ text: t, isFinal: f }));
      await vi.advanceTimersByTimeAsync(260); // enter hung fetchCalls === 2 inside busy re-check
      expect(fetchCalls).toBe(2);
      expect(getRemoteVoiceState().loading).toBe(true);
      audio.emitSamples(new Float32Array([0.5, -0.5, 0.25, -0.25]));

      // Release BEFORE resolveHungRecheck ever resolves: stopListening MUST complete promptly, clear loading, and transcribe PCM!
      const stopReleaseP = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(10);
      await expect(stopReleaseP).resolves.toBeUndefined();
      await expect(startReleaseP).resolves.toBe(false);
      expect(getRemoteVoiceState().loading).toBe(false);
      expect(transcribePcm).toHaveBeenCalledTimes(1);
      expect(releaseResults).toEqual([{ text: '释放立即本地兜底', isFinal: true }]);
      // Resolve orphaned hung HTTP fetch late -> must not publish cancelled snapshot or leave loading=true
      resolveHungRecheck?.({
        primaryDeviceId: 'pc-1',
        canManageServerSharing: false,
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(getRemoteVoiceState().loading).toBe(false);
      expect(getRemoteVoiceState().providers[0]?.busy).toBe(true);

      // Overlapping refresh case: cancelling one signalled refresh while another refresh is in flight MUST keep loading=true until the active refresh completes
      let resolveConcurrentA!: (snap: RemoteVoiceProvidersSnapshot) => void;
      let resolveConcurrentB!: (snap: RemoteVoiceProvidersSnapshot) => void;
      apiMocks.fetchRemoteVoiceProviders
        .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveConcurrentA = res; }))
        .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveConcurrentB = res; }));
      const concurrentCtrl = new AbortController();
      const refreshConcurrentAP = refreshRemoteVoiceProviders({ signal: concurrentCtrl.signal, timeoutMs: 800 });
      const refreshConcurrentBP = refreshRemoteVoiceProviders();
      expect(getRemoteVoiceState().loading).toBe(true);
      concurrentCtrl.abort();
      await refreshConcurrentAP;
      expect(getRemoteVoiceState().loading).toBe(true);
      resolveConcurrentB({
        primaryDeviceId: 'pc-1',
        canManageServerSharing: false,
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
      });
      await refreshConcurrentBP;
      expect(getRemoteVoiceState().loading).toBe(false);
      expect(getRemoteVoiceState().providers[0]?.busy).toBe(false);
      resolveConcurrentA({
        primaryDeviceId: 'pc-1',
        canManageServerSharing: false,
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: false, busy: true, shareScope: 'account', isOwnDevice: true }],
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(getRemoteVoiceState().loading).toBe(false);
      expect(getRemoteVoiceState().providers[0]?.busy).toBe(false);

      // Case B: Abort #1 while its HTTP route check is hung, immediately start #2 with PCM, then resolve #1 late ->
      // #1's delayed teardown MUST NOT cancel #2's prime PCM or emit extra route checks!
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: false, busy: true, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now() - 60_000,
      });
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValue({ ticket: 't-case-b' });
      let resolveOldHungFetch!: (snap: RemoteVoiceProvidersSnapshot) => void;
      let caseBCall = 0;
      apiMocks.fetchRemoteVoiceProviders.mockImplementation(async () => {
        caseBCall += 1;
        if (caseBCall === 1) {
          return new Promise<RemoteVoiceProvidersSnapshot>((res) => {
            resolveOldHungFetch = res;
          });
        }
        return {
          primaryDeviceId: 'pc-1',
          canManageServerSharing: false,
          providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        };
      });

      const startOldP = VoiceInput.startListening(() => {});
      await vi.advanceTimersByTimeAsync(10);
      expect(caseBCall).toBe(1);
      await VoiceInput.stopListening({ abort: true });
      await expect(startOldP).resolves.toBe(false);

      // Immediately start #2 (needs async WS ticket) and capture pre-roll PCM BEFORE #1's late promise resolves
      let resolveTicket2!: (res: { ticket: string }) => void;
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementationOnce(
        () => new Promise<{ ticket: string }>((res) => { resolveTicket2 = res; }),
      );
      const rNext: string[] = [];
      const startNextP = VoiceInput.startListening((t, f) => { if (f) rNext.push(t); });
      await vi.advanceTimersByTimeAsync(10);
      audio.emitSamples(new Float32Array([0.6, -0.6, 0.4, -0.4]));

      // Now #1's delayed HTTP resolves: MUST NOT clear #2's active service or #2's primed PCM!
      resolveOldHungFetch({
        primaryDeviceId: 'pc-1',
        canManageServerSharing: false,
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: true, shareScope: 'account', isOwnDevice: true }],
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(caseBCall).toBe(2); // #1 did NOT fire extra recheck fetches after abort
      expect(VoiceInput.getActiveVoiceService()?.kind).toBe('remote_desktop');

      // Complete #2 WS handshake and verify #2's pre-roll PCM stayed alive and flushed!
      resolveTicket2({ ticket: 't-case-b-2' });
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(1);
      const wsNext = FakeWebSocket.instances[0]!;
      wsNext.emitOpen();
      const sNext = JSON.parse(wsNext.sent[0]!) as { sessionId: string };
      wsNext.emitMessage({ type: 'voice.session.ready', sessionId: sNext.sessionId });
      await expect(startNextP).resolves.toBe(true);
      expect(wsNext.sent.some((raw) => JSON.parse(raw).type === 'voice.session.audio')).toBe(true);
      wsNext.emitMessage({ type: 'voice.session.result', sessionId: sNext.sessionId, text: '第二句音频完整', isFinal: true });
      wsNext.emitMessage({ type: 'voice.session.end', sessionId: sNext.sessionId });
      await VoiceInput.stopListening({ abort: false });
      expect(rNext).toEqual(['第二句音频完整']);
    } finally {
      cancelRemoteVoiceCapturePrime();
      await VoiceInput.stopListening({ abort: true });
      if (prevAddListener) {
        streamingBridge.addListener.mockImplementation(prevAddListener);
      }
      if (prevTranscribePcm !== undefined) {
        (streamingBridge as Record<string, unknown>).transcribePcm = prevTranscribePcm;
      } else {
        delete (streamingBridge as Record<string, unknown>).transcribePcm;
      }
      vi.useRealTimers();
    }
  });

  it('serializes burst voice.session.start -> N x audio -> stop frames per connection generation and fast-cancels queued frames on abort', async () => {
    let ipcListener: ((ev: PcAppRemoteVoiceEvent) => void) | null = null;
    const callOrder: string[] = [];
    let releaseSlowStart!: () => void;
    let resolveSlowAudio!: () => void;
    const currentInfo: PcAppRemoteVoiceProviderInfo = {
      deviceId: 'dev-m3',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
      busy: false,
    };

    const startRemoteSessionMock = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      callOrder.push(`start:begin:${sessionId}`);
      if (sessionId === 's-burst') {
        await new Promise<void>((res) => {
          releaseSlowStart = res;
        });
      }
      callOrder.push(`start:end:${sessionId}`);
      return { ok: true };
    });
    const pushRemotePcmMock = vi.fn(async ({ sessionId, pcmBase64 }: { sessionId: string; pcmBase64: string }) => {
      callOrder.push(`audio:begin:${sessionId}:${pcmBase64}`);
      if (pcmBase64 === 'CHUNK-1') {
        await new Promise<void>((res) => {
          resolveSlowAudio = res;
        });
      }
      callOrder.push(`audio:end:${sessionId}:${pcmBase64}`);
      return { ok: true };
    });
    const stopRemoteSessionMock = vi.fn(async ({ sessionId, abort }: { sessionId: string; abort?: boolean }) => {
      callOrder.push(`${abort ? 'abort' : 'stop'}:${sessionId}`);
      return { ok: true };
    });

    const controller = new RemoteVoiceProviderController({
      isSupported: () => true,
      getWsBaseUrl: () => 'https://relay.example',
      fetchTicket: async () => ({ ticket: 't-serial' }),
      getBridge: () => ({
        voice: {
          getRemoteProviderInfo: async () => currentInfo,
          startRemoteSession: startRemoteSessionMock,
          pushRemotePcm: pushRemotePcmMock,
          stopRemoteSession: stopRemoteSessionMock,
          subscribeRemoteEvents: (cb) => {
            ipcListener = cb;
            return () => { ipcListener = null; };
          },
        },
      }),
    });

    FakeWebSocket.instances.length = 0;
    await controller.start();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();

    // Emit start, 2 audio chunks, and stop synchronously in the same tick while startRemoteSession is slow
    ws.emitMessage({ type: 'voice.session.start', sessionId: 's-burst', locale: 'zh-CN' });
    ws.emitMessage({ type: 'voice.session.audio', sessionId: 's-burst', pcmBase64: 'CHUNK-1' });
    ws.emitMessage({ type: 'voice.session.audio', sessionId: 's-burst', pcmBase64: 'CHUNK-2' });
    ws.emitMessage({ type: 'voice.session.stop', sessionId: 's-burst' });

    await waitFor(() => expect(startRemoteSessionMock).toHaveBeenCalledTimes(1));
    expect(pushRemotePcmMock).not.toHaveBeenCalled();
    expect(stopRemoteSessionMock).not.toHaveBeenCalled();

    releaseSlowStart();
    await waitFor(() => expect(pushRemotePcmMock).toHaveBeenCalledTimes(1));
    expect(stopRemoteSessionMock).not.toHaveBeenCalled();

    resolveSlowAudio();
    await waitFor(() => expect(stopRemoteSessionMock).toHaveBeenCalledTimes(1));
    expect(callOrder).toEqual([
      'start:begin:s-burst',
      'start:end:s-burst',
      'audio:begin:s-burst:CHUNK-1',
      'audio:end:s-burst:CHUNK-1',
      'audio:begin:s-burst:CHUNK-2',
      'audio:end:s-burst:CHUNK-2',
      'stop:s-burst',
    ]);
    ipcListener?.({ type: 'voice.session.end', sessionId: 's-burst' });

    // Queued frames for s-abort are fast-cancelled when abort arrives before they dequeue
    callOrder.length = 0;
    let releasePauseAudio!: () => void;
    pushRemotePcmMock.mockImplementationOnce(async ({ sessionId, pcmBase64 }: { sessionId: string; pcmBase64: string }) => {
      callOrder.push(`audio:begin:${sessionId}:${pcmBase64}`);
      await new Promise<void>((res) => {
        releasePauseAudio = res;
      });
      callOrder.push(`audio:end:${sessionId}:${pcmBase64}`);
      return { ok: true };
    });

    ws.emitMessage({ type: 'voice.session.start', sessionId: 's-abort' });
    ws.emitMessage({ type: 'voice.session.audio', sessionId: 's-abort', pcmBase64: 'PAUSE-1' });
    ws.emitMessage({ type: 'voice.session.audio', sessionId: 's-abort', pcmBase64: 'SKIP-2' });
    ws.emitMessage({ type: 'voice.session.stop', sessionId: 's-abort' });
    await waitFor(() => expect(callOrder).toContain('audio:begin:s-abort:PAUSE-1'));

    ws.emitMessage({ type: 'voice.session.abort', sessionId: 's-abort' });
    releasePauseAudio();
    await waitFor(() => expect(callOrder).toContain('abort:s-abort'));
    expect(callOrder).not.toContain('audio:begin:s-abort:SKIP-2');
    expect(callOrder).not.toContain('stop:s-abort');

    controller.stop();
  });

  it('never preempts active remote rawPcm capture on engine switch or forceRefresh prewarm, releasing only after stop/flush before @capgo start', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [
        {
          name: 'StreamingSpeech',
          methods: [
            { name: 'available' },
            { name: 'checkPermissions' },
            { name: 'requestPermissions' },
            { name: 'prewarm' },
            { name: 'releaseAudioSession' },
            { name: 'start' },
            { name: 'stop' },
            { name: 'startRawPcmCapture' },
            { name: 'stopRawPcmCapture' },
          ],
        },
      ],
    });
    const order: string[] = [];
    const releaseAudioSession = vi.fn(async () => { order.push('releaseAudioSession'); });
    const startRawPcmCapture = vi.fn(async () => { order.push('startRawPcmCapture'); });
    const stopRawPcmCapture = vi.fn(async () => { order.push('stopRawPcmCapture'); });
    Object.assign(streamingBridge, { releaseAudioSession, startRawPcmCapture, stopRawPcmCapture });
    platformBridge.available.mockResolvedValue({ available: true });
    platformBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
    platformBridge.start.mockImplementation(async () => {
      order.push('platform.start');
      platformBridge.listeners.listeningState?.({ status: 'started' });
    });

    try {
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-mac-1', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-remote-release' });
      const startedP = VoiceInput.startListening(vi.fn());
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const startFrame = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
      await expect(startedP).resolves.toBe(true);
      expect(startRawPcmCapture).toHaveBeenCalledTimes(1);

      // Switching preference to 'system' + running SessionControls 240s forceRefresh prewarm while remote rawPcmCapture is active MUST NOT release audio session!
      releaseAudioSession.mockClear();
      VoiceInput.setVoiceRecognitionEngine('system');
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      expect(releaseAudioSession).not.toHaveBeenCalled();

      // Stopping remote session finishes stopRawPcmCapture + flush cleanly BEFORE next @capgo start calls releaseAudioSession -> platform.start
      const stopP = VoiceInput.stopListening({ abort: false });
      ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
      await stopP;
      expect(stopRawPcmCapture).toHaveBeenCalledTimes(1);
      expect(releaseAudioSession).not.toHaveBeenCalled();

      resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [] });
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(order).toEqual([
        'startRawPcmCapture',
        'stopRawPcmCapture',
        'releaseAudioSession',
        'platform.start',
      ]);
      await VoiceInput.stopListening({ abort: true });
    } finally {
      delete (streamingBridge as Record<string, unknown>).releaseAudioSession;
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
    }
  });

  it('wakes blocked startRemoteSession and stopRemoteSession(abort=false) immediately on out-of-band voice.session.abort across 5 cycles', async () => {
    let ipcListener: ((ev: any) => void) | null = null;
    const currentInfo = {
      deviceId: 'dev-mac-abort',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
      busy: false,
    };
    const pendingStarts = new Map<string, { cancel: () => void }>();
    const pendingStops = new Map<string, { cancel: () => void }>();
    const completedStarts: string[] = [];

    const controller = new RemoteVoiceProviderController({
      isSupported: () => true,
      getWsBaseUrl: () => 'https://relay.example',
      fetchTicket: async () => ({ ticket: 't-oob-abort' }),
      getBridge: () => ({
        voice: {
          getRemoteProviderInfo: async () => currentInfo,
          startRemoteSession: vi.fn(async ({ sessionId }: { sessionId: string }) => {
            if (sessionId.startsWith('blocked-start-')) {
              await new Promise<void>((resolve) => {
                pendingStarts.set(sessionId, { cancel: resolve });
              });
              return { ok: false, error: 'cancelled' };
            }
            completedStarts.push(sessionId);
            ipcListener?.({ type: 'voice.session.ready', sessionId });
            return { ok: true };
          }),
          pushRemotePcm: vi.fn(async () => ({ ok: true })),
          stopRemoteSession: vi.fn(async ({ sessionId, abort }: { sessionId: string; abort?: boolean }) => {
            if (abort) {
              const s = pendingStarts.get(sessionId);
              if (s) {
                pendingStarts.delete(sessionId);
                s.cancel();
              }
              const st = pendingStops.get(sessionId);
              if (st) {
                pendingStops.delete(sessionId);
                st.cancel();
              }
              if (sessionId === '*') {
                for (const entry of pendingStarts.values()) entry.cancel();
                for (const entry of pendingStops.values()) entry.cancel();
                pendingStarts.clear();
                pendingStops.clear();
              }
              return { ok: true };
            }
            // Simulate a slow finalize drain waiting on worker end (45s in production).
            await new Promise<void>((resolve) => {
              pendingStops.set(sessionId, { cancel: resolve });
            });
            return { ok: true };
          }),
          subscribeRemoteEvents: (cb) => {
            ipcListener = cb;
            return () => { ipcListener = null; };
          },
        },
      }),
    });

    try {
      FakeWebSocket.instances.length = 0;
      await controller.start();
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();

      // 3 cycles blocking on slow startRemoteSession -> immediate abort -> unblocks immediately
      for (let i = 0; i < 3; i += 1) {
        const sid = `blocked-start-${i}`;
        ws.emitMessage({ type: 'voice.session.start', sessionId: sid });
        await waitFor(() => expect(pendingStarts.has(sid)).toBe(true));
        ws.emitMessage({ type: 'voice.session.abort', sessionId: sid });
        await waitFor(() => expect(pendingStarts.has(sid)).toBe(false));
      }

      // 3 cycles blocking on stop(abort=false) -> immediate abort wakes stop immediately
      for (let i = 0; i < 3; i += 1) {
        const sid = `blocked-stop-${i}`;
        ws.emitMessage({ type: 'voice.session.start', sessionId: sid });
        await waitFor(() => expect(completedStarts).toContain(sid));
        ws.emitMessage({ type: 'voice.session.stop', sessionId: sid });
        await waitFor(() => expect(pendingStops.has(sid)).toBe(true));
        ws.emitMessage({ type: 'voice.session.abort', sessionId: sid });
        await waitFor(() => expect(pendingStops.has(sid)).toBe(false));
      }

      // 7th clean session starts cleanly without error or busy deadlock
      ws.emitMessage({ type: 'voice.session.start', sessionId: 'clean-after-aborts' });
      await waitFor(() => expect(completedStarts).toContain('clean-after-aborts'));
      expect(ws.sent.some((raw) => {
        const f = JSON.parse(raw) as { type?: string; sessionId?: string };
        return f.type === 'voice.session.ready' && f.sessionId === 'clean-after-aborts';
      })).toBe(true);
    } finally {
      controller.stop();
    }
  });

  it('serializes native raw PCM stopRawPcmCapture before starting the next raw PCM capture across 5 rapid cancel cycles', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [
        {
          name: 'StreamingSpeech',
          methods: [
            { name: 'available' },
            { name: 'checkPermissions' },
            { name: 'requestPermissions' },
            { name: 'startRawPcmCapture' },
            { name: 'startRawPcmCaptureWithoutPrompt' },
            { name: 'stopRawPcmCapture' },
          ],
        },
      ],
    });
    let pendingStopResolve: (() => void) | null = null;
    let activeNative = false;
    let overlappedStartDuringStop = false;
    const startRawPcmCaptureWithoutPrompt = vi.fn(async () => {
      if (pendingStopResolve !== null) {
        overlappedStartDuringStop = true;
      }
      activeNative = true;
    });
    const stopRawPcmCapture = vi.fn(async () => {
      if (!activeNative) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          activeNative = false;
          if (pendingStopResolve === done) pendingStopResolve = null;
          resolve();
        };
        pendingStopResolve = done;
        setTimeout(done, 15);
      });
    });
    const prevCheckPermissions = (streamingBridge as Record<string, unknown>).checkPermissions;
    const prevAvailable = (streamingBridge as Record<string, unknown>).available;
    const checkPermissions = vi.fn(async () => ({ speechRecognition: 'granted' as const }));
    const available = vi.fn(async () => ({ available: true }));
    Object.assign(streamingBridge, {
      available,
      startRawPcmCapture: vi.fn(async () => {}),
      startRawPcmCaptureWithoutPrompt,
      stopRawPcmCapture,
      checkPermissions,
    });

    try {
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-raw',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-mac-raw', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      streamingBridge.listeners.rawPcmChunk = undefined;
      await probeRemoteMicPermission();
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });

      // Prime & cancel 5 times rapidly while stopRawPcmCapture is async
      for (let i = 0; i < 5; i += 1) {
        const primed = VoiceInput.primeVoiceGesture();
        expect(primed).toBe(true);
        await waitFor(() => expect(startRawPcmCaptureWithoutPrompt).toHaveBeenCalledTimes(i + 1));
        VoiceInput.cancelVoiceGesturePrime();
        expect(stopRawPcmCapture).toHaveBeenCalledTimes(i + 1);
      }

      // Immediately start 6th remote session -> must wait cleanly for pending stop and succeed with transcript!
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-raw-after-cancels' });
      const results: Array<{ text: string; isFinal: boolean }> = [];
      const errors: string[] = [];
      const start6 = VoiceInput.startListening(
        (t, f) => results.push({ text: t, isFinal: f }),
        undefined,
        (err) => errors.push(err),
      );
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const s6 = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: s6.sessionId });
      await expect(start6).resolves.toBe(true);
      expect(errors).toEqual([]);

      const stop6 = VoiceInput.stopListening({ abort: false });
      ws.emitMessage({ type: 'voice.session.result', sessionId: s6.sessionId, text: '连续取消后正常识别', isFinal: true });
      ws.emitMessage({ type: 'voice.session.end', sessionId: s6.sessionId });
      await stop6;
      expect(results).toEqual([{ text: '连续取消后正常识别', isFinal: true }]);
    } finally {
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      if (prevAvailable !== undefined) {
        (streamingBridge as Record<string, unknown>).available = prevAvailable;
      } else {
        delete (streamingBridge as Record<string, unknown>).available;
      }
      if (prevCheckPermissions !== undefined) {
        (streamingBridge as Record<string, unknown>).checkPermissions = prevCheckPermissions;
      } else {
        delete (streamingBridge as Record<string, unknown>).checkPermissions;
      }
    }
  });

  it('keeps N+1 primed remote raw PCM capture intact when cancelled attempt N resumes late from pending teardown', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [
        {
          name: 'StreamingSpeech',
          methods: [
            { name: 'available' },
            { name: 'checkPermissions' },
            { name: 'requestPermissions' },
            { name: 'prewarm' },
            { name: 'startWithoutPrompt' },
            { name: 'stop' },
            { name: 'startRawPcmCapture' },
            { name: 'startRawPcmCaptureWithoutPrompt' },
            { name: 'stopRawPcmCapture' },
          ],
        },
      ],
    });
    let releaseLocalStop!: () => void;
    const prevAvailable = (streamingBridge as Record<string, unknown>).available;
    const prevCheckPermissions = (streamingBridge as Record<string, unknown>).checkPermissions;
    const prevStartWithoutPrompt = (streamingBridge as Record<string, unknown>).startWithoutPrompt;
    const prevStop = (streamingBridge as Record<string, unknown>).stop;

    const startWithoutPrompt = vi.fn(async () => {
      streamingBridge.listeners.listeningState?.({ status: 'started' });
    });
    const localStop = vi.fn(
      () => new Promise<void>((resolve) => {
        releaseLocalStop = () => {
          streamingBridge.listeners.listeningState?.({ status: 'stopped' });
          resolve();
        };
      }),
    );
    const startRawPcmCaptureWithoutPrompt = vi.fn(async () => {});
    const stopRawPcmCapture = vi.fn(async () => {});

    Object.assign(streamingBridge, {
      available: vi.fn(async () => ({ available: true })),
      checkPermissions: vi.fn(async () => ({ speechRecognition: 'granted' as const })),
      prewarm: vi.fn(async () => {}),
      startWithoutPrompt,
      stop: localStop,
      startRawPcmCapture: vi.fn(async () => {}),
      startRawPcmCaptureWithoutPrompt,
      stopRawPcmCapture,
    });

    try {
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [] });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });

      // 1. Start a local native session and begin normal stop (leaves _pendingStop open).
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      const localDrainP = VoiceInput.stopListening({ abort: false });
      await waitFor(() => expect(localStop).toHaveBeenCalledTimes(1));

      // 2. Attempt N enters startLocalListening and awaits _pendingStop.
      const attemptNListening = vi.fn();
      const attemptNP = VoiceInput.startListening(vi.fn(), attemptNListening);

      // Cancel attempt N while still waiting on _pendingStop (so N's startIntent < _lastStopIntent).
      // Wait only for _intentSeq increment; keep releaseLocalStop pending so attempt N is paused inside awaitPendingStopDrain!
      const stopNP = VoiceInput.stopListening({ abort: false });

      // 3. Switch to remote provider and immediately prime N+1 (establishes active _primedCapture + raw PCM capture).
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-race',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-mac-race', displayName: 'Mac Studio', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      await probeRemoteMicPermission();
      expect(VoiceInput.primeVoiceGesture()).toBe(true);
      await waitFor(() => expect(startRawPcmCaptureWithoutPrompt).toHaveBeenCalledTimes(1));

      // 4. Release local stop -> attempt N wakes up expired! It MUST NOT cancel N+1's _primedCapture or call stopRawPcmCapture.
      releaseLocalStop();
      await Promise.all([localDrainP, stopNP, attemptNP]);
      expect(stopRawPcmCapture).not.toHaveBeenCalled();

      // 5. Start N+1 session -> adopts intact prime without restarting raw PCM capture and transcribes cleanly!
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-race-win' });
      const results: Array<{ text: string; isFinal: boolean }> = [];
      const startNPlus1 = VoiceInput.startListening((t, f) => results.push({ text: t, isFinal: f }));
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const s = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: s.sessionId });
      await expect(startNPlus1).resolves.toBe(true);
      expect(startRawPcmCaptureWithoutPrompt).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(true);

      const stopNPlus1 = VoiceInput.stopListening({ abort: false });
      ws.emitMessage({ type: 'voice.session.result', sessionId: s.sessionId, text: '过期cleanup未误杀新prime', isFinal: true });
      ws.emitMessage({ type: 'voice.session.end', sessionId: s.sessionId });
      await stopNPlus1;
      expect(results).toEqual([{ text: '过期cleanup未误杀新prime', isFinal: true }]);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      if (prevStartWithoutPrompt !== undefined) {
        (streamingBridge as Record<string, unknown>).startWithoutPrompt = prevStartWithoutPrompt;
      } else {
        delete (streamingBridge as Record<string, unknown>).startWithoutPrompt;
      }
      if (prevStop !== undefined) {
        (streamingBridge as Record<string, unknown>).stop = prevStop;
      } else {
        delete (streamingBridge as Record<string, unknown>).stop;
      }
      if (prevAvailable !== undefined) {
        (streamingBridge as Record<string, unknown>).available = prevAvailable;
      } else {
        delete (streamingBridge as Record<string, unknown>).available;
      }
      if (prevCheckPermissions !== undefined) {
        (streamingBridge as Record<string, unknown>).checkPermissions = prevCheckPermissions;
      } else {
        delete (streamingBridge as Record<string, unknown>).checkPermissions;
      }
    }
  });

  it('counterexample (Round 2 P0): un-tokenized gesture prime retains unique ownerToken so PC self-primary PCM drain, local handoff cancellation, and direct startRemoteVoiceSession adoption release mics cleanly without wildcard bleed', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(globalThis.navigator, 'permissions', {
      configurable: true,
      value: {
        query: vi.fn(async () => ({ state: 'granted', onchange: null })),
      },
    });
    VoiceInput.setVoiceRecognitionEngine('builtin');
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [
        {
          name: 'StreamingSpeech',
          methods: [
            { name: 'available' },
            { name: 'checkPermissions' },
            { name: 'prewarm' },
            { name: 'startWithoutPrompt' },
            { name: 'start' },
            { name: 'stop' },
          ],
        },
      ],
    });
    const prevStart = (streamingBridge as Record<string, unknown>).start;
    const prevStop = (streamingBridge as Record<string, unknown>).stop;
    const prevAvailable = (streamingBridge as Record<string, unknown>).available;
    const prevCheckPermissions = (streamingBridge as Record<string, unknown>).checkPermissions;
    const localStartSpy = vi.fn(async (_opts?: { initialPcmBase64?: string }) => {
      streamingBridge.listeners.listeningState?.({ status: 'started' });
    });
    const localStopSpy = vi.fn(async () => {
      streamingBridge.listeners.listeningState?.({ status: 'stopped' });
    });
    Object.assign(streamingBridge, {
      available: vi.fn(async () => ({ available: true })),
      checkPermissions: vi.fn(async () => ({ speechRecognition: 'granted' as const })),
      prewarm: vi.fn(async () => {}),
      start: localStartSpy,
      stop: localStopSpy,
    });

    try {
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });

      // A. Un-tokenized pointerdown prime (starts on remote primary, then switches to PC self-primary before startListening)
      //    retains unique ownerToken so PC self-primary drains pre-roll PCM, releases WebAudio mic, and transcribes normally.
      setLocalPcAppRemoteDeviceIdForTesting('dev-pc-self');
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-remote-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-remote-1', displayName: 'Remote PC', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
          { deviceId: 'dev-pc-self', displayName: 'This PC', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      markWebMicPermissionKnownGranted(true);

      expect(VoiceInput.primeVoiceGesture()).toBe(true);
      await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(1));
      const selfPrimeToken = getActiveRemoteVoiceCapturePrimeOwnerToken();
      expect(typeof selfPrimeToken).toBe('symbol');
      expect(hasRemoteVoiceCapturePrime()).toBe(true);
      audio.emitSamples(new Float32Array([0.25, -0.25, 0.5, -0.5]));

      apiMocks.savePrimaryRemoteVoiceProvider.mockResolvedValueOnce({ ok: true, primaryDeviceId: 'dev-pc-self' });
      await selectPrimaryRemoteVoiceProvider('dev-pc-self');

      const selfResults: Array<{ text: string; isFinal: boolean }> = [];
      await expect(VoiceInput.startListening((t, f) => selfResults.push({ text: t, isFinal: f }))).resolves.toBe(true);
      expect(FakeWebSocket.instances).toHaveLength(0);
      expect(hasRemoteVoiceCapturePrime()).toBe(false);
      expect(audio.stopTrack).toHaveBeenCalledTimes(1);
      expect(audio.closeCtx).toHaveBeenCalledTimes(1);
      expect(localStartSpy).toHaveBeenCalledTimes(1);
      const startOpts = localStartSpy.mock.calls[0]?.[0];
      expect(startOpts?.initialPcmBase64).toBeTruthy();
      expect(Array.from(decodeBase64ToInt16Pcm(startOpts!.initialPcmBase64!)).slice(0, 4)).toEqual([8192, -8192, 16384, -16384]);

      streamingBridge.listeners.partialResults?.({ matches: ['本机自选预录正常'], isFinal: true });
      await VoiceInput.stopListening({ abort: false });
      expect(selfResults).toEqual([{ text: '本机自选预录正常', isFinal: true }]);

      // B. Un-tokenized pointerdown prime -> remotePrimary switches to null -> local startListening cancels ONLY its entry prime and releases WebAudio mic.
      setLocalPcAppRemoteDeviceIdForTesting(null);
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-remote-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-remote-1', displayName: 'Remote PC', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      markWebMicPermissionKnownGranted(true);
      audio.getUserMedia.mockClear();
      audio.stopTrack.mockClear();
      audio.closeCtx.mockClear();
      localStartSpy.mockClear();

      expect(VoiceInput.primeVoiceGesture()).toBe(true);
      await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(1));
      expect(typeof getActiveRemoteVoiceCapturePrimeOwnerToken()).toBe('symbol');

      apiMocks.savePrimaryRemoteVoiceProvider.mockResolvedValueOnce({ ok: true, primaryDeviceId: null });
      await selectPrimaryRemoteVoiceProvider(null);
      const localResults: Array<{ text: string; isFinal: boolean }> = [];
      await expect(VoiceInput.startListening((t, f) => localResults.push({ text: t, isFinal: f }))).resolves.toBe(true);
      expect(hasRemoteVoiceCapturePrime()).toBe(false);
      expect(audio.stopTrack).toHaveBeenCalledTimes(1);
      expect(audio.closeCtx).toHaveBeenCalledTimes(1);
      expect(localStartSpy).toHaveBeenCalledTimes(1);
      streamingBridge.listeners.partialResults?.({ matches: ['切回本地释放旧prime'], isFinal: true });
      await VoiceInput.stopListening({ abort: false });
      expect(localResults).toEqual([{ text: '切回本地释放旧prime', isFinal: true }]);

      // C. Direct startRemoteVoiceSession without explicit primeOwnerToken adopts un-tokenized prime created before entry,
      // while mismatched explicit primeOwnerToken does NOT wildcard-adopt an unrelated prime.
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-remote-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-remote-1', displayName: 'Remote PC', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      FakeWebSocket.instances.length = 0;
      audio.getUserMedia.mockClear();
      audio.stopTrack.mockClear();
      audio.closeCtx.mockClear();

      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      await waitFor(() => expect(audio.getUserMedia).toHaveBeenCalledTimes(1));
      const directToken = getActiveRemoteVoiceCapturePrimeOwnerToken();
      expect(typeof directToken).toBe('symbol');
      audio.emitSamples(new Float32Array([0.125, -0.125]));

      // Mismatched explicit token must NOT adopt or cancel existing un-tokenized prime.
      const mismatchedCtrl = new AbortController();
      mismatchedCtrl.abort();
      const mismatchedRes = await startRemoteVoiceSession({
        targetDeviceId: 'dev-remote-1',
        primeOwnerToken: Symbol('unrelated-attempt'),
        onResult: vi.fn(),
        signal: mismatchedCtrl.signal,
      });
      expect(mismatchedRes).toEqual({ ok: false, cancelled: true, reason: 'cancelled' });
      expect(getActiveRemoteVoiceCapturePrimeOwnerToken()).toBe(directToken);
      expect(audio.stopTrack).not.toHaveBeenCalled();

      // Direct startRemoteVoiceSession without primeOwnerToken adopts directToken cleanly (single getUserMedia, flushes pre-roll PCM).
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-direct-adopt' });
      const directResults: Array<{ text: string; isFinal: boolean }> = [];
      const directP = startRemoteVoiceSession({
        targetDeviceId: 'dev-remote-1',
        onResult: (text, isFinal) => directResults.push({ text, isFinal }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const startFrame = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
      const startedDirect = await directP;
      expect(startedDirect.ok).toBe(true);
      if (!startedDirect.ok) throw new Error('expected ok');
      expect(audio.getUserMedia).toHaveBeenCalledTimes(1);
      expect(hasRemoteVoiceCapturePrime()).toBe(false);

      const stopDirectP = startedDirect.handle.stop(false);
      await waitFor(() => expect(ws.sent.some((raw) => JSON.parse(raw).type === 'voice.session.stop')).toBe(true));
      ws.emitMessage({ type: 'voice.session.result', sessionId: startFrame.sessionId, text: '直接会话复用无token预录', isFinal: true });
      ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
      await stopDirectP;
      expect(directResults).toEqual([{ text: '直接会话复用无token预录', isFinal: true }]);
      expect(audio.stopTrack).toHaveBeenCalledTimes(1);
      expect(audio.closeCtx).toHaveBeenCalledTimes(1);
    } finally {
      setLocalPcAppRemoteDeviceIdForTesting(null);
      await VoiceInput.stopListening({ abort: true });
      resetRemoteVoiceClientForTesting();
      Object.assign(streamingBridge, {
        start: prevStart,
        stop: prevStop,
        available: prevAvailable,
        checkPermissions: prevCheckPermissions,
      });
    }
  });

  it('invokes startRawPcmCaptureWithoutPrompt synchronously at t=0 when idle, and defers until stop teardown finishes when release is pending', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [{
        name: 'StreamingSpeech',
        methods: [
          { name: 'startRawPcmCapture' },
          { name: 'stopRawPcmCapture' },
          { name: 'startRawPcmCaptureWithoutPrompt' },
        ],
      }],
    });
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'dev-remote-1',
      fetchedAt: Date.now(),
      providers: [
        { deviceId: 'dev-remote-1', displayName: 'Remote PC', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
      ],
    });
    const prevStartRaw = (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
    const prevStopRaw = (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
    const prevStartWithoutPrompt = (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
    let releaseStop!: () => void;
    let stopGate: Promise<void> | null = null;
    const startRawPcmCapture = vi.fn(async () => {});
    const startRawPcmCaptureWithoutPrompt = vi.fn(async () => {});
    const stopRawPcmCapture = vi.fn(async () => {
      if (stopGate) await stopGate;
    });
    streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
      streamingBridge.listeners[name] = fn;
      return { remove: vi.fn(async () => {}) };
    });
    Object.assign(streamingBridge, {
      startRawPcmCapture,
      stopRawPcmCapture,
      startRawPcmCaptureWithoutPrompt,
    });

    try {
      await probeRemoteMicPermission();
      expect(fake.getUserMedia).not.toHaveBeenCalled();

      // 1. Idle (no pending release): startRawPcmCaptureWithoutPrompt fires synchronously at t=0
      expect(isPendingRemoteNativeMicRelease()).toBe(false);
      expect(primeRemoteVoiceCapture({ allowPrompt: false })).toBe(true);
      expect(startRawPcmCaptureWithoutPrompt).toHaveBeenCalledTimes(1);

      // Cancel with pending hardware stop gate -> isPendingRemoteNativeMicRelease() becomes true
      stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
      cancelRemoteVoiceCapturePrime();
      const firstReleaseP = awaitPendingRemoteNativeMicRelease();
      expect(isPendingRemoteNativeMicRelease()).toBe(true);

      // 2. Pending release: next prime defers startRawPcmCaptureWithoutPrompt until stop finishes
      startRawPcmCaptureWithoutPrompt.mockClear();
      expect(primeRemoteVoiceCapture({ allowPrompt: false })).toBe(true);
      expect(startRawPcmCaptureWithoutPrompt).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(startRawPcmCaptureWithoutPrompt).not.toHaveBeenCalled();

      // 3. Releasing stop unblocks deferred start
      releaseStop();
      await firstReleaseP;
      await waitFor(() => expect(startRawPcmCaptureWithoutPrompt).toHaveBeenCalledTimes(1));

      // 4. Cancel while waiting on a new pending stop suppresses startRawPcmCaptureWithoutPrompt after stop resolves
      stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
      cancelRemoteVoiceCapturePrime();
      const secondReleaseP = awaitPendingRemoteNativeMicRelease();
      expect(isPendingRemoteNativeMicRelease()).toBe(true);
      startRawPcmCaptureWithoutPrompt.mockClear();
      expect(primeRemoteVoiceCapture({ allowPrompt: false })).toBe(true);
      expect(startRawPcmCaptureWithoutPrompt).not.toHaveBeenCalled();
      cancelRemoteVoiceCapturePrime();
      releaseStop();
      await secondReleaseP;
      await Promise.resolve();
      expect(startRawPcmCaptureWithoutPrompt).not.toHaveBeenCalled();
    } finally {
      cancelRemoteVoiceCapturePrime();
      await awaitPendingRemoteNativeMicRelease();
      resetRemoteVoiceClientForTesting();
      if (prevStartRaw === undefined) delete (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
      else (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture = prevStartRaw;
      if (prevStopRaw === undefined) delete (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
      else (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture = prevStopRaw;
      if (prevStartWithoutPrompt === undefined) delete (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt = prevStartWithoutPrompt;
    }
  });

  it('recovers via WebAudio fallback or explicit error when adopted native raw-PCM prime returns started=false, and gives pc_app >5s finalize drain', async () => {
    vi.useFakeTimers();
    const fakeAudio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevStartRaw = (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
    const prevStopRaw = (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
    const prevStartWithoutPrompt = (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
    const prevTranscribePcm = (streamingBridge as Record<string, unknown>).transcribePcm;
    let releaseStopGate!: () => void;
    const stopGate = new Promise<void>((res) => { releaseStopGate = res; });
    const startRawPcmCapture = vi.fn(async () => {});
    const startRawPcmCaptureWithoutPrompt = vi.fn(async () => {});
    const stopRawPcmCapture = vi.fn(async () => stopGate);
    streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
      streamingBridge.listeners[name] = fn;
      return { remove: vi.fn(async () => {}) };
    });
    Object.assign(streamingBridge, {
      startRawPcmCapture,
      stopRawPcmCapture,
      startRawPcmCaptureWithoutPrompt,
    });
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [
        {
          name: 'StreamingSpeech',
          methods: [
            { name: 'available', rtype: 'promise' },
            { name: 'checkPermissions', rtype: 'promise' },
            { name: 'requestPermissions', rtype: 'promise' },
            { name: 'start', rtype: 'promise' },
            { name: 'stop', rtype: 'promise' },
            { name: 'startRawPcmCapture', rtype: 'promise' },
            { name: 'stopRawPcmCapture', rtype: 'promise' },
            { name: 'startRawPcmCaptureWithoutPrompt', rtype: 'promise' },
          ],
        },
      ],
    });
    streamingBridge.available.mockResolvedValue({ available: true });
    streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
    streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });

    try {
      // 1. Prime where shouldPreservePlaybackOnPrime causes startNativeRawPcmCaptureWithTimeout
      // to resolve started=false right before playback stops -> must fall back to WebAudio instead of silent null
      await probeRemoteMicPermission();
      expect(primeRemoteVoiceCapture({ allowPrompt: false })).toBe(true);
      cancelRemoteVoiceCapturePrime(); // arms pending native mic release against stopGate
      FakeWebSocket.instances.length = 0;
      const ownerToken = Symbol('adopted-false-start');
      let preserveChecks = 0;
      const onPrimeErr1 = vi.fn();
      expect(primeRemoteVoiceCapture({
        allowPrompt: true,
        ownerToken,
        shouldPreservePlaybackOnPrime: () => ++preserveChecks <= 1,
        onError: onPrimeErr1,
      })).toBe(true);

      // Flush pending stopGate while un-adopted: isNativeCaptureAllowed() sees preserve=true (started=false),
      // then preserve flips false -> startWebPrime runs cleanly instead of returning silent null!
      releaseStopGate();
      await vi.advanceTimersByTimeAsync(10);
      expect(fakeAudio.getUserMedia).toHaveBeenCalledTimes(1);
      expect(onPrimeErr1).not.toHaveBeenCalled();

      const err1 = vi.fn();
      const cap1 = vi.fn();
      const session1P = startRemoteVoiceSession({
        targetDeviceId: 'm3-1',
        primeOwnerToken: ownerToken,
        onResult: () => {},
        onCaptureStarted: cap1,
        onError: err1,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(20);
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
      const res1 = await session1P;
      expect(res1.ok).toBe(true);
      expect(cap1).toHaveBeenCalledTimes(1);
      expect(err1).not.toHaveBeenCalled();
      if (res1.ok) await res1.handle.stop(true);

      // 2. When WebAudio is ALSO unavailable and native prime resolves started=false (without cancel/stopOnReady/active preserve) -> fails explicitly with native_raw_pcm_start_failed
      vi.stubGlobal('AudioContext', undefined);
      vi.stubGlobal('webkitAudioContext', undefined);
      let releaseGate2!: () => void;
      const gate2 = new Promise<void>((res) => { releaseGate2 = res; });
      stopRawPcmCapture.mockImplementationOnce(async () => gate2);
      stopRawPcmCapture.mockImplementationOnce(async () => {});
      expect(primeRemoteVoiceCapture({ allowPrompt: false })).toBe(true);
      cancelRemoteVoiceCapturePrime();
      const ownerToken2 = Symbol('prime-false-no-webaudio');
      let preserveChecks2 = 0;
      const onPrimeErr2 = vi.fn();
      expect(primeRemoteVoiceCapture({
        allowPrompt: false,
        ownerToken: ownerToken2,
        shouldPreservePlaybackOnPrime: () => ++preserveChecks2 <= 1,
        onError: onPrimeErr2,
      })).toBe(true);
      releaseGate2();
      await vi.advanceTimersByTimeAsync(10);
      expect(onPrimeErr2).toHaveBeenCalledWith('native_raw_pcm_start_failed', false);

      // 3. pc_app provider (M3 Qwen3-ASR 1.7B) uses extended stopDrainMs (>5s) and delivers slow 12s final without premature timeout
      setupFakeWebAudio({ sampleRate: 16_000 });
      stopRawPcmCapture.mockImplementation(async () => {});
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-qwen',
        providers: [{
          deviceId: 'm3-qwen',
          displayName: 'M3 (Qwen3-ASR 1.7B)',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
        fetchedAt: Date.now(),
      });
      const pcResults: Array<{ text: string; isFinal: boolean }> = [];
      const pcErrors: string[] = [];
      const pcStartP = VoiceInput.startListening(
        (text, isFinal) => pcResults.push({ text, isFinal }),
        undefined,
        (err) => pcErrors.push(err),
      );
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const wsPc = FakeWebSocket.instances[0]!;
      wsPc.emitOpen();
      const sPc = JSON.parse(wsPc.sent[0]!) as { sessionId: string };
      wsPc.emitMessage({ type: 'voice.session.ready', sessionId: sPc.sessionId });
      expect(await pcStartP).toBe(true);

      let pcStopDone = false;
      const pcStopP = VoiceInput.stopListening({ abort: false }).then(() => { pcStopDone = true; });
      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(4_000);
        wsPc.emitMessage({ type: 'pong' });
      }
      // Must NOT have timed out at 5_000ms!
      expect(pcStopDone).toBe(false);
      expect(pcErrors).toEqual([]);

      wsPc.emitMessage({ type: 'voice.session.result', sessionId: sPc.sessionId, text: 'M3慢速长句终解', isFinal: true });
      wsPc.emitMessage({ type: 'voice.session.end', sessionId: sPc.sessionId });
      await pcStopP;
      expect(pcStopDone).toBe(true);
      expect(pcResults).toEqual([{ text: 'M3慢速长句终解', isFinal: true }]);
      expect(pcErrors).toEqual([]);
    } finally {
      cancelRemoteVoiceCapturePrime();
      await awaitPendingRemoteNativeMicRelease().catch(() => {});
      resetRemoteVoiceClientForTesting();
      if (prevTranscribePcm === undefined) delete (streamingBridge as Record<string, unknown>).transcribePcm;
      else (streamingBridge as Record<string, unknown>).transcribePcm = prevTranscribePcm;
      if (prevStartRaw === undefined) delete (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
      else (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture = prevStartRaw;
      if (prevStopRaw === undefined) delete (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
      else (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture = prevStopRaw;
      if (prevStartWithoutPrompt === undefined) delete (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt = prevStartWithoutPrompt;
      vi.useRealTimers();
    }
  });

  it('surfaces post-ready mic setup failure or WebAudio fallback outcome cleanly when voice.session.ready arrives first', async () => {
    vi.useFakeTimers();
    const { REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS } = await import('../src/remote-voice-client.js');
    const prevStartRaw = (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
    const prevStopRaw = (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
    const prevStartWithoutPrompt = (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
    const startRawPcmCapture = vi.fn();
    const stopRawPcmCapture = vi.fn(async () => {});
    const startRawPcmCaptureWithoutPrompt = vi.fn(async () => {});
    streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
      streamingBridge.listeners[name] = fn;
      return { remove: vi.fn(async () => {}) };
    });
    Object.assign(streamingBridge, {
      startRawPcmCapture,
      stopRawPcmCapture,
      startRawPcmCaptureWithoutPrompt,
    });
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [
        {
          name: 'StreamingSpeech',
          methods: [
            { name: 'available', rtype: 'promise' },
            { name: 'checkPermissions', rtype: 'promise' },
            { name: 'requestPermissions', rtype: 'promise' },
            { name: 'start', rtype: 'promise' },
            { name: 'stop', rtype: 'promise' },
            { name: 'startRawPcmCapture', rtype: 'promise' },
            { name: 'stopRawPcmCapture', rtype: 'promise' },
            { name: 'startRawPcmCaptureWithoutPrompt', rtype: 'promise' },
          ],
        },
      ],
    });
    streamingBridge.available.mockResolvedValue({ available: true });
    streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
    streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });

    try {
      // 1. Direct startRemoteVoiceSession without WebAudio: WS emits ready BEFORE hung native capture times out -> aborts WS & fires onError once
      vi.stubGlobal('AudioContext', undefined);
      vi.stubGlobal('webkitAudioContext', undefined);
      startRawPcmCapture.mockImplementation(() => new Promise<void>(() => {}));
      FakeWebSocket.instances.length = 0;
      const err1 = vi.fn();
      const fb1 = vi.fn(() => false);
      const cap1 = vi.fn();
      const s1P = startRemoteVoiceSession({
        targetDeviceId: 'm3-1',
        onResult: () => {},
        onCaptureStarted: cap1,
        onFallback: fb1,
        onError: err1,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(20);
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const start1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: start1.sessionId });
      const res1 = await s1P;
      expect(res1.ok).toBe(true);
      expect(cap1).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS + 50);
      expect(fb1).toHaveBeenCalledTimes(1);
      expect(err1).toHaveBeenCalledTimes(1);
      expect(err1.mock.calls[0]?.[0]).toMatch(/native_raw_pcm_start_timeout|native_raw_pcm_start_failed/);
      expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
      expect(ws1.sent.some((raw) => JSON.parse(raw).type === 'voice.session.abort')).toBe(true);

      // 2. Direct startRemoteVoiceSession WITH WebAudio available: WS emits ready BEFORE native capture rejects,
      //    WebAudio fallback succeeds -> no error, onCaptureStarted fires, PCM streams cleanly!
      const audio2 = setupFakeWebAudio({ sampleRate: 16_000 });
      let rejectNative2!: (err: Error) => void;
      startRawPcmCapture.mockImplementationOnce(() => new Promise<void>((_res, rej) => { rejectNative2 = rej; }));
      FakeWebSocket.instances.length = 0;
      const err2 = vi.fn();
      const cap2 = vi.fn();
      const s2P = startRemoteVoiceSession({
        targetDeviceId: 'm3-1',
        onResult: () => {},
        onCaptureStarted: cap2,
        onError: err2,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(20);
      const ws2 = FakeWebSocket.instances[0]!;
      ws2.emitOpen();
      const start2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
      ws2.emitMessage({ type: 'voice.session.ready', sessionId: start2.sessionId });
      const res2 = await s2P;
      expect(res2.ok).toBe(true);
      rejectNative2(new Error('native_start_boom'));
      await vi.advanceTimersByTimeAsync(10);
      expect(err2).not.toHaveBeenCalled();
      expect(cap2).toHaveBeenCalledTimes(1);
      audio2.emitSamples(new Float32Array(2_048).fill(0.25));
      expect(ws2.sent.some((raw) => JSON.parse(raw).type === 'voice.session.audio')).toBe(true);
      if (res2.ok) await res2.handle.stop(true);

      // 3. Same ready-first race when WebAudio fallback ALSO rejects -> aborts WS & calls onError once
      audio2.getUserMedia.mockRejectedValue(Object.assign(new Error('Mic busy'), { name: 'NotReadableError' }));
      let rejectNative3!: (err: Error) => void;
      startRawPcmCapture.mockImplementationOnce(() => new Promise<void>((_res, rej) => { rejectNative3 = rej; }));
      FakeWebSocket.instances.length = 0;
      const err3 = vi.fn();
      const s3P = startRemoteVoiceSession({
        targetDeviceId: 'm3-1',
        onResult: () => {},
        onError: err3,
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      });
      await vi.advanceTimersByTimeAsync(20);
      const ws3 = FakeWebSocket.instances[0]!;
      ws3.emitOpen();
      const start3 = JSON.parse(ws3.sent[0]!) as { sessionId: string };
      ws3.emitMessage({ type: 'voice.session.ready', sessionId: start3.sessionId });
      const res3 = await s3P;
      expect(res3.ok).toBe(true);
      rejectNative3(new Error('native_start_boom'));
      await vi.advanceTimersByTimeAsync(10);
      expect(err3).toHaveBeenCalledTimes(1);
      expect(err3.mock.calls[0]?.[0]).toMatch(/NotReadableError/);
      expect(ws3.readyState).toBe(FakeWebSocket.CLOSED);

      // 4. End-to-end VoiceInput.startListening with WS ready BEFORE hung native capture timeout (local unavailable)
      //    -> surfaces error ONCE on VoiceInput owner and keeps subsequent VoiceInput.startListening functional
      streamingBridge.available.mockResolvedValue({ available: false });
      platformBridge.available.mockResolvedValue({ available: false });
      vi.stubGlobal('AudioContext', undefined);
      vi.stubGlobal('webkitAudioContext', undefined);
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-1',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'm3-1',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });
      startRawPcmCapture.mockImplementation(() => new Promise<void>(() => {}));
      FakeWebSocket.instances.length = 0;
      const viErr4 = vi.fn();
      const viListen4: boolean[] = [];
      const viStart4P = VoiceInput.startListening(vi.fn(), (l) => viListen4.push(l), viErr4);
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i += 1) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const ws4 = FakeWebSocket.instances[0]!;
      ws4.emitOpen();
      const start4 = JSON.parse(ws4.sent[0]!) as { sessionId: string };
      ws4.emitMessage({ type: 'voice.session.ready', sessionId: start4.sessionId });
      expect(await viStart4P).toBe(true);
      expect(viListen4).toEqual([true]);

      await vi.advanceTimersByTimeAsync(REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS + 50);
      expect(viErr4).toHaveBeenCalledTimes(1);
      expect(viErr4.mock.calls[0]?.[0]).toBe('Offline speech model unavailable');
      expect(viListen4).toEqual([true, false]);

      // 4b. Post-ready NotAllowedError skips local handoff and reports the exact permission error once
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-1',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'm3-1',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });
      let rejectPerm4b!: (err: Error) => void;
      startRawPcmCapture.mockImplementationOnce(() => new Promise<void>((_res, rej) => { rejectPerm4b = rej; }));
      FakeWebSocket.instances.length = 0;
      const viErr4b = vi.fn();
      const viListen4b: boolean[] = [];
      const viStart4bP = VoiceInput.startListening(vi.fn(), (l) => viListen4b.push(l), viErr4b);
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i += 1) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const ws4b = FakeWebSocket.instances[0]!;
      ws4b.emitOpen();
      const start4b = JSON.parse(ws4b.sent[0]!) as { sessionId: string };
      ws4b.emitMessage({ type: 'voice.session.ready', sessionId: start4b.sessionId });
      expect(await viStart4bP).toBe(true);
      rejectPerm4b(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
      await vi.advanceTimersByTimeAsync(20);
      expect(viErr4b).toHaveBeenCalledTimes(1);
      expect(viErr4b.mock.calls[0]?.[0]).toMatch(/NotAllowedError/);
      expect(viListen4b).toEqual([true, false]);

      // Next VoiceInput session starts and sends cleanly after recovery
      setupFakeWebAudio({ sampleRate: 16_000 });
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-1',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'm3-1',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });
      startRawPcmCapture.mockImplementation(async () => {});
      FakeWebSocket.instances.length = 0;
      const viErr5 = vi.fn();
      const viRes5: Array<{ text: string; isFinal: boolean }> = [];
      const viStart5P = VoiceInput.startListening((t, f) => viRes5.push({ text: t, isFinal: f }), undefined, viErr5);
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i += 1) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const ws5 = FakeWebSocket.instances[0]!;
      ws5.emitOpen();
      const start5 = JSON.parse(ws5.sent[0]!) as { sessionId: string };
      ws5.emitMessage({ type: 'voice.session.ready', sessionId: start5.sessionId });
      expect(await viStart5P).toBe(true);
      ws5.emitMessage({ type: 'voice.session.result', sessionId: start5.sessionId, text: '超时恢复成功', isFinal: true });
      ws5.emitMessage({ type: 'voice.session.end', sessionId: start5.sessionId });
      await VoiceInput.stopListening({ abort: false });
      expect(viErr5).not.toHaveBeenCalled();
      expect(viRes5).toEqual([{ text: '超时恢复成功', isFinal: true }]);
    } finally {
      cancelRemoteVoiceCapturePrime();
      await awaitPendingRemoteNativeMicRelease().catch(() => {});
      resetRemoteVoiceClientForTesting();
      if (prevStartRaw === undefined) delete (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
      else (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture = prevStartRaw;
      if (prevStopRaw === undefined) delete (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
      else (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture = prevStopRaw;
      if (prevStartWithoutPrompt === undefined) delete (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt = prevStartWithoutPrompt;
      vi.useRealTimers();
    }
  });

  it('detaches native raw-PCM stop barrier AFTER aborting an active session so hung stopRawPcmCapture never blocks a fresh start or stops the new capture', async () => {
    vi.useFakeTimers();
    const fakeAudio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevStartRaw = (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
    const prevStopRaw = (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
    const prevStartWithoutPrompt = (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
    let releaseHungStop1!: () => void;
    let stopCallCount = 0;
    const startRawPcmCapture = vi.fn(async () => {});
    const startRawPcmCaptureWithoutPrompt = vi.fn(async () => {});
    const stopRawPcmCapture = vi.fn(async () => {
      stopCallCount += 1;
      if (stopCallCount === 1) {
        await new Promise<void>((resolve) => {
          releaseHungStop1 = resolve;
        });
      }
    });
    Object.assign(streamingBridge, {
      startRawPcmCapture,
      stopRawPcmCapture,
      startRawPcmCaptureWithoutPrompt,
    });
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [
        {
          name: 'StreamingSpeech',
          methods: [
            { name: 'available' },
            { name: 'checkPermissions' },
            { name: 'requestPermissions' },
            { name: 'startRawPcmCapture' },
            { name: 'startRawPcmCaptureWithoutPrompt' },
            { name: 'stopRawPcmCapture' },
          ],
        },
      ],
    });

    try {
      await probeRemoteMicPermission();
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-raw',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'm3-raw',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValue({ ticket: 't-fresh-hung-stop' });

      // Start session #1 cleanly (native raw PCM capture live)
      const listen1: boolean[] = [];
      const res1: Array<{ text: string; isFinal: boolean }> = [];
      const start1P = VoiceInput.startListening(
        (t, f) => res1.push({ text: t, isFinal: f }),
        (l) => listen1.push(l),
      );
      for (let i = 0; i < 10 && FakeWebSocket.instances.length < 1; i += 1) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const msg1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: msg1.sessionId });
      expect(await start1P).toBe(true);
      expect(startRawPcmCapture).toHaveBeenCalledTimes(1);

      // Interrupt active session #1 directly with fresh start #2 while #1's stopRawPcmCapture hangs indefinitely
      const res2: Array<{ text: string; isFinal: boolean }> = [];
      const listen2: boolean[] = [];
      const start2P = VoiceInput.startListening(
        (t, f) => res2.push({ text: t, isFinal: f }),
        (l) => listen2.push(l),
      );

      // At t=0ms (zero timer advance, stop #1 STILL unresolved): barrier must be cleared and session #2 capture must start immediately!
      await Promise.resolve();
      await Promise.resolve();
      expect(stopCallCount).toBe(1);
      expect(isPendingRemoteNativeMicRelease()).toBe(false);
      expect(startRawPcmCapture).toHaveBeenCalledTimes(2);

      // Late resolution of hung stop #1 must NOT stop session #2 or disrupt session #2 results
      releaseHungStop1();
      await Promise.resolve();
      await Promise.resolve();
      expect(stopCallCount).toBe(1);

      for (let i = 0; i < 10 && FakeWebSocket.instances.length < 2; i += 1) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.emitOpen();
      const msg2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
      ws2.emitMessage({ type: 'voice.session.ready', sessionId: msg2.sessionId });
      expect(await start2P).toBe(true);
      ws2.emitMessage({ type: 'voice.session.result', sessionId: msg2.sessionId, text: '新录音立即生效', isFinal: true });
      ws2.emitMessage({ type: 'voice.session.end', sessionId: msg2.sessionId });
      await VoiceInput.stopListening({ abort: false });
      expect(res1).toEqual([]);
      expect(res2).toEqual([{ text: '新录音立即生效', isFinal: true }]);
      expect(listen2[0]).toBe(true);
    } finally {
      cancelRemoteVoiceCapturePrime();
      clearPendingRemoteNativeMicRelease();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      resetRemoteVoiceClientForTesting();
      if (prevStartRaw === undefined) delete (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
      else (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture = prevStartRaw;
      if (prevStopRaw === undefined) delete (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
      else (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture = prevStopRaw;
      if (prevStartWithoutPrompt === undefined) delete (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt = prevStartWithoutPrompt;
      vi.useRealTimers();
    }
  });

  it('terminates ready remote raw-PCM sessions (VoiceInput adopted & direct) on owner-scoped rawPcmChunk error and ignores stale owner errors on newer sessions', async () => {
    vi.useFakeTimers();
    const fakeAudio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevStartRaw = (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
    const prevStopRaw = (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
    const prevStartWithoutPrompt = (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
    const startRawPcmCapture = vi.fn(async () => {});
    const stopRawPcmCapture = vi.fn(async () => {});
    const startRawPcmCaptureWithoutPrompt = vi.fn(async () => {});
    Object.assign(streamingBridge, {
      startRawPcmCapture,
      stopRawPcmCapture,
      startRawPcmCaptureWithoutPrompt,
    });
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [
        {
          name: 'StreamingSpeech',
          methods: [
            { name: 'available' },
            { name: 'checkPermissions' },
            { name: 'requestPermissions' },
            { name: 'startRawPcmCapture' },
            { name: 'startRawPcmCaptureWithoutPrompt' },
            { name: 'stopRawPcmCapture' },
          ],
        },
      ],
    });

    try {
      await probeRemoteMicPermission();
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-raw',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'm3-raw',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValue({ ticket: 't-fatal-raw' });

      // 1. VoiceInput (adopted eager native path): ready session receives fatal owner-scoped rawPcmChunk error -> aborts WS, tears down capture, stops listening, fires onError
      const listen1: boolean[] = [];
      const err1 = vi.fn();
      const start1P = VoiceInput.startListening(vi.fn(), (l) => listen1.push(l), err1);
      for (let i = 0; i < 10 && FakeWebSocket.instances.length < 1; i += 1) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
      expect(await start1P).toBe(true);
      expect(VoiceInput.isListening()).toBe(true);

      // Normal PCM chunk with owner=1 works cleanly
      const audioPayload = encodeInt16PcmToBase64(new Int16Array(320).fill(500));
      streamingBridge.listeners.rawPcmChunk?.({ pcmBase64: audioPayload, level: 0.4, owner: 1 });

      // Exhausted rebuild emits fatal error on rawPcmChunk for owner=1
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: '',
        level: 0,
        owner: 1,
        error: 'Microphone format unavailable',
      });
      await vi.advanceTimersByTimeAsync(20);

      expect(stopRawPcmCapture).toHaveBeenCalledTimes(1);
      expect(ws1.sent.some((frame) => {
        const parsed = JSON.parse(frame) as { type?: string };
        return parsed.type === 'voice.session.abort';
      })).toBe(true);
      expect(ws1.readyState).toBe(WebSocket.CLOSED);
      expect(VoiceInput.isListening()).toBe(false);
      expect(listen1).toEqual([true, false]);
      expect(err1).toHaveBeenCalledTimes(1);
      expect(err1.mock.calls[0]?.[0]).toContain('Microphone format unavailable');

      // 2. Direct startRemoteVoiceSession path: ready session #2 owns owner=2, rejects stale owner=1 error, and terminates on owner=2 error
      FakeWebSocket.instances.length = 0;
      const errDirect = vi.fn();
      const handle2 = await new Promise<Awaited<ReturnType<typeof startRemoteVoiceSession>>>((resolve) => {
        const sessP = startRemoteVoiceSession({
          targetDeviceId: 'm3-raw',
          fetchTicket: async () => ({ ticket: 't-direct-fatal' }),
          onError: errDirect,
        });
        void (async () => {
          for (let i = 0; i < 10 && FakeWebSocket.instances.length < 1; i += 1) {
            await vi.advanceTimersByTimeAsync(5);
          }
          const wsDirect = FakeWebSocket.instances[0]!;
          wsDirect.emitOpen();
          const sd = JSON.parse(wsDirect.sent[0]!) as { sessionId: string };
          wsDirect.emitMessage({ type: 'voice.session.ready', sessionId: sd.sessionId });
          resolve(await sessP);
        })();
      });
      expect(handle2.ok).toBe(true);
      const ws2 = FakeWebSocket.instances[0]!;

      // First chunk binds owner=2; stale owner=1 fatal error must be ignored without closing or failing session #2
      streamingBridge.listeners.rawPcmChunk?.({ pcmBase64: audioPayload, level: 0.4, owner: 2 });
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: '',
        level: 0,
        owner: 1,
        error: 'Stale owner 1 error',
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(errDirect).not.toHaveBeenCalled();
      expect(ws2.readyState).toBe(WebSocket.OPEN);

      // Fatal error for current owner=2 terminates session #2, releases mic, aborts WS, and closes WebSocket cleanly
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: '',
        level: 0,
        owner: 2,
        error: 'RemoteIO start error',
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(errDirect).toHaveBeenCalledWith('native_raw_pcm_capture_failed:RemoteIO start error');
      expect(stopRawPcmCapture).toHaveBeenCalledTimes(2);
      expect(ws2.sent.some((frame) => {
        const parsed = JSON.parse(frame) as { type?: string };
        return parsed.type === 'voice.session.abort';
      })).toBe(true);
      expect(ws2.readyState).toBe(WebSocket.CLOSED);
      if (handle2.ok) {
        await handle2.handle.micReleased;
      }
    } finally {
      cancelRemoteVoiceCapturePrime();
      clearPendingRemoteNativeMicRelease();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      resetRemoteVoiceClientForTesting();
      if (prevStartRaw === undefined) delete (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
      else (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture = prevStartRaw;
      if (prevStopRaw === undefined) delete (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
      else (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture = prevStopRaw;
      if (prevStartWithoutPrompt === undefined) delete (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt = prevStartWithoutPrompt;
      vi.useRealTimers();
    }
  });

  it('rejects late previous-owner fatal/audio events BEFORE session B receives its first frame via captureToken + minNativeOwner', async () => {
    vi.useFakeTimers();
    const fakeAudio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevStartRaw = (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
    const prevStopRaw = (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
    const prevStartWithoutPrompt = (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
    const tokensPassed: Array<string | undefined> = [];
    const startRawPcmCapture = vi.fn(async (opts?: { captureToken?: string }) => {
      tokensPassed.push(opts?.captureToken);
    });
    const stopRawPcmCapture = vi.fn(async () => {});
    Object.assign(streamingBridge, {
      startRawPcmCapture,
      stopRawPcmCapture,
    });
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [
        {
          name: 'StreamingSpeech',
          methods: [
            { name: 'available' },
            { name: 'checkPermissions' },
            { name: 'requestPermissions' },
            { name: 'startRawPcmCapture' },
            { name: 'stopRawPcmCapture' },
          ],
        },
      ],
    });

    try {
      await probeRemoteMicPermission();
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();

      // Session A starts, binds owner=1 and captureToken A, emits valid audio
      FakeWebSocket.instances.length = 0;
      const errA = vi.fn();
      const sessAP = startRemoteVoiceSession({
        targetDeviceId: 'm3-raw',
        fetchTicket: async () => ({ ticket: 't-a' }),
        onError: errA,
      });
      for (let i = 0; i < 10 && FakeWebSocket.instances.length < 1; i += 1) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const wsA = FakeWebSocket.instances[0]!;
      wsA.emitOpen();
      const sA = JSON.parse(wsA.sent[0]!) as { sessionId: string };
      wsA.emitMessage({ type: 'voice.session.ready', sessionId: sA.sessionId });
      const handleA = await sessAP;
      expect(handleA.ok).toBe(true);
      const tokA = tokensPassed[0];
      expect(typeof tokA).toBe('string');

      const sampleA = encodeInt16PcmToBase64(Int16Array.from([12, -12]));
      streamingBridge.listeners.rawPcmChunk?.({ pcmBase64: sampleA, level: 0.2, owner: 1, captureToken: tokA });
      if (handleA.ok) {
        await handleA.handle.stop(true);
      }

      // Session B starts & registers listener BEFORE receiving any owner=2 frame (nativeOwner still undefined)
      FakeWebSocket.instances.length = 0;
      const errB = vi.fn();
      const sessBP = startRemoteVoiceSession({
        targetDeviceId: 'm3-raw',
        fetchTicket: async () => ({ ticket: 't-b' }),
        onError: errB,
      });
      for (let i = 0; i < 10 && FakeWebSocket.instances.length < 1; i += 1) {
        await vi.advanceTimersByTimeAsync(5);
      }
      const wsB = FakeWebSocket.instances[0]!;
      wsB.emitOpen();
      const sB = JSON.parse(wsB.sent[0]!) as { sessionId: string };
      wsB.emitMessage({ type: 'voice.session.ready', sessionId: sB.sessionId });
      const handleB = await sessBP;
      expect(handleB.ok).toBe(true);
      const tokB = tokensPassed[1];
      expect(typeof tokB).toBe('string');
      expect(tokB).not.toBe(tokA);

      // Before B receives any frame: A sends stale fatal (with token, and even legacy owner=1 without token) AND stale PCM chunk!
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: '',
        level: 0,
        owner: 1,
        captureToken: tokA,
        error: 'Late A fatal with token',
      });
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(Int16Array.from([999, -999])),
        level: 0.9,
        owner: 1,
      });
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: '',
        level: 0,
        owner: 1,
        error: 'Late A fatal without token',
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(errB).not.toHaveBeenCalled();
      expect(wsB.readyState).toBe(WebSocket.OPEN);

      // Real Session B PCM (owner=2, tokB) arrives AFTER stale A events -> B accepts and streams it cleanly!
      const realB = Int16Array.from(Array.from({ length: 1600 }, (_, i) => (i % 2 === 0 ? 321 : -321)));
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(realB),
        level: 0.5,
        owner: 2,
        captureToken: tokB,
      });
      await vi.advanceTimersByTimeAsync(10);
      const sentB = wsB.sent
        .map((s) => JSON.parse(s) as { type?: string; pcmBase64?: string })
        .filter((m) => m.type === 'voice.session.audio');
      expect(sentB.length).toBeGreaterThanOrEqual(1);
      const decodedB = decodeBase64ToInt16Pcm(sentB[0]!.pcmBase64!);
      expect(decodedB[0]).toBe(321);
      expect(decodedB[1]).toBe(-321);

      if (handleB.ok) {
        const stopBP = handleB.handle.stop(false);
        wsB.emitMessage({ type: 'voice.session.end', sessionId: sB.sessionId });
        await stopBP;
      }
    } finally {
      cancelRemoteVoiceCapturePrime();
      clearPendingRemoteNativeMicRelease();
      resetRemoteVoiceClientForTesting();
      if (prevStartRaw === undefined) delete (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
      else (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture = prevStartRaw;
      if (prevStopRaw === undefined) delete (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
      else (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture = prevStopRaw;
      if (prevStartWithoutPrompt === undefined) delete (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt = prevStartWithoutPrompt;
      vi.useRealTimers();
    }
  });

  it('surfaces fatal prime errors before route resolves (never reopening direct/local/Web mic) and handles adopted-pending fatal directly', async () => {
    vi.useFakeTimers();
    const fakeAudio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevStartRaw = (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
    const prevStopRaw = (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
    const prevStartWithoutPrompt = (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
    const tokensPassed: Array<string | undefined> = [];
    let releaseAdoptedStart: (() => void) | null = null;
    const startRawPcmCapture = vi.fn(async (opts?: { captureToken?: string }) => {
      tokensPassed.push(opts?.captureToken);
    });
    const startRawPcmCaptureWithoutPrompt = vi.fn(async (opts?: { captureToken?: string }) => {
      tokensPassed.push(opts?.captureToken);
      if (releaseAdoptedStart === null && tokensPassed.length === 2) {
        await new Promise<void>((res) => {
          releaseAdoptedStart = res;
        });
      }
    });
    const stopRawPcmCapture = vi.fn(async () => {});
    Object.assign(streamingBridge, {
      startRawPcmCapture,
      startRawPcmCaptureWithoutPrompt,
      stopRawPcmCapture,
    });
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [
        {
          name: 'StreamingSpeech',
          methods: [
            { name: 'available' },
            { name: 'checkPermissions' },
            { name: 'requestPermissions' },
            { name: 'startRawPcmCapture' },
            { name: 'startRawPcmCaptureWithoutPrompt' },
            { name: 'stopRawPcmCapture' },
          ],
        },
      ],
    });

    try {
      await probeRemoteMicPermission();
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();

      // 1. Pre-route un-adopted prime fatal during slow resolveRemoteVoiceProviders / route:
      //    must deliver fatal error immediately, never re-open direct/local/Web capture on this failed press!
      let resolveProviders!: (val: unknown) => void;
      apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveProviders = resolve;
        }),
      );
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-raw',
        fetchedAt: 0, // force refreshRemoteVoiceProviders inside resolveRemoteVoiceRoute
        providers: [{
          deviceId: 'm3-raw',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });
      FakeWebSocket.instances.length = 0;

      const listen1: boolean[] = [];
      const err1 = vi.fn();
      const start1P = VoiceInput.startListening(vi.fn(), (l) => listen1.push(l), err1);
      await Promise.resolve();
      await Promise.resolve();
      expect(startRawPcmCapture).toHaveBeenCalledTimes(1);
      const tok1 = tokensPassed[0];

      // Fatal error arrives while prime is NOT yet adopted and route is STILL pending!
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: '',
        level: 0,
        owner: 1,
        captureToken: tok1,
        error: 'Pre-route AVAudioEngine throw',
      });
      // Route resolves afterwards: must fail cleanly WITHOUT opening a second native/Web capture or WS!
      resolveProviders([]);
      await vi.advanceTimersByTimeAsync(10);
      await expect(start1P).resolves.toBe(false);
      expect(startRawPcmCapture).toHaveBeenCalledTimes(1);
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();
      expect(FakeWebSocket.instances).toHaveLength(0);
      expect(err1).toHaveBeenCalledTimes(1);
      expect(err1.mock.calls[0]?.[0]).toBe('native_raw_pcm_capture_failed:Pre-route AVAudioEngine throw');

      // 2. Adopted-but-not-yet-ready (`onAdoptedError`) fatal: must failAudioSetup directly WITHOUT starting Web fallback!
      markNativeRawPcmPermissionKnownGranted(true);
      const adoptedToken = Symbol('adopted-pending-prime');
      const primeOk = primeRemoteVoiceCapture({ allowPrompt: false, ownerToken: adoptedToken });
      expect(primeOk).toBe(true);
      const tok2 = tokensPassed[1];
      expect(typeof tok2).toBe('string');

      const errDirect = vi.fn();
      const sessP = startRemoteVoiceSession({
        targetDeviceId: 'm3-raw',
        primeOwnerToken: adoptedToken,
        fetchTicket: async () => ({ ticket: 't-adopted-pending-fatal' }),
        onError: errDirect,
      });
      // Candidate prime is adopted NOW while startRawPcmCaptureWithoutPrompt is still pending (not captureReady)!
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: '',
        level: 0,
        owner: 2,
        captureToken: tok2,
        error: 'Adopted-pending hardware failure',
      });
      const resAdopted = await sessP;
      expect(resAdopted).toEqual({
        ok: false,
        cancelled: false,
        reason: 'native_raw_pcm_capture_failed:Adopted-pending hardware failure',
      });
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();
      releaseAdoptedStart?.();
    } finally {
      releaseAdoptedStart?.();
      cancelRemoteVoiceCapturePrime();
      clearPendingRemoteNativeMicRelease();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      resetRemoteVoiceClientForTesting();
      if (prevStartRaw === undefined) delete (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
      else (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture = prevStartRaw;
      if (prevStopRaw === undefined) delete (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
      else (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture = prevStopRaw;
      if (prevStartWithoutPrompt === undefined) delete (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt = prevStartWithoutPrompt;
      vi.useRealTimers();
    }
  });

  it('releases native raw PCM capture immediately on send/abort before WS handshake settles and tracks first vs post-release non-zero latency', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:30:00.000Z'));
    VoiceInput.clearVoiceStartupLatencyHistory();
    const prevStartRaw = streamingBridge.startRawPcmCapture;
    const prevStopRaw = streamingBridge.stopRawPcmCapture;
    const prevStartWithoutPrompt = streamingBridge.startRawPcmCaptureWithoutPrompt;
    let ticketResolver: ((v: { ticket: string }) => void) | null = null;
    try {
      const fakeAudio = setupFakeWebAudio({ sampleRate: 16_000 });
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available' },
              { name: 'checkPermissions' },
              { name: 'requestPermissions' },
              { name: 'startRawPcmCapture' },
              { name: 'startRawPcmCaptureWithoutPrompt' },
              { name: 'stopRawPcmCapture' },
            ],
          },
        ],
      });
      const tokensPassed: Array<string | undefined> = [];
      let stopRawCalls = 0;
      const startRawPcmCapture = vi.fn(async (opts?: { captureToken?: string }) => {
        tokensPassed.push(opts?.captureToken);
        return { owner: tokensPassed.length, captureToken: opts?.captureToken };
      });
      const stopRawPcmCapture = vi.fn(async () => {
        stopRawCalls += 1;
      });
      streamingBridge.startRawPcmCapture = startRawPcmCapture;
      streamingBridge.startRawPcmCaptureWithoutPrompt = startRawPcmCapture;
      streamingBridge.stopRawPcmCapture = stopRawPcmCapture;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-raw',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'm3-raw',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
        providers: [{
          deviceId: 'm3-raw',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementation(() => new Promise<{ ticket: string }>((res) => {
        ticketResolver = res;
      }));
      await probeRemoteMicPermission();
      markNativeRawPcmPermissionKnownGranted(true);
      FakeWebSocket.instances.length = 0;

      // 1. Hold starts -> all-zero rawPcmChunk must NOT record latency; non-zero chunk records 'first'.
      VoiceInput.markVoicePressTimestamp();
      const start1P = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(20);
      expect(startRawPcmCapture).toHaveBeenCalledTimes(1);
      const tok1 = tokensPassed[0]!;
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([0, 0, 0, 0])),
        level: 0,
        owner: 1,
        captureToken: tok1,
      });
      expect(VoiceInput.getVoiceStartupLatencyHistory()).toEqual([]);

      await vi.advanceTimersByTimeAsync(25);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([0, 120, -120, 0])),
        level: 0.25,
        owner: 1,
        captureToken: tok1,
      });
      const h1 = VoiceInput.getVoiceStartupLatencyHistory();
      expect(h1).toHaveLength(1);
      expect(h1[0]!.kind).toBe('first');
      expect(h1[0]!.backend).toBe('remote_native_raw_pcm');

      // Release to SEND while fetchTicket is STILL pending (WS handshake never opened!):
      // stopRawPcmCapture MUST run immediately without waiting for WS upload/ready/transcription!
      const stop1P = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(10);
      expect(stopRawCalls).toBe(1);
      expect(FakeWebSocket.instances).toHaveLength(0);

      // Abort/settle ticket so stop1P settles cleanly.
      ticketResolver?.({ ticket: 't-late' });
      await vi.advanceTimersByTimeAsync(20);
      const ws1 = FakeWebSocket.instances[0];
      if (ws1) {
        ws1.emitOpen();
        const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
        ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
        await vi.advanceTimersByTimeAsync(10);
        ws1.emitMessage({ type: 'voice.session.end', sessionId: s1.sessionId });
      }
      await stop1P;
      await start1P;

      // 2. Subsequent press after full release -> records 'after_release', and abort before WS handshake stops mic immediately.
      await vi.advanceTimersByTimeAsync(180);
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementation(() => new Promise<{ ticket: string }>((res) => {
        ticketResolver = res;
      }));
      VoiceInput.markVoicePressTimestamp();
      const start2P = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(30);
      expect(startRawPcmCapture).toHaveBeenCalledTimes(2);
      const tok2 = tokensPassed[1]!;
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([50, -50])),
        level: 0.15,
        owner: 2,
        captureToken: tok2,
      });
      const h2 = VoiceInput.getVoiceStartupLatencyHistory();
      expect(h2).toHaveLength(2);
      expect(h2[1]!.kind).toBe('after_release');
      expect(h2[1]!.releaseGapMs).toBeGreaterThanOrEqual(150);

      await VoiceInput.stopListening({ abort: true });
      expect(stopRawCalls).toBe(2);
      await start2P;
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();
    } finally {
      VoiceInput.clearVoiceStartupLatencyHistory();
      cancelRemoteVoiceCapturePrime();
      clearPendingRemoteNativeMicRelease();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      resetRemoteVoiceClientForTesting();
      if (prevStartRaw === undefined) delete (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
      else (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture = prevStartRaw;
      if (prevStopRaw === undefined) delete (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
      else (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture = prevStopRaw;
      if (prevStartWithoutPrompt === undefined) delete (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt = prevStartWithoutPrompt;
      vi.useRealTimers();
    }
  });

  it('counterexample (Round 1 P0 #1 & #3): tears down hanging pending native prime immediately without awaiting start, awaits cancelUnstartedPrime before micReleased, deduplicates prime-to-adopt latency, reconciles frame-before-Ack prompt, and prevents stale drain from clobbering newer press', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:35:00.000Z'));
    VoiceInput.clearVoiceStartupLatencyHistory();
    const prevStartRaw = streamingBridge.startRawPcmCapture;
    const prevStopRaw = streamingBridge.stopRawPcmCapture;
    const prevStartWithoutPrompt = streamingBridge.startRawPcmCaptureWithoutPrompt;
    try {
      const fakeAudio = setupFakeWebAudio({ sampleRate: 16_000 });
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      });
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-raw',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'm3-raw',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
        providers: [{
          deviceId: 'm3-raw',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });

      // A: Hanging unadopted native prime -> finishRemoteVoiceCapturePrime calls stopRawPcmCapture immediately
      // without waiting 10s on micPromise, and late start resolution never falls back to web audio.
      markNativeRawPcmPermissionKnownGranted(true);
      let resolveHangingPrime1!: (v: unknown) => void;
      let stopCalls = 0;
      const startHanging1 = vi.fn(() => new Promise((res) => { resolveHangingPrime1 = res; }));
      const stopImmediate = vi.fn(async () => { stopCalls += 1; });
      streamingBridge.startRawPcmCapture = startHanging1;
      streamingBridge.stopRawPcmCapture = stopImmediate;
      expect(primeRemoteVoiceCapture({ allowPrompt: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(startHanging1).toHaveBeenCalledTimes(1);

      let finish1Done = false;
      const finish1P = finishRemoteVoiceCapturePrime().then(() => { finish1Done = true; });
      await vi.advanceTimersByTimeAsync(10);
      expect(stopCalls).toBe(1);
      expect(finish1Done).toBe(true);
      resolveHangingPrime1({ owner: 1 });
      await finish1P;
      await vi.advanceTimersByTimeAsync(1);
      expect(stopCalls).toBe(1);
      expect(fakeAudio.getUserMedia).not.toHaveBeenCalled();

      // B: Hanging adopted native prime -> stop(false) calls stopRawPcmCapture immediately without waiting on start,
      // and cancelUnstartedPrime awaits deferred stopRawPcmCapture before settling micReleased.
      let resolveStop2!: () => void;
      let resolveHangingStart2!: (v: unknown) => void;
      const stopDeferred2 = vi.fn(() => new Promise<void>((res) => { resolveStop2 = res; }));
      const startHanging2 = vi.fn(() => new Promise((res) => { resolveHangingStart2 = res; }));
      streamingBridge.startRawPcmCapture = startHanging2;
      streamingBridge.stopRawPcmCapture = stopDeferred2;
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementation(() => new Promise(() => {}));

      const primeToken2 = Symbol('prime-b');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: primeToken2 })).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(startHanging2).toHaveBeenCalledTimes(1);

      let handle2: any = null;
      const session2P = startRemoteVoiceSession({
        targetDeviceId: 'm3-raw',
        primeOwnerToken: primeToken2,
        readyTimeoutMs: 5_000,
        onResult: vi.fn(),
        onSessionCreated: (h) => { handle2 = h; },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(handle2).not.toBeNull();

      let mic2Released = false;
      void handle2.micReleased?.then(() => { mic2Released = true; });
      const stop2P = handle2.stopCapture();
      await vi.advanceTimersByTimeAsync(10);
      // stopRawPcmCapture dispatched immediately despite hanging startRawPcmCapture, AND micReleased waits on stopRawPcmCapture!
      expect(stopDeferred2).toHaveBeenCalledTimes(1);
      expect(mic2Released).toBe(false);
      resolveStop2();
      await stop2P;
      expect(mic2Released).toBe(true);
      await handle2.stop(true);
      resolveHangingStart2({ owner: 2 });
      await session2P;

      // Also test activePrimeRef (audio arrived while startRawPcmCapture is still hanging) -> stopCapture tears down immediately!
      let resolveStop3!: () => void;
      let resolveHangingStart3!: (v: unknown) => void;
      let tok3: string | undefined;
      const stopDeferred3 = vi.fn(() => new Promise<void>((res) => { resolveStop3 = res; }));
      const startHanging3 = vi.fn((opts?: { captureToken?: string }) => {
        tok3 = opts?.captureToken;
        return new Promise((res) => { resolveHangingStart3 = res; });
      });
      streamingBridge.startRawPcmCapture = startHanging3;
      streamingBridge.stopRawPcmCapture = stopDeferred3;
      const primeToken3 = Symbol('prime-c');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: primeToken3 })).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([30, -30])),
        level: 0.2,
        owner: 3,
        captureToken: tok3,
      });
      let handle3: any = null;
      const session3P = startRemoteVoiceSession({
        targetDeviceId: 'm3-raw',
        primeOwnerToken: primeToken3,
        readyTimeoutMs: 5_000,
        onResult: vi.fn(),
        onSessionCreated: (h) => { handle3 = h; },
      });
      await vi.advanceTimersByTimeAsync(1);
      const stop3P = handle3.stopCapture();
      await vi.advanceTimersByTimeAsync(10);
      expect(stopDeferred3).toHaveBeenCalledTimes(1);
      resolveStop3();
      await stop3P;
      await handle3.stop(true);
      resolveHangingStart3({ owner: 3 });
      await session3P;

      // C: P0 #3 Prime -> adopt preserves original pointerdown pressAtMs + single latency entry even if frame arrives before adopt,
      // handles non-zero frame before startRawPcmCapture ACK (excluding prompt), and stale drain NEVER clobbers newer press.
      markNativeRawPcmPermissionKnownGranted(false);
      let resolveStartAck!: (v: unknown) => void;
      let tokC: string | undefined;
      let stopC = 0;
      streamingBridge.startRawPcmCapture = vi.fn((opts?: { captureToken?: string }) => {
        tokC = opts?.captureToken;
        return new Promise((res) => { resolveStartAck = res; });
      });
      streamingBridge.stopRawPcmCapture = vi.fn(async () => { stopC += 1; });
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementation(() => new Promise(() => {}));

      VoiceInput.markVoicePressTimestamp();
      expect(VoiceInput.primeVoiceGesture()).toBe(false); // permission not known granted on pointerdown -> no prompt
      await vi.advanceTimersByTimeAsync(50);
      const startCP = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(20);
      // Prompt took 1200ms, user tapped Allow, first frame fired BEFORE startRawPcmCapture ACK resolved!
      await vi.advanceTimersByTimeAsync(1_200);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([80, -80])),
        level: 0.3,
        owner: 4,
        captureToken: tokC,
      });
      expect(VoiceInput.getVoiceStartupLatencyHistory()).toEqual([]);
      resolveStartAck({ owner: 4, captureToken: tokC, permissionPromptMs: 1_200 });
      await vi.advanceTimersByTimeAsync(10);

      // Additional frame arrives after ACK -> still only 1 entry recorded with 1200ms prompt excluded!
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([90, -90])),
        level: 0.4,
        owner: 4,
        captureToken: tokC,
      });
      const histC = VoiceInput.getVoiceStartupLatencyHistory();
      expect(histC).toHaveLength(1);
      expect(histC[0]!.hadPermissionPrompt).toBe(true);
      expect(histC[0]!.excludedPromptMs).toBe(1_200);
      expect(histC[0]!.startupMs).toBeGreaterThanOrEqual(65);
      expect(histC[0]!.startupMs).toBeLessThan(120);

      // Start deferred drain on C while immediately pressing D -> stale C drain completing MUST NOT wipe D!
      let resolveSlowStopC!: () => void;
      streamingBridge.stopRawPcmCapture = vi.fn(() => new Promise<void>((res) => { resolveSlowStopC = res; }));
      const stopCP = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(10);

      // New press D begins BEFORE C's stopRawPcmCapture resolves!
      let tokD: string | undefined;
      streamingBridge.startRawPcmCapture = vi.fn(async (opts?: { captureToken?: string }) => {
        tokD = opts?.captureToken;
        return { owner: 5, captureToken: tokD };
      });
      streamingBridge.stopRawPcmCapture = vi.fn(async () => {});
      VoiceInput.markVoicePressTimestamp();
      const startDP = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(20);
      // Old C drain finishes late right now!
      resolveSlowStopC();
      await stopCP;
      await startCP;

      // D emits first valid frame at +35ms -> D MUST still record cleanly!
      await vi.advanceTimersByTimeAsync(35);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([120, -120])),
        level: 0.5,
        owner: 5,
        captureToken: tokD,
      });
      const histD = VoiceInput.getVoiceStartupLatencyHistory();
      expect(histD).toHaveLength(2);
      expect(histD[1]!.backend).toBe('remote_native_raw_pcm');
      expect(histD[1]!.hadPermissionPrompt).toBe(false);
      await VoiceInput.stopListening({ abort: true });
      await startDP;
    } finally {
      VoiceInput.clearVoiceStartupLatencyHistory();
      cancelRemoteVoiceCapturePrime();
      clearPendingRemoteNativeMicRelease();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      resetRemoteVoiceClientForTesting();
      if (prevStartRaw === undefined) delete (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
      else (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture = prevStartRaw;
      if (prevStopRaw === undefined) delete (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
      else (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture = prevStopRaw;
      if (prevStartWithoutPrompt === undefined) delete (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt = prevStartWithoutPrompt;
      vi.useRealTimers();
    }
  });

  it('counterexample (Round 2 P0 #1): release-to-send permanently closes capture against late non-timeout native rejections and stops in-flight getUserMedia without building AudioContext', async () => {
    const getUserMediaMock = vi.fn<() => Promise<MediaStream>>();
    const trackStopMock = vi.fn();
    const audioCtxSpy = vi.fn();
    const origNav = (globalThis as { navigator?: unknown }).navigator;
    const origAC = (globalThis as { AudioContext?: unknown }).AudioContext;
    const origCap = (globalThis as { Capacitor?: unknown }).Capacitor;
    const prevStartRaw = streamingBridge.startRawPcmCapture;
    const prevStopRaw = streamingBridge.stopRawPcmCapture;
    const prevStartWithoutPrompt = streamingBridge.startRawPcmCaptureWithoutPrompt;

    try {
      (globalThis as { Capacitor?: unknown }).Capacitor = {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available' },
              { name: 'checkPermissions' },
              { name: 'requestPermissions' },
              { name: 'startRawPcmCapture' },
              { name: 'startRawPcmCaptureWithoutPrompt' },
              { name: 'stopRawPcmCapture' },
            ],
          },
        ],
      };
      (globalThis as { navigator?: unknown }).navigator = {
        mediaDevices: { getUserMedia: getUserMediaMock },
        permissions: { query: vi.fn(async () => ({ state: 'granted' })) },
        onLine: true,
      };
      (globalThis as { AudioContext?: unknown }).AudioContext = function MockAC(this: unknown) {
        audioCtxSpy();
        throw new Error('AudioContext should not be built after release-to-send');
      } as unknown as typeof AudioContext;

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-raw',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'm3-raw',
          displayName: 'M3 Raw',
          model: 'qwen3',
          modelLabel: 'Qwen3',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
        }],
      });
      markNativeRawPcmPermissionKnownGranted(true);
      markWebMicPermissionKnownGranted(true);

      // Case 1: Native start is pending, finishRemoteVoiceCapturePrime stops hardware, and native rejects BEFORE stop resolves.
      // Must NOT fall back to getUserMedia/AudioContext AND must keep buffered PCM tail!
      let rejectBeforeStop!: (err: Error) => void;
      let tok1: string | undefined;
      let resolveStop1!: () => void;
      const start1Fn = vi.fn((opts?: { captureToken?: string }) => {
        tok1 = opts?.captureToken;
        return new Promise((_res, rej) => { rejectBeforeStop = rej; });
      });
      streamingBridge.startRawPcmCapture = start1Fn;
      streamingBridge.startRawPcmCaptureWithoutPrompt = start1Fn;
      streamingBridge.stopRawPcmCapture = vi.fn(() => new Promise<void>((res) => { resolveStop1 = res; }));

      const owner1 = Symbol('prime-1');
      const onErr1 = vi.fn();
      expect(primeRemoteVoiceCapture({ ownerToken: owner1, allowPrompt: true, onError: onErr1 })).toBe(true);
      await waitFor(() => expect(start1Fn).toHaveBeenCalledTimes(1));
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([321, -321, 654])),
        level: 0.4,
        captureToken: tok1,
      });

      const finish1P = finishRemoteVoiceCapturePrime(owner1);
      await waitFor(() => expect(streamingBridge.stopRawPcmCapture).toHaveBeenCalledTimes(1));
      rejectBeforeStop(new Error('Raw PCM capture stopped before ready'));
      await Promise.resolve();
      resolveStop1();
      await finish1P;

      expect(getUserMediaMock).not.toHaveBeenCalled();
      expect(audioCtxSpy).not.toHaveBeenCalled();
      expect(onErr1).not.toHaveBeenCalled();
      const drained1 = await drainRemoteVoiceCapturePrimePcm(owner1);
      expect(Array.from(drained1)).toEqual([321, -321, 654]);

      // Case 2: finishRemoteVoiceCapturePrime settles FIRST, then late non-timeout native rejection arrives AFTER finish resolves!
      let rejectAfterStop!: (err: Error) => void;
      let tok2: string | undefined;
      const start2Fn = vi.fn((opts?: { captureToken?: string }) => {
        tok2 = opts?.captureToken;
        return new Promise((_res, rej) => { rejectAfterStop = rej; });
      });
      streamingBridge.startRawPcmCapture = start2Fn;
      streamingBridge.startRawPcmCaptureWithoutPrompt = start2Fn;
      const stop2Fn = vi.fn(async () => {});
      streamingBridge.stopRawPcmCapture = stop2Fn;

      const owner2 = Symbol('prime-2');
      const onErr2 = vi.fn();
      expect(primeRemoteVoiceCapture({ ownerToken: owner2, allowPrompt: true, onError: onErr2 })).toBe(true);
      await waitFor(() => expect(start2Fn).toHaveBeenCalledTimes(1));
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([111, 222])),
        level: 0.3,
        captureToken: tok2,
      });

      await finishRemoteVoiceCapturePrime(owner2);
      expect(stop2Fn).toHaveBeenCalledTimes(1);
      rejectAfterStop(new Error('Raw PCM capture stopped before ready'));
      await Promise.resolve();
      await Promise.resolve();

      expect(getUserMediaMock).not.toHaveBeenCalled();
      expect(audioCtxSpy).not.toHaveBeenCalled();
      expect(onErr2).not.toHaveBeenCalled();
      const drained2 = await drainRemoteVoiceCapturePrimePcm(owner2);
      expect(Array.from(drained2)).toEqual([111, 222]);

      // Case 3: In-flight web getUserMedia resolves AFTER finishRemoteVoiceCapturePrime -> immediately stops stream tracks without building AudioContext.
      let resolveGum!: (stream: MediaStream) => void;
      getUserMediaMock.mockReturnValueOnce(new Promise<MediaStream>((res) => { resolveGum = res; }));
      const owner3 = Symbol('prime-3');
      expect(primeRemoteVoiceCapture({ ownerToken: owner3, allowPrompt: true, captureMode: 'web_only' })).toBe(true);
      const finish3P = finishRemoteVoiceCapturePrime(owner3);
      resolveGum({ getTracks: () => [{ stop: trackStopMock }] } as unknown as MediaStream);
      await finish3P;
      expect(trackStopMock).toHaveBeenCalledTimes(1);
      expect(audioCtxSpy).not.toHaveBeenCalled();
    } finally {
      cancelRemoteVoiceCapturePrime();
      clearPendingRemoteNativeMicRelease();
      resetRemoteVoiceClientForTesting();
      (globalThis as { Capacitor?: unknown }).Capacitor = origCap;
      (globalThis as { navigator?: unknown }).navigator = origNav;
      (globalThis as { AudioContext?: unknown }).AudioContext = origAC;
      if (prevStartRaw === undefined) delete (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture;
      else (streamingBridge as { startRawPcmCapture?: unknown }).startRawPcmCapture = prevStartRaw;
      if (prevStopRaw === undefined) delete (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture;
      else (streamingBridge as { stopRawPcmCapture?: unknown }).stopRawPcmCapture = prevStopRaw;
      if (prevStartWithoutPrompt === undefined) delete (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as { startRawPcmCaptureWithoutPrompt?: unknown }).startRawPcmCaptureWithoutPrompt = prevStartWithoutPrompt;
    }
  });

  it('enforces a single shared pre-ready timeout budget across ticket/ws_open/ws_ready while respecting explicit opts.readyTimeoutMs', async () => {
    vi.useFakeTimers();
    setupFakeWebAudio({ sampleRate: 16_000 });
    expect(REMOTE_VOICE_CLIENT_READY_TIMEOUT_MS).toBe(5_000);
    expect(REMOTE_VOICE_CLIENT_PRE_READY_TIMEOUT_MS).toBe(5_000);
    FakeWebSocket.instances.length = 0;

    try {
      // Case 1: Combined 900ms ticket + 600ms WS open + 400ms ready (= 1900ms < 2000ms total) succeeds cleanly.
      let resolveTicket!: (v: { ticket: string }) => void;
      const startP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        fetchTicket: () => new Promise((res) => { resolveTicket = res; }),
        onResult: vi.fn(),
        onError: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(900);
      resolveTicket({ ticket: 't-within-budget' });
      for (let i = 0; i < 5 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(FakeWebSocket.instances).toHaveLength(1);
      const ws1 = FakeWebSocket.instances[0]!;

      await vi.advanceTimersByTimeAsync(600);
      ws1.emitOpen();
      const startFrame = JSON.parse(ws1.sent[0]!) as { sessionId: string };
      await vi.advanceTimersByTimeAsync(400);
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });

      const res1 = await startP;
      expect(res1.ok).toBe(true);
      if (res1.ok) {
        await res1.handle.stop(true);
      }

      // Case 2: 2500ms ticket + 2600ms ws_open (= 5100ms > 5000ms total) MUST NOT reset budget -> expires at 5000ms with ws_open_timeout.
      FakeWebSocket.instances.length = 0;
      const startStallP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        fetchTicket: async () => {
          await new Promise((res) => setTimeout(res, 2_500));
          return { ticket: 't-ws-stall' };
        },
        onResult: vi.fn(),
        onError: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(2_550);
      expect(FakeWebSocket.instances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_500); // cumulative 5050ms > 5000ms
      const stallRes = await startStallP;
      expect(stallRes.ok).toBe(false);
      if (!stallRes.ok) {
        expect(stallRes.reason).toBe('ws_open_timeout');
      }

      // Case 3: Explicit opts.readyTimeoutMs overrides default 5000ms budget (e.g. 6500ms allows 2000+2000+2000ms).
      FakeWebSocket.instances.length = 0;
      let resolveCustomTicket!: (v: { ticket: string }) => void;
      const startCustomP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        readyTimeoutMs: 6_500,
        fetchTicket: () => new Promise((res) => { resolveCustomTicket = res; }),
        onResult: vi.fn(),
        onError: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(2_000);
      resolveCustomTicket({ ticket: 't-custom-budget' });
      for (let i = 0; i < 5 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
      const ws3 = FakeWebSocket.instances[0]!;
      await vi.advanceTimersByTimeAsync(2_000);
      ws3.emitOpen();
      const s3 = JSON.parse(ws3.sent[0]!) as { sessionId: string };
      await vi.advanceTimersByTimeAsync(2_000);
      ws3.emitMessage({ type: 'voice.session.ready', sessionId: s3.sessionId });
      const customRes = await startCustomP;
      expect(customRes.ok).toBe(true);
      if (customRes.ok) {
        await customRes.handle.stop(true);
      }
    } finally {
      vi.useRealTimers();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('counterexample (tsk_257e75289a): routes mid-hold empty voice.session.end into local fallback while keeping stopped empty voice.session.end clean', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    FakeWebSocket.instances.length = 0;

    try {
      // Case 1: stoppedByCaller === false + empty voice.session.end triggers remote_session_ended_empty fallback with bufferedPcm.
      const onFallback = vi.fn(() => true);
      const onEnd = vi.fn();
      const onErr = vi.fn();
      const startMidP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        fetchTicket: async () => ({ ticket: 't-mid-empty-end' }),
        onResult: vi.fn(),
        onEnd,
        onError: onErr,
        onFallback,
      });
      await vi.advanceTimersByTimeAsync(10);
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const s1 = JSON.parse(ws1.sent[0]!) as { sessionId: string };
      ws1.emitMessage({ type: 'voice.session.ready', sessionId: s1.sessionId });
      const res1 = await startMidP;
      expect(res1.ok).toBe(true);

      audio.emitSamples(new Float32Array([0.4, -0.4, 0.25, -0.25]));
      ws1.emitMessage({ type: 'voice.session.end', sessionId: s1.sessionId });
      await vi.advanceTimersByTimeAsync(10);

      expect(onEnd).not.toHaveBeenCalled();
      expect(onErr).not.toHaveBeenCalled();
      expect(onFallback).toHaveBeenCalledTimes(1);
      expect(onFallback.mock.calls[0]?.[0]).toBe('remote_session_ended_empty');
      expect(onFallback.mock.calls[0]?.[1]?.stoppedByCaller).toBe(false);
      expect(onFallback.mock.calls[0]?.[1]?.bufferedPcm?.length).toBeGreaterThan(0);

      // Case 2: stoppedByCaller === true WITH buffered PCM + empty voice.session.end MUST invoke onFallbackStopped once without dropping audio.
      FakeWebSocket.instances.length = 0;
      const onFallbackStoppedWithPcm = vi.fn(() => true);
      const onEndStoppedWithPcm = vi.fn();
      const startStopWithPcmP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        fetchTicket: async () => ({ ticket: 't-stop-empty-end-pcm' }),
        onResult: vi.fn(),
        onEnd: onEndStoppedWithPcm,
        onError: vi.fn(),
        onFallback: onFallbackStoppedWithPcm,
      });
      await vi.advanceTimersByTimeAsync(10);
      const ws2 = FakeWebSocket.instances[0]!;
      ws2.emitOpen();
      const s2 = JSON.parse(ws2.sent[0]!) as { sessionId: string };
      ws2.emitMessage({ type: 'voice.session.ready', sessionId: s2.sessionId });
      const res2 = await startStopWithPcmP;
      expect(res2.ok).toBe(true);
      if (res2.ok) {
        audio.emitSamples(new Float32Array(1_600).fill(0.4));
        const stopWaitP = res2.handle.stop(false);
        await vi.advanceTimersByTimeAsync(0);
        ws2.emitMessage({ type: 'voice.session.end', sessionId: s2.sessionId });
        await stopWaitP;
      }
      expect(onFallbackStoppedWithPcm).toHaveBeenCalledTimes(1);
      expect(onFallbackStoppedWithPcm.mock.calls[0]?.[0]).toBe('remote_session_ended_empty');
      expect(onFallbackStoppedWithPcm.mock.calls[0]?.[1]?.stoppedByCaller).toBe(true);
      expect(onFallbackStoppedWithPcm.mock.calls[0]?.[1]?.bufferedPcm?.length).toBe(1_600);
      expect(onEndStoppedWithPcm).not.toHaveBeenCalled();

      // Case 3: stoppedByCaller === true WITH empty PCM + empty voice.session.end keeps normal onEnd cleanly without fallback.
      FakeWebSocket.instances.length = 0;
      const onFallbackStoppedNoPcm = vi.fn(() => true);
      const onEndStoppedNoPcm = vi.fn();
      const startStopNoPcmP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        fetchTicket: async () => ({ ticket: 't-stop-empty-end-no-pcm' }),
        onResult: vi.fn(),
        onEnd: onEndStoppedNoPcm,
        onError: vi.fn(),
        onFallback: onFallbackStoppedNoPcm,
      });
      await vi.advanceTimersByTimeAsync(10);
      const ws3 = FakeWebSocket.instances[0]!;
      ws3.emitOpen();
      const s3 = JSON.parse(ws3.sent[0]!) as { sessionId: string };
      ws3.emitMessage({ type: 'voice.session.ready', sessionId: s3.sessionId });
      const res3 = await startStopNoPcmP;
      expect(res3.ok).toBe(true);
      if (res3.ok) {
        const stopWaitP = res3.handle.stop(false);
        await vi.advanceTimersByTimeAsync(0);
        ws3.emitMessage({ type: 'voice.session.end', sessionId: s3.sessionId });
        await stopWaitP;
      }
      expect(onEndStoppedNoPcm).toHaveBeenCalledTimes(1);
      expect(onFallbackStoppedNoPcm).not.toHaveBeenCalled();

      // Case 4: stoppedByCaller === false AFTER partial voice.session.result + unexpected voice.session.end routes into local fallback preserving continuous recording.
      FakeWebSocket.instances.length = 0;
      const onFallbackPartial = vi.fn(() => true);
      const onEndPartial = vi.fn();
      const onResultsPartial: Array<{ text: string; isFinal: boolean }> = [];
      const startPartialP = startRemoteVoiceSession({
        targetDeviceId: 'pc-1',
        fetchTicket: async () => ({ ticket: 't-mid-partial-end' }),
        onResult: (text, isFinal) => onResultsPartial.push({ text, isFinal }),
        onEnd: onEndPartial,
        onError: vi.fn(),
        onFallback: onFallbackPartial,
      });
      await vi.advanceTimersByTimeAsync(10);
      const ws4 = FakeWebSocket.instances[0]!;
      ws4.emitOpen();
      const s4 = JSON.parse(ws4.sent[0]!) as { sessionId: string };
      ws4.emitMessage({ type: 'voice.session.ready', sessionId: s4.sessionId });
      expect((await startPartialP).ok).toBe(true);
      ws4.emitMessage({ type: 'voice.session.result', sessionId: s4.sessionId, text: '前半句', isFinal: false });
      audio.emitSamples(new Float32Array([0.3, -0.3]));
      ws4.emitMessage({ type: 'voice.session.end', sessionId: s4.sessionId });
      await vi.advanceTimersByTimeAsync(10);
      expect(onEndPartial).not.toHaveBeenCalled();
      expect(onFallbackPartial).toHaveBeenCalledTimes(1);
      expect(onFallbackPartial.mock.calls[0]?.[0]).toBe('remote_session_ended_unexpected');
      expect(onFallbackPartial.mock.calls[0]?.[1]?.stoppedByCaller).toBe(false);
    } finally {
      vi.useRealTimers();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('counterexample (tsk_257e75289a): keeps listening true across non-fatal prime errors, serializes mic release before local start on pre-ready fallback, and rescues buffered PCM when local start fails transiently', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevRawStart = (streamingBridge as Record<string, unknown>).startRawPcmCapture;
    const prevRawStop = (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
    const prevRawStartNoPrompt = (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
    const prevTranscribeSystemPcm = (streamingBridge as Record<string, unknown>).transcribeSystemPcm;
    const prevPlatformAvail = platformBridge.available.getMockImplementation();

    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'startRawPcmCapture', rtype: 'promise' },
              { name: 'startRawPcmCaptureWithoutPrompt', rtype: 'promise' },
              { name: 'stopRawPcmCapture', rtype: 'promise' },
              { name: 'transcribeSystemPcm', rtype: 'promise' },
            ],
          },
        ],
      });
      VoiceInput.setVoiceRecognitionEngine('system');
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.stop.mockResolvedValue({});
      streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
        streamingBridge.listeners[name] = fn;
        return { remove: vi.fn(async () => {}) };
      });
      platformBridge.available.mockResolvedValue({ available: true });
      platformBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      platformBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      platformBridge.stop.mockResolvedValue({});
      platformBridge.addListener.mockImplementation(async () => ({ remove: vi.fn(async () => {}) }));

      const transcribeSystemPcm = vi.fn(async () => ({ text: '本地重识别成功' }));
      (streamingBridge as Record<string, unknown>).transcribeSystemPcm = transcribeSystemPcm;

      // Case A: Real CONNECTING ws_open_timeout while held -> never flashes listening=false, awaits stopRawPcmCapture BEFORE platformBridge.start,
      // retries transient local start failure without dropping hold, merges prefix + subsequent speech ONCE on release.
      vi.useFakeTimers();
      const pendingStopRawResolvers: Array<() => void> = [];
      let stopRawFinished = false;
      let latestCaptureToken: string | undefined;
      const startRaw = vi.fn(async (opts?: { captureToken?: string }) => {
        latestCaptureToken = opts?.captureToken;
      });
      const stopRaw = vi.fn(() => new Promise<void>((res) => {
        pendingStopRawResolvers.push(() => {
          stopRawFinished = true;
          res();
        });
      }));
      const resolveAllStopRaw = () => {
        while (pendingStopRawResolvers.length > 0) {
          pendingStopRawResolvers.shift()?.();
        }
      };
      (streamingBridge as Record<string, unknown>).startRawPcmCapture = startRaw;
      (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt = startRaw;
      (streamingBridge as Record<string, unknown>).stopRawPcmCapture = stopRaw;

      const platformListeners: Record<string, (ev: any) => void> = {};
      platformBridge.addListener.mockImplementation(async (eventName: string, fn: (ev: any) => void) => {
        platformListeners[eventName] = fn;
        return { remove: vi.fn(async () => {}) };
      });
      platformBridge.stop.mockImplementation(async () => {
        platformListeners.listeningState?.({ status: 'stopped' });
      });

      let localStartSawReleasedMic = false;
      platformBridge.start
        .mockImplementationOnce(async () => {
          localStartSawReleasedMic = stopRawFinished;
          throw new Error('AVAudioEngine_transient_busy');
        })
        .mockImplementationOnce(async () => {});

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-connecting-timeout' });
      FakeWebSocket.instances.length = 0;

      const listeningEvents: boolean[] = [];
      const resultsA: Array<{ text: string; isFinal: boolean }> = [];
      const errsA: string[] = [];
      const startAP = VoiceInput.startListening(
        (text, isFinal) => resultsA.push({ text, isFinal }),
        (l) => listeningEvents.push(l),
        (e) => errsA.push(e),
      );

      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(5);
      }
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(listeningEvents).toEqual([true]);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([500, -500, 700])),
        level: 0.35,
        captureToken: latestCaptureToken,
      });

      // Trigger REAL CONNECTING ws_open_timeout (5000ms without emitOpen)
      await vi.advanceTimersByTimeAsync(5_100);
      expect(pendingStopRawResolvers.length).toBeGreaterThanOrEqual(1);
      expect(listeningEvents).toEqual([true]);
      expect(platformBridge.start).not.toHaveBeenCalled();

      resolveAllStopRaw();
      await vi.advanceTimersByTimeAsync(200);
      expect(await startAP).toBe(true);
      expect(localStartSawReleasedMic).toBe(true);
      expect(platformBridge.start).toHaveBeenCalledTimes(2);
      // MUST NEVER flash false while user is still holding (including across transient start failure + retry!)
      expect(listeningEvents).toEqual([true]);

      // Subsequent live local speech continues smoothly and merges once on release
      platformListeners.partialResults?.({ matches: ['后半句'] });
      await vi.advanceTimersByTimeAsync(0);
      const stopAP = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(20);
      await stopAP;
      expect(listeningEvents).toEqual([true, false]);
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      expect(errsA).toEqual([]);
      expect(resultsA.filter((r) => r.isFinal)).toEqual([{ text: '本地重识别成功后半句', isFinal: true }]);

      // Case A2: Real non-fatal WebAudio primeRemoteVoiceCapture.onError (NotReadableError) when local ASR is available MUST NOT emit false prematurely!
      vi.useRealTimers();
      await VoiceInput.stopListening({ abort: true });
      delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      delete (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
      delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      const busyAudio = setupFakeWebAudio({ sampleRate: 16_000 });
      busyAudio.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('Device busy'), { name: 'NotReadableError' }));
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(new Error('provider_offline'));
      platformBridge.start.mockClear();
      platformBridge.start.mockResolvedValue({});
      const listeningPrimeErr: boolean[] = [];
      const primeErrStartP = VoiceInput.startListening(
        vi.fn(),
        (l) => listeningPrimeErr.push(l),
        vi.fn(),
      );
      expect(await primeErrStartP).toBe(true);
      expect(listeningPrimeErr).toEqual([true]);
      await VoiceInput.stopListening({ abort: false });
      expect(listeningPrimeErr).toEqual([true, false]);

      (streamingBridge as Record<string, unknown>).startRawPcmCapture = startRaw;
      (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt = startRaw;
      (streamingBridge as Record<string, unknown>).stopRawPcmCapture = stopRaw;
      transcribeSystemPcm.mockClear();

      // Case B: Release during pending mic release on route fallback -> immediately recovers buffered PCM without live local capture!
      await VoiceInput.stopListening({ abort: true });
      stopRawFinished = false;
      stopRaw.mockClear();
      platformBridge.start.mockClear();
      transcribeSystemPcm.mockClear();
      FakeWebSocket.instances.length = 0;

      const startRawB = vi.fn(async (opts?: { captureToken?: string }) => {
        streamingBridge.listeners.rawPcmChunk?.({
          pcmBase64: encodeInt16PcmToBase64(new Int16Array([900, -900])),
          level: 0.4,
          captureToken: opts?.captureToken,
        });
      });
      (streamingBridge as Record<string, unknown>).startRawPcmCapture = startRawB;
      (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt = startRawB;

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(new Error('ws_open_timeout'));

      const listeningB: boolean[] = [];
      const resultsB: Array<{ text: string; isFinal: boolean }> = [];
      const errsB: string[] = [];
      const startBP = VoiceInput.startListening(
        (text, isFinal) => resultsB.push({ text, isFinal }),
        (l) => listeningB.push(l),
        (e) => errsB.push(e),
      );

      await waitFor(() => expect(pendingStopRawResolvers.length).toBeGreaterThanOrEqual(1));
      const stopBP = VoiceInput.stopListening({ abort: false });
      resolveAllStopRaw();
      await Promise.all([startBP, stopBP]);

      expect(platformBridge.start).not.toHaveBeenCalled();
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      expect(errsB).toEqual([]);
      expect(resultsB.filter((r) => r.isFinal)).toEqual([{ text: '本地重识别成功', isFinal: true }]);
    } finally {
      vi.useRealTimers();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      clearPendingRemoteNativeMicRelease();
      void audio;
      if (prevRawStart === undefined) delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      else (streamingBridge as Record<string, unknown>).startRawPcmCapture = prevRawStart;
      if (prevRawStop === undefined) delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      else (streamingBridge as Record<string, unknown>).stopRawPcmCapture = prevRawStop;
      if (prevRawStartNoPrompt === undefined) delete (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt = prevRawStartNoPrompt;
      if (prevTranscribeSystemPcm === undefined) delete (streamingBridge as Record<string, unknown>).transcribeSystemPcm;
      else (streamingBridge as Record<string, unknown>).transcribeSystemPcm = prevTranscribeSystemPcm;
      if (prevPlatformAvail) platformBridge.available.mockImplementation(prevPlatformAvail);
      resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('counterexample (tsk_257e75289a): SessionControls accepts recovered buffered speech when release-during-remote-fallback yields spoken text cleanly', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevRawStart = (streamingBridge as Record<string, unknown>).startRawPcmCapture;
    const prevRawStop = (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
    const prevRawStartNoPrompt = (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
    const prevTranscribeSystemPcm = (streamingBridge as Record<string, unknown>).transcribeSystemPcm;

    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'startRawPcmCapture', rtype: 'promise' },
              { name: 'startRawPcmCaptureWithoutPrompt', rtype: 'promise' },
              { name: 'stopRawPcmCapture', rtype: 'promise' },
              { name: 'transcribeSystemPcm', rtype: 'promise' },
            ],
          },
        ],
      });
      VoiceInput.setVoiceRecognitionEngine('system');
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
        streamingBridge.listeners[name] = fn;
        return { remove: vi.fn(async () => {}) };
      });
      platformBridge.available.mockResolvedValue({ available: true });
      platformBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      platformBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      markNativeRawPcmPermissionKnownGranted(true);
      let rawCaptureToken: string | undefined;
      const startRawSpy = vi.fn(async (opts?: { captureToken?: string }) => {
        rawCaptureToken = opts?.captureToken;
      });
      (streamingBridge as Record<string, unknown>).transcribeSystemPcm = vi.fn(async () => ({ text: '已发送语音' }));
      (streamingBridge as Record<string, unknown>).startRawPcmCapture = startRawSpy;
      (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt = startRawSpy;
      (streamingBridge as Record<string, unknown>).stopRawPcmCapture = vi.fn(async () => {});

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
        ],
      });
      let rejectTicket!: (e: Error) => void;
      apiMocks.fetchRemoteVoiceWsTicket.mockImplementationOnce(() => new Promise((_res, rej) => { rejectTicket = rej; }));
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      render(
        <SessionControls
          ws={ws}
          activeSession={{
            name: 'deck_main',
            project: 'main',
            role: 'main',
            agentType: 'claude-code-sdk',
            state: 'idle',
            runtimeType: 'transport',
            projectDir: '/tmp/project',
          }}
          quickData={{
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
          } as any}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );

      const input = document.querySelector('.controls-input') as HTMLElement;
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);

      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 91, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(380);
      expect(startRawSpy).toHaveBeenCalledTimes(1);
      streamingBridge.listeners.rawPcmChunk?.({
        pcmBase64: encodeInt16PcmToBase64(new Int16Array([420, -420])),
        level: 0.4,
        captureToken: rawCaptureToken,
      });
      await vi.advanceTimersByTimeAsync(10);

      // User releases before WS ticket rejects -> remote fallback yields buffered PCM -> local offline rescue transcribes -> SessionControls sends cleanly!
      fireEvent(input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 91, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(10);
      rejectTicket(new Error('ws_open_timeout'));
      await vi.advanceTimersByTimeAsync(400);

      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({ sessionName: 'deck_main', text: '已发送语音' }));
      expect(document.body.textContent).not.toContain('Speech recognition failed to start');
    } finally {
      vi.useRealTimers();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      clearPendingRemoteNativeMicRelease();
      void audio;
      cleanup();
      if (prevRawStart === undefined) delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      else (streamingBridge as Record<string, unknown>).startRawPcmCapture = prevRawStart;
      if (prevRawStop === undefined) delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      else (streamingBridge as Record<string, unknown>).stopRawPcmCapture = prevRawStop;
      if (prevRawStartNoPrompt === undefined) delete (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt = prevRawStartNoPrompt;
      if (prevTranscribeSystemPcm === undefined) delete (streamingBridge as Record<string, unknown>).transcribeSystemPcm;
      else (streamingBridge as Record<string, unknown>).transcribeSystemPcm = prevTranscribeSystemPcm;
      resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('counterexample (tsk_257e75289a): ios builtin mode rescues buffered PCM ONCE on release during 60ms/140ms retry backoff and never transcribes or retries on abort', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevRawStart = (streamingBridge as Record<string, unknown>).startRawPcmCapture;
    const prevRawStop = (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
    const prevRawStartNoPrompt = (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
    const prevTranscribePcm = (streamingBridge as Record<string, unknown>).transcribePcm;
    const prevEngine = VoiceInput.getVoiceRecognitionEngine();
    const prevPlatformAvail = platformBridge.available.getMockImplementation();

    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'startRawPcmCapture', rtype: 'promise' },
              { name: 'startRawPcmCaptureWithoutPrompt', rtype: 'promise' },
              { name: 'stopRawPcmCapture', rtype: 'promise' },
              { name: 'transcribePcm', rtype: 'promise' },
            ],
          },
        ],
      });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      streamingBridge.available.mockResolvedValue({ available: true });
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.stop.mockImplementation(async () => {
        streamingBridge.listeners.listeningState?.({ status: 'stopped' });
      });
      streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
        streamingBridge.listeners[name] = fn;
        return { remove: vi.fn(async () => {}) };
      });
      // Prevent silent platform fallback recognizer from intercepting transient builtin retries
      platformBridge.available.mockResolvedValue({ available: false });

      const transcribePcm = vi.fn(async () => ({ text: '本地builtin重识别成功' }));
      (streamingBridge as Record<string, unknown>).transcribePcm = transcribePcm;

      const runRetryReleaseScenario = async (releasePhase: '60ms' | '140ms' | 'abort') => {
        vi.useFakeTimers();
        let latestCaptureToken: string | undefined;
        let resolveStopRaw!: () => void;
        const startRaw = vi.fn(async (opts?: { captureToken?: string }) => {
          latestCaptureToken = opts?.captureToken;
        });
        const stopRaw = vi.fn(() => new Promise<void>((res) => {
          resolveStopRaw = res;
        }));
        (streamingBridge as Record<string, unknown>).startRawPcmCapture = startRaw;
        (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt = startRaw;
        (streamingBridge as Record<string, unknown>).stopRawPcmCapture = stopRaw;
        markNativeRawPcmPermissionKnownGranted(true);

        const startCalls: Array<Record<string, unknown>> = [];
        streamingBridge.start.mockReset();
        streamingBridge.start.mockImplementation(async (opts?: Record<string, unknown>) => {
          startCalls.push(opts ?? {});
          throw new Error('AVAudioEngine_transient_busy');
        });
        transcribePcm.mockClear();

        resetRemoteVoiceClientForTesting({
          primaryDeviceId: 'pc-1',
          fetchedAt: Date.now(),
          providers: [
            { deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
          ],
        });
        apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: `t-${releasePhase}` });
        FakeWebSocket.instances.length = 0;

        const listeningEvents: boolean[] = [];
        const results: Array<{ text: string; isFinal: boolean }> = [];
        const errors: string[] = [];
        const startP = VoiceInput.startListening(
          (text, isFinal) => results.push({ text, isFinal }),
          (l) => listeningEvents.push(l),
          (e) => errors.push(e),
        );

        for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
          await vi.advanceTimersByTimeAsync(5);
        }
        expect(FakeWebSocket.instances).toHaveLength(1);
        streamingBridge.listeners.rawPcmChunk?.({
          pcmBase64: encodeInt16PcmToBase64(new Int16Array([600, -600, 800])),
          level: 0.35,
          captureToken: latestCaptureToken,
        });

        // Trigger real CONNECTING ws_open_timeout (5000ms without open)
        await vi.advanceTimersByTimeAsync(5_100);
        expect(stopRaw).toHaveBeenCalledTimes(1);
        expect(listeningEvents).toEqual([true]);

        // Release mic -> first streamingBridge.start call receives non-empty initialPcmBase64 and rejects transiently
        resolveStopRaw();
        await vi.advanceTimersByTimeAsync(10);
        expect(startCalls).toHaveLength(1);
        expect(typeof startCalls[0].initialPcmBase64).toBe('string');
        expect((startCalls[0].initialPcmBase64 as string).length).toBeGreaterThan(0);
        expect(listeningEvents).toEqual([true]);

        if (releasePhase === '140ms') {
          // Advance past the 60ms backoff so attempt 2 runs & enters 140ms backoff window
          await vi.advanceTimersByTimeAsync(65);
          expect(startCalls).toHaveLength(2);
          expect(typeof startCalls[1].initialPcmBase64).toBe('string');
          expect((startCalls[1].initialPcmBase64 as string).length).toBeGreaterThan(0);
          expect(listeningEvents).toEqual([true]);
        }

        const expectedCallsAtRelease = releasePhase === '140ms' ? 2 : 1;
        const stopP = VoiceInput.stopListening({ abort: releasePhase === 'abort' });
        await vi.advanceTimersByTimeAsync(300);
        const [started] = await Promise.all([startP, stopP]);
        expect(started).toBe(false);
        // After stop/abort, zero subsequent retry start() invocations may occur
        expect(startCalls).toHaveLength(expectedCallsAtRelease);
        expect(listeningEvents).toEqual([true, false]);

        if (releasePhase === 'abort') {
          expect(transcribePcm).toHaveBeenCalledTimes(0);
          expect(results).toEqual([]);
        } else {
          expect(transcribePcm).toHaveBeenCalledTimes(1);
          expect(errors).toEqual([]);
          expect(results.filter((r) => r.isFinal)).toEqual([{ text: '本地builtin重识别成功', isFinal: true }]);
        }
        vi.useRealTimers();
      };

      await runRetryReleaseScenario('60ms');
      await runRetryReleaseScenario('140ms');
      await runRetryReleaseScenario('abort');
    } finally {
      vi.useRealTimers();
      VoiceInput.setVoiceRecognitionEngine(prevEngine);
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      clearPendingRemoteNativeMicRelease();
      void audio;
      if (prevRawStart === undefined) delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      else (streamingBridge as Record<string, unknown>).startRawPcmCapture = prevRawStart;
      if (prevRawStop === undefined) delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      else (streamingBridge as Record<string, unknown>).stopRawPcmCapture = prevRawStop;
      if (prevRawStartNoPrompt === undefined) delete (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt = prevRawStartNoPrompt;
      if (prevTranscribePcm === undefined) delete (streamingBridge as Record<string, unknown>).transcribePcm;
      else (streamingBridge as Record<string, unknown>).transcribePcm = prevTranscribePcm;
      if (prevPlatformAvail) platformBridge.available.mockImplementation(prevPlatformAvail);
      streamingBridge.start.mockReset();
      resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('counterexample (tsk_257e75289a): ios builtin retry exhaustion and availability fallback handing off to system recognition transcribe prefix ONCE and merge without abort backfill', async () => {
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const prevRawStart = (streamingBridge as Record<string, unknown>).startRawPcmCapture;
    const prevRawStop = (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
    const prevRawStartNoPrompt = (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
    const prevTranscribePcm = (streamingBridge as Record<string, unknown>).transcribePcm;
    const prevTranscribeSystemPcm = (streamingBridge as Record<string, unknown>).transcribeSystemPcm;
    const prevEngine = VoiceInput.getVoiceRecognitionEngine();
    const prevPlatformAvail = platformBridge.available.getMockImplementation();

    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'startRawPcmCapture', rtype: 'promise' },
              { name: 'startRawPcmCaptureWithoutPrompt', rtype: 'promise' },
              { name: 'stopRawPcmCapture', rtype: 'promise' },
              { name: 'transcribePcm', rtype: 'promise' },
              { name: 'transcribeSystemPcm', rtype: 'promise' },
            ],
          },
        ],
      });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      streamingBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingBridge.stop.mockResolvedValue({});
      streamingBridge.addListener.mockImplementation(async (name: string, fn: (data: unknown) => void) => {
        streamingBridge.listeners[name] = fn;
        return { remove: vi.fn(async () => {}) };
      });
      platformBridge.available.mockResolvedValue({ available: true });
      platformBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      platformBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });

      const platformListeners: Record<string, (ev: any) => void> = {};
      platformBridge.addListener.mockImplementation(async (eventName: string, fn: (ev: any) => void) => {
        platformListeners[eventName] = fn;
        return { remove: vi.fn(async () => {}) };
      });
      platformBridge.stop.mockImplementation(async () => {
        platformListeners.listeningState?.({ status: 'stopped' });
      });

      const runTakeoverScenario = async (
        mode:
          | 'exhaust_merge'
          | 'exhaust_model_missing_fallback'
          | 'delayed_prefix_wait'
          | 'delayed_prefix_abort'
          | 'avail_fallback'
          | 'avail_fallback_abort',
      ) => {
        vi.useFakeTimers();
        let latestCaptureToken: string | undefined;
        let resolveStopRaw!: () => void;
        const startRaw = vi.fn(async (opts?: { captureToken?: string }) => {
          latestCaptureToken = opts?.captureToken;
        });
        const stopRaw = vi.fn(() => new Promise<void>((res) => {
          resolveStopRaw = res;
        }));
        (streamingBridge as Record<string, unknown>).startRawPcmCapture = startRaw;
        (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt = startRaw;
        (streamingBridge as Record<string, unknown>).stopRawPcmCapture = stopRaw;
        markNativeRawPcmPermissionKnownGranted(true);

        const isAvailFallback = mode === 'avail_fallback' || mode === 'avail_fallback_abort';
        const isModelMissingFallback = isAvailFallback || mode === 'exhaust_model_missing_fallback';
        streamingBridge.available.mockResolvedValue({ available: !isAvailFallback });
        const builtinStartCalls: Array<Record<string, unknown>> = [];
        streamingBridge.start.mockReset();
        streamingBridge.start.mockImplementation(async (opts?: Record<string, unknown>) => {
          builtinStartCalls.push(opts ?? {});
          throw new Error('AVAudioEngine_transient_busy');
        });
        platformBridge.start.mockReset();
        platformBridge.start.mockResolvedValue({});

        let resolveDelayedTranscribe: ((res: { text: string }) => void) | null = null;
        const transcribePcm = vi.fn(async () => {
          if (isModelMissingFallback) {
            throw new Error('Offline speech model missing');
          }
          if (mode === 'delayed_prefix_wait' || mode === 'delayed_prefix_abort') {
            return new Promise<{ text: string }>((res) => {
              resolveDelayedTranscribe = res;
            });
          }
          return { text: '前半句' };
        });
        const transcribeSystemPcm = vi.fn(async () => {
          if (mode === 'avail_fallback_abort') {
            return new Promise<{ text: string }>((res) => {
              resolveDelayedTranscribe = res;
            });
          }
          return { text: mode === 'exhaust_model_missing_fallback' ? '系统兜底前半句' : '系统前半句' };
        });
        (streamingBridge as Record<string, unknown>).transcribePcm = transcribePcm;
        (streamingBridge as Record<string, unknown>).transcribeSystemPcm = transcribeSystemPcm;

        resetRemoteVoiceClientForTesting({
          primaryDeviceId: 'pc-1',
          fetchedAt: Date.now(),
          providers: [
            { deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true },
          ],
        });
        apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: `t-takeover-${mode}` });
        FakeWebSocket.instances.length = 0;

        const listeningEvents: boolean[] = [];
        const results: Array<{ text: string; isFinal: boolean }> = [];
        const errors: string[] = [];
        const startP = VoiceInput.startListening(
          (text, isFinal) => results.push({ text, isFinal }),
          (l) => listeningEvents.push(l),
          (e) => errors.push(e),
        );

        for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
          await vi.advanceTimersByTimeAsync(5);
        }
        expect(FakeWebSocket.instances).toHaveLength(1);
        streamingBridge.listeners.rawPcmChunk?.({
          pcmBase64: encodeInt16PcmToBase64(new Int16Array([600, -600, 800])),
          level: 0.35,
          captureToken: latestCaptureToken,
        });

        await vi.advanceTimersByTimeAsync(5_100);
        expect(stopRaw).toHaveBeenCalledTimes(1);
        expect(listeningEvents).toEqual([true]);

        resolveStopRaw();
        // Advance enough for builtin 0ms -> 60ms -> 140ms retry exhaustion and platformBridge takeover
        await vi.advanceTimersByTimeAsync(300);
        expect(await startP).toBe(true);
        expect(listeningEvents).toEqual([true]);
        expect(platformBridge.start).toHaveBeenCalledTimes(1);
        expect(builtinStartCalls).toHaveLength(isAvailFallback ? 0 : 3);
        expect(transcribePcm).toHaveBeenCalledTimes(isAvailFallback ? 0 : 1);
        expect(transcribeSystemPcm).toHaveBeenCalledTimes(isModelMissingFallback ? 1 : 0);

        if (mode === 'delayed_prefix_abort' || mode === 'avail_fallback_abort') {
          const abortP = VoiceInput.stopListening({ abort: true });
          await vi.advanceTimersByTimeAsync(20);
          await abortP;
          resolveDelayedTranscribe?.({ text: '不应回填' });
          await vi.advanceTimersByTimeAsync(20);
          expect(listeningEvents).toEqual([true, false]);
          expect(transcribePcm).toHaveBeenCalledTimes(isAvailFallback ? 0 : 1);
          expect(transcribeSystemPcm).toHaveBeenCalledTimes(isAvailFallback ? 1 : 0);
          expect(results).toEqual([]);
        } else {
          platformListeners.partialResults?.({ matches: ['后半句'] });
          await vi.advanceTimersByTimeAsync(0);
          const stopP = VoiceInput.stopListening({ abort: false });
          if (mode === 'delayed_prefix_wait') {
            await vi.advanceTimersByTimeAsync(10);
            expect(results.filter((r) => r.isFinal)).toEqual([]);
            resolveDelayedTranscribe?.({ text: '延迟前半句' });
          }
          await vi.advanceTimersByTimeAsync(20);
          await stopP;
          expect(listeningEvents).toEqual([true, false]);
          expect(transcribePcm).toHaveBeenCalledTimes(isAvailFallback ? 0 : 1);
          expect(transcribeSystemPcm).toHaveBeenCalledTimes(isModelMissingFallback ? 1 : 0);
          expect(errors).toEqual([]);
          const expectedPrefix =
            mode === 'delayed_prefix_wait'
              ? '延迟前半句'
              : mode === 'avail_fallback'
                ? '系统前半句'
                : mode === 'exhaust_model_missing_fallback'
                  ? '系统兜底前半句'
                  : '前半句';
          expect(results.filter((r) => r.isFinal)).toEqual([
            { text: `${expectedPrefix}后半句`, isFinal: true },
          ]);
        }
        vi.useRealTimers();
      };

      await runTakeoverScenario('exhaust_merge');
      await runTakeoverScenario('exhaust_model_missing_fallback');
      await runTakeoverScenario('delayed_prefix_wait');
      await runTakeoverScenario('delayed_prefix_abort');
      await runTakeoverScenario('avail_fallback');
      await runTakeoverScenario('avail_fallback_abort');
    } finally {
      vi.useRealTimers();
      VoiceInput.setVoiceRecognitionEngine(prevEngine);
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      clearPendingRemoteNativeMicRelease();
      void audio;
      if (prevRawStart === undefined) delete (streamingBridge as Record<string, unknown>).startRawPcmCapture;
      else (streamingBridge as Record<string, unknown>).startRawPcmCapture = prevRawStart;
      if (prevRawStop === undefined) delete (streamingBridge as Record<string, unknown>).stopRawPcmCapture;
      else (streamingBridge as Record<string, unknown>).stopRawPcmCapture = prevRawStop;
      if (prevRawStartNoPrompt === undefined) delete (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt;
      else (streamingBridge as Record<string, unknown>).startRawPcmCaptureWithoutPrompt = prevRawStartNoPrompt;
      if (prevTranscribePcm === undefined) delete (streamingBridge as Record<string, unknown>).transcribePcm;
      else (streamingBridge as Record<string, unknown>).transcribePcm = prevTranscribePcm;
      if (prevTranscribeSystemPcm === undefined) delete (streamingBridge as Record<string, unknown>).transcribeSystemPcm;
      else (streamingBridge as Record<string, unknown>).transcribeSystemPcm = prevTranscribeSystemPcm;
      if (prevPlatformAvail) platformBridge.available.mockImplementation(prevPlatformAvail);
      streamingBridge.start.mockReset();
      platformBridge.start.mockReset();
      resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('triggers 20s offline circuit breaker for 0ms local fallback, resists stale ready=true refresh during cooldown, auto-recovers after expiry, and clears on primary switch while excluding busy/cancel/self', async () => {
    vi.useFakeTimers();
    try {
      const audio = setupFakeWebAudio({ sampleRate: 16_000 });
      void audio;
      const makeSnap = (ready: boolean, busy = false, deviceId = 'pc-offline'): RemoteVoiceProvidersSnapshot => ({
        primaryDeviceId: deviceId,
        canManageServerSharing: false,
        providers: [{
          deviceId,
          displayName: 'Offline PC',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready,
          busy,
          shareScope: 'account',
          isOwnDevice: true,
        }],
      });

      // 1. Offline/timeout failures immediately activate 20s cooldown & mark provider ready=false
      for (const failureMode of ['provider_offline', 'provider_not_ready', 'ready_timeout', 'ws_open_timeout', 'ws_ticket_timeout'] as const) {
        resetRemoteVoiceClientForTesting({
          ...makeSnap(true),
          fetchedAt: Date.now(),
        });
        FakeWebSocket.instances.length = 0;

        let resPromise: ReturnType<typeof startRemoteVoiceSession>;
        if (failureMode === 'ws_ticket_timeout') {
          resPromise = startRemoteVoiceSession({
            targetDeviceId: 'pc-offline',
            fetchTicket: () => new Promise(() => {}),
            onResult: vi.fn(),
          });
          await vi.advanceTimersByTimeAsync(REMOTE_VOICE_CLIENT_PRE_READY_TIMEOUT_MS + 10);
        } else if (failureMode === 'ws_open_timeout') {
          resPromise = startRemoteVoiceSession({
            targetDeviceId: 'pc-offline',
            fetchTicket: async () => ({ ticket: 't-open' }),
            onResult: vi.fn(),
          });
          await vi.advanceTimersByTimeAsync(REMOTE_VOICE_CLIENT_PRE_READY_TIMEOUT_MS + 10);
        } else if (failureMode === 'ready_timeout') {
          resPromise = startRemoteVoiceSession({
            targetDeviceId: 'pc-offline',
            fetchTicket: async () => ({ ticket: 't-ready' }),
            onResult: vi.fn(),
          });
          await vi.advanceTimersByTimeAsync(10);
          FakeWebSocket.instances[0]!.emitOpen();
          await vi.advanceTimersByTimeAsync(REMOTE_VOICE_CLIENT_PRE_READY_TIMEOUT_MS + 10);
        } else {
          resPromise = startRemoteVoiceSession({
            targetDeviceId: 'pc-offline',
            fetchTicket: async () => ({ ticket: 't-err' }),
            onResult: vi.fn(),
          });
          await vi.advanceTimersByTimeAsync(10);
          const wsErr = FakeWebSocket.instances[0]!;
          wsErr.emitOpen();
          const sf = JSON.parse(wsErr.sent[0]!) as { sessionId: string };
          wsErr.emitMessage({ type: 'voice.session.error', sessionId: sf.sessionId, code: failureMode });
        }

        const outcome = await resPromise;
        expect(outcome.ok).toBe(false);
        expect(getRemoteVoiceState().providers[0]?.ready).toBe(false);
        expect(hasOnlinePrimaryRemoteProvider()).toBe(false);
        expect(isPrimaryRemoteProviderInCooldown()).toBe(true);

        // Immediate 0ms local fallback even if network fetch would hang
        apiMocks.fetchRemoteVoiceProviders.mockImplementation(() => new Promise(() => {}));
        const immediateRoute = await resolveRemoteVoiceRoute();
        expect(immediateRoute).toEqual({ route: 'local_fallback', reason: 'provider_offline' });

        // Server still returning stale ready=true inside 75s stale window MUST NOT lift cooldown early
        apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(makeSnap(true));
        await refreshRemoteVoiceProviders();
        expect(getRemoteVoiceState().providers[0]?.ready).toBe(false);
        expect(isPrimaryRemoteProviderInCooldown()).toBe(true);
        await expect(resolveRemoteVoiceRoute()).resolves.toEqual({ route: 'local_fallback', reason: 'provider_offline' });
      }

      // 2. Once 20s cooldown expires and server reports ready=true, resolveRemoteVoiceRoute auto-recovers remote
      await vi.advanceTimersByTimeAsync(REMOTE_VOICE_OFFLINE_COOLDOWN_MS + 20);
      expect(isPrimaryRemoteProviderInCooldown()).toBe(false);
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(makeSnap(true));
      const recoveredRoute = await resolveRemoteVoiceRoute();
      expect(recoveredRoute).toMatchObject({ route: 'remote', targetDeviceId: 'pc-offline' });
      expect(getRemoteVoiceState().providers[0]?.ready).toBe(true);

      // 3. Explicit user primary device selection clears cooldown immediately
      resetRemoteVoiceClientForTesting({ ...makeSnap(true), fetchedAt: Date.now() });
      apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(new Error('provider_offline'));
      await startRemoteVoiceSession({ targetDeviceId: 'pc-offline', onResult: vi.fn() });
      expect(isPrimaryRemoteProviderInCooldown()).toBe(true);

      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(makeSnap(true, false, 'pc-2'));
      await selectPrimaryRemoteVoiceProvider('pc-2');
      await selectPrimaryRemoteVoiceProvider('pc-offline');
      expect(isPrimaryRemoteProviderInCooldown()).toBe(false);
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(makeSnap(true, false, 'pc-offline'));
      await expect(resolveRemoteVoiceRoute()).resolves.toMatchObject({ route: 'remote', targetDeviceId: 'pc-offline' });

      // 4. Boundary exclusions: provider_busy, user cancel, unconfigured, self_device MUST NOT trip offline cooldown
      resetRemoteVoiceClientForTesting({ ...makeSnap(true), fetchedAt: Date.now() });
      FakeWebSocket.instances.length = 0;
      const busyP = startRemoteVoiceSession({
        targetDeviceId: 'pc-offline',
        maxBusyRetries: 0,
        fetchTicket: async () => ({ ticket: 't-busy' }),
        onResult: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsBusy = FakeWebSocket.instances[0]!;
      wsBusy.emitOpen();
      const sBusy = JSON.parse(wsBusy.sent[0]!) as { sessionId: string };
      wsBusy.emitMessage({ type: 'voice.session.error', sessionId: sBusy.sessionId, code: 'provider_busy' });
      await busyP;
      expect(isPrimaryRemoteProviderInCooldown()).toBe(false);
      expect(hasOnlinePrimaryRemoteProvider()).toBe(true);

      const abortCtrl = new AbortController();
      const cancelP = startRemoteVoiceSession({
        targetDeviceId: 'pc-offline',
        signal: abortCtrl.signal,
        fetchTicket: () => new Promise(() => {}),
        onResult: vi.fn(),
      });
      abortCtrl.abort();
      await expect(cancelP).resolves.toMatchObject({ ok: false, cancelled: true, reason: 'cancelled' });
      expect(isPrimaryRemoteProviderInCooldown()).toBe(false);

      // unconfigured & self_device keep 0-network synchronous local route
      apiMocks.fetchRemoteVoiceProviders.mockClear();
      resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [], fetchedAt: 0 });
      await expect(resolveRemoteVoiceRoute()).resolves.toEqual({ route: 'local', reason: 'unconfigured' });
      setLocalPcAppRemoteDeviceIdForTesting('pc-self');
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-self',
        providers: makeSnap(true, false, 'pc-self').providers,
        fetchedAt: Date.now(),
      });
      await expect(resolveRemoteVoiceRoute()).resolves.toEqual({ route: 'local', reason: 'self_device' });
      expect(apiMocks.fetchRemoteVoiceProviders).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      setLocalPcAppRemoteDeviceIdForTesting(null);
      resetRemoteVoiceClientForTesting();
    }
  });

  it('counterexamples (Round 1 P0): busy backoff crossing deadline ends as provider_busy, ApiError auth/cancel skips cooldown, and no-WebSpeech browser recovers via real entry after 20s cooldown', async () => {
    vi.useFakeTimers();
    try {
      const audio = setupFakeWebAudio({ sampleRate: 16_000 });
      void audio;
      const makeSnap = (ready: boolean, busy = false, deviceId = 'pc-rework'): RemoteVoiceProvidersSnapshot => ({
        primaryDeviceId: deviceId,
        canManageServerSharing: false,
        providers: [{
          deviceId,
          displayName: 'Rework PC',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready,
          busy,
          shareScope: 'account',
          isOwnDevice: true,
        }],
      });

      // 1. Busy backoff crossing deadline ends with provider_busy (no 20s offline cooldown)
      resetRemoteVoiceClientForTesting({ ...makeSnap(true), fetchedAt: Date.now() });
      FakeWebSocket.instances.length = 0;
      const busyDeadlineP = startRemoteVoiceSession({
        targetDeviceId: 'pc-rework',
        readyTimeoutMs: 80,
        fetchTicket: async () => ({ ticket: 't-busy-deadline' }),
        onResult: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(10);
      const wsBusyDeadline = FakeWebSocket.instances[0]!;
      wsBusyDeadline.emitOpen();
      const busyStartFrame = JSON.parse(wsBusyDeadline.sent[0]!) as { sessionId: string };
      wsBusyDeadline.emitMessage({ type: 'voice.session.error', sessionId: busyStartFrame.sessionId, code: 'provider_busy' });
      // Deadline expires at 80ms while client is sleeping on 250ms busy retry backoff
      await vi.advanceTimersByTimeAsync(80);
      await expect(busyDeadlineP).resolves.toMatchObject({ ok: false, cancelled: false, reason: 'provider_busy' });
      expect(isPrimaryRemoteProviderInCooldown()).toBe(false);
      expect(hasOnlinePrimaryRemoteProvider()).toBe(true);
      await expect(resolveRemoteVoiceRoute()).resolves.toMatchObject({ route: 'remote', targetDeviceId: 'pc-rework' });

      // 2. Ticket rejections with ApiError(409 auth_identity_changed), 401/403, AbortError, and Error('cancelled') never trip offline cooldown;
      //    real server/network unavailability (503 / TypeError) still trips cooldown.
      const nonOfflineTicketRejections: unknown[] = [
        new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED),
        new ApiError(409, JSON.stringify({ error: AUTH_IDENTITY_ERRORS.CHANGED })),
        new ApiError(401, 'unauthorized'),
        new ApiError(403, 'forbidden'),
        new DOMException('This operation was aborted', 'AbortError'),
        new Error('cancelled'),
      ];
      for (const err of nonOfflineTicketRejections) {
        resetRemoteVoiceClientForTesting({ ...makeSnap(true), fetchedAt: Date.now() });
        apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(err);
        const r = await startRemoteVoiceSession({
          targetDeviceId: 'pc-rework',
          onResult: vi.fn(),
        });
        expect(r.ok).toBe(false);
        expect(isPrimaryRemoteProviderInCooldown()).toBe(false);
        expect(hasOnlinePrimaryRemoteProvider()).toBe(true);
      }

      // Server 503 ApiError on ticket DOES trigger offline cooldown
      resetRemoteVoiceClientForTesting({ ...makeSnap(true), fetchedAt: Date.now() });
      apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(new ApiError(503, 'service_unavailable'));
      const serverDownRes = await startRemoteVoiceSession({
        targetDeviceId: 'pc-rework',
        onResult: vi.fn(),
      });
      expect(serverDownRes.ok).toBe(false);
      expect(isPrimaryRemoteProviderInCooldown()).toBe(true);

      // 3. Browser without Web Speech (no Capacitor, no SpeechRecognition): keeps entry usable during & right after 20s cooldown and recovers remote WS!
      vi.stubGlobal('Capacitor', { isNativePlatform: () => false, getPlatform: () => 'web', isPluginAvailable: () => false });
      vi.stubGlobal('SpeechRecognition', undefined);
      vi.stubGlobal('webkitSpeechRecognition', undefined);
      resetRemoteVoiceClientForTesting({ ...makeSnap(true), fetchedAt: Date.now() });
      expect(VoiceInput.isAvailable()).toBe(true);

      // Trip offline cooldown on utterance #1
      apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(new Error('provider_offline'));
      await startRemoteVoiceSession({ targetDeviceId: 'pc-rework', onResult: vi.fn() });
      expect(isPrimaryRemoteProviderInCooldown()).toBe(true);
      expect(VoiceInput.isAvailable()).toBe(true);

      // Cooldown expires before any user/browser event; simulate pending/in-flight recovery check so isAvailable() must still expose entry
      let resolveRecoveryRefresh!: (snap: RemoteVoiceProvidersSnapshot) => void;
      apiMocks.fetchRemoteVoiceProviders.mockImplementation(
        () => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveRecoveryRefresh = res; }),
      );
      await vi.advanceTimersByTimeAsync(REMOTE_VOICE_OFFLINE_COOLDOWN_MS + 20);
      expect(isPrimaryRemoteProviderInCooldown()).toBe(false);
      expect(isPrimaryRemoteProviderPendingRecovery()).toBe(true);
      expect(VoiceInput.isAvailable()).toBe(true);

      // First recovery probe returns ready=false (PC came back online LATER than 20s):
      // configured primary MUST preserve recovery eligibility so next real VoiceInput interaction re-verifies and reconnects!
      resolveRecoveryRefresh(makeSnap(false));
      await vi.advanceTimersByTimeAsync(10);
      expect(isPrimaryRemoteProviderPendingRecovery()).toBe(true);
      expect(hasOnlinePrimaryRemoteProvider()).toBe(false);
      expect(VoiceInput.isAvailable()).toBe(true);

      // Next real VoiceInput.startListening() sees server now ready=true -> clears pending recovery, opens remote WS, and succeeds!
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce(makeSnap(true));
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-recovered-entry' });
      const recoveredStartP = VoiceInput.startListening(vi.fn());
      for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i += 1) {
        await vi.advanceTimersByTimeAsync(5);
      }
      expect(isPrimaryRemoteProviderPendingRecovery()).toBe(false);
      expect(hasOnlinePrimaryRemoteProvider()).toBe(true);
      expect(VoiceInput.isAvailable()).toBe(true);
      expect(FakeWebSocket.instances).toHaveLength(1);
      const wsRec = FakeWebSocket.instances[0]!;
      wsRec.emitOpen();
      const sfRec = JSON.parse(wsRec.sent[0]!) as { sessionId: string };
      wsRec.emitMessage({ type: 'voice.session.ready', sessionId: sfRec.sessionId });
      await expect(recoveredStartP).resolves.toBe(true);
      await VoiceInput.stopListening({ abort: true });

      // Clearing primaryDeviceId (user unsets / server returns null) clears recovery eligibility so entry hides when unconfigured
      apiMocks.fetchRemoteVoiceWsTicket.mockRejectedValueOnce(new Error('provider_offline'));
      await startRemoteVoiceSession({ targetDeviceId: 'pc-rework', onResult: vi.fn() });
      expect(isPrimaryRemoteProviderInCooldown()).toBe(true);
      await selectPrimaryRemoteVoiceProvider(null);
      expect(isPrimaryRemoteProviderInCooldown()).toBe(false);
      expect(isPrimaryRemoteProviderPendingRecovery()).toBe(false);
      expect(VoiceInput.isAvailable()).toBe(false);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      setLocalPcAppRemoteDeviceIdForTesting(null);
      resetRemoteVoiceClientForTesting();
    }
  });

  it('persists primary voice provider strictly per device scoped by identity and never lets server overwrite local choices', async () => {
    localStorage.clear();
    try {
      // 1. Mobile/browser with no local record migrates server primaryDeviceId ONCE (ignoring self localPcDeviceId).
      syncRemoteVoiceClientIdentity('https://srv.example\0user-A');
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
        primaryDeviceId: 'dev-official',
        canManageServerSharing: false,
        providers: [],
      });
      await refreshRemoteVoiceProviders();
      expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-official');

      // 2. Switching back to local (null) persists ONLY locally and NEVER calls PUT /api/voice/primary-provider.
      await selectPrimaryRemoteVoiceProvider(null);
      expect(apiMocks.savePrimaryRemoteVoiceProvider).not.toHaveBeenCalled();
      expect(getRemoteVoiceState().primaryDeviceId).toBeNull();

      // 3. Subsequent refresh returning server primaryDeviceId='dev-official' MUST NOT overwrite explicit local null!
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
        primaryDeviceId: 'dev-official',
        canManageServerSharing: false,
        providers: [],
      });
      await refreshRemoteVoiceProviders();
      expect(getRemoteVoiceState().primaryDeviceId).toBeNull();

      // 4. Account switch isolates preferences strictly per identityKey.
      syncRemoteVoiceClientIdentity('https://srv.example\0user-B');
      expect(getRemoteVoiceState().primaryDeviceId).toBeNull();
      await selectPrimaryRemoteVoiceProvider('dev-b-only');
      syncRemoteVoiceClientIdentity('https://srv.example\0user-A');
      expect(getRemoteVoiceState().primaryDeviceId).toBeNull();
      syncRemoteVoiceClientIdentity('https://srv.example\0user-B');
      expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-b-only');

      // 5. PC App desktop ALWAYS defaults to null and NEVER inherits server primaryDeviceId when localStorage is empty.
      localStorage.clear();
      resetRemoteVoiceClientForTesting();
      vi.stubGlobal('__IMCODES_PC_APP__', { isElectron: true, platform: 'darwin', voice: {} });
      syncRemoteVoiceClientIdentity('https://srv.example\0user-C');
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
        primaryDeviceId: 'dev-from-phone',
        canManageServerSharing: false,
        providers: [],
      });
      await refreshRemoteVoiceProviders();
      expect(getRemoteVoiceState().primaryDeviceId).toBeNull();

      // 6. localStorage throwing SecurityError degrades gracefully to in-memory per-identity storage.
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
      const origGet = Storage.prototype.getItem;
      const origSet = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new DOMException('Blocked', 'SecurityError');
      });
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('Blocked', 'SecurityError');
      });
      try {
        syncRemoteVoiceClientIdentity('https://srv.example\0user-priv');
        await selectPrimaryRemoteVoiceProvider('dev-mem');
        expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-mem');
        apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
          primaryDeviceId: 'dev-other',
          canManageServerSharing: false,
          providers: [],
        });
        await refreshRemoteVoiceProviders();
        expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-mem');
      } finally {
        Storage.prototype.getItem = origGet;
        Storage.prototype.setItem = origSet;
      }
    } finally {
      vi.unstubAllGlobals();
      localStorage.clear();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('does not hijack desktop or clamshell MacBook USB mics to the built-in mic and honors PC App input device selection', async () => {
    const desktopInputs: Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>> = [
      { kind: 'audioinput', deviceId: 'macbook-builtin', label: 'MacBook Pro Microphone' },
      { kind: 'audioinput', deviceId: 'lg-usb', label: 'LG UltraFine Display Audio' },
    ];

    // 1. matchPcAppMicDeviceId: 'auto' returns undefined (OS default); explicit USB mic matches exact/partial label.
    const pcDevices = [
      { uid: 'uid-builtin', name: 'MacBook Pro Microphone' },
      { uid: 'uid-lg', name: 'LG UltraFine Display Audio' },
    ];
    expect(matchPcAppMicDeviceId('auto', pcDevices, desktopInputs)).toBeUndefined();
    expect(matchPcAppMicDeviceId('uid-lg', pcDevices, desktopInputs)).toBe('lg-usb');
    expect(
      matchPcAppMicDeviceId(
        'uid-lg',
        pcDevices,
        [{ kind: 'audioinput', deviceId: 'lg-partial', label: 'LG UltraFine Display Audio (USB)' }],
      ),
    ).toBe('lg-partial');
    expect(matchPcAppMicDeviceId('uid-missing', pcDevices, desktopInputs)).toBeUndefined();
    expect(
      matchPcAppMicDeviceId(
        'uid-lg',
        pcDevices,
        [
          { kind: 'audioinput', deviceId: 'default', label: 'Default - LG UltraFine Display Audio' },
          { kind: 'audioinput', deviceId: 'communications', label: 'Communications - LG UltraFine Display Audio' },
        ],
      ),
    ).toBeUndefined();
    expect(
      resolvePcAppPhysicalFallbackDeviceId(
        'lg-usb',
        'uid-lg',
        [
          { uid: 'uid-lg', name: 'LG UltraFine Display Audio', transport: 'usb', isPhysical: true },
          { uid: 'uid-builtin', name: 'MacBook Pro Microphone', transport: 'builtin', isPhysical: true, clamshellClosed: true },
          { uid: 'uid-iphone', name: 'KOCA iPhone 16 Microphone', transport: 'continuity', isPhysical: false },
        ],
        [
          { kind: 'audioinput', deviceId: 'lg-usb', label: 'LG UltraFine Display Audio' },
          { kind: 'audioinput', deviceId: 'builtin-mic', label: 'MacBook Pro Microphone' },
          { kind: 'audioinput', deviceId: 'iphone-cc', label: 'KOCA iPhone 16 Microphone' },
        ],
      ),
    ).toBeUndefined();

    // 2. USB mics are no longer classified as Bluetooth headsets by selectPreferredBuiltInMicDeviceId.
    expect(
      selectPreferredBuiltInMicDeviceId([
        { kind: 'audioinput', deviceId: 'lg-usb', label: 'LG UltraFine Display Audio (USB)' },
        { kind: 'audioinput', deviceId: 'bt-1', label: 'AirPods Pro Hands-Free' },
      ]),
    ).toBe('lg-usb');

    // 3. Desktop browser leaves constraints unconstrained (uses OS default input, never forces built-in mic).
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: vi.fn(async () => desktopInputs),
    });
    try {
      vi.stubGlobal('__IMCODES_PC_APP__', undefined);
      await probeRemoteMicPermission();
      const capturedDesktop = await acquireRemoteMicStream(navigator.mediaDevices, null);
      expect(capturedDesktop).toBeTruthy();
      expect((fake.getUserMedia.mock.calls.at(-1)?.[0] as MediaStreamConstraints).audio).not.toHaveProperty('deviceId');

      // 4. PC App with explicit USB selection uses that USB deviceId; switching to 'auto' clears it via invalidateRemoteMicDeviceCache.
      let currentSelectedUid = 'uid-lg';
      vi.stubGlobal('__IMCODES_PC_APP__', {
        isElectron: true,
        platform: 'darwin',
        voice: {
          getInputDevice: vi.fn(async () => currentSelectedUid),
          getInputDevices: vi.fn(async () => pcDevices),
        },
      });
      invalidateRemoteMicDeviceCache();
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({
        primaryDeviceId: null,
        canManageServerSharing: false,
        providers: [],
      });
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-clamshell-1' });
      const sess1 = await startRemoteVoiceSession({ targetDeviceId: 'dev-official', readyTimeoutMs: 150, onResult: vi.fn() });
      const audioConstraint1 = (fake.getUserMedia.mock.calls.at(-1)?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints;
      expect(audioConstraint1.deviceId).toEqual({ exact: 'lg-usb' });
      expect(sess1).toBeTruthy();

      currentSelectedUid = 'auto';
      invalidateRemoteMicDeviceCache();
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-clamshell-2' });
      const sess2 = await startRemoteVoiceSession({ targetDeviceId: 'dev-official', readyTimeoutMs: 150, onResult: vi.fn() });
      const audioConstraint2 = (fake.getUserMedia.mock.calls.at(-1)?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints;
      expect(audioConstraint2.deviceId).toBeUndefined();
      expect(sess2).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('keeps in-memory device choice authoritative when only localStorage.setItem throws QuotaExceededError', async () => {
    localStorage.clear();
    resetRemoteVoiceClientForTesting();
    const idA = 'https://srv.example\0quota-user-A';
    const idB = 'https://srv.example\0quota-user-B';
    const storageKeyA = 'imcodes_remote_voice_primary_v1:https://srv.example\0quota-user-A';
    const storageKeyB = 'imcodes_remote_voice_primary_v1:https://srv.example\0quota-user-B';
    // Seed readable old record for A, and leave B completely empty (readable).
    localStorage.setItem(storageKeyA, JSON.stringify('dev-old-disk'));
    const origSet = Storage.prototype.setItem;
    let shouldThrow = true;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (shouldThrow && (k === storageKeyA || k === storageKeyB)) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return origSet.call(this, k, v);
    });
    try {
      // (a) Readable old record in localStorage + write-only QuotaExceededError
      syncRemoteVoiceClientIdentity(idA);
      expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-old-disk');
      await selectPrimaryRemoteVoiceProvider('dev-new-mem');
      expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-new-mem');
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
        primaryDeviceId: 'dev-server-other',
        canManageServerSharing: false,
        providers: [],
      });
      await refreshRemoteVoiceProviders();
      expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-new-mem');

      // (b) Readable EMPTY localStorage + write-only QuotaExceededError
      syncRemoteVoiceClientIdentity(idB);
      expect(getRemoteVoiceState().primaryDeviceId).toBeNull();
      await selectPrimaryRemoteVoiceProvider(null);
      apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
        primaryDeviceId: 'dev-server-override',
        canManageServerSharing: false,
        providers: [],
      });
      await refreshRemoteVoiceProviders();
      expect(getRemoteVoiceState().primaryDeviceId).toBeNull();

      // Switching away and back keeps A's in-memory override intact.
      syncRemoteVoiceClientIdentity(idA);
      expect(getRemoteVoiceState().primaryDeviceId).toBe('dev-new-mem');

      // Switching back to a working setItem clears the override and persists to localStorage.
      shouldThrow = false;
      await selectPrimaryRemoteVoiceProvider('dev-persisted');
      expect(JSON.parse(localStorage.getItem(storageKeyA)!)).toBe('dev-persisted');
    } finally {
      Storage.prototype.setItem = origSet;
      localStorage.clear();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('resolves PC App selected USB mic before first getUserMedia during primeRemoteVoiceCapture and waits for pending setInputDevice writes', async () => {
    const desktopInputs: Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>> = [
      { kind: 'audioinput', deviceId: 'macbook-builtin', label: 'MacBook Pro Microphone' },
      { kind: 'audioinput', deviceId: 'lg-usb', label: 'LG UltraFine Display Audio' },
    ];
    const pcDevices = [
      { uid: 'uid-builtin', name: 'MacBook Pro Microphone' },
      { uid: 'uid-lg', name: 'LG UltraFine Display Audio' },
    ];
    let currentUid = 'uid-builtin';
    const getInputDeviceMock = vi.fn(async () => currentUid);
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: vi.fn(async () => desktopInputs),
    });
    vi.stubGlobal('__IMCODES_PC_APP__', {
      isElectron: true,
      platform: 'darwin',
      voice: {
        getInputDevice: getInputDeviceMock,
        getInputDevices: vi.fn(async () => pcDevices),
      },
    });
    try {
      await probeRemoteMicPermission();
      invalidateRemoteMicDeviceCache();

      // 1. Cold cache + deferred native setInputDevice write: prime must wait for the write before calling getInputDevice / getUserMedia.
      let releaseWrite!: () => void;
      const pendingWrite = new Promise<void>((res) => {
        releaseWrite = () => {
          currentUid = 'uid-lg';
          res();
        };
      });
      invalidateRemoteMicDeviceCache(pendingWrite);
      getInputDeviceMock.mockClear();
      const primeToken = Symbol('pc-prime-usb');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: primeToken })).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(getInputDeviceMock).not.toHaveBeenCalled();
      expect(fake.getUserMedia).not.toHaveBeenCalled();

      releaseWrite();
      await vi.waitFor(() => expect(fake.getUserMedia).toHaveBeenCalledTimes(1));
      expect(getInputDeviceMock).toHaveBeenCalledTimes(1);
      const primedAudio = (fake.getUserMedia.mock.calls[0]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints;
      expect(primedAudio.deviceId).toEqual({ exact: 'lg-usb' });

      // 2. Adopting the primed capture keeps the same USB track without issuing a second getUserMedia.
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-prime-adopt' });
      const sess = await startRemoteVoiceSession({
        targetDeviceId: 'dev-official', readyTimeoutMs: 150,
        primeOwnerToken: primeToken,
        onResult: vi.fn(),
      });
      expect(sess).toBeTruthy();
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1);

      // 3. Invalidating while an un-adopted prime exists cancels the stale prime so the next session re-acquires cleanly.
      const staleToken = Symbol('pc-prime-stale');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: staleToken })).toBe(true);
      await vi.waitFor(() => expect(fake.getUserMedia).toHaveBeenCalledTimes(2));
      currentUid = 'auto';
      invalidateRemoteMicDeviceCache();
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-after-inv' });
      const sessAfter = await startRemoteVoiceSession({
        targetDeviceId: 'dev-official', readyTimeoutMs: 150,
        primeOwnerToken: staleToken,
        onResult: vi.fn(),
      });
      expect(sessAfter).toBeTruthy();
      expect(fake.getUserMedia).toHaveBeenCalledTimes(3);
      const afterAudio = (fake.getUserMedia.mock.calls[2]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints;
      expect(afterAudio.deviceId).toBeUndefined();
    } finally {
      cancelRemoteVoiceCapturePrime();
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('detects native-menu input device changes without invalidateRemoteMicDeviceCache before next PC App prime and session adoption', async () => {
    const desktopInputs: Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>> = [
      { kind: 'audioinput', deviceId: 'macbook-builtin', label: 'MacBook Pro Microphone' },
      { kind: 'audioinput', deviceId: 'lg-usb', label: 'LG UltraFine Display Audio' },
    ];
    const pcDevices = [
      { uid: 'uid-builtin', name: 'MacBook Pro Microphone' },
      { uid: 'uid-lg', name: 'LG UltraFine Display Audio' },
    ];
    let currentUid = 'uid-builtin';
    const getInputDeviceMock = vi.fn(async () => currentUid);
    const enumerateDevicesMock = vi.fn(async () => desktopInputs);
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: enumerateDevicesMock,
    });
    vi.stubGlobal('__IMCODES_PC_APP__', {
      isElectron: true,
      platform: 'darwin',
      voice: {
        getInputDevice: getInputDeviceMock,
        getInputDevices: vi.fn(async () => pcDevices),
      },
    });
    try {
      // 1. Warm cache with built-in mic via probeRemoteMicPermission().
      await probeRemoteMicPermission();
      expect(getInputDeviceMock).toHaveBeenCalledTimes(1);
      expect(enumerateDevicesMock).toHaveBeenCalledTimes(1);

      // 2. Simulate native tray/menu switching directly to LG USB mic (no invalidateRemoteMicDeviceCache call!).
      currentUid = 'uid-lg';
      const tokenUsb = Symbol('pc-prime-native-menu-usb');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenUsb })).toBe(true);
      await vi.waitFor(() => expect(fake.getUserMedia).toHaveBeenCalledTimes(1));
      expect(getInputDeviceMock).toHaveBeenCalledTimes(2);
      expect(enumerateDevicesMock).toHaveBeenCalledTimes(2);
      const firstAudio = (fake.getUserMedia.mock.calls[0]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints;
      expect(firstAudio.deviceId).toEqual({ exact: 'lg-usb' });

      // 3. Session adoption reuses the USB track with zero extra getUserMedia calls.
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-native-menu-adopt' });
      const sess = await startRemoteVoiceSession({
        targetDeviceId: 'dev-official', readyTimeoutMs: 150,
        primeOwnerToken: tokenUsb,
        onResult: vi.fn(),
      });
      expect(sess).toBeTruthy();
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1);

      // 4. Subsequent capture with UNCHANGED UID reuses the cached browser mapping (no extra enumerateDevices).
      const tokenReuse = Symbol('pc-prime-reuse-usb');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenReuse })).toBe(true);
      await vi.waitFor(() => expect(fake.getUserMedia).toHaveBeenCalledTimes(2));
      expect(getInputDeviceMock).toHaveBeenCalledTimes(3);
      expect(enumerateDevicesMock).toHaveBeenCalledTimes(2);
      const secondAudio = (fake.getUserMedia.mock.calls[1]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints;
      expect(secondAudio.deviceId).toEqual({ exact: 'lg-usb' });
    } finally {
      cancelRemoteVoiceCapturePrime();
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('bounds slow enumerateDevices on live PC App prime and direct capture paths while letting background resolution populate cache', async () => {
    vi.useFakeTimers();
    const desktopInputs: Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>> = [
      { kind: 'audioinput', deviceId: 'lg-usb', label: 'LG UltraFine Display Audio' },
    ];
    const pcDevices = [{ uid: 'uid-lg', name: 'LG UltraFine Display Audio' }];
    const enumerateResolvers: Array<(list: Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>>) => void> = [];
    const enumerateDevicesMock = vi.fn(() => new Promise<Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>>>((resolve) => {
      enumerateResolvers.push(resolve);
    }));
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: enumerateDevicesMock,
    });
    vi.stubGlobal('__IMCODES_PC_APP__', {
      isElectron: true,
      platform: 'darwin',
      voice: {
        getInputDevice: vi.fn(async () => 'uid-lg'),
        getInputDevices: vi.fn(async () => pcDevices),
      },
    });
    try {
      // 1. Prime path: enumerateDevices hangs for >400ms on explicit uid-lg -> fails cleanly after bounded timeout (NEVER opens OS default!).
      const onPrimeErr = vi.fn();
      const token = Symbol('pc-slow-enum-prime');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: token, onError: onPrimeErr })).toBe(true);
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_RESOLVE_TIMEOUT_MS - 10);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);

      await vi.advanceTimersByTimeAsync(REMOTE_MIC_RESOLVE_TIMEOUT_MS + 30);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      expect(onPrimeErr).toHaveBeenCalledTimes(1);
      expect(String(onPrimeErr.mock.calls[0]?.[0] ?? '')).toContain('mic_unavailable:uid-lg');
      cancelRemoteVoiceCapturePrime(token);

      // 2. Direct fallback path (no prime): also fails cleanly after bounded timeout without opening OS default.
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-slow-enum-direct' });
      const sessPromise = startRemoteVoiceSession({
        targetDeviceId: 'dev-official',
        onResult: vi.fn(),
        readyTimeoutMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_RESOLVE_TIMEOUT_MS * 2 + 40);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      const directRes = await sessPromise;
      expect(directRes).toMatchObject({ ok: false, reason: 'mic_unavailable:uid-lg' });

      // 3. Background enumerateDevices finally resolves and populates cache; next utterance uses exact resolved device immediately.
      for (const resolve of enumerateResolvers) resolve(desktopInputs);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10);

      const tokenCached = Symbol('pc-slow-enum-cached');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenCached })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1);
      const cachedAudio = (fake.getUserMedia.mock.calls[0]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints;
      expect(cachedAudio.deviceId).toEqual({ exact: 'lg-usb' });
    } finally {
      cancelRemoteVoiceCapturePrime();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('falls back from dead specific PC App deviceId only to another healthy local physical PC App device, never unconstrained or Continuity/AirPlay/Virtual, and retries explicit device on fresh start', async () => {
    vi.useFakeTimers();
    const desktopInputs: Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>> = [
      { kind: 'audioinput', deviceId: 'lg-usb', label: 'LG UltraFine Display Audio' },
      { kind: 'audioinput', deviceId: 'iphone-cc', label: 'KOCA iPhone 16 Microphone' },
      { kind: 'audioinput', deviceId: 'airplay-mic', label: 'Living Room AirPlay Mic' },
      { kind: 'audioinput', deviceId: 'virtual-mic', label: 'OrayVirtualAudioDevice' },
      { kind: 'audioinput', deviceId: 'builtin-mic', label: 'MacBook Pro Microphone' },
    ];
    let pcDevices = [
      { uid: 'uid-lg', name: 'LG UltraFine Display Audio', transport: 'usb', isDefault: false, isPhysical: true },
      { uid: 'uid-iphone', name: 'KOCA iPhone 16 Microphone', transport: 'continuity', isDefault: true, isPhysical: false },
      { uid: 'uid-airplay', name: 'Living Room AirPlay Mic', transport: 'airplay', isDefault: false, isPhysical: false },
      { uid: 'uid-virtual', name: 'OrayVirtualAudioDevice', transport: 'virtual', isDefault: false, isPhysical: false },
      { uid: 'uid-builtin', name: 'MacBook Pro Microphone', transport: 'builtin', isDefault: false, isPhysical: true },
    ];

    interface MockTrack {
      readyState: 'live' | 'ended';
      stop: ReturnType<typeof vi.fn>;
      listeners: Map<string, Set<() => void>>;
      addEventListener: (ev: string, fn: () => void) => void;
      removeEventListener: (ev: string, fn: () => void) => void;
      emitEnded: () => void;
    }
    const createMockStream = () => {
      const listeners = new Map<string, Set<() => void>>();
      const track: MockTrack = {
        readyState: 'live',
        stop: vi.fn(),
        listeners,
        addEventListener: (ev, fn) => {
          let set = listeners.get(ev);
          if (!set) { set = new Set(); listeners.set(ev, set); }
          set.add(fn);
        },
        removeEventListener: (ev, fn) => {
          listeners.get(ev)?.delete(fn);
        },
        emitEnded: () => {
          track.readyState = 'ended';
          for (const fn of [...(listeners.get('ended') ?? [])]) fn();
        },
      };
      return {
        track,
        stream: {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        } as unknown as MediaStream,
      };
    };

    const createdStreams: Array<ReturnType<typeof createMockStream>> = [];
    const processors: Array<{ cb: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null }> = [];
    const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => {
      const entry = createMockStream();
      createdStreams.push(entry);
      return entry.stream;
    });
    class FakeAudioContext {
      sampleRate = 16_000;
      state = 'running';
      destination = {};
      close = vi.fn(async () => {});
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => {
        const rec: { cb: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null } = { cb: null };
        processors.push(rec);
        return {
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onaudioprocess(fn: typeof rec.cb) { rec.cb = fn; },
          get onaudioprocess() { return rec.cb; },
        };
      };
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
    }
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia,
        enumerateDevices: vi.fn(async () => desktopInputs),
      },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      maxTouchPoints: 0,
      language: 'en-US',
      languages: ['en-US'],
    });
    const openSessionReady = async (opts: Parameters<typeof startRemoteVoiceSession>[0]) => {
      let handle: ActiveRemoteVoiceSessionHandle | null = null;
      const donePromise = startRemoteVoiceSession({
        ...opts,
        onSessionCreated: (h) => { handle = h; },
      });
      await vi.advanceTimersByTimeAsync(20);
      const ws = FakeWebSocket.instances.at(-1);
      if (ws) {
        ws.emitOpen();
        const startFrame = ws.sent.map((m) => JSON.parse(m)).find((f) => f.type === 'voice.session.start');
        if (startFrame) ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
      }
      await vi.advanceTimersByTimeAsync(10);
      return {
        handle: handle!,
        donePromise,
      };
    };
    const abortSession = async (sess: { handle: ActiveRemoteVoiceSessionHandle; donePromise: Promise<unknown> }) => {
      const p = sess.handle.stop(true);
      await vi.advanceTimersByTimeAsync(20);
      await p;
      await sess.donePromise;
    };
    vi.stubGlobal('__IMCODES_PC_APP__', {
      isElectron: true,
      platform: 'darwin',
      voice: {
        getInputDevice: vi.fn(async () => 'uid-lg'),
        getInputDevices: vi.fn(async () => pcDevices),
      },
    });
    try {
      // Case 1: Adopted prime on dead lg-usb delivers 0 callbacks -> falls back ONLY to healthy local physical builtin-mic (never Continuity/AirPlay/Virtual or unconstrained).
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-dead-usb-adopt' });
      const onLevel = vi.fn();
      const token1 = Symbol('dead-usb-adopt');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: token1, onLevel })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expect(((getUserMedia.mock.calls[0]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'lg-usb' });

      const sess1 = await openSessionReady({
        targetDeviceId: 'dev-official',
        primeOwnerToken: token1,
        onLevel,
        onResult: vi.fn(),
      });
      expect(sess1.handle).toBeTruthy();

      await vi.advanceTimersByTimeAsync(REMOTE_MIC_STARTUP_WATCHDOG_MS + 10);
      expect(createdStreams[0]!.track.stop).toHaveBeenCalledTimes(1);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      const fallbackAudio1 = (getUserMedia.mock.calls[1]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints;
      expect(fallbackAudio1.deviceId).toEqual({ exact: 'builtin-mic' });

      // Fallback physical mic delivers audio straight into the SAME adopted session sink.
      processors[1]!.cb?.({ inputBuffer: { getChannelData: () => new Float32Array(256).fill(0.25) } });
      expect(onLevel).toHaveBeenCalled();
      await abortSession(sess1);

      // Fresh manual start with explicit uid-lg STILL retries lg-usb (never skipped by _unhealthyMicDeviceUntil).
      const tokenRetry = Symbol('explicit-retry');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenRetry })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(3);
      expect(((getUserMedia.mock.calls[2]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'lg-usb' });
      cancelRemoteVoiceCapturePrime(tokenRetry);

      // Case 2: After cache invalidation, direct capture falls back to healthy local physical builtin-mic on track 'ended'.
      invalidateRemoteMicDeviceCache();
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-dead-usb-ended' });
      const onLevel2 = vi.fn();
      const sess2 = await openSessionReady({
        targetDeviceId: 'dev-official',
        onLevel: onLevel2,
        onResult: vi.fn(),
      });
      expect(sess2.handle).toBeTruthy();
      expect(getUserMedia).toHaveBeenCalledTimes(4);
      expect(((getUserMedia.mock.calls[3]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'lg-usb' });

      createdStreams[3]!.track.emitEnded();
      await vi.advanceTimersByTimeAsync(10);
      expect(createdStreams[3]!.track.stop).toHaveBeenCalledTimes(1);
      expect(getUserMedia).toHaveBeenCalledTimes(5);
      expect(((getUserMedia.mock.calls[4]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'builtin-mic' });
      processors[4]!.cb?.({ inputBuffer: { getChannelData: () => new Float32Array(256).fill(0.25) } });
      expect(onLevel2).toHaveBeenCalled();
      await abortSession(sess2);

      // Case 3: Healthy specific deviceId delivering callback cancels watchdog (no fallback past watchdog).
      invalidateRemoteMicDeviceCache();
      const tokenHealthy = Symbol('healthy-usb');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenHealthy })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(6);
      processors[5]!.cb?.({ inputBuffer: { getChannelData: () => new Float32Array(256).fill(0.2) } });
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_STARTUP_WATCHDOG_MS + 500);
      expect(getUserMedia).toHaveBeenCalledTimes(6);
      expect(createdStreams[5]!.track.stop).toHaveBeenCalledTimes(0);
      cancelRemoteVoiceCapturePrime(tokenHealthy);

      // Case 4: Cancel mid-fallback while physical fallback getUserMedia is in flight stops late-resolved track cleanly.
      invalidateRemoteMicDeviceCache();
      let resolveLateFallback!: (stream: MediaStream) => void;
      const lateFallbackEntry = createMockStream();
      const tokenCancelMid = Symbol('cancel-mid-fallback');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenCancelMid })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(7);

      getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>((resolve) => {
        resolveLateFallback = resolve;
      }));
      createdStreams[6]!.track.emitEnded();
      await vi.advanceTimersByTimeAsync(5);
      expect(getUserMedia).toHaveBeenCalledTimes(8);
      cancelRemoteVoiceCapturePrime(tokenCancelMid);
      resolveLateFallback(lateFallbackEntry.stream);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10);
      expect(lateFallbackEntry.track.stop).toHaveBeenCalledTimes(1);

      // Case 5: Adopt prime WHILE physical fallback getUserMedia is in flight -> healthy stream attaches to session; failure reports cleanly without unconstrained retry.
      invalidateRemoteMicDeviceCache();
      let resolveMidAdoptFallback!: (stream: MediaStream) => void;
      const midAdoptEntry = createMockStream();
      const onMidAdoptLevel = vi.fn();
      const tokenMidAdopt = Symbol('adopt-mid-fallback');
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-mid-adopt-ok' });
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenMidAdopt, onLevel: onMidAdoptLevel })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(9);

      getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>((resolve) => {
        resolveMidAdoptFallback = resolve;
      }));
      createdStreams.at(-1)!.track.emitEnded();
      await vi.advanceTimersByTimeAsync(5);
      expect(getUserMedia).toHaveBeenCalledTimes(10);

      const midSess = await openSessionReady({
        targetDeviceId: 'dev-official',
        primeOwnerToken: tokenMidAdopt,
        onLevel: onMidAdoptLevel,
        onResult: vi.fn(),
      });
      resolveMidAdoptFallback(midAdoptEntry.stream);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10);
      expect(midAdoptEntry.track.stop).toHaveBeenCalledTimes(0);
      processors.at(-1)?.cb?.({ inputBuffer: { getChannelData: () => new Float32Array(256).fill(0.3) } });
      expect(onMidAdoptLevel).toHaveBeenCalled();
      await abortSession(midSess);

      invalidateRemoteMicDeviceCache();
      let rejectMidAdoptFallback!: (err: Error) => void;
      const onMidAdoptFallback = vi.fn();
      const onMidAdoptError = vi.fn();
      const tokenMidFail = Symbol('adopt-mid-fallback-fail');
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-mid-adopt-fail' });
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenMidFail })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(11);

      getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>((_resolve, reject) => {
        rejectMidAdoptFallback = reject;
      }));
      createdStreams.at(-1)!.track.emitEnded();
      await vi.advanceTimersByTimeAsync(5);
      expect(getUserMedia).toHaveBeenCalledTimes(12);

      const midFailSess = await openSessionReady({
        targetDeviceId: 'dev-official',
        primeOwnerToken: tokenMidFail,
        onFallback: onMidAdoptFallback,
        onError: onMidAdoptError,
        onResult: vi.fn(),
      });
      rejectMidAdoptFallback(new Error('physical fallback unavailable'));
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(20);
      // MUST NOT retry with unconstrained { audio: true }!
      expect(getUserMedia).toHaveBeenCalledTimes(12);
      expect(onMidAdoptFallback.mock.calls.length + onMidAdoptError.mock.calls.length).toBeGreaterThan(0);
      await abortSession(midFailSess);

      // Case 6: No healthy local physical fallback (only Continuity / AirPlay / Virtual remain) -> NO second getUserMedia call, clean mic_stalled error.
      pcDevices = [
        { uid: 'uid-lg', name: 'LG UltraFine Display Audio', transport: 'usb', isDefault: false, isPhysical: true },
        { uid: 'uid-iphone', name: 'KOCA iPhone 16 Microphone', transport: 'continuity', isDefault: true, isPhysical: false },
        { uid: 'uid-airplay', name: 'Living Room AirPlay Mic', transport: 'airplay', isDefault: false, isPhysical: false },
        { uid: 'uid-virtual', name: 'OrayVirtualAudioDevice', transport: 'virtual', isDefault: false, isPhysical: false },
      ];
      invalidateRemoteMicDeviceCache();
      const onNoFallbackErr = vi.fn();
      const tokenNoFallback = Symbol('no-physical-fallback');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenNoFallback, onError: onNoFallbackErr })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(13);
      createdStreams.at(-1)!.track.emitEnded();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(20);
      expect(getUserMedia).toHaveBeenCalledTimes(13);
      expect(onNoFallbackErr).toHaveBeenCalledTimes(1);
      expect(String(onNoFallbackErr.mock.calls[0]?.[0] ?? '')).toContain('mic_stalled:uid-lg');

      // Case 7 (Round 2 P0 #2): Fallback device ALSO stalls (0 callbacks) -> bounded watchdog emits mic_stalled:builtin-mic.
      pcDevices = [
        { uid: 'uid-lg', name: 'LG UltraFine Display Audio', transport: 'usb', isDefault: false, isPhysical: true },
        { uid: 'uid-builtin', name: 'MacBook Pro Microphone', transport: 'builtin', isDefault: false, isPhysical: true },
      ];
      invalidateRemoteMicDeviceCache();
      const onFallbackStallErr = vi.fn();
      const tokenFallbackStall = Symbol('fallback-also-stalls');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenFallbackStall, onError: onFallbackStallErr })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(14);
      createdStreams.at(-1)!.track.emitEnded();
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(15);
      expect(((getUserMedia.mock.calls[14]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'builtin-mic' });
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_STARTUP_WATCHDOG_MS + 10);
      expect(getUserMedia).toHaveBeenCalledTimes(15);
      expect(onFallbackStallErr).toHaveBeenCalledTimes(1);
      expect(String(onFallbackStallErr.mock.calls[0]?.[0] ?? '')).toContain('mic_stalled:builtin-mic');

      // Case 8 (Round 2 P0 #2): Cancel while fallback enumerateDevices() is pending -> late resolution triggers ZERO getUserMedia calls.
      invalidateRemoteMicDeviceCache();
      const enumMock = navigator.mediaDevices.enumerateDevices as ReturnType<typeof vi.fn>;
      let resolvePendingFallbackEnum!: (list: typeof desktopInputs) => void;
      enumMock.mockImplementationOnce(async () => desktopInputs);
      enumMock.mockImplementationOnce(() => new Promise((resolve) => {
        resolvePendingFallbackEnum = resolve;
      }));
      const tokenCancelEnum = Symbol('cancel-mid-fallback-enum');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tokenCancelEnum })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(16);
      createdStreams.at(-1)!.track.emitEnded();
      await Promise.resolve();
      cancelRemoteVoiceCapturePrime(tokenCancelEnum);
      resolvePendingFallbackEnum(desktopInputs);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(20);
      expect(getUserMedia).toHaveBeenCalledTimes(16);
    } finally {
      cancelRemoteVoiceCapturePrime();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('caches unmatched/disconnected PC App mic UID within bounded TTL and invalidates on devicechange or selection change', async () => {
    vi.useFakeTimers();
    let connectedDevices: Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>> = [
      { kind: 'audioinput', deviceId: 'airpods-bt', label: 'AirPods Pro 3' },
    ];
    let pcDevices = [{ uid: 'uid-airpods', name: 'AirPods Pro 3' }];
    let currentUid = 'uid-unplugged-usb';
    const deviceChangeListeners = new Set<() => void>();
    const enumerateDevicesMock = vi.fn(async () => connectedDevices);
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: enumerateDevicesMock,
    });
    Object.defineProperty(navigator.mediaDevices, 'addEventListener', {
      configurable: true,
      value: (ev: string, fn: () => void) => {
        if (ev === 'devicechange') deviceChangeListeners.add(fn);
      },
    });
    Object.defineProperty(navigator.mediaDevices, 'removeEventListener', {
      configurable: true,
      value: (ev: string, fn: () => void) => {
        if (ev === 'devicechange') deviceChangeListeners.delete(fn);
      },
    });
    vi.stubGlobal('__IMCODES_PC_APP__', {
      isElectron: true,
      platform: 'darwin',
      voice: {
        getInputDevice: vi.fn(async () => currentUid),
        getInputDevices: vi.fn(async () => pcDevices),
      },
    });
    try {
      // 1. First utterance resolves unplugged explicit UID -> NO OS default getUserMedia, fails cleanly with mic_unavailable:uid-unplugged-usb.
      const onErr1 = vi.fn();
      const t1 = Symbol('unmatched-1');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: t1, onError: onErr1 })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(enumerateDevicesMock).toHaveBeenCalledTimes(2);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      expect(String(onErr1.mock.calls[0]?.[0] ?? '')).toContain('mic_unavailable:uid-unplugged-usb');
      cancelRemoteVoiceCapturePrime(t1);

      // 2. Second utterance within TTL reuses cached unmatched result (only fallback check runs, still ZERO OS-default getUserMedia).
      const onErr2 = vi.fn();
      const t2 = Symbol('unmatched-2');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: t2, onError: onErr2 })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      expect(String(onErr2.mock.calls[0]?.[0] ?? '')).toContain('mic_unavailable:uid-unplugged-usb');
      cancelRemoteVoiceCapturePrime(t2);

      // 3. Replugging USB mic and firing devicechange invalidates cached unmatched UID immediately -> exact match!
      connectedDevices = [
        ...connectedDevices,
        { kind: 'audioinput', deviceId: 'lg-usb-replugged', label: 'LG UltraFine Display Audio' },
      ];
      pcDevices = [
        ...pcDevices,
        { uid: 'uid-unplugged-usb', name: 'LG UltraFine Display Audio' },
      ];
      for (const fn of [...deviceChangeListeners]) fn();

      const t3 = Symbol('replugged-after-devicechange');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: t3 })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1);
      expect(((fake.getUserMedia.mock.calls[0]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'lg-usb-replugged' });
      cancelRemoteVoiceCapturePrime(t3);

      // 4. Switching to another missing UID resolves once, then re-resolves after TTL expires.
      currentUid = 'uid-still-missing';
      const enumCallsBeforeT4 = enumerateDevicesMock.mock.calls.length;
      const t4 = Symbol('missing-ttl-1');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: t4 })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(enumerateDevicesMock.mock.calls.length).toBeGreaterThan(enumCallsBeforeT4);
      cancelRemoteVoiceCapturePrime(t4);

      const enumCallsBeforeT5 = enumerateDevicesMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_UNMATCHED_CACHE_TTL_MS + 100);
      const t5 = Symbol('missing-ttl-expired');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: t5 })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(enumerateDevicesMock.mock.calls.length).toBeGreaterThan(enumCallsBeforeT5);
      cancelRemoteVoiceCapturePrime(t5);

      // 5 (Round 2 P0 #2): Late pre-devicechange slow enumerateDevices must NOT overwrite fresh post-devicechange cache.
      currentUid = 'uid-replugged-race';
      let resolveStaleEnum!: (list: Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>>) => void;
      enumerateDevicesMock
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveStaleEnum = resolve;
        }))
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockImplementationOnce(async () => [
          { kind: 'audioinput', deviceId: 'lg-usb-race', label: 'LG UltraFine Display Audio' },
        ]);
      pcDevices = [{ uid: 'uid-replugged-race', name: 'LG UltraFine Display Audio' }];

      const onRaceErr = vi.fn();
      const tRace1 = Symbol('race-stale-start');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tRace1, onError: onRaceErr })).toBe(true);
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_RESOLVE_TIMEOUT_MS * 2 + 40);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1);
      expect(String(onRaceErr.mock.calls[0]?.[0] ?? '')).toContain('mic_unavailable:uid-replugged-race');
      // Active recording stays untouched across devicechange.
      const stopCountBeforeDeviceChange = fake.stopTrack.mock.calls.length;
      for (const fn of [...deviceChangeListeners]) fn();
      expect(fake.stopTrack).toHaveBeenCalledTimes(stopCountBeforeDeviceChange);
      cancelRemoteVoiceCapturePrime(tRace1);

      const tRace2 = Symbol('race-fresh-after-devicechange');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tRace2 })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(2);
      expect(((fake.getUserMedia.mock.calls[1]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'lg-usb-race' });
      cancelRemoteVoiceCapturePrime(tRace2);

      // Release stale pre-devicechange enumerateDevices returning empty list -> must be ignored!
      resolveStaleEnum([]);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10);

      const enumCallsBeforeT3 = enumerateDevicesMock.mock.calls.length;
      const tRace3 = Symbol('race-must-stay-fresh');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tRace3 })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(enumerateDevicesMock.mock.calls.length).toBe(enumCallsBeforeT3);
      expect(((fake.getUserMedia.mock.calls[2]?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'lg-usb-race' });
      cancelRemoteVoiceCapturePrime(tRace3);
    } finally {
      cancelRemoteVoiceCapturePrime();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('retries iOS system initial PCM once after live stop (0 Qwen calls, skipped on abort) and enables macOS PC App system PCM finalize only with supportsSystemPcmFinalize', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const transcribePcm = vi.fn(async () => ({ text: 'SHOULD_NOT_CALL_QWEN' }));
    const platformListeners: Record<string, (ev: any) => void> = {};
    const prevPlatformAddListener = platformBridge.addListener.getMockImplementation();
    const prevStreamingAddListener = streamingBridge.addListener.getMockImplementation();
    const prevTransSys = (streamingBridge as Record<string, unknown>).transcribeSystemPcm;
    const prevTransPcm = (streamingBridge as Record<string, unknown>).transcribePcm;
    try {
      // 1. iOS default 'system': concurrent transcribeSystemPcm fails, post-stop retry succeeds after stop() resolves
      let stopResolved = false;
      let retrySawStopResolved = false;
      const transcribeSystemPcm = vi.fn()
        .mockRejectedValueOnce(new Error('concurrent recognizer busy'))
        .mockImplementationOnce(async () => {
          retrySawStopResolved = stopResolved;
          return { text: '第二句。' };
        });

      localStorage.clear();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'transcribePcm', rtype: 'promise' },
              { name: 'transcribeSystemPcm', rtype: 'promise' },
            ],
          },
        ],
      });
      platformBridge.available.mockResolvedValue({ available: true });
      platformBridge.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      platformBridge.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      platformBridge.start.mockResolvedValue({});
      platformBridge.stop.mockImplementation(async () => {
        stopResolved = true;
        platformListeners.listeningState?.({ status: 'stopped' });
      });
      platformBridge.addListener.mockImplementation(async (eventName: string, cb: (ev: any) => void) => {
        platformListeners[eventName] = cb;
        return { remove: vi.fn() };
      });
      (streamingBridge as Record<string, unknown>).transcribePcm = transcribePcm;
      (streamingBridge as Record<string, unknown>).transcribeSystemPcm = transcribeSystemPcm;

      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-ios-retry' });
      const results: Array<{ text: string; isFinal: boolean }> = [];
      const startP = VoiceInput.startListening((t, f) => results.push({ text: t, isFinal: f }));
      await vi.advanceTimersByTimeAsync(10);
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const s = JSON.parse(ws.sent[0]!) as { sessionId: string };
      ws.emitMessage({ type: 'voice.session.ready', sessionId: s.sessionId });
      expect(await startP).toBe(true);

      ws.emitMessage({ type: 'voice.session.result', sessionId: s.sessionId, text: '第一句。', isFinal: true });
      audio.emitSamples(new Float32Array(1_600).fill(0.25));
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(20);
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      platformListeners.listeningState?.({ status: 'started' });
      platformListeners.partialResults?.({ matches: ['第三句完成'], isFinal: false });
      await VoiceInput.stopListening({ abort: false });
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(2);
      expect(retrySawStopResolved).toBe(true);
      expect(transcribePcm).not.toHaveBeenCalled();
      expect(results[results.length - 1]).toEqual({ text: '第一句。第二句。第三句完成', isFinal: true });

      // 2. Explicit abort MUST NOT trigger post-stop transcribeSystemPcm retry
      transcribeSystemPcm.mockReset().mockRejectedValueOnce(new Error('busy'));
      stopResolved = false;
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-ios-abort' });
      const abortStartP = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(10);
      const wsAbort = FakeWebSocket.instances[0]!;
      wsAbort.emitOpen();
      const sAbort = JSON.parse(wsAbort.sent[0]!) as { sessionId: string };
      wsAbort.emitMessage({ type: 'voice.session.ready', sessionId: sAbort.sessionId });
      expect(await abortStartP).toBe(true);
      audio.emitSamples(new Float32Array(1_600).fill(0.25));
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(20);
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      await VoiceInput.stopListening({ abort: true });
      expect(transcribeSystemPcm).toHaveBeenCalledTimes(1);
      expect(transcribePcm).not.toHaveBeenCalled();

      // 3. macOS PC App 'system' engine: supportsSystemPcmFinalize=true forwards initialPcmBase64 on live handoff
      vi.stubGlobal('Capacitor', undefined);
      const audio2 = setupFakeWebAudio({ sampleRate: 16_000 });
      {
        const pcStart = vi.fn(async () => ({ ok: true }));
        const pcFinalize = vi.fn(async () => ({ ok: true }));
        const pcStop = vi.fn(async () => {});
        const pcListeners = new Set<(ev: any) => void>();
        vi.stubGlobal('__IMCODES_PC_APP__', {
          platform: 'darwin',
          isElectron: true,
          voice: {
            isNativeSpeechSupported: () => true,
            getPermissions: vi.fn(async () => ({ mic: 'granted', speech: 'granted', speechAvailable: true })),
            requestPermissions: vi.fn(async () => ({ mic: 'granted', speech: 'granted', speechAvailable: true })),
            getSpeechModel: vi.fn(async () => 'system'),
            getSpeechModelStatus: vi.fn(async () => ({ selectedModel: 'system', activeBackend: 'system', state: 'ready', mlxSupported: false })),
            supportsPcmFinalize: true,
            supportsSystemPcmFinalize: true,
            finalizePcmListening: pcFinalize,
            startListening: pcStart,
            stopListening: pcStop,
            subscribe: (fn: (ev: any) => void) => {
              pcListeners.add(fn);
              return () => pcListeners.delete(fn);
            },
          },
        });
        FakeWebSocket.instances.length = 0;
        resetRemoteVoiceClientForTesting({
          primaryDeviceId: 'dev-official',
          providers: [{ deviceId: 'dev-official', displayName: 'Official', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: false }],
          fetchedAt: Date.now(),
        });
        apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-pc-sys' });
        const pcResults: Array<{ text: string; isFinal: boolean }> = [];
        const pcStartP = VoiceInput.startListening((t, f) => pcResults.push({ text: t, isFinal: f }));
        await vi.advanceTimersByTimeAsync(10);
        const wsPc = FakeWebSocket.instances[0]!;
        wsPc.emitOpen();
        const sPc = JSON.parse(wsPc.sent[0]!) as { sessionId: string };
        wsPc.emitMessage({ type: 'voice.session.ready', sessionId: sPc.sessionId });
        expect(await pcStartP).toBe(true);
        audio2.emitSamples(new Float32Array(1_600).fill(0.25));
        window.dispatchEvent(new Event('offline'));
        await vi.advanceTimersByTimeAsync(20);
        expect(pcStart).toHaveBeenCalledTimes(1);
        const pcStartArgs = pcStart.mock.calls[0]?.[0] as { initialPcmBase64?: string } | undefined;
        expect(typeof pcStartArgs?.initialPcmBase64).toBe('string');
        expect((pcStartArgs?.initialPcmBase64 ?? '').length).toBeGreaterThan(0);
        await VoiceInput.stopListening({ abort: true });
      }

      // 4. Live stop() rejection MUST NOT trigger post-stop transcribeSystemPcm retry;
      //    and live empty isFinal: true MUST NOT erase lastTrustedLiveLocalText when retry runs.
      const transcribeSystemPcm2 = vi.fn()
        .mockRejectedValueOnce(new Error('busy1'))
        .mockResolvedValueOnce({ text: '前缀。' });
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'transcribePcm', rtype: 'promise' },
              { name: 'transcribeSystemPcm', rtype: 'promise' },
            ],
          },
        ],
      });
      (streamingBridge as Record<string, unknown>).transcribeSystemPcm = transcribeSystemPcm2;
      platformBridge.stop.mockRejectedValueOnce(new Error('stop failed'));
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-stop-reject' });
      const rejectStartP = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(10);
      const wsRej = FakeWebSocket.instances[0]!;
      wsRej.emitOpen();
      const sRej = JSON.parse(wsRej.sent[0]!) as { sessionId: string };
      wsRej.emitMessage({ type: 'voice.session.ready', sessionId: sRej.sessionId });
      expect(await rejectStartP).toBe(true);
      audio2.emitSamples(new Float32Array(1_600).fill(0.25));
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(20);
      platformListeners.listeningState?.({ status: 'started' });
      await VoiceInput.stopListening({ abort: false });
      expect(transcribeSystemPcm2).toHaveBeenCalledTimes(1); // MUST NOT retry when live stop() threw!

      // Empty isFinal: true on live recognizer still preserves lastTrustedLiveLocalText during retry merge
      transcribeSystemPcm2.mockReset()
        .mockRejectedValueOnce(new Error('busy'))
        .mockResolvedValueOnce({ text: '前缀。' });
      platformBridge.stop.mockImplementation(async () => {
        platformListeners.listeningState?.({ status: 'stopped' });
      });
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-empty-final' });
      const emptyFinalResults: Array<{ text: string; isFinal: boolean }> = [];
      const efStartP = VoiceInput.startListening((t, f) => emptyFinalResults.push({ text: t, isFinal: f }));
      await vi.advanceTimersByTimeAsync(10);
      const wsEf = FakeWebSocket.instances[0]!;
      wsEf.emitOpen();
      const sEf = JSON.parse(wsEf.sent[0]!) as { sessionId: string };
      wsEf.emitMessage({ type: 'voice.session.ready', sessionId: sEf.sessionId });
      expect(await efStartP).toBe(true);
      audio2.emitSamples(new Float32Array(1_600).fill(0.25));
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(20);
      platformListeners.listeningState?.({ status: 'started' });
      platformListeners.partialResults?.({ matches: ['实时正文'], isFinal: false });
      platformListeners.partialResults?.({ matches: [''], isFinal: true });
      await VoiceInput.stopListening({ abort: false });
      expect(transcribeSystemPcm2).toHaveBeenCalledTimes(2);
      expect(emptyFinalResults[emptyFinalResults.length - 1]).toEqual({ text: '前缀。实时正文', isFinal: true });

      // Silent hotword tail hallucination frame MUST NOT clobber lastTrustedLiveLocalText or drop recovered prefix (0 Qwen calls)
      setProjectVoiceHotwordsRaw('proj-sys-hw', '库伯');
      setActiveVoiceHotwordProject('proj-sys-hw');
      transcribeSystemPcm2.mockReset()
        .mockRejectedValueOnce(new Error('busy'))
        .mockResolvedValueOnce({ text: '前缀。' });
      platformBridge.stop.mockImplementation(async () => {
        platformListeners.listeningState?.({ status: 'stopped' });
      });
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-hotword-tail' });
      const hwTailResults: Array<{ text: string; isFinal: boolean }> = [];
      const hwStartP = VoiceInput.startListening(
        (t, f) => hwTailResults.push({ text: t, isFinal: f }),
        undefined,
        undefined,
        { projectKey: 'proj-sys-hw' },
      );
      await vi.advanceTimersByTimeAsync(10);
      const wsHw = FakeWebSocket.instances[0]!;
      wsHw.emitOpen();
      const sHw = JSON.parse(wsHw.sent[0]!) as { sessionId: string };
      wsHw.emitMessage({ type: 'voice.session.ready', sessionId: sHw.sessionId });
      expect(await hwStartP).toBe(true);
      audio2.emitSamples(new Float32Array(1_600).fill(0.25));
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(20);
      platformListeners.listeningState?.({ status: 'started' });
      platformListeners.partialResults?.({ matches: ['实时正文'], isFinal: false });
      platformListeners.partialResults?.({ matches: ['库伯'], isFinal: true });
      await VoiceInput.stopListening({ abort: false });
      expect(transcribeSystemPcm2).toHaveBeenCalledTimes(2);
      expect(transcribePcm).not.toHaveBeenCalled();
      expect(hwTailResults[hwTailResults.length - 1]).toEqual({ text: '前缀。实时正文', isFinal: true });
      resetVoiceHotwordsScopeForTesting();

      // 5. Normal stopListening() (no args) during pending non-PCM local handoff emits preFallbackText instead of aborting
      vi.stubGlobal('Capacitor', undefined);
      vi.stubGlobal('__IMCODES_PC_APP__', undefined);
      const fakeSpeech = {
        lang: '',
        interimResults: true,
        continuous: true,
        onstart: null as (() => void) | null,
        onresult: null as ((ev: any) => void) | null,
        onerror: null as ((ev: any) => void) | null,
        onend: null as (() => void) | null,
        start: vi.fn(),
        stop: vi.fn(),
        abort: vi.fn(),
      };
      vi.stubGlobal('SpeechRecognition', vi.fn(() => fakeSpeech));
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-web-handoff' });
      const webResults: Array<{ text: string; isFinal: boolean }> = [];
      const webStartP = VoiceInput.startListening((t, f) => webResults.push({ text: t, isFinal: f }));
      await vi.advanceTimersByTimeAsync(10);
      const wsWeb = FakeWebSocket.instances[0]!;
      wsWeb.emitOpen();
      const sWeb = JSON.parse(wsWeb.sent[0]!) as { sessionId: string };
      wsWeb.emitMessage({ type: 'voice.session.ready', sessionId: sWeb.sessionId });
      expect(await webStartP).toBe(true);
      wsWeb.emitMessage({ type: 'voice.session.result', sessionId: sWeb.sessionId, text: '远端已说文本', isFinal: false });
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(50);
      const webStopP = VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(100);
      fakeSpeech.onend?.();
      await vi.advanceTimersByTimeAsync(5_000);
      await webStopP;
      expect(webResults).toContainEqual({ text: '远端已说文本', isFinal: true });

      // 6. Ready stop failure with no PCM emits preserved remote text as isFinal: true; explicit abort emits nothing
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-stop-fail-no-pcm' });
      const noPcmResults: Array<{ text: string; isFinal: boolean }> = [];
      const noPcmStartP = VoiceInput.startListening((t, f) => noPcmResults.push({ text: t, isFinal: f }));
      await vi.advanceTimersByTimeAsync(10);
      const wsNoPcm = FakeWebSocket.instances[0]!;
      wsNoPcm.emitOpen();
      const sNoPcm = JSON.parse(wsNoPcm.sent[0]!) as { sessionId: string };
      wsNoPcm.emitMessage({ type: 'voice.session.ready', sessionId: sNoPcm.sessionId });
      expect(await noPcmStartP).toBe(true);
      wsNoPcm.emitMessage({ type: 'voice.session.result', sessionId: sNoPcm.sessionId, text: '停止失败保留文本', isFinal: false });
      const noPcmStopP = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(10);
      wsNoPcm.emitMessage({ type: 'voice.session.error', sessionId: sNoPcm.sessionId, code: 'upstream_error' });
      await vi.advanceTimersByTimeAsync(50);
      await noPcmStopP;
      expect(noPcmResults).toContainEqual({ text: '停止失败保留文本', isFinal: true });

      // Explicit abort: true during pending handoff MUST NOT emit preserved text
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc-1',
        providers: [{ deviceId: 'pc-1', displayName: 'PC', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: true }],
        fetchedAt: Date.now(),
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-explicit-abort' });
      const explicitAbortResults: Array<{ text: string; isFinal: boolean }> = [];
      const eaStartP = VoiceInput.startListening((t, f) => explicitAbortResults.push({ text: t, isFinal: f }));
      await vi.advanceTimersByTimeAsync(10);
      const wsEa = FakeWebSocket.instances[0]!;
      wsEa.emitOpen();
      const sEa = JSON.parse(wsEa.sent[0]!) as { sessionId: string };
      wsEa.emitMessage({ type: 'voice.session.ready', sessionId: sEa.sessionId });
      expect(await eaStartP).toBe(true);
      wsEa.emitMessage({ type: 'voice.session.result', sessionId: sEa.sessionId, text: '不应发出', isFinal: false });
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(10);
      const eaStopP = VoiceInput.stopListening({ abort: true });
      await vi.advanceTimersByTimeAsync(50);
      await eaStopP;
      expect(explicitAbortResults.some((r) => r.isFinal)).toBe(false);
    } finally {
      if (prevPlatformAddListener) platformBridge.addListener.mockImplementation(prevPlatformAddListener);
      if (prevStreamingAddListener) streamingBridge.addListener.mockImplementation(prevStreamingAddListener);
      if (prevTransSys !== undefined) (streamingBridge as Record<string, unknown>).transcribeSystemPcm = prevTransSys;
      else delete (streamingBridge as Record<string, unknown>).transcribeSystemPcm;
      if (prevTransPcm !== undefined) (streamingBridge as Record<string, unknown>).transcribePcm = prevTransPcm;
      else delete (streamingBridge as Record<string, unknown>).transcribePcm;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('extends SessionControls hold-to-talk drain for PC App 46s Qwen fallback finalize when remote fails at t=28s', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio({ sampleRate: 16_000 });
    const pcListeners = new Set<(ev: any) => void>();
    const pcFinalize = vi.fn(async () => ({ ok: true }));
    const pcStop = vi.fn(async () => {});
    try {
      vi.stubGlobal('Capacitor', undefined);
      vi.stubGlobal('__IMCODES_PC_APP__', {
        platform: 'darwin',
        isElectron: true,
        voice: {
          isNativeSpeechSupported: () => true,
          getPermissions: vi.fn(async () => ({ mic: 'granted', speech: 'granted', speechAvailable: true })),
          requestPermissions: vi.fn(async () => ({ mic: 'granted', speech: 'granted', speechAvailable: true })),
          getSpeechModel: vi.fn(async () => 'qwen3-0.6b'),
          getSpeechModelStatus: vi.fn(async () => ({ selectedModel: 'qwen3-0.6b', activeBackend: 'qwen3-0.6b', state: 'ready', mlxSupported: true })),
          supportsPcmFinalize: true,
          supportsSystemPcmFinalize: true,
          finalizePcmListening: pcFinalize,
          startListening: vi.fn(async () => ({ ok: true })),
          stopListening: pcStop,
          subscribe: (fn: (ev: any) => void) => {
            pcListeners.add(fn);
            return () => pcListeners.delete(fn);
          },
        },
      });
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-official',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-official', displayName: 'Official', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: false, providerKind: 'http_asr' },
        ],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-late-fb-46s' });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      render(
        <SessionControls
          ws={ws}
          activeSession={{
            name: 'deck_main',
            project: 'main',
            role: 'main',
            agentType: 'claude-code-sdk',
            state: 'idle',
            runtimeType: 'transport',
            projectDir: '/tmp/project',
          }}
          quickData={{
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
          } as any}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );

      const input = document.querySelector('.controls-input') as HTMLElement;
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);

      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 99, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(400);
      expect(FakeWebSocket.instances).toHaveLength(1);
      const clientWs = FakeWebSocket.instances[0]!;
      clientWs.emitOpen();
      const s = JSON.parse(clientWs.sent[0]!) as { sessionId: string };
      clientWs.emitMessage({ type: 'voice.session.ready', sessionId: s.sessionId });
      await vi.advanceTimersByTimeAsync(10);
      audio.emitSamples(new Float32Array(1_600).fill(0.25));

      // User releases to send -> enters draining phase
      fireEvent(input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 99, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      // Remote fails late at t=27.5s during draining (inside 28s http_asr stop drain).
      // Reply to client pings every 4s so heartbeat timeout (10s) does not preempt the late upstream error.
      for (let t = 0; t < 27_500; t += 4_000) {
        const step = Math.min(4_000, 27_500 - t);
        await vi.advanceTimersByTimeAsync(step);
        clientWs.emitMessage({ type: 'pong' });
      }
      expect(pcFinalize).not.toHaveBeenCalled();
      clientWs.emitMessage({ type: 'voice.session.error', sessionId: s.sessionId, code: 'upstream_error' });
      await vi.advanceTimersByTimeAsync(200);
      expect(pcFinalize).toHaveBeenCalledTimes(1);

      // Advance to t=53s (25.3s after late fallback, well past old 48s cap) -> local Qwen resolves and sends cleanly!
      await vi.advanceTimersByTimeAsync(25_300);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      for (const cb of pcListeners) {
        cb({ type: 'start' });
        cb({ type: 'result', text: '晚到回退仍完整发送', isFinal: true });
        cb({ type: 'end' });
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({ sessionName: 'deck_main', text: '晚到回退仍完整发送' }));
    } finally {
      vi.useRealTimers();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      cleanup();
      resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('settles and sends trusted partial text on normal release when WS closes (1006) without PCM finalize', async () => {
    vi.useFakeTimers();
    try {
      setupFakeWebAudio({ sampleRate: 16_000 });
      vi.stubGlobal('Capacitor', undefined);
      vi.stubGlobal('__IMCODES_PC_APP__', undefined);
      vi.stubGlobal('SpeechRecognition', undefined);
      FakeWebSocket.instances.length = 0;
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-official',
        fetchedAt: Date.now(),
        providers: [
          { deviceId: 'dev-official', displayName: 'Official', model: 'm', modelLabel: 'm', ready: true, busy: false, shareScope: 'account', isOwnDevice: false, providerKind: 'http_asr' },
        ],
      });
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-1006-send' });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      render(
        <SessionControls
          ws={ws}
          activeSession={{
            name: 'deck_main',
            project: 'main',
            role: 'main',
            agentType: 'claude-code-sdk',
            state: 'idle',
            runtimeType: 'transport',
            projectDir: '/tmp/project',
          }}
          quickData={{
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
          } as any}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      const input = document.querySelector('.controls-input') as HTMLElement;
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);
      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 77, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(400);
      const clientWs = FakeWebSocket.instances[0]!;
      clientWs.emitOpen();
      const s = JSON.parse(clientWs.sent[0]!) as { sessionId: string };
      clientWs.emitMessage({ type: 'voice.session.ready', sessionId: s.sessionId });
      await vi.advanceTimersByTimeAsync(10);
      clientWs.emitMessage({ type: 'voice.session.result', sessionId: s.sessionId, text: '断线保留文本', isFinal: false });
      fireEvent(input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 77, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(10);
      clientWs.close(1006, 'unexpected_drop');
      await vi.advanceTimersByTimeAsync(500);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({ sessionName: 'deck_main', text: '断线保留文本' }));
    } finally {
      vi.useRealTimers();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      cleanup();
      resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('counterexamples (tsk_3ac6311678 Round 3): fails closed on unknown selection/reject/timeout/pending-write, rejects ambiguous unverified same-name LG devices, and skips direct getUserMedia after cancel during resolution', async () => {
    vi.useFakeTimers();
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    // Without verified isPhysical metadata and without a Chromium 'default' entry,
    // duplicate same-name LG CoreAudio UIDs stay fail-closed as ambiguous.
    const twoLgPc = [
      { uid: 'uid-lg-1', name: 'LG UltraFine Display Audio', transport: 'usb', isDefault: true },
      { uid: 'uid-lg-2', name: 'LG UltraFine Display Audio', transport: 'usb', isDefault: false },
      { uid: 'uid-iphone', name: 'KOCA iPhone 16 Microphone', transport: 'continuity', isDefault: false, isPhysical: false },
    ];
    const twoLgBrowser = [
      { kind: 'audioinput' as const, deviceId: 'browser-lg-a', label: 'LG UltraFine Display Audio' },
      { kind: 'audioinput' as const, deviceId: 'browser-lg-b', label: 'LG UltraFine Display Audio' },
      { kind: 'audioinput' as const, deviceId: 'iphone-cc', label: 'KOCA iPhone 16 Microphone' },
    ];
    try {
      // 1. Two same-name LGs without verified physical metadata or default entry -> undefined for both.
      expect(matchPcAppMicDeviceId('uid-lg-1', twoLgPc, twoLgBrowser)).toBeUndefined();
      expect(matchPcAppMicDeviceId('uid-lg-2', twoLgPc, twoLgBrowser)).toBeUndefined();
      // Even when only 1 browser device exists, 2 unverified same-name UIDs remain ambiguous.
      expect(matchPcAppMicDeviceId('uid-lg-1', twoLgPc, [twoLgBrowser[0]!])).toBeUndefined();

      // 2. Ambiguous dual LG with no unique physical fallback -> mic_ambiguous:<uid>, zero getUserMedia calls.
      let pcDevices = twoLgPc;
      let browserDevices = twoLgBrowser;
      let getInputDeviceImpl: () => Promise<string> = async () => 'uid-lg-1';
      Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
        configurable: true,
        value: vi.fn(async () => browserDevices),
      });
      vi.stubGlobal('__IMCODES_PC_APP__', {
        isElectron: true,
        platform: 'darwin',
        voice: {
          getInputDevice: () => getInputDeviceImpl(),
          getInputDevices: vi.fn(async () => pcDevices),
        },
      });
      resetRemoteVoiceClientForTesting();
      const onAmbigErr = vi.fn();
      const tAmbig = Symbol('ambig-dual-lg');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tAmbig, onError: onAmbigErr })).toBe(true);
      await vi.advanceTimersByTimeAsync(20);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      expect(String(onAmbigErr.mock.calls[0]?.[0] ?? '')).toContain('mic_ambiguous:uid-lg-1');
      cancelRemoteVoiceCapturePrime(tAmbig);

      // 3. Ambiguous unverified dual LG + third physical BuiltIn mic -> MUST still fail closed as mic_ambiguous (0 getUserMedia calls).
      pcDevices = [
        ...twoLgPc,
        { uid: 'uid-builtin', name: 'MacBook Pro Microphone', transport: 'builtin', isDefault: false, isPhysical: true },
      ];
      browserDevices = [
        ...twoLgBrowser,
        { kind: 'audioinput', deviceId: 'builtin-mic', label: 'MacBook Pro Microphone' },
      ];
      resetRemoteVoiceClientForTesting();
      const onAmbigThirdErr = vi.fn();
      const tAmbigFb = Symbol('ambig-dual-lg-fallback');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tAmbigFb, onError: onAmbigThirdErr })).toBe(true);
      await vi.advanceTimersByTimeAsync(20);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      expect(String(onAmbigThirdErr.mock.calls[0]?.[0] ?? '')).toContain('mic_ambiguous:uid-lg-1');
      cancelRemoteVoiceCapturePrime(tAmbigFb);

      // 4. getInputDevice rejection -> prime AND direct fail closed with mic_selection_unavailable (0 getUserMedia calls).
      getInputDeviceImpl = () => Promise.reject(new Error('ipc_failed'));
      resetRemoteVoiceClientForTesting();
      const onRejErr = vi.fn();
      const tRej = Symbol('read-rejected');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tRej, onError: onRejErr })).toBe(true);
      await vi.advanceTimersByTimeAsync(20);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      expect(String(onRejErr.mock.calls[0]?.[0] ?? '')).toContain('mic_selection_unavailable');
      cancelRemoteVoiceCapturePrime(tRej);

      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-rej-direct' });
      const rejDirectRes = await startRemoteVoiceSession({ targetDeviceId: 'dev-official', onResult: vi.fn() });
      expect(rejDirectRes).toMatchObject({ ok: false, reason: 'mic_selection_unavailable' });
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);

      // 5. Cold getInputDevice hang >400ms -> prime AND direct fail closed with mic_selection_unavailable (0 getUserMedia calls).
      getInputDeviceImpl = () => new Promise(() => {});
      resetRemoteVoiceClientForTesting();
      const onHangErr = vi.fn();
      const tHang = Symbol('read-hang');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tHang, onError: onHangErr })).toBe(true);
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_RESOLVE_TIMEOUT_MS + 30);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      expect(String(onHangErr.mock.calls[0]?.[0] ?? '')).toContain('mic_selection_unavailable');
      cancelRemoteVoiceCapturePrime(tHang);

      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-hang-direct' });
      const hangDirectP = startRemoteVoiceSession({ targetDeviceId: 'dev-official', onResult: vi.fn(), readyTimeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_RESOLVE_TIMEOUT_MS + 30);
      expect(await hangDirectP).toMatchObject({ ok: false, reason: 'mic_selection_unavailable' });
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);

      // 6. Pending setInputDevice write still active at timeout -> mic_selection_unavailable (0 getUserMedia calls).
      getInputDeviceImpl = async () => 'uid-builtin';
      resetRemoteVoiceClientForTesting();
      const neverWrite = new Promise<void>(() => {});
      invalidateRemoteMicDeviceCache(neverWrite);
      const onWriteTimeoutErr = vi.fn();
      const tWrite = Symbol('pending-write-timeout');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tWrite, onError: onWriteTimeoutErr })).toBe(true);
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_RESOLVE_TIMEOUT_MS + 30);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      expect(String(onWriteTimeoutErr.mock.calls[0]?.[0] ?? '')).toContain('mic_selection_unavailable');
      cancelRemoteVoiceCapturePrime(tWrite);

      // 7. Direct startRemoteVoiceSession cancelled while device resolution is pending -> ZERO getUserMedia calls after resolution!
      let resolveDirectSelection!: (uid: string) => void;
      getInputDeviceImpl = () => new Promise<string>((resolve) => { resolveDirectSelection = resolve; });
      resetRemoteVoiceClientForTesting();
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-cancel-during-resolve' });
      let directHandle: ActiveRemoteVoiceSessionHandle | null = null;
      const cancelP = startRemoteVoiceSession({
        targetDeviceId: 'dev-official',
        onSessionCreated: (h) => { directHandle = h; },
        onResult: vi.fn(),
        readyTimeoutMs: 1_000,
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(directHandle).toBeTruthy();
      const stopP = directHandle!.stop(true);
      resolveDirectSelection('uid-builtin');
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(30);
      await stopP;
      await cancelP;
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
    } finally {
      cancelRemoteVoiceCapturePrime();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('counterexamples (tsk_3ac6311678 Round 4): rejects stale-epoch UID on timeout after switch in prime/direct and blocks substring theft of virtual mic labels', async () => {
    vi.useFakeTimers();
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    try {
      // 1. Reverse ownership: CoreAudio has physical "USB Audio" + virtual "USB Audio Loopback";
      //    Chromium only exposes "USB Audio Loopback" -> physical fallback MUST reject virtual-browser-id (0 matches, 0 getUserMedia).
      const usbPlusVirtual = [
        { uid: 'uid-selected', name: 'Primary Mic', transport: 'usb', isDefault: true, isPhysical: true },
        { uid: 'uid-usb', name: 'USB Audio', transport: 'usb', isDefault: false, isPhysical: true },
        { uid: 'uid-virtual-loop', name: 'USB Audio Loopback', transport: 'virtual', isDefault: false, isPhysical: false },
      ];
      const browserVirtualOnly = [
        { kind: 'audioinput' as const, deviceId: 'virtual-browser-id', label: 'USB Audio Loopback' },
      ];
      expect(matchPcAppMicDeviceId('uid-usb', usbPlusVirtual, browserVirtualOnly)).toBeUndefined();
      expect(resolvePcAppPhysicalFallbackDeviceId('selected-browser-id', 'uid-selected', usbPlusVirtual, browserVirtualOnly)).toBeUndefined();

      // Also reject partial match when another native device (non-exact) shares the substring.
      const usbPlusPro = [
        { uid: 'uid-selected', name: 'Primary Mic', transport: 'usb', isDefault: true, isPhysical: true },
        { uid: 'uid-usb', name: 'USB Audio', transport: 'usb', isDefault: false, isPhysical: true },
        { uid: 'uid-usb-pro', name: 'USB Audio Pro', transport: 'virtual', isDefault: false, isPhysical: false },
      ];
      expect(
        matchPcAppMicDeviceId('uid-usb', usbPlusPro, [{ kind: 'audioinput', deviceId: 'ambig-usb', label: 'USB Audio Pro (Dock)' }]),
      ).toBeUndefined();

      // Unique partial match still succeeds when no other native device owns or matches it.
      expect(
        matchPcAppMicDeviceId('uid-usb', [usbPlusVirtual[1]!], [{ kind: 'audioinput', deviceId: 'unique-usb', label: 'USB Audio (Dock)' }]),
      ).toBe('unique-usb');

      // End-to-end prime with only virtual-browser-id visible -> ZERO getUserMedia calls.
      Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
        configurable: true,
        value: vi.fn(async () => browserVirtualOnly),
      });
      vi.stubGlobal('__IMCODES_PC_APP__', {
        isElectron: true,
        platform: 'darwin',
        voice: {
          getInputDevice: vi.fn(async () => 'uid-selected'),
          getInputDevices: vi.fn(async () => usbPlusVirtual),
        },
      });
      resetRemoteVoiceClientForTesting();
      const onVirtErr = vi.fn();
      const tVirt = Symbol('virtual-theft-guard');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tVirt, onError: onVirtErr })).toBe(true);
      await vi.advanceTimersByTimeAsync(20);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      expect(String(onVirtErr.mock.calls[0]?.[0] ?? '')).toContain('mic_unavailable:uid-selected');
      cancelRemoteVoiceCapturePrime(tVirt);

      // 2. Stale-epoch timeout after switching lg-a -> lg-b while enumerateDevices hangs -> BOTH prime & direct fail closed (0 getUserMedia).
      let currentUid = 'uid-lg-a';
      const switchPcDevices = [
        { uid: 'uid-lg-a', name: 'LG A', transport: 'usb', isDefault: true, isPhysical: true },
        { uid: 'uid-lg-b', name: 'LG B', transport: 'usb', isDefault: false, isPhysical: true },
        { uid: 'uid-builtin', name: 'MacBook Pro Microphone', transport: 'builtin', isDefault: false, isPhysical: true },
      ];
      Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
        configurable: true,
        value: vi.fn(() => new Promise(() => {})),
      });
      vi.stubGlobal('__IMCODES_PC_APP__', {
        isElectron: true,
        platform: 'darwin',
        voice: {
          getInputDevice: vi.fn(async () => currentUid),
          getInputDevices: vi.fn(async () => switchPcDevices),
        },
      });
      resetRemoteVoiceClientForTesting();
      // Un-adopted prime: invalidateRemoteMicDeviceCache() bumps epoch AND cancels prime -> 0 getUserMedia.
      const onSwitchPrimeErr = vi.fn();
      const tSwitch = Symbol('switch-epoch-prime');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tSwitch, onError: onSwitchPrimeErr })).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      currentUid = 'uid-lg-b';
      invalidateRemoteMicDeviceCache();
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_RESOLVE_TIMEOUT_MS + 30);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      cancelRemoteVoiceCapturePrime(tSwitch);

      // Adopted prime: read lg-a, hang enumerateDevices, adopt into session, switch to lg-b (bumps epoch without cancelling), timeout -> 0 getUserMedia & error surfaced.
      currentUid = 'uid-lg-a';
      resetRemoteVoiceClientForTesting();
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-switch-epoch-adopted' });
      const tSwitchAdopted = Symbol('switch-epoch-adopted');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: tSwitchAdopted })).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      const adoptedSwitchP = startRemoteVoiceSession({
        targetDeviceId: 'dev-official',
        primeOwnerToken: tSwitchAdopted,
        onResult: vi.fn(),
        readyTimeoutMs: 2_000,
      });
      await vi.advanceTimersByTimeAsync(10);
      currentUid = 'uid-lg-b';
      invalidateRemoteMicDeviceCache();
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_RESOLVE_TIMEOUT_MS + 30);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
      const adoptedSwitchRes = await adoptedSwitchP;
      expect(adoptedSwitchRes).toMatchObject({ ok: false, reason: 'mic_selection_unavailable' });

      // Direct path: read lg-a, hang enumerateDevices, switch to lg-b, timeout -> mic_selection_unavailable (0 getUserMedia).
      currentUid = 'uid-lg-a';
      resetRemoteVoiceClientForTesting();
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-switch-epoch-direct' });
      const directSwitchP = startRemoteVoiceSession({
        targetDeviceId: 'dev-official',
        onResult: vi.fn(),
        readyTimeoutMs: 1_000,
      });
      await Promise.resolve();
      await Promise.resolve();
      currentUid = 'uid-lg-b';
      invalidateRemoteMicDeviceCache();
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_RESOLVE_TIMEOUT_MS + 30);
      expect(await directSwitchP).toMatchObject({ ok: false, reason: 'mic_selection_unavailable' });
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
    } finally {
      cancelRemoteVoiceCapturePrime();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('counterexample (tsk_3ac6311678 Round 5): direct capture skips stale fallback device C when selection switches A -> B during second enumeration', async () => {
    vi.useFakeTimers();
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    const pcDevices = [
      { uid: 'uid-a', name: 'Missing Mic A', transport: 'usb', isDefault: false, isPhysical: true },
      { uid: 'uid-b', name: 'New Mic B', transport: 'usb', isDefault: false, isPhysical: true },
      { uid: 'uid-c', name: 'Fallback USB C', transport: 'usb', isDefault: true, isPhysical: true },
    ];
    let currentUid = 'uid-a';
    let resolveSecondEnum!: (list: Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>>) => void;
    const enumMock = vi.fn()
      // 1st enum (initial resolution for uid-a): only C visible -> uid-a unmatched
      .mockImplementationOnce(async () => [
        { kind: 'audioinput', deviceId: 'browser-usb-c', label: 'Fallback USB C' },
      ])
      // 2nd enum (acquireStalledMicFallbackStream): pending while user switches A -> B
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveSecondEnum = resolve;
      }));
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: enumMock,
    });
    vi.stubGlobal('__IMCODES_PC_APP__', {
      isElectron: true,
      platform: 'darwin',
      voice: {
        getInputDevice: vi.fn(async () => currentUid),
        getInputDevices: vi.fn(async () => pcDevices),
      },
    });
    try {
      resetRemoteVoiceClientForTesting();
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-r5-second-enum-switch' });
      const sessP = startRemoteVoiceSession({
        targetDeviceId: 'dev-official',
        onResult: vi.fn(),
        readyTimeoutMs: 1_000,
      });
      for (let i = 0; i < 20 && enumMock.mock.calls.length < 2; i += 1) {
        await Promise.resolve();
      }
      expect(enumMock).toHaveBeenCalledTimes(2);
      // User switches A -> B while 2nd enumeration is in flight!
      currentUid = 'uid-b';
      invalidateRemoteMicDeviceCache();
      resolveSecondEnum([
        { kind: 'audioinput', deviceId: 'browser-usb-c', label: 'Fallback USB C' },
        { kind: 'audioinput', deviceId: 'browser-usb-b', label: 'New Mic B' },
      ]);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(20);
      expect(await sessP).toMatchObject({ ok: false, reason: 'mic_selection_unavailable' });
      expect(fake.getUserMedia).toHaveBeenCalledTimes(0);
    } finally {
      cancelRemoteVoiceCapturePrime();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });

  it('counterexample (tsk_3ac6311678 Round 6): adopted prime stalled watchdog reports mic_selection_unavailable (0 extra opens) when selection switches during fallback enum', async () => {
    vi.useFakeTimers();
    const fake = setupFakeWebAudio({ sampleRate: 16_000 });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    const pcDevices = [
      { uid: 'uid-a', name: 'Primary Mic A', transport: 'usb', isDefault: true, isPhysical: true },
      { uid: 'uid-b', name: 'New Mic B', transport: 'usb', isDefault: false, isPhysical: true },
      { uid: 'uid-c', name: 'Fallback USB C', transport: 'usb', isDefault: false, isPhysical: true },
    ];
    try {
      // Sub-case 1: 2nd enum resolves with candidates after switching A -> B during watchdog fallback.
      let currentUid = 'uid-a';
      let resolveFallbackEnum!: (list: Array<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>>) => void;
      const enumMock = vi.fn()
        .mockImplementationOnce(async () => [
          { kind: 'audioinput', deviceId: 'browser-usb-a', label: 'Primary Mic A' },
          { kind: 'audioinput', deviceId: 'browser-usb-c', label: 'Fallback USB C' },
        ])
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveFallbackEnum = resolve;
        }));
      Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
        configurable: true,
        value: enumMock,
      });
      vi.stubGlobal('__IMCODES_PC_APP__', {
        isElectron: true,
        platform: 'darwin',
        voice: {
          getInputDevice: vi.fn(async () => currentUid),
          getInputDevices: vi.fn(async () => pcDevices),
        },
      });
      resetRemoteVoiceClientForTesting();
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-r6-adopted-watchdog-resolve' });
      const token1 = Symbol('r6-adopted-watchdog-1');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: token1 })).toBe(true);
      for (let i = 0; i < 20 && fake.getUserMedia.mock.calls.length < 1; i += 1) {
        await Promise.resolve();
      }
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1);
      const sess1P = startRemoteVoiceSession({
        targetDeviceId: 'dev-official',
        primeOwnerToken: token1,
        onResult: vi.fn(),
        readyTimeoutMs: 5_000,
      });
      await vi.advanceTimersByTimeAsync(10);
      // Let browser-usb-a stall (watchdog clears old audio graph and starts 2nd enum).
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_STARTUP_WATCHDOG_MS + 20);
      for (let i = 0; i < 20 && enumMock.mock.calls.length < 2; i += 1) {
        await Promise.resolve();
      }
      expect(enumMock).toHaveBeenCalledTimes(2);
      // Switch A -> B while fallback enum is in flight.
      currentUid = 'uid-b';
      invalidateRemoteMicDeviceCache();
      resolveFallbackEnum([
        { kind: 'audioinput', deviceId: 'browser-usb-c', label: 'Fallback USB C' },
        { kind: 'audioinput', deviceId: 'browser-usb-b', label: 'New Mic B' },
      ]);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(20);
      expect(await sess1P).toMatchObject({ ok: false, reason: 'mic_selection_unavailable' });
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1);

      // Sub-case 2: 2nd enum rejects after switching A -> B during watchdog fallback.
      currentUid = 'uid-a';
      fake.getUserMedia.mockClear();
      let rejectFallbackEnum!: (err: unknown) => void;
      const enumMock2 = vi.fn()
        .mockImplementationOnce(async () => [
          { kind: 'audioinput', deviceId: 'browser-usb-a', label: 'Primary Mic A' },
          { kind: 'audioinput', deviceId: 'browser-usb-c', label: 'Fallback USB C' },
        ])
        .mockImplementationOnce(() => new Promise((_resolve, reject) => {
          rejectFallbackEnum = reject;
        }));
      Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
        configurable: true,
        value: enumMock2,
      });
      resetRemoteVoiceClientForTesting();
      FakeWebSocket.instances.length = 0;
      apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValueOnce({ ticket: 't-r6-adopted-watchdog-reject' });
      const token2 = Symbol('r6-adopted-watchdog-2');
      expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: token2 })).toBe(true);
      for (let i = 0; i < 20 && fake.getUserMedia.mock.calls.length < 1; i += 1) {
        await Promise.resolve();
      }
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1);
      const sess2P = startRemoteVoiceSession({
        targetDeviceId: 'dev-official',
        primeOwnerToken: token2,
        onResult: vi.fn(),
        readyTimeoutMs: 5_000,
      });
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(REMOTE_MIC_STARTUP_WATCHDOG_MS + 20);
      for (let i = 0; i < 20 && enumMock2.mock.calls.length < 2; i += 1) {
        await Promise.resolve();
      }
      expect(enumMock2).toHaveBeenCalledTimes(2);
      currentUid = 'uid-b';
      invalidateRemoteMicDeviceCache();
      rejectFallbackEnum(new Error('enum_failed'));
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(20);
      expect(await sess2P).toMatchObject({ ok: false, reason: 'mic_selection_unavailable' });
      expect(fake.getUserMedia).toHaveBeenCalledTimes(1);
    } finally {
      cancelRemoteVoiceCapturePrime();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      resetRemoteVoiceClientForTesting();
    }
  });
});
