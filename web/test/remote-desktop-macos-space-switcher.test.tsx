/** @vitest-environment jsdom */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_MACOS_SPACE_DIRECTION } from '../src/remote-desktop-keyboard.js';
import {
  isPointOverRemoteDesktopOverlay,
  REMOTE_DESKTOP_POINTER_OVERLAY_CLASS,
} from '../src/remote-desktop-pointer-overlay.js';
import {
  REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT,
  RemoteDesktopMacSpaceSwitcher,
} from '../src/components/RemoteDesktopMacSpaceSwitcher.js';
import { MOBILE_KEY_TAP_FLASH_MS } from '../src/components/key-tap-flash.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('RemoteDesktopMacSpaceSwitcher', () => {
  it('renders overlay-guarded pill buttons, dispatches prev/next directions, and flashes .is-key-pressed', () => {
    vi.useFakeTimers();
    const onSwitchSpace = vi.fn();
    const { getByTestId, rerender } = render(
      <RemoteDesktopMacSpaceSwitcher
        inputEnabled={true}
        onSwitchSpace={onSwitchSpace}
      />,
    );

    const group = getByTestId('remote-desktop-macos-space-switcher');
    expect(group.getAttribute('role')).toBe('group');
    expect(group.getAttribute('aria-label')).toBe('remote_desktop.macos_space_switcher_label');
    expect(group.classList.contains('remote-desktop-macos-space-switcher')).toBe(true);
    expect(group.classList.contains(REMOTE_DESKTOP_POINTER_OVERLAY_CLASS)).toBe(true);
    expect(group.classList.contains('is-toolbar')).toBe(false);
    expect(group.classList.contains('is-elevated')).toBe(false);
    expect(group.getAttribute('data-placement')).toBe(REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT.OVERLAY);

    const prevBtn = group.querySelector('[data-space-direction="prev"]') as HTMLButtonElement;
    const nextBtn = group.querySelector('[data-space-direction="next"]') as HTMLButtonElement;
    expect(prevBtn.type).toBe('button');
    expect(nextBtn.type).toBe('button');
    expect(prevBtn.getAttribute('aria-label')).toBe('remote_desktop.macos_space_prev');
    expect(prevBtn.getAttribute('title')).toBe('remote_desktop.macos_space_prev');
    expect(nextBtn.getAttribute('aria-label')).toBe('remote_desktop.macos_space_next');
    expect(nextBtn.getAttribute('title')).toBe('remote_desktop.macos_space_next');
    expect(prevBtn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(nextBtn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(group.querySelector('.remote-desktop-macos-space-divider')?.getAttribute('aria-hidden')).toBe('true');

    // Window-level pointer hit-testing recognizes the capsule and its buttons as overlay UI.
    expect(isPointOverRemoteDesktopOverlay(10, 10, () => group)).toBe(true);
    expect(isPointOverRemoteDesktopOverlay(10, 10, () => prevBtn)).toBe(true);
    expect(isPointOverRemoteDesktopOverlay(10, 10, () => nextBtn)).toBe(true);

    // Press flash uses .is-key-pressed and clears automatically after MOBILE_KEY_TAP_FLASH_MS.
    fireEvent.pointerDown(prevBtn);
    expect(prevBtn.classList.contains('is-key-pressed')).toBe(true);
    fireEvent.click(prevBtn);
    expect(onSwitchSpace).toHaveBeenLastCalledWith(REMOTE_DESKTOP_MACOS_SPACE_DIRECTION.PREV);

    act(() => {
      vi.advanceTimersByTime(MOBILE_KEY_TAP_FLASH_MS + 10);
    });
    expect(prevBtn.classList.contains('is-key-pressed')).toBe(false);

    // Elevated state toggles cleanly for virtual-mouse mode.
    rerender(
      <RemoteDesktopMacSpaceSwitcher
        inputEnabled={true}
        elevated={true}
        onSwitchSpace={onSwitchSpace}
      />,
    );
    expect(group.classList.contains('is-elevated')).toBe(true);

    fireEvent.pointerDown(nextBtn);
    expect(nextBtn.classList.contains('is-key-pressed')).toBe(true);
    fireEvent.click(nextBtn);
    expect(onSwitchSpace).toHaveBeenLastCalledWith(REMOTE_DESKTOP_MACOS_SPACE_DIRECTION.NEXT);
    expect(onSwitchSpace).toHaveBeenCalledTimes(2);

    // Disabling input clears active flash and ignores clicks.
    rerender(
      <RemoteDesktopMacSpaceSwitcher
        inputEnabled={false}
        onSwitchSpace={onSwitchSpace}
      />,
    );
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(true);
    expect(nextBtn.classList.contains('is-key-pressed')).toBe(false);
    fireEvent.click(prevBtn);
    fireEvent.click(nextBtn);
    expect(onSwitchSpace).toHaveBeenCalledTimes(2);
  });

  it('supports placement="toolbar", suppresses is-elevated, keeps event isolation and tap flash', () => {
    vi.useFakeTimers();
    const onSwitchSpace = vi.fn();
    const parentClick = vi.fn();
    const parentMouseDown = vi.fn();
    const { getByTestId, rerender } = render(
      <div onClick={parentClick} onMouseDown={parentMouseDown}>
        <RemoteDesktopMacSpaceSwitcher
          placement={REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT.TOOLBAR}
          inputEnabled={true}
          elevated={true}
          onSwitchSpace={onSwitchSpace}
        />
      </div>,
    );

    const group = getByTestId('remote-desktop-macos-space-switcher');
    expect(group.classList.contains('remote-desktop-macos-space-switcher')).toBe(true);
    expect(group.classList.contains('is-toolbar')).toBe(true);
    expect(group.classList.contains('is-elevated')).toBe(false);
    expect(group.getAttribute('data-placement')).toBe(REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT.TOOLBAR);

    const prevBtn = group.querySelector('[data-space-direction="prev"]') as HTMLButtonElement;
    const nextBtn = group.querySelector('[data-space-direction="next"]') as HTMLButtonElement;
    const mousedown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    prevBtn.dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
    expect(parentMouseDown).not.toHaveBeenCalled();

    fireEvent.pointerDown(prevBtn);
    expect(prevBtn.classList.contains('is-key-pressed')).toBe(true);
    fireEvent.click(prevBtn);
    expect(onSwitchSpace).toHaveBeenLastCalledWith(REMOTE_DESKTOP_MACOS_SPACE_DIRECTION.PREV);
    expect(parentClick).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(MOBILE_KEY_TAP_FLASH_MS + 10);
    });
    expect(prevBtn.classList.contains('is-key-pressed')).toBe(false);

    fireEvent.click(nextBtn);
    expect(onSwitchSpace).toHaveBeenLastCalledWith(REMOTE_DESKTOP_MACOS_SPACE_DIRECTION.NEXT);
    expect(onSwitchSpace).toHaveBeenCalledTimes(2);

    rerender(
      <div onClick={parentClick} onMouseDown={parentMouseDown}>
        <RemoteDesktopMacSpaceSwitcher
          placement={REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT.TOOLBAR}
          inputEnabled={false}
          elevated={true}
          onSwitchSpace={onSwitchSpace}
        />
      </div>,
    );
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(true);
    expect(group.classList.contains('is-elevated')).toBe(false);
    fireEvent.click(prevBtn);
    expect(onSwitchSpace).toHaveBeenCalledTimes(2);
  });

  it('isolates pointer, mouse, wheel, keyboard, and context-menu events and prevents mousedown focus steal', () => {
    const onSwitchSpace = vi.fn();
    const stagePointer = vi.fn();
    const stageLostCapture = vi.fn();
    const stageGotCapture = vi.fn();
    const stageTouchEnd = vi.fn();
    const stageMouse = vi.fn();
    const stageWheel = vi.fn();
    const stageKey = vi.fn();
    const stageContext = vi.fn();
    const stageClick = vi.fn();

    const { getByTestId } = render(
      <div
        onPointerDown={stagePointer}
        onPointerMove={stagePointer}
        onPointerUp={stagePointer}
        onPointerCancel={stagePointer}
        onGotPointerCapture={stageGotCapture}
        onLostPointerCapture={stageLostCapture}
        onTouchEnd={stageTouchEnd}
        onMouseDown={stageMouse}
        onMouseMove={stageMouse}
        onMouseUp={stageMouse}
        onWheel={stageWheel}
        onKeyDown={stageKey}
        onKeyUp={stageKey}
        onContextMenu={stageContext}
        onClick={stageClick}
      >
        <RemoteDesktopMacSpaceSwitcher
          inputEnabled={true}
          onSwitchSpace={onSwitchSpace}
        />
      </div>,
    );

    const group = getByTestId('remote-desktop-macos-space-switcher');
    const prevBtn = group.querySelector('[data-space-direction="prev"]') as HTMLButtonElement;

    for (const target of [group, prevBtn]) {
      const mousedown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      target.dispatchEvent(mousedown);
      expect(mousedown.defaultPrevented).toBe(true);

      const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      target.dispatchEvent(contextMenu);
      expect(contextMenu.defaultPrevented).toBe(true);

      fireEvent.pointerDown(target);
      fireEvent.pointerMove(target);
      fireEvent.pointerUp(target);
      fireEvent.pointerCancel(target);
      // Preact binds camelCase event names in jsdom when the IDL prop is absent.
      const gotCaptureName = 'ongotpointercapture' in target ? 'gotpointercapture' : 'GotPointerCapture';
      const lostCaptureName = 'onlostpointercapture' in target ? 'lostpointercapture' : 'LostPointerCapture';
      target.dispatchEvent(new Event(gotCaptureName, { bubbles: true }));
      target.dispatchEvent(new Event(lostCaptureName, { bubbles: true }));
      target.dispatchEvent(new Event('touchend', { bubbles: true }));
      fireEvent.mouseMove(target);
      fireEvent.mouseUp(target);
      fireEvent.wheel(target);
      const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      target.dispatchEvent(enterEvent);
      expect(enterEvent.defaultPrevented).toBe(false);
      fireEvent.keyUp(target, { key: 'Enter' });
    }

    // Clicking the container gap must neither trigger onSwitchSpace nor bubble to the stage.
    fireEvent.click(group);
    expect(onSwitchSpace).not.toHaveBeenCalled();

    fireEvent.click(prevBtn);
    expect(onSwitchSpace).toHaveBeenCalledTimes(1);
    expect(stagePointer).not.toHaveBeenCalled();
    expect(stageGotCapture).not.toHaveBeenCalled();
    expect(stageLostCapture).not.toHaveBeenCalled();
    expect(stageTouchEnd).not.toHaveBeenCalled();
    expect(stageMouse).not.toHaveBeenCalled();
    expect(stageWheel).not.toHaveBeenCalled();
    expect(stageKey).not.toHaveBeenCalled();
    expect(stageContext).not.toHaveBeenCalled();
    expect(stageClick).not.toHaveBeenCalled();
  });

  it('keeps dark/light glass CSS contracts, non-overlapping virtual-mouse clearance, and 7-locale i18n keys', () => {
    const darkCss = readStylesheetWithImports(resolve(WEB_ROOT, 'src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(WEB_ROOT, 'src/styles-light.css'));

    expect(darkCss).toMatch(/\.remote-desktop-macos-space-switcher\s*\{[^}]*backdrop-filter:\s*blur\(14px\)/);
    expect(darkCss).toMatch(/\.remote-desktop-macos-space-switcher\.is-elevated\s*\{[^}]*bottom:\s*(\d+)px/);
    const elevatedBottom = Number(
      darkCss.match(/\.remote-desktop-macos-space-switcher\.is-elevated\s*\{[^}]*bottom:\s*(\d+)px/)![1],
    );
    // .remote-desktop-virtual-mouse top = 12 (bottom) + 48 + 58 (rows) + 8 (gap) + 16 (pad) + 2 (border) = 144px
    expect(elevatedBottom).toBeGreaterThanOrEqual(152);
    expect(darkCss).toContain('.remote-desktop-macos-space-btn:is(:active, .is-key-pressed):not(:disabled)');
    expect(darkCss).toMatch(/@media \(pointer: coarse\)\s*\{[\s\S]*\.remote-desktop-macos-space-switcher\s*\{/);
    expect(darkCss).toMatch(/@media \(pointer: coarse\)\s*\{[\s\S]*\.remote-desktop-macos-space-switcher\s*\{/);
    const reducedMotionMatch = darkCss.match(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.remote-desktop-macos-space-switcher,\s*\.remote-desktop-macos-space-btn\s*\{([^}]*)\}\s*\.remote-desktop-macos-space-btn:is\(:active,\s*\.is-key-pressed\):not\(:disabled\)\s*\{([^}]*)\}\s*\}/,
    );
    expect(reducedMotionMatch, 'reduced-motion rule must keep switcher centering transform intact').toBeTruthy();
    expect(reducedMotionMatch![1]).toContain('transition: none');
    expect(reducedMotionMatch![1]).not.toContain('transform:');
    expect(reducedMotionMatch![2]).toContain('transform: none');
    expect(darkCss).toContain(':is(html.native-ios-mac, html.native-mac-desktop) .remote-desktop-macos-space-switcher');
    expect(darkCss).toContain('html[data-native-platform="ios"] .remote-desktop-macos-space-switcher');

    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-macos-space-switcher');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-macos-space-btn:is(:active, .is-key-pressed):not(:disabled)');

    expect(darkCss).toMatch(/\.remote-desktop-toolbar\s+\.remote-desktop-macos-space-switcher\.is-toolbar\s*\{[^}]*position:\s*static/);
    expect(darkCss).toMatch(/\.remote-desktop-toolbar\s+\.remote-desktop-macos-space-switcher\.is-toolbar\s*\{[^}]*backdrop-filter:\s*none/);
    expect(darkCss).toMatch(/\.remote-desktop-toolbar\s+\.remote-desktop-macos-space-switcher\.is-toolbar\s*\{[^}]*opacity:\s*1/);
    expect(darkCss).toMatch(/\.remote-desktop-toolbar\s+\.remote-desktop-macos-space-switcher\.is-toolbar\s*\{[^}]*min-height:\s*28px/);
    expect(darkCss).toMatch(/\.remote-desktop-toolbar\s+\.remote-desktop-macos-space-switcher\.is-toolbar\s*\{[^}]*border-radius:\s*8px/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.remote-desktop-toolbar\s+\.remote-desktop-macos-space-switcher\.is-toolbar\s*\{[^}]*backdrop-filter:\s*none/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.remote-desktop-toolbar\s+\.remote-desktop-macos-space-switcher\.is-toolbar\s*\{[^}]*opacity:\s*1/);
    expect(lightCss).toContain('.remote-desktop-macos-space-switcher:not(.is-toolbar),');
    expect(darkCss).toMatch(/\.remote-desktop-toolbar-shell\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*rd-toolbar;/);
    expect(darkCss).toMatch(/@container\s+rd-toolbar\s*\(max-width:\s*820px\)\s*\{\s*\.remote-desktop-toolbar\s+\.remote-desktop-macos-space-switcher\.is-toolbar\s*\{\s*order:\s*-1;/);

    for (const locale of LOCALES) {
      const json = JSON.parse(readFileSync(resolve(WEB_ROOT, `src/i18n/locales/${locale}.json`), 'utf8')) as {
        remote_desktop?: Record<string, string>;
      };
      for (const key of ['macos_space_switcher_label', 'macos_space_prev', 'macos_space_next'] as const) {
        expect(json.remote_desktop?.[key], `${locale} missing remote_desktop.${key}`).toBeTruthy();
      }
    }
  });

  it('stays centered and clear of the keyboard trigger at 320px coarse-pointer with prefers-reduced-motion in real Chromium', async (ctx) => {
    const { chromium } = await import('playwright-core');
    const executablePath = chromium.executablePath();
    if (!executablePath || !existsSync(executablePath)) {
      ctx.skip();
      return;
    }
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const darkCss = readStylesheetWithImports(resolve(WEB_ROOT, 'src/styles.css'));
      const lightCss = readStylesheetWithImports(resolve(WEB_ROOT, 'src/styles-light.css'));

      for (const theme of ['dark', 'light'] as const) {
        for (const reducedMotion of ['no-preference', 'reduce'] as const) {
          const context = await browser.newContext({
            viewport: { width: 320, height: 568 },
            hasTouch: true,
            isMobile: true,
            reducedMotion,
          });
          const page = await context.newPage();
          await page.setContent(`<!doctype html>
            <html data-theme="${theme}">
              <head><style>${darkCss}\n${lightCss}</style></head>
              <body style="margin:0">
                <div class="remote-desktop-stage" style="position:relative;width:320px;height:400px;">
                  <div class="remote-desktop-macos-space-switcher remote-desktop-pointer-overlay" data-testid="switcher">
                    <button type="button" class="remote-desktop-macos-space-btn" data-space-direction="prev"></button>
                    <span class="remote-desktop-macos-space-divider"></span>
                    <button type="button" class="remote-desktop-macos-space-btn" data-space-direction="next"></button>
                  </div>
                  <button type="button" class="remote-desktop-keyboard-trigger" data-testid="kb">⌨</button>
                </div>
              </body>
            </html>`);

          const metrics = await page.evaluate(() => {
            const stage = document.querySelector('.remote-desktop-stage')!.getBoundingClientRect();
            const pill = document.querySelector('[data-testid="switcher"]')!.getBoundingClientRect();
            const kb = document.querySelector('[data-testid="kb"]')!.getBoundingClientRect();
            return {
              stageCenter: stage.left + stage.width / 2,
              pillCenter: (pill.left + pill.right) / 2,
              pillRight: pill.right,
              kbLeft: kb.left,
            };
          });
          expect(
            Math.abs(metrics.pillCenter - metrics.stageCenter),
            `theme=${theme} reducedMotion=${reducedMotion} pill centering`,
          ).toBeLessThanOrEqual(1);
          expect(
            metrics.pillRight,
            `theme=${theme} reducedMotion=${reducedMotion} pill must stay left of keyboard trigger`,
          ).toBeLessThan(metrics.kbLeft);
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  });

  it('stays visible, static, crisp, and non-overlapping in the desktop primary toolbar across wide, narrow, and coarse-pointer viewports in real Chromium', async (ctx) => {
    const { chromium } = await import('playwright-core');
    const executablePath = chromium.executablePath();
    if (!executablePath || !existsSync(executablePath)) {
      ctx.skip();
      return;
    }
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const darkCss = readStylesheetWithImports(resolve(WEB_ROOT, 'src/styles.css'));
      const lightCss = readStylesheetWithImports(resolve(WEB_ROOT, 'src/styles-light.css'));
      const cases = [
        { label: 'wide-desktop', width: 1280, height: 800, hasTouch: false, isMobile: false, narrow: false },
        { label: 'narrow-desktop', width: 640, height: 700, hasTouch: false, isMobile: false, narrow: true },
        { label: 'coarse-desktop', width: 1024, height: 768, hasTouch: true, isMobile: true, narrow: false },
      ] as const;

      for (const theme of ['dark', 'light'] as const) {
        for (const vc of cases) {
          const context = await browser.newContext({
            viewport: { width: vc.width, height: vc.height },
            hasTouch: vc.hasTouch,
            isMobile: vc.isMobile,
          });
          const page = await context.newPage();
          await page.setContent(`<!doctype html>
            <html data-theme="${theme}">
              <head><style>${darkCss}\n${lightCss}</style></head>
              <body style="margin:0">
                <section class="remote-desktop-panel" style="display:flex;flex-direction:column;width:100vw;height:100vh;">
                  <div class="remote-desktop-toolbar-shell">
                    <div class="remote-desktop-toolbar">
                      <div class="remote-desktop-toolbar-primary">
                        <div class="remote-desktop-display-tabs" role="tablist">
                          <button type="button" role="tab" aria-selected="true">Display 1</button>
                        </div>
                        <div class="remote-desktop-macos-space-switcher remote-desktop-pointer-overlay is-toolbar" data-testid="switcher" data-placement="toolbar" role="group">
                          <button type="button" class="remote-desktop-macos-space-btn" data-space-direction="prev"></button>
                          <span class="remote-desktop-macos-space-divider" aria-hidden="true"></span>
                          <button type="button" class="remote-desktop-macos-space-btn" data-space-direction="next"></button>
                        </div>
                        <div class="remote-desktop-mode-switch" role="group">
                          <button type="button" aria-pressed="false">View</button>
                          <button type="button" aria-pressed="true">Control</button>
                        </div>
                      </div>
                      <button type="button" class="remote-desktop-tools-trigger" data-testid="tools-trigger">···</button>
                      <div class="remote-desktop-toolbar-secondary" data-testid="secondary">
                        <button type="button">Audio</button>
                      </div>
                    </div>
                  </div>
                  <div class="remote-desktop-stage" data-testid="stage" style="position:relative;flex:1 1 auto;"></div>
                </section>
              </body>
            </html>`);

          const metrics = await page.evaluate(() => {
            const toolbar = document.querySelector('.remote-desktop-toolbar')!;
            const toolbarRect = toolbar.getBoundingClientRect();
            const primary = document.querySelector('.remote-desktop-toolbar-primary')!;
            const modeSwitch = document.querySelector('.remote-desktop-mode-switch')!;
            const modeRect = modeSwitch.getBoundingClientRect();
            const secondary = document.querySelector('[data-testid="secondary"]')!;
            const toolsTrigger = document.querySelector('[data-testid="tools-trigger"]')!;
            const stage = document.querySelector('[data-testid="stage"]')!.getBoundingClientRect();
            const switcher = document.querySelector('[data-testid="switcher"]')!;
            const switcherRect = switcher.getBoundingClientRect();
            const btn = switcher.querySelector('.remote-desktop-macos-space-btn')!;
            const btnRect = btn.getBoundingClientRect();
            const style = getComputedStyle(switcher);
            const secondaryStyle = getComputedStyle(secondary);
            const triggerStyle = getComputedStyle(toolsTrigger);
            return {
              inPrimary: primary.contains(switcher),
              inSecondary: secondary.contains(switcher),
              position: style.position,
              opacity: style.opacity,
              backdropFilter: style.backdropFilter,
              switcherRect: {
                top: switcherRect.top,
                bottom: switcherRect.bottom,
                left: switcherRect.left,
                right: switcherRect.right,
                width: switcherRect.width,
                height: switcherRect.height,
              },
              btnHeight: btnRect.height,
              modeHeight: modeRect.height,
              toolbarRect: { top: toolbarRect.top, bottom: toolbarRect.bottom },
              stageTop: stage.top,
              secondaryDisplay: secondaryStyle.display,
              triggerDisplay: triggerStyle.display,
            };
          });

          const tag = `theme=${theme} viewport=${vc.label}`;
          expect(metrics.inPrimary, tag).toBe(true);
          expect(metrics.inSecondary, tag).toBe(false);
          expect(metrics.position, tag).toBe('static');
          expect(metrics.opacity, tag).toBe('1');
          expect(metrics.backdropFilter, tag).toBe('none');
          expect(metrics.switcherRect.width, tag).toBeGreaterThan(0);
          expect(metrics.switcherRect.height, tag).toBeGreaterThan(0);
          expect(Math.abs(metrics.switcherRect.height - metrics.modeHeight), `${tag} height matches sibling group`).toBeLessThanOrEqual(2);
          expect(Math.abs(metrics.btnHeight - 28), `${tag} button height stays 28px`).toBeLessThanOrEqual(2);
          expect(metrics.switcherRect.top, tag).toBeGreaterThanOrEqual(metrics.toolbarRect.top - 1);
          expect(metrics.switcherRect.bottom, tag).toBeLessThanOrEqual(metrics.toolbarRect.bottom + 1);
          expect(metrics.switcherRect.bottom, `${tag} must not overlap stage`).toBeLessThanOrEqual(metrics.stageTop + 0.5);
          if (vc.narrow) {
            expect(metrics.secondaryDisplay, tag).toBe('none');
            expect(metrics.triggerDisplay, tag).not.toBe('none');
          }
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  });

  it('keeps both KVM and multi-display desktop Space switcher buttons visible and hit-testable across narrow windows, floating panels, and locales in real Chromium', async (ctx) => {
    const { chromium } = await import('playwright-core');
    const executablePath = chromium.executablePath();
    if (!executablePath || !existsSync(executablePath)) {
      ctx.skip();
      return;
    }
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const darkCss = readStylesheetWithImports(resolve(WEB_ROOT, 'src/styles.css'));
      const lightCss = readStylesheetWithImports(resolve(WEB_ROOT, 'src/styles-light.css'));
      const localeData = Object.fromEntries(
        LOCALES.map((loc) => [
          loc,
          JSON.parse(readFileSync(resolve(WEB_ROOT, `src/i18n/locales/${loc}.json`), 'utf8')) as {
            remote_desktop: Record<string, string>;
            kvm: Record<string, string>;
          },
        ]),
      );

      const assertButtonsVisibleAndHittable = async (
        page: import('playwright-core').Page,
        tag: string,
        opts: { expectLeadingOrder: boolean; panelSelector: string; precedingSelector: string },
      ) => {
        const result = await page.evaluate(({ panelSelector, precedingSelector }) => {
          const panel = document.querySelector(panelSelector)!.getBoundingClientRect();
          const toolbar = document.querySelector('.remote-desktop-toolbar')!.getBoundingClientRect();
          const primary = document.querySelector('.remote-desktop-toolbar-primary')!.getBoundingClientRect();
          const preceding = document.querySelector(precedingSelector)!.getBoundingClientRect();
          const switcher = document.querySelector('[data-testid="switcher"]')!;
          const switcherRect = switcher.getBoundingClientRect();
          const prev = switcher.querySelector('[data-space-direction="prev"]')!;
          const next = switcher.querySelector('[data-space-direction="next"]')!;
          const prevRect = prev.getBoundingClientRect();
          const nextRect = next.getBoundingClientRect();
          const clipLeft = Math.max(0, panel.left, toolbar.left, primary.left);
          const clipRight = Math.min(window.innerWidth, panel.right, toolbar.right, primary.right);
          const clipTop = Math.max(0, panel.top, toolbar.top, primary.top);
          const clipBottom = Math.min(window.innerHeight, panel.bottom, toolbar.bottom, primary.bottom);
          const hit = (el: Element, r: DOMRect) => {
            const cx = (r.left + r.right) / 2;
            const cy = (r.top + r.bottom) / 2;
            const topEl = document.elementFromPoint(cx, cy);
            return topEl === el || el.contains(topEl);
          };
          return {
            order: getComputedStyle(switcher).order,
            precedingLeft: preceding.left,
            precedingRight: preceding.right,
            switcherLeft: switcherRect.left,
            clipLeft,
            clipRight,
            clipTop,
            clipBottom,
            prevRect: { left: prevRect.left, right: prevRect.right, top: prevRect.top, bottom: prevRect.bottom },
            nextRect: { left: nextRect.left, right: nextRect.right, top: nextRect.top, bottom: nextRect.bottom },
            prevHit: hit(prev, prevRect),
            nextHit: hit(next, nextRect),
          };
        }, { panelSelector: opts.panelSelector, precedingSelector: opts.precedingSelector });

        expect(result.order, tag).toBe(opts.expectLeadingOrder ? '-1' : '0');
        if (opts.expectLeadingOrder) {
          expect(result.switcherLeft, `${tag} must appear before preceding group when narrow`).toBeLessThan(result.precedingLeft);
        } else {
          expect(result.switcherLeft, `${tag} must stay after preceding group when wide`).toBeGreaterThanOrEqual(result.precedingRight - 1);
        }
        for (const [name, rect, hitOk] of [
          ['prev', result.prevRect, result.prevHit],
          ['next', result.nextRect, result.nextHit],
        ] as const) {
          expect(rect.left, `${tag} ${name}.left`).toBeGreaterThanOrEqual(result.clipLeft - 0.5);
          expect(rect.right, `${tag} ${name}.right`).toBeLessThanOrEqual(result.clipRight + 0.5);
          expect(rect.top, `${tag} ${name}.top`).toBeGreaterThanOrEqual(result.clipTop - 0.5);
          expect(rect.bottom, `${tag} ${name}.bottom`).toBeLessThanOrEqual(result.clipBottom + 0.5);
          expect(hitOk, `${tag} ${name} center must be hit by elementFromPoint`).toBe(true);
        }
      };

      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      await page.setContent(`<!doctype html>
        <html data-theme="dark">
          <head><style>${darkCss}\n${lightCss}</style></head>
          <body style="margin:0"></body>
        </html>`);

      const kvmCases = [
        { label: 'zhCN-520', locale: 'zh-CN', theme: 'dark', vw: 520, vh: 700, panelW: 520, leading: true },
        { label: 'en-520', locale: 'en', theme: 'light', vw: 520, vh: 700, panelW: 520, leading: true },
        { label: 'ru-float-340-in-1280', locale: 'ru', theme: 'dark', vw: 1280, vh: 800, panelW: 340, leading: true },
        { label: 'zhCN-float-340-in-1280', locale: 'zh-CN', theme: 'light', vw: 1280, vh: 800, panelW: 340, leading: true },
        { label: 'en-float-340-in-1280', locale: 'en', theme: 'dark', vw: 1280, vh: 800, panelW: 340, leading: true },
        { label: 'ru-default-960', locale: 'ru', theme: 'dark', vw: 960, vh: 640, panelW: 960, leading: false },
        { label: 'en-wide-1280', locale: 'en', theme: 'light', vw: 1280, vh: 800, panelW: 1280, leading: false },
        ...LOCALES.map((loc) => ({
          label: `${loc}-640`,
          locale: loc,
          theme: 'dark' as const,
          vw: 640,
          vh: 700,
          panelW: 640,
          leading: true,
        })),
      ] as const;

      for (const tc of kvmCases) {
        const loc = localeData[tc.locale]!;
        const autoLabel = `${loc.kvm.target_os_auto} (${loc.kvm.target_os_macos})`;
        await page.setViewportSize({ width: tc.vw, height: tc.vh });
        await page.evaluate(({ theme, html }) => {
          document.documentElement.dataset.theme = theme;
          document.body.innerHTML = html;
        }, {
          theme: tc.theme,
          html: `
            <section class="remote-desktop-panel kvm-remote-desktop-panel" data-testid="panel" style="display:flex;flex-direction:column;width:${tc.panelW}px;height:400px;">
              <div class="remote-desktop-toolbar-shell">
                <div class="remote-desktop-toolbar">
                  <div class="remote-desktop-toolbar-primary">
                    <div class="remote-desktop-mode-switch" role="group">
                      <button type="button">${loc.remote_desktop.view_mode}</button>
                      <button type="button" aria-pressed="true">${loc.remote_desktop.control_mode}</button>
                    </div>
                    <div class="remote-desktop-quality-switch kvm-codec-switch" role="group">
                      <button type="button">${loc.kvm.codec_auto}</button>
                      <button type="button">${loc.kvm.codec_mjpeg}</button>
                      <button type="button">${loc.kvm.codec_h264}</button>
                    </div>
                    <div class="remote-desktop-quality-switch kvm-target-os-switch" role="group" data-testid="target-os">
                      <button type="button" aria-pressed="true">${autoLabel}</button>
                      <button type="button">${loc.kvm.target_os_windows}</button>
                      <button type="button">${loc.kvm.target_os_macos}</button>
                      <button type="button">${loc.kvm.target_os_linux}</button>
                    </div>
                    <div class="remote-desktop-macos-space-switcher remote-desktop-pointer-overlay is-toolbar" data-testid="switcher" data-placement="toolbar" role="group">
                      <button type="button" class="remote-desktop-macos-space-btn" data-space-direction="prev"></button>
                      <span class="remote-desktop-macos-space-divider" aria-hidden="true"></span>
                      <button type="button" class="remote-desktop-macos-space-btn" data-space-direction="next"></button>
                    </div>
                    <div class="remote-desktop-view-switch" role="group">
                      <button type="button" aria-pressed="true">${loc.remote_desktop.fit}</button>
                      <button type="button">${loc.remote_desktop.actual_size}</button>
                    </div>
                  </div>
                  <button type="button" class="remote-desktop-tools-trigger">···</button>
                  <div class="remote-desktop-toolbar-secondary">
                    <button type="button">${loc.remote_desktop.fullscreen}</button>
                  </div>
                </div>
              </div>
              <div class="remote-desktop-stage" style="position:relative;flex:1 1 auto;"></div>
            </section>`,
        });
        await assertButtonsVisibleAndHittable(page, `kvm-${tc.label}`, {
          expectLeadingOrder: tc.leading,
          panelSelector: '[data-testid="panel"]',
          precedingSelector: '[data-testid="target-os"]',
        });
      }

      const rdCases = [
        { label: '4disp-640', vw: 640, vh: 700, panelW: 640, leading: true },
        { label: '4disp-float-640-in-1920', vw: 1920, vh: 1080, panelW: 640, leading: true },
        { label: '6disp-float-850-in-1920', vw: 1920, vh: 1080, panelW: 850, leading: false },
        { label: '6disp-wide-1200', vw: 1200, vh: 800, panelW: 1200, leading: false },
      ] as const;

      for (const tc of rdCases) {
        await page.setViewportSize({ width: tc.vw, height: tc.vh });
        await page.evaluate(({ html }) => {
          document.documentElement.dataset.theme = 'dark';
          document.body.innerHTML = html;
        }, {
          html: `
            <section class="remote-desktop-panel" data-testid="panel" style="display:flex;flex-direction:column;width:${tc.panelW}px;height:400px;">
              <div class="remote-desktop-toolbar-shell">
                <div class="remote-desktop-toolbar">
                  <div class="remote-desktop-toolbar-primary">
                    <div class="remote-desktop-display-tabs" role="tablist" data-testid="display-tabs">
                      <button type="button" role="tab" aria-selected="true">Built-in Retina Display</button>
                      <button type="button" role="tab">External Studio Display</button>
                      <button type="button" role="tab">Secondary 4K Monitor</button>
                      <button type="button" role="tab">Vertical Reference</button>
                      <button type="button" role="tab">Sidecar iPad Pro</button>
                      <button type="button" role="tab">Virtual Workspace 6</button>
                    </div>
                    <div class="remote-desktop-macos-space-switcher remote-desktop-pointer-overlay is-toolbar" data-testid="switcher" data-placement="toolbar" role="group">
                      <button type="button" class="remote-desktop-macos-space-btn" data-space-direction="prev"></button>
                      <span class="remote-desktop-macos-space-divider" aria-hidden="true"></span>
                      <button type="button" class="remote-desktop-macos-space-btn" data-space-direction="next"></button>
                    </div>
                    <div class="remote-desktop-mode-switch" role="group">
                      <button type="button">View</button>
                      <button type="button" aria-pressed="true">Control</button>
                    </div>
                  </div>
                  <button type="button" class="remote-desktop-tools-trigger">···</button>
                  <div class="remote-desktop-toolbar-secondary">
                    <button type="button">Audio</button>
                  </div>
                </div>
              </div>
              <div class="remote-desktop-stage" style="position:relative;flex:1 1 auto;"></div>
            </section>`,
        });
        await assertButtonsVisibleAndHittable(page, `rd-${tc.label}`, {
          expectLeadingOrder: tc.leading,
          panelSelector: '[data-testid="panel"]',
          precedingSelector: '[data-testid="display-tabs"]',
        });
      }
      await context.close();
    } finally {
      await browser.close();
    }
  }, 30_000);
});
