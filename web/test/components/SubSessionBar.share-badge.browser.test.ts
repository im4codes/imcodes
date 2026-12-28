/**
 * @vitest-environment node
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from '../helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

describe('SubSessionBar share badge real Chromium geometry', () => {
  it('straddles the top-right corner outside card bounds with positive unclipped clearance across rail, desktop bar, mobile bar, and Android bar including tall open cards', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }
    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '../..');
    const componentPath = resolve(webDir, 'src/components/SubSessionBar.tsx');
    const sharedIndicatorPath = resolve(webDir, 'src/components/SharedStateIndicator.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));

    const harnessEntry = `
      import { render } from 'preact';
      import i18n from ${JSON.stringify(i18nPath)};
      import { SubSessionBar } from ${JSON.stringify(componentPath)};
      import { SharedStateIndicator } from ${JSON.stringify(sharedIndicatorPath)};
      window.__mountShareBar = async ({ mode, subs, openIds, focusedSubId, pinnedIds, p2pNames, sharedEntries }) => {
        await i18n.changeLanguage('en');
        const noop = () => {};
        const root = document.getElementById('root');
        const railHost = document.getElementById('rail-host');
        render(null, root);
        render(null, railHost);
        const sharedSubSessionStates = new Map(sharedEntries);
        render(
          <SubSessionBar
            subSessions={subs}
            openIds={new Set(openIds || [])}
            focusedSubId={focusedSubId}
            collapsed
            desktopLayoutCapable={mode !== 'mobile'}
            desktopLayout={mode === 'rail' ? 'vertical' : 'horizontal'}
            verticalRailHost={mode === 'rail' ? railHost : null}
            onOpen={noop}
            onClose={noop}
            onRestart={noop}
            onNew={noop}
            onViewDiscussions={noop}
            onViewRepo={noop}
            onViewCron={noop}
            ws={null}
            connected
            onDiff={() => noop}
            onHistory={() => noop}
            pinnedSubSessionIds={new Set(pinnedIds || [])}
            p2pSessionLabels={new Set(p2pNames || [])}
            sharedSubSessionStates={sharedSubSessionStates}
            daemonBadgeState={mode === 'mobile' ? 'online' : undefined}
          />,
          root,
        );
      };
      window.__mountSharedInCard = (variant) => {
        const host = document.getElementById('variant-host');
        render(
          <button class="subsession-card subsession-card-rail open" style={{ '--subsession-accent-color': '#38bdf8' }}>
            <span class="subsession-card-icon">cc</span>
            <span class="subsession-card-label">shared-in</span>
            <SharedStateIndicator variant={variant} iconOnly />
          </button>,
          host,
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
        react: 'preact/compat',
        'react-dom': 'preact/compat',
      },
    })).outputFiles[0].text;

    const subs = Array.from({ length: 12 }, (_, idx) => ({
      id: `sub-${idx + 1}`,
      sessionName: `deck_sub_${idx + 1}`,
      type: idx % 2 === 0 ? 'claude-code-sdk' : 'codex-sdk',
      label: `w-${idx + 1}`,
      state: idx === 0 ? 'starting' : idx === 2 ? 'running' : 'idle',
      cwd: '/tmp/repo',
      activeModel: 'opus',
      ccPresetId: idx === 0 || idx === 2 ? 'custom-preset' : undefined,
    }));

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 420 } });
      await page.route('https://imcodes.share-test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body style="margin:0;background:#080d16;display:flex;height:100vh;"><aside id="rail-host" class="subsession-vertical-rail-host subsession-vertical-rail-host-left"></aside><main style="flex:1;min-width:0;display:flex;flex-direction:column;justify-content:flex-end;"><div id="variant-host" style="padding:12px;"></div><div id="root"></div></main></body></html>`,
        }),
      );
      await page.goto('https://imcodes.share-test/');
      await page.addScriptTag({ content: bundle });

      const sharedEntries = [
        ['sub-1', { outgoing: true, effectiveRole: 'participant', status: 'active' }],
        ['sub-2', { outgoing: false, effectiveRole: 'viewer', status: 'active' }],
        ['sub-3', { outgoing: true, effectiveRole: 'participant', status: 'active' }],
        ['sub-12', { outgoing: true, effectiveRole: 'participant', status: 'active' }],
      ];
      const pinnedIds = ['sub-1', 'sub-2', 'sub-3', 'sub-12'];
      const p2pNames = ['deck_sub_1', 'deck_sub_2', 'deck_sub_3', 'deck_sub_12'];

      const inspectGeometry = async (containerSelector: string, ids: string[]) =>
        page.evaluate(({ containerSelector: sel, ids: targetIds }) => {
          const container = document.querySelector(sel) as HTMLElement;
          const containerRect = container.getBoundingClientRect();
          const containerStyle = getComputedStyle(container);
          const containerTopClipEdge = containerRect.top + (Number.parseFloat(containerStyle.borderTopWidth) || 0);
          const containerRightClipEdge = containerRect.right - (Number.parseFloat(containerStyle.borderRightWidth) || 0);
          const rectsOverlap = (a: DOMRect, b: DOMRect) =>
            !(a.right <= b.left + 0.25 || a.left >= b.right - 0.25 || a.bottom <= b.top + 0.25 || a.top >= b.bottom - 0.25);
          return targetIds.map((id) => {
            const card = container.querySelector(`.subsession-card[data-sub-id="${id}"]`) as HTMLElement;
            const share = card.querySelector(':scope > .share-state-indicator') as HTMLElement;
            const pin = card.querySelector(':scope > .subsession-card-pin') as HTMLElement | null;
            const seq = card.querySelector(':scope > .subsession-card-seq') as HTMLElement | null;
            const team = card.querySelector(':scope > .subsession-card-team') as HTMLElement | null;
            const icon = card.querySelector(':scope > .subsession-card-icon') as HTMLElement | null;
            const cr = card.getBoundingClientRect();
            const sr = share.getBoundingClientRect();
            const pr = pin?.getBoundingClientRect() ?? null;
            const qr = seq?.getBoundingClientRect() ?? null;
            const tr = team?.getBoundingClientRect() ?? null;
            const ir = icon?.getBoundingClientRect() ?? null;
            return {
              id,
              cardUnscaledHeight: card.offsetHeight,
              overhangTop: cr.top - sr.top,
              overhangRight: sr.right - cr.right,
              topClearance: sr.top - containerTopClipEdge,
              rightClearance: containerRightClipEdge - sr.right,
              containerScrollWidth: container.scrollWidth,
              containerClientWidth: container.clientWidth,
              overlapsPin: pr ? rectsOverlap(sr, pr) : false,
              overlapsSeq: qr ? rectsOverlap(sr, qr) : false,
              overlapsTeam: tr ? rectsOverlap(sr, tr) : false,
              overlapsIcon: ir ? rectsOverlap(sr, ir) : false,
            };
          });
        }, { containerSelector, ids });

      const assertUnclippedAndSeparated = (
        label: string,
        metrics: Array<{
          id: string;
          overhangTop: number;
          overhangRight: number;
          topClearance: number;
          rightClearance: number;
          overlapsPin: boolean;
          overlapsSeq: boolean;
          overlapsTeam: boolean;
          overlapsIcon: boolean;
        }>,
        minTopOverhang: number,
        minRightOverhang: number,
      ) => {
        for (const m of metrics) {
          expect(m.overhangTop, `${label} ${m.id} straddles above top border`).toBeGreaterThanOrEqual(minTopOverhang);
          expect(m.overhangRight, `${label} ${m.id} straddles past right border`).toBeGreaterThanOrEqual(minRightOverhang);
          expect(m.topClearance, `${label} ${m.id} positive top clearance`).toBeGreaterThan(0);
          expect(m.rightClearance, `${label} ${m.id} positive right clearance`).toBeGreaterThan(0);
          expect(m.overlapsPin, `${label} ${m.id} pin overlap`).toBe(false);
          expect(m.overlapsSeq, `${label} ${m.id} seq overlap`).toBe(false);
          expect(m.overlapsTeam, `${label} ${m.id} team overlap`).toBe(false);
          expect(m.overlapsIcon, `${label} ${m.id} icon overlap`).toBe(false);
        }
      };

      // 1. Vertical rail (tall starting/running + model + ccPresetId + open + scrolled last)
      await page.evaluate(async (payload) => {
        const w = window as unknown as { __mountShareBar: (p: unknown) => Promise<void> };
        await w.__mountShareBar(payload);
      }, {
        mode: 'rail',
        subs,
        openIds: ['sub-1', 'sub-3'],
        focusedSubId: 'sub-1',
        pinnedIds,
        p2pNames,
        sharedEntries,
      });
      const railMetrics = await inspectGeometry('[data-testid="subsession-vertical-rail-scroll"]', ['sub-1', 'sub-2', 'sub-3']);
      assertUnclippedAndSeparated('rail', railMetrics, 2, 2);
      for (const m of railMetrics) {
        expect(m.containerScrollWidth, `rail ${m.id} no horizontal scrollbar`).toBeLessThanOrEqual(m.containerClientWidth + 0.5);
      }

      // Verify multiple indicator marks render horizontally on one row in rail cards without wasting card height
      const railMarksGeom = await page.evaluate(() => {
        const scroller = document.querySelector('[data-testid="subsession-vertical-rail-scroll"]') as HTMLElement;
        const measureCard = (id: string) => {
          const card = scroller.querySelector(`.subsession-card[data-sub-id="${id}"]`) as HTMLElement;
          const cr = card.getBoundingClientRect();
          const api = card.querySelector('.subsession-card-custom-api')?.getBoundingClientRect() ?? null;
          const run = card.querySelector('.subcard-running')?.getBoundingClientRect() ?? null;
          const badge = card.querySelector('.subsession-card-badge')?.getBoundingClientRect() ?? null;
          const second = run ?? badge;
          return {
            id,
            cardHeight: cr.height,
            offsetHeight: card.offsetHeight,
            apiTop: api?.top ?? null,
            apiRight: api?.right ?? null,
            apiCenterY: api ? (api.top + api.bottom) / 2 : null,
            secondTop: second?.top ?? null,
            secondLeft: second?.left ?? null,
            secondCenterY: second ? (second.top + second.bottom) / 2 : null,
          };
        };
        return {
          dualDots: measureCard('sub-3'),
          apiPlusStarting: measureCard('sub-1'),
          idleNoMarks: measureCard('sub-2'),
        };
      });
      expect(railMarksGeom.dualDots.apiCenterY).not.toBeNull();
      expect(railMarksGeom.dualDots.secondCenterY).not.toBeNull();
      expect(Math.abs(railMarksGeom.dualDots.apiCenterY! - railMarksGeom.dualDots.secondCenterY!)).toBeLessThanOrEqual(1);
      expect(Math.abs(railMarksGeom.dualDots.apiTop! - railMarksGeom.dualDots.secondTop!)).toBeLessThanOrEqual(1);
      expect(railMarksGeom.dualDots.apiRight!).toBeLessThanOrEqual(railMarksGeom.dualDots.secondLeft!);
      expect(railMarksGeom.dualDots.offsetHeight).toBeLessThanOrEqual(62);
      expect(Math.abs(railMarksGeom.apiPlusStarting.apiCenterY! - railMarksGeom.apiPlusStarting.secondCenterY!)).toBeLessThanOrEqual(1);
      expect(railMarksGeom.idleNoMarks.offsetHeight).toBeLessThanOrEqual(54);

      await page.evaluate(() => {
        const scroller = document.querySelector('[data-testid="subsession-vertical-rail-scroll"]') as HTMLElement;
        scroller.scrollTop = scroller.scrollHeight;
      });
      const railLast = await inspectGeometry('[data-testid="subsession-vertical-rail-scroll"]', ['sub-12']);
      expect(railLast[0].rightClearance, 'rail sub-12 right clearance').toBeGreaterThan(0);
      expect(railLast[0].overhangTop).toBeGreaterThanOrEqual(2);
      expect(railLast[0].overhangRight).toBeGreaterThanOrEqual(2);

      // 2. Desktop horizontal bar (tall starting/running + model + ccPresetId + open/focused cards)
      await page.evaluate(async (payload) => {
        const w = window as unknown as { __mountShareBar: (p: unknown) => Promise<void> };
        await w.__mountShareBar(payload);
      }, {
        mode: 'desktop',
        subs: subs.slice(0, 3),
        openIds: ['sub-1', 'sub-3'],
        focusedSubId: 'sub-1',
        pinnedIds: ['sub-1', 'sub-2', 'sub-3'],
        p2pNames: ['deck_sub_1', 'deck_sub_2', 'deck_sub_3'],
        sharedEntries: sharedEntries.slice(0, 3),
      });
      const desktopMetrics = await inspectGeometry('.subsession-bar', ['sub-1', 'sub-2', 'sub-3']);
      assertUnclippedAndSeparated('desktop', desktopMetrics, 2, 2);

      // 3. Mobile (390x844, overflow-y: hidden) horizontal bar with tall starting & running .open cards
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(async (payload) => {
        const w = window as unknown as { __mountShareBar: (p: unknown) => Promise<void> };
        await w.__mountShareBar(payload);
      }, {
        mode: 'mobile',
        subs: subs.slice(0, 3),
        openIds: ['sub-1', 'sub-3'],
        focusedSubId: 'sub-1',
        pinnedIds: ['sub-1', 'sub-2', 'sub-3'],
        p2pNames: ['deck_sub_1', 'deck_sub_2', 'deck_sub_3'],
        sharedEntries: sharedEntries.slice(0, 3),
      });
      const mobileMetrics = await inspectGeometry('.subsession-bar', ['sub-1', 'sub-2', 'sub-3']);
      assertUnclippedAndSeparated('mobile', mobileMetrics, 2, 2);

      // 4. Android native (390x844, data-native-platform="android") with tall starting & running .open cards
      await page.evaluate(() => {
        document.documentElement.dataset.nativePlatform = 'android';
      });
      const androidMetrics = await inspectGeometry('.subsession-bar', ['sub-1', 'sub-2', 'sub-3']);
      assertUnclippedAndSeparated('android', androidMetrics, 2, 2);

      // 5. Shared-in variant SVG icon also straddles cleanly
      await page.evaluate(() => {
        delete document.documentElement.dataset.nativePlatform;
        const w = window as unknown as { __mountSharedInCard: (v: string) => void };
        w.__mountSharedInCard('shared-in');
      });
      const sharedInGeom = await page.evaluate(() => {
        const card = document.querySelector('#variant-host .subsession-card') as HTMLElement;
        const share = card.querySelector(':scope > .share-state-indicator-shared-in') as HTMLElement;
        const cr = card.getBoundingClientRect();
        const sr = share.getBoundingClientRect();
        return {
          overhangTop: cr.top - sr.top,
          overhangRight: sr.right - cr.right,
          hasSvg: !!share.querySelector('svg.share-state-icon-return'),
        };
      });
      expect(sharedInGeom.hasSvg).toBe(true);
      expect(sharedInGeom.overhangTop).toBeGreaterThanOrEqual(2);
      expect(sharedInGeom.overhangRight).toBeGreaterThanOrEqual(2);

      // 6. .layout shell rail + pro-unlocked + error/pin/share combinations + horizontal display:contents check
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.evaluate(async () => {
        document.documentElement.classList.add('pro-unlocked');
        document.body.classList.add('layout');
        const w = window as unknown as { __mountShareBar: (p: unknown) => Promise<void> };
        const layoutSubs = [
          { id: 'r-zero', sessionName: 'deck_sub_rz', type: 'codex-sdk', label: 'next', state: 'idle', cwd: '/tmp/repo', activeModel: 'flash' },
          { id: 'r-one', sessionName: 'deck_sub_ro', type: 'codex-sdk', label: 'next', state: 'running', cwd: '/tmp/repo', activeModel: 'flash' },
          { id: 'r-two', sessionName: 'deck_sub_rt', type: 'codex-sdk', label: 'next', state: 'running', cwd: '/tmp/repo', activeModel: 'flash', ccPresetId: 'p1' },
          { id: 'r-err', sessionName: 'deck_sub_re', type: 'codex-sdk', label: 'next', state: 'error', cwd: '/tmp/repo', activeModel: 'flash', ccPresetId: 'p1' },
        ];
        await w.__mountShareBar({
          mode: 'rail',
          subs: layoutSubs,
          openIds: ['r-two'],
          focusedSubId: 'r-two',
          pinnedIds: ['r-two', 'r-err'],
          p2pNames: [],
          sharedEntries: [['r-err', { outgoing: true, effectiveRole: 'participant', status: 'active' }]],
        });
      });
      const layoutRail = await page.evaluate(() => {
        const readCard = (id: string) => {
          const card = document.querySelector(`[data-testid="subsession-vertical-rail-scroll"] .subsession-card[data-sub-id="${id}"]`) as HTMLElement;
          const api = card.querySelector('.subsession-card-custom-api')?.getBoundingClientRect() ?? null;
          const run = card.querySelector('.subcard-running')?.getBoundingClientRect() ?? null;
          const badge = card.querySelector('.subsession-card-badge')?.getBoundingClientRect() ?? null;
          const second = run ?? badge;
          return {
            offsetHeight: card.offsetHeight,
            apiTop: api?.top ?? null,
            apiRight: api?.right ?? null,
            apiCy: api ? (api.top + api.bottom) / 2 : null,
            secondTop: second?.top ?? null,
            secondLeft: second?.left ?? null,
            secondCy: second ? (second.top + second.bottom) / 2 : null,
          };
        };
        return {
          zero: readCard('r-zero'),
          one: readCard('r-one'),
          two: readCard('r-two'),
          err: readCard('r-err'),
        };
      });
      expect(layoutRail.zero.offsetHeight).toBeLessThanOrEqual(48);
      expect(layoutRail.one.offsetHeight).toBeLessThanOrEqual(57);
      expect(layoutRail.two.offsetHeight).toBeLessThanOrEqual(62);
      expect(Math.abs(layoutRail.two.apiCy! - layoutRail.two.secondCy!)).toBeLessThanOrEqual(1);
      expect(Math.abs(layoutRail.two.apiTop! - layoutRail.two.secondTop!)).toBeLessThanOrEqual(1);
      expect(layoutRail.two.apiRight!).toBeLessThanOrEqual(layoutRail.two.secondLeft!);
      expect(Math.abs(layoutRail.err.apiCy! - layoutRail.err.secondCy!)).toBeLessThanOrEqual(1);

      // Horizontal .layout bar dissolves .subsession-card-marks via display:contents without altering card height or corner badges
      await page.evaluate(async () => {
        const w = window as unknown as { __mountShareBar: (p: unknown) => Promise<void> };
        await w.__mountShareBar({
          mode: 'desktop',
          subs: [
            { id: 'h-two', sessionName: 'deck_sub_ht', type: 'codex-sdk', label: 'next', state: 'running', cwd: '/tmp/repo', activeModel: 'flash', ccPresetId: 'p1' },
          ],
          openIds: ['h-two'],
          focusedSubId: 'h-two',
          pinnedIds: ['h-two'],
          p2pNames: [],
          sharedEntries: [['h-two', { outgoing: true, effectiveRole: 'participant', status: 'active' }]],
        });
      });
      const layoutHoriz = await page.evaluate(() => {
        const card = document.querySelector('.subsession-bar .subsession-card[data-sub-id="h-two"]') as HTMLElement;
        const marks = card.querySelector('.subsession-card-marks') as HTMLElement;
        return {
          marksDisplay: getComputedStyle(marks).display,
          offsetHeight: card.offsetHeight,
          apiPos: getComputedStyle(card.querySelector('.subsession-card-custom-api') as HTMLElement).position,
          runPos: getComputedStyle(card.querySelector('.subcard-running') as HTMLElement).position,
        };
      });
      expect(layoutHoriz.marksDisplay).toBe('contents');
      expect(layoutHoriz.apiPos).toBe('absolute');
      expect(layoutHoriz.runPos).toBe('absolute');
      expect(layoutHoriz.offsetHeight).toBeLessThanOrEqual(40);
    } finally {
      await browser.close();
    }
  });
});
