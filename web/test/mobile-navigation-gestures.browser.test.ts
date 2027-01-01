/**
 * @vitest-environment node
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveChromiumExecutable } from './helpers/chromium-executable.js';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

describe('mobile-navigation-gestures real Chromium touch & unmount recovery', () => {
  it('supports consecutive 1-finger long-press multi-step drags across DOM unmount in Chromium CDP', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const gesturesPath = resolve(here, '../src/mobile-navigation-gestures.ts');

    const compiled = await build({
      stdin: {
        contents: `
          import { attachMobileNavigationGestures } from ${JSON.stringify(gesturesPath)};
          const actions = [];
          const root = document.getElementById('root');
          let paneIndex = 0;
          const mountPane = () => {
            root.innerHTML = '';
            const pane = document.createElement('div');
            pane.className = 'session-pane';
            pane.dataset.pane = String(paneIndex++);
            pane.style.cssText = 'position:fixed;inset:0;touch-action:none;';
            root.appendChild(pane);
            return pane;
          };
          mountPane();
          window.__gestureActions = actions;
          attachMobileNavigationGestures({
            isMobile: true,
            longPressMs: 60,
            onAction: (action, step) => {
              actions.push({ action, step });
              mountPane();
            },
          });
        `,
        resolveDir: resolve(here, '..'),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      plugins: [nodeBuiltinBrowserStubPlugin()],
      platform: 'browser',
    });

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      await page.setContent('<div id="root"></div>');
      await page.addScriptTag({ content: compiled.outputFiles[0].text });

      const cdp = await context.newCDPSession(page);

      // Gesture 1: 1-finger long-press + drag left 108px -> tabPrev step 2, unmounts pane 0.
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: 260, y: 300, id: 0 }],
      });
      await page.waitForTimeout(120);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: 152, y: 300, id: 0 }],
      });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [{ x: 152, y: 300, id: 0 }],
      });

      // Gesture 2 on remounted pane 1: 1-finger long-press + drag up 160px -> serverPrev step 3 (844px tall viewport allows up to 5).
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: 200, y: 500, id: 0 }],
      });
      await page.waitForTimeout(120);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: 200, y: 340, id: 0 }],
      });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [{ x: 200, y: 340, id: 0 }],
      });

      const recorded = await page.evaluate(() => (window as unknown as { __gestureActions: Array<{ action: string; step: number }> }).__gestureActions);
      expect(recorded).toEqual([
        { action: 'tabPrev', step: 2 },
        { action: 'serverPrev', step: 3 },
      ]);
    } finally {
      await browser.close();
    }
  });

  it('locks out 2-finger CDP touch completely without triggering navigation while allowing subsequent 1-finger gesture', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const gesturesPath = resolve(here, '../src/mobile-navigation-gestures.ts');

    const compiled = await build({
      stdin: {
        contents: `
          import { attachMobileNavigationGestures } from ${JSON.stringify(gesturesPath)};
          window.__actions = [];
          document.body.innerHTML = '<div class="pane" style="position:fixed;inset:0;touch-action:none"></div>';
          attachMobileNavigationGestures({
            isMobile: true,
            longPressMs: 60,
            onAction: (action, step) => {
              window.__actions.push({ action, step });
            },
          });
        `,
        resolveDir: resolve(here, '..'),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      plugins: [nodeBuiltinBrowserStubPlugin()],
      platform: 'browser',
    });

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      await page.setContent('<body></body>');
      await page.addScriptTag({ content: compiled.outputFiles[0].text });

      const cdp = await context.newCDPSession(page);
      const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Array<[number, number, number]>) =>
        cdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: points.map(([id, x, y]) => ({ id, x, y })),
        });

      // 2-finger swipe MUST lock out and emit 0 actions
      await send('touchStart', [[0, 260, 300], [1, 265, 350]]);
      await send('touchMove', [[0, 140, 300], [1, 145, 350]]);
      await send('touchEnd', [[0, 140, 300]]);
      await send('touchEnd', [[1, 145, 350]]);

      // Fresh 1-finger long-press + drag right -> must work cleanly afterwards
      await send('touchStart', [[0, 120, 300]]);
      await page.waitForTimeout(120);
      await send('touchMove', [[0, 190, 300]]);
      await send('touchEnd', [[0, 190, 300]]);

      const actions = await page.evaluate(() => (window as unknown as { __actions: Array<{ action: string; step: number }> }).__actions);
      expect(actions).toEqual([{ action: 'tabNext', step: 1 }]);
    } finally {
      await browser.close();
    }
  });

  it('triggers direct horizontal swipe inside .chat-view without waiting 380ms and rejects sub-threshold / vertical scroll in Chromium CDP', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const gesturesPath = resolve(here, '../src/mobile-navigation-gestures.ts');

    const compiled = await build({
      stdin: {
        contents: `
          import { attachMobileNavigationGestures } from ${JSON.stringify(gesturesPath)};
          window.__directActions = [];
          window.__progress = [];
          document.body.innerHTML = '<div class="chat-view" style="position:fixed;inset:0;overflow-y:auto;"><div class="msg">hello</div></div>';
          attachMobileNavigationGestures({
            isMobile: true,
            longPressMs: 380,
            onProgress: (p) => window.__progress.push(p),
            onAction: (action, step) => {
              window.__directActions.push({ action, step });
            },
          });
        `,
        resolveDir: resolve(here, '..'),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      plugins: [nodeBuiltinBrowserStubPlugin()],
      platform: 'browser',
    });

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      await page.setContent('<body></body>');
      await page.addScriptTag({ content: compiled.outputFiles[0].text });

      const cdp = await context.newCDPSession(page);
      const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) =>
        cdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: [{ id: 0, x, y }],
        });

      // Fast direct swipe LEFT (-130px, 0ms hold) -> tabNext step 1
      await send('touchStart', 300, 320);
      await send('touchMove', 260, 322);
      await send('touchMove', 170, 324);
      await send('touchEnd', 170, 324);

      // Fast direct swipe RIGHT (+130px, 0ms hold) -> tabPrev step 1
      await send('touchStart', 80, 320);
      await send('touchMove', 130, 320);
      await send('touchMove', 210, 322);
      await send('touchEnd', 210, 322);

      // Sub-threshold horizontal swipe (56px < 109px) -> no trigger
      await send('touchStart', 240, 320);
      await send('touchMove', 184, 320);
      await send('touchEnd', 184, 320);

      // Vertical scroll (-150px Y) -> no trigger
      await send('touchStart', 200, 420);
      await send('touchMove', 200, 270);
      await send('touchEnd', 200, 270);

      const result = await page.evaluate(() => ({
        actions: (window as unknown as { __directActions: Array<{ action: string; step: number }> }).__directActions,
        sawDirectMode: (window as unknown as { __progress: Array<{ mode?: string; swipeAction?: string } | null> }).__progress.some(
          (p) => p?.mode === 'direct_horizontal' && p?.swipeAction === 'tabNext',
        ),
      }));

      expect(result.sawDirectMode).toBe(true);
      expect(result.actions).toEqual([
        { action: 'tabNext', step: 1 },
        { action: 'tabPrev', step: 1 },
      ]);
    } finally {
      await browser.close();
    }
  });

  it('keeps preview commit order, aborts frame-0 smooth scroll on cancel, preserves highlight across state rerenders, and shows server brackets at 320px', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(webDir, 'src/styles-light.css'));
    const gesturesPath = resolve(webDir, 'src/mobile-navigation-gestures.ts');
    const hudPath = resolve(webDir, 'src/components/MobileSwipeHud.tsx');
    const tabsPath = resolve(webDir, 'src/components/SessionTabs.tsx');
    const previewPath = resolve(webDir, 'src/mobile-swipe-tab-preview.ts');

    const compiled = await build({
      stdin: {
        contents: `
          import { render } from 'preact';
          import { useRef, useState } from 'preact/hooks';
          import { attachMobileNavigationGestures } from ${JSON.stringify(gesturesPath)};
          import { MobileSwipeHud, MobileSwipeHudOverlay } from ${JSON.stringify(hudPath)};
          import { SessionTabs } from ${JSON.stringify(tabsPath)};
          import { setMobileSwipePreviewTab } from ${JSON.stringify(previewPath)};

          const SESSIONS = Array.from({ length: 16 }, (_, i) => ({
            name: 's' + i,
            project: 'proj-' + i,
            role: i === 0 ? 'brain' : 'w' + i,
            agentType: 'claude-code-sdk',
            state: 'idle',
            label: i === 1
              ? 'very-long-workspace-session-name-alpha'
              : (i === 15 ? 'very-long-workspace-session-name-omega' : 'session-' + i),
          }));

          window.__events = [];
          function Harness() {
            const [active, setActive] = useState('s0');
            const [sessions, setSessions] = useState(SESSIONS);
            const hudRef = useRef(null);
            const navInputRef = useRef({
              servers: [{ id: 'srv1', name: 'server' }],
              currentServerId: 'srv1',
              hasActiveShareTarget: false,
              tabs: SESSIONS.map((s, i) => ({
                name: s.name,
                label: s.label,
                project: s.project,
                serverName: i % 2 === 0 ? 'server' : 'mini',
              })),
              activeSession: active,
              selectedServerId: 'srv1',
              manualDashboard: false,
            });
            navInputRef.current.activeSession = active;
            window.__setBusy = (name, state) => setSessions((prev) => prev.map((s) => s.name === name ? { ...s, state } : s));
            window.__setPreview = (k, a, o) => setMobileSwipePreviewTab(k, a, o);
            window.__attach = () => attachMobileNavigationGestures({
              isMobile: true,
              longPressMs: 60,
              viewportWidth: 320,
              onProgress: (p) => {
                if (p === null) window.__events.push('progress:null');
                hudRef.current?.setProgress(p);
              },
              onCommit: (trigger) => {
                window.__events.push('commit:' + trigger.action + ':' + trigger.step);
                if (trigger.action === 'tabNext' || trigger.action === 'tabPrev') {
                  hudRef.current?.commitPreviewTab();
                }
              },
              onAction: (action, step) => {
                window.__events.push('action:' + action + ':' + step);
                if (action === 'tabPrev') setActive('s14');
              },
            });
            window.__showLongPressHud = () => {
              render(
                <div class="layout layout-mobile">
                  <MobileSwipeHud
                    progress={{
                      dx: 90, dy: 0, direction: 'right', action: 'tabNext',
                      distance: 90, threshold: 60, progress: 1, armed: true, step: 1,
                      maxSteps: 3, horizontalMaxSteps: 3, verticalMaxSteps: 5,
                    }}
                    targets={{
                      up: [], down: [],
                      left: [{ step: 1, id: 's15', label: 'very-long-workspace-session-name-same (server)', serverName: 'server' }],
                      right: [{ step: 1, id: 's1', label: 'very-long-workspace-session-name-same (mini)', serverName: 'mini' }],
                    }}
                  />
                </div>,
                document.getElementById('hud-root'),
              );
            };
            window.__showDirectHud = (opts) => {
              if (!opts) {
                hudRef.current?.setProgress({
                  dx: -60, dy: 0, direction: 'left', action: 'tabNext', swipeAction: 'tabNext',
                  mode: 'direct_horizontal', distance: 60, threshold: 108, progress: 0.6,
                  armed: false, step: 1, maxSteps: 1, horizontalMaxSteps: 1, verticalMaxSteps: 1,
                });
                return;
              }
              const edge = opts.edge ?? 'right';
              const action = edge === 'right' ? 'tabNext' : 'tabPrev';
              const target = { step: 1, id: 'custom-target', label: opts.label, ...(opts.serverName ? { serverName: opts.serverName } : {}) };
              render(
                <div class="layout layout-mobile">
                  <MobileSwipeHud
                    progress={{
                      dx: edge === 'right' ? -80 : 80,
                      dy: 0,
                      direction: edge === 'right' ? 'left' : 'right',
                      action,
                      swipeAction: action,
                      mode: 'direct_horizontal',
                      distance: 80,
                      threshold: 108,
                      progress: opts.armed ? 1 : 0.6,
                      armed: Boolean(opts.armed),
                      step: 1,
                      maxSteps: 1,
                      horizontalMaxSteps: 1,
                      verticalMaxSteps: 1,
                    }}
                    targets={{ left: [target], right: [target] }}
                  />
                </div>,
                document.getElementById('hud-root'),
              );
            };
            window.__clearHudRoot = () => {
              render(null, document.getElementById('hud-root'));
              hudRef.current?.setProgress(null);
            };
            return (
              <div class="layout layout-mobile" style={{ width: '320px', maxWidth: '320px', overflow: 'hidden' }}>
                <div class="main" style={{ width: '320px', maxWidth: '320px', minWidth: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                  <SessionTabs
                    sessions={sessions}
                    activeSession={active}
                    onSelect={setActive}
                    onStopProject={() => {}}
                    onRestartProject={() => {}}
                    sessionsLoaded={true}
                    pinned={new Set()}
                    setPinnedArr={() => {}}
                    tabOrder={[]}
                    setTabOrder={() => {}}
                    tabOrderHydrated={true}
                  />
                  <div class="session-pane" style={{ position: 'fixed', top: '80px', left: 0, right: 0, bottom: 0, touchAction: 'none' }} />
                  <MobileSwipeHudOverlay ref={hudRef} navInputRef={navInputRef} />
                  <div id="hud-root" />
                </div>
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
      plugins: [
        {
          name: 'mock-i18n',
          setup(b) {
            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'mock-i18n' }));
            b.onLoad({ filter: /.*/, namespace: 'mock-i18n' }, () => ({
              contents: `export function useTranslation() { return { t: (k, f) => (typeof f === 'string' ? f : (f?.defaultValue ?? k)), i18n: { language: 'en' } }; }`,
              loader: 'js',
            }));
          },
        },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext({
        viewport: { width: 320, height: 640 },
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}\n${lightCss}</style></head><body style="margin:0;background:#0f172a;"><div id="app"></div></body></html>`);
      await page.addScriptTag({ content: compiled.outputFiles[0].text });
      await page.waitForSelector('.tab-bar [role="tab"]');

      // 1. Frame-0 cancel after starting smooth scroll to last tab must NOT coast to the end
      const barMetrics = await page.evaluate(() => {
        const bar = document.querySelector('.tab-bar') as HTMLDivElement;
        return { scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth };
      });
      expect(barMetrics.scrollWidth).toBeGreaterThan(barMetrics.clientWidth);

      await page.evaluate(() => {
        const bar = document.querySelector('.tab-bar') as HTMLDivElement;
        bar.scrollLeft = 0;
        const w = window as unknown as { __setPreview: (k: string | null, a: boolean) => void };
        w.__setPreview('s15', true);
        w.__setPreview(null, false);
      });
      await page.waitForTimeout(750);
      expect(await page.evaluate(() => (document.querySelector('.tab-bar') as HTMLDivElement).scrollLeft)).toBeLessThan(2);

      // 1b. Wraparound frame-0 retarget s15 -> s0 (where s0 left inset < edgePad 12px so desiredCenter clamps to 0):
      // stale smooth scroll to s15 must be aborted so s0 remains inside the visible .tab-bar viewport.
      await page.evaluate(() => {
        const bar = document.querySelector('.tab-bar') as HTMLDivElement;
        bar.scrollLeft = 0;
        const w = window as unknown as { __setPreview: (k: string | null, a: boolean) => void };
        w.__setPreview('s15', true);
        w.__setPreview('s0', true);
      });
      await page.waitForTimeout(750);
      const wrapToFirst = await page.evaluate(() => {
        const bar = document.querySelector('.tab-bar') as HTMLDivElement;
        const s0 = document.querySelector('[data-tab-key="s0"] [role="tab"]')!;
        const br = bar.getBoundingClientRect();
        const sr = s0.getBoundingClientRect();
        return { scrollLeft: bar.scrollLeft, barLeft: br.left, barRight: br.right, s0Left: sr.left, s0Right: sr.right };
      });
      expect(wrapToFirst.scrollLeft).toBeLessThan(2);
      expect(wrapToFirst.s0Right).toBeGreaterThan(wrapToFirst.barLeft);
      expect(wrapToFirst.s0Left).toBeLessThan(wrapToFirst.barRight);
      await page.evaluate(() => (window as unknown as { __setPreview: (k: string | null, a: boolean) => void }).__setPreview(null, false));

      // 1c. Opposite wraparound frame-0 retarget from maxScroll: s0 -> s15 keeps s15 inside the visible viewport.
      const wrapToLast = await page.evaluate(async () => {
        const bar = document.querySelector('.tab-bar') as HTMLDivElement;
        const maxScroll = bar.scrollWidth - bar.clientWidth;
        bar.scrollLeft = maxScroll;
        await new Promise((r) => setTimeout(r, 30));
        const w = window as unknown as { __setPreview: (k: string | null, a: boolean) => void };
        w.__setPreview('s0', true);
        w.__setPreview('s15', true);
        await new Promise((r) => setTimeout(r, 750));
        const s15 = document.querySelector('[data-tab-key="s15"] [role="tab"]')!;
        const br = bar.getBoundingClientRect();
        const sr = s15.getBoundingClientRect();
        w.__setPreview(null, false);
        return { maxScroll, scrollLeft: bar.scrollLeft, barLeft: br.left, barRight: br.right, s15Left: sr.left, s15Right: sr.right };
      });
      expect(wrapToLast.scrollLeft).toBeGreaterThan(wrapToLast.maxScroll - 2);
      expect(wrapToLast.s15Right).toBeGreaterThan(wrapToLast.barLeft);
      expect(wrapToLast.s15Left).toBeLessThan(wrapToLast.barRight);

      // 2. Session status update wipes classList, but [data-swipe-preview="true"] preserves computed emerald border/bg
      const styleCheck = await page.evaluate(async () => {
        const w = window as unknown as { __setPreview: (k: string | null, a: boolean) => void; __setBusy: (n: string, s: string) => void };
        w.__setPreview('s1', true);
        await new Promise((r) => setTimeout(r, 260));
        const btn = document.querySelector('[data-tab-key="s1"] [role="tab"]') as HTMLElement;
        const beforeBorder = getComputedStyle(btn).borderColor;
        w.__setBusy('s1', 'busy');
        await new Promise((r) => setTimeout(r, 260));
        const afterBorder = getComputedStyle(btn).borderColor;
        const attr = btn.getAttribute('data-swipe-preview');
        const armedAttr = btn.getAttribute('data-swipe-preview-armed');
        w.__setPreview(null, false);
        return { beforeBorder, afterBorder, attr, armedAttr };
      });
      expect(styleCheck.attr).toBe('true');
      expect(styleCheck.armedAttr).toBe('true');
      expect(styleCheck.afterBorder).toBe(styleCheck.beforeBorder);
      expect(styleCheck.afterBorder).toContain('52, 211, 153');

      // 3. Confirmed long-press release orders commit -> progress:null -> action without cancel scrollTo(0)
      const cdp = await context.newCDPSession(page);
      await page.evaluate(() => {
        const bar = document.querySelector('.tab-bar') as HTMLDivElement;
        bar.scrollLeft = 0;
        const orig = bar.scrollTo.bind(bar);
        (window as unknown as { __scrollCalls: unknown[] }).__scrollCalls = [];
        bar.scrollTo = ((arg: ScrollToOptions | number, y?: number) => {
          (window as unknown as { __scrollCalls: unknown[] }).__scrollCalls.push(arg);
          return typeof arg === 'number' ? orig(arg, y ?? 0) : orig(arg);
        }) as typeof bar.scrollTo;
        (window as unknown as { __attach: () => () => void }).__attach();
      });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 220, y: 260 }] });
      await page.waitForTimeout(100);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: 90, y: 260 }] });
      await page.waitForTimeout(50);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(80);
      const commitResult = await page.evaluate(() => ({
        events: (window as unknown as { __events: string[] }).__events,
        scrollCalls: (window as unknown as { __scrollCalls: Array<{ left?: number; behavior?: string }> }).__scrollCalls,
      }));
      expect(commitResult.events).toEqual(['commit:tabPrev:2', 'progress:null', 'action:tabPrev:2']);
      expect(commitResult.scrollCalls.some((c) => c?.left === 0 && c?.behavior === 'smooth')).toBe(false);

      // 4. At 320px and 375px viewports, across dark & light themes and both edges,
      // direct_horizontal edge pill stacks session name (line 1) over clean server name (line 2) with zero clipping.
      for (const viewportWidth of [320, 375]) {
        await page.setViewportSize({ width: viewportWidth, height: 640 });
        for (const themeMode of ['dark', 'light-attr', 'light-media'] as const) {
          await page.emulateMedia({ colorScheme: themeMode === 'light-media' ? 'light' : 'dark' });
          await page.evaluate((mode) => {
            if (mode === 'light-attr') {
              document.documentElement.setAttribute('data-theme', 'light');
            } else {
              document.documentElement.removeAttribute('data-theme');
            }
          }, themeMode);

          for (const edge of ['left', 'right'] as const) {
            for (const sample of [
              { label: 'cd', serverName: 'mini', armed: false },
              { label: 'cd', serverName: 'server', armed: true },
              { label: 'cd', serverName: 'k1-srv', armed: true },
            ]) {
              await page.evaluate((cfg) => {
                (window as unknown as { __showDirectHud: (o: unknown) => void }).__showDirectHud(cfg);
              }, { ...sample, edge });
              await page.waitForTimeout(20);
              const m = await page.evaluate(() => {
                const ind = document.querySelector('#hud-root [data-testid="mobile-swipe-edge-indicator"]') as HTMLElement;
                const arrow = ind.querySelector('[data-testid="mobile-swipe-edge-arrow"]') as HTMLElement;
                const label = ind.querySelector('[data-testid="mobile-swipe-edge-label"]') as HTMLElement;
                const name = label.querySelector('.mobile-swipe-hud-target-name') as HTMLElement;
                const server = label.querySelector('.mobile-swipe-hud-target-server') as HTMLElement;
                const ir = ind.getBoundingClientRect();
                const ar = arrow.getBoundingClientRect();
                const lr = label.getBoundingClientRect();
                const nr = name.getBoundingClientRect();
                const sr = server.getBoundingClientRect();
                const csLabel = getComputedStyle(label);
                return {
                  hasServerInd: ind.classList.contains('has-server'),
                  hasServerLabel: label.classList.contains('has-server'),
                  nameText: name.textContent,
                  serverText: server.textContent,
                  indLeft: ir.left,
                  indRight: ir.right,
                  arrowCenterY: ar.top + ar.height / 2,
                  indCenterY: ir.top + ir.height / 2,
                  labelLeft: lr.left,
                  labelRight: lr.right,
                  nameLeft: nr.left,
                  nameRight: nr.right,
                  nameBottom: nr.bottom,
                  nameScrollW: name.scrollWidth,
                  nameClientW: name.clientWidth,
                  serverLeft: sr.left,
                  serverTop: sr.top,
                  serverRight: sr.right,
                  serverScrollW: server.scrollWidth,
                  serverClientW: server.clientWidth,
                  textAlign: csLabel.textAlign,
                  alignItems: csLabel.alignItems,
                  serverColor: getComputedStyle(server).color,
                };
              });
              const tag = `${viewportWidth}px/${themeMode}/${edge}/${sample.label}/${sample.serverName}`;
              expect(m.hasServerInd, tag).toBe(true);
              expect(m.hasServerLabel, tag).toBe(true);
              expect(m.nameText, tag).toBe(sample.label);
              expect(m.serverText, tag).toBe(sample.serverName);
              expect(m.serverTop, `${tag}: server must sit on line 2 below name`).toBeGreaterThanOrEqual(m.nameBottom - 1);
              expect(m.serverScrollW, `${tag}: server must not truncate`).toBeLessThanOrEqual(m.serverClientW + 1);
              expect(m.nameScrollW, `${tag}: short name must not truncate`).toBeLessThanOrEqual(m.nameClientW + 1);
              expect(m.serverRight, tag).toBeLessThanOrEqual(m.labelRight + 1);
              expect(m.indLeft, tag).toBeGreaterThanOrEqual(0);
              expect(m.indRight, tag).toBeLessThanOrEqual(viewportWidth);
              expect(Math.abs(m.arrowCenterY - m.indCenterY), `${tag}: arrow vertically centered`).toBeLessThanOrEqual(2);
              if (edge === 'right') {
                expect(m.textAlign, tag).toBe('right');
                expect(Math.abs(m.nameRight - m.labelRight), `${tag}: name right-aligned`).toBeLessThanOrEqual(1);
                expect(Math.abs(m.serverRight - m.labelRight), `${tag}: server right-aligned`).toBeLessThanOrEqual(1);
              } else {
                expect(Math.abs(m.nameLeft - m.labelLeft), `${tag}: name left-aligned`).toBeLessThanOrEqual(1);
                expect(Math.abs(m.serverLeft - m.labelLeft), `${tag}: server left-aligned`).toBeLessThanOrEqual(1);
              }
            }
          }
        }
      }

      // Reset to 320px dark theme for overlay, long-name, ultra-long, single-server, and 4-way HUD checks
      await page.setViewportSize({ width: 320, height: 640 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.evaluate(() => {
        document.documentElement.removeAttribute('data-theme');
        (window as unknown as { __clearHudRoot: () => void }).__clearHudRoot();
      });

      // Overlay fast-path direct_horizontal with long session name keeps line 2 "mini" unclipped
      await page.evaluate(() => {
        (window as unknown as { __showDirectHud: () => void }).__showDirectHud();
      });
      await page.waitForTimeout(30);
      const directClip = await page.evaluate(() => {
        const ind = document.querySelector('[data-testid="mobile-swipe-edge-indicator"]')!;
        const label = document.querySelector('[data-testid="mobile-swipe-edge-label"]')!;
        const name = label.querySelector('.mobile-swipe-hud-target-name')!;
        const server = label.querySelector('.mobile-swipe-hud-target-server')!;
        const ir = ind.getBoundingClientRect();
        const lr = label.getBoundingClientRect();
        const nr = name.getBoundingClientRect();
        const sr = server.getBoundingClientRect();
        return {
          text: server.textContent,
          indLeft: ir.left,
          indRight: ir.right,
          labelRight: lr.right,
          nameBottom: nr.bottom,
          nameRight: nr.right,
          serverTop: sr.top,
          serverLeft: sr.left,
          serverRight: sr.right,
          serverScrollW: server.scrollWidth,
          serverClientW: server.clientWidth,
        };
      });
      expect(directClip.text).toBe('mini');
      expect(directClip.serverTop).toBeGreaterThanOrEqual(directClip.nameBottom - 1);
      expect(directClip.serverScrollW).toBeLessThanOrEqual(directClip.serverClientW + 1);
      expect(directClip.nameRight).toBeLessThanOrEqual(directClip.labelRight + 1);
      expect(directClip.serverRight).toBeLessThanOrEqual(directClip.labelRight + 1);
      expect(directClip.indLeft).toBeGreaterThanOrEqual(0);
      expect(directClip.indRight).toBeLessThanOrEqual(320);

      // Ultra-long session name + ultra-long server name both ellipsis-clip independently inside viewport at 320px
      await page.evaluate(() => {
        (window as unknown as { __showDirectHud: (o: unknown) => void }).__showDirectHud({
          label: 'ultra-long-workspace-session-identifier-overflow-check',
          serverName: 'ultra-long-production-cluster-node-hostname-overflow-check',
          edge: 'right',
          armed: true,
        });
      });
      await page.waitForTimeout(20);
      const ultraClip = await page.evaluate(() => {
        const ind = document.querySelector('#hud-root [data-testid="mobile-swipe-edge-indicator"]')!;
        const label = ind.querySelector('[data-testid="mobile-swipe-edge-label"]')!;
        const name = label.querySelector('.mobile-swipe-hud-target-name')!;
        const server = label.querySelector('.mobile-swipe-hud-target-server')!;
        const ir = ind.getBoundingClientRect();
        const lr = label.getBoundingClientRect();
        const nr = name.getBoundingClientRect();
        const sr = server.getBoundingClientRect();
        return {
          indLeft: ir.left,
          indRight: ir.right,
          labelRight: lr.right,
          nameRight: nr.right,
          serverRight: sr.right,
          serverTop: sr.top,
          nameBottom: nr.bottom,
          nameOverflow: getComputedStyle(name).textOverflow,
          serverOverflow: getComputedStyle(server).textOverflow,
        };
      });
      expect(ultraClip.indLeft).toBeGreaterThanOrEqual(0);
      expect(ultraClip.indRight).toBeLessThanOrEqual(320);
      expect(ultraClip.nameRight).toBeLessThanOrEqual(ultraClip.labelRight + 1);
      expect(ultraClip.serverRight).toBeLessThanOrEqual(ultraClip.labelRight + 1);
      expect(ultraClip.serverTop).toBeGreaterThanOrEqual(ultraClip.nameBottom - 1);
      expect(ultraClip.nameOverflow).toBe('ellipsis');
      expect(ultraClip.serverOverflow).toBe('ellipsis');

      // Single-server target renders compact 1-line pill with no .mobile-swipe-hud-target-server
      await page.evaluate(() => {
        (window as unknown as { __showDirectHud: (o: unknown) => void }).__showDirectHud({
          label: 'solo',
          serverName: null,
          edge: 'left',
          armed: false,
        });
      });
      await page.waitForTimeout(20);
      const solo = await page.evaluate(() => {
        const ind = document.querySelector('#hud-root [data-testid="mobile-swipe-edge-indicator"]')!;
        const label = ind.querySelector('[data-testid="mobile-swipe-edge-label"]')!;
        return {
          hasServerInd: ind.classList.contains('has-server'),
          hasServerEl: Boolean(label.querySelector('.mobile-swipe-hud-target-server')),
          text: label.textContent,
        };
      });
      expect(solo.hasServerInd).toBe(false);
      expect(solo.hasServerEl).toBe(false);
      expect(solo.text).toBe('solo');

      await page.evaluate(() => {
        (window as unknown as { __showLongPressHud: () => void }).__showLongPressHud();
      });
      await page.waitForTimeout(40);
      const hudClips = await page.evaluate(() => ['left', 'right'].map((dir) => {
        const label = document.querySelector(`[data-testid="mobile-swipe-hud-dir-target-${dir}"]`)!;
        const server = label.querySelector('.mobile-swipe-hud-target-server')!;
        const lr = label.getBoundingClientRect();
        const sr = server.getBoundingClientRect();
        return { dir, text: server.textContent, labelRight: lr.right, serverRight: sr.right };
      }));
      expect(hudClips[0]?.text).toBe('(server)');
      expect(hudClips[0]!.serverRight).toBeLessThanOrEqual(hudClips[0]!.labelRight + 1);
      expect(hudClips[1]?.text).toBe('(mini)');
      expect(hudClips[1]!.serverRight).toBeLessThanOrEqual(hudClips[1]!.labelRight + 1);
    } finally {
      await browser.close();
    }
  });
});
