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
  <div id="spacer" style="height:240px;"></div>
  <div id="root"></div>
</body>
</html>`;

describe('DeliverableFileBrowserWindow production host in Chromium', () => {
  it('stays clickable above mobile CloudDocs (8520) and desktop maximized CloudDocs (9990), keeps preview on top, resolves relative paths, forces Files tab over rcc_fb_tab=changes, and auto-scrolls/highlights across dark/light themes', { timeout: 60000 }, async () => {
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
    const lightCss = readStylesheetWithImports(resolve(webDir, 'src/styles-light.css'));
    const fbPath = resolve(webDir, 'src/components/FileBrowser.tsx');
    const winPath = resolve(webDir, 'src/components/DeliverableFileBrowserWindow.tsx');
    const fpPath = resolve(webDir, 'src/components/FloatingPanel.tsx');
    const utilPath = resolve(webDir, 'src/util/deliverable-file-reveal.ts');
    const delivSharedPath = resolve(sharedDir, 'deliverables.ts');

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { useState } from 'preact/hooks';
          import { FileBrowser } from ${JSON.stringify(fbPath)};
          import { DeliverableFileBrowserWindow } from ${JSON.stringify(winPath)};
          import { FloatingPanel } from ${JSON.stringify(fpPath)};
          import {
            resolveDeliverableFileBrowserZIndex,
            resolveDeliverableRevealPaths,
            resolveFilePreviewOverRevealZIndex,
          } from ${JSON.stringify(utilPath)};
          import { DELIVERABLE_ITEM_KINDS } from ${JSON.stringify(delivSharedPath)};

          function makeMockWs(map, aliases = {}) {
            const handlers = new Set();
            let seq = 0;
            return {
              connected: true,
              onMessage: (fn) => {
                handlers.add(fn);
                return () => handlers.delete(fn);
              },
              fsListDir: (dirPath) => {
                const reqId = 'req-' + (++seq);
                const resolved = aliases[dirPath] || dirPath;
                const entries = map[resolved] || [];
                queueMicrotask(() => {
                  for (const fn of handlers) {
                    fn({
                      type: 'fs.ls_response',
                      requestId: reqId,
                      path: dirPath,
                      resolvedPath: resolved,
                      status: 'ok',
                      entries,
                    });
                  }
                });
                return reqId;
              },
              fsGitStatus: () => null,
              fsGitDiff: () => null,
              fsReadFile: (p) => {
                const reqId = 'read-' + (++seq);
                queueMicrotask(() => {
                  for (const fn of handlers) {
                    fn({ type: 'fs.read_response', requestId: reqId, path: p, status: 'ok', content: 'preview ok' });
                  }
                });
                return reqId;
              },
            };
          }

          window.__mountProdHost = ({
            isMobile,
            cloudDocsMaximized = false,
            theme = 'dark',
            initialReveal,
            entriesByPath,
            aliases = {},
          }) => {
            document.documentElement.setAttribute('data-theme', theme);
            const root = document.getElementById('root');
            render(null, root);
            const ws = makeMockWs(entriesByPath, aliases);
            let nonce = 1;

            function Host() {
              const [reveal, setReveal] = useState(initialReveal ? { ...initialReveal, nonce } : null);
              const [previewPath, setPreviewPath] = useState(null);
              const [previewOwnerNonce, setPreviewOwnerNonce] = useState(null);
              const [cloudDocsClicks, setCloudDocsClicks] = useState(0);

              window.__triggerReveal = (rawPath, baseDir, kind = DELIVERABLE_ITEM_KINDS.LOCAL_FILE) => {
                const resolved = resolveDeliverableRevealPaths(rawPath, kind, baseDir);
                setPreviewOwnerNonce(null);
                setReveal({ dir: resolved.dir, highlightPath: resolved.highlightPath, rootPath: baseDir, nonce: ++nonce });
              };
              window.__openStandalonePreview = (p) => {
                setPreviewOwnerNonce(null);
                setPreviewPath(p);
              };
              window.__getCloudDocsClicks = () => cloudDocsClicks;

              const cloudDocsZ = isMobile ? 6520 : 5102;
              const revealZ = resolveDeliverableFileBrowserZIndex({
                isMobile,
                stackZIndex: isMobile ? 6540 : 7020,
                cloudDocsOpen: true,
                cloudDocsZIndex: cloudDocsZ,
                cloudDocsFullViewportMaximized: cloudDocsMaximized,
              });
              const previewZ = resolveFilePreviewOverRevealZIndex(
                isMobile ? 6500 : 7030,
                revealZ,
                Boolean(reveal) && previewOwnerNonce === reveal.nonce,
                isMobile,
              );

              return h('div', null,
                h(FloatingPanel, {
                  id: 'cloud-docs',
                  title: 'Cloud Docs',
                  zIndex: cloudDocsZ,
                  enableMaximize: true,
                  maximizeFullViewport: true,
                  desktopLayoutCapable: !isMobile,
                  isMaximized: cloudDocsMaximized,
                  onClose: () => {},
                }, h('button', {
                  type: 'button',
                  'data-testid': 'cloud-docs-surface-btn',
                  style: { width: '100%', height: '100%', background: '#1e293b', color: '#fff', border: 0 },
                  onClick: () => setCloudDocsClicks((n) => n + 1),
                }, 'Cloud Docs Body')),
                reveal ? h(DeliverableFileBrowserWindow, {
                  request: reveal,
                  ws,
                  titleLabel: 'Files',
                  closeLabel: 'Close',
                  changesRootPath: reveal.rootPath || '/home/alice/repo',
                  scopeToSessionRoot: false,
                  readOnly: false,
                  canShare: true,
                  isMobile,
                  zIndex: revealZ,
                  isMaximized: false,
                  desktopLayoutCapable: !isMobile,
                  onFocus: () => setPreviewOwnerNonce(null),
                  onToggleMaximized: () => {},
                  onClose: () => setReveal(null),
                  onConfirm: () => {},
                  onPreviewFile: (req) => {
                    setPreviewOwnerNonce(reveal.nonce);
                    setPreviewPath(req.path);
                  },
                  FileBrowserComponent: FileBrowser,
                }) : null,
                previewPath ? h(FloatingPanel, {
                  id: 'file-preview',
                  title: 'Preview',
                  zIndex: previewZ,
                  onClose: () => {
                    setPreviewOwnerNonce(null);
                    setPreviewPath(null);
                  },
                }, h('div', { 'data-testid': 'preview-body' }, previewPath)) : null,
              );
            }

            render(h(Host, null), root);
          };
        `,
        resolveDir: webDir,
        loader: 'tsx',
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      write: false,
      jsx: 'automatic',
      jsxImportSource: 'preact',
      plugins: [
        {
          name: 'stub-modules',
          setup(b) {
            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'stub-i18n' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-i18n' }, () => ({
              contents: `
                export function useTranslation() {
                  return { t: (k) => k, i18n: { language: 'en' } };
                }
              `,
              loader: 'js',
            }));
          },
        },
        nodeBuiltinBrowserStubPlugin(),
      ],
      define: { 'process.env.NODE_ENV': '"test"' },
      alias: { '@shared': sharedDir, '@enterprise': resolve(webDir, 'src/enterprise/noop.ts') },
    });

    const js = compiled.outputFiles[0]!.text;
    const browser = await chromium.launch({ headless: true });
    try {
      const targetName = 'report "v2" (final) 中文.pdf';
      const files120 = Array.from({ length: 120 }, (_, i) => ({
        name: i === 114 ? targetName : `file-${String(i).padStart(3, '0')}.txt`,
        path: `/home/alice/repo/docs/${i === 114 ? targetName : `file-${String(i).padStart(3, '0')}.txt`}`,
        isDir: false,
      }));
      const targetPath = `/home/alice/repo/docs/${targetName}`;

      // 1. REAL iPhone UA mobile context: CloudDocs FloatingPanel (8520) vs DeliverableFileBrowserWindow
      const mobileContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      });
      const mPage = await mobileContext.newPage();
      await mPage.route('http://127.0.0.1/**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: TEST_HTML }));
      await mPage.goto('http://127.0.0.1/');
      await mPage.addStyleTag({ content: css });
      await mPage.addStyleTag({ content: lightCss });
      await mPage.addScriptTag({ content: js });

      const mobileCheck = await mPage.evaluate(async ({ targetPath: tp, files120: files }) => {
        localStorage.setItem('rcc_fb_tab', 'changes');
        (window as unknown as { __mountProdHost: (opts: unknown) => void }).__mountProdHost({
          isMobile: true,
          theme: 'dark',
          initialReveal: { dir: '/home/alice/repo/docs', highlightPath: tp, rootPath: '/home/alice/repo' },
          entriesByPath: { '/home/alice/repo/docs': files },
        });
        await new Promise((r) => setTimeout(r, 300));
        const cloudDocsEl = document.querySelector('[data-testid="floating-panel-cloud-docs"]') as HTMLElement;
        const revealEl = document.querySelector('[data-testid="deliverable-file-browser-window"]') as HTMLElement;
        const row = Array.from(document.querySelectorAll<HTMLElement>('[data-path]')).find((el) => el.getAttribute('data-path') === tp)!;
        const closeBtn = revealEl.querySelector('.fb-close') as HTMLElement;
        const rowRect = row.getBoundingClientRect();
        const closeRect = closeBtn.getBoundingClientRect();
        const hitRow = document.elementFromPoint(rowRect.left + rowRect.width / 2, rowRect.top + rowRect.height / 2);
        const hitClose = document.elementFromPoint(closeRect.left + closeRect.width / 2, closeRect.top + closeRect.height / 2);
        const tabs = Array.from(revealEl.querySelectorAll('.fb-panel-tab'));
        const tree = revealEl.querySelector('.fb-tree') as HTMLElement;
        return {
          cloudDocsZ: Number.parseInt(getComputedStyle(cloudDocsEl).zIndex, 10),
          revealZ: Number.parseInt(getComputedStyle(revealEl).zIndex, 10),
          hitRowInReveal: revealEl.contains(hitRow),
          hitCloseInReveal: revealEl.contains(hitClose),
          filesTabActive: tabs[0]?.classList.contains('active') ?? false,
          changesTabPresent: tabs.length === 2,
          savedTab: localStorage.getItem('rcc_fb_tab'),
          hasHighlight: row.classList.contains('is-highlight-target'),
          hasCheckbox: Boolean(row.querySelector('input[type="checkbox"]')),
          scrollTop: tree.scrollTop,
          windowScrollY: window.scrollY,
        };
      }, { targetPath, files120 });

      expect(mobileCheck.cloudDocsZ).toBe(8520);
      expect(mobileCheck.revealZ).toBeGreaterThan(mobileCheck.cloudDocsZ);
      expect(mobileCheck.revealZ).toBeLessThan(20000);
      expect(mobileCheck.hitRowInReveal).toBe(true);
      expect(mobileCheck.hitCloseInReveal).toBe(true);
      expect(mobileCheck.filesTabActive).toBe(true);
      expect(mobileCheck.changesTabPresent).toBe(true);
      expect(mobileCheck.savedTab).toBe('changes');
      expect(mobileCheck.hasHighlight).toBe(true);
      expect(mobileCheck.hasCheckbox).toBe(false);
      expect(mobileCheck.scrollTop).toBeGreaterThan(0);
      expect(mobileCheck.windowScrollY).toBe(0);

      // Click target row -> file preview opens strictly ABOVE deliverable file browser!
      const mobilePreviewCheck = await mPage.evaluate(async ({ targetPath: tp }) => {
        const row = Array.from(document.querySelectorAll<HTMLElement>('[data-path]')).find((el) => el.getAttribute('data-path') === tp)!;
        row.click();
        await new Promise((r) => setTimeout(r, 150));
        const revealEl = document.querySelector('[data-testid="deliverable-file-browser-window"]') as HTMLElement;
        const previewEl = document.querySelector('[data-testid="floating-panel-file-preview"]') as HTMLElement;
        const previewZ = Number.parseInt(getComputedStyle(previewEl).zIndex, 10);
        const revealZ = Number.parseInt(getComputedStyle(revealEl).zIndex, 10);
        // Close preview, then close reveal window, then click CloudDocs to verify it stays interactive.
        (previewEl.querySelector('.floating-panel-titlebar button') as HTMLElement).click();
        await new Promise((r) => setTimeout(r, 100));
        const revealStillOpen = Boolean(document.querySelector('[data-testid="deliverable-file-browser-window"]'));
        (revealEl.querySelector('.fb-close') as HTMLElement).click();
        await new Promise((r) => setTimeout(r, 100));
        const cloudBtn = document.querySelector('[data-testid="cloud-docs-surface-btn"]') as HTMLElement;
        cloudBtn.click();
        await new Promise((r) => setTimeout(r, 50));
        return {
          previewZ,
          revealZ,
          revealStillOpen,
          revealClosed: !document.querySelector('[data-testid="deliverable-file-browser-window"]'),
          cloudDocsClicks: (window as unknown as { __getCloudDocsClicks: () => number }).__getCloudDocsClicks(),
        };
      }, { targetPath });

      expect(mobilePreviewCheck.previewZ).toBeGreaterThan(mobilePreviewCheck.revealZ);
      expect(mobilePreviewCheck.previewZ).toBeLessThan(20000);
      expect(mobilePreviewCheck.revealStillOpen).toBe(true);
      expect(mobilePreviewCheck.revealClosed).toBe(true);
      expect(mobilePreviewCheck.cloudDocsClicks).toBe(1);
      await mobileContext.close();

      // 2. Desktop viewport: maximized full-viewport CloudDocs (9990) + relative reveal + light theme + repeat reveal
      const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const dPage = await desktopContext.newPage();
      await dPage.route('http://127.0.0.1/**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: TEST_HTML }));
      await dPage.goto('http://127.0.0.1/');
      await dPage.addStyleTag({ content: css });
      await dPage.addStyleTag({ content: lightCss });
      await dPage.addScriptTag({ content: js });

      const desktopCheck = await dPage.evaluate(async ({ files120: files, targetPath: tp }) => {
        (window as unknown as { __mountProdHost: (opts: unknown) => void }).__mountProdHost({
          isMobile: false,
          cloudDocsMaximized: true,
          theme: 'light',
          initialReveal: null,
          entriesByPath: {
            '/home/alice/repo/docs': files,
            '/home/alice/repo/sub': [{ name: 'nested.md', path: '/home/alice/repo/sub/nested.md', isDir: false }],
          },
        });
        const trigger = (window as unknown as { __triggerReveal: (raw: string, base: string) => void }).__triggerReveal;
        // Relative subdir path resolved via resolveDeliverableRevealPaths
        trigger('sub/nested.md', '/home/alice/repo');
        await new Promise((r) => setTimeout(r, 250));
        const cloudEl = document.querySelector('[data-testid="floating-panel-cloud-docs"]') as HTMLElement;
        const winEl = document.querySelector('[data-testid="floating-panel-deliverable-filebrowser"]') as HTMLElement;
        const nestedRow = Array.from(winEl.querySelectorAll<HTMLElement>('[data-path]')).find((el) => el.getAttribute('data-path') === '/home/alice/repo/sub/nested.md')!;
        const rRect = nestedRow.getBoundingClientRect();
        const hitFirst = document.elementFromPoint(rRect.left + rRect.width / 2, rRect.top + rRect.height / 2);
        const hitFirstInReveal = winEl.contains(hitFirst);
        const firstHighlighted = nestedRow.classList.contains('is-highlight-target');
        const firstShadow = getComputedStyle(nestedRow).boxShadow;

        // Repeat reveal to a different relative file inside a 120-entry list
        trigger('docs/' + tp.split('/').pop()!, '/home/alice/repo');
        await new Promise((r) => setTimeout(r, 250));
        const secondRow = Array.from(winEl.querySelectorAll<HTMLElement>('[data-path]')).find((el) => el.getAttribute('data-path') === tp)!;
        const tree = winEl.querySelector('.fb-tree') as HTMLElement;
        return {
          cloudZ: Number.parseInt(getComputedStyle(cloudEl).zIndex, 10),
          revealZ: Number.parseInt(getComputedStyle(winEl).zIndex, 10),
          hitFirstInReveal,
          firstHighlighted,
          firstShadow,
          secondHighlighted: secondRow.classList.contains('is-highlight-target'),
          secondScrollTop: tree.scrollTop,
        };
      }, { files120, targetPath });

      expect(desktopCheck.cloudZ).toBe(9990);
      expect(desktopCheck.revealZ).toBeGreaterThan(desktopCheck.cloudZ);
      expect(desktopCheck.revealZ).toBeLessThan(20000);
      expect(desktopCheck.hitFirstInReveal).toBe(true);
      expect(desktopCheck.firstHighlighted).toBe(true);
      expect(desktopCheck.firstShadow).not.toBe('none');
      expect(desktopCheck.secondHighlighted).toBe(true);
      expect(desktopCheck.secondScrollTop).toBeGreaterThan(0);

      // 3. P0 #3 regression: standalone preview opened BEFORE reveal, and preview opened FROM reveal A
      // must NOT stay trapped above a subsequently opened reveal B.
      const stackingCheck = await dPage.evaluate(async ({ files120: files, targetPath: tp }) => {
        (window as unknown as { __mountProdHost: (opts: unknown) => void }).__mountProdHost({
          isMobile: false,
          cloudDocsMaximized: true,
          theme: 'dark',
          initialReveal: null,
          entriesByPath: {
            '/home/alice/repo/docs': files,
            '/home/alice/repo/sub': [{ name: 'nested.md', path: '/home/alice/repo/sub/nested.md', isDir: false }],
          },
        });
        const openStandalone = (window as unknown as { __openStandalonePreview: (p: string) => void }).__openStandalonePreview;
        const trigger = (window as unknown as { __triggerReveal: (raw: string, base: string) => void }).__triggerReveal;

        // Case A: open ordinary standalone preview FIRST, then open reveal A.
        openStandalone('/home/alice/repo/old.txt');
        await new Promise((r) => setTimeout(r, 100));
        trigger('sub/nested.md', '/home/alice/repo');
        await new Promise((r) => setTimeout(r, 250));
        const winA = document.querySelector('[data-testid="floating-panel-deliverable-filebrowser"]') as HTMLElement;
        const rowA = Array.from(winA.querySelectorAll<HTMLElement>('[data-path]')).find((el) => el.getAttribute('data-path') === '/home/alice/repo/sub/nested.md')!;
        const rectA = rowA.getBoundingClientRect();
        const hitA = document.elementFromPoint(rectA.left + rectA.width / 2, rectA.top + rectA.height / 2);
        const caseARevealOnTop = winA.contains(hitA);
        const previewA = document.querySelector('[data-testid="floating-panel-file-preview"]') as HTMLElement;
        const caseAZ = { reveal: Number.parseInt(getComputedStyle(winA).zIndex, 10), preview: Number.parseInt(getComputedStyle(previewA).zIndex, 10) };

        // Case B: click rowA inside reveal A to open preview FROM reveal A -> preview MUST sit above reveal A.
        rowA.click();
        await new Promise((r) => setTimeout(r, 150));
        const previewFromA = document.querySelector('[data-testid="floating-panel-file-preview"]') as HTMLElement;
        const caseBZPreviewAboveA = Number.parseInt(getComputedStyle(previewFromA).zIndex, 10) > Number.parseInt(getComputedStyle(winA).zIndex, 10);

        // Now trigger reveal B -> reveal B MUST come strictly above the stale preview from reveal A.
        trigger('docs/' + tp.split('/').pop()!, '/home/alice/repo');
        await new Promise((r) => setTimeout(r, 250));
        const winB = document.querySelector('[data-testid="floating-panel-deliverable-filebrowser"]') as HTMLElement;
        const rowB = Array.from(winB.querySelectorAll<HTMLElement>('[data-path]')).find((el) => el.getAttribute('data-path') === tp)!;
        const rectB = rowB.getBoundingClientRect();
        const hitB = document.elementFromPoint(rectB.left + rectB.width / 2, rectB.top + rectB.height / 2);
        const caseBRevealBOnTop = winB.contains(hitB);
        const previewAfterB = document.querySelector('[data-testid="floating-panel-file-preview"]') as HTMLElement;
        const caseBZAfterB = { reveal: Number.parseInt(getComputedStyle(winB).zIndex, 10), preview: Number.parseInt(getComputedStyle(previewAfterB).zIndex, 10) };

        return { caseARevealOnTop, caseAZ, caseBZPreviewAboveA, caseBRevealBOnTop, caseBZAfterB };
      }, { files120, targetPath });

      expect(stackingCheck.caseARevealOnTop).toBe(true);
      expect(stackingCheck.caseAZ.reveal).toBeGreaterThan(stackingCheck.caseAZ.preview);
      expect(stackingCheck.caseBZPreviewAboveA).toBe(true);
      expect(stackingCheck.caseBRevealBOnTop).toBe(true);
      expect(stackingCheck.caseBZAfterB.reveal).toBeGreaterThan(stackingCheck.caseBZAfterB.preview);
      await desktopContext.close();
    } finally {
      await browser.close();
    }
  });
});
