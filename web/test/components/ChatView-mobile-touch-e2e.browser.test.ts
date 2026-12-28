/**
 * @vitest-environment node
 *
 * End-to-end mobile touch (390x844, hasTouch: true) Playwright Chromium test
 * verifying the complete scroll/pin lifecycle on real `ChatView`:
 *   1. Smooth bottom follow during live streaming chunks.
 *   2. Zero scrollTop snap-back on same-touch upward reversal + slow upward drag
 *      inside `reengageThreshold`, even while streaming chunks and multi-frame checks run.
 *   3. Zero `.chat-pinned-last-sent` flicker across -4px/+8px boundaries and clean
 *      target re-binding after virtualized unmount/remount.
 *   4. Clean re-engagement when scrolling back down to the bottom.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from '../helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

describe('ChatView — mobile touch (390x844) real Chromium end-to-end verification', () => {
  it('stays smooth across streaming, same-touch reversal, slow upward drag, banner transitions, virtualizer remount, and bottom re-engage', { timeout: 60000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '../..');
    const chatViewPath = resolve(webDir, 'src/components/ChatView.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));

    const compiled = await build({
      absWorkingDir: webDir,
      stdin: {
        contents: `
          import { render } from 'preact';
          import i18n from ${JSON.stringify(i18nPath)};
          import { ChatView } from ${JSON.stringify(chatViewPath)};
          window.__mountChat = async (events) => {
            await i18n.changeLanguage('en');
            render(
              <ChatView
                events={events}
                loading={false}
                hasOlderHistory={false}
                sessionId="deck_mobile_e2e_brain"
                visible={true}
              />,
              document.getElementById('root'),
            );
          };
        `,
        resolveDir: webDir,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      plugins: [nodeBuiltinBrowserStubPlugin()],
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      alias: {
        react: 'preact/compat',
        'react-dom': 'preact/compat',
      },
    });
    const bundleCode = compiled.outputFiles[0].text;

    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        colorScheme: 'dark',
      });
      const page = await context.newPage();
      await page.route('https://imcodes.test/**', async (route) => {
        const url = route.request().url();
        if (url === 'https://imcodes.test/mobile.html') {
          await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><style>${css}
              html, body, #root { margin: 0; padding: 0; width: 390px; height: 844px !important; max-height: 844px !important; overflow: hidden !important; }
              .chat-main { height: 844px !important; max-height: 844px !important; min-height: 0 !important; display: flex !important; flex-direction: column !important; overflow: hidden !important; }
              .chat-view { flex: 1 1 0% !important; height: 0 !important; min-height: 0 !important; overflow-y: auto !important; }
              .chat-user, .chat-assistant, .chat-event { min-height: 88px; box-sizing: border-box !important; }
              [data-event-id="u-last"] { height: 150px !important; min-height: 150px !important; }
              [data-event-id="a-stream"] { min-height: 120px; }
              .tail-grown [data-event-id="a-stream"] { min-height: 980px; }
            </style></head><body><div id="root"></div></body></html>`,
          });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });
      await page.goto('https://imcodes.test/mobile.html');
      await page.addScriptTag({ content: bundleCode });

      const baseEvents = Array.from({ length: 60 }, (_, idx) => {
        if (idx === 58) {
          return {
            eventId: 'u-last',
            type: 'user.message',
            sessionId: 'deck_mobile_e2e_brain',
            ts: 1000 + idx * 100,
            epoch: 1,
            seq: idx + 1,
            source: 'daemon',
            confidence: 'high',
            payload: { text: 'Mobile scroll verification last prompt' },
          };
        }
        if (idx === 59) {
          return {
            eventId: 'a-stream',
            type: 'assistant.text',
            sessionId: 'deck_mobile_e2e_brain',
            ts: 1000 + idx * 100,
            epoch: 1,
            seq: idx + 1,
            source: 'daemon',
            confidence: 'high',
            payload: { text: 'Streaming chunk 0', streaming: true },
          };
        }
        return {
          eventId: `m-${idx + 1}`,
          type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
          sessionId: 'deck_mobile_e2e_brain',
          ts: 1000 + idx * 100,
          epoch: 1,
          seq: idx + 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: `History message ${idx + 1}`, ...(idx % 2 === 1 ? { streaming: false } : {}) },
        };
      });

      await page.evaluate(async (ev) => {
        await (window as unknown as { __mountChat: (e: unknown[]) => Promise<void> }).__mountChat(ev);
      }, baseEvents);
      await page.waitForFunction(() => Boolean(document.querySelector('[data-virtual-key] [data-event-id="u-last"]')), { timeout: 5000 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      // 1) Live streaming stays smoothly pinned at bottom.
      for (let chunk = 1; chunk <= 3; chunk++) {
        const streamed = [
          ...baseEvents.slice(0, 59),
          {
            ...baseEvents[59],
            payload: { text: `Streaming chunk ${chunk}\n\n${'Line of response.\n'.repeat(chunk * 2)}`, streaming: chunk < 3 },
          },
        ];
        await page.evaluate(async (ev) => {
          await (window as unknown as { __mountChat: (e: unknown[]) => Promise<void> }).__mountChat(ev);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }, streamed);
        const streamPos = await page.evaluate(() => {
          const el = document.querySelector('.chat-view') as HTMLElement;
          return {
            distance: el.scrollHeight - el.clientHeight - el.scrollTop,
            hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
          };
        });
        expect(streamPos.distance).toBeLessThanOrEqual(2);
        expect(streamPos.hasScrollBtn).toBe(false);
      }

      // 2) Real Chromium CDP Input.dispatchTouchEvent: pull-to-bottom + same-touch upward reversal
      //    + slow upward drag inside reengageThreshold while a live streaming chunk also arrives.
      //    Record per-frame + scroll-event samples with ZERO direct JS scrollTop writes and assert
      //    monotonic upward progress with zero snap-back toward the bottom.
      const cdp = await context.newCDPSession(page);
      const startScrollTop = await page.evaluate(() => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        const sampler = {
          samples: [] as Array<{ scrollTop: number; hasScrollBtn: boolean }>,
          active: true,
          phase: 'reversal' as 'reversal' | 'postDrag',
          reversalSamples: [] as Array<{ scrollTop: number; hasScrollBtn: boolean }>,
        };
        const record = () => {
          const item = {
            scrollTop: el.scrollTop,
            hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
          };
          sampler.samples.push(item);
          if (sampler.phase === 'reversal') sampler.reversalSamples.push(item);
        };
        const onScroll = () => record();
        const tick = () => {
          record();
          if (sampler.active) requestAnimationFrame(tick);
        };
        el.addEventListener('scroll', onScroll, { passive: true });
        const win = window as unknown as {
          __touchSampler: typeof sampler;
          __stopTouchSampler: () => void;
        };
        win.__touchSampler = sampler;
        win.__stopTouchSampler = () => {
          sampler.active = false;
          el.removeEventListener('scroll', onScroll);
        };
        requestAnimationFrame(tick);
        return el.scrollTop;
      });

      const sendTouch = async (type: 'touchStart' | 'touchMove' | 'touchEnd', y: number) => {
        await cdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: type === 'touchEnd' ? [] : [{ x: 195, y, id: 0 }],
        });
      };

      // Finger starts at y=580, drags upward on screen (pulling to bottom) to y=420,
      // then reverses downward on screen (scrolling UP into history) WITHOUT lifting finger.
      await sendTouch('touchStart', 580);
      await page.waitForTimeout(16);
      await sendTouch('touchMove', 500);
      await page.waitForTimeout(16);
      await sendTouch('touchMove', 420);
      await page.waitForTimeout(16);
      // Same-touch reversal downward on screen (y increases 420 -> 580 -> 660) -> drags viewport UP
      for (const y of [440, 470, 505, 540, 580, 620, 660]) {
        await sendTouch('touchMove', y);
        await page.waitForTimeout(16);
      }
      await sendTouch('touchEnd', 660);
      await page.waitForTimeout(100);

      // Slow second upward CDP drag (40px step) while inside/near reengageThreshold
      await sendTouch('touchStart', 480);
      await page.waitForTimeout(16);
      for (const y of [496, 512, 530]) {
        await sendTouch('touchMove', y);
        await page.waitForTimeout(16);
      }
      await sendTouch('touchEnd', 530);
      // Let compositor momentum finish completely before taking pre-stream baseline
      await page.evaluate(() => new Promise<void>((resolve) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        let last = el.scrollTop;
        let sameCount = 0;
        const check = () => {
          const cur = el.scrollTop;
          if (Math.abs(cur - last) <= 0.5) {
            sameCount += 1;
            if (sameCount >= 4) { resolve(); return; }
          } else {
            sameCount = 0;
            last = cur;
          }
          requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }));

      const touchReversalResult = await page.evaluate(() => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        const win = window as unknown as {
          __touchSampler: {
            samples: Array<{ scrollTop: number; hasScrollBtn: boolean }>;
            reversalSamples: Array<{ scrollTop: number; hasScrollBtn: boolean }>;
          };
          __stopTouchSampler: () => void;
        };
        win.__stopTouchSampler();
        return {
          finalUpTop: el.scrollTop,
          distance: el.scrollHeight - el.clientHeight - el.scrollTop,
          hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          samples: win.__touchSampler.samples,
        };
      });

      expect(touchReversalResult.scrollHeight).toBeGreaterThan(touchReversalResult.clientHeight + 1000);
      // Real CDP compositor drag genuinely scrolled up inside/near reengageThreshold without JS setting scrollTop
      expect(touchReversalResult.finalUpTop).toBeLessThan(startScrollTop - 15);
      expect(touchReversalResult.hasScrollBtn).toBe(true);
      // Every sample once upward scroll started must remain strictly below startScrollTop and never snap back toward bottom (> +1px reversal)
      const movedUpSamples = touchReversalResult.samples.filter((s) => s.scrollTop < startScrollTop - 1);
      expect(movedUpSamples.length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < movedUpSamples.length; i++) {
        expect(movedUpSamples[i].scrollTop).toBeLessThanOrEqual(movedUpSamples[i - 1].scrollTop + 1);
      }
      expect(Math.max(...movedUpSamples.map((s) => s.scrollTop))).toBeLessThan(startScrollTop);

      // Stream another chunk while user sits scrolled up -> must NOT snap back down!
      const preStreamTop = touchReversalResult.finalUpTop;
      await page.evaluate(async (ev) => {
        await (window as unknown as { __mountChat: (e: unknown[]) => Promise<void> }).__mountChat(ev);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, [
        ...baseEvents.slice(0, 59),
        {
          ...baseEvents[59],
          payload: { text: `Streaming chunk 3\n\n${'Line of response.\n'.repeat(6)}\nExtra streaming delta while user reads`, streaming: true },
        },
      ]);
      const postStreamWhileReading = await page.evaluate(() => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        return {
          scrollTop: el.scrollTop,
          hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
        };
      });
      expect(postStreamWhileReading.scrollTop).toBe(preStreamTop);
      expect(postStreamWhileReading.hasScrollBtn).toBe(true);

      // 3) .chat-pinned-last-sent stability across boundary + virtualized unmount/remount
      await page.evaluate(async (ev) => {
        document.body.classList.add('tail-grown');
        await (window as unknown as { __mountChat: (e: unknown[]) => Promise<void> }).__mountChat(ev);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        (window as unknown as { __initialTarget: Element | null }).__initialTarget = document.querySelector('[data-event-id="u-last"]');
      }, [
        ...baseEvents.slice(0, 59),
        {
          ...baseEvents[59],
          payload: { text: 'Tall tail content', streaming: false },
        },
      ]);

      // Scroll to top -> u-last unmounts, then scroll back -> remounts, then verify -22px show and +50px hide with 0 flicker
      await page.evaluate(() => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        el.scrollTop = 0;
      });
      await page.waitForFunction(() => {
        const initial = (window as unknown as { __initialTarget: Element | null }).__initialTarget;
        return Boolean(initial && !initial.isConnected && !document.querySelector('[data-event-id="u-last"]'));
      }, { timeout: 5000 });
      await page.evaluate(() => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForFunction(() => Boolean(document.querySelector('[data-event-id="u-last"]')), { timeout: 5000 });

      const stepBanner = async (desiredOffset: number) => page.evaluate(async (targetY) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        const target = document.querySelector('[data-event-id="u-last"]') as HTMLElement;
        const delta = target.getBoundingClientRect().bottom - el.getBoundingClientRect().top;
        el.scrollTop += delta - targetY;
        const states: boolean[] = [];
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => requestAnimationFrame(r));
          states.push(Boolean(document.querySelector('.chat-pinned-last-sent')));
        }
        return states;
      }, desiredOffset);

      const statesAbove = await stepBanner(-22);
      expect(statesAbove[statesAbove.length - 1]).toBe(true);
      // Zero transient off/on flicker once visible
      expect(statesAbove.slice(1).every((s) => s === true)).toBe(true);

      const statesInside = await stepBanner(50);
      expect(statesInside[statesInside.length - 1]).toBe(false);
      expect(statesInside.slice(1).every((s) => s === false)).toBe(true);

      // 4) Real CDP touch drag back down to bottom cleanly re-engages auto-follow
      await sendTouch('touchStart', 650);
      await page.waitForTimeout(16);
      for (const y of [570, 480, 390, 300, 210]) {
        await sendTouch('touchMove', y);
        await page.waitForTimeout(16);
      }
      await sendTouch('touchEnd', 210);
      await page.waitForTimeout(150);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const beforeReengage = await page.evaluate(() => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        return {
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          distance: el.scrollHeight - el.clientHeight - el.scrollTop,
          hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
        };
      });
      expect(beforeReengage.distance).toBeLessThanOrEqual(2);
      expect(beforeReengage.hasScrollBtn).toBe(false);
      await page.evaluate(async (ev) => {
        await (window as unknown as { __mountChat: (e: unknown[]) => Promise<void> }).__mountChat(ev);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, [
        ...baseEvents.slice(0, 59),
        {
          ...baseEvents[59],
          payload: { text: 'Tall tail content\n\nFinal follow verification line\n\nMore output', streaming: false },
        },
      ]);
      const reengagedBottom = await page.evaluate(() => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        return {
          distance: el.scrollHeight - el.clientHeight - el.scrollTop,
          hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
        };
      });
      expect(reengagedBottom.distance).toBeLessThanOrEqual(2);
      expect(reengagedBottom.hasScrollBtn).toBe(false);
    } finally {
      await browser.close();
    }
  });

  interface PagedChatHarness {
    page: import('playwright').Page;
    sendTouch: (type: 'touchStart' | 'touchMove' | 'touchEnd', y: number) => Promise<void>;
    close: () => Promise<void>;
  }

  async function openPagedChatHarness(): Promise<PagedChatHarness | null> {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return null;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '../..');
    const chatViewPath = resolve(webDir, 'src/components/ChatView.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));

    const compiled = await build({
      absWorkingDir: webDir,
      stdin: {
        contents: `
          import { render } from 'preact';
          import i18n from ${JSON.stringify(i18nPath)};
          import { ChatView } from ${JSON.stringify(chatViewPath)};
          window.__mountPagedChat = async (opts) => {
            await i18n.changeLanguage('en');
            render(
              <ChatView
                events={opts.events}
                loading={false}
                loadingOlder={Boolean(opts.loadingOlder)}
                hasOlderHistory={opts.hasOlderHistory ?? true}
                onLoadOlder={window.__handleLoadOlder}
                sessionId={opts.sessionId ?? "deck_mobile_history_e2e_brain"}
                visible={true}
              />,
              document.getElementById('root'),
            );
          };
        `,
        resolveDir: webDir,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      plugins: [nodeBuiltinBrowserStubPlugin()],
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      alias: {
        react: 'preact/compat',
        'react-dom': 'preact/compat',
      },
    });
    const bundleCode = compiled.outputFiles[0].text;

    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        colorScheme: 'dark',
      });
      const page = await context.newPage();
      await page.route('https://imcodes.test/**', async (route) => {
        const url = route.request().url();
        if (url === 'https://imcodes.test/history.html') {
          await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><style>${css}
              html, body, #root { margin: 0; padding: 0; width: 390px; height: 844px !important; max-height: 844px !important; overflow: hidden !important; }
              .chat-main { height: 844px !important; max-height: 844px !important; min-height: 0 !important; display: flex !important; flex-direction: column !important; overflow: hidden !important; }
              .chat-view { flex: 1 1 0% !important; height: 0 !important; min-height: 0 !important; overflow-y: auto !important; }
              .chat-user, .chat-assistant, .chat-event { min-height: 92px; box-sizing: border-box !important; }
              [data-event-id^="old-tall-"] { min-height: 220px !important; }
              [data-event-id^="short-"] { min-height: 98px !important; }
            </style></head><body><div id="root"></div></body></html>`,
          });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });
      await page.goto('https://imcodes.test/history.html');
      await page.addScriptTag({ content: bundleCode });
      const cdp = await context.newCDPSession(page);
      const sendTouch = async (type: 'touchStart' | 'touchMove' | 'touchEnd', y: number) => {
        await cdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: type === 'touchEnd' ? [] : [{ x: 195, y, id: 0 }],
        });
      };
      return { page, sendTouch, close: () => browser.close() };
    } catch (err) {
      await browser.close();
      throw err;
    }
  }

  it('keeps reader anchor pinned with zero bounce, constant 40px top loader slot, and uninterrupted touch/inertia across revealHiddenOlderItems and async onLoadOlder with streaming', { timeout: 60000 }, async () => {
    const harness = await openPagedChatHarness();
    if (!harness) return;
    const { page, sendTouch } = harness;
    try {

      const mkEvt = (id: string, idx: number, text: string) => ({
        eventId: id,
        type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
        ts: 1_700_000_000_000 + idx * 10,
        epoch: 1,
        seq: idx,
        sessionId: 'deck_mobile_history_e2e_brain',
        source: 'daemon',
        confidence: 'high',
        payload: { text, streaming: false },
      });

      const initialEvents = Array.from({ length: 120 }, (_, i) => mkEvt(`m-${i}`, i, `Initial message ${i}`));
      const olderBatch = Array.from({ length: 30 }, (_, i) => mkEvt(`old-tall-${i}`, i - 30, `Older tall history block ${i}`));

      await page.evaluate(async (ev) => {
        (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls = 0;
        (window as unknown as { __handleLoadOlder: () => void }).__handleLoadOlder = () => {
          (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls += 1;
        };
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: false,
          hasOlderHistory: true,
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, initialEvents);

      // Disengage with upward touch drag, wait for compositor momentum to settle completely,
      // then scroll close to the rendered tail head.
      await sendTouch('touchStart', 500);
      await page.waitForTimeout(16);
      for (const y of [560, 620, 680]) {
        await sendTouch('touchMove', y);
        await page.waitForTimeout(16);
      }
      await sendTouch('touchEnd', 680);
      await page.evaluate(() => new Promise<void>((resolve) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        let last = el.scrollTop;
        let sameCount = 0;
        const check = () => {
          const cur = el.scrollTop;
          if (Math.abs(cur - last) <= 0.5) {
            sameCount += 1;
            if (sameCount >= 4) { resolve(); return; }
          } else {
            sameCount = 0;
            last = cur;
          }
          requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }));

      // Scroll just above trigger band (340px) so m-40.. range settles, record anchor position,
      // then cross into < 320px (240px) to trigger revealHiddenOlderItems cleanly and measure true delta.
      const anchorCheckReveal = await page.evaluate(async () => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        el.scrollTop = 340;
        el.dispatchEvent(new Event('scroll'));
        await new Promise((r) => setTimeout(r, 220));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const rootTop = el.getBoundingClientRect().top;
        const rowsBefore = Array.from(el.querySelectorAll<HTMLElement>('[data-event-id]'));
        const firstVisible = rowsBefore.find((n) => n.getBoundingClientRect().bottom - rootTop > 1);
        const anchorId = firstVisible?.getAttribute('data-event-id') ?? null;
        const beforeTopAt340 = firstVisible ? firstVisible.getBoundingClientRect().top - rootTop : -999;

        // Cross into < 320px band by scrolling 100px higher (340 -> 240); visual top shifts +100px
        el.scrollTop = 240;
        el.dispatchEvent(new Event('scroll'));
        await new Promise((r) => requestAnimationFrame(r));
        const slot = el.querySelector('.chat-load-older-slot') as HTMLElement | null;
        const expectedTop = beforeTopAt340 + 100;
        // Wait for reveal render + 160ms idle settle
        await new Promise((r) => setTimeout(r, 260));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const slotAfter = el.querySelector('.chat-load-older-slot') as HTMLElement | null;
        const afterEl = anchorId ? el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null : null;
        const afterTop = afterEl ? afterEl.getBoundingClientRect().top - rootTop : -999;
        return {
          anchorId,
          beforeTop: expectedTop,
          afterTop,
          slotHeightDuring: slot ? Math.round(slot.getBoundingClientRect().height) : 0,
          slotHeightAfter: slotAfter ? Math.round(slotAfter.getBoundingClientRect().height) : 0,
          loadOlderCalls: (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls,
          hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
        };
      });
      expect(anchorCheckReveal.anchorId).not.toBeNull();
      expect(Math.abs(anchorCheckReveal.afterTop - anchorCheckReveal.beforeTop)).toBeLessThanOrEqual(2);
      expect(anchorCheckReveal.slotHeightDuring).toBe(40);
      expect(anchorCheckReveal.slotHeightAfter).toBe(40);
      expect(anchorCheckReveal.hasScrollBtn).toBe(true);

      // Now scroll near top (< 320px) to trigger async onLoadOlder while touching & streaming tail
      await page.waitForTimeout(1050);
      const beforeAsyncLoad = await page.evaluate(async () => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        el.scrollTop = 180;
        el.dispatchEvent(new Event('scroll'));
        await new Promise((r) => requestAnimationFrame(r));
        const rootTop = el.getBoundingClientRect().top;
        const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-event-id]'));
        const firstVisible = rows.find((n) => n.getBoundingClientRect().bottom - rootTop > 1);
        return {
          anchorId: firstVisible?.getAttribute('data-event-id') ?? null,
          beforeTop: firstVisible ? firstVisible.getBoundingClientRect().top - rootTop : -999,
          calls: (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls,
        };
      });
      expect(beforeAsyncLoad.calls).toBeGreaterThanOrEqual(1);
      expect(beforeAsyncLoad.anchorId).not.toBeNull();

      // Enter loadingOlder=true + intervening tail streaming chunk while finger is touching
      await sendTouch('touchStart', 420);
      await page.waitForTimeout(16);
      await page.evaluate(async (ev) => {
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: true,
          hasOlderHistory: true,
        });
        await new Promise((r) => requestAnimationFrame(r));
      }, [...initialEvents, mkEvt('stream-tail-1', 200, 'Live chunk during loadOlder')]);

      const midFlightState = await page.evaluate(() => {
        const slot = document.querySelector('.chat-load-older-slot') as HTMLElement | null;
        return {
          slotHeight: slot ? Math.round(slot.getBoundingClientRect().height) : 0,
          hasSpinner: Boolean(document.querySelector('.chat-load-older-status .chat-refreshing-spinner')),
        };
      });
      expect(midFlightState.slotHeight).toBe(40);
      expect(midFlightState.hasSpinner).toBe(true);

      // Prepend tall older batch (220px rows vs 72px estimate) while finger is still down -> anchor stays pinned!
      await page.evaluate(async (ev) => {
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: false,
          hasOlderHistory: false,
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, [...olderBatch, ...initialEvents, mkEvt('stream-tail-1', 200, 'Live chunk during loadOlder')]);

      const duringTouchPrepend = await page.evaluate((anchorId) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        const rootTop = el.getBoundingClientRect().top;
        const node = el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null;
        return {
          found: Boolean(node),
          top: node ? node.getBoundingClientRect().top - rootTop : -999,
          scrollTop: el.scrollTop,
        };
      }, beforeAsyncLoad.anchorId!);
      expect(duringTouchPrepend.found).toBe(true);
      expect(Math.abs(duringTouchPrepend.top - beforeAsyncLoad.beforeTop)).toBeLessThanOrEqual(2);

      // Release touch, let idle reconcile materialize bias into scrollTop, then verify anchor didn't jump and 0 -> 1s no loop
      await sendTouch('touchEnd', 420);
      await page.waitForTimeout(300);
      const afterIdlePrepend = await page.evaluate((anchorId) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        const rootTop = el.getBoundingClientRect().top;
        const node = el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null;
        return {
          top: node ? node.getBoundingClientRect().top - rootTop : -999,
          scrollTop: el.scrollTop,
          hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
        };
      }, beforeAsyncLoad.anchorId!);
      expect(Math.abs(afterIdlePrepend.top - beforeAsyncLoad.beforeTop)).toBeLessThanOrEqual(2);
      expect(afterIdlePrepend.scrollTop).toBeGreaterThan(2000);
      expect(afterIdlePrepend.hasScrollBtn).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('counterexample: short list (<=24) avoids double compensation on desktop and absorbs prepend + tail growth cleanly without writes during touch', { timeout: 60000 }, async () => {
    const harness = await openPagedChatHarness();
    if (!harness) return;
    const { page, sendTouch } = harness;
    try {
      const mkEvt = (id: string, idx: number, text: string, streaming = false) => ({
        eventId: id,
        type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
        ts: 1_700_000_100_000 + idx * 10,
        epoch: 1,
        seq: idx,
        sessionId: 'deck_short_list_e2e_brain',
        source: 'daemon',
        confidence: 'high',
        payload: { text, streaming },
      });
      const initialShort = Array.from({ length: 12 }, (_, i) => mkEvt(`short-${i + 5}`, i + 5, `Short item ${i + 5}`));
      const prependFive = Array.from({ length: 5 }, (_, i) => mkEvt(`short-${i}`, i, `Short item ${i}`));

      // Case 1: Desktop (non-touch) 12 -> 17 items: single exact scrollTop write, 0 double compensation
      await page.evaluate(async (ev) => {
        (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls = 0;
        (window as unknown as { __handleLoadOlder: () => void }).__handleLoadOlder = () => {
          (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls += 1;
        };
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: false,
          hasOlderHistory: true,
          sessionId: 'deck_short_list_desktop',
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, initialShort);

      const desktopResult = await page.evaluate(async (prep) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
        el.scrollTop = 180;
        el.dispatchEvent(new Event('scroll'));
        await new Promise((r) => setTimeout(r, 200));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const rootTop = el.getBoundingClientRect().top;
        const firstVisible = Array.from(el.querySelectorAll<HTMLElement>('[data-event-id]'))
          .find((n) => n.getBoundingClientRect().bottom - rootTop > 1);
        const anchorId = firstVisible?.getAttribute('data-event-id') ?? null;
        const beforeTop = firstVisible ? firstVisible.getBoundingClientRect().top - rootTop : -999;

        const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
        const writes: number[] = [];
        Object.defineProperty(el, 'scrollTop', {
          configurable: true,
          get() { return desc.get!.call(this); },
          set(v: number) { writes.push(Math.round(v)); desc.set!.call(this, v); },
        });
        try {
          await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
            events: prep,
            loadingOlder: false,
            hasOlderHistory: false,
            sessionId: 'deck_short_list_desktop',
          });
          await new Promise((r) => setTimeout(r, 120));
        } finally {
          delete (el as unknown as { scrollTop?: number }).scrollTop;
        }
        const afterEl = anchorId ? el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null : null;
        const afterTop = afterEl ? afterEl.getBoundingClientRect().top - rootTop : -999;
        return { anchorId, beforeTop, afterTop, writes, finalScrollTop: Math.round(el.scrollTop) };
      }, [...prependFive, ...initialShort]);

      expect(desktopResult.anchorId).not.toBeNull();
      expect(desktopResult.writes.length).toBe(1);
      expect(Math.abs(desktopResult.afterTop - desktopResult.beforeTop)).toBeLessThanOrEqual(2);

      // Case 2: Mobile touch on 12 -> 17 items + simultaneous tail streaming growth (+98px) -> 0 writes during touch & touchend,
      // topSpacer absorbs prepend without visual jump, and idle reconcile excludes tail growth!
      await page.evaluate(async (ev) => {
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: false,
          hasOlderHistory: true,
          sessionId: 'deck_short_list_touch',
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, initialShort);

      const touchSetup = await page.evaluate(async () => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
        el.scrollTop = 180;
        el.dispatchEvent(new Event('scroll'));
        await new Promise((r) => setTimeout(r, 200));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const rootTop = el.getBoundingClientRect().top;
        const firstVisible = Array.from(el.querySelectorAll<HTMLElement>('[data-event-id]'))
          .find((n) => n.getBoundingClientRect().bottom - rootTop > 1);
        const anchorId = firstVisible?.getAttribute('data-event-id') ?? null;
        const beforeTop = firstVisible ? firstVisible.getBoundingClientRect().top - rootTop : -999;
        const beforeScrollTop = Math.round(el.scrollTop);
        const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
        (window as unknown as { __touchWrites: number[] }).__touchWrites = [];
        Object.defineProperty(el, 'scrollTop', {
          configurable: true,
          get() { return desc.get!.call(this); },
          set(v: number) {
            (window as unknown as { __touchWrites: number[] }).__touchWrites.push(Math.round(v));
            desc.set!.call(this, v);
          },
        });
        return { anchorId, beforeTop, beforeScrollTop };
      });

      await sendTouch('touchStart', 420);
      await page.waitForTimeout(16);
      const streamedTail = mkEvt('short-16-stream', 20, 'Short tail growth line 1\nLine 2\nLine 3\nLine 4', true);
      await page.evaluate(async (ev) => {
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: false,
          hasOlderHistory: false,
          sessionId: 'deck_short_list_touch',
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, [...prependFive, ...initialShort, streamedTail]);

      const duringTouch = await page.evaluate((anchorId) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        const rootTop = el.getBoundingClientRect().top;
        const node = el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null;
        return {
          writes: [...(window as unknown as { __touchWrites: number[] }).__touchWrites],
          top: node ? node.getBoundingClientRect().top - rootTop : -999,
        };
      }, touchSetup.anchorId!);
      expect(duringTouch.writes).toEqual([]);
      expect(Math.abs(duringTouch.top - touchSetup.beforeTop)).toBeLessThanOrEqual(2);

      // End touch: still 0 immediate tail-contaminated writes while momentum guard is active; then idle reconciles exact prepend only
      await sendTouch('touchEnd', 420);
      await page.waitForTimeout(40);
      const rightAfterTouchEnd = await page.evaluate((anchorId) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        const rootTop = el.getBoundingClientRect().top;
        const node = el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null;
        return {
          writes: [...(window as unknown as { __touchWrites: number[] }).__touchWrites],
          top: node ? node.getBoundingClientRect().top - rootTop : -999,
        };
      }, touchSetup.anchorId!);
      expect(rightAfterTouchEnd.writes).toEqual([]);
      expect(Math.abs(rightAfterTouchEnd.top - touchSetup.beforeTop)).toBeLessThanOrEqual(2);

      await page.waitForTimeout(240);
      const afterIdle = await page.evaluate((anchorId) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        const rootTop = el.getBoundingClientRect().top;
        const node = el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null;
        const writes = [...(window as unknown as { __touchWrites: number[] }).__touchWrites];
        delete (el as unknown as { scrollTop?: number }).scrollTop;
        return {
          writes,
          top: node ? node.getBoundingClientRect().top - rootTop : -999,
          finalScrollTop: Math.round(el.scrollTop),
          hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
        };
      }, touchSetup.anchorId!);
      expect(afterIdle.writes.length).toBe(1);
      expect(Math.abs(afterIdle.finalScrollTop - desktopResult.finalScrollTop)).toBeLessThanOrEqual(4);
      expect(Math.abs(afterIdle.top - touchSetup.beforeTop)).toBeLessThanOrEqual(2);
      expect(afterIdle.hasScrollBtn).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('counterexample: never flushes negative bias or aborts momentum when post-touchend inertia crosses <= 16px down to 0px', { timeout: 60000 }, async () => {
    const harness = await openPagedChatHarness();
    if (!harness) return;
    const { page, sendTouch } = harness;
    try {
      const mkEvt = (id: string, idx: number, text: string) => ({
        eventId: id,
        type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
        ts: 1_700_000_200_000 + idx * 10,
        epoch: 1,
        seq: idx,
        sessionId: 'deck_momentum_bias_e2e',
        source: 'daemon',
        confidence: 'high',
        payload: { text, streaming: false },
      });
      const base40 = Array.from({ length: 40 }, (_, i) => mkEvt(`m-${i + 18}`, i + 18, `Message ${i + 18}`));
      const prepend18 = Array.from({ length: 18 }, (_, i) => mkEvt(`old-tall-${i}`, i, `Older ${i}`));

      await page.evaluate(async (ev) => {
        (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls = 0;
        (window as unknown as { __handleLoadOlder: () => void }).__handleLoadOlder = () => {
          (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls += 1;
        };
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: false,
          hasOlderHistory: true,
          sessionId: 'deck_momentum_bias_e2e',
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, base40);

      // Disengage & position near top (~220px), then start a real touch flick upward while prepending tall items
      // so Chromium's compositor generates genuine post-touchend momentum frames crossing <= 16px -> 0px!
      const setup = await page.evaluate(async () => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
        el.scrollTop = 220;
        el.dispatchEvent(new Event('scroll'));
        await new Promise((r) => setTimeout(r, 220));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const rootTop = el.getBoundingClientRect().top;
        const firstVisible = Array.from(el.querySelectorAll<HTMLElement>('[data-event-id]'))
          .find((n) => n.getBoundingClientRect().bottom - rootTop > 1);
        return {
          anchorId: firstVisible?.getAttribute('data-event-id') ?? null,
          beforeTop: firstVisible ? firstVisible.getBoundingClientRect().top - rootTop : -999,
        };
      });
      expect(setup.anchorId).not.toBeNull();

      await page.evaluate(() => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
        const w = window as unknown as {
          __momentumWrites: Array<{ value: number; domBefore: number }>;
          __observedScrollFrames: number[];
          __sawLowMomentum: boolean;
        };
        w.__momentumWrites = [];
        w.__observedScrollFrames = [];
        w.__sawLowMomentum = false;
        Object.defineProperty(el, 'scrollTop', {
          configurable: true,
          get() { return desc.get!.call(this); },
          set(v: number) {
            w.__momentumWrites.push({ value: Math.round(v), domBefore: Math.round(desc.get!.call(this)) });
            desc.set!.call(this, v);
          },
        });
        el.addEventListener('scroll', () => {
          const cur = Math.round(desc.get!.call(el));
          w.__observedScrollFrames.push(cur);
          if (cur <= 16) w.__sawLowMomentum = true;
        }, { passive: true });
      });

      await sendTouch('touchStart', 300);
      await page.waitForTimeout(16);
      await sendTouch('touchMove', 360);
      await page.waitForTimeout(16);
      // Prepend 18 tall items while finger is still dragging
      await page.evaluate(async (ev) => {
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: false,
          hasOlderHistory: false,
          sessionId: 'deck_momentum_bias_e2e',
        });
        await new Promise((r) => requestAnimationFrame(r));
      }, [...prepend18, ...base40]);
      // Fast upward fling (touchMove downward on screen -> scrolls up toward 0) then release
      await sendTouch('touchMove', 520);
      await page.waitForTimeout(12);
      await sendTouch('touchMove', 700);
      await page.waitForTimeout(12);
      await sendTouch('touchEnd', 700);

      // Wait for real Chromium compositor inertia to hit 0 and scrollend/idle reconcile to settle
      await page.waitForTimeout(450);

      const momentumReport = await page.evaluate((anchorId) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
        const w = window as unknown as {
          __momentumWrites: Array<{ value: number; domBefore: number }>;
          __observedScrollFrames: number[];
          __sawLowMomentum: boolean;
        };
        const writes = [...w.__momentumWrites];
        const frames = [...w.__observedScrollFrames];
        const sawLowMomentum = w.__sawLowMomentum;
        const finalScrollTop = Math.round(desc.get!.call(el));
        delete (el as unknown as { scrollTop?: number }).scrollTop;
        const rootTop = el.getBoundingClientRect().top;
        const anchorNode = el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null;
        return {
          writes,
          frames,
          sawLowMomentum,
          finalScrollTop,
          anchorFound: Boolean(anchorNode),
          anchorTop: anchorNode ? anchorNode.getBoundingClientRect().top - rootTop : -999,
          hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
        };
      }, setup.anchorId!);

      expect(momentumReport.sawLowMomentum).toBe(true);
      // Zero mid-momentum flush writes (no write while domBefore was in (0, 200] mid-fling except final settle after 0)!
      const midFlingWrites = momentumReport.writes.filter((w) => w.domBefore > 0 && w.domBefore < 200);
      expect(midFlingWrites).toEqual([]);
      expect(momentumReport.finalScrollTop).toBeGreaterThan(2000);
      expect(momentumReport.hasScrollBtn).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('counterexample: keeps .chat-load-older-slot 40px height constant on empty onLoadOlder end and final local reveal past 450ms timer', { timeout: 60000 }, async () => {
    const harness = await openPagedChatHarness();
    if (!harness) return;
    const { page } = harness;
    try {
      const mkEvt = (id: string, idx: number, text: string) => ({
        eventId: id,
        type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
        ts: 1_700_000_300_000 + idx * 10,
        epoch: 1,
        seq: idx,
        sessionId: 'deck_slot_constant_e2e',
        source: 'daemon',
        confidence: 'high',
        payload: { text, streaming: false },
      });

      // Case 1: 40 items where async onLoadOlder resolves empty (hasOlderHistory: true -> false)
      const list40 = Array.from({ length: 40 }, (_, i) => mkEvt(`slot40-${i}`, i, `Slot 40 message ${i}`));
      await page.evaluate(async (ev) => {
        (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls = 0;
        (window as unknown as { __handleLoadOlder: () => void }).__handleLoadOlder = () => {
          (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls += 1;
        };
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: false,
          hasOlderHistory: true,
          sessionId: 'deck_slot_empty_end',
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, list40);

      const emptyRespCheck = await page.evaluate(async (ev) => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
        el.scrollTop = 180;
        el.dispatchEvent(new Event('scroll'));
        await new Promise((r) => setTimeout(r, 200));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const rootTop = el.getBoundingClientRect().top;
        const firstVisible = Array.from(el.querySelectorAll<HTMLElement>('[data-event-id]'))
          .find((n) => n.getBoundingClientRect().bottom - rootTop > 1);
        const anchorId = firstVisible?.getAttribute('data-event-id') ?? null;
        const beforeTop = firstVisible ? firstVisible.getBoundingClientRect().top - rootTop : -999;

        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: true,
          hasOlderHistory: true,
          sessionId: 'deck_slot_empty_end',
        });
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: false,
          hasOlderHistory: false,
          sessionId: 'deck_slot_empty_end',
        });
        await new Promise((r) => setTimeout(r, 250));
        const slot = el.querySelector('.chat-load-older-slot') as HTMLElement | null;
        const afterEl = anchorId ? el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null : null;
        return {
          beforeTop,
          afterTop: afterEl ? afterEl.getBoundingClientRect().top - rootTop : -999,
          slotHeight: slot ? Math.round(slot.getBoundingClientRect().height) : 0,
        };
      }, list40);
      expect(emptyRespCheck.slotHeight).toBe(40);
      expect(Math.abs(emptyRespCheck.afterTop - emptyRespCheck.beforeTop)).toBeLessThanOrEqual(2);

      // Case 2: 120 items with hasOlderHistory=false reaching final local reveal -> wait past 450ms revealingOlder timer!
      const list120 = Array.from({ length: 120 }, (_, i) => mkEvt(`slot120-${i}`, i, `Slot 120 message ${i}`));
      await page.evaluate(async (ev) => {
        await (window as unknown as { __mountPagedChat: (o: unknown) => Promise<void> }).__mountPagedChat({
          events: ev,
          loadingOlder: false,
          hasOlderHistory: false,
          sessionId: 'deck_slot_local_final',
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, list120);

      const finalRevealCheck = await page.evaluate(async () => {
        const el = document.querySelector('.chat-view') as HTMLElement;
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
        el.scrollTop = 340;
        el.dispatchEvent(new Event('scroll'));
        await new Promise((r) => setTimeout(r, 220));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const rootTop = el.getBoundingClientRect().top;
        const firstVisible = Array.from(el.querySelectorAll<HTMLElement>('[data-event-id]'))
          .find((n) => n.getBoundingClientRect().bottom - rootTop > 1);
        const anchorId = firstVisible?.getAttribute('data-event-id') ?? null;
        const expectedTop = firstVisible ? (firstVisible.getBoundingClientRect().top - rootTop) + 100 : -999;

        // Cross into <320 (240px) -> triggers final reveal (120 -> all 120 visible, hiddenRenderedItemCount = 0)
        el.scrollTop = 240;
        el.dispatchEvent(new Event('scroll'));
        await new Promise((r) => setTimeout(r, 260)); // during revealingOlder (450ms timer not yet ended)
        const duringEl = anchorId ? el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null : null;
        const duringTop = duringEl ? duringEl.getBoundingClientRect().top - rootTop : -999;
        const slotDuring = el.querySelector('.chat-load-older-slot') as HTMLElement | null;

        await new Promise((r) => setTimeout(r, 300)); // past 450ms revealingOlder timer end -> revealingOlder flips false!
        const afterEl = anchorId ? el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null : null;
        const afterTop = afterEl ? afterEl.getBoundingClientRect().top - rootTop : -999;
        const slotAfter = el.querySelector('.chat-load-older-slot') as HTMLElement | null;
        return {
          expectedTop,
          duringTop,
          afterTop,
          slotDuringHeight: slotDuring ? Math.round(slotDuring.getBoundingClientRect().height) : 0,
          slotAfterHeight: slotAfter ? Math.round(slotAfter.getBoundingClientRect().height) : 0,
        };
      });
      expect(finalRevealCheck.slotDuringHeight).toBe(40);
      expect(finalRevealCheck.slotAfterHeight).toBe(40);
      expect(Math.abs(finalRevealCheck.duringTop - finalRevealCheck.expectedTop)).toBeLessThanOrEqual(2);
      expect(Math.abs(finalRevealCheck.afterTop - finalRevealCheck.duringTop)).toBeLessThanOrEqual(2);
    } finally {
      await harness.close();
    }
  });
});
