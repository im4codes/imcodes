/**
 * @vitest-environment node
 */
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from '../helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

async function startHtmlServer(html: string): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((resolveReady) => srv.listen(0, '127.0.0.1', () => resolveReady()));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((resolveClose) => srv.close(() => resolveClose())),
  };
}

describe('Composer upload + menu real Chromium layout across CSS zoom & boundaries', () => {
  it(
    'keeps both menu items visible and clickable at 360x780 across 100%/125%/150% CSS zoom (long es labels) and inside desktop .session-pane / dragged subsession boundaries',
    { timeout: 60000 },
    async () => {
      const require = createRequire(import.meta.url);
      const { chromium } = require('playwright') as typeof import('playwright');
      if (!existsSync(chromium.executablePath())) {
        return;
      }
      const { build } = require('esbuild') as typeof import('esbuild');
      const here = dirname(fileURLToPath(import.meta.url));
      const webDir = resolve(here, '../..');
      const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));

      const harnessEntry = `
        import { render } from 'preact';
        import i18n from ${JSON.stringify(resolve(webDir, 'src/i18n/index.ts'))};
        import { SessionControls } from ${JSON.stringify(resolve(webDir, 'src/components/SessionControls.tsx'))};
        import {
          saveServerDefaultUploadTransport,
          setFileRelayUser,
          setServerR2RelayEnabled,
        } from ${JSON.stringify(resolve(webDir, 'src/r2-relay-preference.ts'))};
        import { applyUiScale, UI_SCALE_EVENT } from ${JSON.stringify(resolve(webDir, 'src/ui-scale.ts'))};

        window.__BUILD_TIME__ = new Date(2026, 10, 30, 1, 0, 0).toISOString();

        const makeWs = () => ({
          connected: true,
          sendSessionCommand: () => {},
          sendInput: () => {},
          onMessage: () => () => {},
        });

        const makeSession = (overrides = {}) => ({
          name: 'deck_test_session',
          project: 'test',
          role: 'brain',
          agentType: 'claude-code',
          state: 'idle',
          projectDir: '/tmp/test',
          runtimeType: 'process',
          ...overrides,
        });

        window.__mountScenario = async ({ lang, mode, zoomScale, defaultTransport = null, android = false }) => {
          if (android) {
            window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
          } else {
            delete window.Capacitor;
          }
          await i18n.changeLanguage(lang || 'es');
          setServerR2RelayEnabled(true);
          setFileRelayUser('user-browser');
          saveServerDefaultUploadTransport('user-browser', 'srv-browser', defaultTransport);
          applyUiScale(zoomScale ?? 100);
          window.dispatchEvent(new CustomEvent(UI_SCALE_EVENT, { detail: { scale: zoomScale ?? 100 } }));

          const root = document.getElementById('root');
          render(null, root);
          root.innerHTML = '';

          const container = document.createElement('div');
          let compact = false;
          if (mode === 'mobile') {
            container.style.cssText = 'position:fixed;left:0;right:0;bottom:0;background:#0f172a;';
          } else if (mode === 'desktop-pane') {
            container.className = 'session-pane';
            container.style.cssText = 'position:fixed;left:45px;top:0;width:620px;height:800px;overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end;background:#0f172a;';
          } else if (mode === 'subsession-float') {
            container.className = 'subsession-window';
            container.style.cssText = 'position:fixed;left:950px;top:12px;width:320px;height:250px;overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end;background:#0f172a;';
          } else if (mode === 'subcard-compact') {
            compact = true;
            container.className = 'subcard subcard-input-area';
            container.style.cssText = 'position:fixed;left:40px;top:40px;width:300px;overflow:hidden;background:#0f172a;';
          }
          root.appendChild(container);

          render(
            <SessionControls
              ws={makeWs()}
              serverId="srv-browser"
              compact={compact}
              activeSession={makeSession({ runtimeType: mode === 'desktop-pane' ? 'process' : 'transport' })}
              quickData={{
                data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
                loaded: true,
                recordHistory: () => {},
                addCommand: () => {},
                addPhrase: () => {},
              }}
            />,
            container,
          );
        };
      `;

      const bundle = (await build({
        absWorkingDir: webDir,
        stdin: { contents: harnessEntry, resolveDir: webDir, loader: 'tsx' },
        define: {
          __BUILD_TIME__: JSON.stringify(new Date(2026, 10, 30, 1, 0, 0).toISOString()),
        },
        bundle: true,
        write: false,
        plugins: [nodeBuiltinBrowserStubPlugin()],
        loader: { '.css': 'empty' },
        jsx: 'automatic',
        jsxImportSource: 'preact',
        platform: 'browser',
        alias: {
          react: 'preact/compat',
          'react-dom': 'preact/compat',
        },
      })).outputFiles[0].text;

      const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>${css}\nhtml, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #0f172a; }</style>
</head>
<body>
<div id="root"></div>
<script>${bundle}</script>
</body>
</html>`;

      const { url, close } = await startHtmlServer(html);
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
        await page.goto(url);

        for (const zoomScale of [100, 125, 150]) {
          // Android mobile uses the exact same split upload buttons as iOS across zoom scales,
          // opening the 3-item media source menu scoped to Direct/Relay and clear-default on right-click.
          await page.evaluate((opts) => (window as unknown as { __mountScenario: (o: unknown) => Promise<void> }).__mountScenario(opts), {
            lang: 'es',
            mode: 'mobile',
            zoomScale,
            android: true,
            defaultTransport: 'r2_relay',
          });
          expect(await page.getByTestId('composer-upload-menu-btn').count()).toBe(0);
          const androidDirectBtn = page.getByTestId('composer-upload-direct-btn');
          const androidRelayBtn = page.getByTestId('composer-r2-upload-btn');
          await androidDirectBtn.waitFor({ state: 'visible' });
          await androidRelayBtn.waitFor({ state: 'visible' });

          // Prevent native OS file chooser while verifying menu item clicks reach file inputs + close menu.
          await page.evaluate(() => {
            document.querySelectorAll('input[type="file"]').forEach((inp) => {
              inp.addEventListener('click', (ev) => ev.preventDefault(), { capture: true });
            });
          });

          // 1) Tapping Direct opens the 3-item Android media menu inside viewport bounds
          await androidDirectBtn.click();
          const menu = page.getByTestId('composer-upload-menu');
          await menu.waitFor({ state: 'visible' });
          const mediaBounds = await page.evaluate(() => {
            const controlsEl = document.querySelector('.controls') as HTMLElement;
            const directEl = document.querySelector('[data-testid="composer-upload-direct-btn"]') as HTMLElement;
            const relayEl = document.querySelector('[data-testid="composer-r2-upload-btn"]') as HTMLElement;
            const menuEl = document.querySelector('[data-testid="composer-upload-menu"]') as HTMLElement;
            const items = Array.from(menuEl.querySelectorAll('[role="menuitem"]')) as HTMLElement[];
            return {
              vw: window.innerWidth,
              vh: window.innerHeight,
              controlsScrollWidth: controlsEl.scrollWidth,
              controlsClientWidth: controlsEl.clientWidth,
              direct: directEl.getBoundingClientRect().toJSON(),
              relay: relayEl.getBoundingClientRect().toJSON(),
              menuText: menuEl.innerText,
              menu: menuEl.getBoundingClientRect().toJSON(),
              items: items.map((el) => ({
                testId: el.getAttribute('data-testid'),
                rect: el.getBoundingClientRect().toJSON(),
              })),
            };
          });
          expect(mediaBounds.controlsScrollWidth).toBeLessThanOrEqual(mediaBounds.controlsClientWidth + 1);
          expect(mediaBounds.direct.left).toBeGreaterThanOrEqual(0);
          expect(mediaBounds.relay.right).toBeLessThanOrEqual(mediaBounds.vw);
          expect(mediaBounds.relay.left).toBeGreaterThanOrEqual(mediaBounds.direct.right);
          expect(mediaBounds.menuText).not.toMatch(/\bR2\b/i);
          expect(mediaBounds.items.map((item) => item.testId)).toEqual([
            'composer-upload-camera-btn',
            'composer-upload-gallery-btn',
            'composer-upload-files-btn',
          ]);
          expect(mediaBounds.menu.left).toBeGreaterThanOrEqual(0);
          expect(mediaBounds.menu.right).toBeLessThanOrEqual(mediaBounds.vw);
          expect(mediaBounds.menu.top).toBeGreaterThanOrEqual(0);
          expect(mediaBounds.menu.bottom).toBeLessThanOrEqual(mediaBounds.vh);
          for (const item of mediaBounds.items) {
            expect(item.rect.width).toBeGreaterThan(20);
            expect(item.rect.height).toBeGreaterThan(20);
            expect(item.rect.left).toBeGreaterThanOrEqual(0);
            expect(item.rect.right).toBeLessThanOrEqual(mediaBounds.vw);
            expect(item.rect.top).toBeGreaterThanOrEqual(0);
            expect(item.rect.bottom).toBeLessThanOrEqual(mediaBounds.vh);
          }
          await page.getByTestId('composer-upload-files-btn').click();
          await menu.waitFor({ state: 'hidden' });

          // 2) Tapping Relay opens the 3-item Android media menu scoped to r2_relay
          await androidRelayBtn.click();
          await menu.waitFor({ state: 'visible' });
          expect(await menu.getAttribute('data-upload-transport')).toBe('r2_relay');
          await page.getByTestId('composer-upload-files-btn').click();
          await menu.waitFor({ state: 'hidden' });

          // 3) Right-clicking Relay opens clear-default menu inside viewport bounds
          await androidRelayBtn.click({ button: 'right' });
          await menu.waitFor({ state: 'visible' });
          const defaultBounds = await page.evaluate(() => {
            const menuEl = document.querySelector('[data-testid="composer-upload-menu"]') as HTMLElement;
            const items = Array.from(menuEl.querySelectorAll('button')) as HTMLElement[];
            return {
              vw: window.innerWidth,
              vh: window.innerHeight,
              menu: menuEl.getBoundingClientRect().toJSON(),
              items: items.map((el) => el.getAttribute('data-testid')),
            };
          });
          expect(defaultBounds.items).toEqual(['composer-upload-default-toggle']);
          expect(defaultBounds.menu.left).toBeGreaterThanOrEqual(0);
          expect(defaultBounds.menu.right).toBeLessThanOrEqual(defaultBounds.vw);
          expect(defaultBounds.menu.top).toBeGreaterThanOrEqual(0);
          expect(defaultBounds.menu.bottom).toBeLessThanOrEqual(defaultBounds.vh);
          await page.getByTestId('composer-upload-default-toggle').click();
          await menu.waitFor({ state: 'hidden' });

          // Web/iOS mobile renders split upload buttons and opens the default clear menu inside viewport bounds
          await page.evaluate((opts) => (window as unknown as { __mountScenario: (o: unknown) => Promise<void> }).__mountScenario(opts), {
            lang: 'es',
            mode: 'mobile',
            zoomScale,
            defaultTransport: 'r2_relay',
          });
          expect(await page.getByTestId('composer-upload-menu-btn').count()).toBe(0);
          await page.getByTestId('composer-r2-upload-btn').click({ button: 'right' });
          await menu.waitFor({ state: 'visible' });
          const splitMenuBounds = await page.evaluate(() => {
            const menuEl = document.querySelector('[data-testid="composer-upload-menu"]') as HTMLElement;
            return {
              vw: window.innerWidth,
              vh: window.innerHeight,
              menu: menuEl.getBoundingClientRect().toJSON(),
            };
          });
          expect(splitMenuBounds.menu.left).toBeGreaterThanOrEqual(0);
          expect(splitMenuBounds.menu.right).toBeLessThanOrEqual(splitMenuBounds.vw);
          expect(splitMenuBounds.menu.top).toBeGreaterThanOrEqual(0);
          expect(splitMenuBounds.menu.bottom).toBeLessThanOrEqual(splitMenuBounds.vh);
        }

        // Exercise the touch gesture through Chromium's actual input pipeline
        // with a saved default on mobile split trigger (no synthetic click shortcut).
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate((opts) => (window as unknown as { __mountScenario: (o: unknown) => Promise<void> }).__mountScenario(opts), {
          lang: 'en', mode: 'mobile', zoomScale: 100, defaultTransport: 'r2_relay',
        });
        const touchTrigger = page.getByTestId('composer-r2-upload-btn');
        await touchTrigger.waitFor({ state: 'visible' });
        expect(await touchTrigger.evaluate(button => getComputedStyle(button).userSelect)).toBe('none');
        const touchBox = await touchTrigger.boundingBox();
        expect(touchBox).not.toBeNull();
        await page.evaluate(() => {
          (window as unknown as { __pickerClicks: number }).__pickerClicks = 0;
          document.querySelectorAll('input[type="file"]').forEach(input => {
            input.addEventListener('click', event => {
              event.preventDefault();
              (window as unknown as { __pickerClicks: number }).__pickerClicks++;
            });
          });
        });
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
        try {
          const x = touchBox!.x + touchBox!.width / 2;
          const y = touchBox!.y + touchBox!.height / 2;
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
          await page.getByTestId('composer-upload-default-toggle').waitFor({ state: 'visible' });
          // A native contextmenu and the trailing release click must not launch
          // a picker or close the menu, even after a long hold.
          await page.waitForTimeout(500);
          await touchTrigger.dispatchEvent('contextmenu', { button: 0, bubbles: true, cancelable: true });
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          // Chromium generates the trailing click from touchEnd itself.
          await page.getByTestId('composer-upload-default-toggle').waitFor({ state: 'visible' });
          expect(await page.evaluate(() => (window as unknown as { __pickerClicks: number }).__pickerClicks)).toBe(0);
          await page.getByTestId('composer-upload-default-toggle').click();
          expect(await touchTrigger.getAttribute('data-default-transport')).toBeNull();
        } finally {
          await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
          await cdp.detach();
        }

        // Desktop 1280x800: split buttons in .session-pane, dragged .subsession-window (320px), and narrow compact subcard (300px).
        await page.setViewportSize({ width: 1280, height: 800 });
        for (const mode of ['desktop-pane', 'subsession-float', 'subcard-compact'] as const) {
          await page.evaluate((opts) => (window as unknown as { __mountScenario: (o: unknown) => Promise<void> }).__mountScenario(opts), {
            lang: 'en',
            mode,
            zoomScale: 100,
            defaultTransport: 'r2_relay',
          });
          expect(await page.getByTestId('composer-upload-menu-btn').count()).toBe(0);
          const directBtn = page.getByTestId('composer-upload-direct-btn');
          const relayBtn = page.getByTestId('composer-r2-upload-btn');
          await directBtn.waitFor({ state: 'visible' });
          await relayBtn.waitFor({ state: 'visible' });

          const rowMetrics = await page.evaluate((containerMode) => {
            const clipSelector = containerMode === 'desktop-pane'
              ? '.session-pane'
              : containerMode === 'subsession-float'
                ? '.subsession-window'
                : '.subcard';
            const clipEl = document.querySelector(clipSelector) as HTMLElement;
            const controlsEl = clipEl.querySelector('.controls') as HTMLElement;
            const composerEl = clipEl.querySelector('.controls-composer') as HTMLElement;
            const directEl = clipEl.querySelector('[data-testid="composer-upload-direct-btn"]') as HTMLElement;
            const relayEl = clipEl.querySelector('[data-testid="composer-r2-upload-btn"]') as HTMLElement;
            const sendEl = clipEl.querySelector('.btn-primary') as HTMLElement;
            const dotEl = relayEl.querySelector('.composer-upload-default-dot.is-relay') as HTMLElement | null;
            return {
              clip: clipEl.getBoundingClientRect().toJSON(),
              controlsScrollWidth: controlsEl.scrollWidth,
              controlsClientWidth: controlsEl.clientWidth,
              composer: composerEl.getBoundingClientRect().toJSON(),
              direct: directEl.getBoundingClientRect().toJSON(),
              relay: relayEl.getBoundingClientRect().toJSON(),
              send: sendEl.getBoundingClientRect().toJSON(),
              hasRelayDot: Boolean(dotEl),
            };
          }, mode);

          expect(rowMetrics.controlsScrollWidth).toBeLessThanOrEqual(rowMetrics.controlsClientWidth + 1);
          expect(rowMetrics.composer.width).toBeGreaterThanOrEqual(200);
          expect(rowMetrics.direct.top).toBeGreaterThanOrEqual(rowMetrics.composer.bottom);
          expect(rowMetrics.direct.width).toBeGreaterThanOrEqual(24);
          expect(rowMetrics.relay.width).toBeGreaterThanOrEqual(24);
          expect(Math.abs(rowMetrics.direct.top - rowMetrics.relay.top)).toBeLessThanOrEqual(2);
          expect(Math.abs(rowMetrics.direct.height - rowMetrics.relay.height)).toBeLessThanOrEqual(2);
          expect(rowMetrics.relay.left).toBeGreaterThanOrEqual(rowMetrics.direct.right);
          expect(rowMetrics.send.left).toBeGreaterThanOrEqual(rowMetrics.relay.right);
          expect(rowMetrics.send.right).toBeLessThanOrEqual(rowMetrics.clip.right);
          expect(rowMetrics.hasRelayDot).toBe(true);

          if (mode !== 'subcard-compact') {
            await relayBtn.click({ button: 'right' });
            const menu = page.getByTestId('composer-upload-menu');
            await menu.waitFor({ state: 'visible' });

            const info = await page.evaluate((containerMode) => {
              const clipSelector = containerMode === 'desktop-pane' ? '.session-pane' : '.subsession-window';
              const clipEl = document.querySelector(clipSelector) as HTMLElement;
              const menuEl = document.querySelector('[data-testid="composer-upload-menu"]') as HTMLElement;
              const items = Array.from(menuEl.querySelectorAll('button')) as HTMLElement[];
              return {
                clip: clipEl.getBoundingClientRect().toJSON(),
                menu: menuEl.getBoundingClientRect().toJSON(),
                items: items.map((el) => ({
                  testId: el.getAttribute('data-testid'),
                  rect: el.getBoundingClientRect().toJSON(),
                })),
              };
            }, mode);

            expect(info.items.map((item) => item.testId)).toEqual(['composer-upload-default-toggle']);
            expect(info.menu.left).toBeGreaterThanOrEqual(info.clip.left);
            expect(info.menu.right).toBeLessThanOrEqual(info.clip.right);
            expect(info.menu.top).toBeGreaterThanOrEqual(info.clip.top);
            expect(info.menu.bottom).toBeLessThanOrEqual(info.clip.bottom);
            for (const item of info.items) {
              expect(item.rect.left).toBeGreaterThanOrEqual(info.clip.left);
              expect(item.rect.right).toBeLessThanOrEqual(info.clip.right);
            }
            await page.getByTestId('composer-upload-default-toggle').click();
            await menu.waitFor({ state: 'hidden' });
          }

          await page.evaluate(() => {
            document.querySelectorAll('input[type="file"]').forEach((inp) => {
              inp.addEventListener('click', (ev) => ev.preventDefault(), { capture: true });
            });
          });
          await directBtn.click();
          await relayBtn.click();
        }
      } finally {
        await browser.close();
        await close();
      }
    },
  );
});
