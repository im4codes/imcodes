/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteVoiceProvidersSnapshot } from '@shared/remote-voice.js';
import type { PcAppBridge, PcAppVoiceEvent } from '../src/native-platform.js';
import { FakeWebSocket } from './helpers/remote-voice-websocket.js';

const { apiMocks } = vi.hoisted(() => ({
  apiMocks: {
    fetchRemoteVoiceWsTicket: vi.fn<(opts?: { signal?: AbortSignal }) => Promise<{ ticket: string }>>(),
    fetchRemoteVoiceProviders: vi.fn<(opts?: { signal?: AbortSignal }) => Promise<RemoteVoiceProvidersSnapshot>>(),
    getApiBaseUrl: vi.fn(() => 'https://relay.example'),
  },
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
import { configure as configureApi } from '../src/api.js';
import {
  REMOTE_VOICE_CLIENT_PRE_READY_TIMEOUT_MS,
  REMOTE_VOICE_CLIENT_READY_TIMEOUT_MS,
  REMOTE_VOICE_FRESHNESS_TIMEOUT_MS,
  REMOTE_VOICE_STALE_CACHE_CHECK_TIMEOUT_MS,
  resetRemoteVoiceClientForTesting,
  resolveRemoteVoiceRoute,
  startRemoteVoiceSession,
} from '../src/remote-voice-client.js';

function setupFakeWebAudio(sampleRate = 16_000) {
  const processor = {
    onaudioprocess: null as ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null,
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const track = { stop: vi.fn(), kind: 'audio', readyState: 'live' };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  const ctx = {
    sampleRate,
    state: 'running',
    destination: {},
    createMediaStreamSource: vi.fn(() => source),
    createScriptProcessor: vi.fn(() => processor),
    createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() })),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  vi.stubGlobal('AudioContext', class { constructor() { return ctx; } });
  vi.stubGlobal('WebSocket', FakeWebSocket);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => stream),
      enumerateDevices: vi.fn(async () => []),
    },
  });
  return {
    emitSamples(samples: Float32Array) {
      processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });
    },
  };
}

function makeReadySnapshot(): RemoteVoiceProvidersSnapshot {
  return {
    primaryDeviceId: 'asr_official',
    canManageServerSharing: false,
    providers: [
      {
        deviceId: 'asr_official',
        displayName: 'Official ASR',
        model: 'official',
        modelLabel: 'Official ASR',
        ready: true,
        busy: false,
        shareScope: 'account',
        isOwnDevice: true,
      },
    ],
  };
}

function installFakePcAppBridge(overrides: Partial<NonNullable<PcAppBridge['voice']>> = {}) {
  let listener: ((ev: PcAppVoiceEvent) => void) | null = null;
  const startListening = vi.fn(async (_opts?: Record<string, unknown>) => ({ ok: true }));
  const finalizePcmListening = vi.fn(async (_opts?: Record<string, unknown>) => ({ ok: true }));
  const stopListening = vi.fn(async () => {
    listener?.({ type: 'end' });
  });
  const bridge: PcAppBridge = {
    platform: 'darwin',
    isElectron: true,
    voice: {
      isNativeSpeechSupported: () => true,
      getPermissions: vi.fn(async () => ({
        mic: 'granted' as const,
        speech: 'granted' as const,
        platform: 'darwin',
        nativeSpeechAvailable: true,
      })),
      requestPermissions: vi.fn(async () => ({
        mic: 'granted' as const,
        speech: 'granted' as const,
        platform: 'darwin',
        nativeSpeechAvailable: true,
      })),
      openPrivacySettings: vi.fn(async () => true),
      startListening,
      finalizePcmListening,
      stopListening,
      subscribe: (cb) => {
        listener = cb;
        return () => {
          if (listener === cb) listener = null;
        };
      },
      ...overrides,
    },
  };
  (globalThis as Record<string, unknown>).__IMCODES_PC_APP__ = bridge;
  return {
    bridge,
    startListening,
    finalizePcmListening,
    stopListening,
    emit: (ev: PcAppVoiceEvent) => listener?.(ev),
  };
}

describe('remote-voice widened startup timeouts and PC App fallbackReason forwarding', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    FakeWebSocket.instances.length = 0;
    configureApi('https://relay.example');
    resetRemoteVoiceClientForTesting();
    apiMocks.fetchRemoteVoiceProviders.mockReset();
    apiMocks.fetchRemoteVoiceWsTicket.mockReset();
  });

  afterEach(async () => {
    await VoiceInput.stopListening(true).catch(() => {});
    delete (globalThis as Record<string, unknown>).__IMCODES_PC_APP__;
    resetRemoteVoiceClientForTesting();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('allows slow proxied stale-cache check (2.5s > old 1.5s) and pre-ready handshake (3.2s > old 2.0s/3.0s) while still bounding failures', async () => {
    expect(REMOTE_VOICE_STALE_CACHE_CHECK_TIMEOUT_MS).toBe(3_500);
    expect(REMOTE_VOICE_FRESHNESS_TIMEOUT_MS).toBe(4_000);
    expect(REMOTE_VOICE_CLIENT_PRE_READY_TIMEOUT_MS).toBe(5_000);
    expect(REMOTE_VOICE_CLIENT_READY_TIMEOUT_MS).toBe(5_000);

    vi.useFakeTimers();
    setupFakeWebAudio();

    // 1. Stale cache check taking 2500ms (failed at old 1500ms) succeeds under new 3500ms budget.
    const snap = makeReadySnapshot();
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'asr_official',
      fetchedAt: Date.now() - 60_000,
      providers: snap.providers,
    });
    apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(
      () => new Promise<RemoteVoiceProvidersSnapshot>((res) => setTimeout(() => res(snap), 2_500)),
    );
    const staleOkP = resolveRemoteVoiceRoute();
    await vi.advanceTimersByTimeAsync(2_510);
    await expect(staleOkP).resolves.toMatchObject({ route: 'remote', targetDeviceId: 'asr_official' });

    // Stale cache check hanging past 3500ms still fails closed to local_fallback (provider_offline).
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'asr_official',
      fetchedAt: Date.now() - 60_000,
      providers: snap.providers,
    });
    apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(() => new Promise(() => {}));
    const staleTimeoutP = resolveRemoteVoiceRoute();
    await vi.advanceTimersByTimeAsync(3_510);
    await expect(staleTimeoutP).resolves.toEqual({ route: 'local_fallback', reason: 'provider_offline' });

    // 2. Pre-ready handshake taking 3200ms (1600ms ticket + 1100ms open + 500ms ready; failed under old 2s/3s) succeeds under 5s budget.
    resetRemoteVoiceClientForTesting();
    let resolveTicket!: (v: { ticket: string }) => void;
    const okP = startRemoteVoiceSession({
      targetDeviceId: 'asr_official',
      opusInitTimeoutMs: 10,
      fetchTicket: () => new Promise((res) => { resolveTicket = res; }),
      onResult: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(1_600);
    resolveTicket({ ticket: 't-slow-proxy' });
    for (let i = 0; i < 5 && FakeWebSocket.instances.length === 0; i++) {
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0]!;
    await vi.advanceTimersByTimeAsync(1_100);
    ws.emitOpen();
    const startFrame = JSON.parse(ws.sent[0]!) as { sessionId: string };
    await vi.advanceTimersByTimeAsync(500);
    ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId });
    const okRes = await okP;
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      await okRes.handle.stop(true);
    }

    // 3. Explicit shorter caller override (800ms) still takes precedence over default 5000ms.
    FakeWebSocket.instances.length = 0;
    const shortP = startRemoteVoiceSession({
      targetDeviceId: 'asr_official',
      readyTimeoutMs: 800,
      fetchTicket: () => new Promise(() => {}),
      onResult: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(810);
    const shortRes = await shortP;
    expect(shortRes.ok).toBe(false);
    if (!shortRes.ok) {
      expect(shortRes.reason).toBe('ws_ticket_timeout');
    }
  });

  it('preserves and forwards fallbackReason to PC App startListening even when preFallbackText is empty', async () => {
    vi.useFakeTimers();
    setupFakeWebAudio();
    const pc = installFakePcAppBridge({ supportsPcmFinalize: false });
    const snap = makeReadySnapshot();
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'asr_official',
      fetchedAt: Date.now(),
      providers: snap.providers,
    });
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(snap);
    // Ticket succeeds quickly, WS never opens -> pre-ready ws_open_timeout with empty preFallbackText.
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValue({ ticket: 't-open-timeout' });

    const startP = VoiceInput.startListening(vi.fn(), undefined, vi.fn());
    await vi.advanceTimersByTimeAsync(5_100);
    expect(await startP).toBe(true);

    expect(pc.startListening).toHaveBeenCalledTimes(1);
    expect(pc.startListening.mock.calls[0]?.[0]).toMatchObject({
      fallbackReason: 'ws_open_timeout',
    });
  });

  it('forwards fallbackReason to PC App finalizePcmListening (without calling startListening) when released during empty-text fallback handoff', async () => {
    vi.useFakeTimers();
    const audio = setupFakeWebAudio();
    let releasePerms!: () => void;
    const pc = installFakePcAppBridge({
      supportsPcmFinalize: true,
      getPermissions: vi.fn(
        () =>
          new Promise((resolve) => {
            releasePerms = () =>
              resolve({
                mic: 'granted' as const,
                speech: 'granted' as const,
                platform: 'darwin',
                nativeSpeechAvailable: true,
              });
          }),
      ),
      getSpeechModelStatus: vi.fn(async () => ({
        state: 'ready' as const,
        selectedModel: 'qwen3-0.6b' as const,
        activeBackend: 'qwen3-0.6b' as const,
        progress: 1,
        mlxSupported: true,
        models: [],
      })),
    });
    const snap = makeReadySnapshot();
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'asr_official',
      fetchedAt: Date.now(),
      providers: snap.providers,
    });
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue(snap);
    apiMocks.fetchRemoteVoiceWsTicket.mockResolvedValue({ ticket: 't-handoff-release' });

    const startP = VoiceInput.startListening(vi.fn(), undefined, vi.fn());
    for (let i = 0; i < 10 && FakeWebSocket.instances.length === 0; i++) {
      await vi.advanceTimersByTimeAsync(10);
    }
    audio.emitSamples(new Float32Array(2_048).fill(0.25));

    // Expire pre-ready WS open timeout so remote voice initiates local fallback handoff with empty preFallbackText.
    await vi.advanceTimersByTimeAsync(5_100);

    // Release BEFORE local owner finishes attaching (getPermissions is still pending), exercising finish(false) finalizeOwner.
    const stopP = VoiceInput.stopListening(false);
    await vi.advanceTimersByTimeAsync(20);
    releasePerms?.();
    await vi.advanceTimersByTimeAsync(50);
    pc.emit({ type: 'end' });
    await stopP;
    await startP;

    expect(pc.startListening).not.toHaveBeenCalled();
    expect(pc.finalizePcmListening).toHaveBeenCalledTimes(1);
    const finalizeArg = pc.finalizePcmListening.mock.calls[0]?.[0];
    expect(finalizeArg?.fallbackReason).toBe('ws_open_timeout');
    expect(typeof finalizeArg?.pcmBase64).toBe('string');
    expect(String(finalizeArg?.pcmBase64).length).toBeGreaterThan(0);
  });
});
