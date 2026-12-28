/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REMOTE_DESKTOP_CAPABILITY } from '@shared/remote-desktop.js';
import { REMOTE_DESKTOP_CONFIGURING_CAPABILITY, REMOTE_DESKTOP_INSTALLABLE_CAPABILITY } from '../../shared/remote-desktop-install.js';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

const TEST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body>
  <div id="root"></div>
</body>
</html>`;

describe('ControlledNodesPanel narrow mobile Chromium visibility while configuring', () => {
  it('shows the configuring and install states, then fits the ready monitor button at narrow widths', { timeout: 35000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const sharedDir = resolve(webDir, '../shared');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const enJson = JSON.parse(readFileSync(resolve(webDir, 'src/i18n/locales/en.json'), 'utf8'));
    const panelPath = resolve(webDir, 'src/components/ControlledNodesPanel.tsx');

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { useState } from 'preact/hooks';
          import { ControlledNodesPanel } from ${JSON.stringify(panelPath)};

          window.__mountControlledNodesPanel = (initialMachines) => {
            const root = document.getElementById('root');
            const App = () => {
              const [list, setList] = useState(initialMachines);
              window.__setMockMachines = (next) => setList(next);
              window.__getMockMachines = () => list;
              return h(ControlledNodesPanel, {});
            };
            render(h(App), root);
          };
        `,
        resolveDir: webDir,
        loader: 'ts',
      },
      bundle: true,
      write: false,
      platform: 'browser',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      alias: { '@shared': sharedDir, '@enterprise': resolve(webDir, 'src/enterprise/noop.ts') },
      plugins: [
        {
          name: 'stub-modules',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'stub-css' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({ contents: '', loader: 'js' }));

            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'stub-i18n' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-i18n' }, () => ({
              contents: `
                const en = ${JSON.stringify(enJson)};
                function lookup(obj, path) {
                  const parts = path.split('.');
                  let cur = obj;
                  for (const p of parts) {
                    if (!cur || typeof cur !== 'object') return path;
                    cur = cur[p];
                  }
                  return typeof cur === 'string' ? cur : path;
                }
                export function useTranslation() {
                  return {
                    t: (k, options) => Object.entries(options ?? {}).reduce((text, [key, value]) => text.replaceAll('{{' + key + '}}', String(value)), lookup(en, k)),
                    i18n: { language: 'en' },
                  };
                }
              `,
              loader: 'js',
            }));

            b.onResolve({ filter: /hooks\/useMachines(\.js)?$/ }, () => ({ path: 'useMachines', namespace: 'stub-machines' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-machines' }, () => ({
              contents: `
                export function useMachines() {
                  const machines = window.__getMockMachines ? window.__getMockMachines() : [];
                  return {
                    machines,
                    filtered: machines,
                    loaded: true,
                    loading: false,
                    error: null,
                    stale: false,
                    refetch: async () => machines,
                  };
                }
              `,
              loader: 'js',
            }));

            b.onResolve({ filter: /RemoteDesktopOwnerAccess(\.js)?$/ }, () => ({ path: 'RemoteDesktopOwnerAccess', namespace: 'stub-rdp' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-rdp' }, () => ({
              contents: `export function RemoteDesktopOwnerAccess() { return null; }`,
              loader: 'js',
            }));

            b.onResolve({ filter: /VerificationMachinesSection(\.js)?$/ }, () => ({ path: 'VerificationMachinesSection', namespace: 'stub-vms' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-vms' }, () => ({
              contents: `export function VerificationMachinesSection() { return null; }`,
              loader: 'js',
            }));

            b.onResolve({ filter: /TeamManagementPanel(\.js)?$/ }, () => ({ path: 'TeamManagementPanel', namespace: 'stub-teams' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-teams' }, () => ({
              contents: `export function TeamManagementPanel() { return null; }`,
              loader: 'js',
            }));
          },
        },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 667 } });
      await page.route('https://imcodes.ctrl.test/api/**', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ available: [], artifacts: [], teams: [], links: [], devices: [] }) }),
      );
      await page.route('https://imcodes.ctrl.test/', (route) =>
        route.fulfill({ contentType: 'text/html', body: TEST_HTML }),
      );
      await page.goto('https://imcodes.ctrl.test/');
      await page.addStyleTag({ content: css });
      await page.evaluate(compiled.outputFiles[0].text);

      const configuringNode = {
        serverId: 'srv-mobile-cfg',
        nodeId: '9000000001',
        displayName: 'Datou Linux',
        os: 'linux',
        arch: 'x64',
        online: true,
        execEnabled: true,
        accessRole: 'owner',
        daemonVersion: '2026.8.4000-dev.1',
        capabilities: [REMOTE_DESKTOP_CONFIGURING_CAPABILITY],
        boundAtMs: Date.now() - 86_400_000,
        onlineSinceMs: Date.now() - 3_660_000,
        lastOfflineAtMs: Date.now() - 7_200_000,
        lastSeenAt: 1,
      };

      await page.evaluate((node) => {
        (window as unknown as { __mountControlledNodesPanel: (m: unknown[]) => void }).__mountControlledNodesPanel([node]);
      }, configuringNode);

      const chip = page.locator('.controlled-nodes-rd-configuring');
      await expect.poll(() => chip.count()).toBe(1);
      expect(await page.locator('.controlled-nodes-install-worker').count()).toBe(0);

      const chipMetrics = await chip.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          text: el.textContent?.trim() ?? '',
          width: rect.width,
          height: rect.height,
          visibility: style.visibility,
          display: style.display,
          clip: style.clip,
          overflow: style.overflow,
        };
      });
      expect(chipMetrics.text).toBe('Configuring remote desktop…');
      expect(chipMetrics.width).toBeGreaterThan(80);
      expect(chipMetrics.height).toBeGreaterThanOrEqual(12);
      expect(chipMetrics.visibility).toBe('visible');
      expect(chipMetrics.display).not.toBe('none');
      expect(chipMetrics.clip).toBe('auto');

      // Counterexample control: installable state renders .controlled-nodes-install-worker and no configuring chip.
      await page.evaluate((cap) => {
        const w = window as unknown as { __setMockMachines: (m: unknown[]) => void; __getMockMachines: () => Array<Record<string, unknown>> };
        const [cur] = w.__getMockMachines();
        w.__setMockMachines([{ ...cur, capabilities: [cap] }]);
      }, REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);

      await expect.poll(() => page.locator('.controlled-nodes-install-worker').count()).toBe(1);
      expect(await chip.count()).toBe(0);

      await page.evaluate((cap) => {
        const w = window as unknown as { __setMockMachines: (m: unknown[]) => void; __getMockMachines: () => Array<Record<string, unknown>> };
        const [cur] = w.__getMockMachines();
        w.__setMockMachines([{ ...cur, capabilities: [cap], updateAvailable: true }]);
      }, REMOTE_DESKTOP_CAPABILITY);
      const remoteDesktop = page.locator('.controlled-nodes-remote-desktop');
      await expect.poll(() => remoteDesktop.count()).toBe(1);
      for (const width of [360, 390, 480]) {
        await page.setViewportSize({ width, height: 667 });
        const monitorBox = await remoteDesktop.boundingBox();
        expect(monitorBox).not.toBeNull();
        expect(monitorBox!.width).toBeCloseTo(30, 1);
        expect(monitorBox!.height).toBeCloseTo(30, 1);
        const row = page.locator('.controlled-nodes-machine-actions');
        const buttons = row.locator(':scope > button, .controlled-nodes-upgrade');
        const bounds = await row.boundingBox();
        expect(await buttons.count()).toBe(5);
        for (const button of await buttons.all()) {
          const box = (await button.boundingBox())!;
          expect(box.y + box.height / 2).toBeCloseTo(monitorBox!.y + monitorBox!.height / 2);
          expect(box.x).toBeGreaterThanOrEqual(bounds!.x);
          expect(box.x + box.width).toBeLessThanOrEqual(bounds!.x + bounds!.width);
        }
      }
      const presence = page.locator('.controlled-nodes-machine-presence');
      expect(await presence.locator('dt').allTextContents()).toEqual([
        'Bound time', 'Online duration', 'Last offline time', 'Offline duration',
      ]);
      expect(await presence.locator('dd').nth(3).textContent()).toBe('—');
      expect(await presence.locator('dd').nth(1).textContent()).toMatch(/^1 hr 1 min$/);
      for (const width of [360, 390, 480, 1280]) {
        await page.setViewportSize({ width, height: 667 });
        const row = await presence.evaluate((el) => {
          const bounds = el.getBoundingClientRect();
          const card = el.closest('.controlled-nodes-machine-info')!.getBoundingClientRect();
          return {
            insideCard: bounds.left >= card.left && bounds.right <= card.right,
            noOverflow: el.scrollWidth <= el.clientWidth,
            metricsFit: [...el.querySelectorAll('dd,dt')].every(metric => metric.scrollWidth <= metric.clientWidth),
          };
        });
        expect(row).toEqual({ insideCard: true, noOverflow: true, metricsFit: true });
      }
    } finally {
      await browser.close();
    }
  });
});
