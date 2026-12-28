/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';

const speechApi = vi.hoisted(() => ({
  available: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  addListener: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
}));

const streamingApi = vi.hoisted(() => ({
  available: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  addListener: vi.fn(),
  prewarm: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  performHaptic: vi.fn(),
  startWithoutPrompt: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({ registerPlugin: vi.fn(() => streamingApi) }));

vi.mock('@capgo/capacitor-speech-recognition', () => ({
  SpeechRecognition: speechApi,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts?.error ? `${key}:${opts.error}` : key),
  }),
}));

vi.mock('../../src/screen-awake.js', () => ({
  holdScreenAwake: () => () => {},
}));

type VoiceInputModule = typeof import('../../src/components/VoiceInput.js');

let VoiceInput: VoiceInputModule;
let listeners: Record<string, (data: any) => void>;

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
  listeners = {};
  speechApi.available.mockReset().mockResolvedValue({ available: true });
  speechApi.checkPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
  speechApi.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
  speechApi.addListener.mockReset().mockImplementation(async (eventName: string, handler: (data: any) => void) => {
    listeners[eventName] = handler;
    return { remove: vi.fn(async () => undefined) };
  });
  speechApi.start.mockReset().mockResolvedValue({});
  speechApi.stop.mockReset().mockResolvedValue(undefined);
  streamingApi.available.mockReset().mockResolvedValue({ available: true });
  streamingApi.checkPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
  streamingApi.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
  streamingApi.addListener.mockReset().mockImplementation(async (eventName: string, handler: (data: any) => void) => {
    listeners[eventName] = handler;
    return { remove: vi.fn(async () => undefined) };
  });
  streamingApi.prewarm.mockReset().mockResolvedValue(undefined);
  streamingApi.start.mockReset().mockResolvedValue({});
  streamingApi.stop.mockReset().mockResolvedValue(undefined);
  streamingApi.performHaptic.mockReset().mockResolvedValue(undefined);
  streamingApi.startWithoutPrompt.mockReset().mockResolvedValue({});
  localStorage.clear();
  VoiceInput = await import('../../src/components/VoiceInput.js');
});

describe('VoiceInput', () => {
  it('opens the native prime before listener ACKs and retains early transcript without permission IPC', async () => {
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'startWithoutPrompt' }] }],
    });
    await VoiceInput.prewarm({ requestPermission: false });
    streamingApi.checkPermissions.mockClear();
    const listenerAck = deferred<{ remove: () => Promise<void> }>();
    streamingApi.addListener.mockImplementation((eventName, handler) => {
      listeners[eventName] = handler;
      return listenerAck.promise;
    });
    streamingApi.startWithoutPrompt.mockImplementation(async () => {
      listeners.partialResults?.({ matches: ['opening words'], isFinal: false });
      return {};
    });

    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    expect(streamingApi.startWithoutPrompt).toHaveBeenCalledTimes(1);
    expect(streamingApi.checkPermissions).not.toHaveBeenCalled();
    expect(streamingApi.requestPermissions).not.toHaveBeenCalled();
    listenerAck.resolve({ remove: async () => {} });
    const onResult = vi.fn();
    await expect(VoiceInput.startListening(onResult)).resolves.toBe(true);
    expect(onResult).toHaveBeenCalledWith('opening words', false);
    expect(streamingApi.start).not.toHaveBeenCalled();
    await VoiceInput.stopListening({ abort: true });

    // A stale grant cannot open permission UI: the new entrypoint rejects atomically.
    await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
    streamingApi.startWithoutPrompt.mockRejectedValueOnce(new Error('Microphone permission denied'));
    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    await waitFor(() => expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false));
    expect(streamingApi.requestPermissions).not.toHaveBeenCalled();
    expect(streamingApi.start).not.toHaveBeenCalled();
  });

  it('aborts the prior unstarted session when startListening is called again and routes partials only to the latest caller', async () => {
    const started1 = deferred<Record<string, never>>();
    const started2 = deferred<Record<string, never>>();
    speechApi.start.mockReturnValueOnce(started1.promise).mockReturnValueOnce(started2.promise);
    const firstResult = vi.fn();
    const latestResult = vi.fn();

    const firstStart = VoiceInput.startListening(firstResult);
    const latestStart = VoiceInput.startListening(latestResult);

    await waitFor(() => expect(speechApi.start).toHaveBeenCalledTimes(1));
    started2.resolve({});
    started1.resolve({});
    listeners.partialResults({ matches: ['hello'] });

    await expect(firstStart).resolves.toBe(false);
    await expect(latestStart).resolves.toBe(true);
    expect(firstResult).not.toHaveBeenCalled();
    expect(latestResult).toHaveBeenCalledWith('hello', false);
    expect(VoiceInput.isListening()).toBe(true);
  });

  it('keeps full cumulative bilingual results and the offline final marker', async () => {
    const onResult = vi.fn();
    await VoiceInput.startListening(onResult);
    listeners.partialResults({ matches: ['你好 hello'], isFinal: false });
    listeners.partialResults({ matches: ['你好 hello world'], isFinal: true });
    expect(onResult.mock.calls).toEqual([['你好 hello', false], ['你好 hello world', true]]);
    await VoiceInput.stopListening();
  });

  it('keeps the final listener until native stop has drained the last word', async () => {
    const stopped = deferred<void>();
    speechApi.stop.mockReturnValueOnce(stopped.promise);
    const onResult = vi.fn();
    await VoiceInput.startListening(onResult);
    const stopping = VoiceInput.stopListening();
    listeners.partialResults({ matches: ['请上传 GitHub'], isFinal: true });
    expect(onResult).toHaveBeenLastCalledWith('请上传 GitHub', true);
    stopped.resolve();
    await stopping;
    listeners.partialResults({ matches: ['stale'], isFinal: true });
    expect(onResult).toHaveBeenCalledTimes(1);
  });

  it('syncs native stopped events back to the listening state callback', async () => {
    const onListeningChange = vi.fn();

    await expect(VoiceInput.startListening(vi.fn(), onListeningChange)).resolves.toBe(true);
    expect(VoiceInput.isListening()).toBe(true);

    listeners.listeningState({ status: 'stopped' });

    await waitFor(() => expect(onListeningChange).toHaveBeenLastCalledWith(false));
    expect(VoiceInput.isListening()).toBe(false);
  });

  it('reports permission_denied when microphone permission is not granted', async () => {
    speechApi.requestPermissions.mockResolvedValueOnce({ speechRecognition: 'denied' });
    const onError = vi.fn();
    VoiceInput.onRecognitionError(onError);

    await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(false);
    expect(onError).toHaveBeenCalledWith('permission_denied');
    expect(VoiceInput.getLastError()).toBe('permission_denied');
    VoiceInput.onRecognitionError(null);
  });

  it('forwards native recognitionError events to error listeners, detaches the dying stop drain, and starts fresh immediately', async () => {
    const drain = deferred<void>();
    speechApi.stop.mockReturnValueOnce(drain.promise);
    const onError = vi.fn();
    const firstPartials = vi.fn();
    const secondPartials = vi.fn();
    VoiceInput.onRecognitionError(onError);

    await expect(VoiceInput.startListening(firstPartials)).resolves.toBe(true);
    expect(speechApi.start).toHaveBeenCalledTimes(1);

    // Native emits recognitionError before endCapture's serial worker drain and stopped event
    listeners.recognitionError?.({ message: 'Offline audio conversion failed: format mismatch' });

    expect(onError).toHaveBeenCalledWith('Offline audio conversion failed: format mismatch');
    expect(VoiceInput.getLastError()).toBe('Offline audio conversion failed: format mismatch');
    expect(VoiceInput.isListening()).toBe(false);
    expect(speechApi.stop).toHaveBeenCalledTimes(1);

    // Retrying immediately before stop drain resolves aborts/detaches the dying drain and starts session 2 right away
    const retryPromise = VoiceInput.startListening(secondPartials);
    await expect(retryPromise).resolves.toBe(true);
    expect(speechApi.start).toHaveBeenCalledTimes(2);
    expect(VoiceInput.isListening()).toBe(true);

    // Late drain completion from old session must not clobber the fresh session
    drain.resolve();
    listeners.partialResults?.({ matches: ['fresh session speech'], isFinal: true });
    expect(firstPartials).not.toHaveBeenCalled();
    expect(secondPartials).toHaveBeenLastCalledWith('fresh session speech', true);

    await VoiceInput.stopListening();
    VoiceInput.onRecognitionError(null);
  });

  it('integrates real VoiceOverlay + real VoiceInput across recognitionError -> immediate Retry without waiting on prior stop drain', async () => {
    vi.useFakeTimers();
    try {
      const drain = deferred<void>();
      speechApi.stop.mockReturnValueOnce(drain.promise);
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');

      render(h(VoiceOverlay, {
        open: true,
        initialText: '',
        onSend: () => 'accepted',
        onClose: () => {},
      }));
      await vi.advanceTimersByTimeAsync(150);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(true);

      listeners.partialResults?.({ matches: ['hello'], isFinal: false });
      listeners.recognitionError?.({ message: 'Offline audio conversion failed: test' });
      await vi.advanceTimersByTimeAsync(0);

      expect(document.querySelector('[role="alert"]')?.textContent).toContain('Offline audio conversion failed: test');
      expect(speechApi.stop).toHaveBeenCalledTimes(1);

      // Click Retry while native stop drain is still hung -> immediately starts fresh without waiting on drain
      const retryBtn = document.querySelector('.voice-overlay-retry') as HTMLElement;
      fireEvent.click(retryBtn);
      await vi.advanceTimersByTimeAsync(0);

      expect(speechApi.start).toHaveBeenCalledTimes(2);
      expect(VoiceInput.isListening()).toBe(true);
      expect(document.querySelector('[role="alert"]')).toBeNull();

      drain.resolve();
      await vi.advanceTimersByTimeAsync(0);

      listeners.partialResults?.({ matches: ['next phrase'], isFinal: true });
      const ta = document.querySelector('textarea') as HTMLTextAreaElement;
      expect(ta.value).toBe('hello next phrase');
    } finally {
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('VoiceOverlay + VoiceInput native: stays in voice.starting while speechApi.start is pending and promotes cleanly on listeningState: started', async () => {
    vi.useFakeTimers();
    try {
      const startGate = deferred<void>();
      speechApi.start.mockReturnValueOnce(startGate.promise);
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');

      render(h(VoiceOverlay, {
        open: true,
        initialText: '',
        onSend: () => 'accepted',
        onClose: () => {},
      }));
      await vi.advanceTimersByTimeAsync(150);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(false);

      const status = document.querySelector('.voice-overlay-status [role="status"]') as HTMLElement;
      const mic = document.querySelector('.voice-overlay-mic') as HTMLButtonElement;
      expect(status.textContent).toBe('voice.starting');
      expect(mic.classList.contains('voice-overlay-mic-active')).toBe(false);

      listeners.listeningState?.({ status: 'started' });
      startGate.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(VoiceInput.isListening()).toBe(true);
      expect(status.textContent).toBe('voice.listening');
      expect(mic.classList.contains('voice-overlay-mic-active')).toBe(true);

      listeners.partialResults?.({ matches: ['native confirmed'], isFinal: false });
      await vi.advanceTimersByTimeAsync(0);
      expect((document.querySelector('.voice-overlay-text') as HTMLTextAreaElement).value).toBe('native confirmed');
      expect(status.textContent).toBe('voice.recognizing');
    } finally {
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('initializes VoiceOverlay waveform bars at 0 (2px idle height), animates on audioLevel > 0.01, resets to 0 on stop, and isolates stale audioLevel events during stop drain', async () => {
    vi.useFakeTimers();
    try {
      const stopDrain = deferred<void>();
      speechApi.stop.mockReturnValueOnce(stopDrain.promise);
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');

      render(h(VoiceOverlay, {
        open: true,
        initialText: '',
        onSend: () => 'accepted',
        onClose: () => {},
      }));

      // 1. Initial idle bars are fill(0) -> GPU scaleY equivalent to 2px (2 + 0 * 44 of 46px), opacity 0.15
      const getBarHeights = () =>
        Array.from(document.querySelectorAll('.voice-waveform-bar')).map((el) => {
          const match = /scaleY\(([^)]+)\)/.exec((el as HTMLElement).style.transform);
          return match ? parseFloat(match[1]!) * 46 : NaN;
        });
      expect(getBarHeights()).toHaveLength(48);
      getBarHeights().forEach((h) => expect(h).toBeCloseTo(2, 2));

      await vi.advanceTimersByTimeAsync(150);
      expect(speechApi.start).toHaveBeenCalledTimes(1);

      // 2. First active audioLevel > 0.01 triggers isEmpty initial burst across all 48 bars (within 2px..46px)
      listeners.audioLevel?.({ level: 0.5 });
      await vi.advanceTimersByTimeAsync(0);
      const burstHeights = getBarHeights();
      expect(burstHeights.every((h) => h > 2 && h <= 46)).toBe(true);

      // 3. Subsequent audioLevel events shift the normalized waveform smoothly and clamp out-of-range values to <= 46px
      listeners.audioLevel?.({ level: 0.02 });
      await vi.advanceTimersByTimeAsync(0);
      expect(getBarHeights().at(-1)).toBeGreaterThan(10);

      listeners.audioLevel?.({ level: 0.25 });
      await vi.advanceTimersByTimeAsync(0);
      expect(getBarHeights().at(-1)).toBeCloseTo(2 + VoiceInput.normalizeVoiceWaveformLevel(0.25) * 44, 2);

      listeners.audioLevel?.({ level: 3.0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(getBarHeights().at(-1)).toBeCloseTo(46, 2);

      // 4. Tapping mic to stop immediately suppresses stale native audioLevel events during final stop drain,
      //    and resets waveform bars back to 2px (fill(0)) once stop completes.
      const micBtn = document.querySelector('.voice-overlay-mic') as HTMLElement;
      fireEvent.click(micBtn);
      await vi.advanceTimersByTimeAsync(0);

      const heightsBeforeStaleEvent = getBarHeights();
      listeners.audioLevel?.({ level: 0.9 });
      await vi.advanceTimersByTimeAsync(0);
      expect(getBarHeights()).toEqual(heightsBeforeStaleEvent);

      stopDrain.resolve();
      await vi.advanceTimersByTimeAsync(0);
      getBarHeights().forEach((h) => expect(h).toBeCloseTo(2, 2));
    } finally {
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('detaches a slow native stop() immediately on fresh start without timing out, and still surfaces genuine stop errors', async () => {
    vi.useFakeTimers();
    try {
      const slowStop = deferred<void>();
      const onErr = vi.fn();
      speechApi.stop.mockReturnValueOnce(slowStop.promise).mockResolvedValue(undefined);

      await expect(VoiceInput.startListening(vi.fn(), undefined, onErr)).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);

      const stopping = VoiceInput.stopListening();
      expect(VoiceInput.isListening()).toBe(false);

      // Fresh start unconditionally detaches prior slow stop and starts immediately without waiting 15s.
      const resumed = VoiceInput.startListening(vi.fn(), undefined, onErr);
      await expect(resumed).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      expect(VoiceInput.isListening()).toBe(true);
      expect(onErr).not.toHaveBeenCalled();
      expect(VoiceInput.getLastError()).toBeNull();

      slowStop.resolve();
      await stopping;

      // Genuine native stop rejection STILL surfaces the underlying error.
      speechApi.stop.mockRejectedValueOnce(new Error('native decoder error'));
      await VoiceInput.stopListening();
      expect(onErr).toHaveBeenCalledWith('native decoder error');
      expect(VoiceInput.getLastError()).toBe('native decoder error');
    } finally {
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('never times out during a 60s silent hold with zero recognition partials', async () => {
    vi.useFakeTimers();
    try {
      const onResult = vi.fn();
      const onErr = vi.fn();
      await expect(VoiceInput.startListening(onResult, undefined, onErr)).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);

      for (let i = 0; i < 6; i++) {
        listeners.audioLevel?.({ level: 0 });
        await vi.advanceTimersByTimeAsync(10_000);
      }

      expect(VoiceInput.isListening()).toBe(true);
      expect(onErr).not.toHaveBeenCalled();
      expect(VoiceInput.getLastError()).toBeNull();
      expect(onResult).not.toHaveBeenCalled();
    } finally {
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('VoiceOverlay + VoiceInput: coalesces Pause->Mic during slow drain, cancels queued resume on Send, and avoids false error on Pause during warmup', async () => {
    vi.useFakeTimers();
    try {
      const permGate = deferred<{ speechRecognition: string }>();
      speechApi.requestPermissions
        .mockReturnValueOnce(permGate.promise)
        .mockResolvedValue({ speechRecognition: 'granted' });
      const onSend = vi.fn(() => 'accepted' as const);
      const onClose = vi.fn();
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');

      const view = render(h(VoiceOverlay, {
        open: true,
        initialText: '',
        onSend,
        onClose,
      }));
      await vi.advanceTimersByTimeAsync(150);
      expect(speechApi.requestPermissions).toHaveBeenCalledTimes(1);

      // Pause while warmup/permission is still in flight: no false permission_denied alert
      const micBtn = document.querySelector('.voice-overlay-mic') as HTMLElement;
      fireEvent.click(micBtn);
      permGate.resolve({ speechRecognition: 'granted' });
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[role="alert"]')).toBeNull();

      // Resume listening and capture speech
      fireEvent.click(micBtn);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      listeners.partialResults?.({ matches: ['first sentence'], isFinal: false });

      // Tap Pause -> slow native drain blocks stop()
      const slowStop1 = deferred<void>();
      speechApi.stop.mockReturnValueOnce(slowStop1.promise);
      fireEvent.click(micBtn);
      await vi.advanceTimersByTimeAsync(400);

      // Tap Mic while slow stop drain is still in flight -> immediately detaches drain and starts fresh
      fireEvent.click(micBtn);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      expect(VoiceInput.isListening()).toBe(true);

      // Late old stop settling must not affect the new recording
      slowStop1.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(VoiceInput.isListening()).toBe(true);

      // Now capture speech and Send cleanly
      listeners.partialResults?.({ matches: ['second sentence'], isFinal: true });
      const sendBtn = document.querySelector('.voice-overlay-send') as HTMLElement;
      fireEvent.click(sendBtn);
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith('first sentence second sentence');
      expect(onClose).toHaveBeenCalledTimes(1);
      view.unmount();
    } finally {
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('VoiceOverlay + VoiceInput: sends immediately when already paused and recovers when native stop() rejects', async () => {
    vi.useFakeTimers();
    try {
      const onSend = vi.fn(() => 'accepted' as const);
      const onClose = vi.fn();
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');

      const view = render(h(VoiceOverlay, {
        open: true,
        initialText: '',
        onSend,
        onClose,
      }));
      await vi.advanceTimersByTimeAsync(150);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      listeners.partialResults?.({ matches: ['captured text'], isFinal: true });

      // If native stop() rejects on Pause, Pause stops capture, preserves draft, shows alert, and recovers cleanly
      speechApi.stop.mockRejectedValueOnce(new Error('native stop transient error'));
      const micBtn = document.querySelector('.voice-overlay-mic') as HTMLElement;
      fireEvent.click(micBtn);
      await vi.advanceTimersByTimeAsync(0);
      expect(VoiceInput.isListening()).toBe(false);
      expect(document.querySelector('[role="alert"]')?.textContent).toContain('native stop transient error');
      expect((document.querySelector('.voice-overlay-text') as HTMLTextAreaElement).value).toBe('captured text');

      // Pause then Mic clears the error and works normally afterward
      fireEvent.click(micBtn);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      expect(VoiceInput.isListening()).toBe(true);

      // Pause cleanly and wait for drain, then Send does not invoke another redundant stop()
      fireEvent.click(micBtn);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.stop).toHaveBeenCalledTimes(2);

      const sendBtn = document.querySelector('.voice-overlay-send') as HTMLElement;
      fireEvent.click(sendBtn);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.stop).toHaveBeenCalledTimes(2);
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith('captured text');
      expect(onClose).toHaveBeenCalledTimes(1);
      view.unmount();
    } finally {
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('VoiceOverlay + VoiceInput: slow native final past 15s waits cleanly without timeout alert and sends merged final tail once', async () => {
    vi.useFakeTimers();
    const drain = deferred<void>();
    speechApi.stop.mockReturnValueOnce(drain.promise).mockResolvedValue(undefined);
    const onSend = vi.fn(() => 'accepted' as const);
    const onClose = vi.fn();
    try {
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');
      const view = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      expect(speechApi.start).toHaveBeenCalledTimes(1);

      listeners.partialResults?.({ matches: ['recognized prefix'], isFinal: false });
      await vi.advanceTimersByTimeAsync(0);

      fireEvent.click(document.querySelector('.voice-overlay-send') as HTMLElement);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(onSend).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect((document.querySelector('.voice-overlay-text') as HTMLTextAreaElement).value).toBe('recognized prefix');

      // Late native final arrives after >15s cold decode -> merges tail and sends cleanly without error.
      listeners.partialResults?.({ matches: ['recognized prefix with final tail'], isFinal: true });
      drain.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith('recognized prefix with final tail');
      expect(onClose).toHaveBeenCalledTimes(1);
      view.unmount();
    } finally {
      drain.resolve();
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('VoiceOverlay + VoiceInput: slow final within 4s sends merged final tail exactly once without alert', async () => {
    vi.useFakeTimers();
    const drain = deferred<void>();
    speechApi.stop.mockReturnValueOnce(drain.promise).mockResolvedValue(undefined);
    const onSend = vi.fn(() => 'accepted' as const);
    const onClose = vi.fn();
    try {
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');
      const view = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);

      listeners.partialResults?.({ matches: ['recognized prefix'], isFinal: false });
      await vi.advanceTimersByTimeAsync(0);
      fireEvent.click(document.querySelector('.voice-overlay-send') as HTMLElement);
      await vi.advanceTimersByTimeAsync(500);
      expect(onSend).not.toHaveBeenCalled();

      listeners.partialResults?.({ matches: ['recognized prefix with final tail'], isFinal: true });
      drain.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith('recognized prefix with final tail');
      expect(onClose).toHaveBeenCalledTimes(1);
      view.unmount();
    } finally {
      drain.resolve();
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('VoiceOverlay + VoiceInput: queued Pause->Mic resume and notepad review respect drain failure without masking alert or clearing draft', async () => {
    vi.useFakeTimers();
    const slowDrain = deferred<void>();
    speechApi.stop
      .mockReturnValueOnce(slowDrain.promise)
      .mockRejectedValueOnce(new Error('review stop failed'))
      .mockResolvedValue(undefined);
    const onSend = vi.fn(() => 'accepted' as const);
    const onClose = vi.fn();
    try {
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');
      const view = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      listeners.partialResults?.({ matches: ['draft text'], isFinal: false });

      // Pause -> Mic while slow drain is pending immediately starts fresh without waiting on slowDrain
      const micBtn = document.querySelector('.voice-overlay-mic') as HTMLElement;
      fireEvent.click(micBtn);
      await vi.advanceTimersByTimeAsync(200);
      fireEvent.click(micBtn);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect((document.querySelector('.voice-overlay-text') as HTMLTextAreaElement).value).toBe('draft text');

      slowDrain.resolve();
      await vi.advanceTimersByTimeAsync(0);

      // Switch to notepad cleanly -> Send/openReview hits genuine stop rejection
      fireEvent.click(document.querySelector('.voice-notepad-toggle') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      listeners.partialResults?.({ matches: ['notepad line'], isFinal: true });

      fireEvent.click(document.querySelector('.voice-overlay-send') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);

      expect(document.querySelector('.voice-notepad-review')).toBeNull();
      expect(onSend).not.toHaveBeenCalled();
      expect(document.querySelector('[role="alert"]')?.textContent).toContain('review stop failed');
      expect((document.querySelector('.voice-overlay-text') as HTMLTextAreaElement).value).toContain('notepad line');
      view.unmount();
    } finally {
      slowDrain.resolve();
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('VoiceOverlay + VoiceInput: sends immediately when Pro polishTranscript stalls 1500ms, polishes asynchronously when idle after stop, and never overwrites manual edits', async () => {
    vi.useFakeTimers();
    const pendingPolish = deferred<{ text: string }>();
    const polishTranscript = vi.fn(() => pendingPolish.promise);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          polishTranscript,
        },
      },
    });

    try {
      const onSend = vi.fn(() => 'accepted' as const);
      const onClose = vi.fn();
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');

      // 1. Direct Send while listening must NOT wait for 1500ms Pro polish
      const directView = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      listeners.partialResults?.({ matches: ['direct send words'], isFinal: true });

      fireEvent.click(document.querySelector('.voice-overlay-send') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith('direct send words');
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(polishTranscript).not.toHaveBeenCalled();
      directView.unmount();
      cleanup();

      // 2. Stop -> background polish starts non-blockingly -> tapping Send BEFORE polish resolves still fires immediately without 1500ms stall
      onSend.mockClear();
      onClose.mockClear();
      polishTranscript.mockClear();
      const stallPolish = deferred<{ text: string }>();
      polishTranscript.mockReturnValueOnce(stallPolish.promise);

      const pausedSendView = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      listeners.partialResults?.({ matches: ['uh raw words'], isFinal: true });

      fireEvent.click(document.querySelector('.voice-overlay-mic') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(polishTranscript).toHaveBeenCalledTimes(1);
      expect(polishTranscript).toHaveBeenCalledWith({ text: 'uh raw words' });

      // Tapping Send while stallPolish is STILL unresolved fires synchronously with zero AI wait
      fireEvent.click(document.querySelector('.voice-overlay-send') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith('uh raw words');
      expect(onClose).toHaveBeenCalledTimes(1);
      stallPolish.resolve({ text: 'Polished too late' });
      await vi.advanceTimersByTimeAsync(0);
      pausedSendView.unmount();
      cleanup();

      // 3. When user stays idle after stopping, async Pro polish updates the textarea and sends polished text cleanly
      onSend.mockClear();
      onClose.mockClear();
      polishTranscript.mockClear();
      const idlePolish = deferred<{ text: string }>();
      polishTranscript.mockReturnValueOnce(idlePolish.promise);

      const idleView = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      listeners.partialResults?.({ matches: ['um check the build'], isFinal: true });

      fireEvent.click(document.querySelector('.voice-overlay-mic') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      const ta = document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
      expect(ta.value).toBe('um check the build');

      idlePolish.resolve({ text: 'Check the build.' });
      await vi.advanceTimersByTimeAsync(0);
      expect(ta.value).toBe('Check the build.');

      fireEvent.click(document.querySelector('.voice-overlay-send') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).toHaveBeenCalledWith('Check the build.');
      idleView.unmount();
      cleanup();

      // 4. Manual edit while background polish is in-flight cancels/discards stale polish result
      onSend.mockClear();
      onClose.mockClear();
      polishTranscript.mockClear();
      const editRacePolish = deferred<{ text: string }>();
      polishTranscript.mockReturnValueOnce(editRacePolish.promise);

      const editView = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      listeners.partialResults?.({ matches: ['initial voice'], isFinal: true });
      fireEvent.click(document.querySelector('.voice-overlay-mic') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(polishTranscript).toHaveBeenCalledTimes(1);

      const editTa = document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
      editTa.value = 'initial voice user edit';
      fireEvent.input(editTa);
      editRacePolish.resolve({ text: 'Initial voice.' });
      await vi.advanceTimersByTimeAsync(0);
      expect(editTa.value).toBe('initial voice user edit');
      editView.unmount();
      cleanup();

      // 5. Notepad openReview preserves synchronous Pro polish before showing review transcript
      polishTranscript.mockReset();
      polishTranscript.mockResolvedValueOnce({ text: 'Polished notepad summary.' });
      const notepadView = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      fireEvent.click(document.querySelector('.voice-notepad-toggle') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      listeners.partialResults?.({ matches: ['notepad raw notes'], isFinal: true });
      fireEvent.click(document.querySelector('.voice-overlay-send') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      const reviewTa = document.querySelector('.voice-notepad-review-transcript') as HTMLTextAreaElement;
      expect(reviewTa).not.toBeNull();
      expect(reviewTa.value).toBe('Polished notepad summary.');
      notepadView.unmount();
    } finally {
      pendingPolish.resolve({ text: '' });
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('VoiceOverlay + VoiceInput: cancels polish on manual edit during stop drain, deduplicates unchanged in-flight/notepad polish, and runs idle polish after natural stopped end', async () => {
    vi.useFakeTimers();
    const polishTranscript = vi.fn();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          polishTranscript,
        },
      },
    });

    try {
      const onSend = vi.fn(() => 'accepted' as const);
      const onClose = vi.fn();
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');

      // 1. User manually edits textarea during pending stop drain -> must cancel polish on stop completion
      const stopDrain = deferred<void>();
      speechApi.stop.mockReturnValueOnce(stopDrain.promise).mockResolvedValue(undefined);
      const drainView = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      listeners.partialResults?.({ matches: ['spoken draft'], isFinal: true });

      fireEvent.click(document.querySelector('.voice-overlay-mic') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      const drainTa = document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
      expect(drainTa.readOnly).toBe(false);

      // Edit BEFORE stopDrain resolves:
      drainTa.value = 'spoken draft edited before ack';
      fireEvent.input(drainTa);
      stopDrain.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(polishTranscript).not.toHaveBeenCalled();
      expect(drainTa.value).toBe('spoken draft edited before ack');
      drainView.unmount();
      cleanup();

      // 2. Same unchanged text in-flight dedup across Restart->0-words->Stop and Notepad->openReview
      onSend.mockClear();
      onClose.mockClear();
      polishTranscript.mockReset();
      const sharedPending = deferred<{ text: string }>();
      polishTranscript.mockReturnValue(sharedPending.promise);

      const dedupView = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      listeners.partialResults?.({ matches: ['uh unchanged phrase'], isFinal: true });

      // First stop launches native polish once
      fireEvent.click(document.querySelector('.voice-overlay-mic') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(polishTranscript).toHaveBeenCalledTimes(1);

      // Restart and immediately stop without speaking new words while sharedPending is STILL in-flight
      fireEvent.click(document.querySelector('.voice-overlay-mic') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.start).toHaveBeenCalled();
      fireEvent.click(document.querySelector('.voice-overlay-mic') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(polishTranscript).toHaveBeenCalledTimes(1);

      // Resolve shared in-flight polish -> applies to 2nd stop's live token
      sharedPending.resolve({ text: 'Unchanged phrase.' });
      await vi.advanceTimersByTimeAsync(0);
      const dedupTa = document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
      expect(dedupTa.value).toBe('Unchanged phrase.');

      // Switch to notepad without adding words and open review -> reuses polished transcript, ZERO duplicate call
      fireEvent.click(document.querySelector('.voice-notepad-toggle') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      fireEvent.click(document.querySelector('.voice-overlay-send') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(polishTranscript).toHaveBeenCalledTimes(1);
      expect((document.querySelector('.voice-notepad-review-transcript') as HTMLTextAreaElement).value).toBe('Unchanged phrase.');
      dedupView.unmount();
      cleanup();

      // 2b. Even if sharedPending is still in-flight when entering Notepad -> openReview reuses the SAME pending promise
      polishTranscript.mockReset();
      const pendingAcrossReview = deferred<{ text: string }>();
      polishTranscript.mockReturnValue(pendingAcrossReview.promise);
      const dedupReviewView = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      listeners.partialResults?.({ matches: ['uh review reuse'], isFinal: true });
      fireEvent.click(document.querySelector('.voice-overlay-mic') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(polishTranscript).toHaveBeenCalledTimes(1);
      fireEvent.click(document.querySelector('.voice-notepad-toggle') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      fireEvent.click(document.querySelector('.voice-overlay-send') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
      expect(polishTranscript).toHaveBeenCalledTimes(1);
      pendingAcrossReview.resolve({ text: 'Review reuse.' });
      await vi.advanceTimersByTimeAsync(0);
      expect((document.querySelector('.voice-notepad-review-transcript') as HTMLTextAreaElement).value).toBe('Review reuse.');
      dedupReviewView.unmount();
      cleanup();

      // 3. Natural recognizer end (listeningState: stopped) drains final tail and runs async background polish
      polishTranscript.mockReset();
      const autoStopDrain = deferred<void>();
      speechApi.stop.mockReturnValueOnce(autoStopDrain.promise).mockResolvedValue(undefined);
      const naturalPolish = deferred<{ text: string }>();
      polishTranscript.mockReturnValueOnce(naturalPolish.promise);

      const autoEndView = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      listeners.listeningState?.({ status: 'started' });
      listeners.partialResults?.({ matches: ['uh natural stop prefix'], isFinal: false });
      await vi.advanceTimersByTimeAsync(0);

      // Native recognizer ends spontaneously while final tail arrives on stop drain
      listeners.listeningState?.({ status: 'stopped' });
      await vi.advanceTimersByTimeAsync(0);
      expect(polishTranscript).not.toHaveBeenCalled();

      listeners.partialResults?.({ matches: ['uh natural stop final'], isFinal: true });
      autoStopDrain.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(polishTranscript).toHaveBeenCalledTimes(1);
      expect(polishTranscript).toHaveBeenCalledWith({ text: 'uh natural stop final' });

      // Tapping Send while naturalPolish is in-flight still sends immediately, whereas staying idle updates textarea
      naturalPolish.resolve({ text: 'Natural stop final.' });
      await vi.advanceTimersByTimeAsync(0);
      expect((document.querySelector('.voice-overlay-text') as HTMLTextAreaElement).value).toBe('Natural stop final.');
      autoEndView.unmount();
    } finally {
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('VoiceOverlay + VoiceInput: non-Pro natural stopped end skips extra stop/commit continuation and keeps baseline Send flow', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
    });
    speechApi.stop.mockClear();

    try {
      const onSend = vi.fn(() => 'accepted' as const);
      const onClose = vi.fn();
      const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');

      const view = render(h(VoiceOverlay, { open: true, initialText: '', onSend, onClose }));
      await vi.advanceTimersByTimeAsync(150);
      listeners.listeningState?.({ status: 'started' });
      listeners.partialResults?.({ matches: ['non-pro natural dictation'], isFinal: false });

      // Move cursor to index 0 right before spontaneous stop; on baseline (no Pro plugin),
      // VoiceOverlay must NOT schedule a deferred commitAndStop(true) / stopListening() pass.
      const ta = document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
      ta.focus();
      ta.setSelectionRange(0, 0);

      listeners.listeningState?.({ status: 'stopped' });
      await vi.advanceTimersByTimeAsync(0);

      // VoiceInput.stopListening runs once internally from listeningState=stopped; VoiceOverlay triggers no extra stop/commit
      expect(speechApi.stop).toHaveBeenCalledTimes(1);
      expect(ta.selectionStart).toBe(0);

      // Immediate Send delivers dictated text cleanly with no extra wait
      fireEvent.click(document.querySelector('.voice-overlay-send') as HTMLElement);
      expect(onSend).toHaveBeenCalledWith('non-pro natural dictation');
      expect(onClose).toHaveBeenCalledTimes(1);
      view.unmount();
    } finally {
      cleanup();
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});


describe('mobile capture defenses', () => {
  it('pauses app playback before activating the native microphone', async () => {
    const media = document.createElement('audio');
    Object.defineProperty(media, 'paused', { value: false });
    const pause = vi.fn(); media.pause = pause; document.body.append(media);
    const cancel = vi.fn(); vi.stubGlobal('speechSynthesis', { cancel });
    speechApi.start.mockImplementationOnce(async () => {
      expect(pause).toHaveBeenCalledOnce(); expect(cancel).toHaveBeenCalledOnce();
    });
    try { expect(await VoiceInput.startListening(vi.fn())).toBe(true); }
    finally { await VoiceInput.stopListening(); media.remove(); vi.unstubAllGlobals(); }
  });

  it('does not hard-stop a long native recording at 60 seconds', async () => {
    vi.useFakeTimers();
    try {
      await VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(120_000);
      expect(VoiceInput.isListening()).toBe(true);
      expect(speechApi.stop).not.toHaveBeenCalled();
    } finally { await VoiceInput.stopListening(); vi.useRealTimers(); }
  });

  it('cancelling via stopListening while requestPermissions is pending prevents late permission grant from starting native capture', async () => {
    const permGate = deferred<{ speechRecognition: string }>();
    speechApi.requestPermissions.mockReturnValueOnce(permGate.promise);
    try {
      const startTask = VoiceInput.startListening(vi.fn());
      const stopTask = VoiceInput.stopListening();
      permGate.resolve({ speechRecognition: 'granted' });
      expect(await startTask).toBe(false);
      await stopTask;
      expect(speechApi.start).not.toHaveBeenCalled();
      expect(VoiceInput.isListening()).toBe(false);

      // Next start succeeds normally
      expect(await VoiceInput.startListening(vi.fn())).toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
    } finally {
      await VoiceInput.stopListening();
    }
  });

  it('starts a fresh native capture immediately when startListening is called during an in-flight error stop drain without leaking prior owner callbacks', async () => {
    const oldStop = deferred<void>();
    speechApi.stop.mockReturnValueOnce(oldStop.promise).mockResolvedValue(undefined);
    const oldErr = vi.fn();
    const freshResult = vi.fn();
    try {
      expect(await VoiceInput.startListening(vi.fn(), undefined, oldErr)).toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(1);

      // Runtime recognitionError triggers asynchronous stop drain (oldStop pending)
      listeners.recognitionError?.({ message: 'decoder interrupted' });
      expect(speechApi.stop).toHaveBeenCalledTimes(1);

      // Retry start immediately detaches oldStop and starts fresh; subsequent stop cancels cleanly
      await expect(VoiceInput.startListening(freshResult)).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      expect(VoiceInput.isListening()).toBe(true);

      await VoiceInput.stopListening();
      oldStop.resolve();
      expect(VoiceInput.isListening()).toBe(false);
    } finally {
      oldStop.resolve();
      await VoiceInput.stopListening();
    }
  });

  for (const outcome of ['resolve', 'reject'] as const) {
    it(`retires a cancelled pending native start on stop (${outcome}) without wedging fresh start or clobbering the new owner`, async () => {
      vi.useFakeTimers();
      const startGate = deferred<Record<string, never>>();
      speechApi.start.mockReturnValueOnce(startGate.promise).mockResolvedValue({});
      try {
        const oldErr = vi.fn();
        const oldStart = VoiceInput.startListening(vi.fn(), undefined, oldErr);
        await vi.advanceTimersByTimeAsync(0);
        expect(speechApi.start).toHaveBeenCalledTimes(1);

        const stopped = VoiceInput.stopListening();
        if (outcome === 'resolve') startGate.resolve({});
        else startGate.reject(new Error('late stale start failure'));
        await expect(oldStart).resolves.toBe(false);
        await stopped;
        expect(oldErr).not.toHaveBeenCalled();

        const newResult = vi.fn();
        const newErr = vi.fn();
        const resumed = VoiceInput.startListening(newResult, undefined, newErr);
        await expect(resumed).resolves.toBe(true);
        expect(speechApi.start).toHaveBeenCalledTimes(2);
        expect(VoiceInput.isListening()).toBe(true);
        expect(newErr).not.toHaveBeenCalled();

        listeners.partialResults?.({ matches: ['new owner live speech'], isFinal: false });
        expect(newResult).toHaveBeenCalledWith('new owner live speech', false);
      } finally {
        startGate.resolve({});
        await vi.advanceTimersByTimeAsync(0);
        await VoiceInput.stopListening();
        await vi.advanceTimersByTimeAsync(0);
        vi.useRealTimers();
      }
    });
  }

  it('retires pending permission/available checks on stop and lets Stop->Mic->Stop cancel a queued resume', async () => {
    vi.useFakeTimers();
    const permGate = deferred<{ speechRecognition: string }>();
    const availGate = deferred<{ available: boolean }>();
    speechApi.requestPermissions
      .mockReturnValueOnce(permGate.promise)
      .mockResolvedValue({ speechRecognition: 'granted' });
    try {
      // Cancelled requestPermissions -> once old permission resolves, fresh start succeeds and stale attempt returns false
      const pStart = VoiceInput.startListening(vi.fn());
      const pStop = VoiceInput.stopListening();
      permGate.resolve({ speechRecognition: 'granted' });
      await expect(pStart).resolves.toBe(false);
      await pStop;

      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(true);

      // Stop -> Mic (queued during slow stop) -> Stop cancels queued Mic cleanly
      const slowStop = deferred<void>();
      speechApi.stop.mockReturnValueOnce(slowStop.promise).mockResolvedValue(undefined);
      const stop1 = VoiceInput.stopListening();
      const queuedMic = VoiceInput.startListening(vi.fn());
      const stop2 = VoiceInput.stopListening();
      slowStop.resolve();

      await expect(queuedMic).resolves.toBe(false);
      await stop1;
      await stop2;
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(false);

      // Cancelled available() check -> fresh start succeeds, stale available cannot spawn session 1
      speechApi.available
        .mockReturnValueOnce(availGate.promise)
        .mockResolvedValue({ available: true });
      const availStart = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      const availStop = VoiceInput.stopListening();
      availGate.resolve({ available: true });
      await expect(availStart).resolves.toBe(false);
      await availStop;

      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      expect(VoiceInput.isListening()).toBe(true);
    } finally {
      permGate.resolve({ speechRecognition: 'granted' });
      availGate.resolve({ available: true });
      await VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('runs requestPermissions + available and all 4 addListener registrations concurrently, and cleans up handles on cancellation or partial failure', async () => {
    const permGate = deferred<{ speechRecognition: string }>();
    const availGate = deferred<{ available: boolean }>();
    speechApi.requestPermissions.mockReturnValueOnce(permGate.promise);
    speechApi.available.mockReturnValueOnce(availGate.promise);

    const listenerGates: Record<string, ReturnType<typeof deferred<{ remove: ReturnType<typeof vi.fn> }>>> = {};
    const removeSpies: Record<string, ReturnType<typeof vi.fn>> = {};
    speechApi.addListener.mockImplementation((eventName: string, handler: (data: any) => void) => {
      listeners[eventName] = handler;
      const gate = deferred<{ remove: ReturnType<typeof vi.fn> }>();
      listenerGates[eventName] = gate;
      removeSpies[eventName] = vi.fn(async () => undefined);
      return gate.promise;
    });

    try {
      const startPromise = VoiceInput.startListening(vi.fn());
      // Both permission and availability checks start concurrently in the initial round-trip.
      expect(speechApi.requestPermissions).toHaveBeenCalledTimes(1);
      expect(speechApi.available).toHaveBeenCalledTimes(1);

      permGate.resolve({ speechRecognition: 'granted' });
      availGate.resolve({ available: true });
      await waitFor(() => expect(speechApi.addListener).toHaveBeenCalledTimes(4));

      // Resolve 2 listeners and cancel before the remaining 2 settle.
      listenerGates.partialResults.resolve({ remove: removeSpies.partialResults });
      listenerGates.audioLevel.resolve({ remove: removeSpies.audioLevel });
      const stopPromise = VoiceInput.stopListening();

      listenerGates.listeningState.resolve({ remove: removeSpies.listeningState });
      listenerGates.recognitionError.resolve({ remove: removeSpies.recognitionError });

      await expect(startPromise).resolves.toBe(false);
      await stopPromise;
      expect(speechApi.start).not.toHaveBeenCalled();
      for (const name of ['partialResults', 'audioLevel', 'listeningState', 'recognitionError']) {
        expect(removeSpies[name]).toHaveBeenCalledOnce();
      }

      // Partial listener registration rejection cleans up resolved & late-resolving handles without leaking.
      speechApi.addListener.mockReset();
      const partialGates: Record<string, ReturnType<typeof deferred<{ remove: ReturnType<typeof vi.fn> }>>> = {};
      const partialRemovals: Record<string, ReturnType<typeof vi.fn>> = {};
      speechApi.addListener.mockImplementation((eventName: string) => {
        const gate = deferred<{ remove: ReturnType<typeof vi.fn> }>();
        partialGates[eventName] = gate;
        partialRemovals[eventName] = vi.fn(async () => undefined);
        return gate.promise;
      });

      const onError = vi.fn();
      const failedStart = VoiceInput.startListening(vi.fn(), undefined, onError);
      await waitFor(() => expect(speechApi.addListener).toHaveBeenCalledTimes(4));
      partialGates.partialResults.resolve({ remove: partialRemovals.partialResults });
      partialGates.audioLevel.reject(new Error('listener registration failed'));
      await expect(failedStart).resolves.toBe(false);
      expect(onError).toHaveBeenCalledWith('listener registration failed');
      expect(partialRemovals.partialResults).toHaveBeenCalledOnce();

      // Remaining listeners that resolve after abort are also immediately removed.
      partialGates.listeningState.resolve({ remove: partialRemovals.listeningState });
      partialGates.recognitionError.resolve({ remove: partialRemovals.recognitionError });
      await Promise.resolve();
      await Promise.resolve();
      expect(partialRemovals.listeningState).toHaveBeenCalledOnce();
      expect(partialRemovals.recognitionError).toHaveBeenCalledOnce();
      expect(speechApi.start).not.toHaveBeenCalled();
    } finally {
      permGate.resolve({ speechRecognition: 'granted' });
      availGate.resolve({ available: true });
      await VoiceInput.stopListening();
    }
  });

  it('bounds stalled native start/stop calls during stopListening({ abort: true }) so subsequent holds never wedge', async () => {
    vi.useFakeTimers();
    try {
      const hungStart = deferred<Record<string, never>>();
      const hungStop = deferred<void>();
      speechApi.start
        .mockReturnValueOnce(hungStart.promise)
        .mockResolvedValue({});
      speechApi.stop
        .mockReturnValueOnce(hungStop.promise)
        .mockResolvedValue(undefined);

      const firstStart = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.start).toHaveBeenCalledTimes(1);

      let abortSettled = false;
      const aborted = VoiceInput.stopListening({ abort: true }).then(() => { abortSettled = true; });
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_ABORT_DRAIN_MS - 1);
      expect(abortSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await aborted;
      expect(abortSettled).toBe(true);
      expect(VoiceInput.isListening()).toBe(false);

      // Fresh start proceeds cleanly without needing an app restart even though old start/stop never resolved
      const onFreshResult = vi.fn();
      await expect(VoiceInput.startListening(onFreshResult)).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      expect(VoiceInput.isListening()).toBe(true);

      // Clean up the abandoned hung promise cleanly after the fresh session is active
      hungStart.resolve({});
      hungStop.resolve();
      await vi.advanceTimersByTimeAsync(0);
      listeners.partialResults?.({ matches: ['new capture'], isFinal: false });
      expect(onFreshResult).toHaveBeenCalledWith('new capture', false);
      void firstStart;
    } finally {
      await VoiceInput.stopListening({ abort: true });
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });
});


describe('remote voice fallback cleanup', () => {
  async function mockRemoteCapture(stop = vi.fn(async (_abort?: boolean) => {})) {
    const remote = await import('../../src/remote-voice-client.js');
    const defaultState = remote.getRemoteVoiceState();
    const provider = {
      deviceId: 'remote-test', displayName: 'Test remote', model: 'test', modelLabel: 'Test',
      ready: true, busy: false, shareScope: 'account' as const, isOwnDevice: false,
    };
    const state = vi.spyOn(remote, 'getRemoteVoiceState').mockReturnValue({
      ...defaultState, primaryDeviceId: provider.deviceId, providers: [provider],
    });
    vi.spyOn(remote, 'primeRemoteVoiceCapture').mockImplementation(() => {});
    vi.spyOn(remote, 'resolveRemoteVoiceRoute').mockResolvedValue({
      route: 'remote', targetDeviceId: provider.deviceId, provider,
    });
    const capture = vi.spyOn(remote, 'startRemoteVoiceSession').mockImplementation(async (opts) => {
      const handle = { stop };
      opts.onCaptureStarted?.(handle);
      return { ok: true, handle };
    });
    return { capture, useLocal: () => state.mockReturnValue(defaultState) };
  }

  it.each([false, true])('settles session_timeout handoff while a predecessor stop hangs (abort=%s)', async (abort) => {
    vi.useFakeTimers();
    const hungStop = deferred<void>();
    try {
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      speechApi.stop.mockReturnValueOnce(hungStop.promise);
      const previousStop = VoiceInput.stopListening();
      const { capture, useLocal } = await mockRemoteCapture();
      const listening = vi.fn();
      await expect(VoiceInput.startListening(vi.fn(), listening)).resolves.toBe(true);
      expect(listening).toHaveBeenLastCalledWith(true);

      expect(capture.mock.calls[0]![0].onFallback?.('session_timeout')).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      let stopped = false;
      void VoiceInput.stopListening(abort ? { abort: true } : undefined).then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_ABORT_DRAIN_MS);
      expect(stopped).toBe(true);
      expect(listening).toHaveBeenLastCalledWith(false);
      expect(VoiceInput.isListening()).toBe(false);

      useLocal();
      const onFreshResult = vi.fn();
      await expect(VoiceInput.startListening(onFreshResult)).resolves.toBe(true);
      hungStop.resolve();
      await previousStop;
      await vi.advanceTimersByTimeAsync(0);
      listeners.partialResults?.({ matches: ['fresh speech'], isFinal: false });
      expect(onFreshResult).toHaveBeenCalledWith('fresh speech', false);
      expect(VoiceInput.isListening()).toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(3);
    } finally {
      hungStop.resolve();
      const cleanup = VoiceInput.stopListening({ abort: true });
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_ABORT_DRAIN_MS);
      await cleanup;
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('aborts an already-started remote stop even when the remote handle never settles', async () => {
    const hung = deferred<void>();
    const stop = vi.fn((_abort?: boolean) => hung.promise);
    const { useLocal } = await mockRemoteCapture(stop);
    try {
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      const draining = VoiceInput.stopListening();
      expect(stop).toHaveBeenCalledWith(false);
      const aborting = VoiceInput.stopListening({ abort: true });
      const settled = vi.fn();
      void draining.then(settled);
      await waitFor(() => expect(settled).toHaveBeenCalledOnce(), { timeout: 300 });
      await aborting;
      expect(stop).toHaveBeenLastCalledWith(true);
      expect(VoiceInput.isListening()).toBe(false);
      useLocal();
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
    } finally {
      hung.resolve();
      await VoiceInput.stopListening({ abort: true });
      vi.restoreAllMocks();
    }
  });

  it('recovers immediately after 6 consecutive remote abort cycles across eager/active holds', async () => {
    const stopRemote = vi.fn(async () => {});
    const { useLocal } = await mockRemoteCapture(stopRemote);
    try {
      for (let i = 0; i < 6; i += 1) {
        const p = VoiceInput.startListening(vi.fn());
        if (i >= 3) {
          await p;
        }
        await VoiceInput.stopListening({ abort: true });
        await p.catch(() => false);
        expect(VoiceInput.isListening()).toBe(false);
      }
      useLocal();
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);
      await VoiceInput.stopListening({ abort: true });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('recovers immediately after 6 consecutive local native StreamingSpeech abort cycles', async () => {
    const origCap = (globalThis as any).Capacitor;
    streamingApi.startWithoutPrompt.mockImplementation(async () => {
      listeners.listeningState?.({ status: 'started' });
      return {};
    });
    streamingApi.stop.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10));
      listeners.listeningState?.({ status: 'stopped' });
    });
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [{
        name: 'StreamingSpeech',
        methods: [
          { name: 'available' },
          { name: 'checkPermissions' },
          { name: 'prewarm' },
          { name: 'start' },
          { name: 'startWithoutPrompt' },
          { name: 'stop' },
        ],
      }],
    };
    try {
      VoiceInput.setVoiceRecognitionEngine('builtin');
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      for (let i = 0; i < 6; i += 1) {
        if (i < 3) {
          // Cancel while native startWithoutPrompt / warmup is still pending
          streamingApi.startWithoutPrompt.mockImplementationOnce(
            () => new Promise<Record<string, unknown>>((resolve) => {
              setTimeout(() => resolve({}), 25);
            }),
          );
          const p = VoiceInput.startListening(vi.fn());
          await VoiceInput.stopListening({ abort: true });
          await p.catch(() => false);
        } else {
          // Cancel active session, including hung stop timeout recovery on iteration 5
          if (i === 5) {
            streamingApi.stop.mockImplementationOnce(() => new Promise<void>(() => {}));
          }
          const p = VoiceInput.startListening(vi.fn());
          await p;
          vi.useFakeTimers();
          try {
            const abortP = Promise.all([
              VoiceInput.stopListening({ abort: true }),
              ...(i === 5 ? [VoiceInput.stopListening({ abort: true })] : []),
            ]);
            await vi.advanceTimersByTimeAsync(i === 5 ? VoiceInput.NATIVE_ABORT_DRAIN_MS + 10 : 20);
            await abortP;
          } finally {
            vi.useRealTimers();
          }
        }
        expect(VoiceInput.isListening()).toBe(false);
      }

      const finalResults: Array<{ text: string; isFinal: boolean }> = [];
      const ok = await VoiceInput.startListening((text, isFinal) => finalResults.push({ text, isFinal }));
      expect(ok).toBe(true);
      expect(VoiceInput.isListening()).toBe(true);
      listeners.partialResults?.({ matches: ['第七次语音输入正常'], isFinal: true });
      expect(finalResults).toEqual([{ text: '第七次语音输入正常', isFinal: true }]);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      (globalThis as any).Capacitor = origCap;
      vi.restoreAllMocks();
    }
  });
});

describe('Web Mobile final drain', () => {
  function browser(opts: { autoStart?: boolean } = {}) {
    const autoStart = opts.autoStart ?? true;
    const instances: any[] = [];
    class Recognizer {
      onstart: any; onaudiostart: any; onresult: any; onend: any; onerror: any;
      start = vi.fn(() => {
        if (autoStart) this.onaudiostart?.();
      });
      stop = vi.fn();
      abort = vi.fn();
      constructor() { instances.push(this); }
    }
    vi.stubGlobal('Capacitor', { isNativePlatform: () => false });
    vi.stubGlobal('SpeechRecognition', Recognizer);
    return instances;
  }
  function final(rec: any, text: string) {
    const result: any = [{ transcript: text }]; result.isFinal = true;
    rec.onresult?.({ results: [result] });
  }

  it('retains final results during normal stop and immediately interrupts pending web drain on a fresh startListening()', async () => {
    const instances = browser(), first = vi.fn(), next = vi.fn();
    try {
      await VoiceInput.startListening(first);
      const rec = instances[0];
      const stop = VoiceInput.stopListening();
      final(rec, 'before last word');
      expect(first).toHaveBeenLastCalledWith('before last word', true);

      // Fresh start unconditionally aborts pending web drain and starts new recognition immediately
      await expect(VoiceInput.startListening(next)).resolves.toBe(true);
      expect(rec.abort).toHaveBeenCalledTimes(1);
      expect(instances).toHaveLength(2);
      await stop;
      const stopped = VoiceInput.stopListening(); instances[1].onend(); await stopped;
    } finally { vi.unstubAllGlobals(); }
  });

  it('bounds a missing stop ACK without timing out a 120s active recording', async () => {
    vi.useFakeTimers();
    const instances = browser();
    try {
      await VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(120_000);
      expect(VoiceInput.isListening()).toBe(true);
      expect(instances[0].stop).not.toHaveBeenCalled();
      const stopped = VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(VoiceInput.WEB_FINAL_DRAIN_MS); await stopped;
      expect(instances[0].abort).toHaveBeenCalledOnce();
      expect(VoiceInput.getLastError()).toBeNull();
      expect(VoiceInput.isListening()).toBe(false);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  function meterHarness() {
    const grants: ReturnType<typeof deferred<MediaStream>>[] = [];
    const frames: FrameRequestCallback[] = [];
    const created = vi.fn(), close = vi.fn(async () => {});
    const analyse = vi.fn((data: Uint8Array) => data.fill(128));
    const raf = vi.fn((callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
    vi.stubGlobal('navigator', {
      language: 'en-US',
      mediaDevices: { getUserMedia: vi.fn(() => {
        const grant = deferred<MediaStream>(); grants.push(grant); return grant.promise;
      }) },
    });
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    class MeterContext {
      constructor() { created(); }
      close = close;
      createMediaStreamSource() { return { connect: vi.fn() }; }
      createAnalyser() { return { fftSize: 0, frequencyBinCount: 1, getByteTimeDomainData: analyse }; }
    }
    vi.stubGlobal('AudioContext', MeterContext);
    const stream = () => {
      const track = { stop: vi.fn() };
      return { track, value: { getTracks: () => [track] } as unknown as MediaStream };
    };
    return { grants, frames, created, close, analyse, raf, stream };
  }

  for (const terminal of ['onend', 'silent-fallback'] as const) {
    it.each(['before', 'during', 'after'])('releases meter grant %s Stop with ' + terminal + ' while retaining final text without error', async (timing) => {
      vi.useFakeTimers();
      const instances = browser(), meter = meterHarness(), media = meter.stream(), result = vi.fn(), levels = vi.fn(), onErr = vi.fn();
      try {
        VoiceInput.onAudioLevel(levels);
        await VoiceInput.startListening(result, undefined, onErr);
        if (timing === 'before') {
          meter.grants[0].resolve(media.value); await Promise.resolve(); await Promise.resolve();
          expect(meter.created).toHaveBeenCalledOnce();
        }
        const stopped = VoiceInput.stopListening();
        if (timing === 'during') {
          meter.grants[0].resolve(media.value); await Promise.resolve(); await Promise.resolve();
          expect(media.track.stop).toHaveBeenCalledOnce();
          expect(meter.created).not.toHaveBeenCalled();
        }
        if (timing === 'before') {
          // Even an already-dispatched frame must neither publish nor rearm
          // after capture stops, although transcript generation stays alive.
          meter.frames[0](0);
          expect(levels).not.toHaveBeenCalled();
          expect(meter.analyse).not.toHaveBeenCalled();
          expect(meter.raf).toHaveBeenCalledOnce();
        }
        final(instances[0], 'retained final tail');
        expect(result).toHaveBeenLastCalledWith('retained final tail', true);
        if (terminal === 'onend') instances[0].onend();
        else await vi.advanceTimersByTimeAsync(VoiceInput.WEB_FINAL_DRAIN_MS);
        await stopped;
        if (timing === 'after') {
          meter.grants[0].resolve(media.value); await Promise.resolve(); await Promise.resolve();
        }
        expect(VoiceInput.isListening()).toBe(false);
        expect(onErr).not.toHaveBeenCalled();
        expect(VoiceInput.getLastError()).toBeNull();
        expect(media.track.stop).toHaveBeenCalledOnce();
        expect(meter.created).toHaveBeenCalledTimes(timing === 'before' ? 1 : 0);
        expect(meter.close).toHaveBeenCalledTimes(timing === 'before' ? 1 : 0);
      } finally {
        const cleanup = VoiceInput.stopListening(); instances.at(-1)?.onend?.(); await cleanup;
        vi.useRealTimers(); vi.unstubAllGlobals();
      }
    });

    it('rejects the old delayed grant without closing the new owner after ' + terminal, async () => {
      vi.useFakeTimers();
      const instances = browser(), meter = meterHarness(), old = meter.stream(), current = meter.stream(), levels = vi.fn();
      try {
        VoiceInput.onAudioLevel(levels);
        await VoiceInput.startListening(vi.fn());
        const stopped = VoiceInput.stopListening();
        if (terminal === 'onend') instances[0].onend();
        else await vi.advanceTimersByTimeAsync(VoiceInput.WEB_FINAL_DRAIN_MS);
        await stopped;
        await VoiceInput.startListening(vi.fn());
        meter.grants[1].resolve(current.value); await Promise.resolve(); await Promise.resolve();
        meter.grants[0].resolve(old.value); await Promise.resolve(); await Promise.resolve();
        expect(old.track.stop).toHaveBeenCalledOnce();
        expect(current.track.stop).not.toHaveBeenCalled();
        expect(meter.created).toHaveBeenCalledOnce();
        expect(meter.close).not.toHaveBeenCalled();
        meter.frames[0](0);
        expect(levels).toHaveBeenCalledOnce(); // positive control: current owner still works
        const stopCurrent = VoiceInput.stopListening(); instances[1].onend(); await stopCurrent;
        expect(current.track.stop).toHaveBeenCalledOnce(); expect(meter.close).toHaveBeenCalledOnce();
      } finally {
        const cleanup = VoiceInput.stopListening(); instances.at(-1)?.onend?.(); await cleanup;
        vi.useRealTimers(); vi.unstubAllGlobals();
      }
    });
  }

  it('ignores an old already-dispatched meter frame after a new recording starts', async () => {
    const instances = browser(), meter = meterHarness(), old = meter.stream(), current = meter.stream(), levels = vi.fn();
    try {
      VoiceInput.onAudioLevel(levels);
      await VoiceInput.startListening(vi.fn());
      meter.grants[0].resolve(old.value); await Promise.resolve(); await Promise.resolve();
      const oldFrame = meter.frames[0];
      const stopped = VoiceInput.stopListening(); instances[0].onend(); await stopped;
      await VoiceInput.startListening(vi.fn());
      meter.grants[1].resolve(current.value); await Promise.resolve(); await Promise.resolve();
      oldFrame(0);
      expect(levels).not.toHaveBeenCalled(); expect(meter.raf).toHaveBeenCalledTimes(2);
      meter.frames[1](0);
      expect(levels).toHaveBeenCalledOnce();
      expect(old.track.stop).toHaveBeenCalledOnce(); expect(current.track.stop).not.toHaveBeenCalled();
      const stopCurrent = VoiceInput.stopListening(); instances[1].onend(); await stopCurrent;
      expect(current.track.stop).toHaveBeenCalledOnce(); expect(meter.close).toHaveBeenCalledTimes(2);
    } finally {
      const cleanup = VoiceInput.stopListening(); instances.at(-1)?.onend?.(); await cleanup;
      vi.unstubAllGlobals();
    }
  });

  it('aborts Web Speech immediately without waiting for WEB_FINAL_DRAIN_MS and keeps subsequent sessions clean', async () => {
    vi.useFakeTimers();
    const instances = browser();
    try {
      const staleResult = vi.fn();
      await expect(VoiceInput.startListening(staleResult)).resolves.toBe(true);
      expect(instances).toHaveLength(1);

      let settled = false;
      const abortStop = VoiceInput.stopListening({ abort: true }).then(() => { settled = true; });
      await abortStop;
      expect(settled).toBe(true);
      expect(instances[0].abort).toHaveBeenCalledTimes(1);
      expect(instances[0].stop).not.toHaveBeenCalled();

      // Stale result or delayed onend timer cannot leak or bump generation for a new session
      final(instances[0], 'cancelled tail');
      expect(staleResult).not.toHaveBeenCalled();

      const freshResult = vi.fn();
      await expect(VoiceInput.startListening(freshResult)).resolves.toBe(true);
      expect(instances).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(VoiceInput.WEB_FINAL_DRAIN_MS + 100);
      final(instances[1], 'fresh capture');
      expect(freshResult).toHaveBeenCalledWith('fresh capture', true);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('does not confirm Web Speech capture on synchronous rec.start() alone, surfaces async not-allowed cleanly, deduplicates onstart+onaudiostart, and fences retired sessions', async () => {
    const instances = browser({ autoStart: false });
    const meter = meterHarness();
    const listeningEvents: boolean[] = [];
    const errors: string[] = [];
    try {
      // 1. Async permission denial after rec.start() returns synchronously
      const accepted = await VoiceInput.startListening(
        vi.fn(),
        (v) => listeningEvents.push(v),
        (err) => errors.push(err),
      );
      expect(accepted).toBe(true);
      expect(instances).toHaveLength(1);
      expect(VoiceInput.isListening()).toBe(false);
      expect(listeningEvents).toEqual([]);
      expect(meter.grants).toHaveLength(0);

      // Browser rejects permission asynchronously before onstart/onaudiostart
      instances[0].onerror?.({ error: 'not-allowed' });
      expect(errors).toEqual(['permission_denied']);
      expect(listeningEvents).toEqual([]);
      expect(VoiceInput.isListening()).toBe(false);
      instances[0].onend?.();
      await Promise.resolve();

      // 2. Old aborted session's late onstart/onaudiostart must NOT taint a fresh pending session
      const secondListening: boolean[] = [];
      const secondErrors: string[] = [];
      await VoiceInput.startListening(vi.fn(), (v) => secondListening.push(v), (e) => secondErrors.push(e));
      expect(instances).toHaveLength(2);
      const staleRec = instances[0];
      const freshRec = instances[1];
      staleRec.onstart?.();
      staleRec.onaudiostart?.();
      expect(secondListening).toEqual([]);
      expect(VoiceInput.isListening()).toBe(false);

      // 3. Real capture confirmation via onstart + onaudiostart fires listening(true) once & starts meter
      freshRec.onstart?.();
      freshRec.onaudiostart?.();
      expect(secondListening).toEqual([true]);
      expect(VoiceInput.isListening()).toBe(true);
      expect(meter.grants).toHaveLength(1);

      // Clean abort retires capture and ignores late handlers
      await VoiceInput.stopListening({ abort: true });
      expect(VoiceInput.isListening()).toBe(false);
      expect(secondErrors).toEqual([]);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.unstubAllGlobals();
    }
  });

  it('fences retired native stop rejections/resolutions and hung starts from polluting a fresh post-abort owner, detaches handles immediately on abort, and still reports real errors to the current owner', async () => {
    vi.useFakeTimers();
    const removeSpies: Array<ReturnType<typeof vi.fn>> = [];
    speechApi.addListener.mockImplementation(async (eventName: string, handler: (data: any) => void) => {
      listeners[eventName] = handler;
      const remove = vi.fn(async () => undefined);
      removeSpies.push(remove);
      return { remove };
    });

    const oldStop = deferred<void>();
    speechApi.stop
      .mockReturnValueOnce(oldStop.promise)
      .mockResolvedValue(undefined);
    try {
      const staleError = vi.fn();
      await expect(VoiceInput.startListening(vi.fn(), undefined, staleError)).resolves.toBe(true);
      const sessionARemoveCount = removeSpies.length;
      expect(sessionARemoveCount).toBe(4);

      // 1. Real native stopped event starts an ordinary stop drain that hangs.
      listeners.listeningState?.({ status: 'stopped', reason: 'final' });
      expect(speechApi.stop).toHaveBeenCalledTimes(1);

      // 2. Abort retires session A and detaches session A listener handles immediately even while oldStop is still hung.
      const cancelled = VoiceInput.stopListening({ abort: true });
      await vi.advanceTimersByTimeAsync(0);
      for (const remove of removeSpies.slice(0, sessionARemoveCount)) {
        expect(remove).toHaveBeenCalledTimes(1);
      }
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_ABORT_DRAIN_MS);
      await cancelled;

      // 3. Fresh owner B starts cleanly.
      const freshResult = vi.fn();
      const freshListening = vi.fn();
      const freshError = vi.fn();
      await expect(VoiceInput.startListening(freshResult, freshListening, freshError)).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);

      // 4. Retired stop from A rejects late -> MUST NOT reach freshError, overwrite getLastError, or corrupt B's listening state.
      oldStop.reject(new Error('old owner stop failed late'));
      await vi.advanceTimersByTimeAsync(0);
      expect(freshError).not.toHaveBeenCalled();
      expect(staleError).not.toHaveBeenCalled();
      expect(VoiceInput.getLastError()).toBeNull();
      expect(VoiceInput.isListening()).toBe(true);
      listeners.partialResults?.({ matches: ['fresh capture B'], isFinal: false });
      expect(freshResult).toHaveBeenCalledWith('fresh capture B', false);

      // 5. Positive control: a real stop failure belonging to the CURRENT owner IS still surfaced.
      speechApi.stop.mockRejectedValueOnce(new Error('current owner decoder error'));
      await VoiceInput.stopListening();
      expect(freshError).toHaveBeenCalledWith('current owner decoder error');
      expect(VoiceInput.getLastError()).toBe('current owner decoder error');
      expect(VoiceInput.isListening()).toBe(false);
    } finally {
      oldStop.resolve();
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
    }
  });

  it('never lets a retired native hung start() stop a newer session when that old start finally resolves', async () => {
    vi.useFakeTimers();
    const hungA = deferred<Record<string, never>>();
    speechApi.start.mockReturnValueOnce(hungA.promise).mockResolvedValue({});
    speechApi.stop.mockImplementation(() => new Promise<void>(() => {}));
    try {
      const startAPromise = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      const abortPromise = VoiceInput.stopListening({ abort: true });
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_ABORT_DRAIN_MS);
      await abortPromise;
      expect(speechApi.stop).toHaveBeenCalledTimes(1);

      speechApi.stop.mockResolvedValue(undefined);
      const startBPromise = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      await expect(startBPromise).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);

      hungA.resolve({});
      await vi.advanceTimersByTimeAsync(0);
      await expect(startAPromise).resolves.toBe(false);
      // Hung A resolving must NOT issue an extra stop() against active session B
      expect(speechApi.stop).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(true);
      await VoiceInput.stopListening({ abort: true });
    } finally {
      hungA.resolve({});
      vi.useRealTimers();
    }
  });

  it('prewarm deduplicates concurrent checks, caches ready state for startListening, and invalidates on TTL or failure', async () => {
    vi.useFakeTimers();
    try {
      const checkGate = deferred<{ speechRecognition: string }>();
      const availGate = deferred<{ available: boolean }>();
      speechApi.checkPermissions.mockReturnValueOnce(checkGate.promise);
      speechApi.available.mockReturnValueOnce(availGate.promise);

      const p1 = VoiceInput.prewarm({ requestPermission: false });
      const p2 = VoiceInput.prewarm({ requestPermission: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.checkPermissions).toHaveBeenCalledTimes(1);
      expect(speechApi.requestPermissions).not.toHaveBeenCalled();

      checkGate.resolve({ speechRecognition: 'granted' });
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.available).toHaveBeenCalledTimes(1);
      availGate.resolve({ available: true });
      await Promise.all([p1, p2]);

      // Subsequent startListening reuses cached prewarm state with zero extra IPC roundtrips
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(speechApi.requestPermissions).not.toHaveBeenCalled();
      expect(speechApi.available).toHaveBeenCalledTimes(1);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      await VoiceInput.stopListening({ abort: true });

      // When checkPermissions is not granted yet, passive prewarm skips OS permission prompt cleanly
      speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'prompt' });
      speechApi.available.mockResolvedValueOnce({ available: true });
      await vi.advanceTimersByTimeAsync(16_000); // expire TTL
      await VoiceInput.prewarm({ requestPermission: false });
      expect(speechApi.requestPermissions).not.toHaveBeenCalled();

      // Holding calls startListening -> requests permission once without re-querying available()
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(speechApi.requestPermissions).toHaveBeenCalledTimes(1);
      expect(speechApi.available).toHaveBeenCalledTimes(2);
      await VoiceInput.stopListening({ abort: true });

      // Permission denied or start failure after TTL never throws out of prewarm and invalidates cache
      await vi.advanceTimersByTimeAsync(16_000);
      speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'denied' });
      speechApi.requestPermissions.mockResolvedValueOnce({ speechRecognition: 'denied' });
      await expect(VoiceInput.prewarm()).resolves.toBeUndefined();
      expect(speechApi.requestPermissions).toHaveBeenCalledTimes(2);
      speechApi.requestPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValueOnce({ available: true });
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(speechApi.requestPermissions).toHaveBeenCalledTimes(3);
      await VoiceInput.stopListening({ abort: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips competing getUserMedia level meter across all touch browsers (including Request Desktop Website UAs) while preserving non-touch desktop meter', async () => {
    const instances = browser({ autoStart: false });
    const meter = meterHarness();
    const origUa = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
    const origTouch = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
    const listening: boolean[] = [];
    const errors: string[] = [];
    const partials: Array<[string, boolean]> = [];
    const runProfile = async (ua: string, touchPoints: number, expectedGrants: number, phrase: string) => {
      meter.grants.length = 0;
      Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
      Object.defineProperty(navigator, 'maxTouchPoints', { value: touchPoints, configurable: true });
      await expect(VoiceInput.startListening(
        (text, isFinal) => partials.push([text, isFinal]),
        (v) => listening.push(v),
        (err) => errors.push(err),
      )).resolves.toBe(true);
      const rec = instances[instances.length - 1];
      rec.onstart?.();
      rec.onaudiostart?.();
      await Promise.resolve();
      expect(meter.grants).toHaveLength(expectedGrants);
      final(rec, phrase);
      const stopPromise = VoiceInput.stopListening();
      rec.onend?.();
      await stopPromise;
    };
    try {
      // 1. Mobile iPhone UA + touch -> 0 getUserMedia grants
      await runProfile(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
        5,
        0,
        'iphone transcript',
      );
      // 2. iPad Safari "Request Desktop Website" (Macintosh UA + touch) -> 0 getUserMedia grants
      await runProfile(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        5,
        0,
        'ipad desktop mode transcript',
      );
      // 3. Android Chrome "Desktop site" (X11 Linux UA + touch) -> 0 getUserMedia grants
      await runProfile(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        5,
        0,
        'android desktop mode transcript',
      );
      // 4. Non-touch desktop browser -> keeps optional Web level meter (1 grant)
      await runProfile(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        0,
        1,
        'desktop meter transcript',
      );
      expect(listening).toEqual([true, false, true, false, true, false, true, false]);
      expect(partials).toEqual([
        ['iphone transcript', true],
        ['ipad desktop mode transcript', true],
        ['android desktop mode transcript', true],
        ['desktop meter transcript', true],
      ]);
      expect(errors).toEqual([]);

      // Stopping before onstart drains cleanly without spurious permission_denied
      Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
      await expect(VoiceInput.startListening(
        (text, isFinal) => partials.push([text, isFinal]),
        undefined,
        (err) => errors.push(err),
      )).resolves.toBe(true);
      const earlyStop = VoiceInput.stopListening();
      const drainRec = instances[instances.length - 1];
      drainRec.onstart?.();
      drainRec.onend?.();
      await earlyStop;
      expect(errors).toEqual([]);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      if (origUa) Object.defineProperty(navigator, 'userAgent', origUa);
      else delete (navigator as any).userAgent;
      if (origTouch) Object.defineProperty(navigator, 'maxTouchPoints', origTouch);
      else delete (navigator as any).maxTouchPoints;
      vi.unstubAllGlobals();
    }
  });

  it('supports synchronous primeWebGesture adoption, silent short-tap cancel, and buffered pre-adopt errors/results', async () => {
    const instances = browser({ autoStart: false });
    const origTouch = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
    try {
      // 1. Short tap: prime synchronously in pointerdown, then cancelWebGesturePrime() before hold activates -> aborts with 0 errors
      const globalErr = vi.fn();
      VoiceInput.onRecognitionError(globalErr);
      expect(VoiceInput.primeWebGesture({ deferAudioPause: true })).toBe(true);
      expect(instances).toHaveLength(1);
      expect(instances[0].start).toHaveBeenCalledTimes(1);
      VoiceInput.cancelWebGesturePrime();
      expect(instances[0].abort).toHaveBeenCalledTimes(1);
      expect(globalErr).not.toHaveBeenCalled();

      // 2. Real hold / overlay open: prime synchronously, then startListening adopts the SAME instance without abort/re-create
      expect(VoiceInput.primeWebGesture({ deferAudioPause: true })).toBe(true);
      expect(instances).toHaveLength(2);
      const primedRec = instances[1];
      primedRec.onstart?.();
      primedRec.onresult?.({
        results: {
          length: 1,
          0: { 0: { transcript: 'early hello' }, isFinal: false },
        },
      });
      const results: Array<[string, boolean]> = [];
      const listening: boolean[] = [];
      const errors: string[] = [];
      await expect(VoiceInput.startListening(
        (text, isFinal) => results.push([text, isFinal]),
        (v) => listening.push(v),
        (err) => errors.push(err),
      )).resolves.toBe(true);
      expect(instances).toHaveLength(2);
      expect(primedRec.abort).not.toHaveBeenCalled();
      expect(listening).toEqual([true]);
      expect(results).toEqual([['early hello', false]]);
      // cancelWebGesturePrime() is a no-op once adopted
      VoiceInput.cancelWebGesturePrime();
      expect(primedRec.abort).not.toHaveBeenCalled();
      const stopped = VoiceInput.stopListening();
      primedRec.onend?.();
      await stopped;
      // Interim-only transcript promoted to final on clean stop
      expect(results).toEqual([['early hello', false], ['early hello', true]]);
      expect(errors).toEqual([]);

      // 3. Buffered early not-allowed during prime stays silent until adopted, then reports cleanly
      expect(VoiceInput.primeWebGesture({ deferAudioPause: true })).toBe(true);
      expect(instances).toHaveLength(3);
      instances[2].onerror?.({ error: 'not-allowed' });
      expect(globalErr).not.toHaveBeenCalled();
      const errResults: string[] = [];
      await expect(VoiceInput.startListening(
        vi.fn(),
        undefined,
        (err) => errResults.push(err),
      )).resolves.toBe(false);
      expect(errResults).toEqual(['permission_denied']);
      // 4. Primed capture ending cleanly with empty text before startListening adopts must NOT restart outside user gesture
      expect(VoiceInput.primeWebGesture({ deferAudioPause: true })).toBe(true);
      expect(instances).toHaveLength(4);
      const emptyPrimedRec = instances[3];
      emptyPrimedRec.onstart?.();
      emptyPrimedRec.onend?.();
      const emptyListening: boolean[] = [];
      const emptyErrors: string[] = [];
      await expect(VoiceInput.startListening(
        vi.fn(),
        (v) => emptyListening.push(v),
        (err) => emptyErrors.push(err),
      )).resolves.toBe(true);
      expect(instances).toHaveLength(4);
      expect(emptyListening).toEqual([true, false]);
      expect(emptyErrors).toEqual([]);
      expect(VoiceInput.isListening()).toBe(false);
    } finally {
      VoiceInput.onRecognitionError(null);
      await VoiceInput.stopListening({ abort: true });
      if (origTouch) Object.defineProperty(navigator, 'maxTouchPoints', origTouch);
      else delete (navigator as any).maxTouchPoints;
      vi.unstubAllGlobals();
    }
  });

  it('promotes interim-only result to final on natural rec.onend and resolves subsequent stopListening immediately without 10s drain wait', async () => {
    vi.useFakeTimers();
    const instances = browser({ autoStart: false });
    const origTouch = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
    try {
      const results: Array<[string, boolean]> = [];
      const listening: boolean[] = [];
      await expect(VoiceInput.startListening(
        (text, isFinal) => results.push([text, isFinal]),
        (v) => listening.push(v),
      )).resolves.toBe(true);
      const rec = instances[0];
      rec.onstart?.();
      rec.onresult?.({
        results: {
          length: 1,
          0: { 0: { transcript: 'mobile speech works' }, isFinal: false },
        },
      });
      // Browser auto-ends (e.g. iOS Safari) before user calls stopListening
      rec.onend?.();
      expect(results).toEqual([['mobile speech works', false], ['mobile speech works', true]]);
      expect(listening).toEqual([true, false]);

      // Subsequent stopListening() resolves immediately without calling rec.stop() or waiting WEB_FINAL_DRAIN_MS
      let resolved = false;
      const stopPromise = VoiceInput.stopListening().then(() => { resolved = true; });
      await stopPromise;
      expect(resolved).toBe(true);
      expect(rec.stop).not.toHaveBeenCalled();
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      if (origTouch) Object.defineProperty(navigator, 'maxTouchPoints', origTouch);
      else delete (navigator as any).maxTouchPoints;
      vi.unstubAllGlobals();
    }
  });

  it('bounds native prewarm, available/start hangs, and hung stop drains so startup never deadlocks and promotes on live partialResults', async () => {
    vi.useFakeTimers();
    try {
      // 1. Hung passive prewarm (checkPermissions never resolves) must NOT wedge startListening past NATIVE_PREWARM_CALL_TIMEOUT_MS
      speechApi.checkPermissions.mockReturnValueOnce(new Promise(() => {}));
      const prewarmPromise = VoiceInput.prewarm({ requestPermission: false });
      const errLog: string[] = [];
      const listenLog: boolean[] = [];
      const resultsLog: Array<[string, boolean]> = [];
      const startAfterHungPrewarm = VoiceInput.startListening(
        (t, f) => resultsLog.push([t, f]),
        (l) => listenLog.push(l),
        (e) => errLog.push(e),
      );

      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_PREWARM_CALL_TIMEOUT_MS + 10);
      await expect(startAfterHungPrewarm).resolves.toBe(true);
      await prewarmPromise;
      expect(VoiceInput.isListening()).toBe(true);
      expect(errLog).toEqual([]);
      expect(listenLog).toEqual([true]);
      await VoiceInput.stopListening({ abort: true });

      // 2. Hung native start() times out cleanly after NATIVE_START_TIMEOUT_MS, issues best-effort stop, emits timeout error, and unlocks next retry
      speechApi.start.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce({});
      speechApi.stop.mockResolvedValue(undefined);
      const hungStartErrors: string[] = [];
      const hungStartListening: boolean[] = [];
      const hungStartPromise = VoiceInput.startListening(
        vi.fn(),
        (l) => hungStartListening.push(l),
        (e) => hungStartErrors.push(e),
      );
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_START_TIMEOUT_MS);
      await expect(hungStartPromise).resolves.toBe(false);
      expect(hungStartErrors).toEqual(['Speech recognition timed out']);
      expect(hungStartListening).toEqual([false]);
      expect(VoiceInput.isListening()).toBe(false);
      expect(speechApi.stop).toHaveBeenCalled();

      // Immediate retry succeeds cleanly (and partialResults promotes listening=true even if listeningState: started arrived late)
      const deferredStart = deferred<Record<string, never>>();
      speechApi.start.mockReturnValueOnce(deferredStart.promise);
      const retryListening: boolean[] = [];
      const retryResults: Array<[string, boolean]> = [];
      const retryPromise = VoiceInput.startListening(
        (t, f) => retryResults.push([t, f]),
        (l) => retryListening.push(l),
      );
      await vi.advanceTimersByTimeAsync(0);
      listeners.partialResults?.({ matches: ['early partial'], isFinal: false });
      expect(retryListening).toEqual([true]);
      expect(retryResults).toEqual([['early partial', false]]);
      expect(VoiceInput.isListening()).toBe(true);
      deferredStart.resolve({});
      await expect(retryPromise).resolves.toBe(true);

      // 3. Hung normal stop() past NATIVE_STOP_DRAIN_MS releases _pendingStop so subsequent starts recover cleanly
      speechApi.stop.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(undefined);
      const stuckStop = VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_STOP_DRAIN_MS);
      await stuckStop;
      expect(VoiceInput.isListening()).toBe(false);
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
    }
  });

  it('bounds silent Web Speech stalls (missing onstart/onaudiostart/onerror/onend) via WEB_START_CONFIRM_TIMEOUT_MS and unlocks immediate retry', async () => {
    vi.useFakeTimers();
    const instances = browser({ autoStart: false });
    try {
      const listening: boolean[] = [];
      const errors: string[] = [];
      await expect(VoiceInput.startListening(
        vi.fn(),
        (v) => listening.push(v),
        (e) => errors.push(e),
      )).resolves.toBe(true);

      expect(VoiceInput.isListening()).toBe(false);
      expect(errors).toEqual([]);

      await vi.advanceTimersByTimeAsync(VoiceInput.WEB_START_CONFIRM_TIMEOUT_MS);
      expect(instances[0].abort).toHaveBeenCalledOnce();
      expect(errors).toEqual(['Speech recognition timed out']);
      expect(listening).toEqual([false]);
      expect(VoiceInput.isListening()).toBe(false);

      // Next session recovers immediately once Web Speech fires onstart
      const nextListening: boolean[] = [];
      const nextErrors: string[] = [];
      await expect(VoiceInput.startListening(
        vi.fn(),
        (v) => nextListening.push(v),
        (e) => nextErrors.push(e),
      )).resolves.toBe(true);
      instances[1].onstart?.();
      expect(nextListening).toEqual([true]);
      expect(nextErrors).toEqual([]);
      expect(VoiceInput.isListening()).toBe(true);
      const stopped = VoiceInput.stopListening();
      instances[1].onend?.();
      await stopped;
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('retired native start timeout never stops a newer session in either catch branch (F1)', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    vi.useFakeTimers();
    try {
      // Subcase 1: primary recognition.start() hangs past abort drain, B starts, then A's 8s timeout fires (startErr catch)
      const hungStartA = deferred<Record<string, never>>();
      speechApi.start.mockReturnValueOnce(hungStartA.promise);
      const errorsA: string[] = [];
      const startA = VoiceInput.startListening(vi.fn(), vi.fn(), (e) => errorsA.push(e));
      await vi.advanceTimersByTimeAsync(100);
      expect(speechApi.start).toHaveBeenCalledTimes(1);

      const abortA = VoiceInput.stopListening({ abort: true });
      expect(speechApi.stop).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_ABORT_DRAIN_MS);
      await abortA;

      const resultsB: Array<[string, boolean]> = [];
      const listeningB: boolean[] = [];
      const errorsB: string[] = [];
      speechApi.start.mockResolvedValueOnce({});
      const startedB = await VoiceInput.startListening(
        (t, f) => resultsB.push([t, f]),
        (v) => listeningB.push(v),
        (e) => errorsB.push(e),
      );
      expect(startedB).toBe(true);
      expect(VoiceInput.isListening()).toBe(true);
      expect(speechApi.stop).toHaveBeenCalledTimes(1);

      // Advance past A's 8s start timeout while B is actively recording
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_START_TIMEOUT_MS + 100);
      await expect(startA).resolves.toBe(false);
      expect(speechApi.stop).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(true);
      expect(errorsB).toEqual([]);
      expect(listeningB).not.toContain(false);

      // B completes cleanly
      await VoiceInput.stopListening();
      expect(speechApi.stop).toHaveBeenCalledTimes(2);

      // Subcase 2: requestPermissions() hangs past abort drain, B starts, then A's 5s permission timeout fires (outer catch)
      await VoiceInput.stopListening({ abort: true });
      speechApi.stop.mockClear();
      const hungPermsA = deferred<{ speechRecognition: string }>();
      speechApi.requestPermissions.mockReturnValueOnce(hungPermsA.promise);
      const startA2 = VoiceInput.startListening(vi.fn(), vi.fn(), vi.fn());
      await vi.advanceTimersByTimeAsync(50);

      const abortA2 = VoiceInput.stopListening({ abort: true });
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_ABORT_DRAIN_MS);
      await abortA2;
      const stopCountBeforeB2 = speechApi.stop.mock.calls.length;

      speechApi.requestPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      speechApi.start.mockResolvedValueOnce({});
      await expect(VoiceInput.startListening(vi.fn(), vi.fn(), vi.fn())).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);

      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_PERMISSION_TIMEOUT_MS + 100);
      await expect(startA2).resolves.toBe(false);
      expect(speechApi.stop).toHaveBeenCalledTimes(stopCountBeforeB2);
      expect(VoiceInput.isListening()).toBe(true);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
    }
  });

  it('cleans up late-resolving native addListener handle after registration timeout (F2)', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    vi.useFakeTimers();
    try {
      const delayedListener = deferred<{ remove: ReturnType<typeof vi.fn> }>();
      const lateRemoveSpy = vi.fn(async () => undefined);
      const earlyRemoveSpies: Array<ReturnType<typeof vi.fn>> = [];
      speechApi.addListener.mockImplementation(async (eventName: string) => {
        if (eventName === 'listeningState') {
          return delayedListener.promise;
        }
        const remove = vi.fn(async () => undefined);
        earlyRemoveSpies.push(remove);
        return { remove };
      });

      const errors: string[] = [];
      const startPromise = VoiceInput.startListening(vi.fn(), vi.fn(), (e) => errors.push(e));
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_PREWARM_CALL_TIMEOUT_MS + 50);

      await expect(startPromise).resolves.toBe(false);
      expect(errors).toEqual(['Speech listener registration timed out']);
      for (const remove of earlyRemoveSpies) {
        expect(remove).toHaveBeenCalledTimes(1);
      }
      expect(lateRemoveSpy).not.toHaveBeenCalled();

      // Plugin finally resolves addListener well after timeout expired -> handle must be removed immediately
      delayedListener.resolve({ remove: lateRemoveSpy });
      await vi.advanceTimersByTimeAsync(0);
      expect(lateRemoveSpy).toHaveBeenCalledTimes(1);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
    }
  });

  it('invokes native prewarm?.() during prewarm, ignores prewarm failures, overlaps uncached addListener with checks, and does not stall start on slow passive prewarm', async () => {
    const prewarmSpy = vi.fn(async () => undefined);
    (speechApi as any).prewarm = prewarmSpy;
    try {
      // 1. Concurrent prewarm triggers native prewarm() once and caches checks cleanly
      await Promise.all([
        VoiceInput.prewarm({ requestPermission: false }),
        VoiceInput.prewarm({ requestPermission: false }),
      ]);
      expect(prewarmSpy).toHaveBeenCalledTimes(1);

      // Subsequent start consumes warm cache with 0 extra permission/available IPC calls
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(speechApi.requestPermissions).not.toHaveBeenCalled();
      expect(speechApi.available).toHaveBeenCalledTimes(1);
      await VoiceInput.stopListening({ abort: true });

      // 2. Native prewarm() rejection never breaks VoiceInput.prewarm() or cache population
      vi.resetModules();
      speechApi.available.mockClear();
      speechApi.checkPermissions.mockClear();
      prewarmSpy.mockRejectedValueOnce(new Error('metal warmup skipped'));
      VoiceInput = await import('../../src/components/VoiceInput.js');
      await expect(VoiceInput.prewarm({ requestPermission: false })).resolves.toBeUndefined();
      expect(prewarmSpy).toHaveBeenCalledTimes(2);

      // 3. Uncached start overlaps addListener with pending requestPermissions + available and skips stalled passive prewarm
      vi.resetModules();
      delete (speechApi as any).prewarm;
      speechApi.addListener.mockClear();
      speechApi.requestPermissions.mockClear();
      speechApi.available.mockClear();
      VoiceInput = await import('../../src/components/VoiceInput.js');

      const slowPassiveCheck = deferred<{ speechRecognition: string }>();
      speechApi.checkPermissions.mockReturnValueOnce(slowPassiveCheck.promise);
      const passivePrewarm = VoiceInput.prewarm({ requestPermission: false });

      const permGate = deferred<{ speechRecognition: string }>();
      const availGate = deferred<{ available: boolean }>();
      speechApi.requestPermissions.mockReturnValueOnce(permGate.promise);
      speechApi.available.mockReturnValueOnce(availGate.promise);

      const startPromise = VoiceInput.startListening(vi.fn());
      // Listeners register in parallel immediately without waiting for slow passive prewarm or sequential perm/avail settle
      await waitFor(() => expect(speechApi.addListener).toHaveBeenCalledTimes(4));
      expect(speechApi.requestPermissions).toHaveBeenCalledTimes(1);
      expect(speechApi.available).toHaveBeenCalledTimes(1);

      permGate.resolve({ speechRecognition: 'granted' });
      availGate.resolve({ available: true });
      await expect(startPromise).resolves.toBe(true);
      slowPassiveCheck.resolve({ speechRecognition: 'granted' });
      await passivePrewarm;
      await VoiceInput.stopListening({ abort: true });
    } finally {
      delete (speechApi as any).prewarm;
      await VoiceInput.stopListening({ abort: true });
    }
  });

  it('passes dynamic UI language in follow mode (including fallback and post-prewarm updates) and omits language in auto-detect mode on native and Web Speech', async () => {
    const mockStorage = (() => {
      const store = new Map<string, string>();
      return {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      };
    })();
    vi.stubGlobal('localStorage', mockStorage);
    try {
      // 1. Default mode is 'follow': prewarm first, then change UI language to ja -> native start receives ja-JP
      expect(VoiceInput.getVoiceLanguageMode()).toBe('follow');
      await VoiceInput.prewarm({ requestPermission: false });
      mockStorage.setItem('imcodes_lang', 'ja');
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledWith(expect.objectContaining({ language: 'ja-JP' }));
      await VoiceInput.stopListening({ abort: true });

      // 2. Switching UI language to zh-TW updates next start without re-prewarm
      speechApi.start.mockClear();
      mockStorage.setItem('imcodes_lang', 'zh-TW');
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledWith(expect.objectContaining({ language: 'zh-Hant' }));
      await VoiceInput.stopListening({ abort: true });

      // 3. Auto-detect mode omits language property completely on native start
      speechApi.start.mockClear();
      VoiceInput.setVoiceLanguageMode('auto');
      expect(VoiceInput.getVoiceLanguageMode()).toBe('auto');
      expect(VoiceInput.pickRecognitionLocale()).toBeUndefined();
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      const autoArgs = speechApi.start.mock.calls[0]?.[0] as Record<string, unknown>;
      expect('language' in autoArgs).toBe(false);
      await VoiceInput.stopListening({ abort: true });

      // 4. Web Speech follows UI language in 'follow' mode and resolves browser system locale (never '') in 'auto' mode
      const instances = browser();
      VoiceInput.setVoiceLanguageMode('follow');
      mockStorage.setItem('imcodes_lang', 'ja');
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(instances[0].lang).toBe('ja-JP');
      await VoiceInput.stopListening({ abort: true });

      vi.stubGlobal('navigator', { languages: ['zh-CN', 'en-US'], language: 'zh-CN' });
      VoiceInput.setVoiceLanguageMode('auto');
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(instances[1].lang).toBe('zh-CN');
      await VoiceInput.stopListening({ abort: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('primes native gesture on finger down once authorized, defers audio pause, replays buffered partials on adopt, and never prompts inside primeVoiceGesture', async () => {
    const audioPause = vi.fn();
    const audio = document.createElement('audio');
    Object.defineProperty(audio, 'paused', { value: false, configurable: true });
    audio.pause = audioPause;
    document.body.appendChild(audio);
    try {
      // Uncached/unauthorized state -> primeVoiceGesture refuses synchronously and never prompts permissions
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(false);
      expect(speechApi.requestPermissions).not.toHaveBeenCalled();
      expect(speechApi.start).not.toHaveBeenCalled();

      // Passive prewarm confirms granted permission + availability without prompting
      speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false });
      expect(speechApi.requestPermissions).not.toHaveBeenCalled();

      // Finger down: primeVoiceGesture starts native capture immediately with deferred audio pause
      const earlyLevels: number[] = [];
      VoiceInput.onAudioLevel((lvl) => earlyLevels.push(lvl));
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await waitFor(() => expect(speechApi.start).toHaveBeenCalledTimes(1));
      expect(audioPause).not.toHaveBeenCalled();

      // Early audio level while primed stays suppressed; early first-syllable partial is buffered
      listeners.audioLevel?.({ level: 0.7 });
      expect(earlyLevels).toEqual([]);
      listeners.partialResults?.({ matches: ['你好'], isFinal: false });
      listeners.listeningState?.({ status: 'started' });

      // Hold threshold clears: startListening adopts without re-calling start/requestPermissions, pauses media, and replays buffered state
      const results: Array<[string, boolean]> = [];
      const listeningStates: boolean[] = [];
      const errors: string[] = [];
      await expect(VoiceInput.startListening(
        (txt, fin) => results.push([txt, fin]),
        (l) => listeningStates.push(l),
        (e) => errors.push(e),
      )).resolves.toBe(true);

      expect(speechApi.start).toHaveBeenCalledTimes(1);
      expect(speechApi.requestPermissions).not.toHaveBeenCalled();
      expect(audioPause).toHaveBeenCalledTimes(1);
      expect(listeningStates).toEqual([true]);
      expect(results).toEqual([['你好', false]]);
      expect(errors).toEqual([]);

      // Live audio levels and subsequent partials flow once adopted
      listeners.audioLevel?.({ level: 0.9 });
      expect(earlyLevels).toEqual([0.9]);
      listeners.partialResults?.({ matches: ['你好世界'], isFinal: true });
      expect(results).toEqual([['你好', false], ['你好世界', true]]);

      await VoiceInput.stopListening({ abort: true });
    } finally {
      VoiceInput.onAudioLevel(null);
      audio.remove();
    }
  });

  it('cancels primed native short taps cleanly without media pause or errors, skips stop before startInvoked, and serializes Tap1->Hold2', async () => {
    const audioPause = vi.fn();
    const audio = document.createElement('audio');
    Object.defineProperty(audio, 'paused', { value: false, configurable: true });
    audio.pause = audioPause;
    document.body.appendChild(audio);
    try {
      speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false });

      // 1. Tap cancelled BEFORE async addListener completes -> never invokes native start() or stop()
      const gateListener = deferred<{ remove: () => Promise<void> }>();
      speechApi.addListener.mockReturnValueOnce(gateListener.promise);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      VoiceInput.cancelVoiceGesturePrime();
      gateListener.resolve({ remove: async () => {} });
      await new Promise((r) => setTimeout(r, 0));
      expect(speechApi.start).not.toHaveBeenCalled();
      expect(speechApi.stop).not.toHaveBeenCalled();
      expect(audioPause).not.toHaveBeenCalled();

      // 2. Tap1 starts native capture then releases -> cancelVoiceGesturePrime stops & drains cleanly; immediate Hold2 serializes behind drain
      const stopDrain1 = deferred<void>();
      speechApi.stop.mockReturnValueOnce(stopDrain1.promise);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await waitFor(() => expect(speechApi.start).toHaveBeenCalledTimes(1));
      VoiceInput.cancelVoiceGesturePrime();
      listeners.recognitionError?.({ message: 'dying primed tap error' });
      expect(speechApi.stop).toHaveBeenCalledTimes(1);
      expect(audioPause).not.toHaveBeenCalled();

      // Recognition error during dying primed tap must NEVER surface to hold error callback
      const onError = vi.fn();
      const hold2Results: Array<[string, boolean]> = [];
      const hold2Promise = VoiceInput.startListening(
        (t, f) => hold2Results.push([t, f]),
        undefined,
        onError,
      );
      // Hold2 waits for Tap1 stop drain before starting
      await Promise.resolve();
      expect(speechApi.start).toHaveBeenCalledTimes(1);

      stopDrain1.resolve();
      await expect(hold2Promise).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      expect(audioPause).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      listeners.partialResults?.({ matches: ['第二段'], isFinal: true });
      expect(hold2Results).toEqual([['第二段', true]]);

      await VoiceInput.stopListening({ abort: true });
    } finally {
      audio.remove();
    }
  });

  it('retains 120s authorized prime readiness past 15s prewarm TTL, invalidates on permission revocation, and routes triggerHapticFeedback cleanly', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-15T00:00:00Z'));
      speechApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValue({ available: true });
      await VoiceInput.prewarm({ requestPermission: false });

      // Past 15s prewarm TTL (30s < 120s), finger-down priming still works immediately
      await vi.advanceTimersByTimeAsync(30_000);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      VoiceInput.cancelVoiceGesturePrime();
      await vi.advanceTimersByTimeAsync(0);

      // Permission revoked in OS settings -> passive prewarm clears authorized prime readiness
      speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'denied' });
      await VoiceInput.prewarm({ requestPermission: false });
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    // Haptics: both Android and iOS Capacitor shells invoke native performHaptic({ style }),
    // falling back cleanly to navigator.vibrate when missing or rejected (never throwing).
    const vibrateSpy = vi.fn(() => true);
    const origVibrate = navigator.vibrate;
    Object.defineProperty(navigator, 'vibrate', { value: vibrateSpy, configurable: true });
    const performHaptic = vi.fn().mockResolvedValue(undefined);
    (speechApi as any).performHaptic = performHaptic;
    const origCap = (globalThis as any).Capacitor;
    try {
      (globalThis as any).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
      await VoiceInput.triggerHapticFeedback(20, 'medium');
      expect(performHaptic).toHaveBeenCalledTimes(1);
      expect(performHaptic).toHaveBeenLastCalledWith({ style: 'medium' });
      expect(vibrateSpy).not.toHaveBeenCalled();

      performHaptic.mockRejectedValueOnce(new Error('haptic disabled'));
      await VoiceInput.triggerHapticFeedback(20, 'medium');
      expect(vibrateSpy).toHaveBeenCalledWith(20);

      vibrateSpy.mockClear();
      (globalThis as any).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
      await VoiceInput.triggerHapticFeedback(12, 'selection');
      await VoiceInput.triggerHapticFeedback(18, 'success');
      await VoiceInput.triggerHapticFeedback(15, 'warning');
      await VoiceInput.triggerHapticFeedback(12, 'light');
      expect(performHaptic).toHaveBeenCalledTimes(6);
      expect(performHaptic).toHaveBeenNthCalledWith(3, { style: 'selection' });
      expect(performHaptic).toHaveBeenNthCalledWith(4, { style: 'success' });
      expect(performHaptic).toHaveBeenNthCalledWith(5, { style: 'warning' });
      expect(performHaptic).toHaveBeenNthCalledWith(6, { style: 'light' });
      expect(vibrateSpy).not.toHaveBeenCalled();

      // Legacy native shell rejecting performHaptic degrades cleanly without throwing
      performHaptic.mockRejectedValueOnce(new Error('UNIMPLEMENTED'));
      await expect(VoiceInput.triggerHapticFeedback(15, 'warning')).resolves.toBeUndefined();
      expect(vibrateSpy).toHaveBeenCalledWith(15);

      vibrateSpy.mockClear();
      delete (speechApi as any).performHaptic;
      await expect(VoiceInput.triggerHapticFeedback(20)).resolves.toBeUndefined();
      expect(vibrateSpy).toHaveBeenCalledWith(20);
    } finally {
      delete (speechApi as any).performHaptic;
      (globalThis as any).Capacitor = origCap;
      Object.defineProperty(navigator, 'vibrate', { value: origVibrate, configurable: true });
    }
  });

  it('defaults iOS prewarm and direct voice capture to Apple SpeechRecognition without calling StreamingSpeech', async () => {
    const origCap = (globalThis as any).Capacitor;
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    };
    try {
      expect(VoiceInput.getVoiceRecognitionEngine()).toBe('system');
      await VoiceInput.prewarm({ requestPermission: false });
      expect(streamingApi.prewarm).not.toHaveBeenCalled();

      const started = await VoiceInput.startListening(() => {});
      expect(started).toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      expect(streamingApi.prewarm).not.toHaveBeenCalled();
      expect(streamingApi.start).not.toHaveBeenCalled();
      expect(VoiceInput.getActiveVoiceService()).toEqual({ kind: 'local_system' });
    } finally {
      await VoiceInput.stopListening({ abort: true });
      (globalThis as any).Capacitor = origCap;
    }
  });

  it.each(['ios', 'android'] as const)(
    'routes triggerHapticFeedback to StreamingSpeech even when imcodes_voice_engine=system uses platform SpeechRecognition on %s',
    async (platform) => {
      const vibrateSpy = vi.fn(() => true);
      const origVibrate = navigator.vibrate;
      Object.defineProperty(navigator, 'vibrate', { value: vibrateSpy, configurable: true });
      const origCap = (globalThis as any).Capacitor;
      try {
        (globalThis as any).Capacitor = {
          isNativePlatform: () => true,
          getPlatform: () => platform,
          isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        };
        VoiceInput.setVoiceRecognitionEngine('system');

        // Speech recognition still uses @capgo/capacitor-speech-recognition (speechApi), NOT streamingApi.
        const started = await VoiceInput.startListening(() => {}, () => {});
        expect(started).toBe(true);
        expect(speechApi.start).toHaveBeenCalledTimes(1);
        expect(streamingApi.start).not.toHaveBeenCalled();

        // Native haptics still route to StreamingSpeech.performHaptic without falling back to navigator.vibrate.
        await VoiceInput.triggerHapticFeedback(20, 'medium');
        await VoiceInput.triggerHapticFeedback(12, 'selection');
        await VoiceInput.triggerHapticFeedback(12, 'light');
        await VoiceInput.triggerHapticFeedback(18, 'success');
        await VoiceInput.triggerHapticFeedback(15, 'warning');

        expect(streamingApi.performHaptic.mock.calls).toEqual([
          [{ style: 'medium' }],
          [{ style: 'selection' }],
          [{ style: 'light' }],
          [{ style: 'success' }],
          [{ style: 'warning' }],
        ]);
        expect(vibrateSpy).not.toHaveBeenCalled();

        // Rejection on StreamingSpeech still degrades cleanly without throwing.
        streamingApi.performHaptic.mockRejectedValueOnce(new Error('UNIMPLEMENTED'));
        await expect(VoiceInput.triggerHapticFeedback(15, 'warning')).resolves.toBeUndefined();
        expect(vibrateSpy).toHaveBeenCalledWith(15);

        await VoiceInput.stopListening({ abort: true });
      } finally {
        localStorage.clear();
        (globalThis as any).Capacitor = origCap;
        Object.defineProperty(navigator, 'vibrate', { value: origVibrate, configurable: true });
      }
    },
  );

  it('skips local primeVoiceGesture when an online primary remote voice provider is configured', async () => {
    speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
    speechApi.available.mockResolvedValueOnce({ available: true });
    await VoiceInput.prewarm({ requestPermission: false });

    const remoteClient = await import('../../src/remote-voice-client.js');
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia },
      permissions: { query: vi.fn(async () => ({ state: 'prompt' })) },
      language: 'en-US',
      languages: ['en-US'],
    });
    try {
      remoteClient.resetRemoteVoiceClientForTesting({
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
      await VoiceInput.prewarm({ requestPermission: false });
      await new Promise((r) => setTimeout(r, 0));
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(false);
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(speechApi.start).not.toHaveBeenCalled();
    } finally {
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('primes remote PCM capture without touching local SpeechRecognition when mic permission is known granted', async () => {
    const remoteClient = await import('../../src/remote-voice-client.js');
    const stopTrack = vi.fn();
    const closeCtx = vi.fn(async () => {});
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] }));
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia },
      permissions: { query: vi.fn(async () => ({ state: 'granted' })) },
      language: 'en-US',
      languages: ['en-US'],
    });
    vi.stubGlobal('AudioContext', class {
      sampleRate = 16_000;
      state = 'running';
      destination = {};
      close = closeCtx;
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
    });

    try {
      remoteClient.resetRemoteVoiceClientForTesting({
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
      await VoiceInput.prewarm({ requestPermission: false });
      await new Promise((r) => setTimeout(r, 0));

      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
      expect(speechApi.start).not.toHaveBeenCalled();

      VoiceInput.cancelVoiceGesturePrime();
      expect(stopTrack).toHaveBeenCalledTimes(1);
      expect(closeCtx).toHaveBeenCalledTimes(1);
      // Remote voice provider with known-granted mic permission DOES prime at t=0
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
    } finally {
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('needsPointerDownGesturePrime returns true for browser Web Speech and cached-permission native/remote, and false when permission is uncached or on PC App', async () => {
    const remoteClient = await import('../../src/remote-voice-client.js');
    const origCap = (globalThis as any).Capacitor;
    class StubSpeechRecognition {
      start = vi.fn();
      stop = vi.fn();
      abort = vi.fn();
    }
    try {
      // 1. Browser Web Speech without remote provider -> true
      (globalThis as any).Capacitor = { isNativePlatform: () => false };
      vi.stubGlobal('SpeechRecognition', StubSpeechRecognition);
      remoteClient.resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [] });
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

      // 2. Capacitor native WITHOUT cached prewarm permission -> false (never prompt on tap)
      (globalThis as any).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios', isPluginAvailable: () => true };
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);

      // 3. Capacitor native AFTER prewarm verifies permission + availability -> true (t=0 capture enabled)
      speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false });
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

      // 4. Online remote voice WITHOUT known-granted mic permission -> false
      vi.stubGlobal('navigator', {
        mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
        permissions: { query: vi.fn(async () => ({ state: 'prompt' })) },
        language: 'en-US',
        languages: ['en-US'],
      });
      vi.stubGlobal('AudioContext', class {
        sampleRate = 16_000;
        state = 'running';
        destination = {};
        close = vi.fn(async () => {});
        createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
        createScriptProcessor = () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null });
        createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
      });
      remoteClient.resetRemoteVoiceClientForTesting({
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
      await VoiceInput.prewarm({ requestPermission: false });
      await new Promise((r) => setTimeout(r, 0));
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);

      // 5. Online remote voice WITH live granted PermissionStatus -> true
      (navigator as unknown as { permissions: { query: ReturnType<typeof vi.fn> } }).permissions.query = vi.fn(
        async () => ({ state: 'granted' }),
      );
      await remoteClient.probeRemoteMicPermission({ forceRefresh: true });
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
    } finally {
      (globalThis as any).Capacitor = origCap;
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('starts native capture at t=0 when prewarmed, preserves opening syllables across hold adoption without restarting, and recovers across rapid tap-cancel-hold', async () => {
    speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
    speechApi.available.mockResolvedValueOnce({ available: true });
    await VoiceInput.prewarm({ requestPermission: false });
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

    // 1. Rapid short tap primes at t=0 and cancels cleanly without stalling subsequent hold
    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    await waitFor(() => expect(speechApi.start).toHaveBeenCalledTimes(1));
    VoiceInput.cancelVoiceGesturePrime();
    await waitFor(() => expect(speechApi.stop).toHaveBeenCalledTimes(1));

    // 2. Immediate second press starts native capture at t=0, receives opening syllables before hold activation,
    // and startListening() adopts the active session without restarting speechApi.start.
    speechApi.start.mockClear();
    speechApi.stop.mockClear();
    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    await waitFor(() => expect(speechApi.start).toHaveBeenCalledTimes(1));
    listeners.listeningState?.({ status: 'started' });
    listeners.partialResults?.({ matches: ['你好世界'] });

    const results: Array<{ text: string; isFinal: boolean }> = [];
    const listeningStates: boolean[] = [];
    await expect(
      VoiceInput.startListening(
        (text, isFinal) => results.push({ text, isFinal }),
        (listening) => listeningStates.push(listening),
      ),
    ).resolves.toBe(true);

    expect(speechApi.start).toHaveBeenCalledTimes(1);
    expect(listeningStates).toEqual([true]);
    expect(results).toEqual([{ text: '你好世界', isFinal: false }]);

    await VoiceInput.stopListening();
    expect(speechApi.stop).toHaveBeenCalledTimes(1);
  });

  it('activates TTS suppression across active capture lifecycles without interrupting un-adopted deferAudioPause taps, and never leaks suppression on failure or abort', async () => {
    const tts = await import('../../src/tts.js');
    await tts.__resetTtsForTests();
    const synth = { speak: vi.fn(), cancel: vi.fn() };
    vi.stubGlobal('speechSynthesis', synth);
    vi.stubGlobal('SpeechSynthesisUtterance', class {
      text: string;
      lang = '';
      rate = 1;
      onend: (() => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      constructor(text: string) { this.text = text; }
    });

    try {
      // 1. When active TTS is playing and no non-preemptive Web Audio pre-roll is available/granted,
      //    pointerdown deferAudioPause MUST NOT call native speechApi.start (which stops native TTS);
      //    only confirmed hold (startListening) stops TTS.
      speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false });
      await expect(tts.speakText('Background reply playing', { messageId: 'bg-1', lang: 'en-US' })).resolves.toEqual({ started: true });
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(false);
      expect(speechApi.start).not.toHaveBeenCalled();
      expect(tts.isTtsVoiceCaptureActive()).toBe(false);
      expect(tts.getTtsState().status).toBe('speaking');
      VoiceInput.cancelVoiceGesturePrime();
      await new Promise((r) => setTimeout(r, 0));
      expect(tts.isTtsVoiceCaptureActive()).toBe(false);
      expect(tts.getTtsState().status).toBe('speaking');

      // 1b. Per Brain allow-confirmed-hold ruling: even with StreamingSpeech + granted Web Audio, local native
      //     has no lossless non-preemptive switch, so active TTS blocks t=0 prime (waiting for confirmed hold)
      //     and leaves TTS speaking across short taps without calling streamingApi.start or getUserMedia.
      const remoteClient = await import('../../src/remote-voice-client.js');
      (globalThis as any).Capacitor = {
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      };
      const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] }));
      vi.stubGlobal('navigator', {
        mediaDevices: { getUserMedia },
        permissions: { query: vi.fn(async () => ({ state: 'granted' })) },
        language: 'en-US',
        languages: ['en-US'],
      });
      vi.stubGlobal('AudioContext', class {
        sampleRate = 16_000;
        state = 'running';
        destination = {};
        close = vi.fn(async () => {});
        createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
        createScriptProcessor = () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null });
        createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
      });
      streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      streamingApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      await waitFor(() => expect(remoteClient.hasGrantedWebAudioCapture()).toBe(true));
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(false);
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(streamingApi.start).not.toHaveBeenCalled();
      expect(tts.getTtsState().status).toBe('speaking');
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(streamingApi.start).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(tts.getTtsState().status).toBe('idle'));
      await VoiceInput.stopListening();
      remoteClient.resetRemoteVoiceClientForTesting();
      (globalThis as any).Capacitor = { isNativePlatform: () => true };

      // 2. New background TTS starts cleanly once idle -> active capture stops TTS, suppresses new speakText calls, and releases on stop/error.
      await expect(tts.speakText('Second background reply', { messageId: 'bg-1b', lang: 'en-US' })).resolves.toEqual({ started: true });
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(tts.isTtsVoiceCaptureActive()).toBe(true);
      await waitFor(() => expect(tts.getTtsState().status).toBe('idle'));
      await expect(tts.speakText('Suppressed mid-dictation', { messageId: 'bg-2', lang: 'en-US' })).resolves.toEqual({
        started: false,
        reason: 'suppressed',
      });

      await VoiceInput.stopListening();
      expect(tts.isTtsVoiceCaptureActive()).toBe(false);

      // 3. Error / abort cleanly releases suppression.
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(tts.isTtsVoiceCaptureActive()).toBe(true);
      listeners.recognitionError?.({ message: 'audio_error' });
      await waitFor(() => expect(tts.isTtsVoiceCaptureActive()).toBe(false));

      // 4. Web Speech capture + onend releases suppression cleanly.
      (globalThis as any).Capacitor = { isNativePlatform: () => false };
      let webRec: any = null;
      vi.stubGlobal('SpeechRecognition', class {
        lang = '';
        continuous = false;
        interimResults = false;
        maxAlternatives = 1;
        onstart: (() => void) | null = null;
        onaudiostart: (() => void) | null = null;
        onresult: ((ev: any) => void) | null = null;
        onerror: ((ev: any) => void) | null = null;
        onend: (() => void) | null = null;
        start = vi.fn(() => { webRec = this; });
        stop = vi.fn();
        abort = vi.fn();
      });
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(tts.isTtsVoiceCaptureActive()).toBe(true);
      webRec.onstart?.();
      webRec.onend?.();
      expect(tts.isTtsVoiceCaptureActive()).toBe(false);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      await tts.__resetTtsForTests();
      vi.unstubAllGlobals();
    }
  });

  it('counterexample (P0 #3): rapid tap -> tap -> hold unbinds unstarted queued prime synchronously without NATIVE_ABORT_DRAIN_MS circular hang', async () => {
    vi.useFakeTimers();
    try {
      speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false });

      const stop1Deferred = deferred<void>();
      speechApi.stop.mockImplementationOnce(() => stop1Deferred.promise);

      // Tap #1 starts immediately on speechApi.start
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      VoiceInput.cancelVoiceGesturePrime();

      // Tap #2 detaches slow stop1 immediately and primes cleanly without waiting
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      VoiceInput.cancelVoiceGesturePrime();

      // Hold #3 also starts immediately without hanging behind stop1Deferred
      const start3Promise = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      await expect(start3Promise).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(3);

      stop1Deferred.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await VoiceInput.stopListening({ abort: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('counterexample (P0 #4): prewarmed primary offline/downloading fallback keys primaryRecognition for t=0 prime and adoption without double start', async () => {
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    };
    streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
    streamingApi.available.mockResolvedValueOnce({ available: false });
    speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
    speechApi.available.mockResolvedValueOnce({ available: true });

    await VoiceInput.prewarm({ requestPermission: false });
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    await waitFor(() => expect(speechApi.start).toHaveBeenCalledTimes(1));
    expect(streamingApi.start).not.toHaveBeenCalled();
    listeners.listeningState?.({ status: 'started' });
    listeners.partialResults?.({ matches: ['兜底首字'] });

    const results: Array<{ text: string; isFinal: boolean }> = [];
    await expect(
      VoiceInput.startListening((text, isFinal) => results.push({ text, isFinal })),
    ).resolves.toBe(true);
    expect(speechApi.start).toHaveBeenCalledTimes(1);
    expect(results).toEqual([{ text: '兜底首字', isFinal: false }]);
    await VoiceInput.stopListening({ abort: true });
  });

  it('counterexample (P0 #2 native): invalidates native prime cache on TTL expiry and synchronously clears stale grant on forceRefresh', async () => {
    vi.useFakeTimers();
    try {
      speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false });
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

      // 1. Advance past 5-minute TTL -> expires cached t=0 prime and schedules passive refresh
      const refreshPerms = deferred<{ speechRecognition: 'granted' | 'denied' }>();
      speechApi.checkPermissions.mockReturnValueOnce(refreshPerms.promise);
      speechApi.available.mockResolvedValueOnce({ available: true });
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      refreshPerms.resolve({ speechRecognition: 'granted' });
      await vi.advanceTimersByTimeAsync(0);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

      // 2. Foreground forceRefresh synchronously clears stale grant WHILE checkPermissions is pending;
      //    revoked permission stays false after check completes.
      const revokedPerms = deferred<{ speechRecognition: 'granted' | 'denied' }>();
      speechApi.checkPermissions.mockReturnValueOnce(revokedPerms.promise);
      const refreshP = VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(false);
      revokedPerms.resolve({ speechRecognition: 'denied' });
      await refreshP;
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counterexample (P0 #1 mid-await TTS): aborts speculative native prime before speechApi.start if TTS begins during async addListener', async () => {
    const tts = await import('../../src/tts.js');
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
    try {
      speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false });

      const gateListener = deferred<{ remove: () => Promise<void> }>();
      speechApi.addListener.mockReturnValueOnce(gateListener.promise);

      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      expect(speechApi.start).not.toHaveBeenCalled();

      // TTS begins while native listener registration is still pending
      await expect(tts.speakText('Started mid-await', { messageId: 'mid-1', lang: 'en-US' })).resolves.toEqual({ started: true });
      gateListener.resolve({ remove: async () => {} });
      await new Promise((r) => setTimeout(r, 0));

      expect(speechApi.start).not.toHaveBeenCalled();
      expect(tts.getTtsState().status).toBe('speaking');
      VoiceInput.cancelVoiceGesturePrime();
      expect(tts.getTtsState().status).toBe('speaking');
    } finally {
      await VoiceInput.stopListening({ abort: true });
      await tts.__resetTtsForTests();
      vi.unstubAllGlobals();
    }
  });

  it('counterexample (P0 #2 old-shell native-only grant): native checkPermissions/requestPermissions NEVER marks WebView mic permission granted when startRawPcmCapture is absent', async () => {
    const remoteClient = await import('../../src/remote-voice-client.js');
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] }));
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia },
      permissions: { query: vi.fn(async () => ({ state: 'prompt' })) },
      language: 'en-US',
      languages: ['en-US'],
    });
    vi.stubGlobal('AudioContext', class {
      sampleRate = 16_000;
      state = 'running';
      destination = {};
      close = vi.fn(async () => {});
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
    });
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    };
    try {
      remoteClient.resetRemoteVoiceClientForTesting({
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
      streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      const res = await VoiceInput.ensureNativeMicPermissionForHold();
      expect(res.granted).toBe(true);
      expect(remoteClient.isWebMicPermissionKnownGranted()).toBe(false);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(false);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(false);
      expect(getUserMedia).not.toHaveBeenCalled();
    } finally {
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('counterexample (Round 3 P0 #1 native): prewarm granted -> revoked to prompt before prime aborts without start/requestPermissions, and primary error + fallback=prompt never calls fallback.requestPermissions on short tap', async () => {
    // 1. Prewarm granted, then checkPermissions revoked to prompt before speculative prime ->
    //    must NOT call speechApi.start or speechApi.requestPermissions on tap; confirmed hold still prompts and starts.
    speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
    speechApi.available.mockResolvedValueOnce({ available: true });
    await VoiceInput.prewarm({ requestPermission: false });
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

    speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'prompt' });
    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(speechApi.start).not.toHaveBeenCalled();
    expect(speechApi.requestPermissions).not.toHaveBeenCalled();
    VoiceInput.cancelVoiceGesturePrime();

    speechApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'prompt' });
    speechApi.requestPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
    speechApi.available.mockResolvedValueOnce({ available: true });
    await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
    expect(speechApi.requestPermissions).toHaveBeenCalledTimes(1);
    expect(speechApi.start).toHaveBeenCalledTimes(1);
    await VoiceInput.stopListening({ abort: true });

    // 2. Primary start fails with non-permission error while fallback checkPermissions='prompt':
    //    speculative prime MUST NOT call fallback speechApi.requestPermissions or speechApi.start;
    //    subsequent confirmed hold still resolves fallback permission and captures cleanly.
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    };
    streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
    streamingApi.available.mockResolvedValueOnce({ available: true });
    await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

    speechApi.requestPermissions.mockClear();
    speechApi.start.mockClear();
    streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
    streamingApi.start.mockRejectedValueOnce(new Error('Offline model start error'));
    speechApi.available.mockResolvedValue({ available: true });
    speechApi.checkPermissions.mockResolvedValue({ speechRecognition: 'prompt' });

    expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
    await waitFor(() => expect(streamingApi.start).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(speechApi.requestPermissions).not.toHaveBeenCalled();
    expect(speechApi.start).not.toHaveBeenCalled();
    VoiceInput.cancelVoiceGesturePrime();

    // Confirmed hold after speculative fallback-prompt abort still enters normal permission + capture path
    streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
    streamingApi.available.mockResolvedValueOnce({ available: true });
    streamingApi.start.mockRejectedValueOnce(new Error('Offline model start error'));
    speechApi.requestPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
    await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
    expect(speechApi.requestPermissions).toHaveBeenCalledTimes(1);
    expect(speechApi.start).toHaveBeenCalledTimes(1);
    await VoiceInput.stopListening({ abort: true });
  });

  it('counterexample (Round 3 P0 #2 fallback TTS guard): primary non-permission failure + TTS starts while fallback addListener awaits skips fallback.start, cleans listeners, preserves TTS, and next hold captures', async () => {
    const tts = await import('../../src/tts.js');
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
    VoiceInput.setVoiceRecognitionEngine('builtin');
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    };
    try {
      streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      streamingApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });

      const removeFallbackListener = vi.fn(async () => {});
      const gateFallbackListener = deferred<{ remove: () => Promise<void> }>();
      streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      streamingApi.start.mockRejectedValueOnce(new Error('Offline engine glitch'));
      speechApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValue({ available: true });
      speechApi.addListener.mockReturnValueOnce(gateFallbackListener.promise);

      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await waitFor(() => expect(streamingApi.start).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(speechApi.addListener).toHaveBeenCalled());

      // TTS starts while fallback listener registration is still pending
      await expect(tts.speakText('Fallback TTS preservation', { messageId: 'fb-tts-1', lang: 'en-US' })).resolves.toEqual({ started: true });
      gateFallbackListener.resolve({ remove: removeFallbackListener });
      await new Promise((r) => setTimeout(r, 0));

      expect(speechApi.start).not.toHaveBeenCalled();
      expect(removeFallbackListener).toHaveBeenCalled();
      expect(tts.getTtsState().status).toBe('speaking');
      VoiceInput.cancelVoiceGesturePrime();
      expect(tts.getTtsState().status).toBe('speaking');

      // Confirmed hold afterwards stops TTS cleanly and captures via fallback
      streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      streamingApi.available.mockResolvedValueOnce({ available: true });
      streamingApi.start.mockRejectedValueOnce(new Error('Offline engine glitch'));
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      await waitFor(() => expect(tts.getTtsState().status).toBe('idle'));
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      await VoiceInput.stopListening({ abort: true });
    } finally {
      await VoiceInput.stopListening({ abort: true });
      await tts.__resetTtsForTests();
      vi.unstubAllGlobals();
    }
  });

  it('auditor async native permission adoption: uses confirmed hold live hotwords (BetaTerm) instead of stale primed AlphaTerm when adopted while checkPermissions is pending', async () => {
    VoiceInput.setVoiceRecognitionEngine('builtin');
    const origCap = (globalThis as any).Capacitor;
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      isPluginAvailable: () => true,
      getPlatform: () => 'ios',
    };
    const hotwordsMod = await import('../../src/voice-hotwords.js');
    hotwordsMod.resetVoiceHotwordsScopeForTesting();
    hotwordsMod.setProjectVoiceHotwordsRaw('proj-a', 'AlphaTerm');
    hotwordsMod.setProjectVoiceHotwordsRaw('proj-b', 'BetaTerm');
    try {
      streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      streamingApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });

      const pendingCheck = deferred<{ speechRecognition: 'granted' }>();
      streamingApi.checkPermissions.mockReturnValueOnce(pendingCheck.promise);

      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true, projectKey: 'proj-a' })).toBe(true);
      await waitFor(() => expect(streamingApi.addListener).toHaveBeenCalledTimes(4));
      await new Promise((r) => setTimeout(r, 0));
      expect(streamingApi.start).not.toHaveBeenCalled();

      const holdP = VoiceInput.startListening(vi.fn(), undefined, undefined, { projectKey: 'proj-b' });
      pendingCheck.resolve({ speechRecognition: 'granted' });
      await expect(holdP).resolves.toBe(true);

      expect(streamingApi.start).toHaveBeenCalledTimes(1);
      expect(streamingApi.start.mock.calls[0]?.[0]?.hotwords).toEqual(['BetaTerm']);
      await VoiceInput.stopListening({ abort: true });
    } finally {
      hotwordsMod.resetVoiceHotwordsScopeForTesting();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('auditor async native permission adoption: requests fallback permission and starts when hold confirms while silent fallback checkPermissions is still pending on prompt', async () => {
    VoiceInput.setVoiceRecognitionEngine('builtin');
    const origCap = (globalThis as any).Capacitor;
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      getPlatform: () => 'ios',
    };
    try {
      streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      streamingApi.available.mockResolvedValueOnce({ available: true });
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });

      const pendingFallbackCheck = deferred<{ speechRecognition: 'prompt' }>();
      streamingApi.checkPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      streamingApi.start.mockRejectedValueOnce(new Error('Offline engine glitch'));
      speechApi.checkPermissions.mockReturnValueOnce(pendingFallbackCheck.promise);
      speechApi.requestPermissions.mockResolvedValueOnce({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValueOnce({ available: true });

      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await waitFor(() => expect(streamingApi.start).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(speechApi.checkPermissions).toHaveBeenCalledTimes(1));
      expect(speechApi.requestPermissions).not.toHaveBeenCalled();

      // User confirms hold WHILE silent fallback checkPermissions is still pending
      const holdP = VoiceInput.startListening(vi.fn());
      pendingFallbackCheck.resolve({ speechRecognition: 'prompt' });
      await expect(holdP).resolves.toBe(true);

      expect(speechApi.requestPermissions).toHaveBeenCalledTimes(1);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      await VoiceInput.stopListening({ abort: true });
    } finally {
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('normalizes raw voice waveform levels with noise-floor cutoff and perceptual boost for mobile RMS', () => {
    expect(VoiceInput.normalizeVoiceWaveformLevel(Number.NaN)).toBe(0);
    expect(VoiceInput.normalizeVoiceWaveformLevel(-0.5)).toBe(0);
    expect(VoiceInput.normalizeVoiceWaveformLevel(0)).toBe(0);
    expect(VoiceInput.normalizeVoiceWaveformLevel(0.004)).toBe(0);
    const low = VoiceInput.normalizeVoiceWaveformLevel(0.02);
    const mid = VoiceInput.normalizeVoiceWaveformLevel(0.08);
    const high = VoiceInput.normalizeVoiceWaveformLevel(0.8);
    expect(low).toBeGreaterThan(0.18);
    expect(mid).toBeGreaterThan(low);
    expect(high).toBeLessThan(0.95);
    expect(VoiceInput.normalizeVoiceWaveformLevel(1.5)).toBe(1);
  });

  it('reuses 5-minute _lastAuthorizedPrewarm cache past 15s PREWARM_CACHE_TTL_MS without repeating requestPermissions/available IPC', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-25T06:00:00Z'));
      speechApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValue({ available: true });
      await VoiceInput.prewarm({ requestPermission: false });
      expect(speechApi.checkPermissions).toHaveBeenCalledTimes(1);
      expect(speechApi.available).toHaveBeenCalledTimes(1);

      speechApi.checkPermissions.mockClear();
      speechApi.requestPermissions.mockClear();
      speechApi.available.mockClear();

      // Advance 60s: past 15s PREWARM_CACHE_TTL_MS, within 300s NATIVE_PRIME_CACHE_TTL_MS
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      expect(speechApi.requestPermissions).not.toHaveBeenCalled();
      expect(speechApi.available).not.toHaveBeenCalled();
      await VoiceInput.stopListening({ abort: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes project hotwords during warm-cache prime and restarts mismatched native capture cleanly without clearing prewarm', async () => {
    VoiceInput.setVoiceRecognitionEngine('builtin');
    const origCap = (globalThis as any).Capacitor;
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      isPluginAvailable: () => true,
      getPlatform: () => 'ios',
    };
    const hotwordsMod = await import('../../src/voice-hotwords.js');
    hotwordsMod.resetVoiceHotwordsScopeForTesting();
    hotwordsMod.setProjectVoiceHotwordsRaw('proj-a', 'AlphaTerm\nalpha term => AlphaTerm');
    hotwordsMod.setProjectVoiceHotwordsRaw('proj-b', 'BetaTerm\nbeta term => BetaTerm');

    try {
      await VoiceInput.prewarm({ requestPermission: false });
      streamingApi.checkPermissions.mockClear();
      streamingApi.requestPermissions.mockClear();
      streamingApi.available.mockClear();

      // 1. Prime with proj-a: StreamingSpeech.start receives proj-a hotwords immediately.
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true, projectKey: 'proj-a' })).toBe(true);
      await waitFor(() => expect(streamingApi.start).toHaveBeenCalledTimes(1));
      expect(streamingApi.start.mock.calls[0]?.[0]).toMatchObject({ hotwords: ['AlphaTerm', 'alpha term'] });

      // Adopt with matching proj-a: reuses primed session with zero restart, and applies proj-a post-processing.
      const resA = vi.fn();
      await expect(VoiceInput.startListening(resA, undefined, undefined, { projectKey: 'proj-a' })).resolves.toBe(true);
      expect(streamingApi.start).toHaveBeenCalledTimes(1);
      listeners.partialResults?.({ matches: ['check alpha term now'], isFinal: true });
      expect(resA).toHaveBeenLastCalledWith('check AlphaTerm now', true);
      await VoiceInput.stopListening({ abort: true });

      // 2. Prime without project (empty/global) while native start fires, then adopt with proj-b:
      //    must stop the mismatched primed capture and restart native start with proj-b hotwords
      //    without clearing prewarm / re-calling requestPermissions or available.
      streamingApi.start.mockClear();
      streamingApi.stop.mockClear();
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true, projectKey: null })).toBe(true);
      await waitFor(() => expect(streamingApi.start).toHaveBeenCalledTimes(1));
      expect(streamingApi.start.mock.calls[0]?.[0]?.hotwords).toBeUndefined();

      const resB = vi.fn();
      await expect(VoiceInput.startListening(resB, undefined, undefined, { projectKey: 'proj-b' })).resolves.toBe(true);
      expect(streamingApi.stop).toHaveBeenCalledTimes(1);
      expect(streamingApi.start).toHaveBeenCalledTimes(2);
      expect(streamingApi.start.mock.calls[1]?.[0]).toMatchObject({ hotwords: ['BetaTerm', 'beta term'] });
      expect(streamingApi.requestPermissions).not.toHaveBeenCalled();
      expect(streamingApi.available).not.toHaveBeenCalled();
      listeners.partialResults?.({ matches: ['using beta term here'], isFinal: true });
      expect(resB).toHaveBeenLastCalledWith('using BetaTerm here', true);

      await VoiceInput.stopListening({ abort: true });

      // 3. Ended native prime with proj-a must be discarded when startListening adopts for proj-b.
      streamingApi.start.mockClear();
      streamingApi.stop.mockClear();
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true, projectKey: 'proj-a' })).toBe(true);
      await waitFor(() => expect(streamingApi.start).toHaveBeenCalledTimes(1));
      listeners.listeningState?.({ status: 'started' });
      listeners.partialResults?.({ matches: ['stale alpha term'], isFinal: true });
      listeners.listeningState?.({ status: 'stopped' });

      const resAfterEnd = vi.fn();
      await expect(VoiceInput.startListening(resAfterEnd, undefined, undefined, { projectKey: 'proj-b' })).resolves.toBe(true);
      expect(resAfterEnd).not.toHaveBeenCalled();
      expect(streamingApi.start).toHaveBeenCalledTimes(2);
      expect(streamingApi.start.mock.calls[1]?.[0]).toMatchObject({ hotwords: ['BetaTerm', 'beta term'] });
      listeners.partialResults?.({ matches: ['fresh beta term'], isFinal: true });
      expect(resAfterEnd).toHaveBeenLastCalledWith('fresh BetaTerm', true);
      await VoiceInput.stopListening({ abort: true });

      // 4. Native primary fails and falls back to platform speechApi (no hotwords): calling startListening again
      //    while fallback is live unconditionally stops the prior session and starts a fresh capture.
      streamingApi.start.mockReset().mockRejectedValue(new Error('offline engine unavailable'));
      speechApi.start.mockClear().mockResolvedValue({});
      speechApi.stop.mockClear();

      const resFallback1 = vi.fn();
      await expect(VoiceInput.startListening(resFallback1, undefined, undefined, { projectKey: 'proj-a' })).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      expect((speechApi.start.mock.calls[0]?.[0] as Record<string, unknown> | undefined)?.hotwords).toBeUndefined();

      const resFallback2 = vi.fn();
      await expect(VoiceInput.startListening(resFallback2, undefined, undefined, { projectKey: 'proj-a' })).resolves.toBe(true);
      expect(speechApi.stop).toHaveBeenCalledTimes(1);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      listeners.partialResults?.({ matches: ['using alpha term fallback'], isFinal: true });
      expect(resFallback1).not.toHaveBeenCalled();
      expect(resFallback2).toHaveBeenLastCalledWith('using AlphaTerm fallback', true);
      await VoiceInput.stopListening({ abort: true });
    } finally {
      hotwordsMod.resetVoiceHotwordsScopeForTesting();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('restarts primed native capture when alias from trigger is updated', async () => {
    VoiceInput.setVoiceRecognitionEngine('builtin');
    const origCap = (globalThis as any).Capacitor;
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      isPluginAvailable: () => true,
      getPlatform: () => 'ios',
    };
    const hotwordsMod = await import('../../src/voice-hotwords.js');
    hotwordsMod.resetVoiceHotwordsScopeForTesting();

    try {
      await VoiceInput.prewarm({ requestPermission: false });
      hotwordsMod.setProjectVoiceHotwordsRaw('proj-alias-update', 'AlphaTerm\nalpha old => AlphaTerm');
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true, projectKey: 'proj-alias-update' })).toBe(true);
      await waitFor(() => expect(streamingApi.start).toHaveBeenCalledTimes(1));
      expect(streamingApi.start.mock.calls[0]?.[0]).toMatchObject({ hotwords: ['AlphaTerm', 'alpha old'] });

      // Change from trigger in project hotwords -> startedHotwordsKey mismatch triggers clean restart
      hotwordsMod.setProjectVoiceHotwordsRaw('proj-alias-update', 'AlphaTerm\nalpha new => AlphaTerm');
      const resUpdated = vi.fn();
      await expect(VoiceInput.startListening(resUpdated, undefined, undefined, { projectKey: 'proj-alias-update' })).resolves.toBe(true);
      expect(streamingApi.stop).toHaveBeenCalledTimes(1);
      expect(streamingApi.start).toHaveBeenCalledTimes(2);
      expect(streamingApi.start.mock.calls[1]?.[0]).toMatchObject({ hotwords: ['AlphaTerm', 'alpha new'] });
      await VoiceInput.stopListening({ abort: true });
    } finally {
      hotwordsMod.resetVoiceHotwordsScopeForTesting();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('aborts pending native permission await on account switch and preserves same-account primed errors', async () => {
    VoiceInput.setVoiceRecognitionEngine('builtin');
    const origCap = (globalThis as any).Capacitor;
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      isPluginAvailable: () => true,
      getPlatform: () => 'ios',
    };
    const hotwordsMod = await import('../../src/voice-hotwords.js');
    hotwordsMod.resetVoiceHotwordsScopeForTesting();

    try {
      // 1. Account switch during pending requestPermissions() prevents native start() from running.
      hotwordsMod.setVoiceHotwordsAuthScope({ userId: 'user-a', baseUrl: 'https://srv.example' });
      hotwordsMod.setProjectVoiceHotwordsRaw('proj-a', 'SecretA');

      const permDeferred = deferred<{ speechRecognition: 'granted' | 'denied' | 'prompt' }>();
      streamingApi.requestPermissions.mockReturnValueOnce(permDeferred.promise);

      const resA = vi.fn();
      const errA = vi.fn();
      const startP = VoiceInput.startListening(resA, undefined, errA, { projectKey: 'proj-a' });
      await waitFor(() => expect(streamingApi.requestPermissions).toHaveBeenCalledTimes(1));

      hotwordsMod.setVoiceHotwordsAuthScope({ userId: 'user-b', baseUrl: 'https://srv.example' });
      permDeferred.resolve({ speechRecognition: 'granted' });

      await expect(startP).resolves.toBe(false);
      expect(streamingApi.start).not.toHaveBeenCalled();
      expect(resA).not.toHaveBeenCalled();

      // 2. Primed start failure (recognitionError / start reject) preserves scope so same-account adopt surfaces error.
      hotwordsMod.setVoiceHotwordsAuthScope({ userId: 'user-a', baseUrl: 'https://srv.example' });
      streamingApi.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      await VoiceInput.prewarm({ requestPermission: false });

      streamingApi.start.mockRejectedValueOnce(new Error('permission_denied'));
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true, projectKey: 'proj-a' })).toBe(true);
      await waitFor(() => expect(streamingApi.start).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      await Promise.resolve();

      const errSame = vi.fn();
      await expect(VoiceInput.startListening(vi.fn(), undefined, errSame, { projectKey: 'proj-a' })).resolves.toBe(false);
      expect(errSame).toHaveBeenCalledWith('permission_denied');
      expect(streamingApi.start).toHaveBeenCalledTimes(1);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      hotwordsMod.resetVoiceHotwordsScopeForTesting();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('strips repeated hotword hallucination loops and silent-audio single echoes while keeping audible single hotwords and real speech', async () => {
    const origCap = (globalThis as any).Capacitor;
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      isPluginAvailable: () => true,
      getPlatform: () => 'ios',
    };
    const hotwordsMod = await import('../../src/voice-hotwords.js');
    hotwordsMod.resetVoiceHotwordsScopeForTesting();
    hotwordsMod.setProjectVoiceHotwordsRaw('proj-hallucination', 'IM.codes\nCodex');

    try {
      // 1. Multi-term hallucination loop is suppressed right away without emitting stray text
      const onEchoResult = vi.fn();
      await VoiceInput.startListening(onEchoResult, undefined, undefined, { projectKey: 'proj-hallucination' });
      listeners.partialResults({ matches: ['IM.codes，IM.codes。IM.codes，IM.codes。'], isFinal: false });
      listeners.partialResults({ matches: ['IM.codes，IM.codes。IM.codes，IM.codes。'], isFinal: true });
      expect(onEchoResult).not.toHaveBeenCalled();
      await VoiceInput.stopListening();

      // 2. Single hotword with low audioLevel (< 0.03) is treated as silent-audio hallucination and suppressed
      const onSilentSingle = vi.fn();
      await VoiceInput.startListening(onSilentSingle, undefined, undefined, { projectKey: 'proj-hallucination' });
      listeners.audioLevel({ level: 0.01 });
      listeners.audioLevel({ level: 0.02 });
      listeners.partialResults({ matches: ['IM.codes'], isFinal: true });
      expect(onSilentSingle).not.toHaveBeenCalled();
      await VoiceInput.stopListening();

      // 3. Single hotword with normal speech audioLevel (>= 0.03) passes through
      const onLoudSingle = vi.fn();
      await VoiceInput.startListening(onLoudSingle, undefined, undefined, { projectKey: 'proj-hallucination' });
      listeners.audioLevel({ level: 0.01 });
      listeners.audioLevel({ level: 0.25 });
      listeners.partialResults({ matches: ['IM.codes'], isFinal: true });
      expect(onLoudSingle).toHaveBeenCalledWith('IM.codes', true);
      await VoiceInput.stopListening();

      // 4. Single hotword when no audioLevel events arrived (e.g. engine without meter) passes through
      const onNoMeterSingle = vi.fn();
      await VoiceInput.startListening(onNoMeterSingle, undefined, undefined, { projectKey: 'proj-hallucination' });
      listeners.partialResults({ matches: ['IM.codes'], isFinal: true });
      expect(onNoMeterSingle).toHaveBeenCalledWith('IM.codes', true);
      await VoiceInput.stopListening();

      // 5. Real sentence containing hotwords passes through regardless of audioLevel
      const onRealSentence = vi.fn();
      await VoiceInput.startListening(onRealSentence, undefined, undefined, { projectKey: 'proj-hallucination' });
      listeners.audioLevel({ level: 0.01 });
      listeners.partialResults({ matches: ['打开 IM.codes 再看看 Codex'], isFinal: true });
      expect(onRealSentence).toHaveBeenCalledWith('打开 IM.codes 再看看 Codex', true);
      await VoiceInput.stopListening();

      // 6. If an interim single hotword emitted first, and subsequent tokens turn it into a pure loop, interim is cleared with ''
      const onClearedInterim = vi.fn();
      await VoiceInput.startListening(onClearedInterim, undefined, undefined, { projectKey: 'proj-hallucination' });
      listeners.audioLevel({ level: 0.1 });
      listeners.partialResults({ matches: ['IM.codes'], isFinal: false });
      expect(onClearedInterim).toHaveBeenLastCalledWith('IM.codes', false);
      listeners.partialResults({ matches: ['IM.codes，IM.codes。'], isFinal: true });
      expect(onClearedInterim).toHaveBeenLastCalledWith('', true);
      await VoiceInput.stopListening();

      // 7. Fullwidth dot & adjacent repetition variants are stripped without dropping real preceding speech
      const onTrustedPreserved = vi.fn();
      await VoiceInput.startListening(onTrustedPreserved, undefined, undefined, { projectKey: 'proj-hallucination' });
      listeners.audioLevel({ level: 0.2 });
      listeners.partialResults({ matches: ['打开 IM.codes 再看看 Codex'], isFinal: false });
      expect(onTrustedPreserved).toHaveBeenLastCalledWith('打开 IM.codes 再看看 Codex', false);
      // Hallucination interim frame is dropped rather than clearing real text
      listeners.partialResults({ matches: ['IM．codes，IM．codes。'], isFinal: false });
      listeners.partialResults({ matches: ['IM.codesIM.codes'], isFinal: false });
      expect(onTrustedPreserved).toHaveBeenCalledTimes(1);
      // Hallucination final frame terminates with last trusted real text
      listeners.partialResults({ matches: ['IM.codes，IM.codes。'], isFinal: true });
      expect(onTrustedPreserved).toHaveBeenCalledTimes(2);
      expect(onTrustedPreserved).toHaveBeenLastCalledWith('打开 IM.codes 再看看 Codex', true);
      await VoiceInput.stopListening();
    } finally {
      await VoiceInput.stopListening({ abort: true });
      hotwordsMod.resetVoiceHotwordsScopeForTesting();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('never overwrites non-empty transcript with empty interim/final updates during local recognition', async () => {
    const instances = browser({ autoStart: false });
    const partials: Array<[string, boolean]> = [];
    const errors: string[] = [];
    try {
      await expect(VoiceInput.startListening(
        (text, isFinal) => partials.push([text, isFinal]),
        undefined,
        (err) => errors.push(err),
      )).resolves.toBe(true);
      const rec = instances[instances.length - 1];
      rec.onstart?.();
      rec.onaudiostart?.();
      rec.onresult?.({
        results: {
          length: 1,
          0: { 0: { transcript: 'keep spoken words' }, isFinal: false },
        },
      });
      // Subsequent empty interim & empty final must NOT wipe non-empty transcript
      rec.onresult?.({
        results: {
          length: 1,
          0: { 0: { transcript: '' }, isFinal: false },
        },
      });
      expect(partials).toEqual([['keep spoken words', false]]);

      rec.onresult?.({
        results: {
          length: 1,
          0: { 0: { transcript: '' }, isFinal: true },
        },
      });
      expect(partials).toEqual([
        ['keep spoken words', false],
        ['keep spoken words', true],
      ]);
      const stopP = VoiceInput.stopListening();
      rec.onend?.();
      await stopP;
      expect(errors).toEqual([]);
    } finally {
      await VoiceInput.stopListening({ abort: true });
    }
  });

  it('surfaces stop_drain_timeout for unfinalized browser interim and Speech recognition stop timed out on native stop timeout', async () => {
    vi.useFakeTimers();
    try {
      // 1. Browser Web Speech stop expires with unfinalized interim -> emits interim text + stop_drain_timeout error
      const instances = browser();
      const webResults: Array<[string, boolean]> = [];
      const webErrors: string[] = [];
      await VoiceInput.startListening(
        (text, isFinal) => webResults.push([text, isFinal]),
        undefined,
        (err) => webErrors.push(err),
      );
      instances[0].onresult?.({
        results: {
          length: 1,
          0: { 0: { transcript: 'unfinalized web interim' }, isFinal: false },
        },
      });
      const webStopP = VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(VoiceInput.WEB_FINAL_DRAIN_MS);
      await webStopP;
      expect(webResults).toEqual([
        ['unfinalized web interim', false],
        ['unfinalized web interim', true],
      ]);
      expect(webErrors).toEqual(['stop_drain_timeout']);
      expect(VoiceInput.getLastError()).toBe('stop_drain_timeout');

      // 2. Native stop() exceeds NATIVE_STOP_DRAIN_MS -> surfaces Speech recognition stop timed out error
      vi.unstubAllGlobals();
      vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
      const nativeErrors: string[] = [];
      speechApi.available.mockResolvedValue({ available: true });
      speechApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      speechApi.requestPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      speechApi.start.mockResolvedValue({});
      speechApi.stop.mockImplementationOnce(() => new Promise(() => {}));
      await expect(VoiceInput.startListening(
        vi.fn(),
        undefined,
        (err) => nativeErrors.push(err),
      )).resolves.toBe(true);
      const nativeStopP = VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(20_500);
      await nativeStopP;
      expect(nativeErrors).toEqual(['Speech recognition stop timed out']);
      expect(VoiceInput.getLastError()).toBe('Speech recognition stop timed out');
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('aborts Web Speech cleanly on network errors without waiting for WEB_FINAL_DRAIN_MS and allows immediate retry', async () => {
    vi.useFakeTimers();
    const instances: any[] = [];
    class MockWebSpeech {
      onstart: any = null;
      onaudiostart: any = null;
      onresult: any = null;
      onend: any = null;
      onerror: any = null;
      start = vi.fn(() => {
        this.onstart?.();
        this.onaudiostart?.();
      });
      stop = vi.fn();
      abort = vi.fn();
      constructor() {
        instances.push(this);
      }
    }
    vi.stubGlobal('Capacitor', { isNativePlatform: () => false });
    vi.stubGlobal('SpeechRecognition', MockWebSpeech);
    vi.stubGlobal('webkitSpeechRecognition', MockWebSpeech);
    try {
      const listening: boolean[] = [];
      const errors: string[] = [];
      const results: Array<[string, boolean]> = [];
      await expect(VoiceInput.startListening(
        (t, f) => results.push([t, f]),
        (l) => listening.push(l),
        (e) => errors.push(e),
      )).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);

      instances[0].onresult?.({
        results: { length: 1, 0: { 0: { transcript: 'partial before network drop' }, isFinal: false } },
      });
      instances[0].onerror?.({ error: 'network' });
      await vi.advanceTimersByTimeAsync(0);

      expect(errors).toEqual(['network']);
      expect(results).toEqual([['partial before network drop', false]]);
      expect(VoiceInput.isListening()).toBe(false);
      expect(listening).toEqual([true, false]);
      expect(instances[0].abort).toHaveBeenCalledTimes(1);

      // Immediate retry succeeds without stalling behind a 10s final drain
      await expect(VoiceInput.startListening(vi.fn(), undefined, vi.fn())).resolves.toBe(true);
      expect(instances).toHaveLength(2);
      expect(VoiceInput.isListening()).toBe(true);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('recovers when native SpeechRecognition.start() transiently rejects "Speech recognition is already running." even if delayed listeningState stopped arrives during cleanup', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Capacitor', { getPlatform: () => 'ios', isNativePlatform: () => true });
      let pluginRunning = false;
      speechApi.start.mockImplementation(async () => {
        if (pluginRunning) {
          throw new Error('Speech recognition is already running.');
        }
        pluginRunning = true;
        listeners.listeningState?.({ status: 'started' });
        return {};
      });
      speechApi.stop.mockImplementation(async () => {
        // Mirror SpeechRecognitionPlugin.swift: stop() resolves synchronously before DispatchQueue.main.async finishes teardown & emits stopped
        setTimeout(() => {
          pluginRunning = false;
          listeners.listeningState?.({ status: 'stopped' });
        }, 15);
      });

      const onError = vi.fn();
      const listening: boolean[] = [];
      await expect(VoiceInput.startListening(vi.fn(), (v) => listening.push(v), onError)).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);

      // Simulate stop() returning before DispatchQueue.main.async tears down audioEngine
      await VoiceInput.stopListening();
      expect(VoiceInput.isListening()).toBe(false);
      expect(pluginRunning).toBe(true);

      // Immediate reactivation (primed or direct) hits "already running", detaches listeners before stopping + settles 40ms, then succeeds
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      const restartPromise = VoiceInput.startListening(vi.fn(), (v) => listening.push(v), onError);

      await vi.advanceTimersByTimeAsync(100);
      await expect(restartPromise).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);
      expect(onError).not.toHaveBeenCalled();
      expect(speechApi.start).toHaveBeenCalledTimes(3); // initial, busy rejection, clean retry

      // Ensure subsequent delayed events still flow cleanly to the recovered session (not orphaned by stopped event)
      listeners.partialResults?.({ matches: ['recovered words'], isFinal: true });
      expect(VoiceInput.isListening()).toBe(true);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('bounds retries and fails cleanly if SpeechRecognition stays permanently stuck already running', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Capacitor', { getPlatform: () => 'ios', isNativePlatform: () => true });
      speechApi.start.mockRejectedValue(new Error('Speech recognition is already running.'));
      const onError = vi.fn();
      const promise = VoiceInput.startListening(vi.fn(), undefined, onError);
      await vi.advanceTimersByTimeAsync(300);
      await expect(promise).resolves.toBe(false);
      // 1 initial attempt + 3 bounded retries
      expect(speechApi.start).toHaveBeenCalledTimes(4);
      expect(speechApi.stop).toHaveBeenCalledTimes(3);
      expect(onError).toHaveBeenCalledWith('Speech recognition is already running.');
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('serializes subsequent start behind an in-flight recovery stop past 1500ms cancel budget until recovery completes', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Capacitor', { getPlatform: () => 'ios', isNativePlatform: () => true });
      await VoiceInput.prewarm({ requestPermission: false });

      const stopDef = deferred<void>();
      speechApi.start
        .mockRejectedValueOnce(new Error('Speech recognition is already running.'))
        .mockImplementationOnce(async () => {
          listeners.listeningState?.({ status: 'started' });
          return {};
        });
      speechApi.stop.mockImplementationOnce(() => stopDef.promise);

      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.stop).toHaveBeenCalledTimes(1);

      VoiceInput.cancelVoiceGesturePrime();
      const nextAfterCancel = VoiceInput.startListening(vi.fn(), undefined, vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      await expect(nextAfterCancel).resolves.toBe(true);
      expect(speechApi.stop).toHaveBeenCalledTimes(1);
      expect(speechApi.start).toHaveBeenCalledTimes(2);

      stopDef.resolve();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('detaches in-flight recovery stop on subsequent start without waiting for 2000ms unstarted stopListening budget', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Capacitor', { getPlatform: () => 'ios', isNativePlatform: () => true });
      await VoiceInput.prewarm({ requestPermission: false });

      const stopDef = deferred<void>();
      speechApi.start
        .mockRejectedValueOnce(new Error('Speech recognition is already running.'))
        .mockImplementationOnce(async () => {
          listeners.listeningState?.({ status: 'started' });
          return {};
        });
      speechApi.stop.mockImplementationOnce(() => stopDef.promise);

      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.stop).toHaveBeenCalledTimes(1);

      const stopP = VoiceInput.stopListening();
      await vi.advanceTimersByTimeAsync(100);

      const nextAfterStop = VoiceInput.startListening(vi.fn(), undefined, vi.fn());
      await expect(nextAfterStop).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(2);

      stopDef.resolve();
      await stopP;
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('avoids duplicate stop dispatch on scope mismatch mid-recovery and starts fresh immediately', async () => {
    vi.useFakeTimers();
    const hotwordsMod = await import('../../src/voice-hotwords.js');
    try {
      vi.stubGlobal('Capacitor', { getPlatform: () => 'ios', isNativePlatform: () => true });
      await VoiceInput.prewarm({ requestPermission: false });

      const stopDef = deferred<void>();
      speechApi.start
        .mockRejectedValueOnce(new Error('Speech recognition is already running.'))
        .mockImplementationOnce(async () => {
          listeners.listeningState?.({ status: 'started' });
          return {};
        });
      speechApi.stop.mockImplementationOnce(() => stopDef.promise);

      hotwordsMod.setVoiceHotwordsAuthScope({ userId: 'user-a', baseUrl: 'https://srv.example' });
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.stop).toHaveBeenCalledTimes(1);

      hotwordsMod.setVoiceHotwordsAuthScope({ userId: 'user-b', baseUrl: 'https://srv.example' });
      const nextAfterMismatch = VoiceInput.startListening(vi.fn(), undefined, vi.fn());
      await expect(nextAfterMismatch).resolves.toBe(true);
      expect(speechApi.stop).toHaveBeenCalledTimes(1);
      expect(speechApi.start).toHaveBeenCalledTimes(2);

      stopDef.resolve();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      hotwordsMod.resetVoiceHotwordsScopeForTesting();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('starts subsequent capture immediately even when a prior recovery stop hangs permanently', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Capacitor', { getPlatform: () => 'ios', isNativePlatform: () => true });
      await VoiceInput.prewarm({ requestPermission: false });

      speechApi.start
        .mockRejectedValueOnce(new Error('Speech recognition is already running.'))
        .mockImplementationOnce(async () => {
          listeners.listeningState?.({ status: 'started' });
          return {};
        });
      speechApi.stop.mockImplementationOnce(() => new Promise(() => {}));

      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(speechApi.stop).toHaveBeenCalledTimes(1);

      VoiceInput.cancelVoiceGesturePrime();
      const nextAfterHung = VoiceInput.startListening(vi.fn(), undefined, vi.fn());
      await expect(nextAfterHung).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('recovers transient already-running on builtin->system fallback SpeechRecognition.start()', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      streamingApi.start.mockRejectedValueOnce(new Error('Offline engine crashed'));
      let fallbackBusy = true;
      speechApi.start.mockImplementation(async () => {
        if (fallbackBusy) {
          throw new Error('Speech recognition is already running.');
        }
        listeners.listeningState?.({ status: 'started' });
        return {};
      });
      speechApi.stop.mockImplementation(async () => {
        setTimeout(() => {
          fallbackBusy = false;
          listeners.listeningState?.({ status: 'stopped' });
        }, 15);
      });

      const onError = vi.fn();
      const startPromise = VoiceInput.startListening(vi.fn(), undefined, onError);
      await vi.advanceTimersByTimeAsync(120);
      await expect(startPromise).resolves.toBe(true);
      expect(VoiceInput.isListening()).toBe(true);
      expect(onError).not.toHaveBeenCalled();
      expect(speechApi.start).toHaveBeenCalledTimes(2);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('reactivates remote voice in VoiceOverlay on short pointerDown->pointerUp->click after stopping without cancelling the primed PCM capture', async () => {
    const remoteClient = await import('../../src/remote-voice-client.js');
    const { VoiceOverlay } = await import('../../src/components/VoiceOverlay.js');
    const stopTrack = vi.fn();
    const closeCtx = vi.fn(async () => {});
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] }));
    vi.stubGlobal('Capacitor', undefined);
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia },
      permissions: { query: vi.fn(async () => ({ state: 'granted' })) },
      language: 'en-US',
      languages: ['en-US'],
    });
    vi.stubGlobal('AudioContext', class {
      sampleRate = 16_000;
      state = 'running';
      destination = {};
      close = closeCtx;
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
    });

    const provider = {
      deviceId: 'remote-dev-1',
      displayName: 'Remote ASR',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
      busy: false,
      shareScope: 'account' as const,
      isOwnDevice: true,
    };
    remoteClient.resetRemoteVoiceClientForTesting({
      primaryDeviceId: provider.deviceId,
      fetchedAt: Date.now(),
      providers: [provider],
    });
    const remoteRouteSpy = vi.spyOn(remoteClient, 'resolveRemoteVoiceRoute').mockResolvedValue({
      route: 'remote',
      targetDeviceId: provider.deviceId,
      provider,
    });
    const cancelPrimeSpy = vi.spyOn(remoteClient, 'cancelRemoteVoiceCapturePrime');
    const remoteStop = vi.fn(async () => {});
    let startCount = 0;
    const remoteStartSpy = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementation(async (opts) => {
      startCount += 1;
      const handle = { stop: remoteStop };
      opts.onCaptureStarted?.(handle);
      return new Promise((resolve) => {
        const origStop = handle.stop;
        handle.stop = async (abort?: boolean) => {
          await origStop(abort);
          resolve({ ok: true, cancelled: false, aborted: Boolean(abort) });
        };
      });
    });

    const pointerOn = (mic: HTMLElement, type: string, id: number) => {
      const eventName = ('on' + type.toLowerCase()) in mic ? type.toLowerCase() : type;
      const ev = new MouseEvent(eventName, { bubbles: true, button: 0, clientX: 60, clientY: 60 });
      Object.defineProperty(ev, 'pointerId', { value: id });
      fireEvent(mic, ev);
    };

    try {
      await VoiceInput.prewarm({ requestPermission: false });
      await new Promise((r) => setTimeout(r, 0));
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

      render(h(VoiceOverlay, { open: true, initialText: '', onSend: vi.fn(() => 'accepted'), onClose: vi.fn() }));
      await waitFor(() => expect(startCount).toBe(1));
      await waitFor(() => expect(VoiceInput.isListening()).toBe(true));

      const mic = () => document.querySelector('.voice-overlay-mic') as HTMLElement;

      // Tap to stop
      pointerOn(mic(), 'PointerDown', 1);
      pointerOn(mic(), 'PointerUp', 1);
      fireEvent.click(mic(), { detail: 1 });
      await waitFor(() => expect(remoteStop).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(VoiceInput.isListening()).toBe(false));

      // Clear spies before reactivation tap: pointerDown primes remote PCM, pointerUp must NOT abort prime before click
      cancelPrimeSpy.mockClear();
      stopTrack.mockClear();
      getUserMedia.mockClear();
      await new Promise((r) => setTimeout(r, 10));

      pointerOn(mic(), 'PointerDown', 2);
      await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
      pointerOn(mic(), 'PointerUp', 2);
      expect(cancelPrimeSpy).not.toHaveBeenCalled();
      expect(stopTrack).not.toHaveBeenCalled();

      fireEvent.click(mic(), { detail: 1 });
      await waitFor(() => expect(startCount).toBe(2));
      await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
      expect(cancelPrimeSpy).not.toHaveBeenCalled();
      expect(stopTrack).not.toHaveBeenCalled();
    } finally {
      cleanup();
      await VoiceInput.stopListening({ abort: true });
      remoteRouteSpy.mockRestore();
      remoteStartSpy.mockRestore();
      cancelPrimeSpy.mockRestore();
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('skips composer pointerdown mic priming on blocking @capgo system engine while keeping t=0 prime for StreamingSpeech, remote voice, and Web Speech', async () => {
    const origCap = (globalThis as any).Capacitor;
    const origSpeech = (globalThis as any).SpeechRecognition;
    const origWebkitSpeech = (globalThis as any).webkitSpeechRecognition;
    try {
      // 1. Native Capacitor iOS + 'system' (@capgo without startWithoutPrompt):
      // needsPointerDownGesturePrime() remains true, but needsNonBlockingComposerPointerDownPrime() returns false!
      VoiceInput.setVoiceRecognitionEngine('system');
      (globalThis as any).Capacitor = {
        isNativePlatform: () => true,
        isPluginAvailable: () => true,
        getPlatform: () => 'ios',
      };
      speechApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValue({ available: true });
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
      expect(VoiceInput.needsNonBlockingComposerPointerDownPrime()).toBe(false);

      // 2. Native Capacitor iOS + 'builtin' (StreamingSpeech with startWithoutPrompt): t=0 prime remains enabled!
      VoiceInput.setVoiceRecognitionEngine('builtin');
      streamingApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingApi.available.mockResolvedValue({ available: true });
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
      expect(VoiceInput.needsNonBlockingComposerPointerDownPrime()).toBe(true);

      // 3. Browser Web Speech: explicit direct gesture keeps needsPointerDownGesturePrime=true,
      // while composer speculative prime (needsComposerHoldGesturePrime / needsNonBlockingComposerPointerDownPrime)
      // fails closed until permission is known granted without prompting.
      const remoteClient = await import('../../src/remote-voice-client.js');
      remoteClient.resetRemoteVoiceClientForTesting();
      (globalThis as any).Capacitor = { isNativePlatform: () => false };
      class FakeWebSpeech {
        start = vi.fn();
        stop = vi.fn();
        abort = vi.fn();
      }
      (globalThis as any).SpeechRecognition = FakeWebSpeech;
      (globalThis as any).webkitSpeechRecognition = FakeWebSpeech;
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
      expect(VoiceInput.needsComposerHoldGesturePrime()).toBe(false);
      expect(VoiceInput.needsNonBlockingComposerPointerDownPrime()).toBe(false);
      remoteClient.markWebMicPermissionKnownGranted(true);
      expect(VoiceInput.needsComposerHoldGesturePrime()).toBe(true);
      expect(VoiceInput.needsNonBlockingComposerPointerDownPrime()).toBe(true);
      remoteClient.resetRemoteVoiceClientForTesting();
    } finally {
      VoiceInput.setVoiceRecognitionEngine('builtin');
      (globalThis as any).Capacitor = origCap;
      (globalThis as any).SpeechRecognition = origSpeech;
      (globalThis as any).webkitSpeechRecognition = origWebkitSpeech;
    }
  });

  it('adopts silent @capgo system prime started before HUD and replays pre-HUD partial speech without restarting recognition', async () => {
    const origCap = (globalThis as any).Capacitor;
    try {
      VoiceInput.setVoiceRecognitionEngine('system');
      (globalThis as any).Capacitor = {
        isNativePlatform: () => true,
        isPluginAvailable: () => true,
        getPlatform: () => 'ios',
      };
      speechApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      speechApi.available.mockResolvedValue({ available: true });
      speechApi.start.mockResolvedValue({});
      speechApi.stop.mockResolvedValue({});

      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      expect(VoiceInput.needsNonBlockingComposerPointerDownPrime()).toBe(false);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

      // Simulate silent 140ms early capture before the 350ms HUD opens.
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await waitFor(() => expect(speechApi.start).toHaveBeenCalledTimes(1));

      listeners.listeningState?.({ status: 'started' });
      listeners.partialResults?.({ matches: ['提前开口的话'], isFinal: false });

      // Simulate 350ms HUD adopting the already-running prime via startListening().
      const onResult = vi.fn();
      const onListeningChange = vi.fn();
      const started = await VoiceInput.startListening(onResult, onListeningChange, vi.fn());
      expect(started).toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(1);
      expect(onListeningChange).toHaveBeenCalledWith(true);
      expect(onResult).toHaveBeenCalledWith('提前开口的话', false);
    } finally {
      await VoiceInput.stopListening({ abort: true });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('populates remote mic permission cache during prewarm({ requestPermission: false }) before first hold', async () => {
    const remoteClient = await import('../../src/remote-voice-client.js');
    try {
      const provider = {
        deviceId: 'pc_test',
        displayName: 'Work PC',
        model: 'qwen3-1.7b',
        modelLabel: 'Qwen3-ASR 1.7B',
        ready: true,
        busy: false,
        shareScope: 'account' as const,
        isOwnDevice: true,
      };
      remoteClient.resetRemoteVoiceClientForTesting({
        primaryDeviceId: provider.deviceId,
        fetchedAt: Date.now(),
        providers: [provider],
      });
      vi.stubGlobal('Capacitor', undefined);
      const query = vi.fn(async () => ({ state: 'granted', onchange: null }));
      const enumerateDevices = vi.fn(async () => []);
      const getUserMedia = vi.fn();
      vi.stubGlobal('navigator', {
        permissions: { query },
        mediaDevices: {
          enumerateDevices,
          getUserMedia,
        },
      });
      vi.stubGlobal('AudioContext', class {});

      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      expect(query).toHaveBeenCalled();
      expect(remoteClient.isRemoteMicPermissionKnownGranted()).toBe(true);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
      expect(VoiceInput.needsNonBlockingComposerPointerDownPrime()).toBe(true);
      expect(getUserMedia).not.toHaveBeenCalled();

      // Native remote provider with granted StreamingSpeech checkPermissions -> immediate prime ready without prompt.
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{
          name: 'StreamingSpeech',
          methods: [
            { name: 'startWithoutPrompt' },
            { name: 'startRawPcmCapture' },
            { name: 'stopRawPcmCapture' },
          ],
        }],
        getPlatform: () => 'ios',
      });
      streamingApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingApi.available.mockResolvedValue({ available: true });
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
      expect(VoiceInput.needsNonBlockingComposerPointerDownPrime()).toBe(true);
    } finally {
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('bounds stalled releaseNativeAudioSession and settles cleanly on no_speech / interrupted / benign No speech detected without locking next start', async () => {
    vi.useFakeTimers();
    const origCap = (globalThis as any).Capacitor;
    const platformListeners: Record<string, (data: any) => void> = {};
    const releaseAudioSession = vi.fn(() => new Promise<void>(() => {}));
    (streamingApi as any).releaseAudioSession = releaseAudioSession;
    speechApi.addListener.mockImplementation(async (event: string, cb: (data: any) => void) => {
      platformListeners[event] = cb;
      return { remove: vi.fn() };
    });
    speechApi.available.mockResolvedValue({ available: true });
    speechApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
    speechApi.start.mockImplementation(async () => {
      platformListeners.listeningState?.({ status: 'started' });
    });
    speechApi.stop.mockResolvedValue(undefined);
    try {
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        getPlatform: () => 'ios',
      });
      VoiceInput.setVoiceRecognitionEngine('system');

      const onError = vi.fn();
      const onListening = vi.fn();
      const startPromise = VoiceInput.startListening(vi.fn(), onListening, onError);

      // Should not hang forever even if StreamingSpeech.releaseAudioSession stalls
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_PREWARM_CALL_TIMEOUT_MS + 10);
      await expect(startPromise).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(1);

      // Silence stop reason ('no_speech') settles cleanly with zero error
      platformListeners.listeningState?.({ status: 'stopped', reason: 'no_speech' });
      await vi.advanceTimersByTimeAsync(0);
      expect(VoiceInput.isListening()).toBe(false);
      expect(onError).not.toHaveBeenCalled();

      // Next hold starts immediately; benign 'No speech detected' recognitionError settles cleanly without error
      const secondStart = VoiceInput.startListening(vi.fn(), onListening, onError);
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_PREWARM_CALL_TIMEOUT_MS + 10);
      await expect(secondStart).resolves.toBe(true);
      expect(speechApi.start).toHaveBeenCalledTimes(2);
      platformListeners.recognitionError?.({ message: 'No speech detected' });
      await vi.advanceTimersByTimeAsync(0);
      expect(VoiceInput.isListening()).toBe(false);
      expect(onError).not.toHaveBeenCalled();

      // Interruption stop reason ('interrupted') on background also settles cleanly without error
      const thirdStart = VoiceInput.startListening(vi.fn(), onListening, onError);
      await vi.advanceTimersByTimeAsync(VoiceInput.NATIVE_PREWARM_CALL_TIMEOUT_MS + 10);
      await expect(thirdStart).resolves.toBe(true);
      platformListeners.listeningState?.({ status: 'stopped', reason: 'interrupted' });
      await vi.advanceTimersByTimeAsync(0);
      expect(VoiceInput.isListening()).toBe(false);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      delete (streamingApi as any).releaseAudioSession;
      (globalThis as any).Capacitor = origCap;
      vi.useRealTimers();
    }
  });

  it('serializes system->builtin and system->remote handoff behind IsBusy deactivation settlement without stale setActive(false) after takeover, and adds zero delay on clean stop', async () => {
    vi.useFakeTimers();
    const origCap = (globalThis as any).Capacitor;
    const remoteClient = await import('../../src/remote-voice-client.js');
    const events: string[] = [];
    let audioSessionOwner: 'none' | 'system' | 'builtin' | 'remote' = 'none';
    let systemRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let simulateBusyOnSystemStop = false;

    const platformListeners: Record<string, (data: any) => void> = {};
    const streamingListeners: Record<string, (data: any) => void> = {};

    speechApi.addListener.mockImplementation(async (event: string, cb: (data: any) => void) => {
      platformListeners[event] = cb;
      return { remove: vi.fn() };
    });
    speechApi.available.mockResolvedValue({ available: true });
    speechApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
    speechApi.start.mockImplementation(async () => {
      audioSessionOwner = 'system';
      events.push('system.setActive(true)');
      platformListeners.listeningState?.({ status: 'started' });
    });
    speechApi.stop.mockImplementation(async () => {
      if (!simulateBusyOnSystemStop) {
        audioSessionOwner = 'none';
        events.push('system.setActive(false)@0ms');
        platformListeners.listeningState?.({ status: 'stopped', reason: 'user_stop' });
        return;
      }
      events.push('system.setActive(false)->IsBusy');
      await new Promise<void>((resolve) => {
        systemRetryTimer = setTimeout(() => {
          systemRetryTimer = null;
          if (audioSessionOwner === 'system') {
            audioSessionOwner = 'none';
            events.push('system.retry.setActive(false)->ok');
          } else {
            events.push('system.retry.aborted_preempted');
          }
          platformListeners.listeningState?.({ status: 'stopped', reason: 'user_stop' });
          resolve();
        }, 40);
      });
    });

    streamingApi.addListener.mockImplementation(async (event: string, cb: (data: any) => void) => {
      streamingListeners[event] = cb;
      return { remove: vi.fn() };
    });
    streamingApi.available.mockResolvedValue({ available: true });
    streamingApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
    streamingApi.start.mockImplementation(async () => {
      audioSessionOwner = 'builtin';
      events.push('builtin.setActive(true)');
      streamingListeners.listeningState?.({ status: 'started' });
    });
    streamingApi.stop.mockImplementation(async () => {
      audioSessionOwner = 'none';
      events.push('builtin.setActive(false)');
      streamingListeners.listeningState?.({ status: 'stopped' });
    });
    const startRawPcmCapture = vi.fn(async () => {
      audioSessionOwner = 'remote';
      events.push('remote.rawPcm.setActive(true)');
    });
    const stopRawPcmCapture = vi.fn(async () => {
      audioSessionOwner = 'none';
      events.push('remote.rawPcm.setActive(false)');
    });
    (streamingApi as any).startRawPcmCapture = startRawPcmCapture;
    (streamingApi as any).stopRawPcmCapture = stopRawPcmCapture;

    try {
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{
          name: 'StreamingSpeech',
          methods: [
            { name: 'start' },
            { name: 'stop' },
            { name: 'startRawPcmCapture' },
            { name: 'stopRawPcmCapture' },
            { name: 'releaseAudioSession' },
          ],
        }],
        getPlatform: () => 'ios',
      });

      // Case 1: Normal non-busy stop -> builtin starts immediately with 0 extra wait
      VoiceInput.setVoiceRecognitionEngine('system');
      await expect(VoiceInput.startListening(vi.fn(), vi.fn(), vi.fn())).resolves.toBe(true);
      await VoiceInput.stopListening();
      VoiceInput.setVoiceRecognitionEngine('builtin');
      await expect(VoiceInput.startListening(vi.fn(), vi.fn(), vi.fn())).resolves.toBe(true);
      expect(events).toEqual([
        'system.setActive(true)',
        'system.setActive(false)@0ms',
        'builtin.setActive(true)',
      ]);
      await VoiceInput.stopListening();

      // Case 2: System hits IsBusy on manual stop -> builtin starts fresh immediately without blocking behind system IsBusy
      events.length = 0;
      streamingApi.start.mockClear();
      simulateBusyOnSystemStop = true;
      VoiceInput.setVoiceRecognitionEngine('system');
      await expect(VoiceInput.startListening(vi.fn(), vi.fn(), vi.fn())).resolves.toBe(true);
      const stopPending = VoiceInput.stopListening();
      VoiceInput.setVoiceRecognitionEngine('builtin');
      const builtinStartPending = VoiceInput.startListening(vi.fn(), vi.fn(), vi.fn());
      await expect(builtinStartPending).resolves.toBe(true);
      expect(streamingApi.start).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(45);
      await stopPending;
      await VoiceInput.stopListening();

      // Case 3: System automatic silence ('no_speech') while IsBusy -> remote raw PCM capture starts immediately without blocking
      events.length = 0;
      const remoteSessionSpy = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementation(async (opts) => {
        const handle = { stop: vi.fn(async () => {}) };
        opts.onCaptureStarted?.(handle);
        return { ok: true, handle };
      });
      VoiceInput.setVoiceRecognitionEngine('system');
      await expect(VoiceInput.startListening(vi.fn(), vi.fn(), vi.fn())).resolves.toBe(true);
      // Automatic no_speech triggers internal stopListening() while remote provider is selected next
      platformListeners.listeningState?.({ status: 'stopped', reason: 'no_speech' });
      remoteClient.resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'pc_remote_1',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'pc_remote_1',
          displayName: 'Remote PC',
          model: 'qwen3',
          modelLabel: 'Qwen3',
          ready: true,
          busy: false,
          shareScope: 'account',
          isOwnDevice: true,
        }],
      });
      const remoteStartPending = VoiceInput.startListening(vi.fn(), vi.fn(), vi.fn());
      await vi.advanceTimersByTimeAsync(45);
      await expect(remoteStartPending).resolves.toBe(true);
      expect(startRawPcmCapture).toHaveBeenCalledTimes(1);
      remoteSessionSpy.mockRestore();
    } finally {
      if (systemRetryTimer) clearTimeout(systemRetryTimer);
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.restoreAllMocks();
      delete (streamingApi as any).startRawPcmCapture;
      delete (streamingApi as any).stopRawPcmCapture;
      VoiceInput.setVoiceRecognitionEngine('builtin');
      (globalThis as any).Capacitor = origCap;
      vi.useRealTimers();
    }
  });

  it('surfaces errors cleanly on iOS pre-ready remote stop, local_fallback release without finalizable PCM, and empty/unimplemented buffered finalization', async () => {
    const origCap = (globalThis as any).Capacitor;
    const remoteClient = await import('../../src/remote-voice-client.js');
    try {
      (globalThis as any).Capacitor = {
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
      };
      streamingApi.available.mockResolvedValue({ available: true });

      // 1. Pre-ready remote failure after release when bufferedPcm is empty -> MUST call onError (not silent false)
      remoteClient.resetRemoteVoiceClientForTesting({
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
      let resolveRemote!: (v: any) => void;
      const remoteSpy = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementation(
        () => new Promise((res) => { resolveRemote = res; }),
      );
      const err1 = vi.fn();
      const start1P = VoiceInput.startListening(vi.fn(), vi.fn(), err1);
      await vi.waitFor(() => expect(remoteSpy).toHaveBeenCalledTimes(1));
      const stop1P = VoiceInput.stopListening({ abort: false });
      resolveRemote({ ok: false, cancelled: false, reason: 'ws_ticket_timeout' });
      await Promise.all([start1P, stop1P]);
      expect(err1).toHaveBeenCalledWith('ws_ticket_timeout');
      remoteSpy.mockRestore();

      // 2. local_fallback + releasedToSend on iOS when initialPcm is empty -> MUST surface routeFallbackReason
      remoteClient.resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'm3-1',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'm3-1',
          displayName: 'M3',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: false,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });
      let stop2P: Promise<void> | null = null;
      const drainSpy = vi.spyOn(remoteClient, 'drainRemoteVoiceCapturePrimePcm').mockImplementationOnce(async () => {
        // Trigger release while draining pre-roll PCM without deadlocking on stopListening's donePromise
        stop2P = VoiceInput.stopListening({ abort: false });
        return new Int16Array(0);
      });
      const err2 = vi.fn();
      await VoiceInput.startListening(vi.fn(), vi.fn(), err2);
      if (stop2P) await stop2P;
      expect(err2).toHaveBeenCalledWith('provider_not_ready');
      drainSpy.mockRestore();

      // 3. Buffered PCM finalize returning empty text OR unimplemented reports error instead of swallowing silently
      VoiceInput.setVoiceRecognitionEngine('builtin');
      (streamingApi as any).transcribePcm = vi.fn()
        .mockResolvedValueOnce({ text: '' })
        .mockRejectedValueOnce(Object.assign(new Error('Unimplemented'), { code: 'UNIMPLEMENTED' }));
      remoteClient.resetRemoteVoiceClientForTesting({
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
      const buffered = new Int16Array([1200, -1200, 900, -900]);
      for (const expectedError of ['provider_offline', 'UNIMPLEMENTED']) {
        let resolveFail!: (v: any) => void;
        const spy = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(
          () => new Promise((res) => { resolveFail = res; }),
        );
        const errSpy = vi.fn();
        const sP = VoiceInput.startListening(vi.fn(), vi.fn(), errSpy);
        await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
        const stP = VoiceInput.stopListening({ abort: false });
        resolveFail({ ok: false, cancelled: false, reason: 'provider_offline', bufferedPcm: buffered });
        await Promise.all([sP, stP]);
        expect(errSpy).toHaveBeenCalledWith(expectedError);
        spy.mockRestore();
      }
    } finally {
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.restoreAllMocks();
      delete (streamingApi as any).transcribePcm;
      VoiceInput.setVoiceRecognitionEngine('builtin');
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('delivers post-ready remote mic setup failure once to VoiceInput owner and keeps next session usable', async () => {
    const origCap = (globalThis as any).Capacitor;
    const remoteClient = await import('../../src/remote-voice-client.js');
    try {
      (globalThis as any).Capacitor = {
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
      };
      streamingApi.available.mockResolvedValue({ available: true });
      remoteClient.resetRemoteVoiceClientForTesting({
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

      // Simulate startRemoteVoiceSession settling ready ({ ok: true }) BEFORE post-ready mic setup fails with NotAllowedError
      let capturedOpts: any = null;
      const stopSpy = vi.fn(async () => {});
      const remoteSpy = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
        capturedOpts = opts;
        return {
          ok: true,
          handle: { stop: stopSpy, micReleased: Promise.resolve() },
        };
      });
      const onResult1 = vi.fn();
      const onListening1 = vi.fn();
      const onError1 = vi.fn();
      const started1 = await VoiceInput.startListening(onResult1, onListening1, onError1);
      expect(started1).toBe(true);
      expect(onListening1).toHaveBeenCalledWith(true);

      // Post-ready NotAllowedError arrives after ready: must not fall back to local mic, fires onError once, and cleans up owner
      const handled = capturedOpts.onFallback?.('NotAllowedError: Permission denied', { stoppedByCaller: false });
      expect(handled).toBe(false);
      capturedOpts.onError?.('NotAllowedError: Permission denied');
      expect(onError1).toHaveBeenCalledTimes(1);
      expect(onError1).toHaveBeenCalledWith('NotAllowedError: Permission denied');
      expect(VoiceInput.getLastError()).toBe('NotAllowedError: Permission denied');
      expect(onListening1).toHaveBeenLastCalledWith(false);
      remoteSpy.mockRestore();

      // Next session starts cleanly with zero stale owner interference
      const remoteSpy2 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
        const handle = { stop: vi.fn(async () => { opts.onEnd?.(); }), micReleased: Promise.resolve() };
        opts.onCaptureStarted?.(handle);
        return { ok: true, handle };
      });
      const onError2 = vi.fn();
      const started2 = await VoiceInput.startListening(vi.fn(), vi.fn(), onError2);
      expect(started2).toBe(true);
      expect(onError2).not.toHaveBeenCalled();
      expect(VoiceInput.getLastError()).toBeNull();
      await VoiceInput.stopListening({ abort: false });
      remoteSpy2.mockRestore();
    } finally {
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.restoreAllMocks();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('does not fall back to local mic on permission errors after remote onCaptureStarted, while non-permission errors still hand off', async () => {
    const origCap = (globalThis as any).Capacitor;
    const remoteClient = await import('../../src/remote-voice-client.js');
    try {
      (globalThis as any).Capacitor = {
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
      };
      streamingApi.available.mockResolvedValue({ available: true });
      speechApi.available.mockResolvedValue({ available: true });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      remoteClient.resetRemoteVoiceClientForTesting({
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

      const startHeldRemoteSession = async () => {
        speechApi.start.mockClear();
        streamingApi.start.mockClear();
        let capturedOpts: any = null;
        const stopSpy = vi.fn(async () => {});
        const spy = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
          capturedOpts = opts;
          const handle = { stop: stopSpy, micReleased: Promise.resolve() };
          opts.onCaptureStarted?.(handle);
          return { ok: true, handle };
        });
        const onListening = vi.fn();
        const onError = vi.fn();
        const started = await VoiceInput.startListening(vi.fn(), onListening, onError);
        expect(started).toBe(true);
        expect(VoiceInput.isListening()).toBe(true);
        expect(onListening).toHaveBeenCalledWith(true);
        expect(speechApi.start).not.toHaveBeenCalled();
        expect(streamingApi.start).not.toHaveBeenCalled();
        return {
          capturedOpts,
          onListening,
          onError,
          finish: async () => {
            await VoiceInput.stopListening({ abort: true }).catch(() => {});
            spy.mockRestore();
          },
        };
      };

      // Case 1: onError with NotAllowedError after captureStarted must NOT hand off to local mic
      {
        const s = await startHeldRemoteSession();
        s.capturedOpts.onError?.('NotAllowedError: Permission denied');
        await new Promise((r) => setTimeout(r, 0));
        expect(speechApi.start).not.toHaveBeenCalled();
        expect(streamingApi.start).not.toHaveBeenCalled();
        expect(s.onError).toHaveBeenCalledTimes(1);
        expect(s.onError).toHaveBeenCalledWith('NotAllowedError: Permission denied');
        expect(VoiceInput.getLastError()).toBe('NotAllowedError: Permission denied');
        expect(s.onListening).toHaveBeenLastCalledWith(false);
        await s.finish();
      }

      // Case 2: onFallback + onError with permission errors after captureStarted must NOT hand off to local mic
      for (const permError of ['NotAllowedError: Permission denied', 'PermissionDeniedError: Permission denied']) {
        const s = await startHeldRemoteSession();
        const handled = s.capturedOpts.onFallback?.(permError, { stoppedByCaller: false });
        expect(handled).toBe(false);
        await new Promise((r) => setTimeout(r, 0));
        expect(speechApi.start).not.toHaveBeenCalled();
        expect(streamingApi.start).not.toHaveBeenCalled();
        s.capturedOpts.onError?.(permError);
        expect(s.onError).toHaveBeenCalledTimes(1);
        expect(s.onError).toHaveBeenCalledWith(permError);
        expect(VoiceInput.getLastError()).toBe(permError);
        expect(s.onListening).toHaveBeenLastCalledWith(false);
        await s.finish();
      }

      // Positive control A: non-permission onError after captureStarted DOES hand off to local mic
      {
        const s = await startHeldRemoteSession();
        s.capturedOpts.onError?.('provider_offline');
        await waitFor(() => {
          expect(speechApi.start.mock.calls.length + streamingApi.start.mock.calls.length).toBeGreaterThan(0);
        });
        expect(s.onError).not.toHaveBeenCalledWith('provider_offline');
        await s.finish();
      }

      // Positive control B: non-permission onFallback after captureStarted DOES hand off to local mic
      {
        const s = await startHeldRemoteSession();
        const handled = s.capturedOpts.onFallback?.('provider_offline', { stoppedByCaller: false });
        expect(handled).toBe(true);
        await waitFor(() => {
          expect(speechApi.start.mock.calls.length + streamingApi.start.mock.calls.length).toBeGreaterThan(0);
        });
        await s.finish();
      }
    } finally {
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.restoreAllMocks();
      VoiceInput.setVoiceRecognitionEngine('builtin');
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('prevents a superseded self-primary async startListening route from resuming or stealing active capture', async () => {
    const remoteClient = await import('../../src/remote-voice-client.js');
    const providerMod = await import('../../src/remote-voice-provider.js');
    const origCap = (globalThis as any).Capacitor;
    try {
      (globalThis as any).Capacitor = {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      };
      VoiceInput.setVoiceRecognitionEngine('builtin');
      streamingApi.available.mockResolvedValue({ available: true });
      streamingApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingApi.prewarm.mockResolvedValue({ ready: true });
      streamingApi.start.mockResolvedValue({});
      streamingApi.startWithoutPrompt.mockResolvedValue({});
      streamingApi.stop.mockResolvedValue({});

      providerMod.setLocalPcAppRemoteDeviceIdForTesting('self-dev');
      remoteClient.resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'self-dev',
        fetchedAt: Date.now(),
        providers: [{
          deviceId: 'self-dev',
          displayName: 'Self Mac',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
          shareScope: 'account',
          providerKind: 'pc_app',
          isOwnDevice: true,
        }],
      });

      const route1 = deferred<any>();
      const route2 = deferred<any>();
      const routeSpy = vi.spyOn(remoteClient, 'resolveRemoteVoiceRoute')
        .mockImplementationOnce(() => route1.promise)
        .mockImplementationOnce(() => route2.promise);

      const onRes1 = vi.fn();
      const onListen1 = vi.fn();
      const start1P = VoiceInput.startListening(onRes1, onListen1);
      await Promise.resolve();

      // Start #2 enters before start #1's route resolves; start #2 starts local capture cleanly
      const onRes2 = vi.fn();
      const onListen2 = vi.fn();
      const start2P = VoiceInput.startListening(onRes2, onListen2);
      route2.resolve({ route: 'local_self', targetDeviceId: 'self-dev' });
      await expect(start2P).resolves.toBe(true);
      expect(streamingApi.start).toHaveBeenCalledTimes(1);

      // Start #1's stale self-primary route resolves late -> must abort cleanly without starting or touching #2
      route1.resolve({ route: 'local_self', targetDeviceId: 'self-dev' });
      await expect(start1P).resolves.toBe(false);
      expect(streamingApi.start).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening() || onListen2.mock.calls.length > 0).toBe(true);

      listeners.partialResults?.({ matches: ['只属于第二次录音'], isFinal: true });
      expect(onRes1).not.toHaveBeenCalled();
      expect(onRes2).toHaveBeenCalledWith('只属于第二次录音', true);
      routeSpy.mockRestore();
    } finally {
      providerMod.setLocalPcAppRemoteDeviceIdForTesting(null);
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      remoteClient.resetRemoteVoiceClientForTesting();
      vi.restoreAllMocks();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('prevents a superseded local startListening paused on primed hotword-mismatch abort from stealing a newer start', async () => {
    const hotwordsMod = await import('../../src/voice-hotwords.js');
    const origCap = (globalThis as any).Capacitor;
    try {
      (globalThis as any).Capacitor = {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      };
      VoiceInput.setVoiceRecognitionEngine('builtin');
      streamingApi.available.mockResolvedValue({ available: true });
      streamingApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingApi.prewarm.mockResolvedValue({ ready: true });
      streamingApi.startWithoutPrompt.mockResolvedValue({});
      streamingApi.start.mockResolvedValue({});

      hotwordsMod.resetVoiceHotwordsScopeForTesting();
      hotwordsMod.setProjectVoiceHotwordsRaw('proj-prime', 'AlphaWord');
      hotwordsMod.setProjectVoiceHotwordsRaw('proj-other', 'BetaWord');
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });

      // Hold #1 primes with proj-prime hotword, then project switch makes start #1 hit async mismatch abort
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true, projectKey: 'proj-prime' })).toBe(true);
      await waitFor(() => expect(streamingApi.start).toHaveBeenCalledTimes(1));

      const slowMismatchStop = deferred<void>();
      let stopCalls = 0;
      streamingApi.stop.mockImplementation(async () => {
        stopCalls += 1;
        if (stopCalls === 1) {
          await slowMismatchStop.promise;
        }
      });

      const onRes1 = vi.fn();
      const start1P = VoiceInput.startListening(onRes1, undefined, undefined, { projectKey: 'proj-other' });
      await waitFor(() => expect(stopCalls).toBe(1));

      // While start #1 is still paused inside beginNativeSessionAbort(), start #2 fires and takes ownership
      const onRes2 = vi.fn();
      const onListen2 = vi.fn();
      const start2P = VoiceInput.startListening(onRes2, onListen2, undefined, { projectKey: 'proj-other' });
      await expect(start2P).resolves.toBe(true);
      expect(streamingApi.start).toHaveBeenCalledTimes(2);

      // Slow mismatch stop of start #1 settles late -> start #1 MUST NOT re-invoke start() or steal ownership from #2
      slowMismatchStop.resolve();
      await expect(start1P).resolves.toBe(false);
      expect(streamingApi.start).toHaveBeenCalledTimes(2);

      listeners.partialResults?.({ matches: ['第二次点击生效'], isFinal: true });
      expect(onRes1).not.toHaveBeenCalled();
      expect(onRes2).toHaveBeenCalledWith('第二次点击生效', true);
    } finally {
      hotwordsMod.resetVoiceHotwordsScopeForTesting();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      vi.restoreAllMocks();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('calls native stop immediately when released before listeningState started and records monotonic press-to-first-frame latency excluding prompts', async () => {
    const origCap = (globalThis as any).Capacitor;
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-11T10:00:00.000Z'));
      VoiceInput.clearVoiceStartupLatencyHistory();
      (globalThis as any).Capacitor = {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      };
      VoiceInput.setVoiceRecognitionEngine('builtin');
      streamingApi.available.mockResolvedValue({ available: true });
      streamingApi.checkPermissions.mockResolvedValue({ speechRecognition: 'prompt' });
      const permGate = deferred<{ speechRecognition: string }>();
      streamingApi.requestPermissions.mockImplementation(() => permGate.promise);
      streamingApi.start.mockResolvedValue({});
      streamingApi.stop.mockResolvedValue(undefined);

      // 1. Start #1 triggers permission prompt (2000ms), then resolves start() BEFORE listeningState:'started'.
      VoiceInput.markVoicePressTimestamp();
      const start1P = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(2_000);
      permGate.resolve({ speechRecognition: 'granted' });
      await expect(start1P).resolves.toBe(true);
      expect(streamingApi.start).toHaveBeenCalledTimes(1);

      // Neither start() resolve, listeningState:'started', partialResults, nor audioLevel (>0 or 0) counts as first valid frame on iOS StreamingSpeech.
      listeners.listeningState?.({ status: 'started' });
      listeners.partialResults?.({ matches: ['hello'], isFinal: false });
      listeners.audioLevel?.({ level: 0 });
      listeners.audioLevel?.({ level: 0.45 });
      expect(VoiceInput.getVoiceStartupLatencyHistory()).toEqual([]);

      // First native tap signal (firstFrame) at +45ms after prompt -> records 'first' with prompt excluded (~45ms).
      const tok1 = (streamingApi.start.mock.calls[0]?.[0] as { captureToken?: string } | undefined)?.captureToken;
      expect(typeof tok1).toBe('string');
      await vi.advanceTimersByTimeAsync(45);
      listeners.listeningState?.({ status: 'firstFrame', captureToken: tok1, epoch: 1 });
      listeners.audioLevel?.({ level: 0.65 });
      const firstHistory = VoiceInput.getVoiceStartupLatencyHistory();
      expect(firstHistory).toHaveLength(1);
      expect(firstHistory[0]!.kind).toBe('first');
      expect(firstHistory[0]!.backend).toBe('local_builtin');
      expect(firstHistory[0]!.firstFrameSource).toBe('native_tap_signal');
      expect(firstHistory[0]!.includesBridgeDispatch).toBe(true);
      expect(firstHistory[0]!.hadPermissionPrompt).toBe(true);
      expect(firstHistory[0]!.excludedPromptMs).toBeGreaterThanOrEqual(1990);
      expect(firstHistory[0]!.startupMs).toBeGreaterThanOrEqual(40);
      expect(firstHistory[0]!.startupMs).toBeLessThan(150);
      expect(firstHistory[0]!.releaseGapMs).toBeNull();

      listeners.listeningState?.({ status: 'audioReleased', captureToken: tok1, epoch: 1 });
      await VoiceInput.stopListening();
      expect(streamingApi.stop).toHaveBeenCalledTimes(1);

      // 2. Release before listeningState:'started' (after start() already invoked) still calls native stop()!
      await vi.advanceTimersByTimeAsync(300);
      streamingApi.available.mockResolvedValue({ available: true });
      streamingApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      const start2Gate = deferred<void>();
      streamingApi.start.mockImplementationOnce(() => start2Gate.promise);
      VoiceInput.markVoicePressTimestamp();
      const start2P = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(1);
      expect(streamingApi.start).toHaveBeenCalledTimes(2);
      const tok2 = (streamingApi.start.mock.calls[1]?.[0] as { captureToken?: string } | undefined)?.captureToken;
      const stop2P = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(1);
      listeners.listeningState?.({ status: 'audioReleased', captureToken: tok2, epoch: 2 });
      start2Gate.resolve();
      await stop2P;
      await start2P;
      expect(streamingApi.stop).toHaveBeenCalledTimes(2);

      // 3. Second recording after full release records 'after_release' with releaseGapMs.
      await vi.advanceTimersByTimeAsync(250);
      streamingApi.start.mockResolvedValueOnce({});
      VoiceInput.markVoicePressTimestamp();
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      const tok3 = (streamingApi.start.mock.calls[2]?.[0] as { captureToken?: string } | undefined)?.captureToken;
      await vi.advanceTimersByTimeAsync(35);
      listeners.listeningState?.({ status: 'firstFrame', captureToken: tok3, epoch: 3 });
      const secondHistory = VoiceInput.getVoiceStartupLatencyHistory();
      expect(secondHistory).toHaveLength(2);
      expect(secondHistory[1]!.kind).toBe('after_release');
      expect(secondHistory[1]!.hadPermissionPrompt).toBe(false);
      expect(secondHistory[1]!.releaseGapMs).toBeGreaterThanOrEqual(240);
      expect(secondHistory[1]!.startupMs).toBeGreaterThanOrEqual(30);
      expect(secondHistory[1]!.startupMs).toBeLessThan(150);
    } finally {
      vi.useRealTimers();
      VoiceInput.clearVoiceStartupLatencyHistory();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      vi.restoreAllMocks();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('counterexample (Round 2 P0 #2): uses native firstFrame prior to audioLevel/prime promotion and hardware audioReleased prior to slow decoder flush without old-owner interference', async () => {
    const origCap = (globalThis as any).Capacitor;
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-11T10:40:00.000Z'));
      VoiceInput.clearVoiceStartupLatencyHistory();
      (globalThis as any).Capacitor = {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      };
      VoiceInput.setVoiceRecognitionEngine('builtin');
      streamingApi.available.mockResolvedValue({ available: true });
      streamingApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingApi.requestPermissions.mockResolvedValue({ speechRecognition: 'granted', prompted: false });
      streamingApi.start.mockResolvedValue({});
      streamingApi.startWithoutPrompt.mockResolvedValue({});
      streamingApi.stop.mockResolvedValue(undefined);

      // 1. Cold first press when OS already granted permission: prompted=false -> hadPermissionPrompt=false,
      // and audioLevel does NOT trigger a record; only real native firstFrame records!
      VoiceInput.markVoicePressTimestamp();
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      const tok1 = (streamingApi.start.mock.calls[0]?.[0] as { captureToken?: string } | undefined)?.captureToken;
      await vi.advanceTimersByTimeAsync(20);
      listeners.audioLevel?.({ level: 0.35 });
      expect(VoiceInput.getVoiceStartupLatencyHistory()).toEqual([]);
      await vi.advanceTimersByTimeAsync(10);
      listeners.listeningState?.({ status: 'firstFrame', captureToken: tok1, epoch: 1 });
      const coldHistory = VoiceInput.getVoiceStartupLatencyHistory();
      expect(coldHistory).toHaveLength(1);
      expect(coldHistory[0]!.hadPermissionPrompt).toBe(false);
      expect(coldHistory[0]!.excludedPromptMs).toBe(0);
      expect(coldHistory[0]!.firstFrameSource).toBe('native_tap_signal');
      listeners.listeningState?.({ status: 'audioReleased', captureToken: tok1, epoch: 1 });
      await VoiceInput.stopListening();

      // 2. Primed hold at t0: native firstFrame arrives AT t0+18ms BEFORE prime->adopt AND BEFORE audioLevel ->
      // records once at t0+18ms; subsequent adopt at t0+140ms + audioLevel + partialResults never double-record!
      await vi.advanceTimersByTimeAsync(100);
      await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
      VoiceInput.markVoicePressTimestamp();
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(18);
      const tok2 =
        (streamingApi.startWithoutPrompt.mock.calls[0]?.[0] as { captureToken?: string } | undefined)?.captureToken
        ?? (streamingApi.start.mock.calls[1]?.[0] as { captureToken?: string } | undefined)?.captureToken;
      listeners.listeningState?.({ status: 'firstFrame', captureToken: tok2, epoch: 2 });
      expect(VoiceInput.getVoiceStartupLatencyHistory()).toHaveLength(2);
      expect(VoiceInput.getVoiceStartupLatencyHistory()[1]!.startupMs).toBeLessThan(35);

      await vi.advanceTimersByTimeAsync(122);
      VoiceInput.markVoicePressTimestamp({ keepIfPrimed: true });
      await expect(VoiceInput.startListening(vi.fn())).resolves.toBe(true);
      listeners.audioLevel?.({ level: 0.4 });
      listeners.partialResults?.({ matches: ['你好'], isFinal: false });
      expect(VoiceInput.getVoiceStartupLatencyHistory()).toHaveLength(2);

      // 3. Hardware audioReleased fires at t+10ms WHILE slow ASR decoder flush is STILL pending inside stop().
      // New press #3 begins BEFORE old decoder finishes -> #3 sees exact releaseGapMs from real audioReleased (~200ms);
      // late decoder resolve at t+900ms CANNOT overwrite #3 or reset global release timestamp!
      const slowDecoderStop2 = deferred<void>();
      streamingApi.stop.mockImplementationOnce(() => slowDecoderStop2.promise);
      const stop2P = VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(10);
      // Stale tok1 release ignored; real tok2 hardware release fires while decoder still pending!
      listeners.listeningState?.({ status: 'audioReleased', captureToken: tok1, epoch: 1 });
      listeners.listeningState?.({ status: 'audioReleased', captureToken: tok2, epoch: 2 });

      await vi.advanceTimersByTimeAsync(200);
      VoiceInput.markVoicePressTimestamp();
      const start3P = VoiceInput.startListening(vi.fn());
      await vi.advanceTimersByTimeAsync(1);
      await expect(start3P).resolves.toBe(true);
      const tok3 =
        (streamingApi.startWithoutPrompt.mock.calls[1]?.[0] as { captureToken?: string } | undefined)?.captureToken
        ?? (streamingApi.start.mock.calls[streamingApi.start.mock.calls.length - 1]?.[0] as { captureToken?: string } | undefined)?.captureToken;
      expect(tok3).toBeTruthy();

      // Late decoder flush of session 2 finally settles right now, BEFORE #3 firstFrame!
      await vi.advanceTimersByTimeAsync(15);
      slowDecoderStop2.resolve();
      await stop2P;
      await vi.advanceTimersByTimeAsync(20);
      listeners.listeningState?.({ status: 'firstFrame', captureToken: tok3, epoch: 3 });

      const finalHistory = VoiceInput.getVoiceStartupLatencyHistory();
      expect(finalHistory).toHaveLength(3);
      expect(finalHistory[2]!.kind).toBe('after_release');
      expect(finalHistory[2]!.backend).toBe('local_builtin');
      expect(finalHistory[2]!.firstFrameSource).toBe('native_tap_signal');
      expect(finalHistory[2]!.releaseGapMs).toBeGreaterThanOrEqual(195);
      expect(finalHistory[2]!.releaseGapMs).toBeLessThan(220);
    } finally {
      vi.useRealTimers();
      VoiceInput.clearVoiceStartupLatencyHistory();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      vi.restoreAllMocks();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('counterexample (Round 3 P0): ignores stale or empty captureToken events during pending captureToken window and mints fresh token on retry', async () => {
    const origCap = (globalThis as any).Capacitor;
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-11T10:15:00.000Z'));
      VoiceInput.clearVoiceStartupLatencyHistory();
      (globalThis as any).Capacitor = {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      };
      VoiceInput.setVoiceRecognitionEngine('builtin');

      const listeningHandlers = new Set<(d: any) => void>();
      streamingApi.addListener.mockImplementation(async (eventName: string, handler: (data: any) => void) => {
        if (eventName === 'listeningState') {
          listeningHandlers.add(handler);
          return {
            remove: vi.fn(async () => {
              listeningHandlers.delete(handler);
            }),
          };
        }
        listeners[eventName] = handler;
        return { remove: vi.fn(async () => undefined) };
      });
      const emitListening = (data: any) => {
        for (const handler of [...listeningHandlers]) handler(data);
      };

      streamingApi.available.mockResolvedValue({ available: true });
      streamingApi.checkPermissions.mockResolvedValue({ speechRecognition: 'granted' });
      streamingApi.start.mockResolvedValue({});
      streamingApi.startWithoutPrompt.mockResolvedValue({});
      streamingApi.stop.mockResolvedValue(undefined);

      // 1. Session A starts and records its own firstFrame, then completes stop() cleanly
      // while native bridge delivery of stale/late tokA events arrives during Session B's pre-token window.
      VoiceInput.markVoicePressTimestamp();
      const startAP = VoiceInput.startListening(vi.fn());
      await expect(startAP).resolves.toBe(true);
      const tokA = (streamingApi.start.mock.calls[0]?.[0] as { captureToken?: string } | undefined)?.captureToken;
      expect(typeof tokA).toBe('string');
      expect((tokA ?? '').length).toBeGreaterThan(0);

      await vi.advanceTimersByTimeAsync(25);
      emitListening({ status: 'firstFrame', captureToken: tokA, epoch: 1 });
      expect(VoiceInput.getVoiceStartupLatencyHistory()).toHaveLength(1);

      await VoiceInput.stopListening({ abort: false });
      await vi.advanceTimersByTimeAsync(20);

      // 2. Session B starts while requestPermissions is gated (addListener registered, sessionB.captureToken still undefined!).
      const permGateB = deferred<{ speechRecognition: string }>();
      streamingApi.requestPermissions.mockImplementationOnce(() => permGateB.promise);
      // Force one 'already running' retry on B to prove retry mints a distinct captureToken too.
      streamingApi.start
        .mockRejectedValueOnce(new Error('already running'))
        .mockResolvedValueOnce({});

      VoiceInput.markVoicePressTimestamp();
      const startBP = VoiceInput.startListening(vi.fn());
      const countListeningRegistrations = () =>
        streamingApi.addListener.mock.calls.filter((c) => c[0] === 'listeningState').length;
      for (let i = 0; i < 20 && countListeningRegistrations() < 2; i += 1) {
        await vi.advanceTimersByTimeAsync(5);
      }
      expect(countListeningRegistrations()).toBe(2);
      expect(listeningHandlers.size).toBe(1);

      // Late tokA & empty-token events arrive in B's pre-token window:
      // B MUST NOT treat them as its own firstFrame or audioReleased!
      emitListening({ status: 'firstFrame', captureToken: tokA, epoch: 1 });
      emitListening({ status: 'audioReleased', captureToken: tokA, epoch: 1 });
      emitListening({ status: 'firstFrame', captureToken: '', epoch: 1 });
      emitListening({ status: 'audioReleased', captureToken: '', epoch: 1 });
      expect(VoiceInput.getVoiceStartupLatencyHistory()).toHaveLength(1);

      // Unblock B's permission gate, advancing timers across the 'already running' retry backoff.
      await vi.advanceTimersByTimeAsync(40);
      permGateB.resolve({ speechRecognition: 'granted' });
      for (let i = 0; i < 40 && streamingApi.start.mock.calls.length < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(50);
      }
      await expect(startBP).resolves.toBe(true);

      const bAttempt1Tok = (streamingApi.start.mock.calls[1]?.[0] as { captureToken?: string } | undefined)?.captureToken;
      const bAttempt2Tok = (streamingApi.start.mock.calls[2]?.[0] as { captureToken?: string } | undefined)?.captureToken;
      expect(bAttempt1Tok).toBeTruthy();
      expect(bAttempt2Tok).toBeTruthy();
      expect(bAttempt2Tok).not.toBe(bAttempt1Tok);
      expect(bAttempt2Tok).not.toBe(tokA);

      // Events carrying stale retry #1 token or empty token are still ignored.
      emitListening({ status: 'firstFrame', captureToken: bAttempt1Tok, epoch: 2 });
      emitListening({ status: 'audioReleased', captureToken: '', epoch: 2 });
      expect(VoiceInput.getVoiceStartupLatencyHistory()).toHaveLength(1);

      // Matching current token records B cleanly, and does not double-record on duplicate firstFrame or audioReleased.
      await vi.advanceTimersByTimeAsync(35);
      emitListening({ status: 'firstFrame', captureToken: bAttempt2Tok, epoch: 2 });
      emitListening({ status: 'audioReleased', captureToken: bAttempt2Tok, epoch: 2 });
      const history = VoiceInput.getVoiceStartupLatencyHistory();
      expect(history).toHaveLength(2);
      expect(history[1]!.backend).toBe('local_builtin');
      expect(history[1]!.firstFrameSource).toBe('native_tap_signal');
    } finally {
      vi.useRealTimers();
      VoiceInput.clearVoiceStartupLatencyHistory();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      vi.restoreAllMocks();
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('keeps active eager remote capture and latency attempt intact when deferred cancelVoiceGesturePrime fires', async () => {
    const remoteClient = await import('../../src/remote-voice-client.js');
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] }));
    vi.stubGlobal('Capacitor', undefined);
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia },
      permissions: { query: vi.fn(async () => ({ state: 'granted' })) },
      language: 'en-US',
      languages: ['en-US'],
    });
    vi.stubGlobal('AudioContext', class {
      sampleRate = 16_000;
      state = 'running';
      destination = {};
      close = vi.fn(async () => {});
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
    });

    const provider = {
      deviceId: 'remote-dev-cancel-guard',
      displayName: 'Remote ASR',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
      busy: false,
      isOwnDevice: true,
    };
    remoteClient.resetRemoteVoiceClientForTesting({
      primaryDeviceId: provider.deviceId,
      fetchedAt: Date.now(),
      providers: [provider],
    });

    const routeGate = deferred<{ route: 'remote'; targetDeviceId: string; provider: typeof provider }>();
    const routeSpy = vi.spyOn(remoteClient, 'resolveRemoteVoiceRoute').mockReturnValueOnce(routeGate.promise);
    const cancelPrimeSpy = vi.spyOn(remoteClient, 'cancelRemoteVoiceCapturePrime');
    const remoteStop = vi.fn(async () => {});
    const remoteStartSpy = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementation(async (opts) => {
      const handle = { stop: remoteStop };
      opts.onCaptureStarted?.(handle);
      opts.onValidAudioFrame?.({ backend: 'remote_web_audio' });
      return { ok: true, cancelled: false, aborted: false };
    });

    try {
      VoiceInput.clearVoiceStartupLatencyHistory();
      VoiceInput.markVoicePressTimestamp();
      const startPromise = VoiceInput.startListening(vi.fn());

      // While resolveRemoteVoiceRoute is still pending, _pendingRemoteStart holds an eager un-adopted prime.
      // A deferred cancelVoiceGesturePrime() from composer focus must NOT cancel it or clear its latency token.
      VoiceInput.cancelVoiceGesturePrime();
      expect(cancelPrimeSpy).not.toHaveBeenCalled();

      routeGate.resolve({
        route: 'remote',
        targetDeviceId: provider.deviceId,
        provider,
      });
      await expect(startPromise).resolves.toBe(true);
      await waitFor(() => expect(VoiceInput.getVoiceStartupLatencyHistory()).toHaveLength(1));
      expect(VoiceInput.getVoiceStartupLatencyHistory()[0]!.backend).toBe('remote_web_audio');
    } finally {
      VoiceInput.clearVoiceStartupLatencyHistory();
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      remoteClient.resetRemoteVoiceClientForTesting();
      routeSpy.mockRestore();
      cancelPrimeSpy.mockRestore();
      remoteStartSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('pauses active audio when native prime escalates to deferAudioPause:false and recovers cleanly after a silent speculative prime stop', async () => {
    const origCap = (globalThis as any).Capacitor;
    const origDocAudio = document.querySelectorAll.bind(document);
    const pauseSpy = vi.fn();
    const fakeMedia = { tagName: 'AUDIO', paused: false, pause: pauseSpy };
    const qsSpy = vi.spyOn(document, 'querySelectorAll').mockImplementation(((selector: string) => (
      selector === 'audio, video' ? ([fakeMedia] as unknown as NodeListOf<Element>) : origDocAudio(selector)
    )) as typeof document.querySelectorAll);

    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      streamingApi.startWithoutPrompt.mockImplementation(async () => {
        return {};
      });
      streamingApi.start.mockImplementation(async () => {
        listeners.listeningState?.({ status: 'started' });
        return {};
      });

      await VoiceInput.prewarm({ requestPermission: false });
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: true })).toBe(true);
      expect(pauseSpy).not.toHaveBeenCalled();

      // Upgrading an already-primed session to deferAudioPause: false pauses active media immediately.
      expect(VoiceInput.primeVoiceGesture({ deferAudioPause: false })).toBe(true);
      expect(pauseSpy).toHaveBeenCalledTimes(1);

      // Simulate silent speculative prime stopping before captureStarted (no recognitionError).
      listeners.listeningState?.({ status: 'stopped' });

      // Subsequent startListening must recover seamlessly instead of surfacing 'Speech recognition stopped before capture started'.
      const onError = vi.fn();
      const started = await VoiceInput.startListening(vi.fn(), undefined, onError);
      expect(started).toBe(true);
      expect(onError).not.toHaveBeenCalled();
      expect(streamingApi.start).toHaveBeenCalledTimes(1);
    } finally {
      await VoiceInput.stopListening({ abort: true }).catch(() => {});
      qsSpy.mockRestore();
      (globalThis as any).Capacitor = origCap;
    }
  });

  describe('PC App remote voice getUserMedia permission handling', () => {
    function setupPcAppBridge(overrides: Partial<Record<string, any>> = {}) {
      let sub: ((ev: any) => void) | null = null;
      const voice = {
        isNativeSpeechSupported: vi.fn(() => true),
        getPermissions: vi.fn(async () => ({
          mic: 'granted',
          speech: 'granted',
          platform: 'darwin',
          nativeSpeechAvailable: true,
        })),
        requestPermissions: vi.fn(async () => ({
          mic: 'granted',
          speech: 'granted',
          platform: 'darwin',
          nativeSpeechAvailable: true,
        })),
        openPrivacySettings: vi.fn(async () => true),
        startListening: vi.fn(async () => {
          sub?.({ type: 'start' });
          return { ok: true };
        }),
        stopListening: vi.fn(async () => {
          sub?.({ type: 'end' });
        }),
        subscribe: (listener: (ev: any) => void) => {
          sub = listener;
          return () => {
            if (sub === listener) sub = null;
          };
        },
        ...overrides,
      };
      (globalThis as any).__IMCODES_PC_APP__ = {
        platform: 'darwin',
        isElectron: true,
        voice,
      };
      return { voice, emit: (ev: any) => sub?.(ev) };
    }

    function seedRemoteProvider(remoteClient: typeof import('../../src/remote-voice-client.js')) {
      remoteClient.resetRemoteVoiceClientForTesting({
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
    }

    it('falls back seamlessly to PC App native speech without permission error when OS mic is granted but Web getUserMedia throws NotAllowedError', async () => {
      const origCap = (globalThis as any).Capacitor;
      const remoteClient = await import('../../src/remote-voice-client.js');
      try {
        delete (globalThis as any).Capacitor;
        const pcApp = setupPcAppBridge();
        seedRemoteProvider(remoteClient);

        // Case A: remote onError('NotAllowedError: Permission denied') followed by { ok: false, reason } (dedup check!)
        const remoteSpy1 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
          opts.onError?.('NotAllowedError: Permission denied');
          return { ok: false, cancelled: false, reason: 'NotAllowedError: Permission denied' };
        });
        const onError1 = vi.fn();
        const started1 = await VoiceInput.startListening(vi.fn(), vi.fn(), onError1);
        expect(started1).toBe(true);
        expect(pcApp.voice.getPermissions).toHaveBeenCalled();
        expect(pcApp.voice.requestPermissions).not.toHaveBeenCalled();
        expect(pcApp.voice.startListening).toHaveBeenCalledTimes(1);
        expect(onError1).not.toHaveBeenCalled();
        expect(VoiceInput.getPcAppPermissionDeniedTarget()).toBeNull();
        await VoiceInput.stopListening({ abort: true });
        remoteSpy1.mockRestore();

        // Case B: post-ready onError after onCaptureStarted followed by { ok: true, handle } stops dying remote handle and falls back once
        pcApp.voice.getPermissions.mockClear();
        pcApp.voice.startListening.mockClear();
        const remoteStop = vi.fn(async () => {});
        const remoteSpy2 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
          const handle = { stop: remoteStop, micReleased: Promise.resolve() };
          opts.onCaptureStarted?.(handle);
          opts.onError?.('NotAllowedError: Permission denied');
          return { ok: true, handle };
        });
        const onError2 = vi.fn();
        const started2 = await VoiceInput.startListening(vi.fn(), vi.fn(), onError2);
        expect(started2).toBe(true);
        expect(remoteStop).toHaveBeenCalledWith(true);
        expect(pcApp.voice.getPermissions).toHaveBeenCalled();
        expect(pcApp.voice.startListening).toHaveBeenCalledTimes(1);
        expect(onError2).not.toHaveBeenCalled();
        await VoiceInput.stopListening({ abort: true });
        remoteSpy2.mockRestore();

        // Case C: !res.ok with NotAllowedError without prior onError (e.g. pre-ready failure)
        pcApp.voice.getPermissions.mockClear();
        pcApp.voice.startListening.mockClear();
        const remoteSpy3 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockResolvedValueOnce({
          ok: false,
          cancelled: false,
          reason: 'NotAllowedError: Permission denied',
        });
        const onError3 = vi.fn();
        const started3 = await VoiceInput.startListening(vi.fn(), vi.fn(), onError3);
        expect(started3).toBe(true);
        expect(pcApp.voice.getPermissions).toHaveBeenCalled();
        expect(pcApp.voice.startListening).toHaveBeenCalledTimes(1);
        expect(onError3).not.toHaveBeenCalled();
        await VoiceInput.stopListening({ abort: true });
        remoteSpy3.mockRestore();
      } finally {
        await VoiceInput.stopListening({ abort: true }).catch(() => {});
        remoteClient.resetRemoteVoiceClientForTesting();
        VoiceInput.clearPcAppPermissionDeniedTarget();
        delete (globalThis as any).__IMCODES_PC_APP__;
        (globalThis as any).Capacitor = origCap;
        vi.restoreAllMocks();
      }
    });

    it('auto-prompts requestPermissions once when OS mic is not-determined: starts native on grant, reports permission_denied on deny', async () => {
      const origCap = (globalThis as any).Capacitor;
      const remoteClient = await import('../../src/remote-voice-client.js');
      try {
        delete (globalThis as any).Capacitor;
        seedRemoteProvider(remoteClient);

        // Subcase 1: user grants system prompt -> starts PC App native speech with zero error
        let grantPerms = {
          mic: 'not-determined',
          speech: 'granted',
          platform: 'darwin',
          nativeSpeechAvailable: true,
        };
        const pcAppGrant = setupPcAppBridge({
          getPermissions: vi.fn(async () => grantPerms),
          requestPermissions: vi.fn(async () => {
            grantPerms = { ...grantPerms, mic: 'granted' };
            return grantPerms;
          }),
        });
        const spy1 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
          opts.onError?.('NotAllowedError: Permission denied');
          return { ok: false, cancelled: false, reason: 'NotAllowedError: Permission denied' };
        });
        const onError1 = vi.fn();
        const started1 = await VoiceInput.startListening(vi.fn(), vi.fn(), onError1);
        expect(started1).toBe(true);
        expect(pcAppGrant.voice.requestPermissions).toHaveBeenCalledTimes(1);
        expect(pcAppGrant.voice.startListening).toHaveBeenCalledTimes(1);
        expect(onError1).not.toHaveBeenCalled();
        expect(VoiceInput.getPcAppPermissionDeniedTarget()).toBeNull();
        await VoiceInput.stopListening({ abort: true });
        spy1.mockRestore();

        // Subcase 2: user denies system prompt -> reports permission_denied, sets denied target='mic', never starts native speech
        const pcAppDeny = setupPcAppBridge({
          getPermissions: vi.fn(async () => ({
            mic: 'not-determined',
            speech: 'granted',
            platform: 'darwin',
            nativeSpeechAvailable: true,
          })),
          requestPermissions: vi.fn(async () => ({
            mic: 'denied',
            speech: 'granted',
            platform: 'darwin',
            nativeSpeechAvailable: true,
          })),
        });
        const spy2 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
          opts.onError?.('NotAllowedError: Permission denied');
          return { ok: false, cancelled: false, reason: 'NotAllowedError: Permission denied' };
        });
        const onError2 = vi.fn();
        const started2 = await VoiceInput.startListening(vi.fn(), vi.fn(), onError2);
        expect(started2).toBe(false);
        expect(pcAppDeny.voice.requestPermissions).toHaveBeenCalledTimes(1);
        expect(pcAppDeny.voice.startListening).not.toHaveBeenCalled();
        expect(onError2).toHaveBeenCalledTimes(1);
        expect(onError2).toHaveBeenCalledWith('permission_denied');
        expect(VoiceInput.getPcAppPermissionDeniedTarget()).toBe('mic');
        spy2.mockRestore();
      } finally {
        await VoiceInput.stopListening({ abort: true }).catch(() => {});
        remoteClient.resetRemoteVoiceClientForTesting();
        VoiceInput.clearPcAppPermissionDeniedTarget();
        delete (globalThis as any).__IMCODES_PC_APP__;
        (globalThis as any).Capacitor = origCap;
        vi.restoreAllMocks();
      }
    });

    it('never falls back on real OS mic denied/restricted and treats Windows/Linux unknown mic safely without denied misclassification', async () => {
      const origCap = (globalThis as any).Capacitor;
      const remoteClient = await import('../../src/remote-voice-client.js');
      try {
        delete (globalThis as any).Capacitor;
        seedRemoteProvider(remoteClient);

        for (const micState of ['denied', 'restricted'] as const) {
          const pcApp = setupPcAppBridge({
            getPermissions: vi.fn(async () => ({
              mic: micState,
              speech: 'granted',
              platform: 'darwin',
              nativeSpeechAvailable: true,
            })),
          });
          const spy = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
            opts.onError?.('NotAllowedError: Permission denied');
            return { ok: false, cancelled: false, reason: 'NotAllowedError: Permission denied' };
          });
          const onError = vi.fn();
          const started = await VoiceInput.startListening(vi.fn(), vi.fn(), onError);
          expect(started).toBe(false);
          expect(pcApp.voice.requestPermissions).not.toHaveBeenCalled();
          expect(pcApp.voice.startListening).not.toHaveBeenCalled();
          expect(onError).toHaveBeenCalledTimes(1);
          expect(onError).toHaveBeenCalledWith('permission_denied');
          expect(VoiceInput.getPcAppPermissionDeniedTarget()).toBe('mic');
          spy.mockRestore();
        }

        // Windows/Linux: mic='unknown', speech='unavailable' must NOT misclassify as denied or loop requestPermissions
        VoiceInput.clearPcAppPermissionDeniedTarget();
        const pcAppWin = setupPcAppBridge({
          isNativeSpeechSupported: vi.fn(() => false),
          getPermissions: vi.fn(async () => ({
            mic: 'unknown',
            speech: 'unavailable',
            platform: 'win32',
            nativeSpeechAvailable: false,
          })),
        });
        const winSpy = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
          opts.onError?.('NotAllowedError: Permission denied');
          return { ok: false, cancelled: false, reason: 'NotAllowedError: Permission denied' };
        });
        const winErr = vi.fn();
        const winStarted = await VoiceInput.startListening(vi.fn(), vi.fn(), winErr);
        expect(winStarted).toBe(false);
        expect(pcAppWin.voice.requestPermissions).not.toHaveBeenCalled();
        expect(pcAppWin.voice.startListening).not.toHaveBeenCalled();
        expect(winErr).toHaveBeenCalledTimes(1);
        expect(winErr).toHaveBeenCalledWith('NotAllowedError: Permission denied');
        expect(VoiceInput.getPcAppPermissionDeniedTarget()).toBeNull();
        winSpy.mockRestore();
      } finally {
        await VoiceInput.stopListening({ abort: true }).catch(() => {});
        remoteClient.resetRemoteVoiceClientForTesting();
        VoiceInput.clearPcAppPermissionDeniedTarget();
        delete (globalThis as any).__IMCODES_PC_APP__;
        (globalThis as any).Capacitor = origCap;
        vi.restoreAllMocks();
      }
    });

    it('never ghost-starts native speech if stopListening({ abort: true }) runs while async permission check or prompt is pending', async () => {
      const origCap = (globalThis as any).Capacitor;
      const remoteClient = await import('../../src/remote-voice-client.js');
      try {
        delete (globalThis as any).Capacitor;
        seedRemoteProvider(remoteClient);

        // Subcase 1: abort during getPermissions()
        const permsGate = deferred<any>();
        const pcApp1 = setupPcAppBridge({
          getPermissions: vi.fn(() => permsGate.promise),
        });
        const spy1 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
          opts.onError?.('NotAllowedError: Permission denied');
          return { ok: false, cancelled: false, reason: 'NotAllowedError: Permission denied' };
        });
        const onError1 = vi.fn();
        const startP1 = VoiceInput.startListening(vi.fn(), vi.fn(), onError1);
        await waitFor(() => expect(pcApp1.voice.getPermissions).toHaveBeenCalledTimes(1));
        await VoiceInput.stopListening({ abort: true });
        permsGate.resolve({ mic: 'granted', speech: 'granted', platform: 'darwin', nativeSpeechAvailable: true });
        const result1 = await startP1;
        expect(result1).toBe(false);
        expect(pcApp1.voice.startListening).not.toHaveBeenCalled();
        expect(onError1).not.toHaveBeenCalled();
        spy1.mockRestore();

        // Subcase 2: abort during requestPermissions()
        const reqGate = deferred<any>();
        const pcApp2 = setupPcAppBridge({
          getPermissions: vi.fn(async () => ({
            mic: 'not-determined',
            speech: 'granted',
            platform: 'darwin',
            nativeSpeechAvailable: true,
          })),
          requestPermissions: vi.fn(() => reqGate.promise),
        });
        const spy2 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
          opts.onError?.('NotAllowedError: Permission denied');
          return { ok: false, cancelled: false, reason: 'NotAllowedError: Permission denied' };
        });
        const onError2 = vi.fn();
        const startP2 = VoiceInput.startListening(vi.fn(), vi.fn(), onError2);
        await waitFor(() => expect(pcApp2.voice.requestPermissions).toHaveBeenCalledTimes(1));
        await VoiceInput.stopListening({ abort: true });
        reqGate.resolve({ mic: 'granted', speech: 'granted', platform: 'darwin', nativeSpeechAvailable: true });
        const result2 = await startP2;
        expect(result2).toBe(false);
        expect(pcApp2.voice.startListening).not.toHaveBeenCalled();
        expect(onError2).not.toHaveBeenCalled();
        spy2.mockRestore();
      } finally {
        await VoiceInput.stopListening({ abort: true }).catch(() => {});
        remoteClient.resetRemoteVoiceClientForTesting();
        VoiceInput.clearPcAppPermissionDeniedTarget();
        delete (globalThis as any).__IMCODES_PC_APP__;
        (globalThis as any).Capacitor = origCap;
        vi.restoreAllMocks();
      }
    });

    it('does not fall back to local mic when non-PC-App remote pre-ready start resolves { ok: false, reason: NotAllowedError } without prior onError', async () => {
      const origCap = (globalThis as any).Capacitor;
      const origSR = (globalThis as any).SpeechRecognition;
      const remoteClient = await import('../../src/remote-voice-client.js');
      try {
        delete (globalThis as any).__IMCODES_PC_APP__;
        seedRemoteProvider(remoteClient);

        // Subcase 1: Capacitor native mobile (no PC App bridge), pre-ready { ok: false, reason } without onError
        (globalThis as any).Capacitor = {
          getPlatform: () => 'ios',
          isNativePlatform: () => true,
          isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        };
        VoiceInput.setVoiceRecognitionEngine('builtin');
        speechApi.start.mockClear();
        streamingApi.start.mockClear();
        const spyNative = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockResolvedValueOnce({
          ok: false,
          cancelled: false,
          reason: 'NotAllowedError: Permission denied',
        });
        const onErrNative = vi.fn();
        const onListenNative = vi.fn();
        const startedNative = await VoiceInput.startListening(vi.fn(), onListenNative, onErrNative);
        expect(startedNative).toBe(false);
        expect(speechApi.start).not.toHaveBeenCalled();
        expect(streamingApi.start).not.toHaveBeenCalled();
        expect(onErrNative).toHaveBeenCalledTimes(1);
        expect(onErrNative).toHaveBeenCalledWith('NotAllowedError: Permission denied');
        expect(VoiceInput.getLastError()).toBe('NotAllowedError: Permission denied');
        spyNative.mockRestore();

        // Subcase 2: Pure web browser (no Capacitor, no PC App bridge), pre-ready { ok: false, reason } without onError
        delete (globalThis as any).Capacitor;
        const webStartSpy = vi.fn();
        (globalThis as any).SpeechRecognition = class MockWebSpeech {
          lang = '';
          continuous = false;
          interimResults = false;
          start = webStartSpy;
          stop = vi.fn();
          abort = vi.fn();
          addEventListener = vi.fn();
          removeEventListener = vi.fn();
        };
        const spyWeb = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockResolvedValueOnce({
          ok: false,
          cancelled: false,
          reason: 'NotAllowedError: Permission denied',
        });
        const onErrWeb = vi.fn();
        const startedWeb = await VoiceInput.startListening(vi.fn(), vi.fn(), onErrWeb);
        expect(startedWeb).toBe(false);
        expect(webStartSpy).not.toHaveBeenCalled();
        expect(onErrWeb).toHaveBeenCalledTimes(1);
        expect(onErrWeb).toHaveBeenCalledWith('NotAllowedError: Permission denied');
        expect(VoiceInput.getLastError()).toBe('NotAllowedError: Permission denied');
        spyWeb.mockRestore();
      } finally {
        await VoiceInput.stopListening({ abort: true }).catch(() => {});
        remoteClient.resetRemoteVoiceClientForTesting();
        delete (globalThis as any).__IMCODES_PC_APP__;
        (globalThis as any).Capacitor = origCap;
        if (origSR === undefined) delete (globalThis as any).SpeechRecognition;
        else (globalThis as any).SpeechRecognition = origSR;
        vi.restoreAllMocks();
      }
    });

    it('never ghost-starts native speech if stopListening({ abort: false }) runs during fatalPrimeBeforeRoute or remote permission check', async () => {
      const origCap = (globalThis as any).Capacitor;
      const remoteClient = await import('../../src/remote-voice-client.js');
      try {
        delete (globalThis as any).Capacitor;
        seedRemoteProvider(remoteClient);

        // Subcase 1: fatalPrimeBeforeRoute waiting on getPermissions() + normal release (abort: false)
        const permsGate = deferred<any>();
        const pcApp1 = setupPcAppBridge({
          getPermissions: vi.fn(() => permsGate.promise),
        });
        const primeSpy1 = vi.spyOn(remoteClient, 'primeRemoteVoiceCapture').mockImplementationOnce((opts: any) => {
          opts.onError?.('NotAllowedError: Permission denied', true);
          return { ownerToken: Symbol('prime1') } as any;
        });
        const remoteSpy1 = vi.spyOn(remoteClient, 'startRemoteVoiceSession');
        const onError1 = vi.fn();
        const startP1 = VoiceInput.startListening(vi.fn(), vi.fn(), onError1);
        await waitFor(() => expect(pcApp1.voice.getPermissions).toHaveBeenCalledTimes(1));
        const stopP1 = VoiceInput.stopListening({ abort: false });
        permsGate.resolve({ mic: 'granted', speech: 'granted', platform: 'darwin', nativeSpeechAvailable: true });
        const [result1] = await Promise.all([startP1, stopP1]);
        expect(result1).toBe(false);
        expect(remoteSpy1).not.toHaveBeenCalled();
        expect(pcApp1.voice.startListening).not.toHaveBeenCalled();
        expect(onError1).not.toHaveBeenCalled();
        primeSpy1.mockRestore();
        remoteSpy1.mockRestore();

        // Subcase 2: fatalPrimeBeforeRoute waiting on requestPermissions() + normal release (abort: false)
        const reqGate = deferred<any>();
        const pcApp2 = setupPcAppBridge({
          getPermissions: vi.fn(async () => ({
            mic: 'not-determined',
            speech: 'granted',
            platform: 'darwin',
            nativeSpeechAvailable: true,
          })),
          requestPermissions: vi.fn(() => reqGate.promise),
        });
        const primeSpy2 = vi.spyOn(remoteClient, 'primeRemoteVoiceCapture').mockImplementationOnce((opts: any) => {
          opts.onError?.('NotAllowedError: Permission denied', true);
          return { ownerToken: Symbol('prime2') } as any;
        });
        const remoteSpy2 = vi.spyOn(remoteClient, 'startRemoteVoiceSession');
        const onError2 = vi.fn();
        const startP2 = VoiceInput.startListening(vi.fn(), vi.fn(), onError2);
        await waitFor(() => expect(pcApp2.voice.requestPermissions).toHaveBeenCalledTimes(1));
        const stopP2 = VoiceInput.stopListening({ abort: false });
        reqGate.resolve({ mic: 'granted', speech: 'granted', platform: 'darwin', nativeSpeechAvailable: true });
        const [result2] = await Promise.all([startP2, stopP2]);
        expect(result2).toBe(false);
        expect(remoteSpy2).not.toHaveBeenCalled();
        expect(pcApp2.voice.startListening).not.toHaveBeenCalled();
        expect(onError2).not.toHaveBeenCalled();
        primeSpy2.mockRestore();
        remoteSpy2.mockRestore();

        // Subcase 3: remote onError waiting on getPermissions() + normal release (abort: false)
        const remoteGate = deferred<any>();
        const pcApp3 = setupPcAppBridge({
          getPermissions: vi.fn(() => remoteGate.promise),
        });
        const remoteSpy3 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async (opts: any) => {
          opts.onError?.('NotAllowedError: Permission denied');
          return { ok: false, cancelled: false, reason: 'NotAllowedError: Permission denied' };
        });
        const onError3 = vi.fn();
        const startP3 = VoiceInput.startListening(vi.fn(), vi.fn(), onError3);
        await waitFor(() => expect(pcApp3.voice.getPermissions).toHaveBeenCalledTimes(1));
        const stopP3 = VoiceInput.stopListening({ abort: false });
        remoteGate.resolve({ mic: 'granted', speech: 'granted', platform: 'darwin', nativeSpeechAvailable: true });
        const [result3] = await Promise.all([startP3, stopP3]);
        expect(result3).toBe(false);
        expect(pcApp3.voice.startListening).not.toHaveBeenCalled();
        expect(onError3).not.toHaveBeenCalled();
        remoteSpy3.mockRestore();
      } finally {
        await VoiceInput.stopListening({ abort: true }).catch(() => {});
        remoteClient.resetRemoteVoiceClientForTesting();
        VoiceInput.clearPcAppPermissionDeniedTarget();
        delete (globalThis as any).__IMCODES_PC_APP__;
        (globalThis as any).Capacitor = origCap;
        vi.restoreAllMocks();
      }
    });

    it('never runs local PCM finalization on permission error after normal release (both without and with PC App bridge), while provider_offline still finalizes buffered PCM', async () => {
      const origCap = (globalThis as any).Capacitor;
      const origTranscribe = (streamingApi as any).transcribePcm;
      const remoteClient = await import('../../src/remote-voice-client.js');
      try {
        const buffered = new Int16Array([1200, -1200, 900, -900]);
        seedRemoteProvider(remoteClient);

        // Subcase 1: Capacitor iOS (no PC App bridge), normal release + buffered PCM + NotAllowedError -> 0 transcribePcm, reports original error
        delete (globalThis as any).__IMCODES_PC_APP__;
        (globalThis as any).Capacitor = {
          getPlatform: () => 'ios',
          isNativePlatform: () => true,
          isPluginAvailable: (name: string) => name === 'StreamingSpeech',
          PluginHeaders: [{
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'transcribePcm', rtype: 'promise' },
            ],
          }],
        };
        VoiceInput.setVoiceRecognitionEngine('builtin');
        const transcribeSpy = vi.fn(async () => ({ text: 'recovered text' }));
        (streamingApi as any).transcribePcm = transcribeSpy;
        speechApi.start.mockClear();
        streamingApi.start.mockClear();

        let resolveFail1!: (v: any) => void;
        const spy1 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(
          () => new Promise((res) => { resolveFail1 = res; }),
        );
        const onErr1 = vi.fn();
        const sP1 = VoiceInput.startListening(vi.fn(), vi.fn(), onErr1);
        await vi.waitFor(() => expect(spy1).toHaveBeenCalledTimes(1));
        const stP1 = VoiceInput.stopListening({ abort: false });
        resolveFail1({ ok: false, cancelled: false, reason: 'NotAllowedError: Permission denied', bufferedPcm: buffered });
        const [res1] = await Promise.all([sP1, stP1]);
        expect(res1).toBe(false);
        expect(transcribeSpy).not.toHaveBeenCalled();
        expect(speechApi.start).not.toHaveBeenCalled();
        expect(streamingApi.start).not.toHaveBeenCalled();
        expect(onErr1).toHaveBeenCalledTimes(1);
        expect(onErr1).toHaveBeenCalledWith('NotAllowedError: Permission denied');
        expect(VoiceInput.getLastError()).toBe('NotAllowedError: Permission denied');
        spy1.mockRestore();

        // Subcase 2: PC App bridge present (mic granted), normal release + buffered PCM + NotAllowedError -> 0 native start, 0 requestPermissions, reports original error
        delete (globalThis as any).Capacitor;
        const pcApp = setupPcAppBridge({
          supportsPcmFinalize: true,
          finalizePcmListening: vi.fn(async () => ({ ok: true })),
        });
        let resolveFail2!: (v: any) => void;
        const spy2 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(
          () => new Promise((res) => { resolveFail2 = res; }),
        );
        const onErr2 = vi.fn();
        const sP2 = VoiceInput.startListening(vi.fn(), vi.fn(), onErr2);
        await vi.waitFor(() => expect(spy2).toHaveBeenCalledTimes(1));
        const stP2 = VoiceInput.stopListening({ abort: false });
        resolveFail2({ ok: false, cancelled: false, reason: 'NotAllowedError: Permission denied', bufferedPcm: buffered });
        const [res2] = await Promise.all([sP2, stP2]);
        expect(res2).toBe(false);
        expect(pcApp.voice.requestPermissions).not.toHaveBeenCalled();
        expect(pcApp.voice.startListening).not.toHaveBeenCalled();
        expect(pcApp.voice.finalizePcmListening).not.toHaveBeenCalled();
        expect(onErr2).toHaveBeenCalledTimes(1);
        expect(onErr2).toHaveBeenCalledWith('NotAllowedError: Permission denied');
        spy2.mockRestore();

        // Positive control: non-permission provider_offline after normal release STILL finalizes buffered PCM
        delete (globalThis as any).__IMCODES_PC_APP__;
        (globalThis as any).Capacitor = {
          getPlatform: () => 'ios',
          isNativePlatform: () => true,
          isPluginAvailable: (name: string) => name === 'StreamingSpeech',
          PluginHeaders: [{
            name: 'StreamingSpeech',
            methods: [
              { name: 'available', rtype: 'promise' },
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
              { name: 'start', rtype: 'promise' },
              { name: 'stop', rtype: 'promise' },
              { name: 'transcribePcm', rtype: 'promise' },
            ],
          }],
        };
        transcribeSpy.mockClear();
        let resolveFail3!: (v: any) => void;
        const spy3 = vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(
          () => new Promise((res) => { resolveFail3 = res; }),
        );
        const onRes3 = vi.fn();
        const sP3 = VoiceInput.startListening(onRes3, vi.fn(), vi.fn());
        await vi.waitFor(() => expect(spy3).toHaveBeenCalledTimes(1));
        const stP3 = VoiceInput.stopListening({ abort: false });
        resolveFail3({ ok: false, cancelled: false, reason: 'provider_offline', bufferedPcm: buffered });
        await Promise.all([sP3, stP3]);
        expect(transcribeSpy).toHaveBeenCalledTimes(1);
        spy3.mockRestore();
      } finally {
        await VoiceInput.stopListening({ abort: true }).catch(() => {});
        remoteClient.resetRemoteVoiceClientForTesting();
        VoiceInput.clearPcAppPermissionDeniedTarget();
        delete (globalThis as any).__IMCODES_PC_APP__;
        (globalThis as any).Capacitor = origCap;
        if (origTranscribe === undefined) delete (streamingApi as any).transcribePcm;
        else (streamingApi as any).transcribePcm = origTranscribe;
        vi.restoreAllMocks();
      }
    });

    it('rejectIfBusy atomically refuses global contention during startup and stop drain without aborting in-app voice', async () => {
      const remoteClient = await import('../../src/remote-voice-client.js');
      const VoiceInput = await import('../../src/components/VoiceInput.js');
      let resolveRemoteStart!: (res: any) => void;
      let startCalled = 0;
      let stopCalled = 0;
      const onResult = vi.fn();
      const origPcApp = (globalThis as any).__IMCODES_PC_APP__;
      try {
        seedRemoteProvider(remoteClient);
        setupPcAppBridge({
          supportsPcmFinalize: true,
          finalizePcmListening: vi.fn(async () => ({ ok: true })),
        });
        vi.spyOn(remoteClient, 'startRemoteVoiceSession').mockImplementationOnce(async () => {
          startCalled += 1;
          return new Promise((res) => { resolveRemoteStart = res; });
        });

        // 1. In-app session is starting (isListening() is still false)
        const inAppStart = VoiceInput.startListening(onResult, vi.fn(), vi.fn());
        await vi.waitFor(() => expect(startCalled).toBe(1));
        expect(VoiceInput.isListening()).toBe(false);
        expect(VoiceInput.hasActiveVoiceSession()).toBe(true);

        const onBusyStart = vi.fn();
        const rejectedDuringStart = await VoiceInput.startListening(vi.fn(), vi.fn(), vi.fn(), {
          rejectIfBusy: true,
          onBusy: onBusyStart,
        });
        expect(rejectedDuringStart).toBe(false);
        expect(onBusyStart).toHaveBeenCalledTimes(1);
        expect(startCalled).toBe(1);

        // Complete remote start into active handle, then enter draining stop
        let resolveStop!: () => void;
        resolveRemoteStart({
          ok: true,
          handle: {
            stop: (abort?: boolean) => {
              if (!abort) stopCalled += 1;
              return new Promise<void>((res) => { resolveStop = res; });
            },
          },
        });
        await inAppStart;

        const inAppStop = VoiceInput.stopListening({ abort: false });
        await vi.waitFor(() => expect(stopCalled).toBe(1));
        expect(VoiceInput.isListening()).toBe(false);
        expect(VoiceInput.hasActiveVoiceSession()).toBe(true);

        const onBusyDrain = vi.fn();
        const rejectedDuringDrain = await VoiceInput.startListening(vi.fn(), vi.fn(), vi.fn(), {
          rejectIfBusy: true,
          onBusy: onBusyDrain,
        });
        expect(rejectedDuringDrain).toBe(false);
        expect(onBusyDrain).toHaveBeenCalledTimes(1);

        resolveStop();
        await inAppStop;
        expect(VoiceInput.hasActiveVoiceSession()).toBe(false);
      } finally {
        await VoiceInput.stopListening({ abort: true }).catch(() => {});
        remoteClient.resetRemoteVoiceClientForTesting();
        if (origPcApp === undefined) delete (globalThis as any).__IMCODES_PC_APP__;
        else (globalThis as any).__IMCODES_PC_APP__ = origPcApp;
        vi.restoreAllMocks();
      }
    });
  });
});
