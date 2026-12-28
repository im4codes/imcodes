/**
 * @vitest-environment node
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

const TEST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0f172a;font-family:system-ui,-apple-system,sans-serif;">
  <div id="root"></div>
</body>
</html>`;

describe('FileBrowser collapsed & compact breadcrumb Chromium layout', () => {
  it('keeps first, ellipsis, parent, active segment, Copy, and Quote+badge cleanly visible at 320px mobile and 280px narrow panel', { timeout: 40000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const sharedDir = resolve(webDir, '../shared');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const fbPath = resolve(webDir, 'src/components/FileBrowser.tsx');

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { FileBrowser } from ${JSON.stringify(fbPath)};

          function makeMockWs(initialPath, files) {
            const handlers = new Set();
            return {
              connected: true,
              onMessage: (fn) => {
                handlers.add(fn);
                return () => handlers.delete(fn);
              },
              fsListDir: (path) => {
                const reqId = 'req-1';
                queueMicrotask(() => {
                  for (const fn of handlers) {
                    fn({
                      type: 'fs.ls_response',
                      requestId: reqId,
                      path,
                      resolvedPath: path,
                      status: 'ok',
                      entries: files,
                    });
                  }
                });
                return reqId;
              },
              fsMkdir: () => 'mkdir-1',
              fsWriteFile: () => 'write-1',
              fsRename: () => 'rename-1',
              fsDelete: () => 'delete-1',
              fsReadFile: () => 'read-1',
              fsGitStatus: () => 'git-1',
              fsGitDiff: () => 'diff-1',
              fsGitDiffFile: () => 'diff-file-1',
            };
          }

          window.__mountFileBrowserPanel = ({ widthPx, path, fileCount = 12 }) => {
            const root = document.getElementById('root');
            render(null, root);
            const files = Array.from({ length: fileCount }, (_, idx) => ({
              name: 'file-' + (idx + 1) + '.txt',
              isDir: false,
            }));
            const ws = makeMockWs(path, files);
            render(
              h('div', { style: { width: widthPx + 'px', height: '420px', display: 'flex', flexDirection: 'column' } },
                h(FileBrowser, {
                  ws,
                  mode: 'file-multi',
                  layout: 'panel',
                  initialPath: path,
                  onConfirm: () => {},
                }),
              ),
              root,
            );
          };
        `,
        resolveDir: webDir,
        loader: 'ts',
      },
      bundle: true,
      write: false,
      platform: 'browser',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      alias: { '@shared': sharedDir, '@enterprise': resolve(webDir, 'src/enterprise/noop.ts') },
      plugins: [
        {
          name: 'stub-modules',
          setup(b) {
            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'stub-i18n' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-i18n' }, () => ({
              contents: `
                export function useTranslation() {
                  return {
                    t: (k, opts) => {
                      if (k === 'file_browser.insert') return 'Insert ' + (opts?.count ?? 0);
                      if (k === 'file_browser.selected_count') return (opts?.count ?? 0) + ' selected';
                      if (k === 'fileBrowser.copyPath') return 'Copy path';
                      if (k === 'fileBrowser.copied') return 'Copied!';
                      if (k === 'common.select') return 'Select';
                      return k;
                    },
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

    const script = compiled.outputFiles[0].text;
    const browser = await chromium.launch();
    try {
      const deepWinCjkPath = 'C:\\工作空间\\第一层目录\\第二层目录\\相当长的一个中文父级文件夹\\当前活动中的非常长中文目录';
      const compact3Path = 'C:\\相当长的一个中文父级文件夹\\当前活动中的非常长中文目录';

      const measureScenario = async (viewport: { width: number; height: number }, panelWidth: number, path: string) => {
        const page = await browser.newPage({ viewport, hasTouch: viewport.width <= 360 });
        await page.setContent(TEST_HTML);
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: script });
        await page.evaluate(({ panelWidth: w, path: p }) => {
          (window as unknown as { __mountFileBrowserPanel: (opts: { widthPx: number; path: string }) => void }).__mountFileBrowserPanel({
            widthPx: w,
            path: p,
          });
        }, { panelWidth, path });

        await page.waitForFunction(() => document.querySelectorAll('.fb-node input[type="checkbox"]').length >= 12);
        await page.evaluate(() => {
          const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('.fb-node input[type="checkbox"]'))
            .filter((b) => b.closest('.fb-node')?.textContent?.includes('file-'));
          for (const box of boxes) box.click();
        });
        await page.waitForSelector('[data-testid="fb-breadcrumb-confirm-count"]');

        const metrics = await page.evaluate(() => {
          const row = document.querySelector('.fb-breadcrumb-row') as HTMLElement;
          const segsWrap = document.querySelector('.fb-breadcrumb-segments') as HTMLElement;
          const segs = Array.from(document.querySelectorAll<HTMLElement>('.fb-breadcrumb-seg'));
          const ellipsis = document.querySelector<HTMLElement>('[data-testid="fb-breadcrumb-ellipsis"]');
          const copyBtn = document.querySelector<HTMLElement>('[data-testid="fb-breadcrumb-copy-btn"]');
          const confirmBtn = document.querySelector<HTMLElement>('[data-testid="fb-breadcrumb-confirm-btn"]');
          const confirmCount = document.querySelector<HTMLElement>('[data-testid="fb-breadcrumb-confirm-count"]');
          const rowRect = row.getBoundingClientRect();
          const wrapRect = segsWrap.getBoundingClientRect();
          return {
            hasFooter: Boolean(document.querySelector('.fb-footer')),
            scrollWidth: segsWrap.scrollWidth,
            clientWidth: segsWrap.clientWidth,
            ellipsisVisible: ellipsis ? ellipsis.getBoundingClientRect().width > 0 : false,
            countText: confirmCount?.textContent ?? null,
            copyStyle: copyBtn ? getComputedStyle(copyBtn).display : null,
            confirmStyle: confirmBtn ? getComputedStyle(confirmBtn).display : null,
            copyRect: copyBtn?.getBoundingClientRect(),
            confirmRect: confirmBtn?.getBoundingClientRect(),
            rowRect,
            wrapRect,
            segments: segs.map((el) => {
              const r = el.getBoundingClientRect();
              return {
                text: el.textContent,
                title: el.getAttribute('title'),
                width: r.width,
                left: r.left,
                right: r.right,
                isActive: el.classList.contains('active'),
              };
            }),
          };
        });

        // Verify expanding via ellipsis transitions to horizontal scroll and exposes intermediate segments
        let expandedMetrics: { ellipsisGone: boolean; segCount: number; overflowsForScroll: boolean } | null = null;
        if (metrics.ellipsisVisible) {
          await page.click('[data-testid="fb-breadcrumb-ellipsis"]');
          expandedMetrics = await page.evaluate(() => {
            const segsWrap = document.querySelector('.fb-breadcrumb-segments') as HTMLElement;
            return {
              ellipsisGone: !document.querySelector('[data-testid="fb-breadcrumb-ellipsis"]'),
              segCount: document.querySelectorAll('.fb-breadcrumb-seg').length,
              overflowsForScroll: segsWrap.scrollWidth > segsWrap.clientWidth,
            };
          });
        }

        await page.close();
        return { metrics, expandedMetrics };
      };

      // 1. 320px mobile viewport with collapsed deep CJK + Windows root + 12-item badge
      const mobileDeep = await measureScenario({ width: 320, height: 640 }, 320, deepWinCjkPath);
      expect(mobileDeep.metrics.hasFooter).toBe(false);
      expect(mobileDeep.metrics.countText).toBe('12');
      expect(mobileDeep.metrics.ellipsisVisible).toBe(true);
      expect(mobileDeep.metrics.scrollWidth).toBeLessThanOrEqual(mobileDeep.metrics.clientWidth + 1);
      expect(mobileDeep.metrics.segments.length).toBe(3);
      for (const seg of mobileDeep.metrics.segments) {
        expect(seg.width).toBeGreaterThanOrEqual(16);
        expect(seg.left).toBeGreaterThanOrEqual(mobileDeep.metrics.wrapRect.left - 1);
        expect(seg.right).toBeLessThanOrEqual(mobileDeep.metrics.wrapRect.right + 1);
      }
      expect(mobileDeep.metrics.copyStyle).not.toBe('none');
      expect(mobileDeep.metrics.confirmStyle).not.toBe('none');
      expect(mobileDeep.metrics.copyRect!.right).toBeLessThanOrEqual(mobileDeep.metrics.rowRect.right + 1);
      expect(mobileDeep.metrics.confirmRect!.right).toBeLessThanOrEqual(mobileDeep.metrics.rowRect.right + 1);
      expect(mobileDeep.expandedMetrics).toEqual({ ellipsisGone: true, segCount: 6, overflowsForScroll: true });

      // 2. 280px narrow desktop panel with collapsed deep CJK + Windows root + 12-item badge
      const desktopNarrowDeep = await measureScenario({ width: 1280, height: 800 }, 280, deepWinCjkPath);
      expect(desktopNarrowDeep.metrics.hasFooter).toBe(false);
      expect(desktopNarrowDeep.metrics.countText).toBe('12');
      expect(desktopNarrowDeep.metrics.ellipsisVisible).toBe(true);
      expect(desktopNarrowDeep.metrics.scrollWidth).toBeLessThanOrEqual(desktopNarrowDeep.metrics.clientWidth + 1);
      for (const seg of desktopNarrowDeep.metrics.segments) {
        expect(seg.width).toBeGreaterThanOrEqual(16);
        expect(seg.left).toBeGreaterThanOrEqual(desktopNarrowDeep.metrics.wrapRect.left - 1);
        expect(seg.right).toBeLessThanOrEqual(desktopNarrowDeep.metrics.wrapRect.right + 1);
      }
      expect(desktopNarrowDeep.metrics.confirmRect!.right).toBeLessThanOrEqual(desktopNarrowDeep.metrics.rowRect.right + 1);

      // 3. 280px narrow desktop panel with 3-segment long CJK path (non-collapsed compact class)
      const desktopNarrow3Seg = await measureScenario({ width: 1280, height: 800 }, 280, compact3Path);
      expect(desktopNarrow3Seg.metrics.ellipsisVisible).toBe(false);
      expect(desktopNarrow3Seg.metrics.scrollWidth).toBeLessThanOrEqual(desktopNarrow3Seg.metrics.clientWidth + 1);
      for (const seg of desktopNarrow3Seg.metrics.segments) {
        expect(seg.width).toBeGreaterThanOrEqual(16);
        expect(seg.left).toBeGreaterThanOrEqual(desktopNarrow3Seg.metrics.wrapRect.left - 1);
        expect(seg.right).toBeLessThanOrEqual(desktopNarrow3Seg.metrics.wrapRect.right + 1);
      }
    } finally {
      await browser.close();
    }
  });
});
