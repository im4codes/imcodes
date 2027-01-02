/**
 * @vitest-environment node
 *
 * Real Chromium mobile viewport (390x844, hasTouch: true) verification for:
 *  1. Unread badge (`↓ N`) counting strictly finalized, non-empty `assistant.text` replies.
 *  2. Keep-alive tab hide/reveal (`display: none -> contents`, `visible: true -> false -> true`,
 *     `preserveScrollOnReveal=true`) preserving both follower pin and reader anchor.
 *  3. Upward scrolling through 60+ tall variable-height messages (400-900px) without teleports,
 *     with idle reconcile flushing negative top bias (`marginTop: 0px`) at ~0px visual jump
 *     and without premature `onLoadOlder` triggers mid-list.
 *
 * Verified in both dark and light themes. Set `CHAT_SCROLL_SHOT_DIR` to save PNG captures.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from '../helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

interface TestEvent {
  eventId: string;
  type: string;
  sessionId: string;
  ts: number;
  epoch: number;
  seq: number;
  source: string;
  confidence: string;
  payload: Record<string, unknown>;
}

function buildTallHistory(count: number): TestEvent[] {
  const events: TestEvent[] = [];
  for (let i = 0; i < count; i += 1) {
    const isUser = i % 2 === 0;
    // Alternate realistic long blocks so unmeasured rows range ~400-880px on 390px mobile.
    const lines = 12 + ((i * 7) % 16);
    const body = Array.from(
      { length: lines },
      (_, l) => `Row ${i} line ${l + 1}: mobile layout verification content paragraph for variable height.`,
    ).join('\n\n');
    events.push({
      eventId: `m-${i}`,
      type: isUser ? 'user.message' : 'assistant.text',
      sessionId: 'deck_mobile_scroll_unread',
      ts: 1_000 + i * 100,
      epoch: 1,
      seq: i + 1,
      source: 'daemon',
      confidence: 'high',
      payload: {
        text: isUser ? `Prompt #${i}\n\n${body}` : `Reply #${i}\n\n${body}`,
        ...(isUser ? {} : { streaming: false }),
      },
    });
  }
  return events;
}

function buildNoiseEvents(startSeq: number): TestEvent[] {
  return [
    { eventId: `think-${startSeq}`, type: 'assistant.thinking', sessionId: 'deck_mobile_scroll_unread', ts: 50_000 + startSeq, epoch: 1, seq: startSeq, source: 'daemon', confidence: 'high', payload: { text: 'Analyzing logs...' } },
    { eventId: `tc-${startSeq}`, type: 'tool.call', sessionId: 'deck_mobile_scroll_unread', ts: 50_001 + startSeq, epoch: 1, seq: startSeq + 1, source: 'daemon', confidence: 'high', payload: { toolName: 'Bash', input: { command: 'npm test' } } },
    { eventId: `tr-${startSeq}`, type: 'tool.result', sessionId: 'deck_mobile_scroll_unread', ts: 50_002 + startSeq, epoch: 1, seq: startSeq + 2, source: 'daemon', confidence: 'high', payload: { output: 'all good' } },
    { eventId: `fc-${startSeq}`, type: 'file.change', sessionId: 'deck_mobile_scroll_unread', ts: 50_003 + startSeq, epoch: 1, seq: startSeq + 3, source: 'daemon', confidence: 'high', payload: { path: 'web/src/components/ChatView.tsx' } },
    { eventId: `ss-${startSeq}`, type: 'session.state', sessionId: 'deck_mobile_scroll_unread', ts: 50_004 + startSeq, epoch: 1, seq: startSeq + 4, source: 'daemon', confidence: 'high', payload: { state: 'running' } },
    { eventId: `mc-${startSeq}`, type: 'memory.context', sessionId: 'deck_mobile_scroll_unread', ts: 50_005 + startSeq, epoch: 1, seq: startSeq + 5, source: 'daemon', confidence: 'high', payload: { items: [] } },
    { eventId: `tp-${startSeq}`, type: 'task.pair', sessionId: 'deck_mobile_scroll_unread', ts: 50_006 + startSeq, epoch: 1, seq: startSeq + 6, source: 'daemon', confidence: 'high', payload: { status: 'working' } },
    { eventId: `auto-${startSeq}`, type: 'assistant.text', sessionId: 'deck_mobile_scroll_unread', ts: 50_007 + startSeq, epoch: 1, seq: startSeq + 7, source: 'daemon', confidence: 'high', payload: { text: 'heartbeat', automation: true } },
    { eventId: `empty-${startSeq}`, type: 'assistant.text', sessionId: 'deck_mobile_scroll_unread', ts: 50_008 + startSeq, epoch: 1, seq: startSeq + 8, source: 'daemon', confidence: 'high', payload: { text: '   ' } },
  ];
}

describe('ChatView — mobile scroll & unread badge (390x844, dark + light Chromium)', () => {
  it('preserves anchor on tall upward scrolls & keep-alive tab switches and counts only finalized text', { timeout: 90_000 }, async () => {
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
    const darkCss = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(webDir, 'src/styles-light.css'));
    const shotDir = process.env.CHAT_SCROLL_SHOT_DIR || '';
    if (shotDir) mkdirSync(shotDir, { recursive: true });

    const compiled = await build({
      absWorkingDir: webDir,
      stdin: {
        contents: `
          import { render } from 'preact';
          import i18n from ${JSON.stringify(i18nPath)};
          import { ChatView } from ${JSON.stringify(chatViewPath)};
          window.__loadOlderCalls = 0;
          window.__mountApp = async (opts) => {
            await i18n.changeLanguage('en');
            const root = document.getElementById('root');
            const wrapperStyle = opts.visible ? 'display:contents' : 'display:none';
            render(
              <div id="tab-pane" style={wrapperStyle}>
                <ChatView
                  events={opts.events}
                  loading={false}
                  hasOlderHistory={true}
                  onLoadOlder={() => { window.__loadOlderCalls += 1; }}
                  sessionId={opts.sessionId}
                  visible={opts.visible}
                  preserveScrollOnReveal={true}
                />
              </div>,
              root,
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
      for (const theme of ['dark', 'light'] as const) {
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
          colorScheme: theme,
        });
        const page = await context.newPage();
        await page.route('https://imcodes.test/**', async (route) => {
          if (route.request().url() === 'https://imcodes.test/mobile.html') {
            await route.fulfill({
              status: 200,
              contentType: 'text/html; charset=utf-8',
              body: `<!doctype html><html data-theme="${theme}"><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><style>
                ${darkCss}
                ${theme === 'light' ? lightCss : ''}
                html, body, #root { margin: 0; padding: 0; width: 390px; height: 844px !important; max-height: 844px !important; overflow: hidden !important; }
                .chat-main { height: 844px !important; max-height: 844px !important; min-height: 0 !important; display: flex !important; flex-direction: column !important; overflow: hidden !important; }
                .chat-view { flex: 1 1 0% !important; height: 0 !important; min-height: 0 !important; overflow-y: auto !important; }
                .chat-user, .chat-assistant { min-height: 400px; box-sizing: border-box !important; }
              </style></head><body><div id="root"></div></body></html>`,
            });
            return;
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        });
        await page.goto('https://imcodes.test/mobile.html');
        await page.addScriptTag({ content: bundleCode });

        const history = buildTallHistory(64);
        const sessionId = `deck_mobile_scroll_${theme}`;
        await page.evaluate(async (opts) => {
          await (window as unknown as { __mountApp: (o: unknown) => Promise<void> }).__mountApp(opts);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }, { events: history, visible: true, sessionId });
        await page.waitForFunction(() => Boolean(document.querySelector('[data-event-id="m-63"]')), { timeout: 8000 });
        await page.waitForTimeout(200);

        // 1) Multi-swipe upward CDP touch gestures through tall unmeasured rows.
        const cdp = await context.newCDPSession(page);
        const sendTouch = async (type: 'touchStart' | 'touchMove' | 'touchEnd', y: number) => {
          await cdp.send('Input.dispatchTouchEvent', {
            type,
            touchPoints: type === 'touchEnd' ? [] : [{ x: 195, y, id: 0 }],
          });
        };

        const beforeSwipes = await page.evaluate(() => {
          const el = document.querySelector('.chat-view') as HTMLElement;
          return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight };
        });
        expect(beforeSwipes.scrollTop).toBeGreaterThan(0);

        // Wait for compositor momentum to settle completely before measuring idle reconcile.
        const settleMomentum = async () => {
          await page.evaluate(() => new Promise<void>((resolve) => {
            const el = document.querySelector('.chat-view') as HTMLElement;
            let last = el.scrollTop;
            let stable = 0;
            const step = () => {
              const cur = el.scrollTop;
              if (Math.abs(cur - last) <= 0.5) {
                stable += 1;
                if (stable >= 6) { resolve(); return; }
              } else {
                stable = 0;
                last = cur;
              }
              requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
          }));
        };

        // Track every idle bias-flush transition (`marginTop < 0 -> 0`) separately from
        // natural touch momentum so a compensated `scrollTop` write is judged strictly by
        // zero visual anchor movement, never mistaken for a momentum mismatch.
        await page.evaluate(() => {
          const el = document.querySelector('.chat-view') as HTMLElement;
          const recorder = {
            minMarginTop: 0,
            lowScrollWithNegBias: false,
            flushes: [] as Array<{
              anchorId: string;
              beforeTop: number;
              afterTop: number;
              scrollTopBefore: number;
              scrollTopAfter: number;
              marginBefore: number;
            }>,
            prevMargin: 0,
            prevScrollTop: el.scrollTop,
            prevAnchorId: null as string | null,
            prevAnchorTop: 0,
            active: true,
          };
          const sample = () => {
            const spacer = el.querySelector('[data-virtual-spacer="true"]') as HTMLElement | null;
            const margin = spacer ? parseFloat(spacer.style.marginTop || '0') || 0 : 0;
            const rootTop = el.getBoundingClientRect().top;
            const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-event-id]'));
            const vis = rows.find((n) => n.getBoundingClientRect().bottom - rootTop > 40) ?? rows[0];
            const anchorId = vis?.getAttribute('data-event-id') ?? null;
            const anchorTop = vis ? vis.getBoundingClientRect().top - rootTop : -999;
            if (margin < recorder.minMarginTop) recorder.minMarginTop = margin;
            if (margin < -100 && el.scrollTop < 320 && !el.querySelector('[data-event-id="m-0"]')) {
              recorder.lowScrollWithNegBias = true;
            }
            if (recorder.prevMargin < 0 && margin === 0 && recorder.prevAnchorId) {
              const afterEl = el.querySelector(`[data-event-id="${recorder.prevAnchorId}"]`) as HTMLElement | null;
              recorder.flushes.push({
                anchorId: recorder.prevAnchorId,
                beforeTop: recorder.prevAnchorTop,
                afterTop: afterEl ? afterEl.getBoundingClientRect().top - rootTop : -999,
                scrollTopBefore: recorder.prevScrollTop,
                scrollTopAfter: el.scrollTop,
                marginBefore: recorder.prevMargin,
              });
            }
            recorder.prevMargin = margin;
            recorder.prevScrollTop = el.scrollTop;
            recorder.prevAnchorId = anchorId;
            recorder.prevAnchorTop = anchorTop;
            if (recorder.active) requestAnimationFrame(sample);
          };
          (window as unknown as { __biasRecorder: typeof recorder }).__biasRecorder = recorder;
          requestAnimationFrame(sample);
        });

        for (let s = 0; s < 5; s += 1) {
          await sendTouch('touchStart', 220);
          await page.waitForTimeout(16);
          for (const y of [320, 440, 560, 680]) {
            await sendTouch('touchMove', y);
            await page.waitForTimeout(16);
          }
          await sendTouch('touchEnd', 680);
          await page.waitForTimeout(60);
        }

        // Phase 1: Wait for compositor momentum to settle completely before measuring idle state.
        await settleMomentum();
        await page.waitForTimeout(300);

        const settledState = await page.evaluate(() => {
          const el = document.querySelector('.chat-view') as HTMLElement;
          const recorder = (window as unknown as {
            __biasRecorder: {
              active: boolean;
              minMarginTop: number;
              lowScrollWithNegBias: boolean;
              flushes: Array<{ anchorId: string; beforeTop: number; afterTop: number; scrollTopBefore: number; scrollTopAfter: number; marginBefore: number }>;
            };
          }).__biasRecorder;
          recorder.active = false;
          const rootTop = el.getBoundingClientRect().top;
          const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-event-id]'));
          const vis = rows.find((n) => n.getBoundingClientRect().bottom - rootTop > 40) ?? rows[0];
          const spacer = el.querySelector('[data-virtual-spacer="true"]') as HTMLElement | null;
          return {
            anchorId: vis?.getAttribute('data-event-id') ?? null,
            anchorTop: vis ? vis.getBoundingClientRect().top - rootTop : -1,
            scrollTop: el.scrollTop,
            marginTop: spacer ? parseFloat(spacer.style.marginTop || '0') || 0 : 0,
            loadOlderCalls: (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls,
            flushes: recorder.flushes,
          };
        });
        expect(settledState.anchorId).not.toBeNull();
        expect(settledState.anchorId).not.toBe('m-0');
        expect(settledState.marginTop).toBe(0);
        expect(settledState.loadOlderCalls).toBe(0);
        // Every recorded idle bias flush must preserve visual anchor position (<= 3px)
        // regardless of the compensated scrollTop delta.
        for (const flush of settledState.flushes) {
          expect(flush.afterTop).not.toBe(-999);
          expect(Math.abs(flush.afterTop - flush.beforeTop)).toBeLessThanOrEqual(3);
        }

        // Phase 2: Prove idle stability — with momentum finished, anchor stays mounted at exact position.
        await page.waitForTimeout(220);
        const postIdle = await page.evaluate((anchorId) => {
          const el = document.querySelector('.chat-view') as HTMLElement;
          const rootTop = el.getBoundingClientRect().top;
          const vis = anchorId ? el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null : null;
          const spacer = el.querySelector('[data-virtual-spacer="true"]') as HTMLElement | null;
          return {
            found: Boolean(vis),
            anchorTop: vis ? vis.getBoundingClientRect().top - rootTop : -999,
            marginTop: spacer ? parseFloat(spacer.style.marginTop || '0') || 0 : 0,
            loadOlderCalls: (window as unknown as { __loadOlderCalls: number }).__loadOlderCalls,
          };
        }, settledState.anchorId);
        expect(postIdle.found).toBe(true);
        expect(Math.abs(postIdle.anchorTop - settledState.anchorTop)).toBeLessThanOrEqual(2);
        expect(postIdle.marginTop).toBe(0);
        expect(postIdle.loadOlderCalls).toBe(0);

        const settledAnchor = { anchorId: settledState.anchorId, anchorTop: settledState.anchorTop };

        if (shotDir) {
          await page.screenshot({ path: join(shotDir, `01-upward-scroll-${theme}.png`) });
        }

        // 2) Unread badge: noise + 10 streaming chunks keep count at 0; 2 final replies -> 2.
        const noise = buildNoiseEvents(200);
        for (let c = 1; c <= 10; c += 1) {
          const streaming = [
            ...history,
            ...noise,
            {
              eventId: 'a-live-1',
              type: 'assistant.text',
              sessionId,
              ts: 60_000 + c,
              epoch: 1,
              seq: 300,
              source: 'daemon',
              confidence: 'high',
              payload: { text: `Streaming chunk ${c}...`, streaming: true },
            },
          ];
          await page.evaluate(async (opts) => {
            await (window as unknown as { __mountApp: (o: unknown) => Promise<void> }).__mountApp(opts);
          }, { events: streaming, visible: true, sessionId });
        }
        await page.waitForTimeout(80);
        const badgeWhileStreaming = await page.evaluate(() => {
          const el = document.querySelector('.chat-scroll-btn');
          const match = el?.textContent?.trim().match(/(\d+)/);
          return match ? Number(match[1]) : 0;
        });
        expect(badgeWhileStreaming).toBe(0);

        const withTwoFinals = [
          ...history,
          ...noise,
          {
            eventId: 'a-live-1',
            type: 'assistant.text',
            sessionId,
            ts: 61_000,
            epoch: 1,
            seq: 300,
            source: 'daemon',
            confidence: 'high',
            payload: { text: 'First completed answer from the assistant.', streaming: false },
          },
          {
            eventId: 'a-live-2',
            type: 'assistant.text',
            sessionId,
            ts: 62_000,
            epoch: 1,
            seq: 301,
            source: 'daemon',
            confidence: 'high',
            payload: { text: 'Second completed answer from the assistant.', streaming: false },
          },
        ];
        await page.evaluate(async (opts) => {
          await (window as unknown as { __mountApp: (o: unknown) => Promise<void> }).__mountApp(opts);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }, { events: withTwoFinals, visible: true, sessionId });
        await page.waitForTimeout(120);

        const readerPreHide = await page.evaluate((anchorId) => {
          const el = document.querySelector('.chat-view') as HTMLElement;
          const rootTop = el.getBoundingClientRect().top;
          const vis = anchorId ? el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null : null;
          const badge = document.querySelector('.chat-scroll-btn');
          const match = badge?.textContent?.trim().match(/(\d+)/);
          return {
            badge: match ? Number(match[1]) : 0,
            anchorTop: vis ? vis.getBoundingClientRect().top - rootTop : -999,
            hasScrollBtn: Boolean(badge),
          };
        }, settledAnchor.anchorId);
        expect(readerPreHide.hasScrollBtn).toBe(true);
        expect(readerPreHide.badge).toBe(2);
        if (shotDir) {
          await page.screenshot({ path: join(shotDir, `02-unread-badge-${theme}.png`) });
        }

        // 3) Keep-alive tab switch: display:none + visible:false, push noise + 1 final reply, then reveal.
        await page.evaluate(async (opts) => {
          await (window as unknown as { __mountApp: (o: unknown) => Promise<void> }).__mountApp(opts);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }, { events: withTwoFinals, visible: false, sessionId });

        const withHiddenThird = [
          ...withTwoFinals,
          ...buildNoiseEvents(400),
          {
            eventId: 'a-live-3',
            type: 'assistant.text',
            sessionId,
            ts: 70_000,
            epoch: 1,
            seq: 450,
            source: 'daemon',
            confidence: 'high',
            payload: { text: 'Third finalized reply delivered while tab was hidden.', streaming: false },
          },
        ];
        await page.evaluate(async (opts) => {
          await (window as unknown as { __mountApp: (o: unknown) => Promise<void> }).__mountApp(opts);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }, { events: withHiddenThird, visible: false, sessionId });

        // Reveal tab (display:contents, visible:true).
        await page.evaluate(async (opts) => {
          await (window as unknown as { __mountApp: (o: unknown) => Promise<void> }).__mountApp(opts);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }, { events: withHiddenThird, visible: true, sessionId });
        await page.waitForTimeout(250);

        const readerPostReveal = await page.evaluate((anchorId) => {
          const el = document.querySelector('.chat-view') as HTMLElement;
          const rootTop = el.getBoundingClientRect().top;
          const vis = anchorId ? el.querySelector(`[data-event-id="${anchorId}"]`) as HTMLElement | null : null;
          const badge = document.querySelector('.chat-scroll-btn');
          const match = badge?.textContent?.trim().match(/(\d+)/);
          return {
            found: Boolean(vis),
            anchorTop: vis ? vis.getBoundingClientRect().top - rootTop : -999,
            badge: match ? Number(match[1]) : 0,
            scrollTop: el.scrollTop,
          };
        }, settledAnchor.anchorId);
        expect(readerPostReveal.found).toBe(true);
        expect(Math.abs(readerPostReveal.anchorTop - readerPreHide.anchorTop)).toBeLessThanOrEqual(4);
        expect(readerPostReveal.badge).toBe(3);

        if (shotDir) {
          await page.screenshot({ path: join(shotDir, `03-post-tab-reveal-${theme}.png`) });
        }

        // 4) Follower keep-alive tab switch stays pinned at bottom with no scroll button.
        await page.click('.chat-scroll-btn');
        await page.waitForTimeout(200);
        await page.evaluate(async (opts) => {
          await (window as unknown as { __mountApp: (o: unknown) => Promise<void> }).__mountApp(opts);
        }, { events: withHiddenThird, visible: false, sessionId });
        const withFourth = [
          ...withHiddenThird,
          ...buildNoiseEvents(500),
          {
            eventId: 'a-live-4',
            type: 'assistant.text',
            sessionId,
            ts: 75_000,
            epoch: 1,
            seq: 550,
            source: 'daemon',
            confidence: 'high',
            payload: { text: 'Fourth reply while following and hidden.', streaming: false },
          },
        ];
        await page.evaluate(async (opts) => {
          await (window as unknown as { __mountApp: (o: unknown) => Promise<void> }).__mountApp(opts);
        }, { events: withFourth, visible: false, sessionId });
        await page.evaluate(async (opts) => {
          await (window as unknown as { __mountApp: (o: unknown) => Promise<void> }).__mountApp(opts);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }, { events: withFourth, visible: true, sessionId });
        await page.waitForTimeout(200);

        const followerPostReveal = await page.evaluate(() => {
          const el = document.querySelector('.chat-view') as HTMLElement;
          return {
            distance: el.scrollHeight - el.clientHeight - el.scrollTop,
            hasScrollBtn: Boolean(document.querySelector('.chat-scroll-btn')),
          };
        });
        expect(followerPostReveal.distance).toBeLessThanOrEqual(2);
        expect(followerPostReveal.hasScrollBtn).toBe(false);

        await context.close();
      }
    } finally {
      await browser.close();
    }
  });
});
