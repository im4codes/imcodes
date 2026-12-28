/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import enLocale from '../src/i18n/locales/en.json';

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

const speechApi = vi.hoisted(() => ({
  available: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  addListener: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({ registerPlugin: vi.fn(() => streamingApi) }));
vi.mock('@capgo/capacitor-speech-recognition', () => ({ SpeechRecognition: speechApi }));
vi.mock('../src/screen-awake.js', () => ({ holdScreenAwake: () => () => {} }));

function lookupEnKey(key: string, opts?: Record<string, unknown>): string {
  const parts = key.split('.');
  let cur: unknown = enLocale;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p];
    } else {
      return key;
    }
  }
  if (typeof cur !== 'string') return key;
  return cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts?.[k] ?? `{{${k}}}`));
}

const stableT = (key: string, opts?: Record<string, unknown>) => lookupEnKey(key, opts);
const stableUseTranslation = { t: stableT, i18n: { language: 'en', resolvedLanguage: 'en' } };

vi.mock('react-i18next', () => ({
  useTranslation: () => stableUseTranslation,
}));

vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: false,
    rawValue: false,
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    save: vi.fn(),
    set: vi.fn(),
    reload: vi.fn(),
  }),
}));

import * as VoiceInput from '../src/components/VoiceInput.js';
import { GlobalInlineVoiceController } from '../src/components/GlobalInlineVoiceController.js';

function fireFocusIn(el: Element): void {
  act(() => {
    el.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
  });
}

function setMockRect(el: Element, rect: Partial<DOMRect>): void {
  const width = rect.width ?? 0;
  const height = rect.height ?? 0;
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      x: rect.left ?? 0,
      y: rect.top ?? 0,
      top: rect.top ?? 0,
      left: rect.left ?? 0,
      width,
      height,
      right: (rect.left ?? 0) + width,
      bottom: (rect.top ?? 0) + height,
      toJSON: () => ({}),
    }),
  });
}

describe('GlobalInlineVoiceController native Capacitor StreamingSpeech lifecycle', () => {
  let listeners: Record<string, (data: any) => void>;

  beforeEach(async () => {
    listeners = {};
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'startWithoutPrompt' }] }],
    });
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
    await VoiceInput.prewarm({ requestPermission: false });
  });

  afterEach(async () => {
    await VoiceInput.stopListening({ abort: true });
    VoiceInput.cancelVoiceGesturePrime();
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps prewarmed native StreamingSpeech alive across pointerdown -> pointerup/click and streams opening + partial results', async () => {
    render(
      <div>
        <input data-testid="inp" type="text" defaultValue="" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const inp = screen.getByTestId('inp') as HTMLInputElement;
    setMockRect(inp, { top: 100, left: 40, width: 260, height: 36 });
    fireFocusIn(inp);
    const btn = await screen.findByTestId('global-inline-voice-btn');

    // Authorized prewarm -> pointerdown adopts same-stack capture without calling stop.
    btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    expect(streamingApi.startWithoutPrompt).toHaveBeenCalledTimes(1);
    expect(streamingApi.stop).toHaveBeenCalledTimes(0);

    // Early opening words emitted before click are buffered cleanly.
    act(() => {
      listeners.partialResults?.({ matches: ['开场'], isFinal: false });
    });
    expect(inp.value).toBe('');

    // Simulate realistic 45ms tap before pointerup/click.
    await new Promise((r) => setTimeout(r, 45));
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    fireEvent.click(btn);

    await waitFor(() => {
      expect(inp.value).toBe('开场');
    });
    expect(streamingApi.startWithoutPrompt).toHaveBeenCalledTimes(1);
    expect(streamingApi.stop).toHaveBeenCalledTimes(0);
    expect(streamingApi.start).toHaveBeenCalledTimes(0);
    expect(VoiceInput.hasActiveVoiceSession()).toBe(true);

    // Subsequent partial results continue streaming into the input.
    act(() => {
      listeners.partialResults?.({ matches: ['开场继续'], isFinal: false });
    });
    expect(inp.value).toBe('开场继续');
  });
});
