/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: () => {},
  },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('../src/components/LanguageSwitcher.js', () => ({
  LanguageSwitcher: () => h('button', { type: 'button' }, 'Language'),
}));

vi.mock('../src/components/VoiceLanguageSwitcher.js', () => ({
  VoiceLanguageSwitcher: () => h('button', { type: 'button' }, 'VoiceLanguage'),
}));

import {
  DESKTOP_SIDEBAR_AUTO_COLLAPSE_WIDTH,
  DESKTOP_SUBSESSION_AUTO_OPEN_MAX_WIDTH,
  createInitialDesktopSidebarState,
  getDesktopSidebarViewportWidth,
  isDesktopSidebarCollapsed,
  isDesktopSidebarNarrowViewport,
  openDesktopSidebar,
  reduceDesktopSidebarResize,
  shouldSuppressDesktopSubSessionAutoOpen,
  toggleDesktopSidebar,
} from '../src/desktop-sidebar-auto-collapse.js';
import { loadSidebarCollapsed, saveSidebarCollapsed } from '../src/components/Sidebar.js';

describe('desktop-sidebar-auto-collapse state machine', () => {
  const originalInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  const originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    if (originalInnerWidth) {
      Object.defineProperty(window, 'innerWidth', originalInnerWidth);
    }
    if (originalVisualViewport) {
      Object.defineProperty(window, 'visualViewport', originalVisualViewport);
    } else {
      delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    }
  });

  it('enforces exact 1200px sidebar and 1300px sub-session thresholds with safe fallback for invalid/mobile viewports', () => {
    expect(DESKTOP_SIDEBAR_AUTO_COLLAPSE_WIDTH).toBe(1200);
    expect(DESKTOP_SUBSESSION_AUTO_OPEN_MAX_WIDTH).toBe(1300);

    expect(isDesktopSidebarNarrowViewport(1200, false)).toBe(true);
    expect(isDesktopSidebarNarrowViewport(1201, false)).toBe(false);
    expect(isDesktopSidebarNarrowViewport(1280, false)).toBe(false);

    expect(shouldSuppressDesktopSubSessionAutoOpen(1300, false)).toBe(true);
    expect(shouldSuppressDesktopSubSessionAutoOpen(1301, false)).toBe(false);
    expect(shouldSuppressDesktopSubSessionAutoOpen(1200, false)).toBe(true);
    expect(shouldSuppressDesktopSubSessionAutoOpen(1201, false)).toBe(true);

    // Invalid/non-positive dimensions safely fall back to NOT suppressing/collapsing
    for (const invalid of [0, -100, Number.NaN, Number.POSITIVE_INFINITY, undefined, null]) {
      expect(isDesktopSidebarNarrowViewport(invalid, false)).toBe(false);
      expect(shouldSuppressDesktopSubSessionAutoOpen(invalid, false)).toBe(false);
    }

    // Mobile device layout never triggers desktop narrow rules
    expect(isDesktopSidebarNarrowViewport(390, true)).toBe(false);
    expect(isDesktopSidebarNarrowViewport(1200, true)).toBe(false);
    expect(shouldSuppressDesktopSubSessionAutoOpen(390, true)).toBe(false);
    expect(shouldSuppressDesktopSubSessionAutoOpen(1300, true)).toBe(false);
  });

  it('reads innerWidth safely and falls back to visualViewport width only when innerWidth is non-positive', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
    expect(getDesktopSidebarViewportWidth()).toBe(1280);

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 0 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: { width: 980 } });
    expect(getDesktopSidebarViewportWidth()).toBe(980);

    Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: { width: Number.NaN } });
    expect(getDesktopSidebarViewportWidth()).toBeUndefined();
  });

  it('auto-collapses open desktop sidebar at <=1200px and reopens at >1200px without polluting persisted manualCollapsed', () => {
    saveSidebarCollapsed(false);
    let state = createInitialDesktopSidebarState(loadSidebarCollapsed(), false, 1280);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(false);
    expect(state.manualCollapsed).toBe(false);

    state = reduceDesktopSidebarResize(state, false, 1200);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);
    expect(state.autoCollapsed).toBe(true);
    expect(state.manualCollapsed).toBe(false);
    saveSidebarCollapsed(state.manualCollapsed);
    expect(localStorage.getItem('sidebar_collapsed')).toBe('0');

    // Enlarging back to 1201px automatically restores open state
    state = reduceDesktopSidebarResize(state, false, 1201);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(false);
    expect(state.autoCollapsed).toBe(false);
    expect(state.manualCollapsed).toBe(false);
  });

  it('starts collapsed when opened in a narrow desktop window (<=1200px) and auto-opens once enlarged >1200px', () => {
    saveSidebarCollapsed(false);
    let state = createInitialDesktopSidebarState(loadSidebarCollapsed(), false, 900);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);
    expect(state.manualCollapsed).toBe(false);
    expect(localStorage.getItem('sidebar_collapsed')).toBe('0');

    // Reloading at narrow width does not persist manualCollapsed='1'
    state = reduceDesktopSidebarResize(state, false, 1201);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(false);
    expect(state.autoCollapsed).toBe(false);
  });

  it('never auto-opens after manual collapse across narrow->wide or wide->narrow->wide transitions', () => {
    let state = createInitialDesktopSidebarState(false, false, 1280);

    // User manually closes sidebar
    state = toggleDesktopSidebar(state, false, 1280);
    expect(state.manualCollapsed).toBe(true);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);
    saveSidebarCollapsed(state.manualCollapsed);
    expect(localStorage.getItem('sidebar_collapsed')).toBe('1');

    // Shrink then enlarge: stays manually collapsed
    state = reduceDesktopSidebarResize(state, false, 900);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);
    state = reduceDesktopSidebarResize(state, false, 1280);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);
    expect(state.manualCollapsed).toBe(true);

    // Initial narrow startup with persisted manualCollapsed=true also stays collapsed when enlarged
    const persistedNarrow = createInitialDesktopSidebarState(loadSidebarCollapsed(), false, 900);
    expect(isDesktopSidebarCollapsed(persistedNarrow, false)).toBe(true);
    const widened = reduceDesktopSidebarResize(persistedNarrow, false, 1280);
    expect(isDesktopSidebarCollapsed(widened, false)).toBe(true);

    // Only explicit user toggle re-opens it
    const reopened = toggleDesktopSidebar(widened, false, 1280);
    expect(reopened.manualCollapsed).toBe(false);
    expect(isDesktopSidebarCollapsed(reopened, false)).toBe(false);
  });

  it('supports temporary manual open during narrow auto-collapse, clears override at >1200px, and re-collapses on next narrow', () => {
    let state = createInitialDesktopSidebarState(false, false, 1280);
    state = reduceDesktopSidebarResize(state, false, 900);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);

    // User explicitly clicks expand while window is narrow
    state = toggleDesktopSidebar(state, false, 900);
    expect(state).toEqual({
      manualCollapsed: false,
      autoCollapsed: true,
      narrowManualOpen: true,
    });
    expect(isDesktopSidebarCollapsed(state, false)).toBe(false);

    // Further narrow resizes preserve temporary manual open
    state = reduceDesktopSidebarResize(state, false, 780);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(false);
    state = reduceDesktopSidebarResize(state, false, 1200);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(false);

    // Widening > 1200 clears temporary override while staying open
    state = reduceDesktopSidebarResize(state, false, 1201);
    expect(state).toEqual({
      manualCollapsed: false,
      autoCollapsed: false,
      narrowManualOpen: false,
    });
    expect(isDesktopSidebarCollapsed(state, false)).toBe(false);

    // Next narrow resize auto-collapses again cleanly
    state = reduceDesktopSidebarResize(state, false, 980);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);

    // Manually closing while narrow-expanded sets manualCollapsed=true so widening keeps it closed
    state = toggleDesktopSidebar(state, false, 980);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(false);
    state = toggleDesktopSidebar(state, false, 980);
    expect(state.manualCollapsed).toBe(true);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);
    state = reduceDesktopSidebarResize(state, false, 1280);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);
  });

  it('opens pinned desktop sidebar explicitly even when currently narrow and handles mobile transitions cleanly', () => {
    let state = createInitialDesktopSidebarState(true, false, 900);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);

    // Programmatic open (e.g. clicking pinned subsession) opens even when narrow and clears manualCollapsed
    state = openDesktopSidebar(state, false, 900);
    expect(state).toEqual({
      manualCollapsed: false,
      autoCollapsed: true,
      narrowManualOpen: true,
    });
    expect(isDesktopSidebarCollapsed(state, false)).toBe(false);

    // Widening then re-narrowing resumes auto-collapse cleanly
    state = reduceDesktopSidebarResize(state, false, 1250);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(false);
    state = reduceDesktopSidebarResize(state, false, 900);
    expect(isDesktopSidebarCollapsed(state, false)).toBe(true);

    // Mobile layout clears autoCollapsed/narrowManualOpen without changing manualCollapsed
    const mobileState = reduceDesktopSidebarResize(state, true, 390);
    expect(mobileState.autoCollapsed).toBe(false);
    expect(mobileState.narrowManualOpen).toBe(false);
    expect(isDesktopSidebarCollapsed(mobileState, true)).toBe(false);
    expect(vi.isFakeTimers()).toBe(false);
  });
});
