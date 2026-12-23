// @vitest-environment node
import { existsSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAppContentSecurityPolicy } from '../../shared/app-content-security-policy.js';
import { appendLoopbackFrameSrcToCsp } from '../../apps/pc-app/src/tcp-tunnel-ipc.js';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';

describe('LocalWebPreviewPanel cross-origin Chromium lifecycle & back/forward + drop recovery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('navigates cross-origin 127.0.0.1 subframe back/forward without touching top page, and recovers via Refresh after tunnel drop', { timeout: 60000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const panelPath = resolve(webDir, 'src/components/LocalWebPreviewPanel.tsx');
    const apiPath = resolve(webDir, 'src/api.ts');

    const csp = appendLoopbackFrameSrcToCsp(buildAppContentSecurityPolicy());

    // Real target servers representing successive tunnel ephemeral ports on 127.0.0.1
    const createTargetHttp = (tag: string) =>
      http.createServer((req, res) => {
        if (req.url === '/page2') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(`<!doctype html><html><body><h1 id="page">page2-${tag}</h1></body></html>`);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><html><body><h1 id="page">home-${tag}</h1><a id="next" href="/page2">Next</a></body></html>`);
      });

    const srv1 = createTargetHttp('v1');
    const srv2 = createTargetHttp('v2');
    await new Promise<void>((r) => srv1.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => srv2.listen(0, '127.0.0.1', r));
    const port1 = (srv1.address() as net.AddressInfo).port;
    const port2 = (srv2.address() as net.AddressInfo).port;

    let ticketCount = 0;
    let bundleJs = '';

    // Serve App shell on http://localhost:<appPort> (trustworthy origin, strictly cross-origin from http://127.0.0.1:<port>)
    const appSrv = http.createServer((req, res) => {
      if (req.url === '/index.html') {
        res.writeHead(200, {
          'Content-Type': 'text/html',
          'Content-Security-Policy': csp,
        });
        res.end('<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>');
        return;
      }
      if (req.url === '/bundle.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(bundleJs);
        return;
      }
      if (req.url === '/api/server/srv-browser/tcp-tunnel/ticket' && req.method === 'POST') {
        ticketCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            ticket: `tok-${ticketCount}`,
            serverId: 'srv-browser',
            port: 3000,
            wsPath: '/api/server/srv-browser/tcp-tunnel',
            expiresAt: Date.now() + 60_000,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => appSrv.listen(0, '127.0.0.1', r));
    const appPort = (appSrv.address() as net.AddressInfo).port;
    const appOrigin = `http://localhost:${appPort}`;

    cleanups.push(async () => {
      appSrv.closeAllConnections?.();
      srv1.closeAllConnections?.();
      srv2.closeAllConnections?.();
      await new Promise<void>((r) => appSrv.close(() => r()));
      await new Promise<void>((r) => srv1.close(() => r()));
      await new Promise<void>((r) => srv2.close(() => r()));
    });

    const compiled = await build({
      absWorkingDir: webDir,
      stdin: {
        contents: `
          import { render } from 'preact';
          import i18next from 'i18next';
          import { initReactI18next } from 'react-i18next';
          import { configure } from ${JSON.stringify(apiPath)};
          import { LocalWebPreviewPanel } from ${JSON.stringify(panelPath)};

          i18next.use(initReactI18next).init({
            lng: 'en',
            resources: { en: { translation: {
              'localWebPreview.title': 'Local Web Preview',
              'localWebPreview.port': 'Port',
              'localWebPreview.path': 'Path',
              'localWebPreview.open': 'Open',
              'localWebPreview.refresh': 'Refresh',
              'localWebPreview.openInNewTab': 'Open in new tab',
              'localWebPreview.closePreview': 'Close preview',
              'localWebPreview.sandboxNote': 'Sandbox',
              'localWebPreview.opening': 'Opening...',
              'localWebPreview.empty': 'Empty',
              'localWebPreview.previewing': 'Previewing:',
              'localWebPreview.noServer': 'No server',
              'localWebPreview.invalidPort': 'Invalid port',
              'localWebPreview.openFailed': 'Tunnel disconnected',
              'localWebPreview.back': 'Back',
              'localWebPreview.forward': 'Forward',
              'localWebPreview.portHistoryLabel': 'Port history',
              'localWebPreview.pathHistoryLabel': 'Path history',
              'common.loading': 'Loading',
            } } },
          });

          configure(${JSON.stringify(appOrigin)});
          window.__mountPreviewPanel = () => {
            render(
              <LocalWebPreviewPanel serverId="srv-browser" port={3000} path="/" />,
              document.getElementById('root'),
            );
          };
        `,
        resolveDir: webDir,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      alias: {
        react: 'preact/compat',
        'react-dom': 'preact/compat',
        'react/jsx-runtime': 'preact/jsx-runtime',
      },
      plugins: [nodeBuiltinBrowserStubPlugin()],
    });
    bundleJs = compiled.outputFiles[0]!.text;

    const browser = await chromium.launch({ headless: true });
    cleanups.push(() => browser.close());

    const context = await browser.newContext();
    const page = await context.newPage();

    let openSeq = 0;
    const portsByTunnel = new Map<string, number>();

    await page.exposeFunction('__hostOpenTunnel', async () => {
      openSeq += 1;
      const tunnelId = `tun-br-${openSeq}`;
      const localPort = openSeq === 1 ? port1 : port2;
      portsByTunnel.set(tunnelId, localPort);
      return { tunnelId, localPort, localUrl: `http://127.0.0.1:${localPort}` };
    });

    await page.exposeFunction('__hostNavigateSubframe', async (tunnelId: string, delta: -1 | 1) => {
      const localPort = portsByTunnel.get(tunnelId);
      if (!localPort) return false;
      const expectedOrigin = `http://127.0.0.1:${localPort}`;
      const sub = page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith(expectedOrigin));
      if (!sub) return false;
      await sub.evaluate((d) => {
        if (d < 0) window.history.back();
        else window.history.forward();
      }, delta);
      return true;
    });

    await page.goto(`${appOrigin}/index.html`, { waitUntil: 'load' });
    await page.evaluate(() => {
      const listeners = new Set<(ev: { tunnelId: string; reason?: string }) => void>();
      (window as unknown as { __emitTunnelClosed: (ev: { tunnelId: string; reason?: string }) => void }).__emitTunnelClosed = (ev) => {
        for (const fn of listeners) fn(ev);
      };
      (window as unknown as { __IMCODES_PC_APP__: unknown }).__IMCODES_PC_APP__ = {
        isElectron: true,
        localTunnel: {
          open: () => (window as unknown as { __hostOpenTunnel: () => Promise<{ tunnelId: string; localPort: number; localUrl: string }> }).__hostOpenTunnel(),
          close: async () => true,
          closeAll: async () => true,
          navigate: ({ tunnelId, delta }: { tunnelId: string; delta: -1 | 1 }) =>
            (window as unknown as { __hostNavigateSubframe: (id: string, d: -1 | 1) => Promise<boolean> }).__hostNavigateSubframe(tunnelId, delta),
          subscribeClosed: (fn: (ev: { tunnelId: string; reason?: string }) => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        },
      };
      (window as unknown as { __mountPreviewPanel: () => void }).__mountPreviewPanel();
    });

    const waitForSubFrame = async (targetPort: number) => {
      const prefix = `http://127.0.0.1:${targetPort}`;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const found = page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith(prefix));
        if (found) return found;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for cross-origin subframe ${prefix}`);
    };

    // Wait for cross-origin loopback frame 1 home page to render
    await page.waitForFunction((p1) => {
      return Boolean(document.querySelector(`iframe[src^="http://127.0.0.1:${p1}"]`));
    }, port1);
    const subFrame = await waitForSubFrame(port1);
    await subFrame.waitForSelector('#page');
    expect(await subFrame.textContent('#page')).toBe('home-v1');

    // Confirm browser enforces strict cross-origin isolation between localhost app and 127.0.0.1 preview frame
    const crossOriginBlocked = await page.evaluate(() => {
      try {
        void (document.querySelector('iframe') as HTMLIFrameElement).contentWindow!.location.href;
        return false;
      } catch {
        return true;
      }
    });
    expect(crossOriginBlocked).toBe(true);

    // Navigate inside cross-origin subframe to /page2
    await subFrame.click('#next');
    await subFrame.waitForFunction(() => document.querySelector('#page')?.textContent === 'page2-v1');
    expect(page.url()).toBe(`${appOrigin}/index.html`);

    // Click panel Back button -> host navigate IPC traverses ONLY cross-origin subframe back to home-v1
    await page.click('button[aria-label="Back"]');
    await subFrame.waitForFunction(() => document.querySelector('#page')?.textContent === 'home-v1');

    // Click panel Forward button -> traverses forward to page2-v1 without touching top frame
    await page.click('button[aria-label="Forward"]');
    await subFrame.waitForFunction(() => document.querySelector('#page')?.textContent === 'page2-v1');
    expect(page.url()).toBe(`${appOrigin}/index.html`);

    // Simulate WS drop -> iframe unmounts and error shows -> Refresh mints new ticket and opens port2 (v2)
    await page.evaluate(() => {
      (window as unknown as { __emitTunnelClosed: (ev: { tunnelId: string; reason?: string }) => void }).__emitTunnelClosed({
        tunnelId: 'tun-br-1',
        reason: 'tunnel_ws_closed',
      });
    });
    await page.waitForFunction(() => !document.querySelector('iframe'));
    expect(await page.textContent('body')).toContain('Tunnel disconnected');

    await page.click('button:has-text("Refresh")');
    await page.waitForFunction((p2) => {
      return Boolean(document.querySelector(`iframe[src^="http://127.0.0.1:${p2}"]`));
    }, port2);
    const recoveredFrame = await waitForSubFrame(port2);
    await recoveredFrame.waitForSelector('#page');
    expect(await recoveredFrame.textContent('#page')).toBe('home-v2');
    expect(ticketCount).toBe(2);
  });
});
