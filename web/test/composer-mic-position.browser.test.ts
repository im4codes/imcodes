/**
 * @vitest-environment node
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readStylesheetWithImports } from './helpers/read-css.js';

const MIC_GEOMETRY_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body>
  <div id="app">
    <div class="layout" data-testid="layout">
      <main class="main">
        <div class="controls-wrapper">
          <div class="controls" data-testid="controls">
            <div class="controls-composer" data-testid="composer">
              <div class="controls-input" data-testid="input" contenteditable="true" role="textbox"></div>
              <div class="controls-composer-trailing-actions" data-testid="trailing">
                <button type="button" class="btn btn-voice btn-voice-embedded" data-testid="mob-mic">M</button>
                <button type="button" class="btn btn-voice btn-attachment-embedded" data-testid="mob-attach">+</button>
              </div>
            </div>
            <button type="button" class="btn btn-voice" data-testid="upload">U</button>
            <button type="button" class="btn btn-voice" data-voice-trigger="desktop" data-testid="desktop-mic">M</button>
            <button type="button" class="btn btn-primary" data-testid="send">Send</button>
          </div>
        </div>
      </main>
    </div>
  </div>
</body>
</html>`;

interface RectSnapshot {
  left: number;
  top: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

describe('Composer mic stationary geometry in real Chromium', () => {
  it('keeps mic rect and center stationary across unfocused, focused, typing, and active recording states on Desktop (1280px), iPad (820px), and Mobile (390px)', { timeout: 30000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(here, '../src/styles.css'));

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();

      async function measureMicRect(selector: string, anchorSelector: string): Promise<RectSnapshot> {
        return page.evaluate(({ sel, anchorSel }) => {
          const el = document.querySelector(sel) as HTMLElement;
          const anchor = document.querySelector(anchorSel) as HTMLElement;
          const r = el.getBoundingClientRect();
          const ar = anchor.getBoundingClientRect();
          const left = r.left - ar.left;
          const top = r.top - ar.top;
          return {
            left,
            top,
            width: r.width,
            height: r.height,
            cx: left + r.width / 2,
            cy: top + r.height / 2,
          };
        }, { sel: selector, anchorSel: anchorSelector });
      }

      // 1. Desktop (1280x800) & iPad (820x1024): desktop toolbar mic stays stationary
      for (const vp of [{ width: 1280, height: 800 }, { width: 820, height: 1024 }]) {
        await page.setViewportSize(vp);
        await page.setContent(MIC_GEOMETRY_HTML);
        await page.addStyleTag({ content: css });
        await page.evaluate(() => {
          const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
          trailing.remove();
        });

        const base = await measureMicRect('[data-testid="desktop-mic"]', '[data-testid="controls"]');

        // Focused + inline-ready
        await page.evaluate(() => {
          const mic = document.querySelector('[data-testid="desktop-mic"]')!;
          mic.classList.add('btn-voice-inline-ready');
        });
        const focused = await measureMicRect('[data-testid="desktop-mic"]', '[data-testid="controls"]');

        // Typing + inline-active
        await page.evaluate(() => {
          const input = document.querySelector('[data-testid="input"]')!;
          input.textContent = 'hello world';
          const mic = document.querySelector('[data-testid="desktop-mic"]')!;
          mic.classList.remove('btn-voice-inline-ready');
          mic.classList.add('btn-voice-inline-active');
        });
        const active = await measureMicRect('[data-testid="desktop-mic"]', '[data-testid="controls"]');

        for (const next of [focused, active]) {
          expect(Math.abs(next.cx - base.cx)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(next.cy - base.cy)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(next.width - base.width)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(next.height - base.height)).toBeLessThanOrEqual(0.5);
        }
      }

      // 2. Mobile (390x844) with fixed 64px composer: all 3 buttons (mic + upload + send) present by default and aligned flush right (no blank gap)
      await page.setViewportSize({ width: 390, height: 844 });
      await page.setContent(MIC_GEOMETRY_HTML);
      await page.addStyleTag({ content: css });
      await page.evaluate(() => {
        for (const sel of ['[data-testid="upload"]', '[data-testid="desktop-mic"]', '[data-testid="send"]']) {
          document.querySelector(sel)?.remove();
        }
        const composer = document.querySelector('[data-testid="composer"]') as HTMLElement;
        const input = document.querySelector('[data-testid="input"]') as HTMLElement;
        const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
        composer.style.height = '64px';
        input.style.height = '64px';
        composer.classList.add('controls-composer-with-trailing', 'controls-composer-with-send-compact');
        input.classList.add('controls-input-with-trailing', 'controls-input-with-trailing-3');
        const send = document.createElement('button');
        send.type = 'button';
        send.className = 'btn btn-primary btn-send-embedded-compact';
        send.setAttribute('data-testid', 'mob-send');
        send.disabled = true;
        send.textContent = '↑';
        trailing.appendChild(send);
      });

      const mobBase = await measureMicRect('[data-testid="mob-mic"]', '[data-testid="composer"]');
      const mobSendBase = await measureMicRect('[data-testid="mob-send"]', '[data-testid="composer"]');
      expect(mobBase.width).toBe(28);
      expect(mobBase.height).toBe(28);

      const defaultFlushMetrics = await page.evaluate(() => {
        const composer = document.querySelector('[data-testid="composer"]') as HTMLElement;
        const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
        const send = document.querySelector('[data-testid="mob-send"]') as HTMLElement;
        const input = document.querySelector('[data-testid="input"]') as HTMLElement;
        const composerRect = composer.getBoundingClientRect();
        const trailingRect = trailing.getBoundingClientRect();
        const sendRect = send.getBoundingClientRect();
        return {
          trailingPaddingRight: getComputedStyle(trailing).paddingRight,
          trailingRightInset: composerRect.right - trailingRect.right,
          sendGapToTrailingRight: trailingRect.right - sendRect.right,
          inputPaddingRight: Number.parseFloat(getComputedStyle(input).paddingRight || '0'),
          neededRight: input.getBoundingClientRect().right - trailingRect.left,
        };
      });
      expect(defaultFlushMetrics.trailingPaddingRight).toBe('0px');
      expect(Math.abs(defaultFlushMetrics.trailingRightInset - 5)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(defaultFlushMetrics.sendGapToTrailingRight)).toBeLessThanOrEqual(0.5);
      expect(defaultFlushMetrics.inputPaddingRight).toBeGreaterThanOrEqual(defaultFlushMetrics.neededRight);

      // Focus -> switch mic to compact inline-ready (both mic & send remain stationary)
      await page.evaluate(() => {
        const mic = document.querySelector('[data-testid="mob-mic"]') as HTMLElement;
        const send = document.querySelector('[data-testid="mob-send"]') as HTMLButtonElement;
        mic.classList.add('btn-voice-embedded-compact', 'btn-voice-inline-ready');
        send.disabled = false;
      });
      const mobFocused = await measureMicRect('[data-testid="mob-mic"]', '[data-testid="composer"]');
      const mobSendFocused = await measureMicRect('[data-testid="mob-send"]', '[data-testid="composer"]');

      // Active recording state
      await page.evaluate(() => {
        const mic = document.querySelector('[data-testid="mob-mic"]') as HTMLElement;
        mic.classList.remove('btn-voice-inline-ready');
        mic.classList.add('btn-voice-inline-active');
      });
      const mobActive = await measureMicRect('[data-testid="mob-mic"]', '[data-testid="composer"]');

      for (const next of [mobFocused, mobActive]) {
        expect(Math.abs(next.cx - mobBase.cx)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(next.cy - mobBase.cy)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(next.width - mobBase.width)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(next.height - mobBase.height)).toBeLessThanOrEqual(0.5);
      }
      expect(Math.abs(mobSendFocused.cx - mobSendBase.cx)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(mobSendFocused.cy - mobSendBase.cy)).toBeLessThanOrEqual(0.5);

      // Verify send-only (trailing-1, no voice / no upload) and expanded mobile remain flush right & clear text
      const edgeMetrics = await page.evaluate(() => {
        const composer = document.querySelector('[data-testid="composer"]') as HTMLElement;
        const input = document.querySelector('[data-testid="input"]') as HTMLElement;
        const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
        const send = document.querySelector('[data-testid="mob-send"]') as HTMLElement;
        composer.classList.add('controls-composer-mobile-expanded');
        const expandedBorderRight = Number.parseFloat(getComputedStyle(composer).borderRightWidth || '0');
        const expandedComputedRight = getComputedStyle(trailing).right;
        const expandedRightInset = composer.getBoundingClientRect().right - trailing.getBoundingClientRect().right;
        const expandedPaddingRight = getComputedStyle(trailing).paddingRight;
        composer.classList.remove('controls-composer-mobile-expanded');
        document.querySelector('[data-testid="mob-mic"]')?.remove();
        document.querySelector('[data-testid="mob-attach"]')?.remove();
        input.classList.remove('controls-input-with-trailing-3');
        input.classList.add('controls-input-with-trailing-1');
        const sendOnlyInputPadding = Number.parseFloat(getComputedStyle(input).paddingRight || '0');
        const sendOnlyNeeded = input.getBoundingClientRect().right - send.getBoundingClientRect().left;
        return {
          expandedBorderRight,
          expandedComputedRight,
          expandedRightInset,
          expandedPaddingRight,
          sendOnlyInputPadding,
          sendOnlyNeeded,
        };
      });
      expect(edgeMetrics.expandedPaddingRight).toBe('0px');
      expect(edgeMetrics.expandedComputedRight).toBe('10px');
      expect(Math.abs(edgeMetrics.expandedRightInset - (10 + edgeMetrics.expandedBorderRight))).toBeLessThanOrEqual(0.5);
      expect(edgeMetrics.sendOnlyInputPadding).toBeGreaterThanOrEqual(edgeMetrics.sendOnlyNeeded);
    } finally {
      await browser.close();
    }
  });

  it('moves mobile multiline trailing bar below full-width input with horizontal split upload while keeping expanded & stacked side actions vertical across Developer and Non-Developer (.layout) modes in real Chromium', { timeout: 30000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(here, '../src/styles.css'));

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });

      for (const theme of ['dev', 'layout'] as const) {
        await page.setContent(`<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body>
  <div id="app">
    <div class="${theme === 'layout' ? 'layout' : 'legacy-shell'}" data-testid="shell">
      <main class="main">
        <div class="controls-wrapper">
          <div class="controls" data-testid="controls">
            <div class="controls-composer controls-composer-with-trailing controls-composer-with-send-compact" data-testid="composer">
              <div class="controls-input controls-input-with-trailing controls-input-with-trailing-4" data-testid="input" contenteditable="true" role="textbox">one line</div>
              <div class="controls-composer-trailing-actions" data-testid="trailing">
                <button type="button" class="btn btn-voice btn-voice-embedded btn-voice-embedded-compact" data-testid="mob-mic">M</button>
                <div class="composer-upload-menu-anchor composer-upload-split" data-testid="embedded-split">
                  <button type="button" class="btn btn-voice btn-attachment-embedded composer-upload-trigger" data-testid="split-direct">📎</button>
                  <button type="button" class="btn btn-voice btn-attachment-embedded composer-upload-trigger" data-testid="split-relay"><svg class="composer-upload-relay-icon" viewBox="0 0 20 20"></svg></button>
                </div>
                <button type="button" class="btn btn-primary btn-send-embedded-compact" data-testid="mob-send">↑</button>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  </div>
</body>
</html>`);
        await page.addStyleTag({ content: css });

        // 1. Single-line embedded split: horizontal compact row, zero overlap, padding-right clears trailing box
        const singleMetrics = await page.evaluate(() => {
          const split = document.querySelector('[data-testid="embedded-split"]') as HTMLElement;
          const input = document.querySelector('[data-testid="input"]') as HTMLElement;
          const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
          const mic = document.querySelector('[data-testid="mob-mic"]')!.getBoundingClientRect();
          const direct = document.querySelector('[data-testid="split-direct"]')!.getBoundingClientRect();
          const relay = document.querySelector('[data-testid="split-relay"]')!.getBoundingClientRect();
          const send = document.querySelector('[data-testid="mob-send"]')!.getBoundingClientRect();
          const inputRect = input.getBoundingClientRect();
          const trailingRect = trailing.getBoundingClientRect();
          return {
            flexDirection: getComputedStyle(split).flexDirection,
            paddingRight: Number.parseFloat(getComputedStyle(input).paddingRight || '0'),
            neededRight: inputRect.right - trailingRect.left,
            mic, direct, relay, send,
          };
        });
        expect(singleMetrics.flexDirection).toBe('row');
        expect(singleMetrics.direct.width).toBe(24);
        expect(singleMetrics.direct.height).toBe(24);
        expect(singleMetrics.relay.width).toBe(24);
        expect(singleMetrics.relay.height).toBe(24);
        expect(singleMetrics.mic.right).toBeLessThanOrEqual(singleMetrics.direct.left + 0.5);
        expect(singleMetrics.direct.right).toBeLessThanOrEqual(singleMetrics.relay.left + 0.5);
        expect(singleMetrics.relay.right).toBeLessThanOrEqual(singleMetrics.send.left + 0.5);
        expect(singleMetrics.paddingRight).toBeGreaterThanOrEqual(singleMetrics.neededRight);

        // 2. Multiline non-transport (process): composer moves trailing bar statically below full-width input
        // and keeps split upload horizontal (24x24) without right-edge padding cutout
        const procMetrics = await page.evaluate(() => {
          const controls = document.querySelector('[data-testid="controls"]') as HTMLElement;
          const composer = document.querySelector('[data-testid="composer"]') as HTMLElement;
          const input = document.querySelector('[data-testid="input"]') as HTMLElement;
          const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
          controls.classList.add('controls-mobile-multiline');
          input.classList.remove('controls-input-with-trailing-4');
          input.classList.add('controls-input-with-trailing-3');
          input.textContent = 'line one\nline two\nline three';
          const split = document.querySelector('[data-testid="embedded-split"]') as HTMLElement;
          const mic = document.querySelector('[data-testid="mob-mic"]')!.getBoundingClientRect();
          const direct = document.querySelector('[data-testid="split-direct"]')!.getBoundingClientRect();
          const relay = document.querySelector('[data-testid="split-relay"]')!.getBoundingClientRect();
          const send = document.querySelector('[data-testid="mob-send"]')!.getBoundingClientRect();
          const composerRect = composer.getBoundingClientRect();
          const inputRect = input.getBoundingClientRect();
          const trailingRect = trailing.getBoundingClientRect();
          return {
            composerDirection: getComputedStyle(composer).flexDirection,
            composerFlexWrap: getComputedStyle(composer).flexWrap,
            trailingPosition: getComputedStyle(trailing).position,
            flexDirection: getComputedStyle(split).flexDirection,
            paddingRight: Number.parseFloat(getComputedStyle(input).paddingRight || '0'),
            inputFullWidth: Math.abs(inputRect.width - composerRect.width) <= 1,
            trailingBelowInput: trailingRect.top >= inputRect.bottom - 1,
            mic, direct, relay, send,
            inputHeight: inputRect.height,
          };
        });
        // Dual-row multiline composer wraps bottom quick-triggers + trailing actions on row 2 below full-width input.
        expect(procMetrics.composerDirection).toBe('row');
        expect(procMetrics.composerFlexWrap).toBe('wrap');
        expect(procMetrics.trailingPosition).toBe('static');
        expect(procMetrics.flexDirection).toBe('row');
        expect(procMetrics.paddingRight).toBeLessThanOrEqual(20);
        expect(procMetrics.inputFullWidth).toBe(true);
        expect(procMetrics.trailingBelowInput).toBe(true);
        expect(procMetrics.direct.width).toBe(24);
        expect(procMetrics.direct.height).toBe(24);
        expect(procMetrics.relay.width).toBe(24);
        expect(procMetrics.relay.height).toBe(24);
        expect(procMetrics.mic.right).toBeLessThanOrEqual(procMetrics.direct.left + 0.5);
        expect(procMetrics.direct.right).toBeLessThanOrEqual(procMetrics.relay.left + 0.5);
        expect(procMetrics.relay.right).toBeLessThanOrEqual(procMetrics.send.left + 0.5);

        // 3. Expanded mobile composer stacks trailing actions + embedded split vertically (Voice top, split middle, Send bottom) with single-column padding-right
        const expandedMetrics = await page.evaluate(() => {
          const composer = document.querySelector('[data-testid="composer"]') as HTMLElement;
          const input = document.querySelector('[data-testid="input"]') as HTMLElement;
          const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
          composer.classList.add('controls-composer-mobile-expanded');
          input.classList.remove('controls-input-with-trailing-3');
          input.classList.add('controls-input-with-trailing-4');
          const split = document.querySelector('[data-testid="embedded-split"]') as HTMLElement;
          const composerRect = composer.getBoundingClientRect();
          const inputRect = input.getBoundingClientRect();
          const trailingRect = trailing.getBoundingClientRect();
          const mic = document.querySelector('[data-testid="mob-mic"]')!.getBoundingClientRect();
          const direct = document.querySelector('[data-testid="split-direct"]')!.getBoundingClientRect();
          const relay = document.querySelector('[data-testid="split-relay"]')!.getBoundingClientRect();
          const send = document.querySelector('[data-testid="mob-send"]')!.getBoundingClientRect();
          return {
            trailingDirection: getComputedStyle(trailing).flexDirection,
            flexDirection: getComputedStyle(split).flexDirection,
            paddingRight: Number.parseFloat(getComputedStyle(input).paddingRight || '0'),
            neededRight: inputRect.right - trailingRect.left,
            composerRect,
            trailingRect,
            mic,
            direct,
            relay,
            send,
          };
        });
        expect(expandedMetrics.trailingDirection).toBe('column');
        expect(expandedMetrics.flexDirection).toBe('column');
        expect(expandedMetrics.paddingRight).toBeLessThanOrEqual(56);
        expect(expandedMetrics.paddingRight).toBeGreaterThanOrEqual(expandedMetrics.neededRight);
        expect(expandedMetrics.direct.width).toBe(26);
        expect(expandedMetrics.direct.height).toBe(26);
        expect(expandedMetrics.relay.width).toBe(26);
        expect(expandedMetrics.relay.height).toBe(26);
        expect(expandedMetrics.mic.bottom).toBeLessThanOrEqual(expandedMetrics.direct.top + 0.5);
        expect(expandedMetrics.direct.bottom).toBeLessThanOrEqual(expandedMetrics.relay.top + 0.5);
        expect(expandedMetrics.relay.bottom).toBeLessThanOrEqual(expandedMetrics.send.top + 0.5);
        expect(expandedMetrics.send.bottom).toBeLessThanOrEqual(expandedMetrics.composerRect.bottom + 0.5);
        expect(expandedMetrics.mic.top).toBeGreaterThanOrEqual(expandedMetrics.composerRect.top - 0.5);

        // 4. Multiline transport stacked side-actions: vertical column shrunk to 24x24 (total height <= 80px)
        const stackedMetrics = await page.evaluate((modeName) => {
          const controls = document.querySelector('[data-testid="controls"]') as HTMLElement;
          const composer = document.querySelector('[data-testid="composer"]') as HTMLElement;
          composer.classList.remove('controls-composer-mobile-expanded');
          document.querySelector('[data-testid="embedded-split"]')?.remove();

          const sideActions = document.createElement('div');
          sideActions.className = 'composer-mobile-side-actions';
          sideActions.setAttribute('data-testid', 'side-actions');
          sideActions.innerHTML = `
            <div class="composer-upload-menu-anchor composer-upload-split" data-testid="stacked-split">
              <button type="button" class="btn btn-voice btn-attachment-mobile-stacked composer-upload-trigger" data-testid="stacked-direct">📎</button>
              <button type="button" class="btn btn-voice btn-attachment-mobile-stacked composer-upload-trigger" data-testid="stacked-relay"><svg class="composer-upload-relay-icon" viewBox="0 0 20 20"></svg></button>
            </div>
            ${modeName === 'dev' ? '<button type="button" class="composer-delivery-mode composer-delivery-mode-mobile is-queue" data-testid="stacked-delivery"><svg class="composer-delivery-mode-icon" viewBox="0 0 20 20"></svg></button>' : ''}
          `;
          controls.appendChild(sideActions);

          const split = document.querySelector('[data-testid="stacked-split"]') as HTMLElement;
          const direct = document.querySelector('[data-testid="stacked-direct"]')!.getBoundingClientRect();
          const relay = document.querySelector('[data-testid="stacked-relay"]')!.getBoundingClientRect();
          const deliveryEl = document.querySelector('[data-testid="stacked-delivery"]') as HTMLElement | null;
          return {
            flexDirection: getComputedStyle(split).flexDirection,
            sideHeight: sideActions.getBoundingClientRect().height,
            direct,
            relay,
            delivery: deliveryEl ? deliveryEl.getBoundingClientRect() : null,
          };
        }, theme);
        expect(stackedMetrics.flexDirection).toBe('column');
        expect(stackedMetrics.direct.width).toBe(24);
        expect(stackedMetrics.direct.height).toBe(24);
        expect(stackedMetrics.relay.width).toBe(24);
        expect(stackedMetrics.relay.height).toBe(24);
        expect(stackedMetrics.direct.bottom).toBeLessThanOrEqual(stackedMetrics.relay.top + 0.5);
        expect(stackedMetrics.sideHeight).toBeLessThanOrEqual(80);
        if (stackedMetrics.delivery) {
          expect(stackedMetrics.delivery.width).toBe(24);
          expect(stackedMetrics.delivery.height).toBe(24);
          expect(stackedMetrics.relay.bottom).toBeLessThanOrEqual(stackedMetrics.delivery.top + 0.5);
        }
      }

      // 5. Five trailing columns ([mic][paste][split(2)][send]) on mobile 390px and narrow 320px clear text without overflow
      for (const viewportWidth of [390, 320]) {
        await page.setViewportSize({ width: viewportWidth, height: 844 });
        await page.setContent(`<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body>
  <div id="app">
    <div class="layout" data-testid="shell">
      <main class="main">
        <div class="controls-wrapper">
          <div class="controls" data-testid="controls">
            <div class="controls-composer controls-composer-with-trailing controls-composer-with-send-compact" data-testid="composer">
              <div class="controls-input controls-input-with-trailing controls-input-with-trailing-5" data-testid="input" contenteditable="true" role="textbox">one line</div>
              <div class="controls-composer-trailing-actions" data-testid="trailing">
                <button type="button" class="btn btn-voice btn-voice-embedded btn-voice-embedded-compact" data-testid="mob-mic">M</button>
                <button type="button" class="btn btn-paste-embedded" data-testid="mob-paste"></button>
                <div class="composer-upload-menu-anchor composer-upload-split" data-testid="embedded-split">
                  <button type="button" class="btn btn-voice btn-attachment-embedded composer-upload-trigger" data-testid="split-direct">📎</button>
                  <button type="button" class="btn btn-voice btn-attachment-embedded composer-upload-trigger" data-testid="split-relay"><svg class="composer-upload-relay-icon" viewBox="0 0 20 20"></svg></button>
                </div>
                <button type="button" class="btn btn-primary btn-send-embedded-compact" data-testid="mob-send">↑</button>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  </div>
</body>
</html>`);
        await page.addStyleTag({ content: css });
        const fiveCol = await page.evaluate(() => {
          const input = document.querySelector('[data-testid="input"]') as HTMLElement;
          const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
          const mic = document.querySelector('[data-testid="mob-mic"]')!.getBoundingClientRect();
          const paste = document.querySelector('[data-testid="mob-paste"]')!.getBoundingClientRect();
          const direct = document.querySelector('[data-testid="split-direct"]')!.getBoundingClientRect();
          const send = document.querySelector('[data-testid="mob-send"]')!.getBoundingClientRect();
          return {
            docOverflow: document.documentElement.scrollWidth > window.innerWidth,
            paddingRight: Number.parseFloat(getComputedStyle(input).paddingRight || '0'),
            neededRight: input.getBoundingClientRect().right - trailing.getBoundingClientRect().left,
            pasteWidth: paste.width,
            pasteHeight: paste.height,
            micRight: mic.right,
            pasteLeft: paste.left,
            pasteRight: paste.right,
            directLeft: direct.left,
            sendLeft: send.left,
          };
        });
        expect(fiveCol.docOverflow).toBe(false);
        expect(fiveCol.pasteWidth).toBe(28);
        expect(fiveCol.pasteHeight).toBe(28);
        expect(fiveCol.micRight).toBeLessThanOrEqual(fiveCol.pasteLeft + 0.5);
        expect(fiveCol.pasteRight).toBeLessThanOrEqual(fiveCol.directLeft + 0.5);
        expect(fiveCol.paddingRight).toBeGreaterThanOrEqual(fiveCol.neededRight);

        // Also verify empty composer WITHOUT send button ([mic][paste][split(2)], trailing-4) clears text flush right
        const noSendMetrics = await page.evaluate(() => {
          const composer = document.querySelector('[data-testid="composer"]') as HTMLElement;
          const input = document.querySelector('[data-testid="input"]') as HTMLElement;
          const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
          document.querySelector('[data-testid="mob-send"]')?.remove();
          composer.classList.remove('controls-composer-with-send-compact');
          input.classList.remove('controls-input-with-trailing-5');
          input.classList.add('controls-input-with-trailing-4');
          const relay = document.querySelector('[data-testid="split-relay"]')!.getBoundingClientRect();
          const trailingRect = trailing.getBoundingClientRect();
          return {
            paddingRight: Number.parseFloat(getComputedStyle(input).paddingRight || '0'),
            neededRight: input.getBoundingClientRect().right - trailingRect.left,
            relayRightmost: Math.abs(relay.right - trailingRect.right) <= 1,
          };
        });
        expect(noSendMetrics.relayRightmost).toBe(true);
        expect(noSendMetrics.paddingRight).toBeGreaterThanOrEqual(noSendMetrics.neededRight);

        // 6. Expanded mobile composer boundaries:
        //    (a) Voice + Paste (no Send when empty): Voice top, Paste below, single-column padding-right <= 56px
        const expandedNoSend = await page.evaluate(() => {
          const composer = document.querySelector('[data-testid="composer"]') as HTMLElement;
          const input = document.querySelector('[data-testid="input"]') as HTMLElement;
          const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
          document.querySelector('[data-testid="embedded-split"]')?.remove();
          composer.classList.add('controls-composer-mobile-expanded');
          input.classList.remove('controls-input-with-trailing-4');
          input.classList.add('controls-input-with-trailing-2');
          const mic = document.querySelector('[data-testid="mob-mic"]')!.getBoundingClientRect();
          const paste = document.querySelector('[data-testid="mob-paste"]')!.getBoundingClientRect();
          const composerRect = composer.getBoundingClientRect();
          const trailingRect = trailing.getBoundingClientRect();
          const inputRect = input.getBoundingClientRect();
          return {
            paddingRight: Number.parseFloat(getComputedStyle(input).paddingRight || '0'),
            neededRight: inputRect.right - trailingRect.left,
            trailingDirection: getComputedStyle(trailing).flexDirection,
            mic,
            paste,
            composerRect,
          };
        });
        expect(expandedNoSend.trailingDirection).toBe('column');
        expect(expandedNoSend.paddingRight).toBeLessThanOrEqual(56);
        expect(expandedNoSend.paddingRight).toBeGreaterThanOrEqual(expandedNoSend.neededRight);
        expect(expandedNoSend.mic.bottom).toBeLessThanOrEqual(expandedNoSend.paste.top + 0.5);
        expect(expandedNoSend.paste.bottom).toBeLessThanOrEqual(expandedNoSend.composerRect.bottom + 0.5);

        //    (b) Voice + Paste + Send: Voice top, Paste middle, Send bottom, no clipping
        const expandedWithSend = await page.evaluate(() => {
          const composer = document.querySelector('[data-testid="composer"]') as HTMLElement;
          const input = document.querySelector('[data-testid="input"]') as HTMLElement;
          const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
          const send = document.createElement('button');
          send.type = 'button';
          send.className = 'btn btn-primary btn-send-embedded-compact';
          send.setAttribute('data-testid', 'mob-send');
          send.textContent = '↑';
          trailing.appendChild(send);
          composer.classList.add('controls-composer-with-send-compact');
          input.classList.remove('controls-input-with-trailing-2');
          input.classList.add('controls-input-with-trailing-3');
          const mic = document.querySelector('[data-testid="mob-mic"]')!.getBoundingClientRect();
          const paste = document.querySelector('[data-testid="mob-paste"]')!.getBoundingClientRect();
          const sendRect = send.getBoundingClientRect();
          const composerRect = composer.getBoundingClientRect();
          const trailingRect = trailing.getBoundingClientRect();
          const inputRect = input.getBoundingClientRect();
          return {
            paddingRight: Number.parseFloat(getComputedStyle(input).paddingRight || '0'),
            neededRight: inputRect.right - trailingRect.left,
            columnAligned: Math.abs((mic.left + mic.right) / 2 - (sendRect.left + sendRect.right) / 2) <= 1,
            mic,
            paste,
            sendRect,
            composerRect,
          };
        });
        expect(expandedWithSend.paddingRight).toBeLessThanOrEqual(56);
        expect(expandedWithSend.paddingRight).toBeGreaterThanOrEqual(expandedWithSend.neededRight);
        expect(expandedWithSend.columnAligned).toBe(true);
        expect(expandedWithSend.mic.bottom).toBeLessThanOrEqual(expandedWithSend.paste.top + 0.5);
        expect(expandedWithSend.paste.bottom).toBeLessThanOrEqual(expandedWithSend.sendRect.top + 0.5);
        expect(expandedWithSend.sendRect.bottom).toBeLessThanOrEqual(expandedWithSend.composerRect.bottom + 0.5);

        //    (c) Voice + Send only: Voice top, Send bottom, no overlap
        const expandedVoiceSendOnly = await page.evaluate(() => {
          const input = document.querySelector('[data-testid="input"]') as HTMLElement;
          const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
          document.querySelector('[data-testid="mob-paste"]')?.remove();
          input.classList.remove('controls-input-with-trailing-3');
          input.classList.add('controls-input-with-trailing-2');
          const mic = document.querySelector('[data-testid="mob-mic"]')!.getBoundingClientRect();
          const sendRect = document.querySelector('[data-testid="mob-send"]')!.getBoundingClientRect();
          const composerRect = document.querySelector('[data-testid="composer"]')!.getBoundingClientRect();
          return {
            paddingRight: Number.parseFloat(getComputedStyle(input).paddingRight || '0'),
            neededRight: input.getBoundingClientRect().right - trailing.getBoundingClientRect().left,
            mic,
            sendRect,
            composerRect,
          };
        });
        expect(expandedVoiceSendOnly.paddingRight).toBeLessThanOrEqual(56);
        expect(expandedVoiceSendOnly.paddingRight).toBeGreaterThanOrEqual(expandedVoiceSendOnly.neededRight);
        expect(expandedVoiceSendOnly.mic.bottom).toBeLessThanOrEqual(expandedVoiceSendOnly.sendRect.top + 0.5);
        expect(expandedVoiceSendOnly.sendRect.bottom).toBeLessThanOrEqual(expandedVoiceSendOnly.composerRect.bottom + 0.5);
      }

      // 7. Short keyboard-compressed visual viewport (--sat: 47px, --vvh: 200/220/250px) with full 5-button expanded stack:
      //    composer bottom MUST stay above --vvh, all 5 buttons fit inside composer without clipping, Voice top, Send bottom,
      //    single-column padding-right <= 56px, and upload menu remains unclipped (overflow: visible).
      await page.setViewportSize({ width: 390, height: 844 });
      await page.setContent(`<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body>
  <div id="app">
    <div class="layout" data-testid="shell">
      <main class="main">
        <div class="controls-wrapper controls-wrapper-mobile-expanded">
          <div class="controls" data-testid="controls">
            <div class="controls-composer controls-composer-with-trailing controls-composer-with-send-compact controls-composer-mobile-expanded" data-testid="composer">
              <div class="controls-input controls-input-with-trailing controls-input-with-trailing-5" data-testid="input" contenteditable="true" role="textbox">line 1\nline 2</div>
              <div class="controls-composer-trailing-actions" data-testid="trailing">
                <button type="button" class="btn btn-voice btn-voice-embedded btn-voice-embedded-compact" data-testid="mob-mic">M</button>
                <button type="button" class="btn btn-paste-embedded" data-testid="mob-paste"></button>
                <div class="composer-upload-menu-anchor composer-upload-split" data-testid="embedded-split">
                  <button type="button" class="btn btn-voice btn-attachment-embedded composer-upload-trigger" data-testid="split-direct">📎</button>
                  <button type="button" class="btn btn-voice btn-attachment-embedded composer-upload-trigger" data-testid="split-relay"><svg class="composer-upload-relay-icon" viewBox="0 0 20 20"></svg></button>
                  <div class="composer-upload-menu" data-testid="upload-menu"><button type="button">Upload</button></div>
                </div>
                <button type="button" class="btn btn-primary btn-send-embedded-compact" data-testid="mob-send">↑</button>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  </div>
</body>
</html>`);
      await page.addStyleTag({ content: css });
      for (const vvh of [200, 220, 250]) {
        const metrics = await page.evaluate((visualHeight) => {
          document.documentElement.style.setProperty('--sat', '47px');
          document.documentElement.style.setProperty('--vvh', `${visualHeight}px`);
          const composer = document.querySelector('[data-testid="composer"]') as HTMLElement;
          const input = document.querySelector('[data-testid="input"]') as HTMLElement;
          const trailing = document.querySelector('[data-testid="trailing"]') as HTMLElement;
          const menu = document.querySelector('[data-testid="upload-menu"]') as HTMLElement;
          const composerRect = composer.getBoundingClientRect();
          const inputRect = input.getBoundingClientRect();
          const trailingRect = trailing.getBoundingClientRect();
          const menuRect = menu.getBoundingClientRect();
          const mic = document.querySelector('[data-testid="mob-mic"]')!.getBoundingClientRect();
          const paste = document.querySelector('[data-testid="mob-paste"]')!.getBoundingClientRect();
          const direct = document.querySelector('[data-testid="split-direct"]')!.getBoundingClientRect();
          const relay = document.querySelector('[data-testid="split-relay"]')!.getBoundingClientRect();
          const send = document.querySelector('[data-testid="mob-send"]')!.getBoundingClientRect();
          return {
            composerRect,
            menuWidth: menuRect.width,
            trailingOverflowY: getComputedStyle(trailing).overflowY,
            paddingRight: Number.parseFloat(getComputedStyle(input).paddingRight || '0'),
            neededRight: inputRect.right - trailingRect.left,
            buttons: [mic, paste, direct, relay, send],
          };
        }, vvh);
        expect(metrics.composerRect.bottom, `vvh=${vvh} composer bottom <= vvh`).toBeLessThanOrEqual(vvh + 0.5);
        expect(metrics.paddingRight, `vvh=${vvh} padding-right <= 56`).toBeLessThanOrEqual(56);
        expect(metrics.paddingRight, `vvh=${vvh} padding-right covers trailing`).toBeGreaterThanOrEqual(metrics.neededRight);
        expect(metrics.trailingOverflowY, `vvh=${vvh} overflowY visible for upload menu`).toBe('visible');
        expect(metrics.menuWidth, `vvh=${vvh} upload menu unclipped`).toBeGreaterThanOrEqual(168);
        for (let i = 0; i < metrics.buttons.length; i += 1) {
          const btn = metrics.buttons[i]!;
          expect(btn.top, `vvh=${vvh} btn[${i}] top >= composer top`).toBeGreaterThanOrEqual(metrics.composerRect.top - 0.5);
          expect(btn.bottom, `vvh=${vvh} btn[${i}] bottom <= composer bottom`).toBeLessThanOrEqual(metrics.composerRect.bottom + 0.5);
          expect(btn.bottom, `vvh=${vvh} btn[${i}] bottom <= vvh`).toBeLessThanOrEqual(vvh + 0.5);
          if (i > 0) {
            expect(metrics.buttons[i - 1]!.bottom, `vvh=${vvh} btn[${i - 1}] above btn[${i}]`).toBeLessThanOrEqual(btn.top + 0.5);
          }
        }
        if (vvh === 250) {
          expect(Math.round(metrics.buttons[0]!.height)).toBe(30);
          expect(Math.round(metrics.buttons[4]!.height)).toBe(30);
          expect(Math.round(metrics.buttons[2]!.height)).toBe(26);
        }
      }
    } finally {
      await browser.close();
    }
  });
});
