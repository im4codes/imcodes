/** @vitest-environment jsdom */
import { useState } from 'preact/hooks';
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

const mockVoice = vi.hoisted(() => ({
  available: true,
  activeSession: false,
  needsPrime: false,
  primeResult: true,
  startCalls: [] as Array<{
    onResult: (text: string, isFinal: boolean) => void;
    onListeningChange?: (listening: boolean) => void;
    onError?: (err: string) => void;
    options?: Record<string, unknown>;
  }>,
  stopCalls: [] as Array<{ abort?: boolean } | undefined>,
  primeCalls: [] as Array<Record<string, unknown> | undefined>,
  cancelPrimeCalls: 0,
  nextStartReturn: true,
}));

vi.mock('../src/components/VoiceInput.js', () => ({
  isAvailable: () => mockVoice.available,
  hasActiveVoiceSession: () => mockVoice.activeSession,
  isListening: () => mockVoice.activeSession,
  needsPointerDownGesturePrime: () => mockVoice.needsPrime,
  primeVoiceGesture: (opts?: Record<string, unknown>) => {
    mockVoice.primeCalls.push(opts);
    if (mockVoice.primeResult) {
      mockVoice.activeSession = true;
    }
    return mockVoice.primeResult;
  },
  cancelVoiceGesturePrime: () => {
    mockVoice.cancelPrimeCalls += 1;
    mockVoice.activeSession = false;
  },
  isVoicePermissionErrorText: (raw: string | null | undefined) =>
    typeof raw === 'string' && /permission|notallowed|speech.*denied/i.test(raw),
  startListening: async (
    onResult: (text: string, isFinal: boolean) => void,
    onListeningChange?: (listening: boolean) => void,
    onError?: (err: string) => void,
    options?: Record<string, unknown>,
  ) => {
    mockVoice.startCalls.push({ onResult, onListeningChange, onError, options });
    if (options?.rejectIfBusy && mockVoice.activeSession) {
      (options.onBusy as (() => void) | undefined)?.();
      return false;
    }
    if (!mockVoice.nextStartReturn) return false;
    mockVoice.activeSession = true;
    onListeningChange?.(true);
    return true;
  },
  stopListening: async (opts?: { abort?: boolean }) => {
    mockVoice.stopCalls.push(opts);
    const last = mockVoice.startCalls[mockVoice.startCalls.length - 1];
    mockVoice.activeSession = false;
    last?.onListeningChange?.(false);
  },
}));

const mockPrefState = vi.hoisted(() => ({
  autoDictate: false,
  loaded: true,
}));

vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: mockPrefState.autoDictate,
    rawValue: mockPrefState.autoDictate,
    loaded: mockPrefState.loaded,
    loading: false,
    stale: false,
    error: null,
    save: vi.fn(),
    set: vi.fn(),
    reload: vi.fn(),
  }),
}));

import {
  applyInlineVoiceTextToControl,
  captureInlineVoiceSnapshot,
  isEligibleGlobalInlineVoiceTarget,
} from '../src/util/inline-voice-target.js';
import { GlobalInlineVoiceController } from '../src/components/GlobalInlineVoiceController.js';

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
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      x: rect.left ?? 0,
      y: rect.top ?? 0,
      top: rect.top ?? 0,
      left: rect.left ?? 0,
      width: rect.width ?? 0,
      height: rect.height ?? 0,
      right: (rect.left ?? 0) + (rect.width ?? 0),
      bottom: (rect.top ?? 0) + (rect.height ?? 0),
      toJSON: () => ({}),
    }),
  });
}

describe('inline-voice-target helpers', () => {
  afterEach(() => {
    cleanup();
  });

  it('filters eligible editable controls and excludes non-text inputs and reserved containers', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const ta = document.createElement('textarea');
    const textDefault = document.createElement('input');
    const textExplicit = document.createElement('input');
    textExplicit.type = 'text';
    const search = document.createElement('input');
    search.type = 'search';
    const disabled = document.createElement('input');
    disabled.disabled = true;
    const readOnly = document.createElement('textarea');
    readOnly.readOnly = true;
    const detached = document.createElement('textarea');

    host.append(ta, textDefault, textExplicit, search, disabled, readOnly);

    expect(isEligibleGlobalInlineVoiceTarget(ta)).toBe(true);
    expect(isEligibleGlobalInlineVoiceTarget(textDefault)).toBe(true);
    expect(isEligibleGlobalInlineVoiceTarget(textExplicit)).toBe(true);
    expect(isEligibleGlobalInlineVoiceTarget(search)).toBe(true);
    expect(isEligibleGlobalInlineVoiceTarget(disabled)).toBe(false);
    expect(isEligibleGlobalInlineVoiceTarget(readOnly)).toBe(false);
    expect(isEligibleGlobalInlineVoiceTarget(detached)).toBe(false);
    expect(isEligibleGlobalInlineVoiceTarget(null)).toBe(false);

    const rejectedTypes = [
      'password', 'number', 'email', 'url', 'tel', 'date', 'datetime-local',
      'month', 'week', 'time', 'color', 'checkbox', 'radio', 'file',
      'hidden', 'range', 'submit', 'button', 'reset', 'image',
    ];
    for (const type of rejectedTypes) {
      const inp = document.createElement('input');
      inp.setAttribute('type', type);
      host.appendChild(inp);
      expect(isEligibleGlobalInlineVoiceTarget(inp), `input[type=${type}]`).toBe(false);
    }

    const excludedSelectors = [
      { cls: 'controls-wrapper' },
      { cls: 'subcard-input-area' },
      { cls: 'voice-overlay' },
      { cls: 'xterm' },
      { attr: ['data-inline-voice-ignore', 'true'] as const },
    ];
    for (const ex of excludedSelectors) {
      const wrap = document.createElement('div');
      if ('cls' in ex && ex.cls) wrap.className = ex.cls;
      if ('attr' in ex && ex.attr) wrap.setAttribute(ex.attr[0], ex.attr[1]);
      const inner = document.createElement('textarea');
      wrap.appendChild(inner);
      host.appendChild(wrap);
      expect(isEligibleGlobalInlineVoiceTarget(inner)).toBe(false);
    }

    host.remove();
  });

  it('inserts at caret and merges both cumulative and multi-segment final transcripts without loss or duplication', () => {
    const input = document.createElement('input');
    input.value = 'AB';
    input.setSelectionRange(1, 1);
    document.body.appendChild(input);

    let snap = captureInlineVoiceSnapshot(input);
    const events: string[] = [];
    input.addEventListener('input', () => events.push('input'));
    input.addEventListener('change', () => events.push('change'));

    // First interim -> committed stays empty.
    let res = applyInlineVoiceTextToControl(input, snap, '你好', { isFinal: false });
    expect(input.value).toBe('A你好B');
    expect(input.selectionStart).toBe(3);

    // Cumulative final.
    res = applyInlineVoiceTextToControl(input, snap, '你好世界', { isFinal: true });
    snap = { ...snap, committed: res.nextCommitted };
    expect(input.value).toBe('A你好世界B');
    expect(snap.committed).toBe('你好世界');

    // Cumulative next partial must not duplicate committed prefix.
    res = applyInlineVoiceTextToControl(input, snap, '你好世界！', { isFinal: false });
    expect(input.value).toBe('A你好世界！B');

    // Non-cumulative per-segment final appends cleanly.
    res = applyInlineVoiceTextToControl(input, snap, '第二句', { isFinal: true, dispatchChange: true });
    snap = { ...snap, committed: res.nextCommitted };
    expect(input.value).toBe('A你好世界第二句B');
    expect(events).toContain('input');
    expect(events).toContain('change');

    input.remove();
  });
});

describe('GlobalInlineVoiceController', () => {
  beforeEach(() => {
    mockVoice.available = true;
    mockVoice.activeSession = false;
    mockVoice.needsPrime = false;
    mockVoice.primeResult = true;
    mockVoice.startCalls = [];
    mockVoice.stopCalls = [];
    mockVoice.primeCalls = [];
    mockVoice.cancelPrimeCalls = 0;
    mockVoice.nextStartReturn = true;
    mockPrefState.autoDictate = false;
    mockPrefState.loaded = true;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders zero DOM when idle and anchors cleanly inside focused input and textarea', async () => {
    const { container } = render(
      <div>
        <input data-testid="single" type="text" />
        <textarea data-testid="multi" />
        <GlobalInlineVoiceController />
      </div>,
    );

    expect(screen.queryByTestId('global-inline-voice-anchor')).toBeNull();
    expect(container.querySelector('[data-global-inline-voice="true"]')).toBeNull();

    const single = screen.getByTestId('single');
    setMockRect(single, { top: 100, left: 50, width: 240, height: 40 });
    fireFocusIn(single);
    const singleAnchor = await screen.findByTestId('global-inline-voice-anchor');
    expect(singleAnchor.style.top).toBe('106px'); // 100 + (40 - 28) / 2
    expect(singleAnchor.style.left).toBe('258px'); // 290 - 28 - 4

    const multi = screen.getByTestId('multi');
    setMockRect(multi, { top: 200, left: 50, width: 320, height: 120 });
    fireFocusIn(multi);
    await waitFor(() => {
      const a = screen.getByTestId('global-inline-voice-anchor');
      expect(a.style.top).toBe('286px'); // 320 - 28 - 6
      expect(a.style.left).toBe('336px'); // 370 - 28 - 6
    });

    // Off-screen target hides the floating button.
    setMockRect(multi, { top: -200, left: 50, width: 320, height: 120 });
    fireEvent.scroll(document);
    await waitFor(() => {
      expect(screen.queryByTestId('global-inline-voice-anchor')).toBeNull();
    });

    // Too-small target hides the floating button.
    setMockRect(multi, { top: 200, left: 50, width: 30, height: 18 });
    fireEvent.resize(window);
    await waitFor(() => {
      expect(screen.queryByTestId('global-inline-voice-anchor')).toBeNull();
    });

    // Voice overlay presence hides the floating button.
    setMockRect(multi, { top: 200, left: 50, width: 320, height: 120 });
    const overlay = document.createElement('div');
    overlay.className = 'voice-overlay';
    document.body.appendChild(overlay);
    fireFocusIn(multi);
    expect(screen.queryByTestId('global-inline-voice-anchor')).toBeNull();
    overlay.remove();
  });

  it('drives Preact controlled textarea state, preserves focus on pointerdown, and supports iOS gesture prime', async () => {
    function ControlledForm() {
      const [val, setVal] = useState('hi ');
      return (
        <form data-testid="form">
          <textarea
            data-testid="ta"
            value={val}
            onInput={(e) => setVal((e.currentTarget as HTMLTextAreaElement).value)}
          />
          <div data-testid="mirror">{val}</div>
          <GlobalInlineVoiceController />
        </form>
      );
    }

    mockVoice.needsPrime = true;
    render(<ControlledForm />);

    const ta = screen.getByTestId('ta') as HTMLTextAreaElement;
    setMockRect(ta, { top: 80, left: 40, width: 300, height: 100 });
    ta.setSelectionRange(3, 3);
    fireFocusIn(ta);

    const btn = await screen.findByTestId('global-inline-voice-btn');
    const pd = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    btn.dispatchEvent(pd);
    expect(pd.defaultPrevented).toBe(true);
    expect(mockVoice.primeCalls).toHaveLength(1);
    expect(mockVoice.primeCalls[0]).toEqual({ deferAudioPause: false, projectKey: null });

    const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    btn.dispatchEvent(md);
    expect(md.defaultPrevented).toBe(true);

    fireEvent.click(btn);
    await waitFor(() => {
      expect(mockVoice.startCalls).toHaveLength(1);
    });
    // Adopts its own prime cleanly (rejectIfBusy must be false for self-prime).
    expect(mockVoice.startCalls[0].options?.rejectIfBusy).toBe(false);

    act(() => {
      mockVoice.startCalls[0].onResult('world', true);
    });
    await waitFor(() => {
      expect(screen.getByTestId('mirror').textContent).toBe('hi world');
    });

    // Clicking Stop drains finals with abort: false.
    fireEvent.click(btn);
    expect(mockVoice.stopCalls).toEqual([{ abort: false }]);
  });

  it('never steals or stops an external active voice session', async () => {
    render(
      <div>
        <input data-testid="inp" type="text" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const inp = screen.getByTestId('inp');
    setMockRect(inp, { top: 100, left: 40, width: 240, height: 36 });
    mockVoice.activeSession = true;
    mockVoice.needsPrime = true;

    fireFocusIn(inp);
    const btn = await screen.findByTestId('global-inline-voice-btn');
    fireEvent.pointerDown(btn);
    fireEvent.click(btn);

    expect(mockVoice.primeCalls).toHaveLength(0);
    expect(mockVoice.startCalls).toHaveLength(0);

    fireFocusOut(inp);
    expect(mockVoice.stopCalls).toHaveLength(0);
  });

  it('stops owned dictation on blur, Escape, form submit, and target disconnect', async () => {
    const { container } = render(
      <form data-testid="form">
        <input data-testid="inp" type="text" />
        <GlobalInlineVoiceController />
      </form>,
    );
    const inp = screen.getByTestId('inp');
    setMockRect(inp, { top: 100, left: 40, width: 240, height: 36 });

    // Escape stops owned session.
    fireFocusIn(inp);
    const btn = await screen.findByTestId('global-inline-voice-btn');
    fireEvent.click(btn);
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(1));
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(esc);
    expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: false });
    expect(esc.defaultPrevented).toBe(true);

    // Form submit stops owned session.
    fireEvent.click(btn);
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(2));
    fireEvent.submit(screen.getByTestId('form'));
    expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: false });

    // Blur stops owned session.
    fireEvent.click(btn);
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(3));
    fireFocusOut(inp);
    expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: false });

    // Disconnect aborts owned session.
    fireFocusIn(inp);
    const btn2 = await screen.findByTestId('global-inline-voice-btn');
    fireEvent.click(btn2);
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(4));
    inp.remove();
    fireEvent.scroll(document);
    await waitFor(() => {
      expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: true });
    });
    expect(container).toBeTruthy();
  });

  it('auto-dictates only on textarea when PREF_KEY_AUTO_DICTATE_ON_FOCUS is true and does not loop after manual stop', async () => {
    mockPrefState.autoDictate = true;
    render(
      <div>
        <input data-testid="single" type="text" />
        <textarea data-testid="multi" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const single = screen.getByTestId('single');
    setMockRect(single, { top: 60, left: 20, width: 240, height: 36 });
    fireFocusIn(single);
    await screen.findByTestId('global-inline-voice-btn');
    expect(mockVoice.startCalls).toHaveLength(0);

    const multi = screen.getByTestId('multi');
    setMockRect(multi, { top: 120, left: 20, width: 280, height: 100 });
    fireFocusIn(multi);
    await waitFor(() => {
      expect(mockVoice.startCalls).toHaveLength(1);
    });

    // Manual stop suppresses auto-restart during the same focus cycle.
    fireEvent.click(screen.getByTestId('global-inline-voice-btn'));
    expect(mockVoice.stopCalls).toEqual([{ abort: false }]);
    fireEvent.scroll(document);
    await waitFor(() => {
      expect(mockVoice.startCalls).toHaveLength(1);
    });
  });

  it('shows localized error and permission messages with close button', async () => {
    render(
      <div>
        <textarea data-testid="ta" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const ta = screen.getByTestId('ta');
    setMockRect(ta, { top: 80, left: 40, width: 300, height: 100 });
    fireFocusIn(ta);
    fireEvent.click(await screen.findByTestId('global-inline-voice-btn'));
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(1));

    act(() => {
      mockVoice.activeSession = false;
      mockVoice.startCalls[0].onError?.('NotAllowedError: Microphone permission denied');
    });
    const errEl = await screen.findByTestId('global-inline-voice-error');
    expect(errEl.textContent).toContain(enLocale.voice.mic_permission_failed);

    // Dismiss error toast.
    fireEvent.click(errEl.querySelector('button')!);
    expect(screen.queryByTestId('global-inline-voice-error')).toBeNull();

    // Generic recognition error uses localized template.
    fireEvent.click(screen.getByTestId('global-inline-voice-btn'));
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(2));
    act(() => {
      mockVoice.activeSession = false;
      mockVoice.startCalls[1].onError?.('network');
    });
    const errEl2 = await screen.findByTestId('global-inline-voice-error');
    expect(errEl2.textContent).toContain('network');
  });
});
