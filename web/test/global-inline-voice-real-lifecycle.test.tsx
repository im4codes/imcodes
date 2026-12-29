/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import enLocale from '../src/i18n/locales/en.json';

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

// Uses the REAL VoiceInput module with only the underlying browser SpeechRecognition stubbed.
import * as VoiceInput from '../src/components/VoiceInput.js';
import { GlobalInlineVoiceController } from '../src/components/GlobalInlineVoiceController.js';

interface FakeRecognizer {
  onstart: (() => void) | null;
  onaudiostart: (() => void) | null;
  onresult: ((ev: { results: Array<Array<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
}

function browser(opts: { autoStart?: boolean } = {}): FakeRecognizer[] {
  const autoStart = opts.autoStart ?? true;
  const instances: FakeRecognizer[] = [];
  class Recognizer implements FakeRecognizer {
    onstart: (() => void) | null = null;
    onaudiostart: (() => void) | null = null;
    onresult: FakeRecognizer['onresult'] = null;
    onend: (() => void) | null = null;
    onerror: FakeRecognizer['onerror'] = null;
    start = vi.fn(() => {
      if (autoStart) this.onaudiostart?.();
    });
    stop = vi.fn();
    abort = vi.fn();
    constructor() {
      instances.push(this);
    }
  }
  vi.stubGlobal('Capacitor', { isNativePlatform: () => false });
  vi.stubGlobal('SpeechRecognition', Recognizer);
  return instances;
}

function emitFinal(rec: FakeRecognizer, text: string): void {
  const item = Object.assign([{ transcript: text }], { isFinal: true });
  rec.onresult?.({ results: [item] });
}

function fireFocusIn(el: Element): void {
  act(() => {
    el.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
  });
}

function fireFocusOut(el: Element, relatedTarget: EventTarget | null = null): void {
  act(() => {
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true, relatedTarget }));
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

describe('GlobalInlineVoiceController real VoiceInput lifecycle', () => {
  beforeEach(() => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(async () => {
    await VoiceInput.stopListening({ abort: true });
    VoiceInput.cancelVoiceGesturePrime();
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('never steals or aborts an external session that takes over after pointerdown prime', async () => {
    const instances = browser({ autoStart: true });
    render(
      <div>
        <input data-testid="inp" type="text" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const inp = screen.getByTestId('inp') as HTMLInputElement;
    setMockRect(inp, { top: 100, left: 40, width: 260, height: 36 });
    fireFocusIn(inp);
    const btn = await screen.findByTestId('global-inline-voice-btn');

    // Step 1: inline button pointerdown primes and synchronously adopts its own session.
    btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    expect(instances).toHaveLength(1);

    // Step 2: external caller starts a session before click, retiring inline ownership.
    const extResults = vi.fn();
    await expect(VoiceInput.startListening(extResults)).resolves.toBe(true);
    const countAfterExternal = instances.length;
    const extRec = instances[countAfterExternal - 1];
    expect(VoiceInput.isListening()).toBe(true);

    // Step 3: pointerup + click on inline button must NOT abort or steal external session.
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    fireEvent.click(btn);
    await act(async () => { await Promise.resolve(); });

    expect(extRec.abort).toHaveBeenCalledTimes(0);
    expect(instances).toHaveLength(countAfterExternal);

    emitFinal(extRec, 'external words');
    expect(extResults).toHaveBeenCalledWith('external words', true);
    expect(inp.value).toBe('');

    // Blurring the inline input must also NOT stop the external session.
    fireFocusOut(inp);
    expect(extRec.stop).toHaveBeenCalledTimes(0);
  });

  it('invalidates unconfirmed inline ownership when an external caller replaces it (autoStart: false)', async () => {
    const instances = browser({ autoStart: false });
    render(
      <div>
        <input data-testid="inp" type="text" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const inp = screen.getByTestId('inp') as HTMLInputElement;
    setMockRect(inp, { top: 100, left: 40, width: 260, height: 36 });
    fireFocusIn(inp);
    const btn = await screen.findByTestId('global-inline-voice-btn');

    // Step 1: inline presses and clicks; first recognizer has NOT fired onstart/onaudiostart yet.
    btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    fireEvent.click(btn);
    await waitFor(() => expect(instances).toHaveLength(1));
    const inlineRec = instances[0];
    expect(VoiceInput.isListening()).toBe(false);

    // Step 2: external caller starts a fresh session, retiring the unconfirmed inline owner.
    const extResults = vi.fn();
    await expect(VoiceInput.startListening(extResults)).resolves.toBe(true);
    const extRec = instances[instances.length - 1];
    expect(extRec).not.toBe(inlineRec);
    act(() => {
      extRec.onstart?.();
    });
    expect(VoiceInput.isListening()).toBe(true);

    // Step 3: blurring the inline input must NOT call stop() on the external recognizer.
    fireFocusOut(inp);
    expect(extRec.stop).toHaveBeenCalledTimes(0);
    expect(extRec.abort).toHaveBeenCalledTimes(0);
  });

  it('releases an un-adopted pointerdown prime when the input scrolls out of view before pointerup', async () => {
    const instances = browser({ autoStart: true });
    render(
      <div>
        <input data-testid="inp" type="text" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const inp = screen.getByTestId('inp');
    setMockRect(inp, { top: 100, left: 40, width: 260, height: 36 });
    fireFocusIn(inp);
    const btn = await screen.findByTestId('global-inline-voice-btn');

    btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    expect(instances).toHaveLength(1);
    expect(VoiceInput.hasActiveVoiceSession()).toBe(true);

    // Scroll target out of viewport while keeping focus so anchor hides & button unmounts.
    setMockRect(inp, { top: -200, left: 40, width: 260, height: 36 });
    fireEvent.scroll(document);
    await waitFor(() => {
      expect(screen.queryByTestId('global-inline-voice-anchor')).toBeNull();
    });

    // No click and no blur occur; mic must already be released (and stays released after window pointerup).
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    expect(VoiceInput.hasActiveVoiceSession()).toBe(false);
    expect(instances[0].abort).toHaveBeenCalledTimes(1);
  });

  it('completes normal pointerdown tap with a single recognizer, preserves opening words, and drains trailing finals on stop', async () => {
    const instances = browser({ autoStart: true });
    render(
      <div>
        <input data-testid="inp" type="text" defaultValue="AB" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const inp = screen.getByTestId('inp') as HTMLInputElement;
    const changes: string[] = [];
    inp.addEventListener('change', () => changes.push(inp.value));
    setMockRect(inp, { top: 100, left: 40, width: 260, height: 36 });
    inp.setSelectionRange(1, 1);
    fireFocusIn(inp);
    const btn = await screen.findByTestId('global-inline-voice-btn');

    // Normal tap: opening words arrive BETWEEN pointerdown and click!
    btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    expect(instances).toHaveLength(1);
    const rec = instances[0];
    act(() => {
      emitFinal(rec, '开场');
    });
    // Buffered until click confirms (not written early in case gesture cancels).
    expect(inp.value).toBe('AB');

    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    fireEvent.click(btn);
    await waitFor(() => expect(inp.value).toBe('A开场B'));

    // Single recognizer reused with zero aborts!
    expect(instances).toHaveLength(1);
    expect(rec.abort).toHaveBeenCalledTimes(0);
    expect(VoiceInput.isListening()).toBe(true);

    act(() => {
      rec.onresult?.({ results: [Object.assign([{ transcript: '开场你好' }], { isFinal: false })] });
    });
    expect(inp.value).toBe('A开场你好B');

    // Click Stop -> trailing final arrives before onend settles drain.
    fireEvent.click(btn);
    expect(rec.stop).toHaveBeenCalledTimes(1);
    act(() => {
      emitFinal(rec, '开场你好世界');
    });
    expect(inp.value).toBe('A开场你好世界B');

    await act(async () => {
      rec.onend?.();
      await Promise.resolve();
    });
    // One change per distinct final value (opening final flushed on click + trailing final on drain), no duplicate on onend.
    expect(changes).toEqual(['A开场B', 'A开场你好世界B']);
    expect(VoiceInput.hasActiveVoiceSession()).toBe(false);
  });

  it('flushes buffered opening utterance once and stays idle when Web recognition ends naturally before click', async () => {
    const instances = browser({ autoStart: true });
    render(
      <div>
        <input data-testid="inp" type="text" defaultValue="AB" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const inp = screen.getByTestId('inp') as HTMLInputElement;
    const changes: string[] = [];
    inp.addEventListener('change', () => changes.push(inp.value));
    setMockRect(inp, { top: 100, left: 40, width: 260, height: 36 });
    inp.setSelectionRange(1, 1);
    fireFocusIn(inp);
    const btn = await screen.findByTestId('global-inline-voice-btn');

    btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    expect(instances).toHaveLength(1);
    const rec = instances[0];
    act(() => {
      emitFinal(rec, '开场');
      rec.onend?.();
    });
    expect(inp.value).toBe('AB');
    expect(VoiceInput.hasActiveVoiceSession()).toBe(false);

    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    fireEvent.click(btn);
    await act(async () => { await Promise.resolve(); });

    expect(instances).toHaveLength(1);
    expect(inp.value).toBe('A开场B');
    expect(changes).toEqual(['A开场B']);
    expect(VoiceInput.hasActiveVoiceSession()).toBe(false);
    expect(rec.stop).toHaveBeenCalledTimes(0);
  });

  it('discards naturally ended buffered utterance without calling global stop if an external session starts before click', async () => {
    const instances = browser({ autoStart: true });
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

    btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    act(() => {
      emitFinal(instances[0], '开场');
      instances[0].onend?.();
    });

    const extResults = vi.fn();
    await expect(VoiceInput.startListening(extResults)).resolves.toBe(true);
    const extRec = instances[instances.length - 1];

    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    fireEvent.click(btn);
    await act(async () => { await Promise.resolve(); });

    expect(inp.value).toBe('');
    expect(extRec.stop).toHaveBeenCalledTimes(0);
    expect(extRec.abort).toHaveBeenCalledTimes(0);
    expect(VoiceInput.isListening()).toBe(true);

    // Also verify blur does not touch the external session.
    fireFocusOut(inp);
    expect(extRec.stop).toHaveBeenCalledTimes(0);
  });
});
