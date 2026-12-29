/**
 * @vitest-environment node
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from '../helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

const BASE_REF = 'e6414393dfc7b9e5d7c9d91cab2acd5208190d8a';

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

function replaceEnvSab(css: string, sabPx: number): string {
  return css.replace(/env\(safe-area-inset-bottom,\s*0px\)/g, `${sabPx}px`);
}

describe('SubSessionBar mobile footer status real Chromium layout & base/head height budget', () => {
  it('never exceeds base .subcard-bar height across 0px/34px safe-area insets and collapsed/expanded/empty states while keeping layout centered and interactive', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '../..');
    const repoRoot = resolve(webDir, '..');
    const componentPath = resolve(webDir, 'src/components/SubSessionBar.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const headCss = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));

    const baseBarSrc = tryReadGitFile(repoRoot, BASE_REF, 'web/src/components/SubSessionBar.tsx');
    const baseCardSrc = tryReadGitFile(repoRoot, BASE_REF, 'web/src/components/SubSessionCard.tsx');
    const currentOpenSpecSrc = readFileSync(resolve(webDir, 'src/components/OpenSpecAutoDeliver.tsx'), 'utf8');
    const baseCss = tryReadGitFile(repoRoot, BASE_REF, 'web/src/styles.css');

    const harnessEntry = `
      import { render } from 'preact';
      import i18n from ${JSON.stringify(i18nPath)};
      import { SubSessionBar } from ${JSON.stringify(componentPath)};
      window.__BUILD_TIME__ = new Date(2026, 10, 14, 22, 10, 0).toISOString();
      window.__mountBar = async (props) => {
        await i18n.changeLanguage('en');
        const noop = () => {};
        const root = document.getElementById('root');
        render(null, root);
        render(
          <SubSessionBar
            onOpen={noop}
            onClose={noop}
            onRestart={noop}
            onNew={props.withOnNew === false ? undefined : noop}
            onViewDiscussions={noop}
            onViewRepo={noop}
            onViewCron={noop}
            ws={null}
            connected={props.daemonBadgeState === 'online'}
            onDiff={() => noop}
            onHistory={() => noop}
            {...props}
            openIds={new Set(props.openIds || [])}
          />,
          root,
        );
      };
    `;

    const buildCommon = {
      absWorkingDir: webDir,
      stdin: { contents: harnessEntry, resolveDir: webDir, loader: 'tsx' as const },
      define: {
        __BUILD_TIME__: JSON.stringify(new Date(2026, 10, 14, 22, 10, 0).toISOString()),
      },
      bundle: true,
      write: false,
      loader: { '.css': 'empty' as const },
      jsx: 'automatic' as const,
      jsxImportSource: 'preact',
      platform: 'browser' as const,
      alias: {
        react: 'preact/compat',
        'react-dom': 'preact/compat',
      },
    };

    const headBundle = (await build({ ...buildCommon, plugins: [nodeBuiltinBrowserStubPlugin()] })).outputFiles[0].text;
    const baseBundle = (baseBarSrc && baseCardSrc && baseCss)
      ? (await build({
          ...buildCommon,
          plugins: [{
            name: 'base-snapshot',
            setup(pluginBuild) {
              pluginBuild.onLoad({ filter: /SubSessionBar\.tsx$/ }, () => ({
                contents: baseBarSrc,
                loader: 'tsx',
                resolveDir: resolve(webDir, 'src/components'),
              }));
              pluginBuild.onLoad({ filter: /SubSessionCard\.tsx$/ }, () => ({
                contents: baseCardSrc,
                loader: 'tsx',
                resolveDir: resolve(webDir, 'src/components'),
              }));
              pluginBuild.onLoad({ filter: /OpenSpecAutoDeliver\.tsx$/ }, () => ({
                contents: `${currentOpenSpecSrc}\nexport function OpenSpecAutoDeliverRunBar() { return null; }\n`,
                loader: 'tsx',
                resolveDir: resolve(webDir, 'src/components'),
              }));
            },
          },
        nodeBuiltinBrowserStubPlugin(),
      ],
        })).outputFiles[0].text
      : null;

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        colorScheme: 'dark',
        reducedMotion: 'reduce',
      });

      const subSessions = [
        {
          id: 'sub-1',
          sessionName: 'deck_sub_1',
          type: 'claude-code-sdk',
          label: 'worker-1',
          state: 'idle',
          cwd: '/tmp/repo',
          activeModel: 'opus',
        },
        {
          id: 'sub-2',
          sessionName: 'deck_sub_2',
          type: 'codex-sdk',
          label: 'worker-2',
          state: 'running',
          cwd: '/tmp/repo',
        },
      ];

      const matrix = [
        { name: 'collapsed', baseMaxBySab: { 0: 84, 34: 118 }, inline: false, hasRow: true, props: { subSessions, collapsed: true, desktopLayoutCapable: false, daemonBadgeState: 'online' } },
        { name: 'expanded_open_card', baseMaxBySab: { 0: 299, 34: 299 }, inline: false, hasRow: true, props: { subSessions, openIds: ['sub-1'], collapsed: false, desktopLayoutCapable: false, daemonBadgeState: 'online' } },
        { name: 'empty_collapsed', baseMaxBySab: { 0: 34, 34: 34 }, inline: true, hasRow: false, props: { subSessions: [], collapsed: true, desktopLayoutCapable: false, daemonBadgeState: 'offline' } },
        { name: 'empty_expanded_onNew', baseMaxBySab: { 0: 64, 34: 64 }, inline: true, hasRow: false, props: { subSessions: [], collapsed: false, desktopLayoutCapable: false, daemonBadgeState: 'connecting' } },
        { name: 'empty_expanded_no_onNew', baseMaxBySab: { 0: 34, 34: 34 }, inline: true, hasRow: false, props: { subSessions: [], collapsed: false, withOnNew: false, desktopLayoutCapable: false, daemonBadgeState: 'online' } },
      ] as const;

      let currentHtml = '';
      await page.route('https://imcodes.layout-test/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: currentHtml }),
      );
      // The App always mounts SubSessionBar beneath .layout; the approved
      // compact glass card and border-straddling badge rules are scoped there.
      // Apply the same ancestor to both snapshots so the historical budget
      // measures the actual product layout, not unscoped fallback styles.
      const loadSnapshot = async (kind: 'base' | 'head', sabPx: number, css: string, bundle: string) => {
        currentHtml = `<!doctype html><html style="--sab:${sabPx}px;"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${replaceEnvSab(css, sabPx)}</style></head><body style="margin:0;background:#080d16;"><div class="layout"><div id="root" style="position:fixed;left:0;right:0;bottom:0;display:flex;flex-direction:column;"></div></div></body></html>`;
        await page.goto(`https://imcodes.layout-test/${kind}/${sabPx}`);
        await page.evaluate(() => { window.localStorage.clear(); });
        await page.addScriptTag({ content: bundle });
      };

      for (const sab of [0, 34] as const) {
        const baseHeightByName: Record<string, number> = {};
        if (baseBundle && baseCss) {
          await loadSnapshot('base', sab, baseCss, baseBundle);
          for (const item of matrix) {
            await page.evaluate(async (p) => {
              const w = window as unknown as { __mountBar: (props: Record<string, unknown>) => Promise<void> };
              await w.__mountBar(p as Record<string, unknown>);
            }, item.props);
            baseHeightByName[item.name] = await page.locator('.subcard-bar').evaluate((el) => el.getBoundingClientRect().height);
          }
        }

        await loadSnapshot('head', sab, headCss, headBundle);
        for (const item of matrix) {
          const baseHeight: number = baseHeightByName[item.name] ?? item.baseMaxBySab[sab];
          await page.evaluate(async (p) => {
            const w = window as unknown as { __mountBar: (props: Record<string, unknown>) => Promise<void> };
            await w.__mountBar(p as Record<string, unknown>);
          }, item.props);

          const geom = await page.evaluate((hasRow) => {
            const bar = document.querySelector('.subcard-bar') as HTMLElement;
            const toolbar = document.querySelector('.subcard-toolbar') as HTMLElement;
            const row = hasRow ? (document.querySelector('.subsession-row-with-close') as HTMLElement) : null;
            const subBar = hasRow ? (document.querySelector('.subsession-bar') as HTMLElement) : null;
            const footer = document.querySelector('[data-testid="mobile-subsession-footer-status"]') as HTMLElement;
            const clock = document.querySelector('[data-testid="mobile-subsession-footer-clock"]') as HTMLElement | null;
            const badge = document.querySelector('[data-testid="mobile-subsession-footer-badge"]') as HTMLElement;
            const ver = document.querySelector('[data-testid="mobile-subsession-footer-version"]') as HTMLElement;
            const card = document.querySelector('.subcard') as HTMLElement | null;
            const cardScroll = document.querySelector('.subcard-scroll') as HTMLElement | null;
            const mobileExpanded = document.querySelector('.subcard-bar-mobile-expanded') as HTMLElement | null;
            const inputArea = document.querySelector('.subcard-input-area') as HTMLElement | null;
            const br = bar.getBoundingClientRect();
            const rr = row?.getBoundingClientRect() ?? null;
            const sbr = subBar?.getBoundingClientRect() ?? null;
            const fr = footer.getBoundingClientRect();
            const ck = clock?.getBoundingClientRect() ?? null;
            const bg = badge.getBoundingClientRect();
            const vr = ver.getBoundingClientRect();
            const cr = card?.getBoundingClientRect() ?? null;
            const ir = inputArea?.getBoundingClientRect() ?? null;
            const contentRight = Math.max(ck?.right ?? -Infinity, bg.right, vr.right);
            const contentLeft = Math.min(ck?.left ?? Infinity, bg.left, vr.left);
            const contentTop = Math.min(ck?.top ?? Infinity, bg.top, vr.top);
            const contentBottom = Math.max(ck?.bottom ?? -Infinity, bg.bottom, vr.bottom);
            const seqBadges = Array.from(document.querySelectorAll('.subsession-card-seq'))
              .map((el) => el.getBoundingClientRect());
            const seqMaxBottom = seqBadges.length > 0 ? Math.max(...seqBadges.map((r) => r.bottom)) : null;
            const tbRect = toolbar.getBoundingClientRect();
            const tbStyle = getComputedStyle(toolbar);
            const btnRects = Array.from(toolbar.querySelectorAll('button'))
              .map((btn) => btn.getBoundingClientRect())
              .filter((r) => r.width > 0 && r.height > 0);
            const leftBtns = btnRects.filter((r) => r.right <= fr.left + 0.5);
            const rightBtns = btnRects.filter((r) => r.left >= fr.right - 0.5);
            const slotLeft = leftBtns.length > 0
              ? Math.max(...leftBtns.map((r) => r.right))
              : tbRect.left + (parseFloat(tbStyle.paddingLeft) || 0);
            const slotRight = rightBtns.length > 0
              ? Math.min(...rightBtns.map((r) => r.left))
              : tbRect.right - (parseFloat(tbStyle.paddingRight) || 0);
            const toolbarOverlap = btnRects.some((r) =>
              !(r.right <= contentLeft + 0.5 || r.left >= contentRight - 0.5 || r.bottom <= contentTop + 0.5 || r.top >= contentBottom - 0.5),
            );
            return {
              barHeight: br.height,
              toolbarPaddingTop: tbStyle.paddingTop,
              toolbarPaddingBottom: tbStyle.paddingBottom,
              toolbarColumnGap: tbStyle.columnGap,
              toolbarRowGap: tbStyle.rowGap,
              rowBottom: rr?.bottom ?? null,
              subBarBottom: sbr?.bottom ?? null,
              seqMaxBottom,
              footerContentTop: contentTop,
              footerTop: fr.top,
              clockMidY: ck ? ck.top + ck.height / 2 : null,
              clockRight: ck?.right ?? null,
              clockTimeText: clock?.querySelector('.daemon-local-clock-time')?.textContent?.trim() ?? null,
              badgeLeft: bg.left,
              badgeMidY: bg.top + bg.height / 2,
              verMidY: vr.top + vr.height / 2,
              badgeRight: bg.right,
              verLeft: vr.left,
              verTruncated: vr.scrollWidth > vr.clientWidth,
              groupCenterX: (contentLeft + contentRight) / 2,
              slotCenterX: (slotLeft + slotRight) / 2,
              barCenterX: br.left + br.width / 2,
              overflowBar: bar.scrollWidth > bar.clientWidth,
              overflowToolbar: toolbar.scrollWidth > toolbar.clientWidth,
              overflowFooter: footer.scrollWidth > footer.clientWidth,
              viewportBottomClearance: window.innerHeight - contentBottom,
              toolbarOverlap,
              hasPreviewCard: Boolean(card || cardScroll || mobileExpanded),
              inputClipped: cr && ir ? ir.bottom > cr.bottom + 0.5 : false,
              verText: ver.textContent,
            };
          }, item.hasRow);

          expect(geom.hasPreviewCard, `${item.name} sab=${sab} must never render mobile preview cards`).toBe(false);

          expect(geom.verText).toBe('v11/14 22:10');
          expect(geom.verTruncated, `${item.name} sab=${sab} version truncated`).toBe(false);
          expect(geom.clockTimeText, `${item.name} sab=${sab} clock time`).toMatch(/^\d{2}:\d{2}:\d{2}$/);
          expect(geom.overflowBar, `${item.name} sab=${sab} bar overflow`).toBe(false);
          expect(geom.overflowToolbar, `${item.name} sab=${sab} toolbar overflow`).toBe(false);
          expect(geom.overflowFooter, `${item.name} sab=${sab} footer overflow`).toBe(false);
          expect(geom.toolbarOverlap, `${item.name} sab=${sab} toolbar button overlap`).toBe(false);
          expect(geom.inputClipped, `${item.name} sab=${sab} input clipped`).toBe(false);
          expect(geom.clockMidY, `${item.name} sab=${sab} clock missing`).not.toBeNull();
          expect(geom.clockRight, `${item.name} sab=${sab} clockRight missing`).not.toBeNull();
          expect(Math.abs(geom.clockMidY! - geom.badgeMidY)).toBeLessThanOrEqual(2);
          expect(geom.clockRight!).toBeLessThan(geom.badgeLeft);
          expect(Math.abs(geom.badgeMidY - geom.verMidY)).toBeLessThanOrEqual(2);
          expect(geom.badgeRight).toBeLessThan(geom.verLeft);
          expect(geom.toolbarPaddingTop, `${item.name} sab=${sab} compact toolbar top`).toBe('0px');
          expect(geom.toolbarPaddingBottom, `${item.name} sab=${sab} compact toolbar bottom`).toBe('0px');
          expect(geom.toolbarColumnGap, `${item.name} sab=${sab} compact toolbar columnGap`).toBe(item.inline ? '2px' : '6px');
          expect(geom.toolbarRowGap, `${item.name} sab=${sab} compact toolbar rowGap`).toBe('0px');
          expect(geom.barHeight, `${item.name} sab=${sab} height`).toBeLessThanOrEqual(baseHeight + 0.01);
          const expectedCenterX = item.inline ? geom.slotCenterX : geom.barCenterX;
          expect(Math.abs(geom.groupCenterX - expectedCenterX), `${item.name} sab=${sab} centered`).toBeLessThanOrEqual(2);

          if (item.hasRow && geom.rowBottom !== null) {
            expect(geom.footerTop).toBeGreaterThanOrEqual(geom.rowBottom - 0.5);
          }
          if (item.name === 'collapsed') {
            expect(geom.seqMaxBottom).not.toBeNull();
            expect(geom.seqMaxBottom!, `${item.name} sab=${sab} seq badge unclipped by subsession-bar`).toBeLessThanOrEqual(geom.subBarBottom! + 0.5);
            expect(geom.seqMaxBottom!, `${item.name} sab=${sab} seq badge separated above footer content`).toBeLessThanOrEqual(geom.footerContentTop);
          }
          if (sab === 34) {
            expect(geom.viewportBottomClearance, `${item.name} sab=34 viewport bottom clearance`).toBeGreaterThanOrEqual(16);
          }
        }
      }

      // .kb-open hides .subcard-bar and footer completely
      await page.evaluate(() => {
        document.documentElement.classList.add('kb-open');
      });
      const kbHidden = await page.evaluate(() => {
        const footer = document.querySelector('[data-testid="mobile-subsession-footer-status"]') as HTMLElement;
        return {
          barDisplay: getComputedStyle(document.querySelector('.subcard-bar')!).display,
          footerHeight: footer.getBoundingClientRect().height,
        };
      });
      expect(kbHidden.barDisplay).toBe('none');
      expect(kbHidden.footerHeight).toBe(0);

      // Desktop leaves card height at 250px and does not render mobile footer status
      await page.evaluate(async (subs) => {
        document.documentElement.classList.remove('kb-open');
        const w = window as unknown as { __mountBar: (p: Record<string, unknown>) => Promise<void> };
        await w.__mountBar({
          subSessions: subs,
          openIds: ['sub-1'],
          collapsed: false,
          desktopLayoutCapable: true,
          desktopLayout: 'horizontal',
          daemonBadgeState: 'online',
        });
      }, subSessions);
      expect(await page.locator('[data-testid="mobile-subsession-footer-status"]').count()).toBe(0);
      const desktopCardH = await page.locator('.subcard').first().evaluate((el) => el.getBoundingClientRect().height);
      expect(desktopCardH).toBe(250);

      // Cron corner badge geometry & zero button/toolbar height impact across desktop and mobile
      for (const scenario of [
        { name: 'desktop', desktopLayoutCapable: true, collapsed: false, subs: subSessions },
        { name: 'mobile_collapsed', desktopLayoutCapable: false, collapsed: true, subs: subSessions },
        { name: 'mobile_inline_footer', desktopLayoutCapable: false, collapsed: true, subs: [] },
      ]) {
        const heights: Record<number, { btnH: number; toolbarH: number; barH: number }> = {};
        for (const cronJobCount of [0, 3, 120]) {
          await page.evaluate(async (p) => {
            const w = window as unknown as { __mountBar: (props: Record<string, unknown>) => Promise<void> };
            await w.__mountBar(p as Record<string, unknown>);
          }, {
            subSessions: scenario.subs,
            collapsed: scenario.collapsed,
            desktopLayoutCapable: scenario.desktopLayoutCapable,
            daemonBadgeState: 'online',
            cronJobCount,
          });
          const measure = await page.evaluate(() => {
            const btn = document.querySelector('[data-onboarding="cron-manager"]') as HTMLButtonElement;
            const toolbar = document.querySelector('.subcard-toolbar') as HTMLElement;
            const bar = document.querySelector('.subcard-bar') as HTMLElement;
            const badge = document.querySelector('[data-testid="cron-jobs-count-badge"]') as HTMLElement | null;
            const btnRect = btn.getBoundingClientRect();
            const badgeRect = badge?.getBoundingClientRect() ?? null;
            return {
              btnH: btnRect.height,
              toolbarH: toolbar.getBoundingClientRect().height,
              barH: bar.getBoundingClientRect().height,
              btnPos: getComputedStyle(btn).position,
              btnOverflow: getComputedStyle(btn).overflow,
              badgeText: badge?.textContent ?? null,
              badgeWidth: badgeRect?.width ?? 0,
              badgeHeight: badgeRect?.height ?? 0,
              badgeTopDelta: badgeRect ? badgeRect.top - btnRect.top : null,
              badgeRightDelta: badgeRect ? badgeRect.right - btnRect.right : null,
            };
          });
          heights[cronJobCount] = { btnH: measure.btnH, toolbarH: measure.toolbarH, barH: measure.barH };
          if (cronJobCount === 0) {
            expect(measure.badgeText).toBeNull();
          } else {
            expect(measure.btnPos).toBe('relative');
            expect(measure.btnOverflow).toBe('visible');
            expect(measure.badgeText).toBe(cronJobCount === 120 ? '99+' : String(cronJobCount));
            expect(measure.badgeWidth).toBeGreaterThanOrEqual(14);
            expect(measure.badgeHeight).toBe(14);
            expect(measure.badgeTopDelta, `${scenario.name} cron=${cronJobCount} top offset`).toBeLessThan(0);
            expect(measure.badgeRightDelta, `${scenario.name} cron=${cronJobCount} right offset`).toBeGreaterThan(0);
            expect(measure.btnH, `${scenario.name} cron=${cronJobCount} btn height unchanged`).toBeCloseTo(heights[0].btnH, 2);
            expect(measure.toolbarH, `${scenario.name} cron=${cronJobCount} toolbar height unchanged`).toBeCloseTo(heights[0].toolbarH, 2);
            expect(measure.barH, `${scenario.name} cron=${cronJobCount} bar height unchanged`).toBeCloseTo(heights[0].barH, 2);
          }
        }
      }
      // Mobile button-only toggle in real Chromium: toggles .subsession-bar only (never cards) without overflow
      await page.evaluate(async (subs) => {
        document.documentElement.classList.remove('kb-open');
        const w = window as unknown as { __mountBar: (p: Record<string, unknown>) => Promise<void> };
        await w.__mountBar({
          subSessions: subs,
          openIds: [],
          collapsed: false,
          desktopLayoutCapable: false,
          daemonBadgeState: 'online',
        });
      }, subSessions);
      const toggleBtn = page.getByTestId('mobile-subsession-toggle');
      expect(await toggleBtn.getAttribute('aria-expanded')).toBe('true');
      expect(await page.locator('.subsession-bar').count()).toBe(1);
      expect(await page.locator('.subcard').count()).toBe(0);

      await toggleBtn.click();
      expect(await toggleBtn.getAttribute('aria-expanded')).toBe('false');
      expect(await page.locator('.subsession-bar').count()).toBe(0);
      expect(await page.locator('.subcard').count()).toBe(0);
      expect(await page.getByTestId('mobile-subsession-folded-count').textContent()).toBe('2');
      const foldedMetrics = await page.locator('.subcard-bar').evaluate((el) => ({
        height: el.getBoundingClientRect().height,
        overflow: el.scrollWidth > el.clientWidth,
      }));
      expect(foldedMetrics.overflow).toBe(false);
      expect(foldedMetrics.height).toBeLessThanOrEqual(84);

      await toggleBtn.click();
      expect(await toggleBtn.getAttribute('aria-expanded')).toBe('true');
      expect(await page.locator('.subsession-bar').count()).toBe(1);
      expect(await page.locator('.subcard').count()).toBe(0);
    } finally {
      await browser.close();
    }
  }, 90_000);
});
