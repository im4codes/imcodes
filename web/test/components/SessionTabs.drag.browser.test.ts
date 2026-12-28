/**
 * @vitest-environment node
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from '../helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

const TEST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#0f172a;color:#e2e8f0;">
  <div id="app" style="width:100%;height:100%;"></div>
</body>
</html>`;

function resolveChromiumExecutable(chromiumPkg: typeof import('playwright').chromium): string | null {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override && existsSync(override)) return override;
  const bundled = chromiumPkg.executablePath();
  if (existsSync(bundled)) return bundled;
  if (process.platform === 'darwin') {
    const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (existsSync(systemChrome)) return systemChrome;
  }
  if (process.platform === 'linux') {
    for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

describe('SessionTabs real-Chromium mouse drag-to-reorder', () => {
  it('reorders tabs across buttons, gaps, padding, and empty bar space without false selection', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '../..');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const sessionTabsPath = resolve(webDir, 'src/components/SessionTabs.tsx');

    const compiled = await build({
      stdin: {
        contents: `
          import { render } from 'preact';
          import { useState } from 'preact/hooks';
          import { SessionTabs } from ${JSON.stringify(sessionTabsPath)};

          const SESSIONS = [
            { name: 'p_one', project: 'p1', role: 'brain', agentType: 'claude-code-sdk', state: 'idle', label: 'Pin1' },
            { name: 'u_alpha', project: 'a', role: 'brain', agentType: 'claude-code-sdk', state: 'idle', label: 'Alpha' },
            { name: 'u_beta', project: 'b', role: 'w1', agentType: 'codex-sdk', state: 'idle', label: 'Beta' },
            { name: 'u_gamma', project: 'g', role: 'w2', agentType: 'opencode', state: 'idle', label: 'Gamma' },
          ];

          window.__dragEvents = [];
          function Harness() {
            const [active, setActive] = useState('u_alpha');
            const [pinnedArr] = useState(['p_one']);
            const [tabOrder, setTabOrder] = useState(['p_one', 'u_alpha', 'u_beta', 'u_gamma']);
            window.__getTabState = () => ({ active, tabOrder });
            return (
              <div class="layout" style={{ width: '900px', padding: '16px' }}>
                <SessionTabs
                  sessions={SESSIONS}
                  activeSession={active}
                  onSelect={(name) => {
                    window.__dragEvents.push('select:' + name);
                    setActive(name);
                  }}
                  onStopProject={() => {}}
                  onRestartProject={() => {}}
                  sessionsLoaded={true}
                  pinned={new Set(pinnedArr)}
                  setPinnedArr={() => {}}
                  tabOrder={tabOrder}
                  setTabOrder={setTabOrder}
                  tabOrderHydrated={true}
                />
              </div>
            );
          }

          render(<Harness />, document.getElementById('app'));
        `,
        resolveDir: webDir,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      loader: { '.css': 'empty' },
      plugins: [{
        name: 'mock-i18n',
        setup(b) {
          b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'mock-i18n' }));
          b.onLoad({ filter: /.*/, namespace: 'mock-i18n' }, () => ({
            contents: `
              export function useTranslation() {
                return {
                  t: (k, f) => (typeof f === 'string' ? f : k),
                  i18n: { language: 'en' },
                };
              }
            `,
            loader: 'js',
          }));
        },
      },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });
    const bundleCode = compiled.outputFiles[0].text;

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 400 } });
      await page.route('https://imcodes.test/**', (route) => route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: TEST_HTML.replace('</head>', () => `<style>${css}</style></head>`),
      }));
      await page.goto('https://imcodes.test/session-tabs-drag');
      await page.addScriptTag({ content: bundleCode });
      await page.waitForSelector('.tab-bar [role="tab"]');

      const getRects = () => page.evaluate(() => {
        const bar = document.querySelector('.tab-bar')!.getBoundingClientRect();
        const wraps = Array.from(document.querySelectorAll('.tab-wrap')).map((el) => {
          const r = el.getBoundingClientRect();
          return {
            name: el.getAttribute('data-session-name')!,
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            cx: r.left + r.width / 2,
            cy: r.top + r.height / 2,
          };
        });
        return { bar: { left: bar.left, right: bar.right, top: bar.top, bottom: bar.bottom }, wraps };
      });

      const getVisibleOrder = () => page.evaluate(() =>
        Array.from(document.querySelectorAll('.tab-wrap')).map((el) => el.getAttribute('data-session-name')),
      );

      // 1) Drag inactive tab Beta starting 2px inside its left edge (border-drag regression!) into empty .tab-bar space right of Gamma
      let rects = await getRects();
      const beta1 = rects.wraps.find((w) => w.name === 'u_beta')!;
      const gamma1 = rects.wraps.find((w) => w.name === 'u_gamma')!;
      await page.mouse.move(beta1.left + 2, beta1.cy);
      await page.mouse.down();
      await page.mouse.move(beta1.left - 3, beta1.cy, { steps: 3 }); // leaves Beta within <= 6px
      await page.mouse.move(gamma1.right + 80, rects.bar.top + 2, { steps: 10 }); // top padding + past last tab

      const midDragCue = await page.evaluate(() => ({
        barDragging: document.querySelector('.tab-bar')?.classList.contains('is-tab-dragging') ?? false,
        gammaAfter: document.querySelector('.tab-wrap[data-session-name="u_gamma"]')?.classList.contains('tab-drop-target-after') ?? false,
      }));
      expect(midDragCue.barDragging).toBe(true);
      expect(midDragCue.gammaAfter).toBe(true);

      await page.mouse.up();
      expect(await getVisibleOrder()).toEqual(['p_one', 'u_alpha', 'u_gamma', 'u_beta']);
      expect(await page.evaluate(() => (window as unknown as { __dragEvents: string[]; __getTabState: () => { active: string } }).__dragEvents)).toEqual([]);
      expect(await page.evaluate(() => (window as unknown as { __getTabState: () => { active: string } }).__getTabState().active)).toBe('u_alpha');

      // 2) Drag active tab Alpha (u_alpha) right-to-left or left-to-right into gap between Gamma and Beta
      rects = await getRects();
      const alpha2 = rects.wraps.find((w) => w.name === 'u_alpha')!;
      const gamma2 = rects.wraps.find((w) => w.name === 'u_gamma')!;
      const beta2 = rects.wraps.find((w) => w.name === 'u_beta')!;
      const gapX = (gamma2.right + beta2.left) / 2;
      await page.mouse.move(alpha2.cx, alpha2.cy);
      await page.mouse.down();
      await page.mouse.move(gapX, rects.bar.bottom - 2, { steps: 10 });
      await page.mouse.up();
      expect(await getVisibleOrder()).toEqual(['p_one', 'u_gamma', 'u_alpha', 'u_beta']);

      // 3) Cross-group drag: drag unpinned u_beta over pinned p_one -> must be rejected cleanly
      rects = await getRects();
      const beta3 = rects.wraps.find((w) => w.name === 'u_beta')!;
      const pin3 = rects.wraps.find((w) => w.name === 'p_one')!;
      await page.mouse.move(beta3.cx, beta3.cy);
      await page.mouse.down();
      await page.mouse.move(pin3.cx, pin3.cy, { steps: 10 });
      const crossCueCount = await page.evaluate(() => document.querySelectorAll('.tab-drop-target, .tab-drop-target-after').length);
      expect(crossCueCount).toBe(0);
      await page.mouse.up();
      expect(await getVisibleOrder()).toEqual(['p_one', 'u_gamma', 'u_alpha', 'u_beta']);

      // 4) Normal click on Gamma immediately after drag selects Gamma once
      rects = await getRects();
      const gamma4 = rects.wraps.find((w) => w.name === 'u_gamma')!;
      await page.mouse.click(gamma4.cx, gamma4.cy);
      expect(await page.evaluate(() => (window as unknown as { __dragEvents: string[]; __getTabState: () => { active: string } }).__dragEvents)).toEqual(['select:u_gamma']);
      expect(await page.evaluate(() => (window as unknown as { __getTabState: () => { active: string } }).__getTabState().active)).toBe('u_gamma');

      // 5) Escape key mid-drag cancels cleanly even after waiting >400ms, moving, and releasing inside the same button
      rects = await getRects();
      const beta5 = rects.wraps.find((w) => w.name === 'u_beta')!;
      await page.mouse.move(beta5.cx, beta5.cy);
      await page.mouse.down();
      await page.mouse.move(beta5.cx + 11, beta5.cy, { steps: 4 });
      expect(await page.evaluate(() => document.querySelector('.tab-bar')?.classList.contains('is-tab-dragging') ?? false)).toBe(true);
      await page.keyboard.press('Escape');
      expect(await page.evaluate(() => document.querySelector('.tab-bar')?.classList.contains('is-tab-dragging') ?? false)).toBe(false);
      await page.waitForTimeout(500);
      await page.mouse.move(beta5.cx + 15, beta5.cy, { steps: 2 });
      expect(await page.evaluate(() => document.querySelector('.tab-bar')?.classList.contains('is-tab-dragging') ?? false)).toBe(false);
      await page.mouse.up();
      expect(await getVisibleOrder()).toEqual(['p_one', 'u_gamma', 'u_alpha', 'u_beta']);
      expect(await page.evaluate(() => (window as unknown as { __dragEvents: string[] }).__dragEvents)).toEqual(['select:u_gamma']);

      // Normal click after cancelled drag selects u_beta once
      await page.mouse.click(beta5.cx, beta5.cy);
      expect(await page.evaluate(() => (window as unknown as { __dragEvents: string[] }).__dragEvents)).toEqual(['select:u_gamma', 'select:u_beta']);

      // 6) Real Chromium touch tap (hasTouch: true) activates inactive tab exactly once (never double-fires from compat mouse events)
      const touchCtx = await browser.newContext({ viewport: { width: 430, height: 400 }, hasTouch: true, isMobile: true });
      const touchPage = await touchCtx.newPage();
      try {
        await touchPage.route('https://imcodes.test/**', (route) => route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: TEST_HTML.replace('</head>', () => `<style>${css}</style></head>`),
        }));
        await touchPage.goto('https://imcodes.test/session-tabs-touch');
        await touchPage.addScriptTag({ content: bundleCode });
        await touchPage.waitForSelector('.tab-bar [role="tab"]');
        await touchPage.locator('.tab').nth(2).tap();
        await touchPage.waitForTimeout(100);
        expect(await touchPage.evaluate(() => (window as unknown as { __dragEvents: string[] }).__dragEvents)).toEqual(['select:u_beta']);

        // 7) Real Chromium touch long-press + slide in normal mode (390x844) preserves context menu and does NOT reorder
        await touchPage.setViewportSize({ width: 390, height: 844 });
        const initialOrder = await touchPage.evaluate(() =>
          Array.from(document.querySelectorAll('.tab-wrap')).map((el) => el.getAttribute('data-session-name')),
        );
        const touchRects = await touchPage.evaluate(() => {
          const tabs = Array.from(document.querySelectorAll('.tab-wrap [role="tab"]'));
          const first = tabs[1]!.getBoundingClientRect();
          const second = tabs[2]!.getBoundingClientRect();
          return {
            startX: second.left + second.width / 2,
            startY: second.top + second.height / 2,
            endX: first.left + first.width / 2,
            endY: first.top + first.height / 2,
          };
        });
        const cdp = await touchCtx.newCDPSession(touchPage);
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x: touchRects.startX, y: touchRects.startY, id: 1 }],
        });
        await touchPage.waitForTimeout(620);
        expect(await touchPage.locator('.tab-context-menu').isVisible()).toBe(true);
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: touchRects.endX, y: touchRects.endY, id: 1 }],
        });
        await touchPage.waitForTimeout(50);
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        });
        await touchPage.waitForTimeout(50);
        expect(await touchPage.evaluate(() => document.querySelector('.tab-bar')?.classList.contains('is-tab-dragging') ?? false)).toBe(false);
        expect(await touchPage.locator('.tab-context-menu').isVisible()).toBe(true);
        const afterOrder = await touchPage.evaluate(() =>
          Array.from(document.querySelectorAll('.tab-wrap')).map((el) => el.getAttribute('data-session-name')),
        );
        expect(afterOrder).toEqual(initialOrder);
      } finally {
        await touchCtx.close();
      }
    } finally {
      await browser.close();
    }
  });
});
