// @vitest-environment node
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';

describe('cloud-docs-zoom-guard Chromium cross-origin navigation lifecycle', () => {
  it('rebinds cleanly across same-origin -> cross-origin -> same-origin navigation and unmount without SecurityError', { timeout: 60000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const guardPath = resolve(here, '../src/cloud-docs-zoom-guard.ts');
    const compiled = await build({
      stdin: {
        contents: `
          import { installCloudDocsZoomGuard, installIframeZoomGuard } from ${JSON.stringify(guardPath)};
          window.__guardApi = { installCloudDocsZoomGuard, installIframeZoomGuard };
        `,
        resolveDir: here,
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      plugins: [nodeBuiltinBrowserStubPlugin()],
    });
    const bundleJs = compiled.outputFiles[0]!.text;

    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();

      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.route('http://same-origin.test/**', async (route) => {
        const url = route.request().url();
        if (url.endsWith('/parent.html')) {
          await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: `<!doctype html><html><body>
              <div id="cloud-docs-panel" style="width:600px;height:400px;">
                <div id="editor-host" style="width:100%;height:100%;">
                  <iframe id="oo-frame" src="http://same-origin.test/frame1.html" style="width:100%;height:100%;border:0;"></iframe>
                </div>
              </div>
            </body></html>`,
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: `<!doctype html><html><body style="margin:0;width:100%;height:100%;">
            <canvas id="oo-canvas" width="400" height="300"></canvas>
            <script>
              window.__innerSawDefaultPrevented = [];
              const canvas = document.getElementById('oo-canvas');
              canvas.addEventListener('wheel', (e) => {
                window.__innerSawDefaultPrevented.push(e.defaultPrevented);
              });
            </script>
          </body></html>`,
        });
      });

      await page.route('http://cross-origin.test/**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<!doctype html><html><body><div>Cross-origin error or external page</div></body></html>',
        });
      });

      await page.goto('http://same-origin.test/parent.html', { waitUntil: 'load' });
      await page.addScriptTag({ content: bundleJs });

      await page.evaluate(() => {
        const api = (window as unknown as {
          __guardApi: {
            installCloudDocsZoomGuard: (el: HTMLElement | null) => () => void;
            installIframeZoomGuard: (el: HTMLElement | null) => () => void;
          };
        }).__guardApi;
        const panel = document.getElementById('cloud-docs-panel');
        const host = document.getElementById('editor-host');
        const stopPanel = api.installCloudDocsZoomGuard(panel);
        const stopIframe = api.installIframeZoomGuard(host);
        (window as unknown as { __cleanupGuards: () => void }).__cleanupGuards = () => {
          stopIframe();
          stopPanel();
        };
      });

      const checkSameOriginZoom = async () => {
        return page.evaluate(() => {
          const iframe = document.getElementById('oo-frame') as HTMLIFrameElement;
          const doc = iframe.contentDocument!;
          const win = iframe.contentWindow as unknown as Window & { __innerSawDefaultPrevented: boolean[] };
          const canvas = doc.getElementById('oo-canvas')!;
          const ctrlWheel = new win.WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            ctrlKey: true,
            deltaY: -120,
          });
          canvas.dispatchEvent(ctrlWheel);
          const plainWheel = new win.WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            deltaY: 60,
          });
          canvas.dispatchEvent(plainWheel);
          return {
            sawBeforeGuard: [...win.__innerSawDefaultPrevented],
            ctrlDefaultPrevented: ctrlWheel.defaultPrevented,
            plainDefaultPrevented: plainWheel.defaultPrevented,
          };
        });
      };

      // 1. Same-origin frame1: inner canvas sees false first, guard prevents browser zoom
      const phase1 = await checkSameOriginZoom();
      expect(phase1.sawBeforeGuard).toEqual([false, false]);
      expect(phase1.ctrlDefaultPrevented).toBe(true);
      expect(phase1.plainDefaultPrevented).toBe(false);

      // 2. Navigate iframe to cross-origin (must NOT throw SecurityError on load/cleanup)
      await page.evaluate(() => {
        const iframe = document.getElementById('oo-frame') as HTMLIFrameElement;
        (window as unknown as { __crossLoadDone: Promise<void> }).__crossLoadDone = new Promise<void>((res) => {
          iframe.addEventListener('load', () => res(), { once: true });
        });
        iframe.src = 'http://cross-origin.test/frame2.html';
      });
      await page.evaluate(() => (window as unknown as { __crossLoadDone: Promise<void> }).__crossLoadDone);
      expect(pageErrors).toEqual([]);

      // 3. Navigate iframe back to same-origin frame3: zoom guard must re-bind cleanly
      await page.evaluate(() => {
        const iframe = document.getElementById('oo-frame') as HTMLIFrameElement;
        (window as unknown as { __sameLoadDone: Promise<void> }).__sameLoadDone = new Promise<void>((res) => {
          iframe.addEventListener('load', () => res(), { once: true });
        });
        iframe.src = 'http://same-origin.test/frame3.html';
      });
      await page.evaluate(() => (window as unknown as { __sameLoadDone: Promise<void> }).__sameLoadDone);

      const phase3 = await checkSameOriginZoom();
      expect(phase3.sawBeforeGuard).toEqual([false, false]);
      expect(phase3.ctrlDefaultPrevented).toBe(true);
      expect(phase3.plainDefaultPrevented).toBe(false);

      // 4. Unmount/cleanup: zero SecurityError, listeners removed
      const postCleanupPrevented = await page.evaluate(() => {
        (window as unknown as { __cleanupGuards: () => void }).__cleanupGuards();
        const iframe = document.getElementById('oo-frame') as HTMLIFrameElement;
        const doc = iframe.contentDocument!;
        const win = iframe.contentWindow!;
        const canvas = doc.getElementById('oo-canvas')!;
        const ev = new win.WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120 });
        canvas.dispatchEvent(ev);
        document.getElementById('cloud-docs-panel')?.remove();
        return ev.defaultPrevented;
      });
      expect(postCleanupPrevented).toBe(false);
      expect(pageErrors).toEqual([]);

      await context.close();
    } finally {
      await browser.close();
    }
  });
});
