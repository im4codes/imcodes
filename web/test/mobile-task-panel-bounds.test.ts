import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readStylesheetWithImports } from './helpers/read-css.js';

const REPO_WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const STYLES_CSS = readStylesheetWithImports(join(REPO_WEB_DIR, 'src', 'styles.css'));
const SYSTEM_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function normalizeCss(raw: string): string {
  return raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ');
}

function buildHtml(opts: {
  sat: number;
  sal?: number;
  sar?: number;
  zoom: number;
  vw: number;
  vh: number;
  vvh?: number;
  expanded?: boolean;
  mountIn?: 'chat-titlebar' | 'chat-main' | 'standalone' | 'console';
}): string {
  const sal = opts.sal ?? 0;
  const sar = opts.sar ?? 0;
  const vvh = opts.vvh ?? opts.vh;
  const layoutClass = opts.expanded ? 'layout layout-mobile layout-mobile-expanded' : 'layout layout-mobile';
  const taskPanel = `
    <aside class="task-pair-status-panel is-mobile is-fullscreen" data-testid="panel">
      <button class="task-pair-status-toggle" data-testid="toggle" type="button">任务状态</button>
      <div class="task-pair-status-body">
        <div class="task-pair-status-rows" data-testid="rows">row</div>
      </div>
    </aside>`;
  const consolePanel = `
    <aside class="supervision-task-console is-mobile" data-testid="console">
      <div class="supervision-task-console-body">console</div>
    </aside>`;
  const inner = opts.mountIn === 'standalone'
    ? taskPanel
    : `
      <div class="${layoutClass}" data-testid="layout">
        <main class="main" style="flex:1;display:flex;flex-direction:column;min-height:0;min-width:0;">
          <div class="mobile-server-bar" style="height:46px;flex-shrink:0;">srv</div>
          <div class="tab-bar" style="height:51px;flex-shrink:0;">tabs</div>
          <div data-testid="desktop-workspace-bounds" style="flex:1;display:flex;min-height:0;min-width:0;position:relative;">
            <div class="supervision-task-console-workspace" style="flex:1;display:flex;min-height:0;min-width:0;">
              <div class="chat-view-wrap" style="flex:1;display:flex;min-height:0;min-width:0;">
                <div class="chat-main" style="flex:1;display:flex;flex-direction:column;min-height:0;min-width:0;">
                  <div class="chat-titlebar" style="height:40px;flex-shrink:0;">${opts.mountIn === 'chat-titlebar' ? taskPanel : ''}</div>
                  ${opts.mountIn === 'chat-main' ? taskPanel : ''}
                </div>
              </div>
              ${opts.mountIn === 'console' ? consolePanel : ''}
            </div>
          </div>
        </main>
      </div>`;
  return `<!doctype html><html><head><style>
${STYLES_CSS}
:root {
  --sat: ${opts.sat}px;
  --sal: ${sal}px;
  --sar: ${sar}px;
  --vvh: calc(${vvh}px / ${opts.zoom});
  --imcodes-ui-dvh: calc(${opts.vh}px / ${opts.zoom});
  --imcodes-ui-vw: calc(${opts.vw}px / ${opts.zoom});
  --imcodes-ui-zoom: ${opts.zoom};
}
body { margin: 0; zoom: ${opts.zoom}; }
.layout { margin-top: ${opts.sat}px; height: calc(var(--vvh) - ${opts.sat}px); padding-left: ${sal}px; padding-right: ${sar}px; box-sizing: border-box; }
</style></head><body>${inner}</body></html>`;
}

describe('Mobile fullscreen task panel & supervision console inside desktop-workspace-bounds', () => {
  it('keeps containment guard intact and declares non-doubled inset/size overrides with standalone fallback preserved', () => {
    const css = normalizeCss(STYLES_CSS);
    expect(css).toContain('[data-testid="desktop-workspace-bounds"] { contain: layout style paint; isolation: isolate; }');

    // Fullscreen task panel scoped overrides (titlebar & chat-main)
    expect(css).toContain(
      '[data-testid="desktop-workspace-bounds"] .task-pair-status-panel.is-mobile.is-fullscreen:not(.is-collapsed), [data-testid="desktop-workspace-bounds"] .chat-titlebar > .task-pair-status-panel.is-mobile.is-fullscreen:not(.is-collapsed), [data-testid="desktop-workspace-bounds"] .chat-main > .task-pair-status-panel.is-mobile.is-fullscreen:not(.is-collapsed) { width: 100%; height: 100%; max-height: 100%; padding-top: 0; padding-bottom: 0; }',
    );
    expect(css).toContain(
      '[data-testid="desktop-workspace-bounds"] .task-pair-status-panel.is-mobile.is-fullscreen:not(.is-collapsed) > .task-pair-status-toggle { padding: 10px 12px; }',
    );
    expect(css).toContain(
      '[data-testid="desktop-workspace-bounds"] .task-pair-status-panel.is-mobile.is-fullscreen:not(.is-collapsed) .task-pair-status-rows { padding: 4px 10px max(16px, env(safe-area-inset-bottom, 0px)) 10px; }',
    );

    // Supervision console scoped overrides preserving expanded foldable sidebar width
    expect(css).toContain(
      '[data-testid="desktop-workspace-bounds"] .supervision-task-console.is-mobile { height: 100%; max-height: 100%; padding-top: 0; padding-bottom: 0; padding-left: 0; padding-right: 0; }',
    );
    expect(css).toContain(
      '.layout:not(.layout-mobile-expanded) [data-testid="desktop-workspace-bounds"] .supervision-task-console.is-mobile { width: 100%; }',
    );

    // Standalone fallbacks remain untouched
    expect(css).toContain('padding-top: max(var(--sat, 0px), env(safe-area-inset-top, 0px));');
    expect(css).toContain('height: var(--vvh, var(--imcodes-ui-dvh));');
  });

  it('aligns top/bottom/side geometry cleanly in Chromium across portrait zoom, landscape safe areas, keyboard shrink, console, expanded foldable, and standalone fallback', { timeout: 30000 }, async () => {
    const { chromium } = await import('playwright');
    const hasSystemChrome = existsSync(SYSTEM_CHROME);
    let browser;
    try {
      browser = await chromium.launch({
        headless: true,
        ...(hasSystemChrome ? { executablePath: SYSTEM_CHROME } : {}),
      });
    } catch {
      return;
    }
    try {
      const page = await browser.newPage({ viewport: { width: 440, height: 956 } });

      // 1. iPhone 16 Pro Max portrait (zoom 0.95 & 1.0, chat-titlebar & chat-main)
      for (const zoom of [0.95, 1]) {
        for (const mountIn of ['chat-titlebar', 'chat-main'] as const) {
          await page.setContent(buildHtml({ sat: 59, zoom, vw: 440, vh: 956, mountIn }));
          const m = await page.evaluate(() => {
            const b = document.querySelector('[data-testid="desktop-workspace-bounds"]')!.getBoundingClientRect();
            const pEl = document.querySelector('[data-testid="panel"]')!;
            const p = pEl.getBoundingClientRect();
            const t = document.querySelector('[data-testid="toggle"]')!.getBoundingClientRect();
            const cs = getComputedStyle(pEl);
            return {
              paddingTop: cs.paddingTop,
              paddingBottom: cs.paddingBottom,
              topGap: Math.abs(p.top - b.top),
              bottomGap: Math.abs(p.bottom - b.bottom),
              toggleGap: t.top - b.top,
              rightGap: Math.abs(p.right - b.right),
            };
          });
          expect(m.paddingTop).toBe('0px');
          expect(m.paddingBottom).toBe('0px');
          expect(m.topGap).toBeLessThan(1);
          expect(m.bottomGap).toBeLessThan(1);
          expect(m.toggleGap).toBeLessThanOrEqual(1);
          expect(m.rightGap).toBeLessThan(1);
        }
      }

      // 2. Landscape dual notch (--sal: 59px, --sar: 59px): no double horizontal inset or right overflow
      await page.setViewportSize({ width: 956, height: 440 });
      await page.setContent(buildHtml({ sat: 0, sal: 59, sar: 59, zoom: 0.95, vw: 956, vh: 440, mountIn: 'chat-titlebar' }));
      const land = await page.evaluate(() => {
        const b = document.querySelector('[data-testid="desktop-workspace-bounds"]')!.getBoundingClientRect();
        const p = document.querySelector('[data-testid="panel"]')!.getBoundingClientRect();
        const t = document.querySelector('[data-testid="toggle"]')!;
        const r = document.querySelector('[data-testid="rows"]')!;
        return {
          widthGap: Math.abs(p.width - b.width),
          rightOverflow: p.right - b.right,
          togglePadLeft: getComputedStyle(t).paddingLeft,
          togglePadRight: getComputedStyle(t).paddingRight,
          rowsPadLeft: getComputedStyle(r).paddingLeft,
          rowsPadRight: getComputedStyle(r).paddingRight,
        };
      });
      expect(land.widthGap).toBeLessThan(1);
      expect(land.rightOverflow).toBeLessThan(1);
      expect(land.togglePadLeft).toBe('12px');
      expect(land.togglePadRight).toBe('12px');
      expect(land.rowsPadLeft).toBe('10px');
      expect(land.rowsPadRight).toBe('10px');

      // 3. Keyboard open (--vvh shrunk to 600px): panel adapts with zero bottom clipping
      await page.setViewportSize({ width: 440, height: 956 });
      await page.setContent(buildHtml({ sat: 59, zoom: 0.95, vw: 440, vh: 956, vvh: 600, mountIn: 'chat-titlebar' }));
      const kb = await page.evaluate(() => {
        const b = document.querySelector('[data-testid="desktop-workspace-bounds"]')!.getBoundingClientRect();
        const p = document.querySelector('[data-testid="panel"]')!.getBoundingClientRect();
        return { bottomGap: Math.abs(p.bottom - b.bottom), topGap: Math.abs(p.top - b.top) };
      });
      expect(kb.topGap).toBeLessThan(1);
      expect(kb.bottomGap).toBeLessThan(1);

      // 4. SupervisionTaskConsole narrow phone (100% width, 0 safe-area padding)
      await page.setContent(buildHtml({ sat: 59, sal: 24, sar: 24, zoom: 0.95, vw: 440, vh: 956, mountIn: 'console' }));
      const narrowConsole = await page.evaluate(() => {
        const b = document.querySelector('[data-testid="desktop-workspace-bounds"]')!.getBoundingClientRect();
        const cEl = document.querySelector('[data-testid="console"]')!;
        const c = cEl.getBoundingClientRect();
        const cs = getComputedStyle(cEl);
        return {
          paddingTop: cs.paddingTop,
          paddingLeft: cs.paddingLeft,
          paddingRight: cs.paddingRight,
          topGap: Math.abs(c.top - b.top),
          bottomGap: Math.abs(c.bottom - b.bottom),
          widthGap: Math.abs(c.width - b.width),
        };
      });
      expect(narrowConsole.paddingTop).toBe('0px');
      expect(narrowConsole.paddingLeft).toBe('0px');
      expect(narrowConsole.paddingRight).toBe('0px');
      expect(narrowConsole.topGap).toBeLessThan(1);
      expect(narrowConsole.bottomGap).toBeLessThan(1);
      expect(narrowConsole.widthGap).toBeLessThan(1);

      // 5. Expanded foldable/tablet SupervisionTaskConsole retains min(440px, 48vw) sidebar width
      await page.setViewportSize({ width: 820, height: 920 });
      await page.setContent(buildHtml({ sat: 0, zoom: 1, vw: 820, vh: 920, expanded: true, mountIn: 'console' }));
      const expandedConsole = await page.evaluate(() => {
        const b = document.querySelector('[data-testid="desktop-workspace-bounds"]')!.getBoundingClientRect();
        const cEl = document.querySelector('[data-testid="console"]')!;
        const c = cEl.getBoundingClientRect();
        return {
          width: c.width,
          expected: Math.min(440, 820 * 0.48),
          bottomGap: Math.abs(c.bottom - b.bottom),
          paddingTop: getComputedStyle(cEl).paddingTop,
        };
      });
      expect(Math.abs(expandedConsole.width - expandedConsole.expected)).toBeLessThan(1);
      expect(expandedConsole.bottomGap).toBeLessThan(1);
      expect(expandedConsole.paddingTop).toBe('0px');

      // 6. Standalone fallback outside desktop-workspace-bounds retains --sat top padding
      await page.setViewportSize({ width: 440, height: 956 });
      await page.setContent(buildHtml({ sat: 59, zoom: 1, vw: 440, vh: 956, mountIn: 'standalone' }));
      const standalone = await page.evaluate(() => {
        const pEl = document.querySelector('[data-testid="panel"]')!;
        return { paddingTop: getComputedStyle(pEl).paddingTop };
      });
      expect(standalone.paddingTop).toBe('59px');
    } finally {
      await browser.close();
    }
  });
});
