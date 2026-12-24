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
  it('keeps Aa, icon theme toggle, branch chip/icon, pins, usage, TTS, top actions, and collapsed task strip non-overlapping across 320px-1024px', { timeout: 60_000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webRoot = resolve(here, '..');
    const sharedDir = resolve(webRoot, '../shared');

    const stylesCss = readFileSync(resolve(webRoot, 'src/styles.css'), 'utf8');
    const lightCss = readFileSync(resolve(webRoot, 'src/styles-light.css'), 'utf8');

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
              const total = Number(window.__fixtureDeliverableCount ?? 0);
              return new Response(JSON.stringify({
                items: [],
                total,
                page: 1,
                pageSize: 20,
                totalPages: Math.max(1, Math.ceil(total / 20)),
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
                export const initReactI18next = { type: '3rdParty', init: () => {} };
                export function useTranslation() {
                  return {
                    t: (k, o) => typeof o === 'string' ? o : (o?.defaultValue ?? k),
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
    } finally {
      await browser.close();
    }
  });
});
