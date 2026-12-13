/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('SubSessionWindow shell focus & paste real Chromium verification', () => {
  it('restores xterm focus when reactivated over another composer, accepts paste events, and sends clipboard via terminal-paste-btn on desktop and mobile', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = existsSync(chromium.executablePath())
      ? chromium.executablePath()
      : (existsSync('/snap/bin/chromium') ? '/snap/bin/chromium' : '');
    if (!executablePath) {
      return;
    }

    const { buildSync } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const subWinPath = resolve(webDir, 'src/components/SubSessionWindow.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const appCss = readFileSync(resolve(webDir, 'src/styles.css'), 'utf8');
    const xtermCss = readFileSync(resolve(webDir, 'node_modules/xterm/css/xterm.css'), 'utf8');

    const harnessEntry = `
      import { render } from 'preact';
      import { I18nextProvider } from 'react-i18next';
      import i18n from ${JSON.stringify(i18nPath)};
      import { SubSessionWindow } from ${JSON.stringify(subWinPath)};

      const noop = () => {};
      window.__sentInputs = [];
      window.__mountShellWindow = async ({ active, visible }) => {
        await i18n.changeLanguage('en');
        const ws = new Proxy({
          connected: true,
          sendInput: (sessionName, data) => { window.__sentInputs.push([sessionName, data]); },
          sendResize: noop,
          sendSnapshotRequest: noop,
          onTerminalRaw: () => noop,
          onMessage: () => noop,
          subscribeTerminal: noop,
          subSessionSetModel: noop,
          isTaskPairEngineEnvDisabled: () => false,
          getDaemonCapabilitySnapshot: () => ({ capabilities: [] }),
        }, {
          get(target, prop) {
            if (prop in target) return target[prop];
            return () => noop;
          },
        });
        const sub = {
          id: 'sh1',
          sessionName: 'deck_sub_sh1',
          type: 'shell',
          runtimeType: 'process',
          state: 'idle',
          label: 'Shell 1',
          cwd: '/tmp',
          parentSession: null,
        };
        render(
          <I18nextProvider i18n={i18n}>
            <div>
              <div
                class="controls-input"
                data-testid="external-composer"
                contentEditable="true"
                tabIndex={0}
                style={{ width: '200px', height: '32px' }}
              >draft</div>
              <SubSessionWindow
                sub={sub}
                ws={ws}
                connected={true}
                active={active}
                visible={visible}
                defaultViewMode="terminal"
                onDiff={() => noop}
                onHistory={() => noop}
                onMinimize={noop}
                onClose={noop}
                onRestart={noop}
                onRename={noop}
                zIndex={5000}
                onFocus={noop}
                serverId="srv-1"
                quickData={{ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, loaded: true, recordHistory: noop, addCommand: noop, addPhrase: noop, removeCommand: noop, removePhrase: noop, removeHistory: noop, removeSessionHistory: noop, clearHistory: noop, clearSessionHistory: noop }}
              />
            </div>
          </I18nextProvider>,
          document.getElementById('root'),
        );
      };
    `;

    const bundle = buildSync({
      absWorkingDir: webDir,
      stdin: { contents: harnessEntry, resolveDir: webDir, loader: 'tsx' },
      define: {
        __BUILD_TIME__: JSON.stringify(new Date(2026, 10, 14, 22, 10, 0).toISOString()),
      },
      bundle: true,
      write: false,
      loader: { '.css': 'empty' },
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      alias: {
        '@shared': resolve(webDir, '../shared'),
        '@enterprise': resolve(webDir, 'src/enterprise/noop.ts'),
        react: require.resolve('preact/compat'),
        'react-dom': require.resolve('preact/compat'),
      },
    }).outputFiles[0].text;

    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    try {
      // 1. Desktop viewport (1280x800)
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.stack ?? err.message));

      await page.route('https://imcodes.shell-test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${xtermCss}\n${appCss}</style></head><body style="margin:0;background:#080d16;"><div id="root"></div></body></html>`,
        }),
      );
      await page.goto('https://imcodes.shell-test/');
      await page.addScriptTag({ content: bundle });
      expect(errors).toEqual([]);

      await page.evaluate(() => (window as any).__mountShellWindow({ active: false, visible: true }));
      await page.waitForSelector('.subsession-window .xterm-helper-textarea', { state: 'attached', timeout: 5000 });

      // External composer starts focused while SubSessionWindow is unfocused
      await page.focus('[data-testid="external-composer"]');
      const beforeActive = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid ?? null);
      expect(beforeActive).toBe('external-composer');

      // Activating SubSessionWindow restores focus into xterm's helper textarea
      await page.evaluate(() => (window as any).__mountShellWindow({ active: true, visible: true }));
      await page.waitForFunction(() => {
        const el = document.activeElement as HTMLElement | null;
        return Boolean(el && el.classList.contains('xterm-helper-textarea') && el.closest('.subsession-window'));
      }, null, { timeout: 5000 });

      // Real paste event on focused xterm forwards text through ws.sendInput
      await page.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'echo desktop paste\n');
        const pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        document.activeElement?.dispatchEvent(pasteEv);
      });

      // Mock navigator.clipboard.readText and click [data-testid="terminal-paste-btn"]
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: async () => 'echo button paste\n' },
        });
      });
      expect(await page.locator('[data-testid="terminal-paste-btn"]').count()).toBe(1);
      await page.click('[data-testid="terminal-paste-btn"]');
      await page.waitForFunction(() => (window as any).__sentInputs.length === 2, null, { timeout: 5000 });
      const desktopInputs = await page.evaluate(() => (window as any).__sentInputs);
      expect(desktopInputs).toEqual([
        ['deck_sub_sh1', 'echo desktop paste\n'],
        ['deck_sub_sh1', 'echo button paste\n'],
      ]);
      expect(errors).toEqual([]);

      // 2. Mobile viewport (390x780): shortcut paste button renders inside .shortcuts with non-zero hit box and pastes cleanly
      const mobPage = await browser.newPage({ viewport: { width: 390, height: 780 }, hasTouch: true });
      const mobErrors: string[] = [];
      mobPage.on('pageerror', (err) => mobErrors.push(err.message));
      await mobPage.route('https://imcodes.shell-test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${xtermCss}\n${appCss}</style></head><body style="margin:0;background:#080d16;"><div id="root"></div></body></html>`,
        }),
      );
      await mobPage.goto('https://imcodes.shell-test/');
      await mobPage.addScriptTag({ content: bundle });
      await mobPage.evaluate(() => (window as any).__mountShellWindow({ active: true, visible: true }));
      await mobPage.waitForSelector('[data-testid="terminal-paste-btn"]', { timeout: 5000 });
      const mobBox = await mobPage.locator('[data-testid="terminal-paste-btn"]').boundingBox();
      expect(mobBox).not.toBeNull();
      expect(mobBox!.width).toBeGreaterThan(20);
      expect(mobBox!.height).toBeGreaterThan(16);

      await mobPage.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: async () => 'echo mobile paste\n' },
        });
      });
      await mobPage.click('[data-testid="terminal-paste-btn"]');
      await mobPage.waitForFunction(() => (window as any).__sentInputs.length === 1, null, { timeout: 5000 });
      const mobInputs = await mobPage.evaluate(() => (window as any).__sentInputs);
      expect(mobInputs).toEqual([['deck_sub_sh1', 'echo mobile paste\n']]);
      expect(mobErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  });
});
