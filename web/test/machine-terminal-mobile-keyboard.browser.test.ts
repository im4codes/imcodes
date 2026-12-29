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

describe('MachineTerminalPanel mobile virtual keyboard real Chromium layout regression', () => {
  it(
    'keeps >= 48px visible viewport intersection and hittable close/toggle buttons in short landscape IME viewports and restores normal layout in portrait',
    { timeout: 60000 },
    async () => {
      const require = createRequire(import.meta.url);
      const { chromium } = require('playwright') as typeof import('playwright');
      const envExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
      const executablePath = (envExecutable && existsSync(envExecutable))
        ? envExecutable
        : existsSync(chromium.executablePath())
          ? chromium.executablePath()
          : (existsSync('/snap/bin/chromium') ? '/snap/bin/chromium' : '');
      if (!executablePath) {
        return;
      }

      const { build } = require('esbuild') as typeof import('esbuild');
      const here = dirname(fileURLToPath(import.meta.url));
      const webDir = resolve(here, '..');
      const panelPath = resolve(webDir, 'src/components/MachineTerminalPanel.tsx');
      const i18nPath = resolve(webDir, 'src/i18n/index.ts');
      const machineMsgPath = resolve(webDir, '../shared/machine-terminal.ts');
      const appCss = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
      const xtermCss = readFileSync(resolve(webDir, 'node_modules/xterm/css/xterm.css'), 'utf8');

      const harnessEntry = `
        import { render } from 'preact';
        import { I18nextProvider } from 'react-i18next';
        import i18n from ${JSON.stringify(i18nPath)};
        import { MachineTerminalPanel } from ${JSON.stringify(panelPath)};
        import { MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_MSG } from ${JSON.stringify(machineMsgPath)};

        const noop = () => {};
        window.__mountMachineTerminal = async () => {
          await i18n.changeLanguage('zh-CN');
          const handlers = new Map();
          let terminalId = '';
          const fakeWs = {
            connected: true,
            connect: noop,
            disconnect: noop,
            openMachineTerminal: ({ terminalId: tid }) => {
              terminalId = tid;
              queueMicrotask(() => {
                for (const h of handlers.get(tid) ?? []) {
                  h({
                    type: MACHINE_TERMINAL_MSG.OPENED,
                    terminalId: tid,
                    shell: 'bash',
                    cols: 80,
                    rows: 24,
                  });
                }
              });
              return true;
            },
            closeMachineTerminal: noop,
            sendMachineTerminalInput: noop,
            sendMachineTerminalResize: noop,
            onMachineTerminalEvent: (tid, cb) => {
              let set = handlers.get(tid);
              if (!set) {
                set = new Set();
                handlers.set(tid, set);
              }
              set.add(cb);
              return () => set.delete(cb);
            },
            onSessionMessage: () => noop,
          };

          render(
            <I18nextProvider i18n={i18n}>
              <MachineTerminalPanel
                tabs={[
                  {
                    tabId: 'tab-1',
                    machine: {
                      serverId: 'srv-1',
                      refName: 'box1',
                      displayName: 'Build Box',
                      online: true,
                      execEnabled: true,
                      os: 'linux',
                      capabilities: [MACHINE_TERMINAL_CAPABILITY],
                    },
                    shell: 'bash',
                  },
                ]}
                activeTabId="tab-1"
                onSelectTab={noop}
                onCloseTab={noop}
                onChangeShell={noop}
                onClosePanel={noop}
                wsFactory={() => fakeWs}
              />
            </I18nextProvider>,
            document.getElementById('app'),
          );
          await new Promise((r) => setTimeout(r, 80));
          return terminalId;
        };
      `;

      const built = await build({
        absWorkingDir: webDir,
        stdin: {
          contents: harnessEntry,
          resolveDir: webDir,
          loader: 'tsx',
        },
        bundle: true,
        write: false,
        format: 'iife',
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
        define: {
          'process.env.NODE_ENV': '"test"',
          __BUILD_TIME__: JSON.stringify(new Date(2026, 10, 14, 22, 10, 0).toISOString()),
        },
        plugins: [nodeBuiltinBrowserStubPlugin()],
      });

      const browser = await chromium.launch({
        executablePath,
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });
      try {
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
          userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        });
        const page = await context.newPage();
        await page.route('https://imcodes.machine-term-test/**', (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${xtermCss}\n${appCss}</style></head><body style="margin:0;"><div id="app"></div></body></html>`,
          }),
        );
        await page.goto('https://imcodes.machine-term-test/');
        await page.addScriptTag({ content: built.outputFiles[0]!.text });

        await page.evaluate(() => (window as unknown as { __mountMachineTerminal: () => Promise<string> }).__mountMachineTerminal());
        await page.waitForSelector('[data-testid="machine-terminal-virtual-keyboard-btn"]:not([disabled])');

        const inspectGeometry = () => page.evaluate(() => {
          const overlay = document.querySelector('[data-testid="machine-terminal-mobile-overlay"]') as HTMLElement;
          const viewport = document.querySelector('.machine-terminal-viewport') as HTMLElement;
          const kb = document.querySelector('.machine-terminal-mobile-keyboard') as HTMLElement | null;
          const toggleBtn = document.querySelector('[data-testid="machine-terminal-virtual-keyboard-btn"]') as HTMLButtonElement | null;
          const kbCloseBtn = kb?.querySelector('.remote-desktop-mobile-keyboard-head > button') as HTMLButtonElement | null;
          const toolbar = document.querySelector('.machine-terminal-toolbar') as HTMLElement | null;
          const quickKeys = document.querySelector('[data-testid="machine-terminal-quick-keys"]') as HTMLElement | null;
          const quickScroll = quickKeys?.querySelector('.machine-terminal-quick-keys-scroll') as HTMLElement | null;
          const pasteBtn = quickKeys?.querySelector('.machine-terminal-quick-actions > button:nth-child(2)') as HTMLButtonElement | null;
          const firstScrollKey = quickScroll?.querySelector('button') as HTMLButtonElement | null;
          const root = document.querySelector('.machine-terminal-shell-root') as HTMLElement;

          const oRect = overlay.getBoundingClientRect();
          const vRect = viewport.getBoundingClientRect();
          const visibleViewportHeight = Math.max(0, Math.min(oRect.bottom, vRect.bottom) - Math.max(oRect.top, vRect.top));

          const hitMatches = (btn: HTMLButtonElement | null) => {
            if (!btn) return { inside: false, hit: false, left: 0, right: 0 };
            const r = btn.getBoundingClientRect();
            const inside = r.width > 0 && r.height > 0 && r.top >= oRect.top && r.bottom <= oRect.bottom && r.left >= oRect.left && r.right <= oRect.right;
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hitEl = document.elementFromPoint(cx, cy);
            return { inside, hit: hitEl === btn || btn.contains(hitEl), left: Math.round(r.left), right: Math.round(r.right) };
          };

          const activeEl = document.activeElement as HTMLElement | null;
          return {
            compact: root.classList.contains('is-mobile-keyboard-compact'),
            overlayHeight: Math.round(oRect.height),
            visibleViewportHeight: Math.round(visibleViewportHeight),
            hasKb: Boolean(kb),
            toolbarDisplay: toolbar ? getComputedStyle(toolbar).display : null,
            hasQuickKeys: Boolean(quickKeys),
            quickScrollLeft: quickScroll ? quickScroll.scrollLeft : 0,
            toggleBtn: hitMatches(toggleBtn),
            pasteBtn: hitMatches(pasteBtn),
            firstScrollKeyLeft: firstScrollKey ? Math.round(firstScrollKey.getBoundingClientRect().left) : null,
            kbCloseBtn: hitMatches(kbCloseBtn),
            viewportCenter: { x: Math.round(vRect.left + vRect.width / 2), y: Math.round(vRect.top + vRect.height / 2) },
            xtermTextareaFocused: Boolean(activeEl?.classList.contains('xterm-helper-textarea')),
          };
        });

        // 0a. Initial 390px viewport: ⌨ and Paste are pinned on left edge without horizontal scrolling
        const initial390 = await inspectGeometry();
        expect(initial390.hasKb).toBe(false);
        expect(initial390.quickScrollLeft).toBe(0);
        expect(initial390.toggleBtn.inside).toBe(true);
        expect(initial390.toggleBtn.hit).toBe(true);
        expect(initial390.pasteBtn.inside).toBe(true);
        expect(initial390.pasteBtn.hit).toBe(true);
        expect(initial390.toggleBtn.left).toBeLessThan(initial390.pasteBtn.left);
        expect(initial390.firstScrollKeyLeft).not.toBeNull();
        expect(initial390.pasteBtn.right).toBeLessThanOrEqual(initial390.firstScrollKeyLeft!);

        // 0b. Initial 320px compact phone viewport: ⌨ and Paste still remain visible & hittable without scrolling
        await page.setViewportSize({ width: 320, height: 568 });
        await page.waitForTimeout(60);
        const initial320 = await inspectGeometry();
        expect(initial320.quickScrollLeft).toBe(0);
        expect(initial320.toggleBtn.inside).toBe(true);
        expect(initial320.toggleBtn.hit).toBe(true);
        expect(initial320.pasteBtn.inside).toBe(true);
        expect(initial320.pasteBtn.hit).toBe(true);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(60);

        // 0c. Swiping inside viewport does NOT open MobileComputerKeyboard
        await page.evaluate(({ x, y }) => {
          const target = document.querySelector('.machine-terminal-viewport .terminal-container')!;
          const makeTouch = (cx: number, cy: number) => new Touch({ identifier: 1, target, clientX: cx, clientY: cy });
          target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [makeTouch(x, y)], changedTouches: [makeTouch(x, y)] }));
          target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [makeTouch(x, y - 36)] }));
        }, initial390.viewportCenter);
        await page.waitForTimeout(60);
        expect((await inspectGeometry()).hasKb).toBe(false);

        // 0d. Tapping inside terminal viewport opens MobileComputerKeyboard without focusing xterm's native IME textarea
        await page.touchscreen.tap(initial390.viewportCenter.x, initial390.viewportCenter.y);
        await page.waitForSelector('.machine-terminal-mobile-keyboard');
        const afterTap = await inspectGeometry();
        expect(afterTap.hasKb).toBe(true);
        expect(afterTap.xtermTextareaFocused).toBe(false);
        // Tapping terminal while MobileComputerKeyboard is already open keeps it open
        await page.touchscreen.tap(afterTap.viewportCenter.x, afterTap.viewportCenter.y);
        await page.waitForTimeout(60);
        expect((await inspectGeometry()).hasKb).toBe(true);
        // Close once via toggle so existing toggle-open test below exercises the button too
        await page.click('[data-testid="machine-terminal-virtual-keyboard-btn"]');
        await page.waitForTimeout(60);
        expect((await inspectGeometry()).hasKb).toBe(false);

        // Open keyboard -> switch to IME tab
        await page.click('[data-testid="machine-terminal-virtual-keyboard-btn"]');
        await page.waitForSelector('.machine-terminal-mobile-keyboard');
        const imeTab = page.locator('.machine-terminal-mobile-keyboard [role="tab"]').first();
        await imeTab.click();

        // 1. Portrait with IME (390x844, --kbh: 335px)
        await page.evaluate(() => document.documentElement.style.setProperty('--kbh', '335px'));
        await page.waitForTimeout(60);
        const portraitIme = await inspectGeometry();
        expect(portraitIme.compact).toBe(false);
        expect(portraitIme.visibleViewportHeight).toBeGreaterThanOrEqual(48);
        expect(portraitIme.toggleBtn.hit).toBe(true);
        expect(portraitIme.kbCloseBtn.hit).toBe(true);

        // 2. Landscape 568x320 with --kbh: 200px (120px overlay visible) -> compact layout activates, viewport >= 48px, BOTH close controls clickable
        await page.setViewportSize({ width: 568, height: 320 });
        await page.evaluate(() => document.documentElement.style.setProperty('--kbh', '200px'));
        await page.waitForTimeout(80);
        const landscape320 = await inspectGeometry();
        expect(landscape320.compact).toBe(true);
        expect(landscape320.overlayHeight).toBe(120);
        expect(landscape320.visibleViewportHeight).toBeGreaterThanOrEqual(48);
        expect(landscape320.toggleBtn.inside).toBe(true);
        expect(landscape320.toggleBtn.hit).toBe(true);
        expect(landscape320.kbCloseBtn.inside).toBe(true);
        expect(landscape320.kbCloseBtn.hit).toBe(true);

        // 3. Landscape 844x390 with --kbh: 260px (130px overlay visible) -> compact layout preserves >= 48px viewport & clickable close buttons
        await page.setViewportSize({ width: 844, height: 390 });
        await page.evaluate(() => document.documentElement.style.setProperty('--kbh', '260px'));
        await page.waitForTimeout(80);
        const landscape390 = await inspectGeometry();
        expect(landscape390.compact).toBe(true);
        expect(landscape390.overlayHeight).toBe(130);
        expect(landscape390.visibleViewportHeight).toBeGreaterThanOrEqual(48);
        expect(landscape390.toggleBtn.hit).toBe(true);
        expect(landscape390.kbCloseBtn.hit).toBe(true);

        // 4. Actually click keyboard close button (×) in landscape 568x320 + --kbh: 200px -> dismisses keyboard
        await page.setViewportSize({ width: 568, height: 320 });
        await page.evaluate(() => document.documentElement.style.setProperty('--kbh', '200px'));
        await page.waitForTimeout(80);
        await page.click('.machine-terminal-mobile-keyboard .remote-desktop-mobile-keyboard-head > button');
        await page.waitForTimeout(60);
        const afterClose = await inspectGeometry();
        expect(afterClose.hasKb).toBe(false);
        expect(afterClose.compact).toBe(false);
        expect(afterClose.hasQuickKeys).toBe(true);

        // 5. Re-open keyboard & test topbar compact ⌨ toggle close, then restore portrait (390x844, --kbh: 0px)
        await page.click('[data-testid="machine-terminal-virtual-keyboard-btn"]');
        await page.waitForTimeout(80);
        expect((await inspectGeometry()).compact).toBe(true);
        await page.click('[data-testid="machine-terminal-virtual-keyboard-btn"]');
        await page.waitForTimeout(60);
        expect((await inspectGeometry()).hasKb).toBe(false);

        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => document.documentElement.style.setProperty('--kbh', '0px'));
        await page.waitForTimeout(80);
        const restoredPortrait = await inspectGeometry();
        expect(restoredPortrait.compact).toBe(false);
        expect(restoredPortrait.toolbarDisplay).not.toBe('none');
        expect(restoredPortrait.hasQuickKeys).toBe(true);
        expect(restoredPortrait.visibleViewportHeight).toBeGreaterThanOrEqual(48);

        await context.close();
      } finally {
        await browser.close();
      }
    },
  );
});
