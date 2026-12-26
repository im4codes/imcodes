/** @vitest-environment node */
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(TEST_DIR, '..');
const require = createRequire(import.meta.url);
const { chromium } = require('playwright') as typeof import('playwright');

function resolveChromeExecutable(): string | undefined {
  for (const p of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ]) {
    if (existsSync(p)) return p;
  }
  return undefined;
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
  let hostServer: Server;
  let crossServer: Server;
  let hostUrl = '';
  let crossUrl = '';
  let bundleJs = '';

  beforeAll(async () => {
    hostServer = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><div id="root"></div></body></html>');
    });
    crossServer = createServer((_req, res) => {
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
            DeferredCrossOriginFrame,
            OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR,
            teardownHostIframesWithSettled,
          } from './src/util/iframe-teardown.ts';
          window.__IT = {
            h,
            render,
            DeferredCrossOriginFrame,
            OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR,
            teardownHostIframesWithSettled,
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
    });
    bundleJs = result.outputFiles[0]!.text;
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((r) => hostServer.close(() => r())),
      new Promise<void>((r) => crossServer.close(() => r())),
    ]);
  });

  it('preserves exact WindowProxy across moveBefore unmount AND in-place !moveBefore offload until about:blank commits', async () => {
    const browser = await chromium.launch({
      headless: true,
      executablePath: resolveChromeExecutable(),
      args: ['--no-sandbox', '--disable-gpu'],
    });
    try {
      const page = await browser.newPage();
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
    } finally {
      await browser.close();
    }
  }, 30000);
});
