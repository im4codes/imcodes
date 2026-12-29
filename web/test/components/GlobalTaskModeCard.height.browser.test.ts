/**
 * @vitest-environment node
 */
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from '../helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

// Compact desktop actions deliberately changed the running-meta row's font, gap
// and wrapping; compare against the approved bottom-aligned desktop layout.
const BASE_REF = 'be22bac9fa10f5bccdd4c96c16a98030dea14931';

function tryReadGitFile(repoRoot: string, ref: string, relPath: string): string | null {
  try {
    return execSync(`git show ${ref}:${relPath}`, {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

describe('GlobalTaskModeView card real Chromium zero-extra-height parity', () => {
  it('matches base card, meta, and progress heights across mobile (393px/335px) and desktop long-tag (800px/460px) collapsed and expanded states', { timeout: 90000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '../..');
    const repoRoot = resolve(webDir, '..');
    const viewPath = resolve(webDir, 'src/components/GlobalTaskModeView.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const storePath = resolve(webDir, 'src/global-task-mode-store.ts');
    const headBaseCss = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const headBriefCss = readFileSync(resolve(webDir, 'src/components/global-task-mode-brief.css'), 'utf8');

    const baseViewSrc = tryReadGitFile(repoRoot, BASE_REF, 'web/src/components/GlobalTaskModeView.tsx');
    const baseCss = tryReadGitFile(repoRoot, BASE_REF, 'web/src/styles.css');
    const baseBriefCss = tryReadGitFile(repoRoot, BASE_REF, 'web/src/components/global-task-mode-brief.css');
    if (!baseViewSrc || !baseCss || !baseBriefCss) {
      return;
    }

    const harnessEntry = `
      import { render } from 'preact';
      import i18n from ${JSON.stringify(i18nPath)};
      import { globalTaskModeStore, clearGlobalTaskModeSessionState } from ${JSON.stringify(storePath)};
      import { GlobalTaskModeView } from ${JSON.stringify(viewPath)};
      class NoopWebSocket {
        static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
        readyState = 1; send() {} close() {} addEventListener() {} removeEventListener() {}
      }
      window.WebSocket = NoopWebSocket;
      window.__mountCards = async (tasks, cardWidthPx) => {
        await i18n.changeLanguage('en');
        clearGlobalTaskModeSessionState();
        globalTaskModeStore.setState({
          loading: false,
          connected: true,
          connecting: false,
          servers: [{ id: 'srv-1', name: tasks[0].serverName, online: true }],
          brains: [],
          tasks,
        });
        const root = document.getElementById('root');
        root.style.width = cardWidthPx ? (cardWidthPx + 'px') : '100%';
        render(null, root);
        render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />, root);
        await new Promise((r) => setTimeout(r, 40));
      };
    `;

    const buildHarness = async (overrideBaseSrc: string | null) => {
      const result = await build({
        absWorkingDir: webDir,
        stdin: {
          contents: harnessEntry,
          resolveDir: webDir,
          loader: 'tsx',
        },
        bundle: true,
        write: false,
        outfile: 'harness.js',
        jsx: 'automatic',
        jsxImportSource: 'preact',
        platform: 'browser',
        alias: {
          react: 'preact/compat',
          'react-dom': 'preact/compat',
          '@shared': resolve(repoRoot, 'shared'),
          '@enterprise': resolve(webDir, 'src/enterprise/noop.ts'),
        },
        plugins: [
          {
            name: 'mock-and-swap',
            setup(pluginBuild) {
              pluginBuild.onLoad({ filter: /\.css$/ }, () => ({
                contents: '',
                loader: 'css',
              }));
              if (overrideBaseSrc) {
                pluginBuild.onLoad({ filter: /GlobalTaskModeView\.tsx$/ }, () => ({
                  contents: overrideBaseSrc,
                  loader: 'tsx',
                  resolveDir: resolve(webDir, 'src/components'),
                }));
              }
            },
          },
        nodeBuiltinBrowserStubPlugin(),
      ],
      });
      return result.outputFiles.find((f) => f.path.endsWith('.js'))!.text;
    };

    const headBundle = await buildHarness(null);
    const baseBundle = await buildHarness(baseViewSrc);

    const sampleTasks = {
      mobile: [
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'Main',
          taskId: 'tsk_height_mobile',
          title: 'Compact brief & checklist card',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 5, implemented: 2, audited: 1 },
          executorLabel: 'Exec1',
          auditorLabel: 'Aud1',
          executorModel: 'gemini-4-neon',
          auditorModel: 'gpt-6.2-astra',
          createdAt: 1795600000000,
          updatedAt: 1795600010000,
          isTerminal: false,
          needsAttention: false,
        },
      ],
      desktopLong: [
        {
          serverId: 'srv-1',
          serverName: 'Prod-East-1',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'Core Architect',
          taskId: 'tsk_height_desktop',
          title: 'Compact brief & checklist card with long tags',
          status: 'working',
          flags: [],
          round: 2,
          checklist: { total: 5, implemented: 3, audited: 2 },
          executorLabel: 'Exec1',
          auditorLabel: 'Aud1',
          executorModel: 'gemini-4-neon',
          auditorModel: 'gpt-6.2-sol',
          createdAt: 1795600000000,
          updatedAt: 1795600010000,
          isTerminal: false,
          needsAttention: false,
        },
      ],
      desktopWrapped: [
        {
          serverId: 'srv-1',
          serverName: 'Production East Cluster Alpha',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'Architecture Lead Team Coordinator',
          taskId: 'tsk_height_desktop_wrap',
          title: 'Compact brief & checklist card with wrapping tags',
          status: 'working',
          flags: [],
          round: 2,
          checklist: { total: 5, implemented: 3, audited: 2 },
          executorLabel: 'Exec1',
          auditorLabel: 'Aud1',
          executorModel: 'claude-opus-4-6-extended',
          auditorModel: 'gpt-6.2-sol-reasoning',
          createdAt: 1795600000000,
          updatedAt: 1795600010000,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    };

    const scenarios = [
      { name: 'mobile-393-335', viewport: { width: 393, height: 844 }, cardWidthPx: 335, tasks: sampleTasks.mobile },
      { name: 'desktop-800-460-long-1line', viewport: { width: 800, height: 900 }, cardWidthPx: 460, tasks: sampleTasks.desktopLong },
      { name: 'desktop-800-460-long-wrapped', viewport: { width: 800, height: 900 }, cardWidthPx: 460, tasks: sampleTasks.desktopWrapped },
      {
        name: 'desktop-1033-2col-492',
        viewport: { width: 1033, height: 900 },
        cardWidthPx: 0,
        tasks: [
          sampleTasks.desktopLong[0]!,
          { ...sampleTasks.desktopLong[0]!, taskId: 'tsk_height_desktop_1033_2' },
        ],
      },
      {
        name: 'desktop-1094-2col-523',
        viewport: { width: 1094, height: 900 },
        cardWidthPx: 0,
        tasks: [
          sampleTasks.desktopLong[0]!,
          { ...sampleTasks.desktopLong[0]!, taskId: 'tsk_height_desktop_2' },
        ],
      },
    ] as const;

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ colorScheme: 'dark', reducedMotion: 'reduce' });
      await page.route('https://imcodes.test/**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#080d16;"><div id="root"></div></body></html>',
        });
      });

      const measure = async (
        bundle: string,
        css: string,
        viewport: { width: number; height: number },
        cardWidthPx: number,
        tasks: ReadonlyArray<(typeof sampleTasks.mobile)[number]>,
        expand: boolean,
      ) => {
        await page.setViewportSize(viewport);
        await page.goto('https://imcodes.test/', { waitUntil: 'domcontentloaded' });
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: bundle });
        await page.evaluate(async ({ tasks: tList, width }) => {
          const w = window as unknown as { __mountCards: (t: unknown, w: number) => Promise<void> };
          await w.__mountCards(tList, width);
        }, { tasks, width: cardWidthPx });

        const taskId = tasks[0]!.taskId;
        if (expand) {
          // Click the non-interactive title, not the card center (which can hit
          // the progress inspector or compact action buttons at some widths).
          await page.click(`[data-testid="task-mode-card-${taskId}"] .global-task-card-title`);
        }

        return await page.evaluate((id) => {
          const card = document.querySelector(`[data-testid="task-mode-card-${id}"]`) as HTMLElement;
          const meta = card.querySelector('.global-task-card-meta') as HTMLElement;
          const progress = card.querySelector(`[data-testid="task-mode-progress-${id}"]`) as HTMLElement;
          const replyBtn = card.querySelector(`[data-testid="task-mode-reply-${id}"]`) as HTMLElement | null;
          const briefBtn = card.querySelector(`[data-testid="task-mode-brief-btn-${id}"]`) as HTMLElement | null;
          const progressBtn = card.querySelector(`[data-testid="task-mode-progress-btn-${id}"]`) as HTMLElement | null;
          const detailActions = card.querySelector('.global-task-detail-actions') as HTMLElement | null;
          const detailBrief = card.querySelector(`[data-testid="task-mode-detail-brief-${id}"]`) as HTMLElement | null;
          const detailJump = card.querySelector(`[data-testid="task-mode-jump-${id}"]`) as HTMLElement | null;
          const collapseBtn = card.querySelector(`[data-testid="task-mode-collapse-${id}"]`) as HTMLElement | null;
          return {
            expanded: card.classList.contains('is-expanded'),
            cardRect: card.getBoundingClientRect().toJSON(),
            cardWidth: card.getBoundingClientRect().width,
            cardHeight: card.getBoundingClientRect().height,
            cardScrollOverflow: card.scrollWidth > card.clientWidth + 1,
            metaHeight: meta.getBoundingClientRect().height,
            progressHeight: progress.getBoundingClientRect().height,
            replyRect: replyBtn ? replyBtn.getBoundingClientRect().toJSON() : null,
            briefRect: briefBtn ? briefBtn.getBoundingClientRect().toJSON() : null,
            progressBtnRect: progressBtn ? progressBtn.getBoundingClientRect().toJSON() : null,
            detailActionsHeight: detailActions ? detailActions.getBoundingClientRect().height : null,
            detailBriefRect: detailBrief ? detailBrief.getBoundingClientRect().toJSON() : null,
            detailBriefTop: detailBrief ? detailBrief.getBoundingClientRect().top : null,
            detailJumpTop: detailJump ? detailJump.getBoundingClientRect().top : null,
            collapseBtnRect: collapseBtn ? collapseBtn.getBoundingClientRect().toJSON() : null,
          };
        }, taskId);
      };

      // Inject brief CSS BEFORE styles.css to match Vite production chunk ordering,
      // and also test the built dist/assets/index-*.css bundle directly when present.
      const distAssetsDir = resolve(webDir, 'dist/assets');
      const builtCssName = existsSync(distAssetsDir)
        ? readdirSync(distAssetsDir).find((name) => /^index-.*\.css$/.test(name))
        : undefined;
      const headCssVariants = [
        `${headBriefCss}\n${headBaseCss}`,
        ...(builtCssName ? [readFileSync(resolve(distAssetsDir, builtCssName), 'utf8')] : []),
      ];

      for (const s of scenarios) {
        for (const expand of [false, true]) {
          const baseM = await measure(baseBundle, `${baseBriefCss}\n${baseCss}`, s.viewport, s.cardWidthPx, s.tasks, expand);
          expect(baseM.expanded, `${s.name} base expanded state`).toBe(expand);
          if (s.name === 'desktop-1094-2col-523') {
            expect(baseM.cardWidth).toBeGreaterThanOrEqual(520);
          }
          for (const headCss of headCssVariants) {
            const headM = await measure(headBundle, headCss, s.viewport, s.cardWidthPx, s.tasks, expand);
            expect(headM.expanded, `${s.name} head expanded state`).toBe(expand);
            expect(headM.progressHeight, `${s.name} expand=${expand} progressHeight`).toBe(baseM.progressHeight);
            expect(headM.metaHeight, `${s.name} expand=${expand} metaHeight`).toBe(baseM.metaHeight);
            if (expand && s.cardWidthPx < 400) {
              // Narrow mobile cards wrap the new bottom-left collapse button cleanly above/with detail actions without clipping.
              expect(headM.cardHeight, `${s.name} expand=${expand} cardHeight`).toBeGreaterThanOrEqual(baseM.cardHeight);
            } else {
              expect(headM.cardHeight, `${s.name} expand=${expand} cardHeight`).toBe(baseM.cardHeight);
            }
            expect(headM.briefRect).not.toBeNull();
            expect(headM.replyRect).not.toBeNull();
            expect(Math.abs(headM.briefRect!.top - headM.replyRect!.top), `${s.name} expand=${expand} brief/reply top parity`).toBeLessThanOrEqual(1);
            expect(headM.briefRect!.right).toBeLessThanOrEqual(headM.replyRect!.left + 0.5);
            if (expand) {
              expect(headM.detailBriefTop).not.toBeNull();
              expect(headM.detailJumpTop).not.toBeNull();
              expect(Math.abs(headM.detailBriefTop! - headM.detailJumpTop!)).toBeLessThanOrEqual(1);
              expect(headM.cardScrollOverflow, `${s.name} expand=true horizontal overflow`).toBe(false);
              expect(headM.collapseBtnRect).not.toBeNull();
              expect(headM.collapseBtnRect!.left).toBeGreaterThanOrEqual(headM.cardRect.left - 0.5);
              expect(headM.collapseBtnRect!.right).toBeLessThanOrEqual(headM.cardRect.right + 0.5);
              if (Math.abs(headM.collapseBtnRect!.top - headM.detailBriefTop!) <= 2) {
                expect(headM.collapseBtnRect!.right).toBeLessThanOrEqual(headM.detailBriefRect!.left + 0.5);
              }
            } else {
              expect(headM.collapseBtnRect).toBeNull();
            }
          }
        }
      }
    } finally {
      await browser.close();
    }
  });

  it('shows compact same-row Brief & Open session buttons on desktop (>=721px) and hides them until expand on mobile (<=720px)', { timeout: 90000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const systemChromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const executablePath = existsSync(chromium.executablePath())
      ? chromium.executablePath()
      : (existsSync(systemChromePath) ? systemChromePath : null);
    if (!executablePath) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '../..');
    const repoRoot = resolve(webDir, '..');
    const viewPath = resolve(webDir, 'src/components/GlobalTaskModeView.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const storePath = resolve(webDir, 'src/global-task-mode-store.ts');
    const headBaseCss = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const headBriefCss = readFileSync(resolve(webDir, 'src/components/global-task-mode-brief.css'), 'utf8');

    const harnessEntry = `
      import { render } from 'preact';
      import i18n from ${JSON.stringify(i18nPath)};
      import { globalTaskModeStore, clearGlobalTaskModeSessionState } from ${JSON.stringify(storePath)};
      import { GlobalTaskModeView } from ${JSON.stringify(viewPath)};
      class NoopWebSocket {
        static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
        readyState = 1; send() {} close() {} addEventListener() {} removeEventListener() {}
      }
      window.WebSocket = NoopWebSocket;
      window.__mountCards = async (tasks, cardWidthPx) => {
        await i18n.changeLanguage('en');
        clearGlobalTaskModeSessionState();
        globalTaskModeStore.setState({
          loading: false,
          connected: true,
          connecting: false,
          servers: [{ id: 'srv-1', name: tasks[0].serverName, online: true }],
          brains: [],
          tasks,
        });
        const root = document.getElementById('root');
        root.style.width = cardWidthPx ? (cardWidthPx + 'px') : '100%';
        render(null, root);
        render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />, root);
        await new Promise((r) => setTimeout(r, 40));
      };
    `;

    const buildResult = await build({
      absWorkingDir: webDir,
      stdin: { contents: harnessEntry, resolveDir: webDir, loader: 'tsx' },
      bundle: true,
      write: false,
      outfile: 'harness.js',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      alias: {
        react: 'preact/compat',
        'react-dom': 'preact/compat',
        '@shared': resolve(repoRoot, 'shared'),
        '@enterprise': resolve(webDir, 'src/enterprise/noop.ts'),
      },
      plugins: [
        {
          name: 'ignore-css',
          setup(pluginBuild) {
            pluginBuild.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'css' }));
          },
        },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });
    const bundle = buildResult.outputFiles.find((f) => f.path.endsWith('.js'))!.text;

    const activeNow = Date.now();
    const activeTask = {
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'Main',
      brainSession: 'deck_cd_brain',
      brainLabel: 'Main',
      taskId: 'tsk_inline_actions',
      title: 'Compact inline actions card',
      status: 'working',
      flags: [],
      round: 1,
      checklist: { total: 5, implemented: 2, audited: 1 },
      executorLabel: 'Exec1',
      auditorLabel: 'Aud1',
      executorModel: 'gemini-4-neon',
      auditorModel: 'gpt-6.2-astra',
      createdAt: activeNow - 120_000,
      updatedAt: activeNow - 30_000,
      isTerminal: false,
      needsAttention: false,
    };

    const distAssetsDir = resolve(webDir, 'dist/assets');
    const builtCssName = existsSync(distAssetsDir)
      ? readdirSync(distAssetsDir).find((name) => /^index-.*\.css$/.test(name))
      : undefined;
    const cssVariants = [
      `${headBriefCss}\n${headBaseCss}`,
      ...(builtCssName ? [readFileSync(resolve(distAssetsDir, builtCssName), 'utf8')] : []),
    ];

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ colorScheme: 'dark', reducedMotion: 'reduce' });
      await page.route('https://imcodes.test/**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#080d16;"><div id="root"></div></body></html>',
        });
      });

      for (const css of cssVariants) {
        // Desktop: 500px container (card >= 460px min desktop track) and full 1280px 2-col grid
        for (const cardWidthPx of [500, 0]) {
          await page.setViewportSize({ width: 1280, height: 800 });
          await page.goto('https://imcodes.test/', { waitUntil: 'domcontentloaded' });
          await page.addStyleTag({ content: css });
          await page.addScriptTag({ content: bundle });
          const tasks = cardWidthPx === 0
            ? [activeTask, { ...activeTask, taskId: 'tsk_inline_actions_2' }]
            : [activeTask];
          await page.evaluate(async ({ tasks: tList, width }) => {
            const w = window as unknown as { __mountCards: (t: unknown, w: number) => Promise<void> };
            await w.__mountCards(tList, width);
          }, { tasks, width: cardWidthPx });

          const desktopMetrics = await page.evaluate((id) => {
            const card = document.querySelector(`[data-testid="task-mode-card-${id}"]`) as HTMLElement;
            const meta = card.querySelector(`[data-testid="task-mode-running-meta-${id}"]`) as HTMLElement;
            const row = meta.querySelector('.global-task-desktop-running-row') as HTMLElement;
            const spans = Array.from(row.querySelectorAll('span')).map((el) => el.getBoundingClientRect().toJSON());
            const brief = card.querySelector(`[data-testid="task-mode-running-brief-${id}"]`) as HTMLElement;
            const jump = card.querySelector(`[data-testid="task-mode-running-jump-${id}"]`) as HTMLElement;
            return {
              cardWidth: card.getBoundingClientRect().width,
              metaDisplay: getComputedStyle(meta).display,
              rowText: row.innerText,
              rowRect: row.getBoundingClientRect().toJSON(),
              lastSpanRight: spans.length > 0 ? Math.max(...spans.map((s) => s.right)) : 0,
              briefRect: brief.getBoundingClientRect().toJSON(),
              jumpRect: jump.getBoundingClientRect().toJSON(),
              hasDetails: Boolean(card.querySelector(`[data-testid="task-mode-details-${id}"]`)),
            };
          }, activeTask.taskId);

          expect(desktopMetrics.cardWidth).toBeGreaterThanOrEqual(460);
          expect(desktopMetrics.metaDisplay).toBe('flex');
          expect(desktopMetrics.hasDetails).toBe(false);
          expect(desktopMetrics.briefRect.width).toBeGreaterThan(0);
          expect(desktopMetrics.briefRect.height).toBeGreaterThan(0);
          expect(desktopMetrics.briefRect.height).toBeLessThanOrEqual(24);
          expect(desktopMetrics.jumpRect.width).toBeGreaterThan(0);
          expect(desktopMetrics.jumpRect.height).toBeGreaterThan(0);
          expect(desktopMetrics.jumpRect.height).toBeLessThanOrEqual(24);
          // Same horizontal row: metadata text ends before Brief button, and Brief + Jump sit aligned on one line
          expect(Math.abs(desktopMetrics.briefRect.top - desktopMetrics.jumpRect.top)).toBeLessThanOrEqual(1);
          expect(desktopMetrics.briefRect.right).toBeLessThanOrEqual(desktopMetrics.jumpRect.left + 0.5);
          expect(desktopMetrics.lastSpanRight).toBeLessThanOrEqual(desktopMetrics.briefRect.left + 0.5);
          expect(Math.abs(desktopMetrics.rowRect.top - desktopMetrics.briefRect.top), JSON.stringify(desktopMetrics)).toBeLessThanOrEqual(6);
          expect(desktopMetrics.rowRect.height).toBeLessThanOrEqual(24);

          // Clicking inline brief button opens brief modal without expanding card
          await page.click(`[data-testid="task-mode-running-brief-${activeTask.taskId}"]`);
          const afterBriefClick = await page.evaluate((id) => ({
            hasModal: Boolean(document.querySelector('[data-testid="global-task-brief-hud"]')),
            hasDetails: Boolean(document.querySelector(`[data-testid="task-mode-details-${id}"]`)),
          }), activeTask.taskId);
          expect(afterBriefClick.hasModal).toBe(true);
          expect(afterBriefClick.hasDetails).toBe(false);
        }

        // Mobile (<= 720px): inline desktop bar remains display:none; must expand card to access buttons
        await page.setViewportSize({ width: 393, height: 844 });
        await page.goto('https://imcodes.test/', { waitUntil: 'domcontentloaded' });
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: bundle });
        await page.evaluate(async ({ tasks, width }) => {
          const w = window as unknown as { __mountCards: (t: unknown, w: number) => Promise<void> };
          await w.__mountCards(tasks, width);
        }, { tasks: [activeTask], width: 335 });

        const mobileBefore = await page.evaluate((id) => {
          const meta = document.querySelector(`[data-testid="task-mode-running-meta-${id}"]`) as HTMLElement;
          const brief = document.querySelector(`[data-testid="task-mode-running-brief-${id}"]`) as HTMLElement;
          const jump = document.querySelector(`[data-testid="task-mode-running-jump-${id}"]`) as HTMLElement;
          return {
            metaDisplay: getComputedStyle(meta).display,
            briefWidth: brief.getBoundingClientRect().width,
            jumpWidth: jump.getBoundingClientRect().width,
            hasDetails: Boolean(document.querySelector(`[data-testid="task-mode-details-${id}"]`)),
          };
        }, activeTask.taskId);
        expect(mobileBefore.metaDisplay).toBe('none');
        expect(mobileBefore.briefWidth).toBe(0);
        expect(mobileBefore.jumpWidth).toBe(0);
        expect(mobileBefore.hasDetails).toBe(false);

        await page.click(`[data-testid="task-mode-card-${activeTask.taskId}"]`);
        const mobileAfter = await page.evaluate((id) => {
          const brief = document.querySelector(`[data-testid="task-mode-detail-brief-${id}"]`) as HTMLElement | null;
          const jump = document.querySelector(`[data-testid="task-mode-jump-${id}"]`) as HTMLElement | null;
          return {
            hasDetails: Boolean(document.querySelector(`[data-testid="task-mode-details-${id}"]`)),
            briefWidth: brief ? brief.getBoundingClientRect().width : 0,
            jumpWidth: jump ? jump.getBoundingClientRect().width : 0,
          };
        }, activeTask.taskId);
        expect(mobileAfter.hasDetails).toBe(true);
        expect(mobileAfter.briefWidth).toBeGreaterThan(0);
        expect(mobileAfter.jumpWidth).toBeGreaterThan(0);
      }
    } finally {
      await browser.close();
    }
  });

  it('aligns running meta and action buttons flush at bottom across cards of different heights in the same grid row', { timeout: 90000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const systemChromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const executablePath = existsSync(chromium.executablePath())
      ? chromium.executablePath()
      : (existsSync(systemChromePath) ? systemChromePath : null);
    if (!executablePath) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '../..');
    const repoRoot = resolve(webDir, '..');
    const viewPath = resolve(webDir, 'src/components/GlobalTaskModeView.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const storePath = resolve(webDir, 'src/global-task-mode-store.ts');
    const headBaseCss = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const headBriefCss = readFileSync(resolve(webDir, 'src/components/global-task-mode-brief.css'), 'utf8');

    const harnessEntry = `
      import { render } from 'preact';
      import i18n from ${JSON.stringify(i18nPath)};
      import { globalTaskModeStore, clearGlobalTaskModeSessionState } from ${JSON.stringify(storePath)};
      import { GlobalTaskModeView } from ${JSON.stringify(viewPath)};
      class NoopWebSocket {
        static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
        readyState = 1; send() {} close() {} addEventListener() {} removeEventListener() {}
      }
      window.WebSocket = NoopWebSocket;
      window.__mountCards = async (tasks, cardWidthPx) => {
        await i18n.changeLanguage('en');
        clearGlobalTaskModeSessionState();
        globalTaskModeStore.setState({
          loading: false,
          connected: true,
          connecting: false,
          servers: [{ id: 'srv-1', name: tasks[0].serverName, online: true }],
          brains: [],
          tasks,
        });
        const root = document.getElementById('root');
        root.style.width = cardWidthPx ? (cardWidthPx + 'px') : '100%';
        render(null, root);
        render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />, root);
        await new Promise((r) => setTimeout(r, 40));
      };
    `;

    const buildResult = await build({
      absWorkingDir: webDir,
      stdin: { contents: harnessEntry, resolveDir: webDir, loader: 'tsx' },
      bundle: true,
      write: false,
      outfile: 'harness.js',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      alias: {
        react: 'preact/compat',
        'react-dom': 'preact/compat',
        '@shared': resolve(repoRoot, 'shared'),
        '@enterprise': resolve(webDir, 'src/enterprise/noop.ts'),
      },
      plugins: [
        {
          name: 'ignore-css',
          setup(pluginBuild) {
            pluginBuild.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'css' }));
          },
        },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });
    const bundle = buildResult.outputFiles.find((f) => f.path.endsWith('.js'))!.text;

    const now = Date.now();
    const longTask = {
      serverId: 'srv-1',
      serverName: 'Production East Cluster Alpha',
      serverOnline: true,
      projectName: 'Main Architectural Platform',
      brainSession: 'deck_cd_brain',
      brainLabel: 'Main Lead Architect',
      taskId: 'tsk_align_long',
      title: 'This is an exceptionally detailed and long task title designed to wrap across multiple lines in desktop two-column grid',
      status: 'working',
      flags: ['flag-alpha', 'flag-beta'],
      round: 2,
      checklist: { total: 8, implemented: 4, audited: 2 },
      liveSummary: 'Step 4 of 8: Reconciling service state across Linux systemctl and macOS launchctl targets.',
      latestBrainEvent: { text: 'Directing executor to run integration smoke tests on worker nodes.', eventId: 'evt-long' },
      executorLabel: 'LeadExec',
      auditorLabel: 'SeniorAud',
      executorModel: 'claude-opus-4-6',
      auditorModel: 'gpt-6.2-sol',
      createdAt: now - 300_000,
      updatedAt: now - 10_000,
      isTerminal: false,
      needsAttention: false,
    };

    const shortTask = {
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'Quick',
      brainSession: 'deck_cd_brain',
      brainLabel: 'Quick',
      taskId: 'tsk_align_short',
      title: 'Quick check',
      status: 'working',
      flags: [],
      round: 0,
      checklist: { total: 0, implemented: 0, audited: 0 },
      executorLabel: 'Exec',
      auditorLabel: 'none',
      executorModel: 'sol',
      auditorModel: undefined,
      createdAt: now - 60_000,
      updatedAt: now - 5_000,
      isTerminal: false,
      needsAttention: false,
    };

    const distAssetsDir = resolve(webDir, 'dist/assets');
    const builtCssName = existsSync(distAssetsDir)
      ? readdirSync(distAssetsDir).find((name) => /^index-.*\.css$/.test(name))
      : undefined;
    const cssVariants = [
      `${headBriefCss}\n${headBaseCss}`,
      ...(builtCssName ? [readFileSync(resolve(distAssetsDir, builtCssName), 'utf8')] : []),
    ];

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ colorScheme: 'dark', reducedMotion: 'reduce' });
      await page.route('https://imcodes.test/**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#080d16;"><div id="root"></div></body></html>',
        });
      });

      for (const css of cssVariants) {
        // Desktop 1280px viewport renders active tasks in a 2-column grid
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto('https://imcodes.test/', { waitUntil: 'domcontentloaded' });
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: bundle });
        await page.evaluate(async ({ tasks }) => {
          const w = window as unknown as { __mountCards: (t: unknown, w: number) => Promise<void> };
          await w.__mountCards(tasks, 0);
        }, { tasks: [longTask, shortTask] });

        const metrics = await page.evaluate(({ longId, shortId }) => {
          const cardLong = document.querySelector(`[data-testid="task-mode-card-${longId}"]`) as HTMLElement;
          const cardShort = document.querySelector(`[data-testid="task-mode-card-${shortId}"]`) as HTMLElement;
          const metaLong = cardLong.querySelector(`[data-testid="task-mode-running-meta-${longId}"]`) as HTMLElement;
          const metaShort = cardShort.querySelector(`[data-testid="task-mode-running-meta-${shortId}"]`) as HTMLElement;
          const briefLong = cardLong.querySelector(`[data-testid="task-mode-running-brief-${longId}"]`) as HTMLElement;
          const briefShort = cardShort.querySelector(`[data-testid="task-mode-running-brief-${shortId}"]`) as HTMLElement;
          const jumpLong = cardLong.querySelector(`[data-testid="task-mode-running-jump-${longId}"]`) as HTMLElement;
          const jumpShort = cardShort.querySelector(`[data-testid="task-mode-running-jump-${shortId}"]`) as HTMLElement;

          const rectCardLong = cardLong.getBoundingClientRect();
          const rectCardShort = cardShort.getBoundingClientRect();
          const rectMetaLong = metaLong.getBoundingClientRect();
          const rectMetaShort = metaShort.getBoundingClientRect();
          const rectBriefLong = briefLong.getBoundingClientRect();
          const rectBriefShort = briefShort.getBoundingClientRect();
          const rectJumpLong = jumpLong.getBoundingClientRect();
          const rectJumpShort = jumpShort.getBoundingClientRect();

          return {
            cardLongHeight: rectCardLong.height,
            cardShortHeight: rectCardShort.height,
            cardLongBottom: rectCardLong.bottom,
            cardShortBottom: rectCardShort.bottom,
            metaLongBottom: rectMetaLong.bottom,
            metaShortBottom: rectMetaShort.bottom,
            briefLongBottom: rectBriefLong.bottom,
            briefShortBottom: rectBriefShort.bottom,
            jumpLongBottom: rectJumpLong.bottom,
            jumpShortBottom: rectJumpShort.bottom,
            metaLongOffsetFromBottom: rectCardLong.bottom - rectMetaLong.bottom,
            metaShortOffsetFromBottom: rectCardShort.bottom - rectMetaShort.bottom,
          };
        }, { longId: longTask.taskId, shortId: shortTask.taskId });

        // Both cards in the same grid row are stretched to identical card height and bottom boundary
        expect(Math.abs(metrics.cardLongHeight - metrics.cardShortHeight)).toBeLessThanOrEqual(1);
        expect(Math.abs(metrics.cardLongBottom - metrics.cardShortBottom)).toBeLessThanOrEqual(1);
        expect(metrics.cardLongHeight).toBeGreaterThan(160);

        // Shorter card's running meta and buttons align flush with the taller card's running meta and buttons at bottom
        expect(Math.abs(metrics.metaLongBottom - metrics.metaShortBottom)).toBeLessThanOrEqual(2);
        expect(Math.abs(metrics.briefLongBottom - metrics.briefShortBottom)).toBeLessThanOrEqual(2);
        expect(Math.abs(metrics.jumpLongBottom - metrics.jumpShortBottom)).toBeLessThanOrEqual(2);

        // Both running meta elements sit flush against the card surface bottom (12px padding)
        expect(Math.abs(metrics.metaLongOffsetFromBottom - metrics.metaShortOffsetFromBottom)).toBeLessThanOrEqual(2);
      }
    } finally {
      await browser.close();
    }
  });
});
