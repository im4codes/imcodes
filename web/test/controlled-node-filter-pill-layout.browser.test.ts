/**
 * @vitest-environment node
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readStylesheetWithImports } from './helpers/read-css.js';

interface LocaleStatusLabels {
  locale: string;
  online: string;
  offline: string;
  filterAll: string;
}

function loadLocaleStatusLabels(localesDir: string): LocaleStatusLabels[] {
  return readdirSync(localesDir)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => {
      const json = JSON.parse(readFileSync(resolve(localesDir, file), 'utf8')) as {
        controlled_nodes?: Record<string, string>;
      };
      const cn = json.controlled_nodes ?? {};
      return {
        locale: file.replace(/\.json$/, ''),
        online: cn.online ?? 'Online',
        offline: cn.offline ?? 'Offline',
        filterAll: cn.filter_all ?? 'All',
      };
    });
}

describe('controlled-node filter pill narrow viewport layout in Chromium', () => {
  it('renders localized status labels and multi-digit counts without truncation, wrapping, or overflow at 320px and 390px across all 7 locales', { timeout: 60_000 }, async (context) => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = chromium.executablePath();
    if (!existsSync(executablePath)) {
      context.skip();
      return;
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(here, '../src/styles.css'));
    const locales = loadLocaleStatusLabels(resolve(here, '../src/i18n/locales'));
    expect(locales.length).toBe(7);

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
      for (const viewportWidth of [320, 390]) {
        await page.setViewportSize({ width: viewportWidth, height: 640 });
        const menuWidth = Math.min(360, Math.max(240, viewportWidth - 16));

        for (const loc of locales) {
          for (const counts of [
            { online: 0, offline: 0, all: 0 },
            { online: 1000, offline: 1000, all: 2000 },
          ]) {
            const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${css}</style>
</head>
<body style="margin:0;background:#0a0e17;color:#e2e8f0;">
  <div class="controlled-node-quick-menu" style="position:fixed;left:8px;top:8px;width:${menuWidth}px;max-height:480px;">
    <div class="controlled-nodes-online-filter controlled-node-quick-status-filter" role="group">
      <button type="button" class="controlled-nodes-filter-pill is-active">
        <span class="controlled-nodes-filter-pill-label">${loc.online}</span>
        <span class="controlled-nodes-filter-pill-count">${counts.online}</span>
      </button>
      <button type="button" class="controlled-nodes-filter-pill">
        <span class="controlled-nodes-filter-pill-label">${loc.offline}</span>
        <span class="controlled-nodes-filter-pill-count">${counts.offline}</span>
      </button>
      <button type="button" class="controlled-nodes-filter-pill">
        <span class="controlled-nodes-filter-pill-label">${loc.filterAll}</span>
        <span class="controlled-nodes-filter-pill-count">${counts.all}</span>
      </button>
    </div>
  </div>
  <section class="controlled-nodes-panel" style="width:${viewportWidth}px;box-sizing:border-box;padding:8px 12px;">
    <div class="controlled-nodes-filter-bar">
      <div class="controlled-nodes-search-wrap">
        <input type="search" class="controlled-nodes-search-input" value="" />
      </div>
      <div class="controlled-nodes-online-filter" role="group">
        <button type="button" class="controlled-nodes-filter-pill is-active">
          <span class="controlled-nodes-filter-pill-label">${loc.filterAll}</span>
          <span class="controlled-nodes-filter-pill-count">${counts.all}</span>
        </button>
        <button type="button" class="controlled-nodes-filter-pill">
          <span class="controlled-nodes-filter-pill-label">${loc.online}</span>
          <span class="controlled-nodes-filter-pill-count">${counts.online}</span>
        </button>
      </div>
    </div>
  </section>
</body>
</html>`;
            await page.setContent(html, { waitUntil: 'domcontentloaded' });

            const metrics = await page.evaluate(() => {
              const inspectGroup = (selector: string) => {
                const group = document.querySelector(selector)!;
                const groupRect = group.getBoundingClientRect();
                const pills = Array.from(group.querySelectorAll('.controlled-nodes-filter-pill')).map((pill) => {
                  const pillRect = pill.getBoundingClientRect();
                  const label = pill.querySelector('.controlled-nodes-filter-pill-label')!;
                  const count = pill.querySelector('.controlled-nodes-filter-pill-count')!;
                  const labelRect = label.getBoundingClientRect();
                  const countRect = count.getBoundingClientRect();
                  return {
                    pillLeft: pillRect.left,
                    pillRight: pillRect.right,
                    pillTop: pillRect.top,
                    pillBottom: pillRect.bottom,
                    pillHeight: pillRect.height,
                    pillScrollWidth: pill.scrollWidth,
                    pillClientWidth: pill.clientWidth,
                    labelScrollWidth: label.scrollWidth,
                    labelClientWidth: label.clientWidth,
                    labelHeight: labelRect.height,
                    countScrollWidth: count.scrollWidth,
                    countClientWidth: count.clientWidth,
                    countRight: countRect.right,
                  };
                });
                return {
                  groupScrollWidth: group.scrollWidth,
                  groupClientWidth: group.clientWidth,
                  groupLeft: groupRect.left,
                  groupRight: groupRect.right,
                  pills,
                };
              };
              const panelBar = document.querySelector('.controlled-nodes-filter-bar')!;
              return {
                quick: inspectGroup('.controlled-node-quick-status-filter'),
                panel: inspectGroup('.controlled-nodes-panel .controlled-nodes-online-filter'),
                panelBarScrollWidth: panelBar.scrollWidth,
                panelBarClientWidth: panelBar.clientWidth,
              };
            });

            const tag = `${loc.locale} @ ${viewportWidth}px (${counts.online}/${counts.offline}/${counts.all})`;
            for (const [kind, group] of [
              ['quick', metrics.quick],
              ['panel', metrics.panel],
            ] as const) {
              expect(group.groupScrollWidth, `${tag} ${kind} group scrollWidth`).toBeLessThanOrEqual(group.groupClientWidth + 1);
              for (let i = 0; i < group.pills.length; i += 1) {
                const p = group.pills[i]!;
                expect(p.labelScrollWidth, `${tag} ${kind} pill[${i}] label truncated`).toBeLessThanOrEqual(p.labelClientWidth + 1);
                expect(p.countScrollWidth, `${tag} ${kind} pill[${i}] count truncated`).toBeLessThanOrEqual(p.countClientWidth + 1);
                expect(p.pillScrollWidth, `${tag} ${kind} pill[${i}] scrollWidth`).toBeLessThanOrEqual(p.pillClientWidth + 1);
                expect(p.pillHeight, `${tag} ${kind} pill[${i}] single-line height`).toBeLessThanOrEqual(32);
                expect(p.pillRight, `${tag} ${kind} pill[${i}] within group right`).toBeLessThanOrEqual(group.groupRight + 1);
                expect(p.countRight, `${tag} ${kind} pill[${i}] count within pill`).toBeLessThanOrEqual(p.pillRight + 1);
                if (i > 0) {
                  const prev = group.pills[i - 1]!;
                  expect(prev.pillRight, `${tag} ${kind} pill[${i - 1}] overlaps pill[${i}]`).toBeLessThanOrEqual(p.pillLeft + 1);
                }
              }
            }
            expect(metrics.panelBarScrollWidth, `${tag} panel filter bar overflow`).toBeLessThanOrEqual(metrics.panelBarClientWidth + 1);
          }
        }
      }
      await page.close();
    } finally {
      await browser.close();
    }
  });
});
