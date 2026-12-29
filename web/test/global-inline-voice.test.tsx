/** @vitest-environment jsdom */
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import enLocale from '../src/i18n/locales/en.json';
import { applyUiScale, UI_SCALE_EVENT } from '../src/ui-scale.js';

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
  deferStopResolve: false,
  pendingStopResolver: null as (() => void) | null,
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
  getActiveVoiceService: () => (mockVoice.activeSession ? { kind: 'local', label: 'Local' } : null),
  subscribeActiveVoiceService: () => () => {},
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
    if (mockVoice.deferStopResolve) {
      // Simulate real engines: emit listening=false synchronously BEFORE trailing final arrives.
      last?.onListeningChange?.(false);
      await new Promise<void>((resolve) => {
        mockVoice.pendingStopResolver = () => {
          mockVoice.activeSession = false;
          resolve();
        };
      });
      return;
    }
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

  it('handles explicit cumulative (prefix recovery, shorter revision, repeated final) and incremental modes', () => {
    const input = document.createElement('input');
    input.value = '左中右';
    input.setSelectionRange(1, 2);
    document.body.appendChild(input);

    let snap = captureInlineVoiceSnapshot(input);
    // Cumulative prefix recovery: "开会" -> "明天开会" must REPLACE, never duplicate.
    let res = applyInlineVoiceTextToControl(input, snap, '开会', { mode: 'cumulative', isFinal: true });
    snap = { ...snap, committed: res.nextCommitted, lastWrittenValue: res.lastWrittenValue, hasWritten: res.hasWritten };
    expect(input.value).toBe('左开会右');

    res = applyInlineVoiceTextToControl(input, snap, '明天开会', { mode: 'cumulative', isFinal: true });
    snap = { ...snap, committed: res.nextCommitted, lastWrittenValue: res.lastWrittenValue, hasWritten: res.hasWritten };
    expect(input.value).toBe('左明天开会右');

    // Shorter revision & repeated final cleanly replace our span.
    res = applyInlineVoiceTextToControl(input, snap, '明早', { mode: 'cumulative', isFinal: true });
    snap = { ...snap, committed: res.nextCommitted, lastWrittenValue: res.lastWrittenValue, hasWritten: res.hasWritten };
    expect(input.value).toBe('左明早右');

    res = applyInlineVoiceTextToControl(input, snap, '明早', { mode: 'cumulative', isFinal: true });
    snap = { ...snap, committed: res.nextCommitted, lastWrittenValue: res.lastWrittenValue, hasWritten: res.hasWritten };
    expect(input.value).toBe('左明早右');

    // Explicit incremental mode appends even identical-prefix finals cleanly.
    const incInput = document.createElement('input');
    incInput.value = '[]';
    incInput.setSelectionRange(1, 1);
    document.body.appendChild(incInput);
    let incSnap = captureInlineVoiceSnapshot(incInput);
    let r2 = applyInlineVoiceTextToControl(incInput, incSnap, 'ab', { mode: 'incremental', isFinal: true });
    incSnap = { ...incSnap, committed: r2.nextCommitted, lastWrittenValue: r2.lastWrittenValue, hasWritten: r2.hasWritten };
    r2 = applyInlineVoiceTextToControl(incInput, incSnap, 'ab', { mode: 'incremental', isFinal: true });
    expect(incInput.value).toBe('[abab]');

    input.remove();
    incInput.remove();
  });

  it('preserves selected text on empty transcript, restores on empty reset, and aborts on external edit', () => {
    const input = document.createElement('input');
    input.value = '左中右';
    input.setSelectionRange(1, 2);
    document.body.appendChild(input);

    const events: string[] = [];
    input.addEventListener('input', () => events.push('input'));

    let snap = captureInlineVoiceSnapshot(input);
    // Initial empty result must NOT delete selected "中" or fire input.
    let res = applyInlineVoiceTextToControl(input, snap, '', { mode: 'cumulative', isFinal: false });
    expect(res.status).toBe('ignored_empty');
    expect(input.value).toBe('左中右');
    expect(input.selectionStart).toBe(1);
    expect(input.selectionEnd).toBe(2);
    expect(events).toHaveLength(0);

    // After partial write, empty result restores original text and selection.
    res = applyInlineVoiceTextToControl(input, snap, '临', { mode: 'cumulative', isFinal: false });
    snap = { ...snap, committed: res.nextCommitted, lastWrittenValue: res.lastWrittenValue, hasWritten: res.hasWritten };
    expect(input.value).toBe('左临右');

    res = applyInlineVoiceTextToControl(input, snap, '', { mode: 'cumulative', isFinal: false });
    snap = { ...snap, committed: res.nextCommitted, lastWrittenValue: res.lastWrittenValue, hasWritten: res.hasWritten };
    expect(res.status).toBe('restored_empty');
    expect(input.value).toBe('左中右');
    expect(input.selectionStart).toBe(1);
    expect(input.selectionEnd).toBe(2);

    // After partial write, manual user edit or form reset causes safe abort (never overwrites).
    res = applyInlineVoiceTextToControl(input, snap, '字', { mode: 'cumulative', isFinal: false });
    snap = { ...snap, committed: res.nextCommitted, lastWrittenValue: res.lastWrittenValue, hasWritten: res.hasWritten };
    input.value = '左字手改右';
    res = applyInlineVoiceTextToControl(input, snap, '字段', { mode: 'cumulative', isFinal: true });
    expect(res.status).toBe('aborted_external_edit');
    expect(input.value).toBe('左字手改右');

    input.remove();
  });
});

describe('GlobalInlineVoiceController', () => {
  beforeEach(() => {
    mockVoice.available = true;
    mockVoice.activeSession = false;
    mockVoice.needsPrime = false;
    mockVoice.primeResult = true;
    mockVoice.deferStopResolve = false;
    mockVoice.pendingStopResolver = null;
    mockVoice.startCalls = [];
    mockVoice.stopCalls = [];
    mockVoice.primeCalls = [];
    mockVoice.cancelPrimeCalls = 0;
    mockVoice.nextStartReturn = true;
    mockPrefState.autoDictate = false;
    mockPrefState.loaded = true;
    applyUiScale(100);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: null });
  });

  afterEach(() => {
    applyUiScale(100);
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: null });
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders zero DOM when idle and anchors cleanly across visualViewport keyboard shrink, pan, and CSS zoom', async () => {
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

    // Mobile keyboard shrinks & pans visualViewport: clamp inside visible band and hide when outside.
    const vvMock = {
      offsetLeft: 0,
      offsetTop: 100,
      width: 400,
      height: 200, // visible band: [100, 300]
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vvMock });
    fireEvent.resize(window);
    await waitFor(() => {
      const a = screen.getByTestId('global-inline-voice-anchor');
      expect(a.style.top).toBe('270px'); // clamped to vvBottom(300) - 28 - 2
    });

    // Scrolled completely below shrunk visualViewport -> hidden.
    setMockRect(multi, { top: 340, left: 50, width: 320, height: 120 });
    fireEvent.scroll(document);
    await waitFor(() => {
      expect(screen.queryByTestId('global-inline-voice-anchor')).toBeNull();
    });

    // Non-100% page CSS zoom converts DOMRect & visualViewport into layout pixels.
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: null });
    applyUiScale(125);
    setMockRect(multi, { top: 250, left: 100, width: 250, height: 100 }); // layout: top=200, left=80, w=200, h=80
    window.dispatchEvent(new Event(UI_SCALE_EVENT));
    await waitFor(() => {
      const a = screen.getByTestId('global-inline-voice-anchor');
      expect(a.style.top).toBe('246px'); // 280 - 28 - 6
      expect(a.style.left).toBe('246px'); // 280 - 28 - 6
    });
  });

  it('retains target & snapshot during stopListening drain so trailing finals land and change fires once', async () => {
    const changes: string[] = [];
    function Controlled() {
      const [val, setVal] = useState('左右');
      return (
        <div>
          <input
            data-testid="inp"
            type="text"
            value={val}
            onInput={(e) => setVal((e.currentTarget as HTMLInputElement).value)}
          />
          <GlobalInlineVoiceController />
        </div>
      );
    }

    mockVoice.deferStopResolve = true;
    render(<Controlled />);

    const inp = screen.getByTestId('inp') as HTMLInputElement;
    // Observe real DOM `change` events (preact/compat aliases JSX `onChange` to `input`).
    inp.addEventListener('change', () => changes.push(inp.value));
    setMockRect(inp, { top: 100, left: 40, width: 260, height: 40 });
    inp.setSelectionRange(1, 1);
    fireFocusIn(inp);

    const btn = await screen.findByTestId('global-inline-voice-btn');
    fireEvent.click(btn);
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(1));

    // Partial result arrives.
    act(() => {
      mockVoice.startCalls[0].onResult('尾', false);
    });
    expect(inp.value).toBe('左尾右');

    // User clicks Stop -> listening=false fires synchronously before trailing final.
    fireEvent.click(btn);
    expect(mockVoice.stopCalls).toEqual([{ abort: false }]);

    // Trailing final arrives BEFORE stopListening promise resolves!
    act(() => {
      mockVoice.startCalls[0].onResult('尾字', true);
    });
    expect(inp.value).toBe('左尾字右');

    // Resolve stopListening -> deduplicated change fires exactly once with final value.
    await act(async () => {
      mockVoice.pendingStopResolver?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(changes).toEqual(['左尾字右']);
  });

  it('aborts late transcript overwrites after manual user edit or form reset', async () => {
    render(
      <div>
        <input data-testid="inp" type="text" defaultValue="左中右" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const inp = screen.getByTestId('inp') as HTMLInputElement;
    setMockRect(inp, { top: 80, left: 40, width: 260, height: 40 });
    inp.setSelectionRange(1, 2);
    fireFocusIn(inp);

    fireEvent.click(await screen.findByTestId('global-inline-voice-btn'));
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(1));

    act(() => {
      mockVoice.startCalls[0].onResult('字', false);
    });
    expect(inp.value).toBe('左字右');

    // User manually modifies the input while dictation is active.
    inp.value = '手动新内容';
    act(() => {
      mockVoice.startCalls[0].onResult('字段', true);
    });
    expect(inp.value).toBe('手动新内容');
    expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: true });
  });

  it('releases gesture prime on pointercancel / blur / no-click so subsequent clicks respect external sessions', async () => {
    mockVoice.needsPrime = true;
    render(
      <div>
        <textarea data-testid="ta" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const ta = screen.getByTestId('ta');
    setMockRect(ta, { top: 80, left: 40, width: 300, height: 100 });
    fireFocusIn(ta);
    const btn = await screen.findByTestId('global-inline-voice-btn');

    // pointerdown primes and synchronously adopts its own session; pointercancel aborts it.
    const pd = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    btn.dispatchEvent(pd);
    expect(pd.defaultPrevented).toBe(true);
    expect(mockVoice.primeCalls).toHaveLength(1);
    expect(mockVoice.startCalls).toHaveLength(1);

    btn.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }));
    expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: true });

    // An external voice session starts after cancel; clicking inline mic must NOT steal it.
    mockVoice.activeSession = true;
    fireEvent.click(btn);
    expect(mockVoice.startCalls).toHaveLength(1);

    // Test blur releasing an unconfirmed pointerdown capture.
    mockVoice.activeSession = false;
    btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    expect(mockVoice.primeCalls).toHaveLength(2);
    expect(mockVoice.startCalls).toHaveLength(2);
    fireFocusOut(ta);
    expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: true });

    // Dragging off the button and firing pointercancel on window still releases capture.
    fireFocusIn(ta);
    const btn2 = await screen.findByTestId('global-inline-voice-btn');
    btn2.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    expect(mockVoice.primeCalls).toHaveLength(3);
    expect(mockVoice.startCalls).toHaveLength(3);
    window.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }));
    expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: true });
  });

  it('hides and stops owned dictation immediately when .voice-overlay is added without scroll or blur', async () => {
    render(
      <div>
        <textarea data-testid="ta" />
        <GlobalInlineVoiceController />
      </div>,
    );

    const ta = screen.getByTestId('ta');
    setMockRect(ta, { top: 80, left: 40, width: 300, height: 100 });
    fireFocusIn(ta);
    const btn = await screen.findByTestId('global-inline-voice-btn');
    fireEvent.click(btn);
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(1));

    const overlay = document.createElement('div');
    overlay.className = 'voice-overlay';
    await act(async () => {
      document.body.appendChild(overlay);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mockVoice.stopCalls).toEqual([{ abort: false }]);
      expect(screen.queryByTestId('global-inline-voice-anchor')).toBeNull();
    });

    // Removing overlay while still focused restores inline button without stealing external sessions.
    await act(async () => {
      overlay.remove();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('global-inline-voice-anchor')).toBeTruthy();
    });

    // Toggling .voice-overlay via class attribute also hides and restores cleanly.
    const classNode = document.createElement('div');
    document.body.appendChild(classNode);
    await act(async () => {
      classNode.classList.add('voice-overlay');
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByTestId('global-inline-voice-anchor')).toBeNull();
    });
    await act(async () => {
      classNode.classList.remove('voice-overlay');
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('global-inline-voice-anchor')).toBeTruthy();
    });
    classNode.remove();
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
    btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    fireEvent.click(btn);

    expect(mockVoice.primeCalls).toHaveLength(0);
    expect(mockVoice.startCalls).toHaveLength(0);

    fireFocusOut(inp);
    expect(mockVoice.stopCalls).toHaveLength(0);
  });

  it('stops owned dictation on blur, Escape, form submit, and target disconnect', async () => {
    render(
      <form data-testid="form">
        <input data-testid="inp" type="text" />
        <GlobalInlineVoiceController />
      </form>,
    );
    const inp = screen.getByTestId('inp');
    setMockRect(inp, { top: 100, left: 40, width: 240, height: 36 });

    fireFocusIn(inp);
    const btn = await screen.findByTestId('global-inline-voice-btn');
    fireEvent.click(btn);
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(1));
    // Escape stops owned session; wait for stopListening drain promise to settle before restarting.
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(esc);
    expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: false });
    expect(esc.defaultPrevented).toBe(true);
    await waitFor(() => expect(mockVoice.activeSession).toBe(false));
    await act(async () => { await Promise.resolve(); });

    fireEvent.click(btn);
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(2));
    // Late result from session 0 must NOT overwrite active session 1.
    act(() => {
      mockVoice.startCalls[0].onResult('旧串', true);
    });
    expect((inp as HTMLInputElement).value).toBe('');

    fireEvent.submit(screen.getByTestId('form'));
    expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: false });
    await waitFor(() => expect(mockVoice.activeSession).toBe(false));
    await act(async () => { await Promise.resolve(); });

    fireEvent.click(btn);
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(3));
    fireFocusOut(inp);
    expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: false });
    await waitFor(() => expect(mockVoice.activeSession).toBe(false));
    await act(async () => { await Promise.resolve(); });

    fireFocusIn(inp);
    const btn2 = await screen.findByTestId('global-inline-voice-btn');
    fireEvent.click(btn2);
    await waitFor(() => expect(mockVoice.startCalls).toHaveLength(4));
    inp.remove();
    fireEvent.scroll(document);
    await waitFor(() => {
      expect(mockVoice.stopCalls.at(-1)).toEqual({ abort: true });
    });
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

    fireEvent.click(errEl.querySelector('button')!);
    expect(screen.queryByTestId('global-inline-voice-error')).toBeNull();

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
