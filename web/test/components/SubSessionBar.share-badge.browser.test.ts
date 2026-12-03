/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('SubSessionBar share badge real Chromium geometry', () => {
  it('straddles the top-right corner outside card bounds without clipping or badge collision across rail, desktop bar, and mobile bar', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }
    const { buildSync } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '../..');
    const componentPath = resolve(webDir, 'src/components/SubSessionBar.tsx');
    const sharedIndicatorPath = resolve(webDir, 'src/components/SharedStateIndicator.tsx');
    const i18nPath = resolve(webDir, 'src/i18n/index.ts');
    const css = readFileSync(resolve(webDir, 'src/styles.css'), 'utf8');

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
        react: 'preact/compat',
        'react-dom': 'preact/compat',
      },
    }).outputFiles[0].text;

    const subs = Array.from({ length: 12 }, (_, idx) => ({
      id: `sub-${idx + 1}`,
      sessionName: `deck_sub_${idx + 1}`,
      type: idx % 2 === 0 ? 'claude-code-sdk' : 'codex-sdk',
      label: `w-${idx + 1}`,
      state: 'idle',
      cwd: '/tmp/repo',
      activeModel: 'opus',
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
        ['sub-12', { outgoing: true, effectiveRole: 'participant', status: 'active' }],
      ];
      const pinnedIds = ['sub-1', 'sub-2', 'sub-12'];
      const p2pNames = ['deck_sub_1', 'deck_sub_2', 'deck_sub_12'];

      const inspectGeometry = async (containerSelector: string, ids: string[]) =>
        page.evaluate(({ containerSelector: sel, ids: targetIds }) => {
          const container = document.querySelector(sel) as HTMLElement;
          const containerRect = container.getBoundingClientRect();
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
              cardTop: cr.top,
              cardRight: cr.right,
              shareTop: sr.top,
              shareRight: sr.right,
              shareBottom: sr.bottom,
              shareLeft: sr.left,
              containerTop: containerRect.top,
              containerRight: containerRect.right,
              containerScrollWidth: container.scrollWidth,
              containerClientWidth: container.clientWidth,
              overhangTop: cr.top - sr.top,
              overhangRight: sr.right - cr.right,
              clippedTop: sr.top < containerRect.top - 0.5,
              clippedRight: sr.right > containerRect.right + 0.5,
              overlapsPin: pr ? rectsOverlap(sr, pr) : false,
              overlapsSeq: qr ? rectsOverlap(sr, qr) : false,
              overlapsTeam: tr ? rectsOverlap(sr, tr) : false,
              overlapsIcon: ir ? rectsOverlap(sr, ir) : false,
            };
          });
        }, { containerSelector, ids });

      // 1. Vertical rail (includes scrollable overflow + first/open + last cards)
      await page.evaluate(async (payload) => {
        const w = window as unknown as { __mountShareBar: (p: unknown) => Promise<void> };
        await w.__mountShareBar(payload);
      }, {
        mode: 'rail',
        subs,
        openIds: ['sub-1'],
        focusedSubId: 'sub-1',
        pinnedIds,
        p2pNames,
        sharedEntries,
      });
      const railMetrics = await inspectGeometry('[data-testid="subsession-vertical-rail-scroll"]', ['sub-1', 'sub-2']);
      for (const m of railMetrics) {
        expect(m.overhangTop, `rail ${m.id} straddles above top border`).toBeGreaterThanOrEqual(2);
        expect(m.overhangRight, `rail ${m.id} straddles past right border`).toBeGreaterThanOrEqual(2);
        expect(m.clippedTop, `rail ${m.id} top clipped`).toBe(false);
        expect(m.clippedRight, `rail ${m.id} right clipped`).toBe(false);
        expect(m.containerScrollWidth, `rail ${m.id} no horizontal scrollbar`).toBeLessThanOrEqual(m.containerClientWidth + 0.5);
        expect(m.overlapsPin, `rail ${m.id} pin overlap`).toBe(false);
        expect(m.overlapsSeq, `rail ${m.id} seq overlap`).toBe(false);
        expect(m.overlapsTeam, `rail ${m.id} team overlap`).toBe(false);
        expect(m.overlapsIcon, `rail ${m.id} icon overlap`).toBe(false);
      }

      // Scroll rail to bottom to verify last card is also unclipped
      await page.evaluate(() => {
        const scroller = document.querySelector('[data-testid="subsession-vertical-rail-scroll"]') as HTMLElement;
        scroller.scrollTop = scroller.scrollHeight;
      });
      const [railLast] = await inspectGeometry('[data-testid="subsession-vertical-rail-scroll"]', ['sub-12']);
      expect(railLast.clippedRight).toBe(false);
      expect(railLast.overhangTop).toBeGreaterThanOrEqual(2);
      expect(railLast.overhangRight).toBeGreaterThanOrEqual(2);

      // 2. Desktop horizontal bar (first open/focused card + last open card)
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
        sharedEntries: [
          ['sub-1', { outgoing: true, effectiveRole: 'participant', status: 'active' }],
          ['sub-2', { outgoing: false, effectiveRole: 'viewer', status: 'active' }],
          ['sub-3', { outgoing: true, effectiveRole: 'participant', status: 'active' }],
        ],
      });
      const desktopMetrics = await inspectGeometry('.subsession-bar', ['sub-1', 'sub-2', 'sub-3']);
      for (const m of desktopMetrics) {
        expect(m.overhangTop, `desktop ${m.id} straddles above top border`).toBeGreaterThanOrEqual(3);
        expect(m.overhangRight, `desktop ${m.id} straddles past right border`).toBeGreaterThanOrEqual(3);
        expect(m.clippedTop, `desktop ${m.id} top clipped`).toBe(false);
        expect(m.clippedRight, `desktop ${m.id} right clipped`).toBe(false);
        expect(m.overlapsPin, `desktop ${m.id} pin overlap`).toBe(false);
        expect(m.overlapsSeq, `desktop ${m.id} seq overlap`).toBe(false);
        expect(m.overlapsTeam, `desktop ${m.id} team overlap`).toBe(false);
        expect(m.overlapsIcon, `desktop ${m.id} icon overlap`).toBe(false);
      }

      // 3. Mobile (<=640px) horizontal bar with overflow-y: hidden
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
        sharedEntries: [
          ['sub-1', { outgoing: true, effectiveRole: 'participant', status: 'active' }],
          ['sub-2', { outgoing: false, effectiveRole: 'viewer', status: 'active' }],
          ['sub-3', { outgoing: true, effectiveRole: 'participant', status: 'active' }],
        ],
      });
      const mobileMetrics = await inspectGeometry('.subsession-bar', ['sub-1', 'sub-2', 'sub-3']);
      for (const m of mobileMetrics) {
        expect(m.overhangTop, `mobile ${m.id} straddles above top border`).toBeGreaterThanOrEqual(3);
        expect(m.overhangRight, `mobile ${m.id} straddles past right border`).toBeGreaterThanOrEqual(3);
        expect(m.clippedTop, `mobile ${m.id} top clipped`).toBe(false);
        expect(m.clippedRight, `mobile ${m.id} right clipped`).toBe(false);
        expect(m.overlapsPin, `mobile ${m.id} pin overlap`).toBe(false);
        expect(m.overlapsSeq, `mobile ${m.id} seq overlap`).toBe(false);
        expect(m.overlapsTeam, `mobile ${m.id} team overlap`).toBe(false);
        expect(m.overlapsIcon, `mobile ${m.id} icon overlap`).toBe(false);
      }

      // 4. Shared-in variant SVG icon also straddles cleanly
      await page.evaluate(() => {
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
    } finally {
      await browser.close();
    }
  });
});
