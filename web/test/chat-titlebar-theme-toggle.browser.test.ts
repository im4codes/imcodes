/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_THEME_MODE, APP_THEME_STORAGE_KEY } from '../../shared/theme.js';
import { TASK_PAIR_TIMELINE_EVENT } from '../../shared/task-pair.js';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

function resolveChromiumExecutable(chromiumPkg: typeof import('playwright').chromium): string | null {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override && existsSync(override)) return override;
  const bundled = chromiumPkg.executablePath();
  if (existsSync(bundled)) return bundled;
  if (process.platform === 'darwin') {
    const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (existsSync(systemChrome)) return systemChrome;
  }
  if (process.platform === 'linux') {
    for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const TEST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;">
  <div id="layout-root" class="layout" style="height:100vh;display:flex;flex-direction:column;">
    <div id="mount-root" style="flex:1;min-height:0;display:flex;flex-direction:column;"></div>
  </div>
</body>
</html>`;

describe('ChatView titlebar theme toggle & branch chip narrow-width layout in Chromium', () => {
  it('keeps Aa, icon theme toggle, branch chip/icon, pins, usage, TTS, top actions, and collapsed task strip non-overlapping across 320px-1024px', { timeout: 150_000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webRoot = resolve(here, '..');
    const sharedDir = resolve(webRoot, '../shared');

    const stylesCss = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(webRoot, 'src/styles-light.css'));
    const enLocale = JSON.parse(readFileSync(resolve(webRoot, 'src/i18n/locales/en.json'), 'utf8')) as {
      deliverables: Record<string, string>;
      common: Record<string, string>;
    };
    const realEnStrings = {
      ...Object.fromEntries(Object.entries(enLocale.deliverables).map(([k, v]) => [`deliverables.${k}`, v])),
      'common.close': enLocale.common.close,
      'common.refresh': enLocale.common.refresh,
    };

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { initAppTheme } from ${JSON.stringify(resolve(webRoot, 'src/theme.ts'))};
          import { ChatView } from ${JSON.stringify(resolve(webRoot, 'src/components/ChatView.tsx'))};
          import { ingestSessionRepoContext, __resetSessionRepoContextStoreForTests } from ${JSON.stringify(resolve(webRoot, 'src/session-repo-context-store.ts'))};
          import { WsClient } from ${JSON.stringify(resolve(webRoot, 'src/ws-client.ts'))};

          if (!('speechSynthesis' in window)) {
            Object.defineProperty(window, 'speechSynthesis', {
              configurable: true,
              value: {
                getVoices: () => [],
                cancel: () => {},
                speak: () => {},
                addEventListener: () => {},
                removeEventListener: () => {},
              },
            });
          }

          window.fetch = async (url) => {
            const s = String(url);
            if (s.includes('message-pins')) {
              return new Response(JSON.stringify({
                ok: true,
                pins: [{
                  id: 'pin-1',
                  serverId: 'fixture-server',
                  sessionName: 'fixture-window-0',
                  eventId: 'ev-1',
                  eventTs: 1700000000000,
                  eventType: 'assistant.text',
                  text: 'Pinned note',
                  createdAt: 1700000000000,
                }],
              }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (s.includes('/api/deliverables')) {
              const items = Array.isArray(window.__fixtureDeliverableItems) ? window.__fixtureDeliverableItems : [];
              const total = Number(window.__fixtureDeliverableCount ?? items.length);
              const totalPages = Math.max(1, Number(window.__fixtureDeliverableTotalPages ?? Math.ceil(total / 20)));
              return new Response(JSON.stringify({
                items,
                total,
                page: 1,
                pageSize: 20,
                totalPages,
                counts: { total, pinned: 0, currentSession: total },
              }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (s.includes('/api/preferences')) {
              return new Response(JSON.stringify({ value: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          };

          const ws = new WsClient('', 'fixture-server');

          window.__mountTitlebarTest = (opts) => {
            const layout = document.getElementById('layout-root');
            layout.className = opts.mobile ? 'layout layout-mobile' : 'layout';
            const root = document.getElementById('mount-root');
            render(null, root);
            __resetSessionRepoContextStoreForTests();
            ingestSessionRepoContext({
              sessionId: 'fixture-window-0',
              projectDir: '/scoped-fixture-project',
              serverId: 'fixture-server',
              context: {
                status: 'ok',
                info: { currentBranch: opts.branch },
                repoGeneration: 1,
              },
            });
            initAppTheme();
            render(
              h(ChatView, {
                events: opts.events,
                loading: false,
                sessionId: 'fixture-window-0',
                serverId: 'fixture-server',
                workdir: '/scoped-fixture-project',
                messagePinsEnabled: true,
                ws,
                onViewRepo: () => {},
                onForceSync: () => {},
              }),
              root,
            );
          };
        `,
        resolveDir: webRoot,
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
          name: 'shared-alias',
          setup(b) {
            b.onResolve({ filter: /^@shared\// }, (args) => {
              const rel = args.path.slice('@shared/'.length).replace(/\.js$/, '.ts');
              return { path: resolve(sharedDir, rel) };
            });
          },
        },
        {
          name: 'mock-i18n',
          setup(b) {
            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'mock-i18n' }));
            b.onLoad({ filter: /.*/, namespace: 'mock-i18n' }, () => ({
              contents: `
                const realMap = ${JSON.stringify(realEnStrings)};
                export const initReactI18next = { type: '3rdParty', init: () => {} };
                export function useTranslation() {
                  return {
                    t: (k, o) => {
                      if (window.__useRealDeliverablesI18n && k in realMap) {
                        let str = realMap[k];
                        if (o && typeof o === 'object') {
                          for (const [pk, pv] of Object.entries(o)) str = str.replaceAll('{{' + pk + '}}', String(pv));
                        }
                        return str;
                      }
                      return typeof o === 'string' ? o : (o?.defaultValue ?? k);
                    },
                    i18n: { language: 'en', resolvedLanguage: 'en', changeLanguage: async () => {} },
                  };
                }
              `,
              loader: 'js',
            }));
          },
        },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });

    const bundleCode = compiled.outputFiles[0].text;
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const htmlWithStyles = TEST_HTML.replace(
        '</head>',
        () => `<style>${stylesCss}\n${lightCss}</style></head>`,
      );
      const runCase = async (vp: { width: number; height: number; mobile: boolean; branch: string; taskCount: 0 | 2 | 3 | 4 }) => {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          hasTouch: vp.mobile,
        });
        try {
          const page = await context.newPage();
          await page.route('https://imcodes.test/**', (route) =>
            route.fulfill({ contentType: 'text/html', body: htmlWithStyles }),
          );
          await page.goto('https://imcodes.test/');
          await page.addScriptTag({ content: bundleCode });

          const allTaskPairEvents = [
            {
              eventId: 'tp-work-1',
              type: TASK_PAIR_TIMELINE_EVENT,
              ts: 1700000000001,
              payload: {
                taskId: 'tsk_work_1',
                title: 'Working task',
                toStatus: 'working',
                executor: 'exec-1',
                deliveryRound: 1,
                updatedAt: 1700000000001,
              },
            },
            {
              eventId: 'tp-audit-1',
              type: TASK_PAIR_TIMELINE_EVENT,
              ts: 1700000000002,
              payload: {
                taskId: 'tsk_audit_1',
                title: 'Auditing task',
                toStatus: 'in_audit',
                executor: 'exec-2',
                auditor: 'aud-2',
                deliveryRound: 1,
                updatedAt: 1700000000002,
              },
            },
            {
              eventId: 'tp-queued-1',
              type: TASK_PAIR_TIMELINE_EVENT,
              ts: 1700000000003,
              payload: {
                taskId: 'tsk_queued_1',
                title: 'Queued task',
                toStatus: 'queued',
                executor: 'exec-3',
                deliveryRound: 1,
                updatedAt: 1700000000003,
              },
            },
            {
              eventId: 'tp-brain-1',
              type: TASK_PAIR_TIMELINE_EVENT,
              ts: 1700000000004,
              payload: {
                taskId: 'tsk_brain_1',
                title: 'Decision task',
                toStatus: 'awaiting_brain_decision',
                executor: 'exec-4',
                deliveryRound: 1,
                updatedAt: 1700000000004,
              },
            },
          ];

          await page.evaluate(
            ({ mobile, branch, events, storageKey, deliverableCount }) => {
              localStorage.removeItem(storageKey);
              (window as any).__fixtureDeliverableCount = deliverableCount;
              (window as any).__mountTitlebarTest({ mobile, branch, events });
            },
            {
              mobile: vp.mobile,
              branch: vp.branch,
              events: allTaskPairEvents.slice(0, vp.taskCount),
              storageKey: APP_THEME_STORAGE_KEY,
              deliverableCount: vp.deliverableCount ?? 0,
            },
          );

          await page.waitForSelector('.session-repo-branch-summary', { timeout: 5_000 });
          await page.waitForSelector('.message-pins-summary', { timeout: 5_000 });
          await page.waitForSelector('[data-testid="deliverables-trigger"]', { timeout: 5_000 });
          await page.waitForFunction(
            () => (document.querySelector('.message-pins-count')?.textContent ?? '').includes('1/1'),
            undefined,
            { timeout: 5_000 },
          );
          const expectedSup = (vp.deliverableCount ?? 0) <= 0
            ? null
            : ((vp.deliverableCount ?? 0) > 99 ? '99+' : String(vp.deliverableCount));
          await page.waitForFunction(
            (expected) => {
              const el = document.querySelector('[data-testid="deliverables-count-sup"]');
              return (el?.textContent ?? null) === expected;
            },
            expectedSup,
            { timeout: 5_000 },
          );
          if (vp.taskCount > 0) {
            await page.waitForSelector('.task-pair-status-panel', { timeout: 5_000 });
            const needsCollapse = await page.evaluate(() => {
              const p = document.querySelector('.task-pair-status-panel');
              return Boolean(p && !p.classList.contains('is-collapsed'));
            });
            if (needsCollapse) {
              await page.click('.task-pair-status-panel .task-pair-status-toggle');
            }
            await page.waitForSelector('.chat-titlebar > .task-pair-status-panel.is-collapsed', { timeout: 5_000 });
          }
          await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

          const metrics = await page.evaluate((withTasks) => {
            const rect = (sel: string) => {
              const el = document.querySelector(sel) as HTMLElement | null;
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
            };
            const hitOk = (sel: string) => {
              const el = document.querySelector(sel) as HTMLElement | null;
              if (!el) return false;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return false;
              const cx = Math.max(1, Math.min(window.innerWidth - 2, r.left + r.width / 2));
              const cy = Math.max(1, Math.min(window.innerHeight - 2, r.top + r.height / 2));
              const hit = document.elementFromPoint(cx, cy);
              return Boolean(hit && (hit === el || el.contains(hit)));
            };

            const themeBtn = document.querySelector('[data-testid="chat-theme-toggle-btn"]') as HTMLElement | null;
            const stripEl = document.querySelector('.chat-titlebar > .task-pair-status-panel.is-collapsed');
            return {
              theme: document.documentElement.dataset.theme,
              themeText: themeBtn?.textContent ?? null,
              hasSvg: Boolean(themeBtn?.querySelector('svg')),
              stripIsMobile: stripEl?.classList.contains('is-mobile') ?? false,
              titlebar: rect('.chat-titlebar'),
              aa: rect('.font-prefs-trigger'),
              themeBtn: rect('[data-testid="chat-theme-toggle-btn"]'),
              branchWrap: rect('.session-repo-branch-summary-chat-titlebar'),
              branchBtn: rect('.session-repo-branch-summary'),
              branchIcon: rect('.session-repo-branch-summary > span[aria-hidden="true"]'),
              pins: rect('.message-pins-summary'),
              deliverables: rect('[data-testid="deliverables-trigger"]'),
              deliverablesSup: rect('[data-testid="deliverables-count-sup"]'),
              deliverablesSupText: document.querySelector('[data-testid="deliverables-count-sup"]')?.textContent ?? null,
              usage: rect('.chat-session-usage-btn'),
              tts: rect('.chat-tts-control-group'),
              topActions: rect('.chat-top-actions'),
              taskStrip: withTasks ? rect('.chat-titlebar > .task-pair-status-panel.is-collapsed') : null,
              hits: {
                aa: hitOk('.font-prefs-trigger'),
                themeBtn: hitOk('[data-testid="chat-theme-toggle-btn"]'),
                branchBtn: hitOk('.session-repo-branch-summary'),
                pins: hitOk('.message-pins-summary'),
                deliverables: hitOk('[data-testid="deliverables-trigger"]'),
                usage: hitOk('.chat-session-usage-btn'),
                sync: hitOk('.chat-sync-btn'),
                agents: hitOk('.chat-sdk-agents-toggle'),
                files: hitOk('.chat-top-actions > .chat-panel-toggle:last-child'),
              },
            };
          }, vp.taskCount > 0);

          const label = `${vp.width}x${vp.height} mobile=${vp.mobile} tasks=${vp.taskCount} branch=${vp.branch}`;
          expect(metrics.theme, label).toBe('light');
          expect(metrics.themeText, label).toBe('');
          expect(metrics.hasSvg, label).toBe(true);

          expect(metrics.aa, label).not.toBeNull();
          expect(metrics.themeBtn, label).not.toBeNull();
          expect(metrics.branchWrap, label).not.toBeNull();
          expect(metrics.branchBtn, label).not.toBeNull();
          expect(metrics.branchIcon, label).not.toBeNull();
          expect(metrics.pins, label).not.toBeNull();
          expect(metrics.usage, label).not.toBeNull();
          expect(metrics.tts, label).not.toBeNull();
          expect(metrics.topActions, label).not.toBeNull();

          expect(metrics.aa!.right, `${label}: aa->theme`).toBeLessThanOrEqual(metrics.themeBtn!.left + 0.5);
          expect(metrics.themeBtn!.right, `${label}: theme->branch`).toBeLessThanOrEqual(metrics.branchBtn!.left + 0.5);
          expect(metrics.branchWrap!.width, `${label}: branchWrap visible min width`).toBeGreaterThanOrEqual(19.5);
          expect(metrics.branchBtn!.width, `${label}: branchBtn visible min width`).toBeGreaterThanOrEqual(19.5);
          expect(metrics.branchIcon!.left, `${label}: branchIcon left inside branchWrap`).toBeGreaterThanOrEqual(metrics.branchWrap!.left - 0.5);
          expect(metrics.branchIcon!.right, `${label}: branchIcon right inside branchWrap`).toBeLessThanOrEqual(metrics.branchWrap!.right + 0.5);
          expect(metrics.branchIcon!.right, `${label}: branchIcon inside branchBtn`).toBeLessThanOrEqual(metrics.branchBtn!.right + 0.5);
          expect(metrics.branchBtn!.right, `${label}: branch->pins`).toBeLessThanOrEqual(metrics.pins!.left + 0.5);
          expect(metrics.branchIcon!.right, `${label}: branchIcon->pins`).toBeLessThanOrEqual(metrics.pins!.left + 0.5);
          expect(metrics.pins!.right, `${label}: pins->deliverables`).toBeLessThanOrEqual(metrics.deliverables!.left + 0.5);
          expect(metrics.deliverables!.right, `${label}: deliverables->usage`).toBeLessThanOrEqual(metrics.usage!.left + 0.5);
          expect(metrics.deliverablesSupText, `${label}: sup text`).toBe(expectedSup);
          if (metrics.deliverablesSup) {
            expect(metrics.deliverablesSup.top, `${label}: sup not clipped above viewport`).toBeGreaterThanOrEqual(-0.5);
            expect(metrics.deliverablesSup.left, `${label}: sup stays inside trigger left`).toBeGreaterThanOrEqual(metrics.deliverables!.left - 0.5);
            expect(metrics.deliverablesSup.right, `${label}: sup stays inside trigger right`).toBeLessThanOrEqual(metrics.deliverables!.right + 0.5);
            expect(metrics.deliverablesSup.left, `${label}: sup does not overlap pins`).toBeGreaterThanOrEqual(metrics.pins!.right - 0.5);
            expect(metrics.deliverablesSup.right, `${label}: sup does not overlap usage`).toBeLessThanOrEqual(metrics.usage!.left + 0.5);
          }
          expect(metrics.usage!.right, `${label}: usage->tts`).toBeLessThanOrEqual(metrics.tts!.left + 0.5);
          expect(metrics.tts!.right, `${label}: tts->topActions`).toBeLessThanOrEqual(metrics.topActions!.left + 0.5);

          if (vp.taskCount > 0) {
            expect(metrics.taskStrip, label).not.toBeNull();
            expect(metrics.stripIsMobile, label).toBe(vp.mobile);
            expect(metrics.tts!.right, `${label}: tts->taskStrip`).toBeLessThanOrEqual(metrics.taskStrip!.left + 0.5);
            expect(metrics.taskStrip!.right, `${label}: taskStrip->topActions`).toBeLessThanOrEqual(metrics.topActions!.left + 0.5);
          }

          // Hit-test every titlebar and top-actions control
          expect(metrics.hits, label).toEqual({
            aa: true,
            themeBtn: true,
            branchBtn: true,
            pins: true,
            deliverables: true,
            usage: true,
            sync: true,
            agents: true,
            files: true,
          });

          // Verify clicking the theme toggle switches light <-> dark cleanly in Chromium
          await page.click('[data-testid="chat-theme-toggle-btn"]');
          expect(await page.evaluate((k) => [document.documentElement.dataset.theme, localStorage.getItem(k)], APP_THEME_STORAGE_KEY)).toEqual([
            APP_THEME_MODE.DARK,
            APP_THEME_MODE.DARK,
          ]);
          if (expectedSup) {
            const darkSup = await page.evaluate(() => {
              const sup = document.querySelector('[data-testid="deliverables-count-sup"]')?.getBoundingClientRect();
              const trig = document.querySelector('[data-testid="deliverables-trigger"]')?.getBoundingClientRect();
              return sup && trig ? { supLeft: sup.left, supRight: sup.right, trigLeft: trig.left, trigRight: trig.right } : null;
            });
            expect(darkSup, `${label}: dark sup`).not.toBeNull();
            expect(darkSup!.supLeft, `${label}: dark sup left`).toBeGreaterThanOrEqual(darkSup!.trigLeft - 0.5);
            expect(darkSup!.supRight, `${label}: dark sup right`).toBeLessThanOrEqual(darkSup!.trigRight + 0.5);
          }
          await page.click('[data-testid="chat-theme-toggle-btn"]');
          expect(await page.evaluate((k) => [document.documentElement.dataset.theme, localStorage.getItem(k)], APP_THEME_STORAGE_KEY)).toEqual([
            APP_THEME_MODE.LIGHT,
            APP_THEME_MODE.LIGHT,
          ]);
        } finally {
          await context.close();
        }
      };

      const viewports: Array<{ width: number; height: number; mobile: boolean; branch: string; taskCount: 0 | 2 | 3 | 4; deliverableCount?: number }> = [
        { width: 320, height: 844, mobile: true, branch: 'dev', taskCount: 0, deliverableCount: 0 },
        { width: 320, height: 844, mobile: true, branch: 'dev', taskCount: 2, deliverableCount: 1 },
        { width: 320, height: 844, mobile: true, branch: 'dev', taskCount: 3, deliverableCount: 99 },
        { width: 320, height: 844, mobile: true, branch: 'dev', taskCount: 4, deliverableCount: 100 },
        { width: 360, height: 844, mobile: true, branch: 'dev', taskCount: 4, deliverableCount: 9999 },
        { width: 375, height: 844, mobile: true, branch: 'feature/very-long-branch-name-overflow-check', taskCount: 3, deliverableCount: 99 },
        { width: 1024, height: 900, mobile: false, branch: 'dev', taskCount: 4, deliverableCount: 100 },
      ];

      for (const vp of viewports) {
        await runCase(vp);
      }

      // Verify Deliverables popover (.deliverables-panel) never gets occluded by mobile top navbar /
      // iOS safe-area chrome, stays within .chat-titlebar horizontal bounds on desktop/split panes,
      // and clamps height inside .chat-main so pagination stays visible in both dark and light themes.
      const sampleItems = Array.from({ length: 12 }, (_, idx) => ({
        id: `del_fixture_${idx + 1}`,
        title: `Deliverable Artifact ${idx + 1}`,
        summary: `Generated report output #${idx + 1}`,
        tags: ['report'],
        pinned: idx === 0,
        serverId: 'fixture-server',
        serverName: 'Fixture',
        projectDir: '/scoped-fixture-project',
        sessionName: 'fixture-window-0',
        sourceEventId: null,
        createdAt: 1700000000000 + idx * 1000,
        updatedAt: 1700000000000 + idx * 1000,
        items: [{
          id: `di_${idx + 1}`,
          kind: 'url',
          name: `artifact-${idx + 1}.html`,
          targetUrl: `https://example.com/artifact-${idx + 1}`,
        }],
      }));

      const panelCases: Array<{
        label: string;
        width: number;
        height: number;
        mobile: boolean;
        topChromePx: number;
        theme: 'dark' | 'light';
        zoom?: number;
        keyboardHeightPx?: number;
        sidebarWidthPx?: number;
        bottomDockPx?: number;
        itemCount?: number;
        checkInteractions?: boolean;
      }> = [
        { label: 'iphone-dark-107', width: 390, height: 844, mobile: true, topChromePx: 107, theme: 'dark' },
        { label: 'iphone-light-107', width: 390, height: 844, mobile: true, topChromePx: 107, theme: 'light', keyboardHeightPx: 310 },
        { label: 'iphone-light-107-zoom125', width: 390, height: 844, mobile: true, topChromePx: 107, theme: 'light', zoom: 1.25 },
        { label: 'iphone-dark-107-zoom95-kb', width: 390, height: 844, mobile: true, topChromePx: 107, theme: 'dark', zoom: 0.95, keyboardHeightPx: 310 },
        { label: 'short-mobile-dark-kb', width: 360, height: 557, mobile: true, topChromePx: 107, theme: 'dark', keyboardHeightPx: 310 },
        { label: 'subsession-offset-light', width: 390, height: 700, mobile: true, topChromePx: 160, theme: 'light' },
        { label: 'split-680-dark', width: 680, height: 700, mobile: false, topChromePx: 0, theme: 'dark' },
        { label: 'split-680-dark-zoom125', width: 680, height: 700, mobile: false, topChromePx: 0, theme: 'dark', zoom: 1.25 },
        { label: 'split-720-light', width: 720, height: 700, mobile: false, topChromePx: 0, theme: 'light' },
        {
          label: 'desktop-1280-dark',
          width: 1280,
          height: 800,
          mobile: false,
          topChromePx: 0,
          theme: 'dark',
          sidebarWidthPx: 240,
          bottomDockPx: 60,
          checkInteractions: true,
        },
        {
          label: 'desktop-1280-light-zoom120',
          width: 1280,
          height: 800,
          mobile: false,
          topChromePx: 0,
          theme: 'light',
          sidebarWidthPx: 240,
          zoom: 1.2,
        },
        {
          label: 'desktop-1440-dark-zoom085',
          width: 1440,
          height: 900,
          mobile: false,
          topChromePx: 0,
          theme: 'dark',
          sidebarWidthPx: 240,
          zoom: 0.85,
        },
        {
          label: 'desktop-1280-few-items',
          width: 1280,
          height: 800,
          mobile: false,
          topChromePx: 0,
          theme: 'dark',
          sidebarWidthPx: 240,
          itemCount: 1,
        },
      ];

      const nextBtnLabel = enLocale.deliverables.pageNext;
      const closeBtnLabel = enLocale.common.close;

      for (const tc of panelCases) {
        const context = await browser.newContext({
          viewport: { width: tc.width, height: tc.height },
          hasTouch: tc.mobile,
        });
        try {
          const page = await context.newPage();
          await page.route('https://imcodes.test/**', (route) =>
            route.fulfill({ contentType: 'text/html', body: htmlWithStyles }),
          );
          await page.goto('https://imcodes.test/');
          await page.addScriptTag({ content: bundleCode });
          const caseItems = tc.itemCount != null ? sampleItems.slice(0, tc.itemCount) : sampleItems;
          await page.evaluate((arg) => {
            localStorage.setItem(arg.storageKey, arg.theme);
            document.documentElement.dataset.theme = arg.theme;
            (window as any).__useRealDeliverablesI18n = true;
            (window as any).__fixtureDeliverableItems = arg.items;
            (window as any).__fixtureDeliverableCount = arg.totalCount;
            (window as any).__fixtureDeliverableTotalPages = arg.totalPages;

            // Install controllable visualViewport wrapper so dynamic keyboard resize tests are deterministic.
            let vvHeight = window.innerHeight;
            const vvListeners = new Map<string, Set<EventListener>>();
            const mockVv = {
              get height() { return vvHeight; },
              get width() { return window.innerWidth; },
              offsetTop: 0,
              offsetLeft: 0,
              pageTop: 0,
              pageLeft: 0,
              scale: 1,
              addEventListener(type: string, cb: EventListener) {
                if (!vvListeners.has(type)) vvListeners.set(type, new Set());
                vvListeners.get(type)!.add(cb);
              },
              removeEventListener(type: string, cb: EventListener) {
                vvListeners.get(type)?.delete(cb);
              },
              dispatchEvent(ev: Event) {
                for (const cb of vvListeners.get(ev.type) ?? []) cb(ev);
                return true;
              },
            };
            Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVv });
            (window as any).__setMockVvHeight = (nextH: number) => {
              vvHeight = nextH;
              mockVv.dispatchEvent(new Event('resize'));
            };

            const layout = document.getElementById('layout-root')!;
            const zoom = arg.zoom ?? 1;
            if (Math.abs(zoom - 1) > 0.001) {
              (document.documentElement.style as any).zoom = String(zoom);
              document.documentElement.style.setProperty('--imcodes-ui-zoom', String(zoom));
              layout.style.height = `${window.innerHeight / zoom}px`;
            }
            if (arg.sidebarWidthPx > 0) {
              const mountRoot = document.getElementById('mount-root')!;
              layout.style.flexDirection = 'row';
              const sidebar = document.createElement('aside');
              sidebar.id = 'simulated-sidebar';
              sidebar.style.cssText = `position:relative;z-index:20;flex:0 0 ${arg.sidebarWidthPx / zoom}px;width:${arg.sidebarWidthPx / zoom}px;background:#0f172a;`;
              layout.insertBefore(sidebar, mountRoot);
              mountRoot.style.minWidth = '0';
            }
            if (arg.bottomDockPx > 0) {
              const mountRoot = document.getElementById('mount-root')!;
              const dock = document.createElement('div');
              dock.id = 'simulated-bottom-dock';
              dock.style.cssText = `position:relative;z-index:15;flex:0 0 ${arg.bottomDockPx / zoom}px;height:${arg.bottomDockPx / zoom}px;background:#111827;`;
              mountRoot.appendChild(dock);
            }
            if (arg.topChromePx > 0) {
              const chrome = document.createElement('div');
              chrome.id = 'simulated-top-chrome';
              chrome.style.cssText = `position:fixed;top:0;left:0;right:0;height:${arg.topChromePx / zoom}px;z-index:100;background:rgba(15,23,42,0.95);`;
              document.body.appendChild(chrome);
              layout.style.paddingTop = `${arg.topChromePx / zoom}px`;
              layout.style.boxSizing = 'border-box';
            }
            (window as any).__mountTitlebarTest({
              mobile: arg.mobile,
              branch: 'dev',
              events: [{ eventId: 'm1', type: 'assistant.text', ts: 1700000000000, payload: { text: 'hello' } }],
            });
            if (arg.bottomDockPx > 0) {
              const mountRoot = document.getElementById('mount-root')!;
              const dock = document.getElementById('simulated-bottom-dock');
              if (dock) mountRoot.appendChild(dock);
            }
          }, {
            storageKey: APP_THEME_STORAGE_KEY,
            theme: tc.theme === 'light' ? APP_THEME_MODE.LIGHT : APP_THEME_MODE.DARK,
            items: caseItems,
            totalCount: tc.itemCount != null ? tc.itemCount : 32,
            totalPages: tc.itemCount != null ? 1 : 2,
            topChromePx: tc.topChromePx,
            zoom: tc.zoom,
            sidebarWidthPx: tc.sidebarWidthPx ?? 0,
            bottomDockPx: tc.bottomDockPx ?? 0,
          });

          const expectedSup = tc.itemCount != null ? String(tc.itemCount) : '32';
          await page.waitForSelector('[data-testid="deliverables-trigger"]', { timeout: 5_000 });
          await page.waitForFunction(
            (supText) => document.querySelector('[data-testid="deliverables-count-sup"]')?.textContent === supText,
            expectedSup,
            { timeout: 5_000 },
          );
          await page.click('[data-testid="deliverables-trigger"]');
          await page.waitForSelector('[data-testid="deliverables-panel"]', { timeout: 5_000 });
          await page.waitForSelector('[data-testid="deliverables-card"]', { timeout: 5_000 });
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

          const measure = (nextLabel: string, closeLabel: string) => page.evaluate(({ nextLabel: nl, closeLabel: cl }) => {
            const titlebar = document.querySelector('.chat-titlebar')!;
            const chatMain = document.querySelector('.chat-main')!;
            const panel = document.querySelector('[data-testid="deliverables-panel"]') as HTMLElement;
            const trigger = document.querySelector('[data-testid="deliverables-trigger"]')!;
            const sup = document.querySelector('[data-testid="deliverables-count-sup"]');
            const closeBtn = panel.querySelector(`.deliverables-panel-head button[aria-label="${cl}"]`) as HTMLElement | null;
            const tabBtn = panel.querySelector('.deliverables-tabs button') as HTMLElement | null;
            const pagination = panel.querySelector('[data-testid="deliverables-pagination"]') as HTMLElement | null;
            const nextBtn = pagination
              ? [...pagination.querySelectorAll('button')].find((b) => b.textContent?.trim() === nl) ?? null
              : null;
            const topActionBtn = document.querySelector('.chat-top-actions button') as HTMLElement | null;

            const hitInside = (el: Element | null) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return false;
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return Boolean(hit && (el === hit || el.contains(hit)));
            };
            const rectOf = (el: Element | null) => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
            };
            return {
              position: getComputedStyle(panel).position,
              zIndex: getComputedStyle(panel).zIndex,
              isDesktopPortal: panel.classList.contains('is-desktop-portal'),
              parentTag: panel.parentElement?.tagName ?? null,
              isCompact: panel.classList.contains('is-compact'),
              titlebar: rectOf(titlebar),
              chatMain: rectOf(chatMain),
              panel: rectOf(panel),
              trigger: rectOf(trigger),
              sup: rectOf(sup),
              pagination: rectOf(pagination),
              nextBtn: rectOf(nextBtn),
              nextDisabled: nextBtn ? (nextBtn as HTMLButtonElement).disabled : true,
              hits: {
                closeBtn: hitInside(closeBtn),
                tabBtn: hitInside(tabBtn),
                nextBtn: hitInside(nextBtn),
                topActionBtn: hitInside(topActionBtn),
              },
            };
          }, { nextLabel, closeLabel });

          const report = await measure(nextBtnLabel, closeBtnLabel);
          const zoom = tc.zoom ?? 1;
          expect(report.panel, tc.label).not.toBeNull();
          expect(report.titlebar, tc.label).not.toBeNull();
          expect(report.chatMain, tc.label).not.toBeNull();
          expect(report.pagination, tc.label).not.toBeNull();
          expect(report.nextBtn, `${tc.label}: nextBtn`).not.toBeNull();
          if (tc.itemCount == null) {
            expect(report.nextDisabled, `${tc.label}: nextBtn enabled`).toBe(false);
          }

          expect(report.panel!.top, `${tc.label}: top below titlebar`).toBeGreaterThanOrEqual(report.titlebar!.bottom - 0.5);
          expect(report.panel!.left, `${tc.label}: left inside viewport`).toBeGreaterThanOrEqual(0);
          expect(report.panel!.right, `${tc.label}: right inside viewport`).toBeLessThanOrEqual(tc.width + 0.5);
          expect(report.pagination!.bottom, `${tc.label}: pagination inside panel`).toBeLessThanOrEqual(report.panel!.bottom + 0.5);
          expect(report.nextBtn!.bottom, `${tc.label}: nextBtn inside panel`).toBeLessThanOrEqual(report.panel!.bottom + 0.5);

          if (tc.mobile) {
            expect(report.position, `${tc.label}: position`).toBe('absolute');
            expect(report.isDesktopPortal, `${tc.label}: not desktop portal`).toBe(false);
            expect(report.panel!.left, `${tc.label}: left inside titlebar`).toBeGreaterThanOrEqual(report.titlebar!.left - 0.5);
            expect(report.panel!.right, `${tc.label}: right inside titlebar`).toBeLessThanOrEqual(report.titlebar!.right + 0.5);
            expect(report.panel!.bottom, `${tc.label}: bottom inside chatMain`).toBeLessThanOrEqual(report.chatMain!.bottom + 0.5);
            expect(report.pagination!.bottom, `${tc.label}: pagination inside chatMain`).toBeLessThanOrEqual(report.chatMain!.bottom + 0.5);
          } else {
            expect(report.position, `${tc.label}: desktop portal position`).toBe('fixed');
            expect(report.isDesktopPortal, `${tc.label}: isDesktopPortal class`).toBe(true);
            expect(report.parentTag, `${tc.label}: portaled to body`).toBe('BODY');
            expect(Number(report.zIndex), `${tc.label}: zIndex below modals`).toBe(250);
            expect(report.panel!.left, `${tc.label}: left inside chatMain (no sidebar clipping)`).toBeGreaterThanOrEqual(report.chatMain!.left - 0.5);
            expect(report.panel!.right, `${tc.label}: right inside chatMain`).toBeLessThanOrEqual(report.chatMain!.right + 0.5);
            const expectedMaxWidth = 720 * zoom;
            const expectedWidth = Math.min(expectedMaxWidth, report.chatMain!.width - 16 * zoom);
            expect(report.panel!.width, `${tc.label}: capped at 720px (layout)`).toBeLessThanOrEqual(expectedMaxWidth + 0.5);
            expect(report.panel!.width, `${tc.label}: fills min(720, chatMain width)`).toBeGreaterThanOrEqual(expectedWidth - 2);
            if (tc.width >= 1280) {
              // Left-aligned near chatMain left gutter, never stretching across entire wide screen
              expect(report.panel!.left, `${tc.label}: left-aligned to chatMain`).toBeLessThanOrEqual(report.chatMain!.left + 12 * zoom);
            }
            if ((tc.itemCount ?? 12) >= 12) {
              expect(report.panel!.bottom, `${tc.label}: reaches viewport bottom`).toBeGreaterThanOrEqual(tc.height - 24 * zoom);
              expect(report.panel!.bottom, `${tc.label}: leaves bottom gutter`).toBeLessThanOrEqual(tc.height - 4);
              if ((tc.bottomDockPx ?? 0) > 0) {
                expect(report.panel!.bottom, `${tc.label}: extends past chatMain bottom`).toBeGreaterThan(report.chatMain!.bottom + 10);
              }
            } else {
              // Few items stay compact rather than stretching to an empty full-height box
              expect(report.panel!.height, `${tc.label}: compact height for few items`).toBeLessThan(tc.height * 0.65);
            }
          }

          if (report.sup && report.trigger) {
            expect(report.sup.left, `${tc.label}: sup left`).toBeGreaterThanOrEqual(report.trigger.left - 0.5);
            expect(report.sup.right, `${tc.label}: sup right`).toBeLessThanOrEqual(report.trigger.right + 0.5);
          }
          expect(report.hits, `${tc.label}: hit tests`).toEqual({
            closeBtn: true,
            tabBtn: true,
            nextBtn: true,
            topActionBtn: true,
          });

          if (tc.checkInteractions) {
            // Clicking inside portaled panel keeps it open
            await page.click('[data-testid="deliverables-panel"] .deliverables-tabs button');
            await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
            expect(await page.locator('[data-testid="deliverables-panel"]').count(), `${tc.label}: stays open on inner click`).toBe(1);

            // Pressing Escape closes the panel
            await page.keyboard.press('Escape');
            await page.waitForSelector('[data-testid="deliverables-panel"]', { state: 'detached', timeout: 5_000 });

            // Reopen and click outside (simulated sidebar) closes it
            await page.click('[data-testid="deliverables-trigger"]');
            await page.waitForSelector('[data-testid="deliverables-panel"]', { timeout: 5_000 });
            await page.click('#simulated-sidebar');
            await page.waitForSelector('[data-testid="deliverables-panel"]', { state: 'detached', timeout: 5_000 });
          }

          if (tc.keyboardHeightPx !== undefined) {
            await page.evaluate((kbH) => (window as any).__setMockVvHeight(kbH), tc.keyboardHeightPx);
            await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
            const kbReport = await measure(nextBtnLabel, closeBtnLabel);
            expect(kbReport.isCompact, `${tc.label} kb: compact mode enabled`).toBe(true);
            expect(kbReport.panel!.bottom, `${tc.label} kb: panel bottom <= vv`).toBeLessThanOrEqual(tc.keyboardHeightPx + 0.5);
            expect(kbReport.pagination!.bottom, `${tc.label} kb: pagination inside panel`).toBeLessThanOrEqual(kbReport.panel!.bottom + 0.5);
            expect(kbReport.nextBtn!.bottom, `${tc.label} kb: nextBtn inside panel`).toBeLessThanOrEqual(kbReport.panel!.bottom + 0.5);
            expect(kbReport.hits, `${tc.label} kb: hit tests`).toEqual({
              closeBtn: true,
              tabBtn: true,
              nextBtn: true,
              topActionBtn: true,
            });

            // Closing keyboard restores normal (non-compact) mode cleanly
            await page.evaluate(() => (window as any).__setMockVvHeight(window.innerHeight));
            await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
            const restoredReport = await measure(nextBtnLabel, closeBtnLabel);
            expect(restoredReport.isCompact, `${tc.label} kb restore: exits compact mode`).toBe(false);
            expect(restoredReport.pagination!.bottom, `${tc.label} kb restore: pagination inside panel`).toBeLessThanOrEqual(restoredReport.panel!.bottom + 0.5);
          }
        } finally {
          await context.close();
        }
      }
      // Bidirectional 640px breakpoint transition preserves search filter, focus, selection,
      // and visible scroll item (in zoom-independent layout units) across desktop-portal <->
      // mobile-inline <-> compact scroll containers at 100%, 120%, and 85% UI zoom.
      for (const zoom of [1, 1.2, 0.85]) {
        const label = `zoom-${Math.round(zoom * 100)}`;
        const compactHeight = Math.floor(290 * zoom);
        const context = await browser.newContext({ viewport: { width: 720, height: 620 } });
        try {
          const page = await context.newPage();
          await page.route('https://imcodes.test/**', (route) =>
            route.fulfill({ contentType: 'text/html', body: htmlWithStyles }),
          );
          await page.goto('https://imcodes.test/');
          await page.addScriptTag({ content: bundleCode });
          await page.evaluate((arg) => {
            localStorage.setItem(arg.storageKey, arg.theme);
            document.documentElement.dataset.theme = arg.theme;
            (window as any).__useRealDeliverablesI18n = true;
            (window as any).__fixtureDeliverableItems = arg.items;
            (window as any).__fixtureDeliverableCount = arg.items.length;
            (window as any).__fixtureDeliverableTotalPages = 1;
            const layout = document.getElementById('layout-root')!;
            const z = arg.zoom;
            if (Math.abs(z - 1) > 0.001) {
              (document.documentElement.style as any).zoom = String(z);
              document.documentElement.style.setProperty('--imcodes-ui-zoom', String(z));
              const syncLayoutH = () => {
                layout.style.height = `${window.innerHeight / z}px`;
              };
              syncLayoutH();
              window.addEventListener('resize', syncLayoutH);
            }
            (window as any).__mountTitlebarTest({
              mobile: false,
              branch: 'dev',
              events: [{ eventId: 'm1', type: 'assistant.text', ts: 1700000000000, payload: { text: 'hello' } }],
            });
          }, {
            storageKey: APP_THEME_STORAGE_KEY,
            theme: APP_THEME_MODE.DARK,
            items: sampleItems,
            zoom,
          });

          await page.waitForSelector('[data-testid="deliverables-trigger"]', { timeout: 5_000 });
          await page.click('[data-testid="deliverables-trigger"]');
          await page.waitForSelector('[data-testid="deliverables-panel"]', { timeout: 5_000 });
          await page.waitForSelector('[data-testid="deliverables-card"]', { timeout: 5_000 });

          const searchSel = '[data-testid="deliverables-panel"] .deliverables-filters input[type="search"]';
          await page.click(searchSel);
          await page.fill(searchSel, 'report');
          await page.evaluate((sel) => {
            const input = document.querySelector(sel) as HTMLInputElement;
            input.focus();
            input.setSelectionRange(2, 5);
            const list = document.querySelector('[data-testid="deliverables-panel"] .deliverables-list') as HTMLElement;
            list.scrollTop = 500;
          }, searchSel);
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

          const readState = (z: number) => page.evaluate((scale) => {
            const panel = document.querySelector('[data-testid="deliverables-panel"]') as HTMLElement | null;
            if (!panel) return null;
            const input = panel.querySelector('.deliverables-filters input[type="search"]') as HTMLInputElement;
            const list = panel.querySelector('.deliverables-list') as HTMLElement;
            const scrollBody = panel.querySelector('.deliverables-scroll-body') as HTMLElement;
            const compact = panel.classList.contains('is-compact');
            const activeScrollEl = compact ? scrollBody : list;
            const containerRect = activeScrollEl.getBoundingClientRect();
            const ratio = activeScrollEl.offsetHeight > 0 && containerRect.height > 0
              ? containerRect.height / activeScrollEl.offsetHeight
              : scale;
            let topVisibleId: string | null = null;
            let topVisibleOffsetLayout: number | null = null;
            for (const card of activeScrollEl.querySelectorAll('[data-deliverable-id]')) {
              const r = card.getBoundingClientRect();
              if (r.height > 0 && (r.bottom - containerRect.top) / ratio > 1) {
                topVisibleId = card.getAttribute('data-deliverable-id');
                topVisibleOffsetLayout = (r.top - containerRect.top) / ratio;
                break;
              }
            }
            return {
              isDesktopPortal: panel.classList.contains('is-desktop-portal'),
              position: getComputedStyle(panel).position,
              isCompact: compact,
              query: input.value,
              searchFocused: document.activeElement === input,
              selectionStart: input.selectionStart,
              selectionEnd: input.selectionEnd,
              listScrollTop: list.scrollTop,
              bodyScrollTop: scrollBody.scrollTop,
              topVisibleId,
              topVisibleOffsetLayout,
            };
          }, z);

          const before = await readState(zoom);
          expect(before, `${label} before`).not.toBeNull();
          expect(before!.isDesktopPortal, `${label} before portal`).toBe(true);
          expect(before!.isCompact, `${label} before normal`).toBe(false);
          expect(before!.query, `${label} before query`).toBe('report');
          expect(before!.searchFocused, `${label} before focus`).toBe(true);
          expect(before!.selectionStart, `${label} before selStart`).toBe(2);
          expect(before!.selectionEnd, `${label} before selEnd`).toBe(5);
          expect(before!.listScrollTop, `${label} before scroll`).toBeGreaterThanOrEqual(450);
          expect(before!.topVisibleId, `${label} before anchor`).not.toBeNull();
          expect(before!.topVisibleOffsetLayout, `${label} before offset`).not.toBeNull();

          // Desktop portal (720x620) -> mobile inline (620x620)
          await page.setViewportSize({ width: 620, height: 620 });
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          const afterMobile = await readState(zoom);
          expect(afterMobile, `${label} mobile`).not.toBeNull();
          expect(afterMobile!.isDesktopPortal, `${label} mobile inline`).toBe(false);
          expect(afterMobile!.position, `${label} mobile pos`).toBe('absolute');
          expect(afterMobile!.query, `${label} mobile query`).toBe('report');
          expect(afterMobile!.searchFocused, `${label} mobile focus`).toBe(true);
          expect(afterMobile!.selectionStart, `${label} mobile selStart`).toBe(2);
          expect(afterMobile!.selectionEnd, `${label} mobile selEnd`).toBe(5);
          expect(afterMobile!.topVisibleId, `${label} mobile anchor`).toBe(before!.topVisibleId);
          expect(Math.abs(afterMobile!.topVisibleOffsetLayout! - before!.topVisibleOffsetLayout!), `${label} mobile offset`).toBeLessThanOrEqual(2);
          expect(Math.abs(afterMobile!.listScrollTop - before!.listScrollTop), `${label} mobile scrollTop`).toBeLessThanOrEqual(2);

          // Mobile inline normal (620x620) -> mobile inline compact (620xcompactHeight, scroll container swaps to .deliverables-scroll-body)
          await page.setViewportSize({ width: 620, height: compactHeight });
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          const afterCompact = await readState(zoom);
          expect(afterCompact, `${label} compact`).not.toBeNull();
          expect(afterCompact!.isCompact, `${label} is compact`).toBe(true);
          expect(afterCompact!.query, `${label} compact query`).toBe('report');
          expect(afterCompact!.searchFocused, `${label} compact focus`).toBe(true);
          expect(afterCompact!.bodyScrollTop, `${label} compact scroll`).toBeGreaterThan(0);
          expect(afterCompact!.topVisibleId, `${label} compact anchor`).toBe(before!.topVisibleId);
          expect(Math.abs(afterCompact!.topVisibleOffsetLayout! - before!.topVisibleOffsetLayout!), `${label} compact offset`).toBeLessThanOrEqual(2);

          // Mobile compact (620xcompactHeight) -> desktop portal normal (720x620)
          await page.setViewportSize({ width: 720, height: 620 });
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          const afterDesktop = await readState(zoom);
          expect(afterDesktop, `${label} restored desktop`).not.toBeNull();
          expect(afterDesktop!.isDesktopPortal, `${label} restored portal`).toBe(true);
          expect(afterDesktop!.position, `${label} restored pos`).toBe('fixed');
          expect(afterDesktop!.isCompact, `${label} restored normal`).toBe(false);
          expect(afterDesktop!.query, `${label} restored query`).toBe('report');
          expect(afterDesktop!.searchFocused, `${label} restored focus`).toBe(true);
          expect(afterDesktop!.selectionStart, `${label} restored selStart`).toBe(2);
          expect(afterDesktop!.selectionEnd, `${label} restored selEnd`).toBe(5);
          expect(afterDesktop!.topVisibleId, `${label} restored anchor`).toBe(before!.topVisibleId);
          expect(Math.abs(afterDesktop!.topVisibleOffsetLayout! - before!.topVisibleOffsetLayout!), `${label} restored offset`).toBeLessThanOrEqual(2);
          expect(Math.abs(afterDesktop!.listScrollTop - before!.listScrollTop), `${label} restored scrollTop`).toBeLessThanOrEqual(2);

          // Closing via Escape cleanly removes panel
          await page.keyboard.press('Escape');
          await page.waitForSelector('[data-testid="deliverables-panel"]', { state: 'detached', timeout: 5_000 });
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  });
});
