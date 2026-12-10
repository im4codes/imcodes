/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

const bridges = vi.hoisted(() => {
  const make = () => ({
    available: vi.fn(),
    checkPermissions: vi.fn(),
    requestPermissions: vi.fn(),
    prewarm: vi.fn(),
    releaseAudioSession: vi.fn(),
    start: vi.fn(),
    startWithoutPrompt: vi.fn(),
    stop: vi.fn(),
    addListener: vi.fn(),
    listeners: {} as Record<string, (data: unknown) => void>,
  });
  return { streaming: make(), platform: make() };
});

vi.mock('@capacitor/core', () => ({ registerPlugin: () => bridges.streaming }));
vi.mock('@capgo/capacitor-speech-recognition', () => ({ SpeechRecognition: bridges.platform }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      typeof opts?.error === 'string' ? `${key}: ${opts.error}` : key,
  }),
}));
vi.mock('../src/screen-awake.js', () => ({
  holdScreenAwake: () => () => {},
}));

import * as VoiceInput from '../src/components/VoiceInput.js';
import { VoiceOverlay } from '../src/components/VoiceOverlay.js';

function resetBridge(bridge: typeof bridges.streaming) {
  bridge.listeners = {};
  bridge.available.mockReset().mockResolvedValue({ available: true });
  bridge.checkPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
  bridge.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
  bridge.prewarm.mockReset().mockResolvedValue(undefined);
  bridge.releaseAudioSession.mockReset().mockResolvedValue(undefined);
  bridge.start.mockReset().mockImplementation(async () => {
    bridge.listeners.listeningState?.({ status: 'started' });
  });
  bridge.startWithoutPrompt.mockReset().mockImplementation(async () => {
    bridge.listeners.listeningState?.({ status: 'started' });
  });
  bridge.stop.mockReset().mockImplementation(async () => {
    bridge.listeners.listeningState?.({ status: 'stopped' });
  });
  bridge.addListener.mockReset().mockImplementation(async (name: string, fn: (data: unknown) => void) => {
    bridge.listeners[name] = fn;
    return { remove: vi.fn(async () => {}) };
  });
}

describe('VoiceOverlay speech recognition engine switcher', () => {
  beforeEach(() => {
    VoiceInput.setVoiceRecognitionEngine('system');
    localStorage.clear();
    resetBridge(bridges.streaming);
    resetBridge(bridges.platform);
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
  });

  afterEach(async () => {
    cleanup();
    await VoiceInput.stopListening({ abort: true });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('defaults iOS to Apple built-in SpeechRecognition without prewarming or starting StreamingSpeech', async () => {
    render(<VoiceOverlay open initialText="" onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);

    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(1));
    expect(VoiceInput.getVoiceRecognitionEngine()).toBe('system');
    expect(bridges.streaming.prewarm).not.toHaveBeenCalled();
    expect(bridges.streaming.start).not.toHaveBeenCalled();
    const badge = await screen.findByTestId('voice-overlay-service-badge');
    await waitFor(() => {
      expect(badge.textContent).toBe('voice.engine_apple');
    });
  });

  it('primes the mic on pointerdown before the hold threshold and cancels a moved press', async () => {
    VoiceInput.setVoiceRecognitionEngine('builtin');
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'startWithoutPrompt' }] }],
    });
    render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    await VoiceInput.prewarm({ requestPermission: false });
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);
    const mic = screen.getByLabelText('voice.voice_input');
    const pointer = (type: string, x: number, id: number) => {
      // jsdom lacks the handler properties Preact uses to normalize pointer event names.
      const eventName = ('on' + type.toLowerCase()) in mic ? type.toLowerCase() : type;
      const ev = new MouseEvent(eventName, { bubbles: true, button: 0, clientX: x, clientY: 100 });
      Object.defineProperty(ev, 'pointerId', { value: id });
      fireEvent(mic, ev);
    };
    const prime = vi.spyOn(VoiceInput, 'primeVoiceGesture');
    pointer('PointerDown', 90, 1);
    expect(prime).toHaveBeenCalledWith(expect.objectContaining({ deferAudioPause: true }));
    await waitFor(() => expect(bridges.streaming.startWithoutPrompt).toHaveBeenCalledTimes(1), { timeout: 200 });
    pointer('PointerMove', 150, 1);
    await waitFor(() => expect(bridges.streaming.stop).toHaveBeenCalled());
    expect(bridges.streaming.requestPermissions).not.toHaveBeenCalled();
    expect(bridges.streaming.start).not.toHaveBeenCalled();

    await VoiceInput.prewarm({ requestPermission: false });
    pointer('PointerDown', 90, 2);
    await waitFor(() => expect(bridges.streaming.startWithoutPrompt).toHaveBeenCalledTimes(2));
    bridges.streaming.listeners.partialResults?.({ matches: ['opening phrase'] });
    await waitFor(() => expect(document.querySelector('textarea')?.value).toBe('opening phrase'));
    pointer('PointerUp', 90, 2);
    expect(bridges.streaming.start).not.toHaveBeenCalled();
  });

  it('shows Apple-native label on iOS and System-native label on Android when StreamingSpeech is available', () => {
    const view = render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    const select = screen.getByLabelText('voice.engine_label') as HTMLSelectElement;
    expect(select.value).toBe('system');
    const optionValues = Array.from(select.options).map((o) => ({ value: o.value, label: o.textContent }));
    expect(optionValues).toEqual([
      { value: 'builtin', label: 'voice.engine_builtin' },
      { value: 'system', label: 'voice.engine_apple' },
    ]);

    view.unmount();
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'android',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    const androidSelect = screen.getByLabelText('voice.engine_label') as HTMLSelectElement;
    expect(androidSelect.value).toBe('builtin');
    expect(Array.from(androidSelect.options).map((o) => o.textContent)).toEqual([
      'voice.engine_builtin',
      'voice.engine_system',
    ]);
  });

  it('hides the engine switcher on desktop browsers and old shells without StreamingSpeech', () => {
    vi.stubGlobal('Capacitor', undefined);
    const desktop = render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    expect(screen.queryByLabelText('voice.engine_label')).toBeNull();
    desktop.unmount();

    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: () => false,
    });
    render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    expect(screen.queryByLabelText('voice.engine_label')).toBeNull();
  });

  it('updates preference and prewarms new engine without auto-starting when switched while idle', async () => {
    render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    await waitFor(() => expect(bridges.platform.available).toHaveBeenCalled());
    expect(bridges.streaming.prewarm).not.toHaveBeenCalled();

    const select = screen.getByLabelText('voice.engine_label') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'builtin' } });

    await waitFor(() => {
      expect(VoiceInput.getVoiceRecognitionEngine()).toBe('builtin');
      expect(bridges.streaming.prewarm).toHaveBeenCalled();
      expect(bridges.streaming.available).toHaveBeenCalled();
    });
    expect(bridges.streaming.start).not.toHaveBeenCalled();
    expect(bridges.platform.start).not.toHaveBeenCalled();

    bridges.platform.available.mockClear();
    fireEvent.change(select, { target: { value: 'system' } });
    await waitFor(() => {
      expect(VoiceInput.getVoiceRecognitionEngine()).toBe('system');
      expect(bridges.platform.available).toHaveBeenCalled();
    });
    expect(bridges.streaming.start).not.toHaveBeenCalled();
    expect(bridges.platform.start).not.toHaveBeenCalled();
  });

  it('commits partial text, stops active session, and restarts on new engine while listening', async () => {
    VoiceInput.setVoiceRecognitionEngine('builtin');
    render(<VoiceOverlay open initialText="" onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);

    await waitFor(() => expect(bridges.streaming.start).toHaveBeenCalledTimes(1));
    bridges.streaming.listeners.partialResults?.({ matches: ['hello'], isFinal: false });
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.value).toBe('hello');

    const select = screen.getByLabelText('voice.engine_label') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'system' } });

    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(1));
    expect(bridges.streaming.stop).toHaveBeenCalledTimes(1);
    expect(VoiceInput.getVoiceRecognitionEngine()).toBe('system');

    bridges.platform.listeners.partialResults?.({ matches: ['world'], isFinal: true });
    expect(textarea.value).toBe('hello world');
  });

  it('guards against rapid double-switches while stop is in flight', async () => {
    VoiceInput.setVoiceRecognitionEngine('builtin');
    let releaseStop!: () => void;
    bridges.streaming.stop.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseStop = () => {
        bridges.streaming.listeners.listeningState?.({ status: 'stopped' });
        resolve();
      };
    }));

    render(<VoiceOverlay open initialText="" onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    await waitFor(() => expect(bridges.streaming.start).toHaveBeenCalledTimes(1));

    const select = screen.getByLabelText('voice.engine_label') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'system' } });
    fireEvent.change(select, { target: { value: 'builtin' } });

    releaseStop();

    await waitFor(() => expect(bridges.streaming.start).toHaveBeenCalledTimes(2));
    expect(bridges.platform.start).not.toHaveBeenCalled();
    expect(VoiceInput.getVoiceRecognitionEngine()).toBe('builtin');
  });

  it('displays the active runtime speech service badge while starting/listening, including browser-only and fallback transitions', async () => {
    // 1. Built-in offline model falls back to iOS Apple Speech when StreamingSpeech is unavailable
    VoiceInput.setVoiceRecognitionEngine('builtin');
    bridges.streaming.available.mockResolvedValueOnce({ available: false });
    const view = render(<VoiceOverlay open initialText="" onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);

    const badge = await screen.findByTestId('voice-overlay-service-badge');
    await waitFor(() => {
      expect(badge.textContent).toBe('voice.engine_apple (voice.service_fallback_tag)');
    });

    fireEvent.click(screen.getByLabelText('common.close'));
    await waitFor(() => {
      expect(VoiceInput.isListening()).toBe(false);
      expect(VoiceInput.getActiveVoiceService()).toBeNull();
    });
    view.unmount();

    // 2. Browser Web Speech API (engine selector is hidden) still displays active service badge
    vi.stubGlobal('Capacitor', undefined);
    class FakeWebSpeech {
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onstart: (() => void) | null = null;
      onaudiostart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        this.onstart?.();
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onend?.();
      }
    }
    vi.stubGlobal('SpeechRecognition', FakeWebSpeech);

    render(<VoiceOverlay open initialText="" onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    expect(screen.queryByLabelText('voice.engine_label')).toBeNull();
    const webBadge = await screen.findByTestId('voice-overlay-service-badge');
    await waitFor(() => {
      expect(webBadge.textContent).toBe('voice.engine_web');
    });
  });

  it('reactivates recording on short pointerDown->pointerUp->click after stopping system or builtin speech without aborting the prime', async () => {
    const pointerOn = (mic: HTMLElement, type: string, id: number, x = 90, y = 100) => {
      const eventName = ('on' + type.toLowerCase()) in mic ? type.toLowerCase() : type;
      const ev = new MouseEvent(eventName, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperty(ev, 'pointerId', { value: id });
      fireEvent(mic, ev);
    };

    // 1. Apple SpeechRecognition ('system'): auto-start -> tap stop -> pointerDown->pointerUp->click reactivates with zero destructive stop in between
    VoiceInput.setVoiceRecognitionEngine('system');
    const onSend = vi.fn(() => 'accepted' as const);
    const view = render(<VoiceOverlay open initialText="" onSend={onSend} onClose={vi.fn()} />);
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

    const mic = () => screen.getByLabelText('voice.voice_input');

    // Stop via short tap
    pointerOn(mic(), 'PointerDown', 1);
    pointerOn(mic(), 'PointerUp', 1);
    fireEvent.click(mic(), { detail: 1 });
    await waitFor(() => expect(bridges.platform.stop).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));

    // Reactivate via pointerDown -> lostpointercapture -> pointerUp -> click (<350ms)
    bridges.platform.stop.mockClear();
    pointerOn(mic(), 'PointerDown', 2);
    pointerOn(mic(), 'LostPointerCapture', 2);
    pointerOn(mic(), 'PointerUp', 2);
    fireEvent.click(mic(), { detail: 1 });

    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
    expect(bridges.platform.stop).not.toHaveBeenCalled();

    // 2. Natural listeningState: stopped -> tap mic reactivates
    bridges.platform.listeners.listeningState?.({ status: 'stopped' });
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
    bridges.platform.stop.mockClear();
    pointerOn(mic(), 'PointerDown', 3);
    pointerOn(mic(), 'PointerUp', 3);
    fireEvent.click(mic(), { detail: 1 });
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
    expect(bridges.platform.stop).not.toHaveBeenCalled();

    // 3. Error stop -> tap mic clears error and reactivates
    bridges.platform.listeners.recognitionError?.({ message: 'network_lost' });
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
    await waitFor(() => expect(document.querySelector('.voice-overlay-error')).not.toBeNull());
    bridges.platform.stop.mockClear();
    pointerOn(mic(), 'PointerDown', 4);
    pointerOn(mic(), 'PointerUp', 4);
    fireEvent.click(mic(), { detail: 1 });
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
    expect(document.querySelector('.voice-overlay-error')).toBeNull();

    // 4. Manual text edit stops session -> tap mic reactivates
    const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
    ta.value = 'typed edit';
    fireEvent.input(ta);
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
    bridges.platform.stop.mockClear();
    await VoiceInput.prewarm({ requestPermission: false });
    pointerOn(mic(), 'PointerDown', 5);
    pointerOn(mic(), 'PointerUp', 5);
    fireEvent.click(mic(), { detail: 1 });
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(5));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
    expect(bridges.platform.stop).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();

    // Double-tap with non-empty transcript still triggers Send and cancels any un-adopted prime
    pointerOn(mic(), 'PointerDown', 51);
    pointerOn(mic(), 'PointerUp', 51);
    fireEvent.click(mic(), { detail: 1 }); // stops recording with 'typed edit' in textarea
    await waitFor(() => expect(bridges.platform.stop).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
    pointerOn(mic(), 'PointerDown', 52);
    pointerOn(mic(), 'PointerUp', 52);
    fireEvent.click(mic(), { detail: 2 });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith('typed edit');

    view.unmount();
    await VoiceInput.stopListening({ abort: true });

    // 4b. Pro-enabled natural listeningState: stopped -> tap mic cancels background polish & reactivates cleanly
    const polishTranscript = vi.fn(async () => ({ text: 'polished text' }));
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech' || name === 'ImcodesPro',
      Plugins: { ImcodesPro: { polishTranscript } },
    });
    const proView = render(<VoiceOverlay open initialText="" onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(6));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
    bridges.platform.listeners.partialResults?.({ matches: ['raw pro speech'], isFinal: false });
    bridges.platform.listeners.listeningState?.({ status: 'stopped' });
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
    await new Promise((r) => setTimeout(r, 0));
    bridges.platform.stop.mockClear();
    pointerOn(mic(), 'PointerDown', 53);
    pointerOn(mic(), 'PointerUp', 53);
    fireEvent.click(mic(), { detail: 1 });
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(7));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
    expect(bridges.platform.stop).not.toHaveBeenCalled();
    proView.unmount();
    await VoiceInput.stopListening({ abort: true });

    // 5. Builtin StreamingSpeech (with startWithoutPrompt): hold-release stop -> short tap reactivates with zero start->stop->start cycle
    vi.useFakeTimers();
    try {
      VoiceInput.setVoiceRecognitionEngine('builtin');
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'startWithoutPrompt' }] }],
      });
      render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
      await VoiceInput.prewarm({ requestPermission: false });

      // Hold >= 350ms -> release stops session
      pointerOn(mic(), 'PointerDown', 6);
      await vi.advanceTimersByTimeAsync(350);
      await vi.advanceTimersByTimeAsync(0);
      expect(bridges.streaming.startWithoutPrompt).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(true);
      pointerOn(mic(), 'PointerUp', 6);
      await vi.advanceTimersByTimeAsync(0);
      expect(bridges.streaming.stop).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(false);

      // Tap reactivates seamlessly without cancelling prime
      bridges.streaming.stop.mockClear();
      pointerOn(mic(), 'PointerDown', 7);
      expect(bridges.streaming.startWithoutPrompt).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(20);
      pointerOn(mic(), 'PointerUp', 7);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridges.streaming.stop).not.toHaveBeenCalled();
      expect(bridges.streaming.startWithoutPrompt).toHaveBeenCalledTimes(2);
      expect(VoiceInput.isListening()).toBe(true);

      // Tap to stop, then orphaned pointerDown -> pointerUp without click cancels prime after timeout
      pointerOn(mic(), 'PointerDown', 8);
      await vi.advanceTimersByTimeAsync(20);
      pointerOn(mic(), 'PointerUp', 8);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(VoiceInput.isListening()).toBe(false);

      bridges.streaming.stop.mockClear();
      pointerOn(mic(), 'PointerDown', 9);
      expect(bridges.streaming.startWithoutPrompt).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(20);
      pointerOn(mic(), 'PointerUp', 9);
      expect(bridges.streaming.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(130);
      expect(bridges.streaming.stop).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips blocking pointerDown prime on @capgo system engine, releases StreamingSpeech session before system start/switch, surfaces recognitionError & unexpected stop without spurious error on intentional stop', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    VoiceInput.setVoiceRecognitionEngine('builtin');
    await VoiceInput.prewarm({ requestPermission: false });

    // Switching engine to 'system' calls StreamingSpeech.releaseAudioSession()
    bridges.streaming.releaseAudioSession.mockClear();
    VoiceInput.setVoiceRecognitionEngine('system');
    await waitFor(() => expect(bridges.streaming.releaseAudioSession).toHaveBeenCalledTimes(1));

    await VoiceInput.prewarm({ requestPermission: false });
    expect(VoiceInput.needsVoiceOverlayPointerDownGesturePrime()).toBe(false);

    const view = render(<VoiceOverlay open autoStartListening={false} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    const mic = () => screen.getByRole('button', { name: 'voice.voice_input' });
    const pointerOn = (el: Element, type: 'PointerDown' | 'PointerUp', pointerId: number) =>
      fireEvent(el, new MouseEvent(type.toLowerCase(), { bubbles: true, cancelable: true, button: 0, clientX: 100, clientY: 100 }) as unknown as Event);

    // 1. Tap on @capgo mic button MUST NOT start on pointerDown (skips blocking prime), and releases StreamingSpeech before platform.start
    bridges.streaming.releaseAudioSession.mockClear();
    pointerOn(mic(), 'PointerDown', 11);
    expect(bridges.platform.start).not.toHaveBeenCalled();
    pointerOn(mic(), 'PointerUp', 11);
    fireEvent.click(mic(), { detail: 1 });
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(1));
    expect(bridges.streaming.releaseAudioSession).toHaveBeenCalledTimes(1);
    const releaseOrder = bridges.streaming.releaseAudioSession.mock.invocationCallOrder[0]!;
    const startOrder = bridges.platform.start.mock.invocationCallOrder[0]!;
    expect(releaseOrder).toBeLessThan(startOrder);

    // 2. Async recognitionError after start() already resolved surfaces error in VoiceOverlay (not silent reset!) & deduplicates following stopped
    bridges.platform.listeners.recognitionError?.({ message: 'Recognizer crashed offline' });
    bridges.platform.listeners.listeningState?.({ status: 'stopped', reason: 'error' });
    await waitFor(() => expect(screen.getByText(/Recognizer crashed offline/)).toBeTruthy());

    // 3. Unexpected stopped AFTER capture started without recognitionError/reason and zero transcript (legacy unpatched shell) MUST surface error instead of silent idle reset
    fireEvent.click(mic(), { detail: 1 });
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
    bridges.platform.listeners.listeningState?.({ status: 'stopped' });
    await waitFor(() => expect(screen.getByText(/Speech recognition stopped unexpectedly/)).toBeTruthy());

    // 4. Clean natural completion with explicit reason ('final') & empty text resets cleanly without spurious error alert
    fireEvent.click(mic(), { detail: 1 });
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
    bridges.platform.listeners.listeningState?.({ status: 'stopped', reason: 'final' });
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
    expect(document.querySelector('.voice-overlay-error')).toBeNull();

    // 5. Intentional user stop on @capgo with no speech MUST NOT trigger a spurious error message
    bridges.platform.stop.mockClear();
    fireEvent.click(mic(), { detail: 1 });
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));
    fireEvent.click(mic(), { detail: 1 }); // user intentionally taps stop
    await waitFor(() => expect(bridges.platform.stop).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
    expect(document.querySelector('.voice-overlay-error')).toBeNull();
    view.unmount();
  });

  it('does not release StreamingSpeech audio session until active builtin capture stops/flushes, and forceRefresh prewarm never interrupts active system capture', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
    });
    VoiceInput.setVoiceRecognitionEngine('builtin');
    await VoiceInput.prewarm({ requestPermission: false });

    const callSequence: string[] = [];
    bridges.streaming.stop.mockImplementation(async () => {
      callSequence.push('streaming.stop');
      bridges.streaming.listeners.listeningState?.({ status: 'stopped' });
    });
    bridges.streaming.releaseAudioSession.mockImplementation(async (opts?: { onlyIfIdle?: boolean }) => {
      callSequence.push(`streaming.releaseAudioSession(${opts?.onlyIfIdle ? 'idle' : 'full'})`);
    });
    bridges.platform.start.mockImplementation(async () => {
      callSequence.push('platform.start');
      bridges.platform.listeners.listeningState?.({ status: 'started' });
    });

    const view = render(<VoiceOverlay open autoStartListening={true} onSend={vi.fn(() => 'accepted')} onClose={vi.fn()} />);
    await waitFor(() => expect(bridges.streaming.start).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(VoiceInput.isListening()).toBe(true));

    // Switch engine from active builtin -> system: StreamingSpeech must flush/stop BEFORE releaseAudioSession, and release BEFORE platform.start!
    callSequence.length = 0;
    const select = screen.getByLabelText('voice.engine_label') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'system' } });
    await waitFor(() => expect(bridges.platform.start).toHaveBeenCalledTimes(1));
    expect(callSequence).toEqual([
      'streaming.stop',
      'streaming.releaseAudioSession(full)',
      'platform.start',
    ]);

    // While @capgo ('system') is actively recording, SessionControls visibility/240s forceRefresh prewarm MUST NOT release audio session!
    bridges.streaming.releaseAudioSession.mockClear();
    await VoiceInput.prewarm({ requestPermission: false, forceRefresh: true });
    expect(bridges.streaming.releaseAudioSession).not.toHaveBeenCalled();
    expect(VoiceInput.isListening()).toBe(true);

    // Clean stop
    fireEvent.click(screen.getByRole('button', { name: 'voice.voice_input' }), { detail: 1 });
    await waitFor(() => expect(VoiceInput.isListening()).toBe(false));
    view.unmount();
  });

  it('aborts on rapid VoiceOverlay close/cancel cycles (including delayed and timed-out stop) and resumes cleanly on the next open', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      await VoiceInput.prewarm({ requestPermission: false });

      const onSend = vi.fn(() => 'accepted' as const);
      const onClose = vi.fn();
      const view = render(<VoiceOverlay open autoStartListening={true} onSend={onSend} onClose={onClose} />);

      for (let i = 0; i < 5; i += 1) {
        view.rerender(<VoiceOverlay open autoStartListening={true} onSend={onSend} onClose={onClose} />);
        await vi.advanceTimersByTimeAsync(0);
        // Simulate delayed/stuck native stop on last cycle (hits NATIVE_ABORT_DRAIN_MS timeout)
        if (i === 4) {
          bridges.streaming.stop.mockImplementationOnce(() => new Promise<void>(() => {}));
        } else {
          bridges.streaming.stop.mockImplementationOnce(async () => {
            await new Promise((r) => setTimeout(r, 20));
            bridges.streaming.listeners.listeningState?.({ status: 'stopped' });
          });
        }
        view.rerender(<VoiceOverlay open={false} autoStartListening={true} onSend={onSend} onClose={onClose} />);
        await vi.advanceTimersByTimeAsync(i === 4 ? VoiceInput.NATIVE_ABORT_DRAIN_MS + 10 : 30);
        expect(VoiceInput.isListening()).toBe(false);
      }

      // 6th open starts cleanly and delivers transcript for sending!
      bridges.streaming.start.mockClear();
      view.rerender(<VoiceOverlay open autoStartListening={true} onSend={onSend} onClose={onClose} />);
      await vi.advanceTimersByTimeAsync(0);
      expect(bridges.streaming.start).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(true);
      bridges.streaming.listeners.partialResults?.({ matches: ['弹窗连续取消后恢复正常'], isFinal: true });
      await vi.advanceTimersByTimeAsync(0);
      fireEvent.click(screen.getByRole('button', { name: 'voice.send' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).toHaveBeenCalledWith('弹窗连续取消后恢复正常');
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not arm double-tap send from an idle->start tap and ignores stray taps while handleSend is draining', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'startWithoutPrompt' }] }],
      });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      await VoiceInput.prewarm({ requestPermission: false });

      const onSend = vi.fn(() => 'accepted' as const);
      const onClose = vi.fn();
      const view = render(
        <VoiceOverlay open autoStartListening={false} initialText="draft text" onSend={onSend} onClose={onClose} />,
      );
      await vi.advanceTimersByTimeAsync(0);
      const mic = () => screen.getByRole('button', { name: 'voice.voice_input' });
      const pointerOn = (el: HTMLElement, type: 'PointerDown' | 'PointerUp', id: number) => {
        const eventName = ('on' + type.toLowerCase()) in el ? type.toLowerCase() : type;
        const ev = new MouseEvent(eventName, { bubbles: true, button: 0, clientX: 90, clientY: 100 });
        Object.defineProperty(ev, 'pointerId', { value: id });
        fireEvent(el, ev);
      };

      // Part A: IDLE -> START tap must NOT arm double-tap send for a rapid STOP tap (<375ms)
      pointerOn(mic(), 'PointerDown', 71);
      pointerOn(mic(), 'PointerUp', 71);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridges.streaming.startWithoutPrompt).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(true);

      await vi.advanceTimersByTimeAsync(50);
      pointerOn(mic(), 'PointerDown', 72);
      pointerOn(mic(), 'PointerUp', 72);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridges.streaming.stop).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(false);
      expect(onSend).not.toHaveBeenCalled();

      // Follow-up tap within 375ms after the stopping tap triggers send & cancels un-adopted prime
      await vi.advanceTimersByTimeAsync(50);
      pointerOn(mic(), 'PointerDown', 73);
      pointerOn(mic(), 'PointerUp', 73);
      fireEvent.click(mic(), { detail: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith('draft text');
      expect(bridges.streaming.startWithoutPrompt).toHaveBeenCalledTimes(2);
      expect(bridges.streaming.stop).toHaveBeenCalledTimes(2);
      expect(VoiceInput.isListening()).toBe(false);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores stray taps while handleSend is draining and does not send on whitespace or >375ms taps', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'startWithoutPrompt' }] }],
      });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      await VoiceInput.prewarm({ requestPermission: false });

      const onSend = vi.fn(() => 'accepted' as const);
      const onClose = vi.fn();
      const mic = () => screen.getByRole('button', { name: 'voice.voice_input' });
      const pointerOn = (el: HTMLElement, type: 'PointerDown' | 'PointerUp', id: number) => {
        const eventName = ('on' + type.toLowerCase()) in el ? type.toLowerCase() : type;
        const ev = new MouseEvent(eventName, { bubbles: true, button: 0, clientX: 90, clientY: 100 });
        Object.defineProperty(ev, 'pointerId', { value: id });
        fireEvent(el, ev);
      };

      // Stray mic tap during an in-flight handleSend() drain must NOT abort onSend or restart listening
      let releaseStop!: () => void;
      bridges.streaming.stop.mockImplementationOnce(() => new Promise<void>((resolve) => {
        releaseStop = () => {
          bridges.streaming.listeners.listeningState?.({ status: 'stopped' });
          resolve();
        };
      }));

      const view2 = render(
        <VoiceOverlay open={false} autoStartListening={true} initialText="pending send" onSend={onSend} onClose={onClose} />,
      );
      view2.rerender(
        <VoiceOverlay open autoStartListening={true} initialText="pending send" onSend={onSend} onClose={onClose} />,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(bridges.streaming.start).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(true);

      // Tap 1 stops active session (pending flush in flight), Tap 2 within 375ms enters handleSend()
      pointerOn(mic(), 'PointerDown', 74);
      pointerOn(mic(), 'PointerUp', 74);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(50);
      pointerOn(mic(), 'PointerDown', 75);
      pointerOn(mic(), 'PointerUp', 75);
      fireEvent.click(mic(), { detail: 2 });
      await vi.advanceTimersByTimeAsync(0);

      // Stray Tap 3 while commitAndStop(true) is still awaiting stop
      bridges.streaming.startWithoutPrompt.mockClear();
      pointerOn(mic(), 'PointerDown', 76);
      pointerOn(mic(), 'PointerUp', 76);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridges.streaming.start).toHaveBeenCalledTimes(1);
      expect(bridges.streaming.startWithoutPrompt).not.toHaveBeenCalled();

      releaseStop();
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith('pending send');
      expect(bridges.streaming.start).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(false);
      view2.unmount();

      // Whitespace-only text & >375ms slow taps do NOT trigger onSend
      bridges.streaming.start.mockClear();
      bridges.streaming.stop.mockClear();
      onSend.mockClear();
      const view3 = render(
        <VoiceOverlay open autoStartListening={true} initialText="   " onSend={onSend} onClose={onClose} />,
      );
      await vi.advanceTimersByTimeAsync(0);
      pointerOn(mic(), 'PointerDown', 77);
      pointerOn(mic(), 'PointerUp', 77);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(50);
      pointerOn(mic(), 'PointerDown', 78);
      pointerOn(mic(), 'PointerUp', 78);
      fireEvent.click(mic(), { detail: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).not.toHaveBeenCalled();
      expect(VoiceInput.isListening()).toBe(true);
      view3.unmount();

      bridges.streaming.start.mockClear();
      bridges.streaming.stop.mockClear();
      onSend.mockClear();
      const view4 = render(
        <VoiceOverlay open={false} autoStartListening={true} initialText="slow tap text" onSend={onSend} onClose={onClose} />,
      );
      view4.rerender(
        <VoiceOverlay open autoStartListening={true} initialText="slow tap text" onSend={onSend} onClose={onClose} />,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect((document.querySelector('textarea') as HTMLTextAreaElement | null)?.value).toBe('slow tap text');
      pointerOn(mic(), 'PointerDown', 79);
      pointerOn(mic(), 'PointerUp', 79);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(450);
      pointerOn(mic(), 'PointerDown', 80);
      pointerOn(mic(), 'PointerUp', 80);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).not.toHaveBeenCalled();
      expect(VoiceInput.isListening()).toBe(true);
      view4.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('scopes send-pending ownership to openSeq so close/reopen unblocks new capture and late old drain cannot clear new send owner', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'startWithoutPrompt' }] }],
      });
      VoiceInput.setVoiceRecognitionEngine('builtin');
      await VoiceInput.prewarm({ requestPermission: false });

      const onSend = vi.fn(() => 'accepted' as const);
      const onClose = vi.fn();
      const mic = () => screen.getByRole('button', { name: 'voice.voice_input' });
      const pointerOn = (el: HTMLElement, type: 'PointerDown' | 'PointerUp', id: number) => {
        const eventName = ('on' + type.toLowerCase()) in el ? type.toLowerCase() : type;
        const ev = new MouseEvent(eventName, { bubbles: true, button: 0, clientX: 90, clientY: 100 });
        Object.defineProperty(ev, 'pointerId', { value: id });
        fireEvent(el, ev);
      };

      let releaseOldStop!: () => void;
      bridges.streaming.stop.mockImplementationOnce(() => new Promise<void>((resolve) => {
        releaseOldStop = () => {
          bridges.streaming.listeners.listeningState?.({ status: 'stopped' });
          resolve();
        };
      }));

      // Same VoiceOverlay instance kept mounted across open=true -> open=false -> open=true (mirrors SessionControls)
      const view = render(
        <VoiceOverlay open={false} autoStartListening={true} initialText="old deferred text" onSend={onSend} onClose={onClose} />,
      );
      view.rerender(
        <VoiceOverlay open autoStartListening={true} initialText="old deferred text" onSend={onSend} onClose={onClose} />,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(bridges.streaming.start).toHaveBeenCalledTimes(1);
      expect(VoiceInput.isListening()).toBe(true);

      // Double-tap enters handleSend() on old open and awaits releaseOldStop
      pointerOn(mic(), 'PointerDown', 91);
      pointerOn(mic(), 'PointerUp', 91);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(50);
      pointerOn(mic(), 'PointerDown', 92);
      pointerOn(mic(), 'PointerUp', 92);
      fireEvent.click(mic(), { detail: 2 });
      await vi.advanceTimersByTimeAsync(0);

      // Close & reopen BEFORE releaseOldStop resolves
      view.rerender(
        <VoiceOverlay open={false} autoStartListening={false} initialText="" onSend={onSend} onClose={onClose} />,
      );
      await vi.advanceTimersByTimeAsync(0);
      view.rerender(
        <VoiceOverlay open autoStartListening={false} initialText="reopened text" onSend={onSend} onClose={onClose} />,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect((document.querySelector('textarea') as HTMLTextAreaElement | null)?.value).toBe('reopened text');

      // Clicking mic on reopened overlay starts immediately even while releaseOldStop is still pending
      bridges.streaming.startWithoutPrompt.mockClear();
      bridges.streaming.start.mockClear();
      pointerOn(mic(), 'PointerDown', 93);
      pointerOn(mic(), 'PointerUp', 93);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(VoiceInput.isListening()).toBe(true);

      // Start a new deferred handleSend() in the reopened overlay while releaseOldStop is STILL pending
      let releaseNewStop!: () => void;
      bridges.streaming.stop.mockImplementationOnce(() => new Promise<void>((resolve) => {
        releaseNewStop = () => {
          bridges.streaming.listeners.listeningState?.({ status: 'stopped' });
          resolve();
        };
      }));
      pointerOn(mic(), 'PointerDown', 94);
      pointerOn(mic(), 'PointerUp', 94);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(50);
      pointerOn(mic(), 'PointerDown', 95);
      pointerOn(mic(), 'PointerUp', 95);
      fireEvent.click(mic(), { detail: 2 });
      await vi.advanceTimersByTimeAsync(0);

      // Late resolution of old drain must NOT trigger old onSend AND must NOT clear the new send owner lock
      releaseOldStop();
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).not.toHaveBeenCalled();

      // Stray tap while releaseNewStop is still pending must still be blocked by new send owner
      bridges.streaming.startWithoutPrompt.mockClear();
      bridges.streaming.start.mockClear();
      pointerOn(mic(), 'PointerDown', 96);
      pointerOn(mic(), 'PointerUp', 96);
      fireEvent.click(mic(), { detail: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridges.streaming.startWithoutPrompt).not.toHaveBeenCalled();
      expect(bridges.streaming.start).not.toHaveBeenCalled();
      expect(VoiceInput.isListening()).toBe(false);

      // Resolving new stop completes reopened send cleanly
      releaseNewStop();
      await vi.advanceTimersByTimeAsync(0);
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith('reopened text');
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
