/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

const bridges = vi.hoisted(() => {
  const make = () => ({
    available: vi.fn(),
    checkPermissions: vi.fn(),
    requestPermissions: vi.fn(),
    prewarm: vi.fn(),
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
  useTranslation: () => ({ t: (key: string) => key }),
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
});
