/** @vitest-environment node */
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(TEST_DIR, '..');
const require = createRequire(import.meta.url);
const { chromium } = require('playwright') as typeof import('playwright');

function resolveSystemChromeExecutable(): string | undefined {
  for (const p of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ]) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

function isMissingBrowserError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /Executable doesn't exist|Please run the following command to download new browsers/i.test(msg);
}

async function launchChromiumOrSkip(): Promise<import('playwright').Browser | null> {
  const launchArgs = ['--no-sandbox', '--disable-gpu'];
  // Use Playwright's default headless resolution first so CI runners with only
  // chromium_headless_shell installed execute the full real-browser suite.
  try {
    return await chromium.launch({ headless: true, args: launchArgs });
  } catch (err) {
    if (!isMissingBrowserError(err)) throw err;
  }
  const systemExec = resolveSystemChromeExecutable();
  if (!systemExec) return null;
  try {
    return await chromium.launch({ headless: true, executablePath: systemExec, args: launchArgs });
  } catch (err) {
    if (!isMissingBrowserError(err)) throw err;
    return null;
  }
}

function listen(server: Server): Promise<number> {
  return new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') res(addr.port);
      else rej(new Error('Failed to bind port'));
    });
  });
}

describe('iframe-teardown dual-origin real Chromium WindowProxy preservation', () => {
  let hostServer: Server | null = null;
  let crossServer: Server | null = null;
  let hostUrl = '';
  let crossUrl = '';
  let bundleJs = '';
  let browser: import('playwright').Browser | null = null;

  beforeAll(async () => {
    browser = await launchChromiumOrSkip();
    if (!browser) return;

    hostServer = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><div id="root"></div></body></html>');
    });
    crossServer = createServer((req, res) => {
      if (req.method === 'POST') {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            '<!doctype html><html><body>cross-post<script>parent.postMessage({ type: "CROSS_POST_READY" }, "*");</script></body></html>',
          );
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body>cross<script>parent.postMessage({ type: "CROSS_READY" }, "*");</script></body></html>',
      );
    });
    const [hostPort, crossPort] = await Promise.all([listen(hostServer), listen(crossServer)]);
    hostUrl = `http://127.0.0.1:${hostPort}/`;
    crossUrl = `http://127.0.0.1:${crossPort}/editor`;

    const result = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import {
            DeferredCloseHost,
            DeferredCrossOriginFrame,
            DeferredRetireSlot,
            OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR,
            teardownHostIframesWithSettled,
            teardownIframeElement,
            useDeferredRetiringItems,
          } from './src/util/iframe-teardown.ts';
          window.__IT = {
            h,
            render,
            DeferredCloseHost,
            DeferredCrossOriginFrame,
            DeferredRetireSlot,
            OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR,
            teardownHostIframesWithSettled,
            teardownIframeElement,
            useDeferredRetiringItems,
          };
        `,
        resolveDir: WEB_DIR,
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      absWorkingDir: WEB_DIR,
      plugins: [nodeBuiltinBrowserStubPlugin()],
    });
    bundleJs = result.outputFiles[0]!.text;
  });

  afterAll(async () => {
    if (browser) {
      const b = browser;
      browser = null;
      await b.close();
    }
    const closes: Array<Promise<void>> = [];
    for (const s of [hostServer, crossServer]) {
      if (!s) continue;
      s.closeAllConnections?.();
      closes.push(new Promise<void>((r) => s.close(() => r())));
    }
    await Promise.all(closes);
  }, 30_000);

  it('preserves exact WindowProxy across moveBefore unmount AND in-place !moveBefore offload until about:blank commits', async () => {
    if (!browser) return;
    const activeBrowser = browser;
    const page = await activeBrowser.newPage();
    try {
      await page.goto(hostUrl, { waitUntil: 'load' });
      await page.addScriptTag({ content: bundleJs });

      // Case 1: Preact DeferredCrossOriginFrame unmount (moveBefore path in Chromium)
      const moveBeforeResult = await page.evaluate(async (remoteUrl: string) => {
        const it = (window as unknown as Record<string, any>).__IT;
        const root = document.getElementById('root')!;
        const ready = new Promise<void>((resolve) => {
          const onMsg = (ev: MessageEvent) => {
            if (ev.data?.type === 'CROSS_READY') {
              window.removeEventListener('message', onMsg);
              resolve();
            }
          };
          window.addEventListener('message', onMsg);
        });

        it.render(
          it.h(it.DeferredCrossOriginFrame, { src: remoteUrl, active: true }),
          root,
        );
        await ready;

        const frame = root.querySelector('iframe') as HTMLIFrameElement;
        const origWin = frame.contentWindow;
        let sameWinRightAfterUnmount = false;
        let connectedRightAfterUnmount = false;
        let inSinkRightAfterUnmount = false;
        let settledBeforeDetach = false;

        const blankLoaded = new Promise<void>((resolve) => {
          frame.addEventListener('load', () => {
            if (frame.getAttribute('src') === 'about:blank') resolve();
          });
        });

        // Unmount the Preact tree directly — Preact removes only the outer <div>, NOT the moved iframe!
        it.render(null, root);

        const sink = document.body.querySelector(`div[${it.OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`);
        connectedRightAfterUnmount = frame.isConnected;
        inSinkRightAfterUnmount = Boolean(sink && frame.parentNode === sink);
        sameWinRightAfterUnmount = frame.contentWindow === origWin;

        await blankLoaded;
        await new Promise((r) => setTimeout(r, 20));
        settledBeforeDetach = !frame.isConnected && !document.body.querySelector(`div[${it.OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`);

        return {
          connectedRightAfterUnmount,
          inSinkRightAfterUnmount,
          sameWinRightAfterUnmount,
          settledBeforeDetach,
        };
      }, crossUrl);

      expect(moveBeforeResult).toEqual({
        connectedRightAfterUnmount: true,
        inSinkRightAfterUnmount: true,
        sameWinRightAfterUnmount: true,
        settledBeforeDetach: true,
      });

      // Case 2: In-place !moveBefore offload (simulating iOS WKWebView without moveBefore)
      const inPlaceResult = await page.evaluate(async (remoteUrl: string) => {
        const proto = Element.prototype as Element & { moveBefore?: unknown };
        const savedMoveBefore = proto.moveBefore;
        delete proto.moveBefore;
        try {
          const it = (window as unknown as Record<string, any>).__IT;
          const root = document.getElementById('root')!;
          const ready = new Promise<void>((resolve) => {
            const onMsg = (ev: MessageEvent) => {
              if (ev.data?.type === 'CROSS_READY') {
                window.removeEventListener('message', onMsg);
                resolve();
              }
            };
            window.addEventListener('message', onMsg);
          });

          let retired = false;
          it.render(
            it.h(it.DeferredCrossOriginFrame, {
              src: remoteUrl,
              active: true,
              onRetired: () => { retired = true; },
            }),
            root,
          );
          await ready;

          const frame = root.querySelector('iframe') as HTMLIFrameElement;
          const origWin = frame.contentWindow;
          const origParent = frame.parentNode;

          const blankLoaded = new Promise<void>((resolve) => {
            frame.addEventListener('load', () => {
              if (frame.getAttribute('src') === 'about:blank') resolve();
            });
          });

          // Offload in-place (active: true -> false)
          it.render(
            it.h(it.DeferredCrossOriginFrame, {
              src: remoteUrl,
              active: false,
              onRetired: () => { retired = true; },
            }),
            root,
          );
          await new Promise((r) => setTimeout(r, 0));

          const sameParent = frame.parentNode === origParent;
          const sameWinWhileOffloading = frame.contentWindow === origWin;
          const connectedWhileOffloading = frame.isConnected;
          const noBodySink = !document.body.querySelector(`div[${it.OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`);

          await blankLoaded;
          await new Promise((r) => setTimeout(r, 20));
          const cleanedAfterBlank = !frame.isConnected && retired;

          return {
            sameParent,
            sameWinWhileOffloading,
            connectedWhileOffloading,
            noBodySink,
            cleanedAfterBlank,
          };
        } finally {
          if (savedMoveBefore !== undefined) proto.moveBefore = savedMoveBefore;
        }
      }, crossUrl);

      expect(inPlaceResult).toEqual({
        sameParent: true,
        sameWinWhileOffloading: true,
        connectedWhileOffloading: true,
        noBodySink: true,
        cleanedAfterBlank: true,
      });

      // Case 3: Real close path WITHOUT moveBefore via DeferredCloseHost + rapid reopen
      const closeNoMoveResult = await page.evaluate(async (remoteUrl: string) => {
        const proto = Element.prototype as Element & { moveBefore?: unknown };
        const savedMoveBefore = proto.moveBefore;
        delete proto.moveBefore;
        try {
          const it = (window as unknown as Record<string, any>).__IT;
          const root = document.getElementById('root')!;
          const ready = new Promise<void>((resolve) => {
            const onMsg = (ev: MessageEvent) => {
              if (ev.data?.type === 'CROSS_READY') {
                window.removeEventListener('message', onMsg);
                resolve();
              }
            };
            window.addEventListener('message', onMsg);
          });

          it.render(
            it.h(
              it.DeferredCloseHost,
              { open: true, testId: 'close-retire' },
              it.h(
                'div',
                { 'data-testid': 'panel-box' },
                it.h(it.DeferredCrossOriginFrame, { src: remoteUrl, active: true }),
              ),
            ),
            root,
          );
          await ready;

          const frame = root.querySelector('iframe') as HTMLIFrameElement;
          const origWin = frame.contentWindow;
          const origParent = frame.parentNode;
          const blankLoaded = new Promise<void>((resolve) => {
            frame.addEventListener('load', () => {
              if (frame.getAttribute('src') === 'about:blank') resolve();
            });
          });

          // Simulate real floating preview close (open: true -> false)
          it.render(
            it.h(it.DeferredCloseHost, { open: false, testId: 'close-retire' }, null),
            root,
          );
          await new Promise((r) => setTimeout(r, 0));

          const retiringEl = root.querySelector('[data-testid="close-retire"]') as HTMLElement | null;
          const hiddenImmediately = Boolean(
            retiringEl
            && retiringEl.getAttribute('aria-hidden') === 'true'
            && getComputedStyle(retiringEl).visibility === 'hidden'
            && getComputedStyle(retiringEl).pointerEvents === 'none',
          );
          const connectedWhileClosing = frame.isConnected;
          const sameParentWhileClosing = frame.parentNode === origParent;
          const sameWinWhileClosing = frame.contentWindow === origWin;

          // Reopen while retiring — fresh panel mounts without destroying old retiring context
          it.render(
            it.h(
              it.DeferredCloseHost,
              { open: true, testId: 'close-retire' },
              it.h('div', { 'data-testid': 'panel-reopened' }, 'reopened'),
            ),
            root,
          );
          await new Promise((r) => setTimeout(r, 0));
          const reopenedAliveDuringRetire = Boolean(root.querySelector('[data-testid="panel-reopened"]'));
          const oldStillAliveDuringReopen = frame.isConnected && frame.contentWindow === origWin;

          await blankLoaded;
          await new Promise((r) => setTimeout(r, 20));
          const oldCleanedAfterBlank = !frame.isConnected && !root.querySelector('[data-testid="close-retire"]');
          const reopenedStillAliveAfterBlank = Boolean(root.querySelector('[data-testid="panel-reopened"]'));

          it.render(null, root);
          return {
            hiddenImmediately,
            connectedWhileClosing,
            sameParentWhileClosing,
            sameWinWhileClosing,
            reopenedAliveDuringRetire,
            oldStillAliveDuringReopen,
            oldCleanedAfterBlank,
            reopenedStillAliveAfterBlank,
          };
        } finally {
          if (savedMoveBefore !== undefined) proto.moveBefore = savedMoveBefore;
        }
      }, crossUrl);

      expect(closeNoMoveResult).toEqual({
        hiddenImmediately: true,
        connectedWhileClosing: true,
        sameParentWhileClosing: true,
        sameWinWhileClosing: true,
        reopenedAliveDuringRetire: true,
        oldStillAliveDuringReopen: true,
        oldCleanedAfterBlank: true,
        reopenedStillAliveAfterBlank: true,
      });

      // Case 4: Real Collabora-style cross-origin POST form target (no src attribute)
      const postResult = await page.evaluate(async (remoteUrl: string) => {
        const proto = Element.prototype as Element & { moveBefore?: unknown };
        const savedMoveBefore = proto.moveBefore;
        delete proto.moveBefore;
        try {
          const it = (window as unknown as Record<string, any>).__IT;

          // 4a: Unnavigated initial blank no-src iframe MUST stay synchronous.
          const blankHost = document.createElement('div');
          const blankFrame = document.createElement('iframe');
          blankHost.appendChild(blankFrame);
          document.body.appendChild(blankHost);
          let blankSettledSync = false;
          const blankRes = it.teardownHostIframesWithSettled(
            blankHost,
            () => { blankSettledSync = true; },
            { keepInPlace: true },
          );
          blankHost.remove();

          // 4b: Cross-origin POST-navigated no-src iframe MUST defer while preserving WindowProxy.
          const host = document.createElement('div');
          const frame = document.createElement('iframe');
          frame.name = 'collab_post_target';
          const form = document.createElement('form');
          form.method = 'POST';
          form.action = remoteUrl;
          form.target = 'collab_post_target';
          const tokenInput = document.createElement('input');
          tokenInput.type = 'hidden';
          tokenInput.name = 'access_token';
          tokenInput.value = 'test-token';
          form.appendChild(tokenInput);
          host.append(frame, form);
          document.body.appendChild(host);

          const ready = new Promise<void>((resolve) => {
            const onMsg = (ev: MessageEvent) => {
              if (ev.data?.type === 'CROSS_POST_READY') {
                window.removeEventListener('message', onMsg);
                resolve();
              }
            };
            window.addEventListener('message', onMsg);
          });
          form.submit();
          await ready;

          const srcAttrBefore = frame.getAttribute('src');
          const origWin = frame.contentWindow;
          const blankLoaded = new Promise<void>((resolve) => {
            frame.addEventListener('load', () => {
              if (frame.getAttribute('src') === 'about:blank') resolve();
            });
          });
          let postSettledCalls = 0;
          const postRes = it.teardownHostIframesWithSettled(
            host,
            () => { postSettledCalls += 1; },
            { keepInPlace: true },
          );
          const connectedWhilePending = frame.isConnected;
          const sameWinWhilePending = frame.contentWindow === origWin;
          const notSettledBeforeBlank = postSettledCalls === 0;

          await blankLoaded;
          await new Promise((r) => setTimeout(r, 20));
          const settledOnceAfterBlank = postSettledCalls === 1;
          const detachedAfterBlank = !frame.isConnected;
          host.remove();

          return {
            blankRes,
            blankSettledSync,
            srcAttrBefore,
            postRes,
            connectedWhilePending,
            sameWinWhilePending,
            notSettledBeforeBlank,
            settledOnceAfterBlank,
            detachedAfterBlank,
          };
        } finally {
          if (savedMoveBefore !== undefined) proto.moveBefore = savedMoveBefore;
        }
      }, crossUrl);

      expect(postResult).toEqual({
        blankRes: { count: 1, deferredCount: 0 },
        blankSettledSync: true,
        srcAttrBefore: null,
        postRes: { count: 1, deferredCount: 1 },
        connectedWhilePending: true,
        sameWinWhilePending: true,
        notSettledBeforeBlank: true,
        settledOnceAfterBlank: true,
        detachedAfterBlank: true,
      });

      // Case 5: Mixed sync srcdoc + cross-origin HTTP iframe in BOTH orders + repeat in-flight teardown
      const mixedResult = await page.evaluate(async (remoteUrl: string) => {
        const proto = Element.prototype as Element & { moveBefore?: unknown };
        const savedMoveBefore = proto.moveBefore;
        delete proto.moveBefore;
        try {
          const it = (window as unknown as Record<string, any>).__IT;
          const runOrder = async (order: 'sync-first' | 'cross-first') => {
            const host = document.createElement('div');
            const syncFrame = document.createElement('iframe');
            syncFrame.setAttribute('srcdoc', '<p>sync</p>');
            const crossFrame = document.createElement('iframe');
            crossFrame.setAttribute('src', remoteUrl);
            const ready = new Promise<void>((resolve) => {
              const onMsg = (ev: MessageEvent) => {
                if (ev.data?.type === 'CROSS_READY') {
                  window.removeEventListener('message', onMsg);
                  resolve();
                }
              };
              window.addEventListener('message', onMsg);
            });
            if (order === 'sync-first') host.append(syncFrame, crossFrame);
            else host.append(crossFrame, syncFrame);
            document.body.appendChild(host);
            await ready;

            const blankLoaded = new Promise<void>((resolve) => {
              crossFrame.addEventListener('load', () => {
                if (crossFrame.getAttribute('src') === 'about:blank') resolve();
              });
            });
            let settledCalls = 0;
            let secondCalls = 0;
            const res = it.teardownHostIframesWithSettled(
              host,
              () => { settledCalls += 1; },
              { keepInPlace: true },
            );
            const repeatDeferred = it.teardownIframeElement(crossFrame, {
              keepInPlace: true,
              onSettled: () => { secondCalls += 1; },
            });
            const beforeLoad = { settledCalls, secondCalls };
            await blankLoaded;
            await new Promise((r) => setTimeout(r, 20));
            host.remove();
            return { res, repeatDeferred, beforeLoad, afterLoad: { settledCalls, secondCalls } };
          };

          const syncFirst = await runOrder('sync-first');
          const crossFirst = await runOrder('cross-first');
          return { syncFirst, crossFirst };
        } finally {
          if (savedMoveBefore !== undefined) proto.moveBefore = savedMoveBefore;
        }
      }, crossUrl);

      expect(mixedResult).toEqual({
        syncFirst: {
          res: { count: 2, deferredCount: 1 },
          repeatDeferred: true,
          beforeLoad: { settledCalls: 0, secondCalls: 0 },
          afterLoad: { settledCalls: 1, secondCalls: 1 },
        },
        crossFirst: {
          res: { count: 2, deferredCount: 1 },
          repeatDeferred: true,
          beforeLoad: { settledCalls: 0, secondCalls: 0 },
          afterLoad: { settledCalls: 1, secondCalls: 1 },
        },
      });

      // Case 6: CloudDocsPanel-shaped preview <-> list switch + snapshot-frozen retiring list WITHOUT moveBefore
      const listSwitchResult = await page.evaluate(async (remoteUrl: string) => {
        const proto = Element.prototype as Element & { moveBefore?: unknown };
        const savedMoveBefore = proto.moveBefore;
        delete proto.moveBefore;
        try {
          const it = (window as unknown as Record<string, any>).__IT;
          const root = document.getElementById('root')!;
          let seq = 1;
          const observedWs: Array<string> = [];
          const ready = new Promise<void>((resolve) => {
            const onMsg = (ev: MessageEvent) => {
              if (ev.data?.type === 'CROSS_READY') {
                window.removeEventListener('message', onMsg);
                resolve();
              }
            };
            window.addEventListener('message', onMsg);
          });

          function PreviewChild({ wsId, src }: { wsId: string | null; src: string }) {
            if (!wsId) throw new Error('retiring preview received null ws');
            observedWs.push(wsId);
            return it.h('div', { 'data-testid': 'stage' }, it.h(it.DeferredCrossOriginFrame, { src, active: true }));
          }

          function PanelHarness({
            items,
            wsId,
          }: {
            items: Array<{ key: string; src: string }>;
            wsId: string | null;
          }) {
            const rendered = it.useDeferredRetiringItems(wsId ? items : [], (x: { key: string }) => x.key);
            const showPreview = Boolean(wsId && items.length > 0);
            return it.h(
              'div',
              { 'data-testid': 'panel-root' },
              showPreview
                ? it.h('div', { 'data-testid': 'preview-header' }, 'preview')
                : it.h('div', { 'data-testid': 'list-view' }, 'list'),
              rendered.map((item: any) =>
                it.h(
                  it.DeferredRetireSlot,
                  {
                    key: item.key,
                    isRetiring: item.isRetiring,
                    onSettled: item.onSettled,
                    testId: 'preview-retire-host',
                    children: item.isRetiring
                      ? null
                      : it.h(PreviewChild, { wsId, src: item.value.src }),
                  },
                ),
              ),
            );
          }

          it.render(it.h(PanelHarness, { items: [{ key: `${seq}:doc-1`, src: remoteUrl }], wsId: 'ws-live' }), root);
          await ready;
          const origFrame = root.querySelector('iframe') as HTMLIFrameElement;
          const origWin = origFrame.contentWindow;
          const origParent = origFrame.parentNode;
          const blankLoaded = new Promise<void>((resolve) => {
            origFrame.addEventListener('load', () => {
              if (origFrame.getAttribute('src') === 'about:blank') resolve();
            });
          });

          // Switch back to list AND clear ws to null simultaneously (outer panel stays mounted!)
          it.render(it.h(PanelHarness, { items: [], wsId: null }), root);
          await new Promise((r) => setTimeout(r, 0));
          const listVisibleImmediately = Boolean(root.querySelector('[data-testid="list-view"]'));
          const retiringHidden = root.querySelector('[data-testid="preview-retire-host"]')?.getAttribute('aria-hidden') === 'true';
          const connectedWhileRetiring = origFrame.isConnected;
          const sameParentWhileRetiring = origFrame.parentNode === origParent;
          const sameWinWhileRetiring = origFrame.contentWindow === origWin;

          // Reopen same doc under incremented seq while old retiring iframe is still unloading
          seq += 1;
          it.render(it.h(PanelHarness, { items: [{ key: `${seq}:doc-1`, src: remoteUrl }], wsId: 'ws-2' }), root);
          await new Promise((r) => setTimeout(r, 0));
          const twoFramesDuringReopen = root.querySelectorAll('iframe').length === 2;
          const oldAliveDuringReopen = origFrame.isConnected && origFrame.contentWindow === origWin;

          await blankLoaded;
          await new Promise((r) => setTimeout(r, 20));
          const oldCleanedAfterBlank = !origFrame.isConnected && !root.querySelector('[data-testid="preview-retire-host"]');
          const reopenedAliveAfterBlank = root.querySelectorAll('iframe').length === 1;
          const neverSawNullWs = observedWs.every((w) => Boolean(w));

          it.render(null, root);
          return {
            listVisibleImmediately,
            retiringHidden,
            connectedWhileRetiring,
            sameParentWhileRetiring,
            sameWinWhileRetiring,
            twoFramesDuringReopen,
            oldAliveDuringReopen,
            oldCleanedAfterBlank,
            reopenedAliveAfterBlank,
            neverSawNullWs,
          };
        } finally {
          if (savedMoveBefore !== undefined) proto.moveBefore = savedMoveBefore;
        }
      }, crossUrl);

      expect(listSwitchResult).toEqual({
        listVisibleImmediately: true,
        retiringHidden: true,
        connectedWhileRetiring: true,
        sameParentWhileRetiring: true,
        sameWinWhileRetiring: true,
        twoFramesDuringReopen: true,
        oldAliveDuringReopen: true,
        oldCleanedAfterBlank: true,
        reopenedAliveAfterBlank: true,
        neverSawNullWs: true,
      });
    } finally {
      await page.close();
    }
  }, 30000);
});
