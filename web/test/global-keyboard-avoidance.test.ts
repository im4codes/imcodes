import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeVisibleVerticalBounds,
  installGlobalKeyboardAvoidance,
  isKeyboardAvoidanceTarget,
} from '../src/global-keyboard-avoidance.js';
import { MAC_BOTTOM_INSET_CSS_VAR, MAC_BOTTOM_INSET_EVENT } from '../src/mac-input-inset.js';
import { applyUiScale } from '../src/ui-scale.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(TEST_DIR, '..');

interface FakeVisualViewport {
  height: number;
  offsetTop: number;
  scale: number;
  addEventListener: (type: string, cb: EventListener) => void;
  removeEventListener: (type: string, cb: EventListener) => void;
  dispatch: (type: string) => void;
}

function createFakeVisualViewport(height: number, offsetTop = 0, scale = 1): FakeVisualViewport {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    height,
    offsetTop,
    scale,
    addEventListener(type, cb) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type, cb) {
      listeners.get(type)?.delete(cb);
    },
    dispatch(type) {
      for (const cb of [...(listeners.get(type) ?? [])]) {
        cb(new Event(type));
      }
    },
  };
}

function makeRect(top: number, height: number, left = 0, width = 320): DOMRect {
  return {
    top,
    left,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON() {
      return this;
    },
  } as DOMRect;
}

function installViewportOnWindow(innerHeight: number, vv: FakeVisualViewport) {
  const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
  const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: innerHeight });
  Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: vv });
  return () => {
    if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight);
    if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
  };
}

function installUserAgent(userAgent: string) {
  const orig = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
  Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: userAgent });
  return () => {
    if (orig) Object.defineProperty(window.navigator, 'userAgent', orig);
    else delete (window.navigator as { userAgent?: string }).userAgent;
  };
}

describe('global-keyboard-avoidance', () => {
  let restoreViewport: (() => void) | null = null;
  let restoreUa: (() => void) | null = null;
  let disposeController: (() => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    document.documentElement.className = '';
    document.documentElement.style.cssText = '';
    delete (window as { __IMCODES_MAC_BOTTOM_INSET__?: unknown }).__IMCODES_MAC_BOTTOM_INSET__;
    applyUiScale(100);
  });

  afterEach(() => {
    disposeController?.();
    disposeController = null;
    restoreViewport?.();
    restoreViewport = null;
    restoreUa?.();
    restoreUa = null;
    delete (window as { __IMCODES_MAC_BOTTOM_INSET__?: unknown }).__IMCODES_MAC_BOTTOM_INSET__;
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
    document.documentElement.className = '';
    document.documentElement.style.cssText = '';
    applyUiScale(100);
  });

  it('matches eligible text controls and excludes non-text, disabled/readonly, disabled fieldsets, contenteditable="false" islands, and exempt areas', () => {
    document.body.innerHTML = `
      <input id="ok-text" type="text" />
      <input id="ok-search" type="search" />
      <input id="ok-email" type="email" />
      <input id="ok-pw" type="password" />
      <input id="ok-num" type="number" />
      <input id="ok-date" type="date" />
      <textarea id="ok-ta"></textarea>
      <div id="ok-ce" contenteditable="true"></div>
      <div id="ok-ce-plain" contenteditable="plaintext-only"></div>
      <div contenteditable="false"><div id="ok-ce-nested" contenteditable="true"><span id="ok-ce-nested-child"></span></div></div>
      <input id="no-check" type="checkbox" />
      <input id="no-btn" type="button" />
      <input id="no-file" type="file" />
      <input id="no-disabled" type="text" disabled />
      <input id="no-readonly" type="text" readonly />
      <textarea id="no-ta-ro" readonly></textarea>
      <fieldset disabled><input id="no-fs-input" type="text" /><textarea id="no-fs-ta"></textarea></fieldset>
      <div contenteditable="true"><div id="no-ce-island" contenteditable="false"><span id="no-ce-island-child"></span></div></div>
      <textarea class="xterm-helper-textarea" id="no-xterm"></textarea>
      <div class="controls"><textarea id="no-main-composer"></textarea></div>
      <div class="subcard-bar"><input id="no-subcard" type="text" /></div>
      <div class="voice-overlay"><textarea id="no-voice"></textarea></div>
      <div data-keyboard-avoidance="ignore"><input id="no-ignore" type="text" /></div>
    `;

    for (const id of ['ok-text', 'ok-search', 'ok-email', 'ok-pw', 'ok-num', 'ok-date', 'ok-ta', 'ok-ce', 'ok-ce-plain', 'ok-ce-nested', 'ok-ce-nested-child']) {
      expect(isKeyboardAvoidanceTarget(document.getElementById(id)), id).toBe(true);
    }
    for (const id of ['no-check', 'no-btn', 'no-file', 'no-disabled', 'no-readonly', 'no-ta-ro', 'no-fs-input', 'no-fs-ta', 'no-ce-island', 'no-ce-island-child', 'no-xterm', 'no-main-composer', 'no-subcard', 'no-voice', 'no-ignore']) {
      expect(isKeyboardAvoidanceTarget(document.getElementById(id)), id).toBe(false);
    }
  });

  it('performs zero DOM writes when no keyboard occlusion is active (desktop idle)', () => {
    const vv = createFakeVisualViewport(800, 0);
    restoreViewport = installViewportOnWindow(800, vv);
    const scroller = document.createElement('div');
    scroller.style.overflowY = 'auto';
    const input = document.createElement('input');
    scroller.appendChild(input);
    document.body.appendChild(scroller);

    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    disposeController = installGlobalKeyboardAvoidance();

    input.focus();
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.runAllTimers();

    expect(scroller.scrollTop).toBe(0);
    expect(scroller.style.paddingBottom).toBe('');
    expect(scroller.style.height).toBe('');
    expect(scrollToSpy).not.toHaveBeenCalled();
  });

  it('scrolls only ancestor scrollTop on iOS WKWebView shrink and adds restorable padding when at bottom', () => {
    const vv = createFakeVisualViewport(450, 0);
    restoreViewport = installViewportOnWindow(844, vv);

    const scroller = document.createElement('div');
    scroller.style.overflowY = 'auto';
    scroller.style.paddingBottom = '16px';
    scroller.scrollTop = 100;
    scroller.scrollLeft = 7;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 600 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 450 }); // only 50px scroll room left

    const ta = document.createElement('textarea');
    scroller.appendChild(ta);
    document.body.appendChild(scroller);

    let scrollerTop = 0;
    scroller.getBoundingClientRect = () => makeRect(scrollerTop, 700);
    ta.getBoundingClientRect = () => makeRect(580 - (scroller.scrollTop - 100), 60); // bottom=640 vs visibleBottom=438 (delta=202)
    ta.scrollIntoView = vi.fn();
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    disposeController = installGlobalKeyboardAvoidance();
    ta.focus();
    ta.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.advanceTimersByTime(20);

    // 50px immediate scroll + 152px dynamic paddingBottom (on top of original 16px = 168px)
    expect(scroller.scrollTop).toBe(302);
    expect(scroller.style.paddingBottom).toBe('168px');
    expect(scroller.scrollLeft).toBe(7);
    expect(ta.scrollIntoView).not.toHaveBeenCalled();
    expect(scrollToSpy).not.toHaveBeenCalled();

    // IME candidate bar rises higher -> adjusts padding without compounding (16 + 152 + 40 = 208px)
    vv.height = 410;
    vv.dispatch('resize');
    vi.advanceTimersByTime(20);
    expect(scroller.style.paddingBottom).toBe('208px');

    // Focus leaves editable -> restores original inline paddingBottom exactly.
    ta.blur();
    ta.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    vi.advanceTimersByTime(10);
    expect(scroller.style.paddingBottom).toBe('16px');
  });

  it('temporarily clamps an unshrunk position:fixed container and restores it when keyboard closes', () => {
    const vv = createFakeVisualViewport(440, 0);
    restoreViewport = installViewportOnWindow(844, vv);

    const fixedBackdrop = document.createElement('div');
    fixedBackdrop.style.position = 'fixed';
    fixedBackdrop.style.maxHeight = '900px';
    const input = document.createElement('input');
    fixedBackdrop.appendChild(input);
    document.body.appendChild(fixedBackdrop);

    fixedBackdrop.getBoundingClientRect = () => makeRect(0, 844);
    input.getBoundingClientRect = () => makeRect(700, 44);

    disposeController = installGlobalKeyboardAvoidance();
    input.focus();
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.advanceTimersByTime(20);

    expect(fixedBackdrop.style.height).toBe('440px');
    expect(fixedBackdrop.style.maxHeight).toBe('440px');

    // Keyboard dismisses -> restores original inline styles cleanly.
    vv.height = 844;
    vv.dispatch('resize');
    vi.advanceTimersByTime(20);
    expect(fixedBackdrop.style.height).toBe('');
    expect(fixedBackdrop.style.maxHeight).toBe('900px');
  });

  it('does not treat synchronous desktop window resize as Android keyboard shrink', () => {
    restoreUa = installUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36');
    const vv = createFakeVisualViewport(800, 0);
    restoreViewport = installViewportOnWindow(800, vv);

    const scroller = document.createElement('div');
    scroller.style.overflowY = 'auto';
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 });
    const input = document.createElement('input');
    scroller.appendChild(input);
    document.body.appendChild(scroller);
    scroller.getBoundingClientRect = () => makeRect(0, 500);
    input.getBoundingClientRect = () => makeRect(680, 48);

    disposeController = installGlobalKeyboardAvoidance();
    input.focus();
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.runAllTimers();

    // Synchronous desktop window resize (innerHeight & vv.height both drop 800 -> 500).
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 500 });
    vv.height = 500;
    window.dispatchEvent(new Event('resize'));
    vv.dispatch('resize');
    vi.runAllTimers();

    expect(scroller.scrollTop).toBe(0);
    expect(scroller.style.paddingBottom).toBe('');
  });

  it('detects Android adjustResize and Mac bottom inset accurately without double-counting', () => {
    restoreUa = installUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36');
    const vv = createFakeVisualViewport(844, 0);
    restoreViewport = installViewportOnWindow(844, vv);
    const input = document.createElement('input');
    document.body.appendChild(input);

    // Simulate Android adjustResize (innerHeight and vv.height shrink together, no html.kb-open class).
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 460 });
    vv.height = 460;
    const androidBounds = computeVisibleVerticalBounds({
      win: window,
      doc: document,
      inputFocused: true,
      baselineHeight: 844,
      hadKeyboardOpen: false,
    });
    expect(androidBounds.kbActive).toBe(true);
    expect(androidBounds.visibleBottom).toBe(448);

    // Simulate Mac bottom inset (unzoomed 844 window, 80px inset, vv also shrunk by 60px -> takes max, not sum).
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 844 });
    vv.height = 784;
    document.documentElement.style.setProperty(MAC_BOTTOM_INSET_CSS_VAR, '80px');
    const macBounds = computeVisibleVerticalBounds({
      win: window,
      doc: document,
      inputFocused: true,
      baselineHeight: 844,
      hadKeyboardOpen: false,
    });
    expect(macBounds.kbActive).toBe(true);
    expect(macBounds.layoutViewportBottom).toBe(764);
    expect(macBounds.visibleBottom).toBe(752);
  });

  it('publishes --vvh and native Mac bottom inset in standalone mode and clears them on dismissal', () => {
    restoreUa = installUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Safari/605.1.15');
    const vv = createFakeVisualViewport(844, 0);
    restoreViewport = installViewportOnWindow(844, vv);

    const scroller = document.createElement('div');
    scroller.style.overflowY = 'auto';
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 844 });
    const input = document.createElement('input');
    scroller.appendChild(input);
    document.body.appendChild(scroller);
    scroller.getBoundingClientRect = () => makeRect(0, 844);
    input.getBoundingClientRect = () => makeRect(770 - scroller.scrollTop, 40);

    disposeController = installGlobalKeyboardAvoidance({ publishViewportCssVars: true });
    input.focus();
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.runAllTimers();
    expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('');

    // Native Mac inset event with unchanged visualViewport (vv.height === 844).
    window.dispatchEvent(new CustomEvent(MAC_BOTTOM_INSET_EVENT, { detail: { inset: 80 } }));
    vi.runAllTimers();
    expect(document.documentElement.style.getPropertyValue(MAC_BOTTOM_INSET_CSS_VAR)).toBe('80px');
    expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('764px');
    // input bottom=810 vs visibleBottom=752 -> scrolls 58px.
    expect(scroller.scrollTop).toBe(58);

    // Inset clears -> removes both CSS vars cleanly.
    window.dispatchEvent(new CustomEvent(MAC_BOTTOM_INSET_EVENT, { detail: { inset: 0 } }));
    vi.runAllTimers();
    expect(document.documentElement.style.getPropertyValue(MAC_BOTTOM_INSET_CSS_VAR)).toBe('');
    expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('');

    // iOS visualViewport shrink in standalone mode publishes --vvh and clears on dismiss.
    vv.height = 460;
    vv.dispatch('resize');
    vi.runAllTimers();
    expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('460px');

    vv.height = 844;
    vv.dispatch('resize');
    vi.runAllTimers();
    expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('');
  });

  it('clears --vvh and --imcodes-mac-bottom-inset on Mac standalone visualViewport-only close and on input detach', async () => {
    const runtimeWin = window as Window & {
      Capacitor?: { isNativePlatform: () => boolean; getPlatform: () => string };
      __IMCODES_NATIVE_HOST__?: { isMacDesktop: boolean; scaleMode: string };
      __IMCODES_MAC_BOTTOM_INSET__?: unknown;
    };
    const origCapacitor = runtimeWin.Capacitor;
    const origNativeHost = runtimeWin.__IMCODES_NATIVE_HOST__;
    runtimeWin.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
    runtimeWin.__IMCODES_NATIVE_HOST__ = { isMacDesktop: true, scaleMode: 'native-1x' };
    restoreUa = installUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15');
    const vv = createFakeVisualViewport(800, 0);
    restoreViewport = installViewportOnWindow(800, vv);

    try {
      const scroller = document.createElement('div');
      scroller.style.overflowY = 'auto';
      scroller.style.paddingBottom = '10px';
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 800 });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 800 });
      const input = document.createElement('input');
      scroller.appendChild(input);
      document.body.appendChild(scroller);
      scroller.getBoundingClientRect = () => makeRect(0, 800);
      input.getBoundingClientRect = () => makeRect(730 - scroller.scrollTop, 40);

      disposeController = installGlobalKeyboardAvoidance({ publishViewportCssVars: true });
      input.focus();
      input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      vi.runAllTimers();

      // 1) Mac standalone visualViewport-only open/close (800 -> 720 -> 800) must not self-echo stale --vvh.
      vv.height = 720;
      vv.dispatch('resize');
      vi.runAllTimers();
      expect(document.documentElement.style.getPropertyValue(MAC_BOTTOM_INSET_CSS_VAR)).toBe('80px');
      expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('720px');

      vv.height = 800;
      vv.dispatch('resize');
      vi.runAllTimers();
      expect(document.documentElement.style.getPropertyValue(MAC_BOTTOM_INSET_CSS_VAR)).toBe('');
      expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('');

      // 2) Removing focused input under native 100px inset with NO follow-up blur/resize restores styles and clears both vars.
      scroller.scrollTop = 0;
      window.dispatchEvent(new CustomEvent(MAC_BOTTOM_INSET_EVENT, { detail: { inset: 100 } }));
      vi.runAllTimers();
      expect(document.documentElement.style.getPropertyValue(MAC_BOTTOM_INSET_CSS_VAR)).toBe('100px');
      expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('700px');
      expect(scroller.style.paddingBottom).toBe('92px');

      input.remove();
      await Promise.resolve();
      expect(scroller.style.paddingBottom).toBe('10px');
      expect(document.documentElement.style.getPropertyValue(MAC_BOTTOM_INSET_CSS_VAR)).toBe('');
      expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('');
      expect(runtimeWin.__IMCODES_MAC_BOTTOM_INSET__).toBe(0);
    } finally {
      if (origCapacitor === undefined) delete runtimeWin.Capacitor;
      else runtimeWin.Capacitor = origCapacitor;
      if (origNativeHost === undefined) delete runtimeWin.__IMCODES_NATIVE_HOST__;
      else runtimeWin.__IMCODES_NATIVE_HOST__ = origNativeHost;
    }
  });

  it('computes identical scrollTop delta under CSS zoom 1.25 for both WebKit and Chromium rect conventions', () => {
    const runWithConvention = (rectScale: number): number => {
      document.body.innerHTML = '';
      applyUiScale(125);
      const vv = createFakeVisualViewport(500, 0);
      restoreViewport?.();
      restoreViewport = installViewportOnWindow(1000, vv);

      const scroller = document.createElement('div');
      scroller.style.overflowY = 'auto';
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 900 });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 });
      Object.defineProperty(scroller, 'offsetHeight', { configurable: true, value: 400 });
      scroller.getBoundingClientRect = () => makeRect(0, 400 * rectScale);

      const input = document.createElement('input');
      Object.defineProperty(input, 'offsetHeight', { configurable: true, value: 40 });
      input.getBoundingClientRect = () => makeRect(410 * rectScale, 40 * rectScale);

      scroller.appendChild(input);
      document.body.appendChild(scroller);

      disposeController?.();
      disposeController = installGlobalKeyboardAvoidance();
      input.focus();
      input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      vi.advanceTimersByTime(20);
      return scroller.scrollTop;
    };

    const webkitScroll = runWithConvention(1);
    const chromiumScroll = runWithConvention(1.25);
    // visibleBottom = 500 / 1.25 - 12 = 388; layoutBottom = 450; delta = 62
    expect(webkitScroll).toBe(62);
    expect(chromiumScroll).toBe(62);
  });

  it('follows multiline textarea growth, allows manual user scroll without snapping back, and cleans up on detach/switch', () => {
    const vv = createFakeVisualViewport(450, 0);
    restoreViewport = installViewportOnWindow(844, vv);

    const scrollerA = document.createElement('div');
    scrollerA.style.overflowY = 'auto';
    Object.defineProperty(scrollerA, 'scrollHeight', { configurable: true, value: 450 });
    Object.defineProperty(scrollerA, 'clientHeight', { configurable: true, value: 450 });
    const taA = document.createElement('textarea');
    let taAHeight = 40;
    scrollerA.appendChild(taA);
    document.body.appendChild(scrollerA);
    scrollerA.getBoundingClientRect = () => makeRect(0, 600);
    taA.getBoundingClientRect = () => makeRect(420 - scrollerA.scrollTop, taAHeight);

    const scrollerB = document.createElement('div');
    scrollerB.style.overflowY = 'auto';
    Object.defineProperty(scrollerB, 'scrollHeight', { configurable: true, value: 800 });
    Object.defineProperty(scrollerB, 'clientHeight', { configurable: true, value: 450 });
    const inputB = document.createElement('input');
    scrollerB.appendChild(inputB);
    document.body.appendChild(scrollerB);
    scrollerB.getBoundingClientRect = () => makeRect(0, 450);
    inputB.getBoundingClientRect = () => makeRect(460 - scrollerB.scrollTop, 40);

    disposeController = installGlobalKeyboardAvoidance();
    taA.focus();
    taA.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.advanceTimersByTime(20);
    expect(scrollerA.scrollTop).toBe(22);
    expect(scrollerA.style.paddingBottom).toBe('22px');

    // Multiline typing grows textarea height -> scrolls further down.
    taAHeight = 90;
    taA.dispatchEvent(new Event('input', { bubbles: true }));
    vi.advanceTimersByTime(20);
    expect(scrollerA.style.paddingBottom).toBe('72px');

    // User manually scrolls up to read -> controller does NOT fight the user.
    scrollerA.scrollTop = 0;
    scrollerA.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(500);
    expect(scrollerA.scrollTop).toBe(0);

    // Switching focus to inputB restores scrollerA's temporary padding immediately.
    inputB.focus();
    inputB.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.advanceTimersByTime(20);
    expect(scrollerA.style.paddingBottom).toBe('');
    expect(scrollerB.scrollTop).toBe(62);

    // Detaching active inputB and triggering blur/resize restores cleanly without throwing.
    inputB.remove();
    inputB.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    vi.advanceTimersByTime(20);
    expect(scrollerB.style.paddingBottom).toBe('');
  });

  it('restores temporary padding on same-container focus switch and on post-settle DOM detach without follow-up events', async () => {
    const vv = createFakeVisualViewport(450, 0);
    restoreViewport = installViewportOnWindow(844, vv);

    const scroller = document.createElement('div');
    scroller.style.overflowY = 'auto';
    scroller.style.paddingBottom = '8px';
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 450 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 450 });
    const bottomInput = document.createElement('input');
    const topInput = document.createElement('input');
    scroller.appendChild(topInput);
    scroller.appendChild(bottomInput);
    document.body.appendChild(scroller);

    scroller.getBoundingClientRect = () => makeRect(0, 600);
    bottomInput.getBoundingClientRect = () => makeRect(640 - scroller.scrollTop, 40); // occluded
    topInput.getBoundingClientRect = () => makeRect(120, 40); // already visible

    disposeController = installGlobalKeyboardAvoidance();
    bottomInput.focus();
    bottomInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.runAllTimers();
    expect(scroller.style.paddingBottom).toBe('250px');

    // Same-container switch to visible input restores original 8px immediately.
    topInput.focus();
    topInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.runAllTimers();
    expect(scroller.style.paddingBottom).toBe('8px');
    // Real browsers clamp scrollTop back to 0 once restoring padding collapses overflow.
    scroller.scrollTop = 0;

    // Focus bottom input again, wait past settle timers, then detach with NO blur/resize event.
    bottomInput.focus();
    bottomInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.runAllTimers();
    expect(scroller.style.paddingBottom).toBe('250px');

    bottomInput.remove();
    await Promise.resolve();
    expect(scroller.style.paddingBottom).toBe('8px');
  });

  it('wires installGlobalKeyboardAvoidance in main.tsx and binds --vvh on all targeted overlays and dialogs', () => {
    const mainTsx = readFileSync(resolve(WEB_DIR, 'src/main.tsx'), 'utf8');
    expect(mainTsx).toContain('installGlobalKeyboardAvoidance({ publishViewportCssVars: isStandaloneEntry })');

    const checkSelectorHas = (relPath: string, selector: string, needles: string[]) => {
      const css = readFileSync(resolve(WEB_DIR, relPath), 'utf8');
      const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const matches = [...css.matchAll(new RegExp(`${esc}\\s*\\{[^}]*\\}`, 'g'))].map((m) => m[0]);
      expect(matches.length, `${relPath}: ${selector}`).toBeGreaterThan(0);
      const combined = matches.join('\n');
      for (const needle of needles) {
        expect(combined, `${relPath}: ${selector} missing ${needle}`).toContain(needle);
      }
    };

    const checkEveryRuleForSelectorHas = (relPath: string, selector: string, needles: string[]) => {
      const css = readFileSync(resolve(WEB_DIR, relPath), 'utf8');
      const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const matches = [...css.matchAll(new RegExp(`(?<!\\.)\\b${esc.replace(/^\\./, '')}\\s*\\{[^}]*\\}`, 'g'))];
      // Fall back to direct regex matching `.selector {` blocks.
      const blocks = [...css.matchAll(new RegExp(`${esc}\\s*\\{[^}]*\\}`, 'g'))].map((m) => m[0]);
      expect(matches.length + blocks.length, `${relPath}: ${selector}`).toBeGreaterThan(0);
      for (const block of blocks) {
        if (block.includes('max-height:')) {
          for (const needle of needles) {
            expect(block, `${relPath}: ${selector} missing ${needle} in:\n${block}`).toContain(needle);
          }
        }
      }
    };

    checkSelectorHas('src/styles/17-work-reports.css', '.work-report-drawer-backdrop', ['--vvh']);
    checkSelectorHas('src/styles/18-work-plans.css', '.work-plan-modal-backdrop', ['--vvh']);
    checkSelectorHas('src/styles/18-work-plans.css', '.work-plan-modal-panel', ['max-height: min(100%, 820px)']);
    checkSelectorHas('src/styles/08-sidebar-panels-i18n-part3.css', '.quick-collab-modal-backdrop', ['--vvh']);
    checkSelectorHas('src/styles/08-sidebar-panels-i18n-part3.css', '.quick-collab-modal-card', ['max-height: min(100%, 720px)']);
    checkSelectorHas('src/styles/08-sidebar-panels-i18n-part3.css', '.external-link-dialog', ['--vvh']);
    checkSelectorHas('src/styles/08-sidebar-panels-i18n-part3.css', '.zoom-text-dialog', ['--vvh']);
    checkSelectorHas('src/styles/08-sidebar-panels-i18n-part1.css', '.fb-modal', ['--vvh']);
    checkSelectorHas('src/styles/14-global-task-mode-part2.css', '.global-task-modal-backdrop', ['--vvh']);
    checkSelectorHas('src/styles/14-global-task-mode-part2.css', '.global-task-composer-dialog', ['max-height: 100%', 'overflow-y: auto']);
    checkSelectorHas('src/components/global-task-mode-brief.css', '.global-task-brief-hud-backdrop', ['--vvh']);
    checkEveryRuleForSelectorHas('src/components/global-task-mode-brief.css', '.global-task-brief-hud', ['--vvh']);
    checkSelectorHas('src/components/remote-desktop-workspace.css', '.remote-desktop-wall-standalone', ['--vvh']);
    checkSelectorHas('src/components/remote-desktop-workspace.css', '.remote-desktop-workspace-standalone', ['--vvh']);
    checkEveryRuleForSelectorHas('src/styles/14-global-task-mode-part4.css', '.cc-preset-manager-dialog', ['--vvh']);
    checkSelectorHas('src/styles/15-node-terminal-mobile-part1.css', '.provider-auth-dialog', ['--vvh']);
    checkSelectorHas('src/styles/15-node-terminal-mobile-part1.css', '.machine-terminal-standalone', ['--vvh']);
    checkSelectorHas('src/styles/11-downloads-supervision-pairs-part1.css', '.capability-confirm-dialog', ['--vvh']);
    checkEveryRuleForSelectorHas('src/styles/11-downloads-supervision-pairs-part1.css', '.capability-global-operation', ['--vvh']);
    checkSelectorHas('src/styles/03-composer-controls-part1.css', '.openspec-folder-modal', ['--vvh']);
    checkSelectorHas('src/styles/06-chat-deliverables-part1.css', '.chat-tts-settings-popover', ['--vvh']);
    checkSelectorHas('src/styles/06-chat-deliverables-part3.css', '.daemon-details-panel', ['--vvh']);
    checkEveryRuleForSelectorHas('src/styles/07-subsessions-usage-part2.css', '.session-settings-dialog', ['--vvh']);
    checkEveryRuleForSelectorHas('src/styles/09-repo-page-p2p-part2.css', '.peer-audit-modal', ['--vvh']);
    checkSelectorHas('src/styles/12-guide-mini-chat-part2.css', '.cloud-docs-share-panel', ['--vvh']);
    checkSelectorHas('src/styles/12-guide-mini-chat-part2.css', '.cloud-docs-context-menu', ['--vvh']);
    checkSelectorHas('src/styles/13-server-switch-cloud-docs-part1.css', '.mobile-swipe-hud-card', ['--vvh']);
    checkSelectorHas('src/styles/10-remote-desktop-part1.css', '.remote-desktop-quality-popover', ['--vvh']);
    checkSelectorHas('src/styles/17-work-reports.css', 'html.kb-open .work-report-drawer-panel', ['padding-bottom: 0']);
    checkSelectorHas('src/styles/07-subsessions-usage-part1.css', 'html.kb-open .dialog-overlay', ['padding-bottom: 12px']);
  });
});
