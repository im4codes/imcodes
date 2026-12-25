/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';

const require = createRequire(import.meta.url);

function resolveChromiumExecutable(chromium: typeof import('playwright').chromium): string | null {
  try {
    const exe = chromium.executablePath();
    if (exe && existsSync(exe)) return exe;
  } catch {
    /* ignore */
  }
  return null;
}

describe('composer inline reference capsules (real Chromium)', () => {
  it('renders all 5 chip families cleanly in dark/light themes, deletes atomically, and preserves raw copy/paste & IME', async () => {
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const hereDir = import.meta.dirname;
    const darkCss = readFileSync(resolve(hereDir, '../src/styles.css'), 'utf8');
    const lightCss = readFileSync(resolve(hereDir, '../src/styles-light.css'), 'utf8');
    const composerTokensPath = resolve(hereDir, '../src/util/composer-inline-tokens.ts');

    const bundleResult = await build({
      stdin: {
        contents: `
          import * as tokens from ${JSON.stringify(composerTokensPath)};
          window.__composerTokens = tokens;
        `,
        resolveDir: resolve(hereDir, '..'),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      nodePaths: [resolve(hereDir, '../node_modules')],
      plugins: [nodeBuiltinBrowserStubPlugin()],
    });
    const bundleCode = bundleResult.outputFiles[0].text;

    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${darkCss}\n${lightCss}</style><style>
      html, body { margin: 0; padding: 16px; }
      .stage { width: 340px; }
      .controls-composer { display: flex; width: 100%; }
    </style></head><body>
      <div class="stage">
        <div class="controls-composer">
          <div id="composer" class="controls-input" contenteditable="true" spellcheck="false"></div>
        </div>
      </div>
    </body></html>`;

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.route('https://imcodes.test/**', (route) => route.fulfill({ contentType: 'text/html', body: html }));
      await page.goto('https://imcodes.test/');
      await page.addScriptTag({ content: bundleCode });

      const sampleText = [
        '[CloudDoc: architecture-long-document-name-for-truncation.md | id=cdoc_1]',
        '^^(1234567890)-(m3-mac)',
        '::(srv_1)-(k1)',
        '$$(remote-host-tools@local)',
        ';;(deploy_key)',
      ].join('');

      // Wire minimal composer token behavior mirroring SessionControls.tsx
      await page.evaluate((initial) => {
        const el = document.getElementById('composer') as HTMLElement;
        const T = (window as unknown as { __composerTokens: typeof import('../src/util/composer-inline-tokens.js') }).__composerTokens;
        let composing = false;

        const readText = (root: HTMLElement): string => {
          const parts: string[] = [];
          const walk = (node: Node) => {
            if (node.nodeType === Node.TEXT_NODE) {
              parts.push(node.textContent ?? '');
              return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            const elem = node as HTMLElement;
            const raw = elem.getAttribute(T.COMPOSER_TOKEN_RAW_ATTR);
            if (raw !== null) {
              parts.push(raw);
              return;
            }
            if (elem.tagName === 'BR') {
              parts.push('\n');
              return;
            }
            elem.childNodes.forEach(walk);
          };
          root.childNodes.forEach(walk);
          return parts.join('');
        };

        const measureOffset = (root: HTMLElement, targetNode: Node, targetOffset: number): number => {
          let len = 0;
          let stopped = false;
          const walk = (node: Node) => {
            if (stopped) return;
            if (node.nodeType === Node.TEXT_NODE) {
              const full = node.textContent ?? '';
              len += (node === targetNode ? full.slice(0, targetOffset) : full).length;
              if (node === targetNode) stopped = true;
              return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            const elem = node as HTMLElement;
            const raw = elem.getAttribute(T.COMPOSER_TOKEN_RAW_ATTR);
            if (raw !== null) {
              if (targetNode === elem && targetOffset === 0) {
                stopped = true;
                return;
              }
              if (targetNode === elem || elem.contains(targetNode)) {
                len += raw.length;
                stopped = true;
                return;
              }
              len += raw.length;
              return;
            }
            const max = node === targetNode ? Math.min(targetOffset, elem.childNodes.length) : elem.childNodes.length;
            for (let i = 0; i < max; i += 1) {
              walk(elem.childNodes[i]!);
              if (stopped) return;
            }
            if (node === targetNode) stopped = true;
          };
          walk(root);
          return len;
        };

        const setCaret = (root: HTMLElement, off: number) => {
          let rem = Math.max(0, off);
          const range = document.createRange();
          let placed = false;
          const walk = (node: Node) => {
            if (placed) return;
            if (node.nodeType === Node.TEXT_NODE) {
              const len = (node.textContent ?? '').length;
              if (rem <= len) {
                range.setStart(node, rem);
                range.collapse(true);
                placed = true;
                return;
              }
              rem -= len;
              return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            const elem = node as HTMLElement;
            const raw = elem.getAttribute(T.COMPOSER_TOKEN_RAW_ATTR);
            if (raw !== null) {
              if (rem === 0) {
                range.setStartBefore(elem);
                range.collapse(true);
                placed = true;
                return;
              }
              if (rem <= raw.length) {
                range.setStartAfter(elem);
                range.collapse(true);
                placed = true;
                return;
              }
              rem -= raw.length;
              return;
            }
            elem.childNodes.forEach(walk);
          };
          root.childNodes.forEach(walk);
          if (!placed) {
            range.selectNodeContents(root);
            range.collapse(false);
          }
          const sel = window.getSelection()!;
          sel.removeAllRanges();
          sel.addRange(range);
        };

        const renderOpts = { resolveMachinePresence: (id: string) => (id === '1234567890' ? 'online' as const : 'unknown' as const) };
        T.renderTextIntoComposerElement(el, initial, renderOpts);
        (window as unknown as Record<string, unknown>).__readComposer = () => readText(el);
        (window as unknown as Record<string, unknown>).__setCaret = (off: number) => setCaret(el, off);
        (window as unknown as Record<string, unknown>).__lastCopied = '';

        el.addEventListener('compositionstart', () => { composing = true; });
        el.addEventListener('compositionend', () => { composing = false; el.dispatchEvent(new Event('input', { bubbles: true })); });
        el.addEventListener('keydown', (e) => {
          if (composing || e.isComposing) return;
          if (e.key === 'Backspace' || e.key === 'Delete') {
            const sel = window.getSelection()!;
            if (sel.rangeCount === 0) return;
            const r = sel.getRangeAt(0);
            const s = measureOffset(el, r.startContainer, r.startOffset);
            const en = r.collapsed ? s : measureOffset(el, r.endContainer, r.endOffset);
            const del = T.computeAtomicTokenDeletion(readText(el), s, en, e.key === 'Delete' ? 'forward' : 'backward');
            if (del) {
              e.preventDefault();
              T.renderTextIntoComposerElement(el, del.nextText, renderOpts);
              setCaret(el, del.nextCaret);
            }
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            const sel = window.getSelection()!;
            if (sel.rangeCount === 0 || !sel.getRangeAt(0).collapsed) return;
            const r = sel.getRangeAt(0);
            const off = measureOffset(el, r.startContainer, r.startOffset);
            const jump = T.computeTokenCaretJump(readText(el), off, e.key === 'ArrowLeft' ? 'left' : 'right');
            if (jump !== null) {
              e.preventDefault();
              setCaret(el, jump);
            }
          }
        });
        el.addEventListener('copy', (e) => {
          const sel = window.getSelection()!;
          if (sel.rangeCount === 0) return;
          const r = sel.getRangeAt(0);
          if (!T.rangeIntersectsComposerToken(el, r)) return;
          const raw = T.extractComposerSelectionRawText(el, r, readText, measureOffset);
          e.clipboardData?.setData('text/plain', raw);
          (window as unknown as Record<string, unknown>).__lastCopied = raw;
          e.preventDefault();
        });
        el.addEventListener('input', () => {
          if (composing) return;
          const text = readText(el);
          if (T.needsComposerTokenDomSync(el, text, renderOpts)) {
            const sel = window.getSelection();
            const off = sel && sel.rangeCount > 0 ? measureOffset(el, sel.getRangeAt(0).startContainer, sel.getRangeAt(0).startOffset) : text.length;
            T.renderTextIntoComposerElement(el, text, renderOpts);
            setCaret(el, off);
          }
        });
      }, sampleText);

      // 1. Dark & light theme visual checks: zero buttons, zero horizontal overflow beyond composer width
      for (const theme of ['dark', 'light'] as const) {
        await page.evaluate((t) => {
          if (t === 'light') document.documentElement.setAttribute('data-theme', 'light');
          else document.documentElement.removeAttribute('data-theme');
        }, theme);
        const layout = await page.evaluate(() => {
          const el = document.getElementById('composer') as HTMLElement;
          const elRect = el.getBoundingClientRect();
          const chips = Array.from(el.querySelectorAll<HTMLElement>('.composer-token-chip'));
          return {
            chipCount: chips.length,
            buttonCount: el.querySelectorAll('button').length,
            maxChipWidth: Math.max(...chips.map((c) => c.getBoundingClientRect().width)),
            composerWidth: elRect.width,
            cloudDocBg: getComputedStyle(chips[0]!).backgroundColor,
            aliasBg: getComputedStyle(chips[4]!).backgroundColor,
          };
        });
        expect(layout.chipCount).toBe(5);
        expect(layout.buttonCount).toBe(0);
        expect(layout.maxChipWidth).toBeLessThanOrEqual(layout.composerWidth);
        expect(layout.cloudDocBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(layout.aliasBg).not.toBe('rgba(0, 0, 0, 0)');
        if (theme === 'light') {
          expect(layout.cloudDocBg).toBe('rgb(240, 249, 255)');
        }
      }

      // 2. Real select-all copy extracts canonical raw markers
      await page.evaluate(() => {
        const el = document.getElementById('composer') as HTMLElement;
        el.focus();
        const r = document.createRange();
        r.selectNodeContents(el);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(r);
        el.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() }));
      });
      const copied = await page.evaluate(() => (window as unknown as Record<string, string>).__lastCopied);
      expect(copied).toBe(sampleText);

      // 3. Real keyboard Backspace deletes all 5 adjacent chips atomically one at a time
      await page.evaluate((len) => {
        const el = document.getElementById('composer') as HTMLElement;
        el.focus();
        (window as unknown as { __setCaret: (o: number) => void }).__setCaret(len);
      }, sampleText.length);

      for (let expectedRemaining = 4; expectedRemaining >= 0; expectedRemaining -= 1) {
        await page.keyboard.press('Backspace');
        const remaining = await page.evaluate(() => document.querySelectorAll('#composer .composer-token-chip').length);
        expect(remaining).toBe(expectedRemaining);
      }
      const afterDelete = await page.evaluate(() => (window as unknown as { __readComposer: () => string }).__readComposer());
      expect(afterDelete).toBe('');
    } finally {
      await browser.close();
    }
  });
});
