/**
 * @vitest-environment node
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readStylesheetWithImports } from './helpers/read-css.js';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');

describe('QuickCollabAgentsModal mobile viewport layout & stacking in Chromium', () => {
  const require = createRequire(import.meta.url);
  const { chromium } = require('playwright') as typeof import('playwright');
  const executablePath = existsSync(chromium.executablePath())
    ? chromium.executablePath()
    : (existsSync('/snap/bin/chromium') ? '/snap/bin/chromium' : '');

  const darkCss = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
  const lightCss = readStylesheetWithImports(resolve(webRoot, 'src/styles-light.css'));

  function buildModalHtml(theme: 'dark' | 'light'): string {
    const pinnedRows = Array.from({ length: 4 }, (_, i) => `
      <div class="quick-collab-pinned-row">
        <span class="quick-collab-dot is-online"></span>
        <div class="quick-collab-pinned-info">
          <div class="quick-collab-pinned-jump"><span class="quick-collab-pinned-alias">@server-${i}:cd</span></div>
          <div class="quick-collab-pinned-sub">server-${i} · cd</div>
        </div>
        <div class="quick-collab-pinned-actions">
          <button type="button" class="quick-collab-btn is-mention">@</button>
          <button type="button" class="quick-collab-btn">Identity</button>
          <button type="button" class="quick-collab-btn is-danger">Remove</button>
        </div>
      </div>
    `).join('');

    const subRows = Array.from({ length: 70 }, (_, i) => `
      <div class="quick-collab-candidate-row" data-testid="cand-sub-${i}">
        <span class="quick-collab-dot is-online"></span>
        <div class="quick-collab-candidate-info">
          <div class="quick-collab-candidate-name">
            <span>mini:cd:Ag${i + 1}</span>
            <span class="quick-collab-kind-badge">Sub</span>
          </div>
          <div class="quick-collab-candidate-sub">agy-sdk</div>
        </div>
        <input class="quick-collab-alias-input" value="mini:cd:Ag${i + 1}" />
        <div class="quick-collab-candidate-actions">
          <button type="button" class="quick-collab-btn is-mention">@</button>
          <button type="button" class="quick-collab-btn is-primary">Add</button>
        </div>
      </div>
    `).join('');

    return `<!doctype html>
<html lang="zh-CN" data-theme="${theme}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <style>${darkCss}</style>
  <style>${theme === 'light' ? lightCss : ''}</style>
  <style>
    :root { --sat: 47px; --sab: 34px; --sal: 0px; --sar: 0px; --vvh: 844px; --imcodes-ui-dvh: 844px; --imcodes-ui-vw: 390px; }
    html, body { margin: 0; padding: 0; width: 390px; height: 844px; overflow: hidden; }
    .mobile-server-bar { display: flex !important; position: fixed; top: 47px; left: 0; right: 0; height: 48px; }
  </style>
</head>
<body>
  <div class="layout-mobile">
    <header class="mobile-server-bar" data-testid="mobile-server-bar">Server bar</header>
  </div>
  <div class="quick-collab-modal-backdrop" role="dialog" aria-modal="true" data-testid="quick-collab-modal">
    <div class="quick-collab-modal-card">
      <header class="quick-collab-modal-header">
        <div class="quick-collab-modal-title-wrap">
          <h2 class="quick-collab-modal-title">快速协作智能体（跨项目，跨服务器）</h2>
          <span class="quick-collab-modal-count">4</span>
        </div>
        <button type="button" class="quick-collab-close-btn" aria-label="Close" data-testid="close-btn">✕</button>
      </header>
      <div class="quick-collab-modal-body" data-testid="modal-body">
        <section class="quick-collab-section">
          <h3 class="quick-collab-section-title">已添加智能体</h3>
          <div class="quick-collab-pinned-list">${pinnedRows}</div>
        </section>
        <section class="quick-collab-section">
          <div class="quick-collab-section-head">
            <h3 class="quick-collab-section-title">添加智能体</h3>
            <label class="quick-collab-sub-toggle"><input type="checkbox" /><span>显示外部子会话</span></label>
          </div>
          <div class="quick-collab-tabs" role="tablist">
            <button type="button" class="quick-collab-tab is-active">当前子会话 (70)</button>
            <button type="button" class="quick-collab-tab">本机其他项目 (10)</button>
            <button type="button" class="quick-collab-tab">跨设备会话 (29)</button>
          </div>
          <input class="quick-collab-search-input" placeholder="搜索设备、会话或子会话..." />
          <div class="quick-collab-candidate-list" id="cand-list">
            <div class="quick-collab-parent-group">
              <button type="button" class="quick-collab-expand-btn is-current-subs" aria-expanded="false" data-testid="cur-toggle">▸ 70 个子会话</button>
              <div id="sub-rows" hidden>${subRows}</div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
  <script>
    const btn = document.querySelector('[data-testid="cur-toggle"]');
    const rows = document.getElementById('sub-rows');
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('aria-expanded') !== 'true';
      btn.setAttribute('aria-expanded', String(next));
      btn.textContent = (next ? '▾' : '▸') + ' 70 个子会话';
      rows.hidden = !next;
    });
    document.querySelector('[data-testid="close-btn"]').addEventListener('click', () => {
      document.querySelector('[data-testid="quick-collab-modal"]').remove();
    });
  </script>
</body>
</html>`;
  }

  for (const theme of ['dark', 'light'] as const) {
    it(`keeps header/close button below safe area, above mobile-server-bar, and scrolls 70 sub-sessions cleanly (${theme})`, { timeout: 35000 }, async () => {
      if (!executablePath) return;

      const browser = await chromium.launch({
        executablePath,
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });
      try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.setContent(buildModalHtml(theme), { waitUntil: 'load' });

        // Expand 70 sub-sessions and verify full safe-area + stacking + scroll behavior
        const collapsedState = await page.evaluate(() => {
          const toggle = document.querySelector('[data-testid="cur-toggle"]') as HTMLButtonElement;
          const rows = document.getElementById('sub-rows')!;
          return {
            expanded: toggle.getAttribute('aria-expanded'),
            hidden: rows.hidden,
          };
        });
        expect(collapsedState).toEqual({ expanded: 'false', hidden: true });

        await page.click('[data-testid="cur-toggle"]');

        const metrics = await page.evaluate(() => {
          const backdrop = document.querySelector('[data-testid="quick-collab-modal"]') as HTMLElement;
          const card = backdrop.querySelector('.quick-collab-modal-card') as HTMLElement;
          const header = backdrop.querySelector('.quick-collab-modal-header') as HTMLElement;
          const closeBtn = backdrop.querySelector('[data-testid="close-btn"]') as HTMLButtonElement;
          const body = backdrop.querySelector('[data-testid="modal-body"]') as HTMLElement;
          const bar = document.querySelector('[data-testid="mobile-server-bar"]') as HTMLElement;

          const cardRect = card.getBoundingClientRect();
          const headerRect = header.getBoundingClientRect();
          const closeRect = closeBtn.getBoundingClientRect();
          const barZ = Number(getComputedStyle(bar).zIndex);
          const modalZ = Number(getComputedStyle(backdrop).zIndex);
          const closeCs = getComputedStyle(closeBtn);
          const bodyCs = getComputedStyle(body);
          const hit = document.elementFromPoint(
            closeRect.left + closeRect.width / 2,
            closeRect.top + closeRect.height / 2,
          );
          const headerTopBefore = headerRect.top;
          body.scrollTop = 1200;
          const scrollTopAfter = body.scrollTop;
          const headerTopAfter = header.getBoundingClientRect().top;
          const closeAfter = closeBtn.getBoundingClientRect();
          const hitAfter = document.elementFromPoint(
            closeAfter.left + closeAfter.width / 2,
            closeAfter.top + closeAfter.height / 2,
          );

          return {
            barZ,
            modalZ,
            cardTop: cardRect.top,
            cardBottom: cardRect.bottom,
            closeWidth: closeRect.width,
            closeHeight: closeRect.height,
            closeTop: closeRect.top,
            closeRight: closeRect.right,
            closeBorderWidth: parseFloat(closeCs.borderTopWidth),
            closeBg: closeCs.backgroundColor,
            hitIsClose: hit === closeBtn,
            hitAfterIsClose: hitAfter === closeBtn,
            overflowY: bodyCs.overflowY,
            flexShrinkHeader: getComputedStyle(header).flexShrink,
            scrollHeight: body.scrollHeight,
            clientHeight: body.clientHeight,
            scrollTopAfter,
            headerTopBefore,
            headerTopAfter,
            bodyPaddingBottom: parseFloat(bodyCs.paddingBottom),
          };
        });

        expect(metrics.modalZ).toBeGreaterThan(metrics.barZ);
        expect(metrics.modalZ).toBeGreaterThan(7000);
        expect(metrics.modalZ).toBeLessThan(10010);
        expect(metrics.cardTop).toBeGreaterThanOrEqual(59); // 47px --sat + 12px clearance
        expect(metrics.cardBottom).toBeLessThanOrEqual(844);
        expect(metrics.closeWidth).toBeGreaterThanOrEqual(36);
        expect(metrics.closeHeight).toBeGreaterThanOrEqual(36);
        expect(metrics.closeTop).toBeGreaterThanOrEqual(59);
        expect(metrics.closeRight).toBeLessThanOrEqual(390);
        expect(metrics.closeBorderWidth).toBeGreaterThanOrEqual(1);
        expect(metrics.closeBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(metrics.hitIsClose).toBe(true);
        expect(metrics.hitAfterIsClose).toBe(true);
        expect(metrics.flexShrinkHeader).toBe('0');
        expect(metrics.overflowY).toBe('auto');
        expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
        expect(metrics.scrollTopAfter).toBeGreaterThan(500);
        expect(Math.abs(metrics.headerTopAfter - metrics.headerTopBefore)).toBeLessThanOrEqual(1);
        expect(metrics.bodyPaddingBottom).toBeGreaterThanOrEqual(50); // 16px + 34px --sab

        await page.click('[data-testid="close-btn"]');
        expect(await page.locator('[data-testid="quick-collab-modal"]').count()).toBe(0);
      } finally {
        await browser.close();
      }
    });
  }
});
