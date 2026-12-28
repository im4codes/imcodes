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

describe('primary-surface-navigation real Chromium touch & drawer arbitration', () => {
  it('completes all 6 circular swipes, yields to hscroll, and respects closed vs open drawers on mobile viewports', { timeout: 60000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(here, '../src/styles.css'));

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { usePrimarySurfaceGestures, usePrimarySurfaceNavigation } from './src/hooks/usePrimarySurfaceNavigation.ts';
          import { attachMobileNavigationGestures } from './src/mobile-navigation-gestures.ts';
          import { canReserveTaskModeSwipeStart } from './src/task-mode-swipe-gesture.ts';
          import { TaskModeGestureHud } from './src/components/TaskModeGestureHud.tsx';

          window.__surfaceHistory = [];
          window.__mobileNavActions = [];
          window.__drawerOpen = false;
          window.__planModalOpen = false;

          function App() {
            const nav = usePrimarySurfaceNavigation({
              isSharedRoute: false,
              onPinchUsed: () => {},
            });
            window.__setDrawerOpen = (open) => {
              const el = document.querySelector('[data-testid="work-report-detail-drawer"]');
              if (el) {
                el.classList.toggle('is-open', open);
                el.setAttribute('aria-hidden', open ? 'false' : 'true');
              }
            };
            window.__setPlanModalOpen = (open) => {
              const existing = document.querySelector('.work-plan-modal-backdrop');
              if (open && !existing) {
                const modal = document.createElement('div');
                modal.className = 'work-plan-modal-backdrop is-open';
                document.body.appendChild(modal);
              } else if (!open && existing) {
                existing.remove();
              }
            };
            window.__currentSurface = nav.activePrimarySurface;
            if (window.__surfaceHistory[window.__surfaceHistory.length - 1] !== nav.activePrimarySurface) {
              window.__surfaceHistory.push(nav.activePrimarySurface);
            }
            usePrimarySurfaceGestures({
              pinchEnabled: true,
              swipeEnabled: true,
              activeSurface: nav.activePrimarySurface,
              onSwitchSurface: nav.handleGestureSwitchSurface,
              onPinchUsed: () => {},
              onPinchProgress: nav.handleTaskModePinchProgress,
              onSwipeProgress: nav.handleTaskModeSwipeProgress,
            });
            if (!window.__mobileNavAttached) {
              window.__mobileNavAttached = true;
              attachMobileNavigationGestures({
                isMobile: true,
                longPressMs: 40,
                shouldYieldTouchStart: (event) => canReserveTaskModeSwipeStart(
                  event.target ?? null,
                  event.touches,
                  { enabled: true, inTaskMode: nav.showTaskModeRef.current, activeSurface: nav.activePrimarySurfaceRef.current, document },
                ),
                onAction: (action, step) => {
                  window.__mobileNavActions.push({ action, step });
                },
              });
            }

            return h('div', { ref: nav.layoutRef, class: 'layout', 'data-testid': 'layout' }, [
              h('div', { class: 'main', 'data-testid': 'ws-main', style: 'position:fixed;inset:0;' }),
              h(TaskModeGestureHud, {
                ref: nav.taskModeGestureHudRef,
                layoutRef: nav.layoutRef,
                showTaskMode: nav.showTaskMode,
                activeSurface: nav.activePrimarySurface,
                onPinchStart: nav.handleTaskModePinchStart,
                onPinchTrigger: nav.handleTaskModePinchTrigger,
                onSwipeStart: nav.handleTaskModeSwipeStart,
                onSwipeTrigger: nav.handleTaskModeSwipeTrigger,
              }),
              (nav.showTaskMode || nav.swipeExitClosingSurface === 'task_mode') && h('div', {
                ref: nav.taskModeOverlayRef,
                class: 'global-task-mode-overlay' + (nav.taskModeEntryKind === 'swipe' ? ' is-swipe-enter' : '') + (!nav.showTaskMode && nav.swipeExitClosingSurface === 'task_mode' ? ' is-swipe-exiting' : ''),
                style: nav.swipeExitSuppressedRef.current && !nav.showTaskMode ? { display: 'none' } : undefined,
                'data-testid': 'tm-overlay',
              }),
              (nav.showWorkReports || nav.swipeExitClosingSurface === 'work_reports') && h('div', {
                ref: nav.workReportsOverlayRef,
                class: 'work-reports-overlay' + (nav.workReportsEntryKind === 'swipe' ? ' is-swipe-enter' : '') + (!nav.showWorkReports && nav.swipeExitClosingSurface === 'work_reports' ? ' is-swipe-exiting' : ''),
                style: nav.swipeExitSuppressedRef.current && !nav.showWorkReports ? { display: 'none' } : undefined,
                'data-testid': 'wr-overlay',
              }, [
                h('div', {
                  'data-testid': 'wr-hscroll',
                  style: 'position:fixed;left:0;right:0;top:120px;height:60px;overflow-x:auto;display:flex;',
                }, [
                  h('div', { 'data-testid': 'wr-hscroll-inner', style: 'width:900px;min-width:900px;height:60px;' }),
                ]),
                h('div', {
                  class: 'work-report-drawer-backdrop',
                  'data-testid': 'work-report-detail-drawer',
                  'aria-hidden': 'true',
                }, [
                  h('aside', { class: 'work-report-drawer-panel', role: 'dialog', 'aria-modal': 'true' }),
                ]),
              ]),
            ]);
          }

          render(h(App), document.getElementById('root'));
        `,
        resolveDir: resolve(here, '..'),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      define: { 'process.env.NODE_ENV': '"test"' },
      plugins: [
        nodeBuiltinBrowserStubPlugin(),
        {
          name: 'react-i18next-stub',
          setup(build) {
            build.onResolve({ filter: /^react-i18next$/ }, () => ({
              path: 'react-i18next',
              namespace: 'react-i18next-stub',
            }));
            build.onLoad({ filter: /.*/, namespace: 'react-i18next-stub' }, () => ({
              contents: 'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en" } });',
              loader: 'js',
            }));
          },
        },
      ],
      platform: 'browser',
    });

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        reducedMotion: 'no-preference',
      });
      const page = await context.newPage();
      await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`);
      await page.addScriptTag({ content: compiled.outputFiles[0].text });

      const cdp = await context.newCDPSession(page);
      const swipe = async (fromX: number, toX: number, y = 400, opts?: { waitOverlaySelector?: string }) => {
        if (opts?.waitOverlaySelector) {
          const sel = opts.waitOverlaySelector;
          await page.waitForFunction(
            ([selector, x, py]) => {
              const hit = document.elementFromPoint(x as number, py as number);
              return Boolean(hit && hit.closest(selector as string));
            },
            [sel, fromX, y],
            { timeout: 1000 },
          );
        }
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x: fromX, y, id: 1 }],
        });
        const steps = 6;
        for (let i = 1; i <= steps; i += 1) {
          const x = Math.round(fromX + ((toX - fromX) * i) / steps);
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x, y, id: 1 }],
          });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(40);
      };

      // workspace -> task_mode (left edge right)
      await swipe(16, 180);
      expect(await page.evaluate(() => (window as any).__currentSurface)).toBe('task_mode');

      // task_mode -> work_reports (swipe right)
      await swipe(100, 260, 400, { waitOverlaySelector: '.global-task-mode-overlay' });
      expect(await page.evaluate(() => (window as any).__currentSurface)).toBe('work_reports');

      // Wait for work_reports slide-in transition to settle before testing inner hscroll strip
      await page.waitForTimeout(360);
      const hscrollHit = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="wr-hscroll"]') as HTMLElement | null;
        const hit = document.elementFromPoint(260, 140) as HTMLElement | null;
        return {
          hitTestId: hit?.getAttribute('data-testid'),
          hitTag: hit?.tagName,
          clientWidth: el?.clientWidth,
          scrollWidth: el?.scrollWidth,
          overflowX: el ? getComputedStyle(el).overflowX : null,
        };
      });
      expect(hscrollHit.hitTestId).toBe('wr-hscroll-inner');
      expect(hscrollHit.overflowX).toBe('auto');
      expect((hscrollHit.scrollWidth ?? 0)).toBeGreaterThan((hscrollHit.clientWidth ?? 0) + 1);

      // Closed aria-hidden drawer MUST NOT block swipe; hscroll MUST yield
      await swipe(260, 80, 140);
      expect(await page.evaluate(() => (window as any).__currentSurface)).toBe('work_reports');

      // Open drawer MUST block swipe
      await page.evaluate(() => (window as any).__setDrawerOpen(true));
      await swipe(100, 260);
      expect(await page.evaluate(() => (window as any).__currentSurface)).toBe('work_reports');

      // Close drawer -> swipe right returns to workspace
      await page.evaluate(() => (window as any).__setDrawerOpen(false));
      await swipe(100, 260, 400, { waitOverlaySelector: '.work-reports-overlay' });
      expect(await page.evaluate(() => (window as any).__currentSurface)).toBe('workspace');

      // workspace -> work_reports (right edge left)
      await swipe(376, 210);
      expect(await page.evaluate(() => (window as any).__currentSurface)).toBe('work_reports');

      // Open plan modal MUST block swipe
      await page.evaluate(() => (window as any).__setPlanModalOpen(true));
      await swipe(280, 100);
      expect(await page.evaluate(() => (window as any).__currentSurface)).toBe('work_reports');
      await page.evaluate(() => (window as any).__setPlanModalOpen(false));

      // work_reports -> task_mode (swipe left) -> workspace (swipe left) rapidly
      await swipe(280, 100, 400, { waitOverlaySelector: '.work-reports-overlay' });
      expect(await page.evaluate(() => (window as any).__currentSurface)).toBe('task_mode');
      await swipe(280, 100, 400, { waitOverlaySelector: '.global-task-mode-overlay' });
      expect(await page.evaluate(() => (window as any).__currentSurface)).toBe('workspace');

      // Rapid back-to-back settle leaves zero stuck classes or stale CSS vars
      await page.waitForTimeout(450);
      const state = await page.evaluate(() => {
        const layout = document.querySelector('[data-testid="layout"]') as HTMLElement;
        return {
          classes: [...layout.classList],
          swipeProgress: layout.style.getPropertyValue('--swipe-task-progress'),
          swipeSign: layout.style.getPropertyValue('--swipe-task-sign'),
          exitSign: layout.style.getPropertyValue('--task-mode-swipe-exit-sign'),
          mobileNavActions: (window as any).__mobileNavActions,
        };
      });
      expect(state.classes).not.toContain('is-swiping-task-mode');
      expect(state.classes).not.toContain('is-swiping-task-mode-enter');
      expect(state.classes).not.toContain('is-swiping-task-mode-exit');
      expect(state.classes).not.toContain('is-swiping-task-mode-switch');
      expect(state.classes).not.toContain('is-pinching-task-mode');
      expect(state.swipeProgress).toBe('');
      expect(state.swipeSign).toBe('');
      expect(state.exitSign).toBe('');
      expect(state.mobileNavActions).toEqual([]);

      // Also verify 320px and 430px viewports with prefers-reduced-motion: reduce
      const reducedCtx = await browser.newContext({
        viewport: { width: 320, height: 640 },
        hasTouch: true,
        isMobile: true,
        reducedMotion: 'reduce',
      });
      try {
        const reducedPage = await reducedCtx.newPage();
        await reducedPage.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`);
        await reducedPage.addScriptTag({ content: compiled.outputFiles[0].text });
        const rCdp = await reducedCtx.newCDPSession(reducedPage);
        const rSwipe = async (fromX: number, toX: number) => {
          await rCdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: fromX, y: 300, id: 1 }] });
          for (let i = 1; i <= 5; i += 1) {
            await rCdp.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x: Math.round(fromX + ((toX - fromX) * i) / 5), y: 300, id: 1 }],
            });
          }
          await rCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await reducedPage.waitForTimeout(30);
        };
        await rSwipe(305, 140);
        expect(await reducedPage.evaluate(() => (window as any).__currentSurface)).toBe('work_reports');
        await rSwipe(180, 40);
        expect(await reducedPage.evaluate(() => (window as any).__currentSurface)).toBe('task_mode');
        expect(await reducedPage.evaluate(() => document.querySelector('[data-testid="wr-overlay"]'))).toBeNull();
        await rSwipe(180, 40);
        expect(await reducedPage.evaluate(() => (window as any).__currentSurface)).toBe('workspace');

        // 430px viewport smoke check
        await reducedPage.setViewportSize({ width: 430, height: 932 });
        await rSwipe(20, 200);
        expect(await reducedPage.evaluate(() => (window as any).__currentSurface)).toBe('task_mode');
        await rSwipe(120, 300);
        expect(await reducedPage.evaluate(() => (window as any).__currentSurface)).toBe('work_reports');
        await rSwipe(120, 300);
        expect(await reducedPage.evaluate(() => (window as any).__currentSurface)).toBe('workspace');
        const reducedClasses = await reducedPage.evaluate(() => [...(document.querySelector('[data-testid="layout"]') as HTMLElement).classList]);
        expect(reducedClasses).not.toContain('is-swiping-task-mode');
        expect(reducedClasses).not.toContain('is-pinching-task-mode');
      } finally {
        await reducedCtx.close();
      }
    } finally {
      await browser.close();
    }
  });
});
