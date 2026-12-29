/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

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

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const subWinPath = resolve(webDir, 'src/components/SubSessionWindow.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const appCss = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const xtermCss = readFileSync(resolve(webDir, 'node_modules/xterm/css/xterm.css'), 'utf8');

    const harnessEntry = `
      import { render } from 'preact';
      import { I18nextProvider } from 'react-i18next';
      import i18n from ${JSON.stringify(i18nPath)};
      import { SubSessionWindow } from ${JSON.stringify(subWinPath)};

      const noop = () => {};
      window.__sentInputs = [];
      window.__mountShellWindow = async ({ active, visible, withMobileChrome = false }) => {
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
          targetsServer: () => true,
          getExternalRelayOrigin: () => null,
          getExplicitAccountUserId: () => undefined,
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
              {withMobileChrome && (
                <>
                  <div
                    class="tab-bar"
                    style={{ position: 'fixed', top: 0, left: 0, right: 0, height: '56px', zIndex: 100 }}
                  />
                  <div
                    class="subcard-bar"
                    style={{ position: 'fixed', bottom: 0, left: 0, right: 0, height: '64px', zIndex: 100 }}
                  />
                </>
              )}
              {!withMobileChrome && (
                <div
                  class="controls-input"
                  data-testid="external-composer"
                  contentEditable="true"
                  tabIndex={0}
                  style={{ width: '200px', height: '32px' }}
                >draft</div>
              )}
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

    const bundle = (await build({
      absWorkingDir: webDir,
      stdin: { contents: harnessEntry, resolveDir: webDir, loader: 'tsx' },
      define: {
        __BUILD_TIME__: JSON.stringify(new Date(2026, 10, 14, 22, 10, 0).toISOString()),
      },
      bundle: true,
      write: false,
      plugins: [nodeBuiltinBrowserStubPlugin()],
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
    })).outputFiles[0].text;

    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    try {
      // 1. Desktop non-macOS viewport (1280x800, Ctrl+V platform)
      const linuxPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await linuxPage.addInitScript(() => {
        Object.defineProperty(navigator, 'platform', { configurable: true, get: () => 'Linux x86_64' });
        Object.defineProperty(navigator, 'userAgentData', { configurable: true, get: () => ({ platform: 'Linux' }) });
        Object.defineProperty(navigator, 'userAgent', {
          configurable: true,
          get: () => 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        });
      });
      const linuxErrors: string[] = [];
      linuxPage.on('pageerror', (err) => linuxErrors.push(err.stack ?? err.message));

      await linuxPage.route('https://imcodes.shell-test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${xtermCss}\n${appCss}</style></head><body style="margin:0;background:#080d16;"><div id="root"></div></body></html>`,
        }),
      );
      await linuxPage.goto('https://imcodes.shell-test/');
      await linuxPage.addScriptTag({ content: bundle });
      expect(linuxErrors).toEqual([]);

      await linuxPage.evaluate(() => (window as any).__mountShellWindow({ active: false, visible: true }));
      await linuxPage.waitForSelector('.subsession-window .xterm-helper-textarea', { state: 'attached', timeout: 5000 });

      // External composer starts focused while SubSessionWindow is unfocused
      await linuxPage.focus('[data-testid="external-composer"]');
      const beforeActive = await linuxPage.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid ?? null);
      expect(beforeActive).toBe('external-composer');

      // Activating SubSessionWindow restores focus into xterm's helper textarea
      await linuxPage.evaluate(() => (window as any).__mountShellWindow({ active: true, visible: true }));
      await linuxPage.waitForFunction(() => {
        const el = document.activeElement as HTMLElement | null;
        return Boolean(el && el.classList.contains('xterm-helper-textarea') && el.closest('.subsession-window'));
      }, null, { timeout: 5000 });

      // Observe browser keydown defaultPrevented on the focused helper textarea for real Control+v
      await linuxPage.evaluate(() => {
        (window as any).__observedKeydowns = [];
        document.querySelector('.subsession-window .xterm-helper-textarea')?.addEventListener('keydown', (ev: Event) => {
          const kev = ev as KeyboardEvent;
          (window as any).__observedKeydowns.push({
            key: kev.key,
            ctrlKey: kev.ctrlKey,
            metaKey: kev.metaKey,
            defaultPrevented: kev.defaultPrevented,
          });
        });
      });

      await linuxPage.keyboard.press('Control+v');
      const ctrlVKeydowns = await linuxPage.evaluate(() => (window as any).__observedKeydowns);
      expect(ctrlVKeydowns).toContainEqual({ key: 'v', ctrlKey: true, metaKey: false, defaultPrevented: false });
      expect(await linuxPage.evaluate(() => (window as any).__sentInputs)).toEqual([]);

      // Normal terminal control keys (Ctrl+L) still flow to PTY
      await linuxPage.keyboard.press('Control+l');
      await linuxPage.waitForFunction(() => (window as any).__sentInputs.length === 1, null, { timeout: 5000 });
      expect(await linuxPage.evaluate(() => (window as any).__sentInputs)).toEqual([['deck_sub_sh1', '\f']]);

      // Browser paste event on focused xterm forwards text once through ws.sendInput
      await linuxPage.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'echo desktop paste\n');
        const pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        document.activeElement?.dispatchEvent(pasteEv);
      });

      // Mock navigator.clipboard.readText and click [data-testid="terminal-paste-btn"]
      await linuxPage.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: async () => 'echo button paste\n' },
        });
      });
      expect(await linuxPage.locator('[data-testid="terminal-paste-btn"]').count()).toBe(1);
      await linuxPage.click('[data-testid="terminal-paste-btn"]');
      await linuxPage.waitForFunction(() => (window as any).__sentInputs.length === 3, null, { timeout: 5000 });
      const linuxInputs = await linuxPage.evaluate(() => (window as any).__sentInputs);
      expect(linuxInputs).toEqual([
        ['deck_sub_sh1', '\f'],
        ['deck_sub_sh1', 'echo desktop paste\n'],
        ['deck_sub_sh1', 'echo button paste\n'],
      ]);
      expect(linuxErrors).toEqual([]);

      // 2. Desktop macOS viewport (1280x800, Cmd+V platform)
      const macPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await macPage.addInitScript(() => {
        Object.defineProperty(navigator, 'platform', { configurable: true, get: () => 'MacIntel' });
        Object.defineProperty(navigator, 'userAgentData', { configurable: true, get: () => ({ platform: 'macOS' }) });
        Object.defineProperty(navigator, 'userAgent', {
          configurable: true,
          get: () => 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        });
      });
      const macErrors: string[] = [];
      macPage.on('pageerror', (err) => macErrors.push(err.stack ?? err.message));
      await macPage.route('https://imcodes.shell-test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${xtermCss}\n${appCss}</style></head><body style="margin:0;background:#080d16;"><div id="root"></div></body></html>`,
        }),
      );
      await macPage.goto('https://imcodes.shell-test/');
      await macPage.addScriptTag({ content: bundle });
      await macPage.evaluate(() => (window as any).__mountShellWindow({ active: true, visible: true }));
      await macPage.waitForFunction(() => {
        const el = document.activeElement as HTMLElement | null;
        return Boolean(el && el.classList.contains('xterm-helper-textarea') && el.closest('.subsession-window'));
      }, null, { timeout: 5000 });
      await macPage.evaluate(() => {
        (window as any).__observedMacKeydowns = [];
        document.querySelector('.subsession-window .xterm-helper-textarea')?.addEventListener('keydown', (ev: Event) => {
          const kev = ev as KeyboardEvent;
          (window as any).__observedMacKeydowns.push({
            key: kev.key,
            ctrlKey: kev.ctrlKey,
            metaKey: kev.metaKey,
            defaultPrevented: kev.defaultPrevented,
          });
        });
      });
      await macPage.keyboard.press('Meta+v');
      const macKeydowns = await macPage.evaluate(() => (window as any).__observedMacKeydowns);
      expect(macKeydowns).toContainEqual({ key: 'v', ctrlKey: false, metaKey: true, defaultPrevented: false });
      const macSentAfterMetaV = await macPage.evaluate(() => (window as any).__sentInputs as Array<[string, string]>);
      expect(macSentAfterMetaV.every(([, data]) => data !== '\u0016' && data !== '')).toBe(true);
      await macPage.evaluate(() => { (window as any).__sentInputs = []; });
      // Deliver clipboard paste on macOS focused xterm
      await macPage.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'echo mac cmd-v paste\n');
        const pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        document.activeElement?.dispatchEvent(pasteEv);
      });
      await macPage.waitForFunction(() => (window as any).__sentInputs.length === 1, null, { timeout: 5000 });
      // Control+v on macOS remains available as literal Unix terminal control byte (\u0016)
      await macPage.keyboard.press('Control+v');
      await macPage.waitForFunction(() => (window as any).__sentInputs.length === 2, null, { timeout: 5000 });
      expect(await macPage.evaluate(() => (window as any).__sentInputs)).toEqual([
        ['deck_sub_sh1', 'echo mac cmd-v paste\n'],
        ['deck_sub_sh1', '\u0016'],
      ]);
      expect(macErrors).toEqual([]);

      // 3. Mobile viewport (390x780): shortcut paste button renders inside .shortcuts with non-zero hit box and pastes cleanly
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

  it('keeps terminal visible and scrolls shell virtual keyboard inside short mobile sub-windows clear of bars', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = existsSync(chromium.executablePath())
      ? chromium.executablePath()
      : (existsSync('/snap/bin/chromium') ? '/snap/bin/chromium' : '');
    if (!executablePath) {
      return;
    }

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const subWinPath = resolve(webDir, 'src/components/SubSessionWindow.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const appCss = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const xtermCss = readFileSync(resolve(webDir, 'node_modules/xterm/css/xterm.css'), 'utf8');

    const harnessEntry = `
      import { render } from 'preact';
      import { I18nextProvider } from 'react-i18next';
      import i18n from ${JSON.stringify(i18nPath)};
      import { SubSessionWindow } from ${JSON.stringify(subWinPath)};

      const noop = () => {};
      window.__sentInputs = [];
      window.__mountShortShellWindow = async () => {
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
          targetsServer: () => true,
          getExternalRelayOrigin: () => null,
          getExplicitAccountUserId: () => undefined,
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
              <div class="tab-bar" style={{ position: 'fixed', top: 0, left: 0, right: 0, height: '56px', zIndex: 100 }} />
              <div class="subcard-bar" style={{ position: 'fixed', bottom: 0, left: 0, right: 0, height: '64px', zIndex: 100 }} />
              <SubSessionWindow
                sub={sub}
                ws={ws}
                connected={true}
                active={true}
                visible={true}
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

    const bundle = (await build({
      absWorkingDir: webDir,
      stdin: { contents: harnessEntry, resolveDir: webDir, loader: 'tsx' },
      define: {
        __BUILD_TIME__: JSON.stringify(new Date(2026, 10, 14, 22, 10, 0).toISOString()),
      },
      bundle: true,
      write: false,
      plugins: [nodeBuiltinBrowserStubPlugin()],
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
    })).outputFiles[0].text;

    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    try {
      for (const viewport of [{ width: 390, height: 360 }, { width: 390, height: 320 }]) {
        const shortPage = await browser.newPage({
          viewport,
          hasTouch: true,
          userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        });
        const shortErrors: string[] = [];
        shortPage.on('pageerror', (err) => shortErrors.push(err.message));
        try {
          await shortPage.route('https://imcodes.shell-test/**', (route) =>
            route.fulfill({
              contentType: 'text/html',
              body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${xtermCss}\n${appCss}</style></head><body style="margin:0;background:#080d16;"><div id="root"></div></body></html>`,
            }),
          );
          await shortPage.goto('https://imcodes.shell-test/');
          await shortPage.addScriptTag({ content: bundle });
          await shortPage.evaluate(() => (window as any).__mountShortShellWindow());
          await shortPage.waitForSelector('[data-testid="shell-virtual-keyboard-btn"]', { timeout: 5000 });

          await shortPage.click('[data-testid="shell-virtual-keyboard-btn"]');
          await shortPage.waitForSelector('.shell-mobile-keyboard', { timeout: 5000 });
          await shortPage.waitForTimeout(50);

          const metrics = await shortPage.evaluate(() => {
            const win = document.querySelector('.subsession-window') as HTMLElement;
            const term = document.querySelector('.subsession-window .terminal-container') as HTMLElement;
            const kb = document.querySelector('.shell-mobile-keyboard') as HTMLElement;
            const tabBar = document.querySelector('.tab-bar') as HTMLElement;
            const subBar = document.querySelector('.subcard-bar') as HTMLElement;
            return {
              win: win.getBoundingClientRect(),
              term: term.getBoundingClientRect(),
              kb: kb.getBoundingClientRect(),
              kbScrollHeight: kb.scrollHeight,
              kbClientHeight: kb.clientHeight,
              tabBottom: tabBar.getBoundingClientRect().bottom,
              subTop: subBar.getBoundingClientRect().top,
            };
          });

          expect(metrics.term.height).toBeGreaterThanOrEqual(40);
          expect(metrics.kb.height).toBeGreaterThan(40);
          expect(metrics.kbScrollHeight).toBeGreaterThan(metrics.kbClientHeight);
          expect(metrics.win.top).toBeGreaterThanOrEqual(metrics.tabBottom - 1);
          expect(metrics.win.bottom).toBeLessThanOrEqual(metrics.subTop + 1);
          expect(metrics.kb.bottom).toBeLessThanOrEqual(metrics.win.bottom + 1);
          expect(metrics.term.bottom).toBeLessThanOrEqual(metrics.kb.top + 1);

          // Verify scrolled key remains interactive
          const ctrlBtn = shortPage.locator('.shell-mobile-keyboard .remote-desktop-combo-modifiers button', { hasText: 'CTRL' });
          await ctrlBtn.click();
          const cBtn = shortPage.locator('.shell-mobile-keyboard .remote-desktop-computer-keyboard-page').nth(1).locator('button', { hasText: /^c$/ });
          await cBtn.scrollIntoViewIfNeeded();
          await cBtn.click();
          await shortPage.waitForFunction(() => (window as any).__sentInputs.length === 1, null, { timeout: 5000 });
          expect(await shortPage.evaluate(() => (window as any).__sentInputs)).toEqual([['deck_sub_sh1', '\x03']]);
          expect(shortErrors).toEqual([]);
        } finally {
          await shortPage.close();
        }
      }
    } finally {
      await browser.close();
    }
  });
});
