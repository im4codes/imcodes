/** @vitest-environment jsdom */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { FakeWebSocket } from '../helpers/remote-voice-websocket.js';
import type { RemoteVoiceProviderInfo } from '@shared/remote-voice.js';
import { STREAMING_SPEECH_RAW_PCM_EVENT } from '@shared/voice-recognition.js';

const { bridge, platform, api } = vi.hoisted(() => {
  const makeBridge = () => ({
    available: vi.fn(),
    checkPermissions: vi.fn(),
    requestPermissions: vi.fn(),
    prewarm: vi.fn(),
    addListener: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    performHaptic: vi.fn(),
    startWithoutPrompt: vi.fn(),
    startRawPcmCapture: vi.fn(),
    startRawPcmCaptureWithoutPrompt: vi.fn(),
    stopRawPcmCapture: vi.fn(),
  });
  return {
    bridge: makeBridge(),
    platform: makeBridge(),
    api: {
      fetchRemoteVoiceWsTicket: vi.fn(),
      fetchRemoteVoiceProviders: vi.fn(),
      getApiBaseUrl: vi.fn(() => 'https://voice.test'),
    },
  };
});

vi.mock('@capacitor/core', () => ({ registerPlugin: () => bridge }));
vi.mock('@capgo/capacitor-speech-recognition', () => ({ SpeechRecognition: platform }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('../../src/screen-awake.js', () => ({ holdScreenAwake: () => () => {} }));
vi.mock('../../src/components/AtPicker.js', () => ({ AtPicker: () => null }));
vi.mock('../../src/components/P2pConfigPanel.js', () => ({ P2pConfigPanel: () => null }));
vi.mock('../../src/components/p2p-combos.js', () => ({
  useP2pCustomCombos: () => ({ allCombos: { presets: [], custom: [] } }),
}));
vi.mock('../../src/hooks/useSwipeBack.js', () => ({ useSwipeBack: () => ({ current: null }) }));
vi.mock('../../src/hooks/useMachines.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/hooks/useMachines.js')>(),
  useMachines: () => ({ machines: [], filtered: [], loaded: true, loading: false, refetch: vi.fn() }),
}));
vi.mock('../../src/api.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/api.js')>(),
  ...api,
  getUserPref: vi.fn().mockResolvedValue(null),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  saveSessionSupervisorDefaults: vi.fn().mockResolvedValue({}),
  apiFetch: vi.fn().mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } }),
}));

import { SessionControls } from '../../src/components/SessionControls.js';
import { VoiceOverlay } from '../../src/components/VoiceOverlay.js';
import * as VoiceInput from '../../src/components/VoiceInput.js';
import * as tts from '../../src/tts.js';
import {
  encodeInt16PcmToBase64,
  decodeBase64ToInt16Pcm,
  hasRemoteVoiceCapturePrime,
  resetRemoteVoiceClientForTesting,
} from '../../src/remote-voice-client.js';
import { createRemoteVoiceOpusEncoder } from '../../src/remote-voice-opus.js';
import type { SessionInfo } from '../../src/types.js';

const SLOW_IPC_MS = 400;
const FIRST_PCM = new Int16Array([120, -120, 230, -230]);
const remoteProvider: RemoteVoiceProviderInfo = {
  deviceId: 'test-remote-voice', displayName: 'Test remote voice',
  model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR', ready: true, busy: false,
  shareScope: 'account', isOwnDevice: true,
};
const session: SessionInfo = {
  name: 'deck_main', project: 'main', role: 'main', agentType: 'claude-code-sdk',
  state: 'idle', runtimeType: 'transport', projectDir: '/test/voice',
};

function delay<T>(value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), SLOW_IPC_MS));
}

function pointer(target: EventTarget, type: 'down' | 'up' | 'cancel', id = 1) {
  // jsdom may lack lowercase handler properties for Preact's delegated pointer
  // events. The composer uses native listeners, so its names are always lower-case.
  const eventName = target instanceof HTMLElement && target.matches('.voice-overlay-mic')
    && !('onpointer' + type in target)
    ? 'Pointer' + type[0].toUpperCase() + type.slice(1)
    : 'pointer' + type;
  fireEvent(target, Object.assign(new Event(eventName, { bubbles: true, cancelable: true }), {
    pointerId: id, pointerType: 'touch', isPrimary: true, button: 0,
    buttons: type === 'down' ? 1 : 0, clientX: 160, clientY: 500,
  }));
}

describe('hold-to-talk latency regression lock (real composer, overlay and voice clients)', () => {
  const listeners = new Map<string, Set<(event: any) => void>>();
  let capturing = false;
  let permission: 'granted' | 'denied' = 'granted';
  let startingTimes: number[] = [];
  let observedTouch: PropertyDescriptor | undefined;

  function emit(name: string, event: unknown) {
    for (const listener of listeners.get(name) ?? []) listener(event);
  }

  function clearStartEvidence() {
    startingTimes = [];
    for (const fn of [bridge.start, bridge.startWithoutPrompt, bridge.startRawPcmCapture,
      bridge.startRawPcmCaptureWithoutPrompt, bridge.checkPermissions, bridge.requestPermissions,
      bridge.addListener, platform.start, platform.requestPermissions]) fn.mockClear();
  }

  function expectImmediateStart(raw = false, startedAt = Date.now()) {
    const expected = raw ? bridge.startRawPcmCaptureWithoutPrompt : bridge.startWithoutPrompt;
    expect(expected).toHaveBeenCalledTimes(1);
    expect(raw ? bridge.startWithoutPrompt : bridge.startRawPcmCaptureWithoutPrompt).not.toHaveBeenCalled();
    expect(startingTimes).toEqual([startedAt]);
    expect(bridge.addListener).toHaveBeenCalled();
    expect(bridge.addListener.mock.invocationCallOrder.every(order => order < expected.mock.invocationCallOrder[0])).toBe(true);
    expect(bridge.checkPermissions).not.toHaveBeenCalled();
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(bridge.start).not.toHaveBeenCalled();
    expect(bridge.startRawPcmCapture).not.toHaveBeenCalled();
    expect(platform.start).not.toHaveBeenCalled();
    expect(platform.requestPermissions).not.toHaveBeenCalled();
  }

  function mountComposer() {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const quickData = {
      data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, loaded: true,
      recordHistory: vi.fn(), refresh: vi.fn(), addCommand: vi.fn(), addPhrase: vi.fn(),
      removeCommand: vi.fn(), removePhrase: vi.fn(),
    } as any;
    render(<SessionControls ws={ws} activeSession={session} quickData={quickData}
      sessions={[]} subSessions={[]} serverId="test-server" />);
    const input = document.querySelector('.controls-input') as HTMLElement;
    expect(input).not.toBeNull();
    return { input, ws };
  }

  async function prewarm() {
    const pending = VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
    // Mount may have a passive probe in flight. The forced refresh waits for
    // it and issues a fresh probe, each with a 400ms permission ACK.
    await vi.advanceTimersByTimeAsync(SLOW_IPC_MS * 3);
    await pending;
    clearStartEvidence();
  }

  function enableRemote() {
    const snapshot = { primaryDeviceId: remoteProvider.deviceId, providers: [remoteProvider], canManageServerSharing: false };
    resetRemoteVoiceClientForTesting({ ...snapshot, fetchedAt: Date.now() });
    api.fetchRemoteVoiceProviders.mockResolvedValue(snapshot);
  }

  beforeAll(async () => {
    // Warm up lazy libopus-wasm initialization under real timers so cold CI workers
    // cannot stall startRemoteVoiceSession's fake-timer WS connect window.
    const encoder = await createRemoteVoiceOpusEncoder();
    encoder?.free();
  });

  beforeEach(async () => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    VoiceInput.setVoiceRecognitionEngine('builtin');
    resetRemoteVoiceClientForTesting();
    await tts.__resetTtsForTests();
    FakeWebSocket.instances = [];
    listeners.clear();
    capturing = false;
    permission = 'granted';
    startingTimes = [];
    observedTouch = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [{ name: 'StreamingSpeech', methods: [
        { name: 'startWithoutPrompt' }, { name: 'startRawPcmCaptureWithoutPrompt' },
        { name: 'startRawPcmCapture' }, { name: 'stopRawPcmCapture' },
      ] }],
    });
    for (const b of [bridge, platform]) {
      for (const fn of Object.values(b)) fn.mockReset();
      b.available.mockResolvedValue({ available: true });
      b.prewarm.mockResolvedValue(undefined);
      b.performHaptic.mockResolvedValue(undefined);
      b.checkPermissions.mockImplementation(() => delay({ speechRecognition: permission }));
      b.requestPermissions.mockImplementation(() => delay({ speechRecognition: permission }));
    }
    // Register before the delayed ACK just as the native bridge does. Native
    // events may arrive immediately, before JS receives the removable handle.
    bridge.addListener.mockImplementation((name: string, listener: (event: any) => void) => {
      const group = listeners.get(name) ?? new Set();
      group.add(listener);
      listeners.set(name, group);
      return delay({ remove: async () => {
        group.delete(listener);
        if (group.size === 0 && listeners.get(name) === group) listeners.delete(name);
      } });
    });
    bridge.startWithoutPrompt.mockImplementation(async () => {
      startingTimes.push(Date.now());
      if (permission !== 'granted') throw new Error('Microphone permission denied');
      capturing = true;
      emit('listeningState', { status: 'started' });
    });
    bridge.startRawPcmCaptureWithoutPrompt.mockImplementation(async () => {
      startingTimes.push(Date.now());
      if (permission !== 'granted') throw new Error('Microphone permission denied');
      capturing = true;
    });
    bridge.stop.mockImplementation(async () => { capturing = false; });
    bridge.stopRawPcmCapture.mockImplementation(async () => { capturing = false; });
    api.fetchRemoteVoiceWsTicket.mockReset().mockResolvedValue({ ticket: 'test-ticket' });
    api.fetchRemoteVoiceProviders.mockReset().mockResolvedValue({ primaryDeviceId: null, providers: [] });
  });

  afterEach(async () => {
    cleanup();
    for (const socket of FakeWebSocket.instances) socket.close();
    const stopped = VoiceInput.stopListening({ abort: true });
    await vi.advanceTimersByTimeAsync(2_000);
    await stopped;
    resetRemoteVoiceClientForTesting();
    await tts.__resetTtsForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (observedTouch) Object.defineProperty(navigator, 'maxTouchPoints', observedTouch);
    else delete (navigator as { maxTouchPoints?: number }).maxTouchPoints;
    expect(capturing).toBe(false);
    expect(listeners.size).toBe(0);
  });

  it('starts local capture on the initial press and after five minutes of focused typing, before 400ms IPC ACKs', async () => {
    const { input } = mountComposer();
    await prewarm();
    const downAt = Date.now();
    pointer(input, 'down');
    expectImmediateStart(false, downAt);
    expect(capturing).toBe(true);
    await vi.advanceTimersByTimeAsync(80);
    pointer(window, 'up');
    await vi.advanceTimersByTimeAsync(SLOW_IPC_MS);
    expect(document.activeElement).toBe(input);
    expect(capturing).toBe(false);
    expect(listeners.size).toBe(0);

    await vi.advanceTimersByTimeAsync(301_000);
    expect(document.activeElement).toBe(input);
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    clearStartEvidence();
    pointer(input, 'down', 2);
    expectImmediateStart();
    emit('partialResults', { matches: ['opening words'], isFinal: false });
    await vi.advanceTimersByTimeAsync(175);
    expect(bridge.startWithoutPrompt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SLOW_IPC_MS);
    expect(document.querySelector('.voice-hold-hud-transcript')?.textContent).toContain('opening words');
    pointer(window, 'cancel', 2);
  });

  it.each(['uncached', 'denied'] as const)('keeps a short %s press prompt-free and focuses the composer', async (state) => {
    permission = state === 'denied' ? 'denied' : 'granted';
    const { input } = mountComposer();
    const pending = VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
    if (state === 'denied') {
      await vi.advanceTimersByTimeAsync(SLOW_IPC_MS * 3);
      await pending;
    }
    pointer(input, 'down');
    await vi.advanceTimersByTimeAsync(80);
    pointer(window, 'up');
    await vi.advanceTimersByTimeAsync(SLOW_IPC_MS * 3);
    await pending;
    expect(document.activeElement).toBe(input);
    for (const fn of [bridge.start, bridge.startWithoutPrompt, bridge.startRawPcmCapture,
      bridge.startRawPcmCaptureWithoutPrompt, bridge.requestPermissions,
      platform.start, platform.requestPermissions]) expect(fn).not.toHaveBeenCalled();
  });

  it('preserves background media and active TTS throughout the short-tap guard', async () => {
    const { input } = mountComposer();
    await prewarm();
    const video = document.createElement('video');
    Object.defineProperty(video, 'paused', { value: false });
    video.pause = vi.fn();
    document.body.appendChild(video);
    const synth = { speak: vi.fn(), cancel: vi.fn() };
    vi.stubGlobal('speechSynthesis', synth);
    vi.stubGlobal('SpeechSynthesisUtterance', class {
      lang = ''; rate = 1; onend = null; onerror = null;
      constructor(public text: string) {}
    });
    try {
      // Ordinary playback is not paused by the authorized speculative press.
      pointer(input, 'down');
      expectImmediateStart();
      await vi.advanceTimersByTimeAsync(80);
      pointer(window, 'up');
      await vi.advanceTimersByTimeAsync(SLOW_IPC_MS);
      expect(video.pause).not.toHaveBeenCalled();
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);

      await expect(tts.speakText('Playing', { messageId: 'latency-lock', lang: 'en-US' })).resolves.toEqual({ started: true });
      expect(tts.getTtsState().status).toBe('speaking');
      synth.cancel.mockClear();
      clearStartEvidence();
      pointer(input, 'down', 2);
      await vi.advanceTimersByTimeAsync(80);
      pointer(window, 'up', 2);
      expect(bridge.startWithoutPrompt).not.toHaveBeenCalled();
      expect(bridge.requestPermissions).not.toHaveBeenCalled();
      expect(synth.cancel).not.toHaveBeenCalled();
      expect(tts.getTtsState().status).toBe('speaking');
      expect(video.pause).not.toHaveBeenCalled();
    } finally { video.remove(); }
  });

  it('starts the VoiceOverlay mic on pointerdown and adopts early partials before listener ACK', async () => {
    render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    await prewarm();
    const mic = document.querySelector('.voice-overlay-mic') as HTMLElement;
    pointer(mic, 'down');
    expectImmediateStart();
    emit('partialResults', { matches: ['overlay opening words'], isFinal: false });
    await vi.advanceTimersByTimeAsync(350);
    expect(bridge.startWithoutPrompt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SLOW_IPC_MS);
    expect((document.querySelector('.voice-overlay-text') as HTMLTextAreaElement).value).toBe('overlay opening words');
    pointer(mic, 'up');
    await vi.advanceTimersByTimeAsync(0);
    expect(capturing).toBe(false);
  });

  async function connectRemote(index: number) {
    await vi.advanceTimersByTimeAsync(SLOW_IPC_MS + 1);
    expect(FakeWebSocket.instances).toHaveLength(index + 1);
    const socket = FakeWebSocket.instances[index];
    socket.emitOpen();
    const id = JSON.parse(socket.sent[0]).sessionId;
    socket.emitMessage({ type: 'voice.session.ready', sessionId: id });
    await vi.advanceTimersByTimeAsync(0);
    const samples = socket.sent.map(value => JSON.parse(value))
      .filter(frame => frame.type === 'voice.session.audio')
      .flatMap(frame => Array.from(decodeBase64ToInt16Pcm(frame.pcmBase64)));
    expect(samples).toEqual(Array.from(FIRST_PCM));
    return { socket, id };
  }

  function emitOpeningPcm() {
    emit(STREAMING_SPEECH_RAW_PCM_EVENT, { pcmBase64: encodeInt16PcmToBase64(FIRST_PCM), level: 0.5 });
  }

  it.each(['draining', 'dropping'] as const)('starts the next remote native mic at t=0 during predecessor %s and sends both opening phrases', async (phase) => {
    enableRemote();
    const { input, ws } = mountComposer();
    await prewarm();
    pointer(input, 'down');
    expectImmediateStart(true);
    emitOpeningPcm();
    await vi.advanceTimersByTimeAsync(175);
    const first = await connectRemote(0);
    first.socket.emitMessage({ type: 'voice.session.result', sessionId: first.id, text: 'first', isFinal: false });
    pointer(window, 'up');
    await vi.advanceTimersByTimeAsync(0);
    expect(capturing).toBe(false);
    expect(first.socket.sent.some(value => JSON.parse(value).type === 'voice.session.stop')).toBe(true);

    const finishFirst = () => {
      first.socket.emitMessage({ type: 'voice.session.result', sessionId: first.id, text: 'first opening and tail', isFinal: true });
      first.socket.emitMessage({ type: 'voice.session.end', sessionId: first.id });
    };
    if (phase === 'dropping') {
      finishFirst();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe(phase);

    clearStartEvidence();
    pointer(input, 'down', 2);
    expectImmediateStart(true);
    emitOpeningPcm();
    await vi.advanceTimersByTimeAsync(175);
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(bridge.startRawPcmCaptureWithoutPrompt).toHaveBeenCalledTimes(1);
    if (phase === 'draining') finishFirst();
    await vi.advanceTimersByTimeAsync(310);
    const expectedFirstText = phase === 'dropping' ? 'first opening and tail' : 'first';
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({ text: expectedFirstText }));

    const second = await connectRemote(1);
    second.socket.emitMessage({ type: 'voice.session.result', sessionId: second.id, text: 'second opening', isFinal: false });
    pointer(window, 'up', 2);
    await vi.advanceTimersByTimeAsync(0);
    second.socket.emitMessage({ type: 'voice.session.result', sessionId: second.id, text: 'second opening and tail', isFinal: true });
    second.socket.emitMessage({ type: 'voice.session.end', sessionId: second.id });
    await vi.advanceTimersByTimeAsync(310);
    expect(ws.sendSessionCommand.mock.calls.filter(([command]: string[]) => command === 'send')
      .map(([, payload]: [string, { text: string }]) => payload.text)).toEqual([expectedFirstText, 'second opening and tail']);
    expect(bridge.startRawPcmCaptureWithoutPrompt).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('stops hardware and removes remaining listeners after a rejected 400ms ACK (remote=%s)', async (raw) => {
    if (raw) enableRemote();
    await prewarm();
    bridge.addListener.mockImplementationOnce(() => new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Listener registration failed')), SLOW_IPC_MS);
    }));
    // Isolate the speculative capture itself so the pointer cancellation path
    // cannot hide a failure to clean up when the native listener ACK rejects.
    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    expectImmediateStart(raw);
    expect(capturing).toBe(true);
    await vi.advanceTimersByTimeAsync(SLOW_IPC_MS + 1);
    expect(capturing).toBe(false);
    expect(listeners.size).toBe(0);
    expect(raw ? bridge.stopRawPcmCapture : bridge.stop).toHaveBeenCalled();
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(hasRemoteVoiceCapturePrime()).toBe(false);
  });

  it.each([
    { raw: false, rejected: false }, { raw: false, rejected: true },
    { raw: true, rejected: false }, { raw: true, rejected: true },
  ])('cleans up revoked no-prompt start (remote=$raw, rejected ACK=$rejected)', async ({ raw, rejected }) => {
    if (raw) enableRemote();
    const { input } = mountComposer();
    await prewarm();
    permission = 'denied';
    if (rejected) {
      bridge.addListener.mockImplementationOnce(() => new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Listener registration failed')), SLOW_IPC_MS);
      }));
    }
    pointer(input, 'down');
    expectImmediateStart(raw);
    await vi.advanceTimersByTimeAsync(80);
    pointer(window, 'up');
    await vi.advanceTimersByTimeAsync(SLOW_IPC_MS + 1);
    expect(document.activeElement).toBe(input);
    expect(capturing).toBe(false);
    expect(listeners.size).toBe(0);
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(hasRemoteVoiceCapturePrime()).toBe(false);
  });

  it('skips blocking @capgo system prime on quick composer tap while allowing >=350ms hold, and defers stop/cancel off synchronous el.focus() for StreamingSpeech & remote', async () => {
    // 1. @capgo 'system' engine: quick tap must NOT start/stop @capgo on main thread, while >=350ms hold still starts cleanly.
    VoiceInput.setVoiceRecognitionEngine('system');
    platform.addListener.mockImplementation(async (name: string, listener: (event: any) => void) => {
      const group = listeners.get(name) ?? new Set();
      group.add(listener);
      listeners.set(name, group);
      return {
        remove: async () => {
          group.delete(listener);
          if (group.size === 0 && listeners.get(name) === group) listeners.delete(name);
        },
      };
    });
    platform.start.mockImplementation(async () => {
      capturing = true;
      emit('listeningState', { status: 'started' });
    });
    platform.stop.mockImplementation(async () => {
      capturing = false;
    });
    try {
      const { input } = mountComposer();
      await prewarm();
      clearStartEvidence();
      platform.stop.mockClear();

      // Quick tap (<350ms) -> 0 calls to platform.start/stop or bridge.startWithoutPrompt!
      pointer(input, 'down', 51);
      expect(platform.start).not.toHaveBeenCalled();
      expect(bridge.startWithoutPrompt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(80);
      pointer(window, 'up', 51);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(platform.start).not.toHaveBeenCalled();
      expect(platform.stop).not.toHaveBeenCalled();

      // Hold >=350ms -> still starts @capgo cleanly!
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);
      pointer(input, 'down', 52);
      expect(platform.start).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(350);
      expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(SLOW_IPC_MS + 1);
      expect(platform.start).toHaveBeenCalledTimes(1);
      expect(capturing).toBe(true);
      pointer(window, 'up', 52);
      await vi.advanceTimersByTimeAsync(SLOW_IPC_MS + 310);
      expect(platform.stop).toHaveBeenCalled();
      expect(capturing).toBe(false);
    } finally {
      VoiceInput.setVoiceRecognitionEngine('builtin');
      cleanup();
    }

    // 2. StreamingSpeech ('builtin'): keeps t=0 prime AND defers cancel/stop off synchronous el.focus().
    const { input: builtinInput } = mountComposer();
    await prewarm();
    clearStartEvidence();
    pointer(builtinInput, 'down', 61);
    expectImmediateStart(false);
    await vi.advanceTimersByTimeAsync(80);
    pointer(window, 'up', 61);
    expect(document.activeElement).toBe(builtinInput);
    expect(bridge.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.stop).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SLOW_IPC_MS + 1);
    expect(capturing).toBe(false);
    cleanup();

    // 3. Online remote voice: keeps t=0 prime AND defers stopRawPcmCapture off synchronous el.focus().
    enableRemote();
    const { input: remoteInput } = mountComposer();
    await prewarm();
    clearStartEvidence();
    pointer(remoteInput, 'down', 62);
    expectImmediateStart(true);
    await vi.advanceTimersByTimeAsync(80);
    pointer(window, 'up', 62);
    expect(document.activeElement).toBe(remoteInput);
    expect(bridge.stopRawPcmCapture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.stopRawPcmCapture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SLOW_IPC_MS + 1);
    expect(capturing).toBe(false);
  });
});
