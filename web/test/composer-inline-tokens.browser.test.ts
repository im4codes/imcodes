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

const require = createRequire(import.meta.url);

function resolveChromiumExecutable(chromium: typeof import('playwright').chromium): string | null {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override && existsSync(override)) return override;
  try {
    const exe = chromium.executablePath();
    if (exe && existsSync(exe)) return exe;
  } catch {
    /* ignore */
  }
  if (process.platform === 'darwin') {
    const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (existsSync(systemChrome)) return systemChrome;
  }
  if (process.platform === 'linux') {
    for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

describe('SessionControls composer inline reference capsules (real Chromium)', () => {
  it('mounts actual SessionControls and verifies 5 chip families, dark/light themes, caret jump, atomic delete, beforeinput, partial copy/cut, paste, and IME cut guard', { timeout: 60000 }, async () => {
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const darkCss = readStylesheetWithImports(resolve(here, '../src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(here, '../src/styles-light.css'));
    const sessionControlsPath = resolve(here, '../src/components/SessionControls.tsx');

    const bundleResult = await build({
      stdin: {
        contents: `
          import { render } from 'preact';
          import { useState } from 'preact/hooks';
          import { SessionControls, readComposerElementText } from ${JSON.stringify(sessionControlsPath)};

          window.fetch = async (url) => {
            const path = String(url);
            if (path.includes('/api/aliases')) {
              return new Response(JSON.stringify({
                aliases: [{ id: 'al_1', name: 'deploy_key', value: 'SUPER_SECRET_VALUE', description: 'prod key' }],
              }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (path.includes('/api/machines')) {
              return new Response(JSON.stringify({
                machines: [{ nodeId: '1234567890', displayName: 'm3-mac', online: true }],
              }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({ docs: [], machines: [], servers: [], skills: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          };

          const fakeWs = {
            connected: true,
            send: () => {},
            sendSessionCommand: () => {},
            sendSessionCommandUrgent: () => {},
            sendSessionMessage: () => 'cmd_1',
            sendInput: () => {},
            requestSessionList: () => {},
            subscribeTransportSession: () => {},
            unsubscribeTransportSession: () => {},
            onMessage: () => () => {},
            onDaemonCapabilitySnapshot: () => () => {},
            getDaemonCapabilitySnapshot: () => ({ capabilities: [] }),
            isDaemonCapabilityStale: () => false,
            transportListModels: () => 'req-1',
            fsGitStatus: () => 'req-fs',
          };

          const quickData = {
            data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
            loaded: true,
            recordHistory: () => {},
            addCommand: () => {},
            addPhrase: () => {},
            removeCommand: () => {},
            removePhrase: () => {},
            removeHistory: () => {},
            removeSessionHistory: () => {},
            clearHistory: () => {},
            clearSessionHistory: () => {},
          };

          const session = {
            name: 'deck_proj_brain',
            project: 'proj',
            role: 'brain',
            agentType: 'claude-code',
            runtimeType: 'process',
            state: 'idle',
          };

          let setPrefillGlobal = null;
          window.__lastPublishedText = '';
          function Harness() {
            const [prefill, setPrefill] = useState(null);
            setPrefillGlobal = setPrefill;
            return (
              <div class="layout layout-mobile" style={{ width: '100%', padding: '12px', boxSizing: 'border-box' }}>
                <SessionControls
                  ws={fakeWs}
                  connected={true}
                  serverId="srv_1"
                  activeSession={session}
                  sessions={[session]}
                  quickData={quickData}
                  pendingPrefillText={prefill}
                  onPendingPrefillApplied={() => setPrefill(null)}
                  onComposerTextChange={(t) => { window.__lastPublishedText = t; }}
                />
              </div>
            );
          }

          window.__mount = () => {
            render(<Harness />, document.getElementById('app'));
          };
          window.__prefill = (text) => setPrefillGlobal?.(text);
          window.__readComposer = () => {
            const el = document.querySelector('.controls-input');
            return el ? readComposerElementText(el, { preserveEditingLines: true }) : '';
          };
        `,
        resolveDir: resolve(here, '..'),
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      loader: { '.css': 'empty' },
      nodePaths: [resolve(here, '../node_modules')],
      plugins: [
        nodeBuiltinBrowserStubPlugin(),
        {
          name: 'mock-i18n',
          setup(b) {
            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'mock-i18n' }));
            b.onLoad({ filter: /.*/, namespace: 'mock-i18n' }, () => ({
              contents: `
                export const initReactI18next = { type: '3rdParty', init: () => {} };
                export function useTranslation() {
                  return {
                    t: (k) => k,
                    i18n: { language: 'en', resolvedLanguage: 'en', changeLanguage: async () => {} },
                  };
                }
              `,
              loader: 'js',
            }));
          },
        },
      ],
    });
    const bundleCode = bundleResult.outputFiles[0].text;

    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${darkCss}\n${lightCss}</style></head><body style="margin:0;"><div id="app"></div></body></html>`;

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.route('https://imcodes.test/**', (route) => route.fulfill({ contentType: 'text/html', body: html }));
      await page.goto('https://imcodes.test/');
      await page.addScriptTag({ content: bundleCode });
      await page.evaluate(() => (window as unknown as { __mount: () => void }).__mount());
      await page.waitForSelector('.controls-input');

      const tDoc = '[CloudDoc: architecture-long-document-name-for-truncation.md | id=cdoc_1]';
      const tNode = '^^(1234567890)-(m3-mac)';
      const tSrv = '::(srv_1)-(k1)';
      const tSkill = '$$(remote-host-tools@local)';
      const tAlias = ';;(deploy_key)';
      const allFive = `${tDoc}${tNode}${tSrv}${tSkill}${tAlias}`;

      // 1. Insert all 5 via real SessionControls pendingPrefillText
      await page.evaluate((text) => (window as unknown as { __prefill: (t: string) => void }).__prefill(text), allFive);
      await page.waitForFunction(() => document.querySelectorAll('.controls-input .composer-token-chip').length === 5);

      // Verify dark & light theme rendering, inline-block + user-select: none, zero buttons, no overflow beyond composer width
      for (const theme of ['dark', 'light'] as const) {
        await page.evaluate((t) => {
          if (t === 'light') document.documentElement.setAttribute('data-theme', 'light');
          else document.documentElement.removeAttribute('data-theme');
        }, theme);
        const layout = await page.evaluate(() => {
          const el = document.querySelector('.controls-input') as HTMLElement;
          const elRect = el.getBoundingClientRect();
          const chips = Array.from(el.querySelectorAll<HTMLElement>('.composer-token-chip'));
          return {
            chipCount: chips.length,
            buttonCount: el.querySelectorAll('button').length,
            maxChipWidth: Math.max(...chips.map((c) => c.getBoundingClientRect().width)),
            composerWidth: elRect.width,
            cloudDocBg: getComputedStyle(chips[0]!).backgroundColor,
            aliasBg: getComputedStyle(chips[4]!).backgroundColor,
            aliasDisplay: getComputedStyle(chips[4]!).display,
            aliasUserSelect: getComputedStyle(chips[4]!).userSelect,
            textContent: el.textContent ?? '',
          };
        });
        expect(layout.chipCount).toBe(5);
        expect(layout.buttonCount).toBe(0);
        expect(layout.maxChipWidth).toBeLessThanOrEqual(layout.composerWidth);
        expect(layout.aliasDisplay).toBe('inline-block');
        expect(layout.aliasUserSelect).toBe('none');
        expect(layout.textContent).not.toContain('SUPER_SECRET_VALUE');
        expect(layout.cloudDocBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(layout.aliasBg).not.toBe('rgba(0, 0, 0, 0)');
        if (theme === 'light') {
          expect(layout.cloudDocBg).toBe('rgb(240, 249, 255)');
        }
      }

      // 2. Real ArrowLeft / ArrowRight navigation jumps cleanly across chip boundary into an editable Text node (never element boundary)
      await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        el.focus();
        const chips = el.querySelectorAll('.composer-token-chip');
        const range = document.createRange();
        range.setStartAfter(chips[4]!);
        range.collapse(true);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      });
      await page.keyboard.press('ArrowLeft');
      const caretBeforeAlias = await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        const sel = window.getSelection()!;
        const r = sel.getRangeAt(0);
        const chips = el.querySelectorAll('.composer-token-chip');
        const rects = r.getClientRects();
        const chipRect = chips[4]!.getBoundingClientRect();
        return r.collapsed
          && r.startContainer.nodeType === Node.TEXT_NODE
          && r.startContainer.nextSibling === chips[4]
          && rects.length > 0
          && rects[0]!.height > 10
          && rects[0]!.left <= chipRect.left + 1;
      });
      expect(caretBeforeAlias).toBe(true);
      await page.keyboard.press('ArrowRight');
      const caretAfterAlias = await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        const sel = window.getSelection()!;
        const r = sel.getRangeAt(0);
        const chips = el.querySelectorAll('.composer-token-chip');
        const rects = r.getClientRects();
        const chipRect = chips[4]!.getBoundingClientRect();
        return r.collapsed
          && r.startContainer.nodeType === Node.TEXT_NODE
          && r.startContainer.previousSibling === chips[4]
          && rects.length > 0
          && rects[0]!.height > 10
          && rects[0]!.left >= chipRect.right - 1;
      });
      expect(caretAfterAlias).toBe(true);
      expect(await page.evaluate(() => (window as unknown as { __readComposer: () => string }).__readComposer())).not.toContain('\u200B');

      // 3. Real Backspace deletes all 5 adjacent chips atomically one by one
      for (let expectedRemaining = 4; expectedRemaining >= 0; expectedRemaining -= 1) {
        await page.keyboard.press('Backspace');
        const remaining = await page.evaluate(() => document.querySelectorAll('.controls-input .composer-token-chip').length);
        expect(remaining).toBe(expectedRemaining);
      }
      expect(await page.evaluate(() => (window as unknown as { __readComposer: () => string }).__readComposer())).toBe('');

      // 4. Real paste converts raw markers into capsules
      const pasteText = `pre ${tDoc}${tAlias} post`;
      await page.evaluate((text) => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        el.focus();
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      }, pasteText);
      await page.waitForFunction(() => document.querySelectorAll('.controls-input .composer-token-chip').length === 2);
      expect(await page.evaluate(() => (window as unknown as { __readComposer: () => string }).__readComposer())).toBe(pasteText);

      // 5. Partial selection starting INSIDE alias chip label -> trailing text copies canonical raw marker
      const partialCopy = await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        const chips = el.querySelectorAll('.composer-token-chip');
        const labelText = chips[1]!.querySelector('.chat-alias-ref-chip-label')!.firstChild!;
        const trailText = el.lastChild!;
        const r = document.createRange();
        r.setStart(labelText, 2);
        r.setEnd(trailText, 3);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(r);
        const dt = new DataTransfer();
        const ev = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: dt });
        el.dispatchEvent(ev);
        return { prevented: ev.defaultPrevented, text: dt.getData('text/plain') };
      });
      expect(partialCopy.prevented).toBe(true);
      expect(partialCopy.text).toBe(`${tAlias} po`);

      // 6. IME compositionstart guards cut (no DOM rebuild), compositionend allows atomic cut
      const imeCutResult = await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        const chipBefore = el.querySelectorAll('.composer-token-chip')[1]!;
        const labelText = chipBefore.querySelector('.chat-alias-ref-chip-label')!.firstChild!;
        const trailText = el.lastChild!;
        const r = document.createRange();
        r.setStart(labelText, 1);
        r.setEnd(trailText, 3);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(r);

        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        const dtDuring = new DataTransfer();
        const cutDuring = new ClipboardEvent('cut', { bubbles: true, cancelable: true, clipboardData: dtDuring });
        el.dispatchEvent(cutDuring);
        const sameNodeDuring = el.querySelectorAll('.composer-token-chip')[1] === chipBefore;

        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        sel.removeAllRanges();
        sel.addRange(r);
        const dtAfter = new DataTransfer();
        const cutAfter = new ClipboardEvent('cut', { bubbles: true, cancelable: true, clipboardData: dtAfter });
        el.dispatchEvent(cutAfter);
        return {
          preventedDuring: cutDuring.defaultPrevented,
          sameNodeDuring,
          preventedAfter: cutAfter.defaultPrevented,
          copiedAfter: dtAfter.getData('text/plain'),
          remainingChips: el.querySelectorAll('.composer-token-chip').length,
        };
      });
      expect(imeCutResult.preventedDuring).toBe(false);
      expect(imeCutResult.sameNodeDuring).toBe(true);
      expect(imeCutResult.preventedAfter).toBe(true);
      expect(imeCutResult.copiedAfter).toBe(`${tAlias} po`);
      expect(imeCutResult.remainingChips).toBe(1);

      // 7. Mobile beforeinput with non-collapsed getTargetRanges() inside remaining CloudDoc label deletes atomically
      const biResult = await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        const chip = el.querySelector('.composer-token-chip')!;
        const labelText = chip.querySelector('.chat-cloud-doc-label')!.firstChild!;
        const ev = new Event('beforeinput', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'inputType', { value: 'deleteContentBackward' });
        Object.defineProperty(ev, 'getTargetRanges', {
          value: () => [{ startContainer: labelText, startOffset: 1, endContainer: labelText, endOffset: 5 }],
        });
        el.dispatchEvent(ev);
        return {
          prevented: ev.defaultPrevented,
          remainingChips: el.querySelectorAll('.composer-token-chip').length,
        };
      });
      expect(biResult.prevented).toBe(true);
      expect(biResult.remainingChips).toBe(0);
      expect(await page.evaluate(() => (window as unknown as { __readComposer: () => string }).__readComposer())).toBe('pre st');

      // 8. Round-2 P0 #1 regression: deleting trailing space after chip repairs caret anchor on normal onInput
      await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        el.focus();
        const r = document.createRange();
        r.selectNodeContents(el);
        const s = window.getSelection()!;
        s.removeAllRanges();
        s.addRange(r);
        const dt = new DataTransfer();
        dt.setData('text/plain', ';;(deploy_key) ');
        el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      });
      await page.waitForFunction(() => document.querySelectorAll('.controls-input .composer-token-chip').length === 1);
      await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        el.focus();
        const r = document.createRange();
        r.setStart(el.lastChild!, (el.lastChild!.textContent ?? '').length);
        r.collapse(true);
        const s = window.getSelection()!;
        s.removeAllRanges();
        s.addRange(r);
      });
      await page.keyboard.press('Backspace');
      const afterSpaceDelete = await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        const chip = el.querySelector('.composer-token-chip')!;
        const sel = window.getSelection()!;
        const r = sel.getRangeAt(0);
        const next = chip.nextSibling;
        const rects = r.getClientRects();
        return {
          hasAnchorAfterChip: Boolean(next && next.nodeType === Node.TEXT_NODE && (next.textContent ?? '').length > 0),
          caretInTextNode: r.collapsed && r.startContainer.nodeType === Node.TEXT_NODE,
          caretHeight: rects[0]?.height ?? 0,
        };
      });
      expect(afterSpaceDelete.hasAnchorAfterChip).toBe(true);
      expect(afterSpaceDelete.caretInTextNode).toBe(true);
      expect(afterSpaceDelete.caretHeight).toBeGreaterThan(10);
      await page.keyboard.type('ok');
      expect(await page.evaluate(() => (window as unknown as { __readComposer: () => string }).__readComposer())).toBe(';;(deploy_key)ok');
      expect(await page.evaluate(() => (window as unknown as { __lastPublishedText: string }).__lastPublishedText)).toBe(';;(deploy_key)ok');

      // 9. Round-2 P0 #2 regression: cutting anchor-containing multiline plain text syncs clipboard, DOM, and draft callback
      const multilinePaste = ';;(deploy_key)line1\nline2';
      await page.evaluate((text) => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        el.focus();
        const r = document.createRange();
        r.selectNodeContents(el);
        const s = window.getSelection()!;
        s.removeAllRanges();
        s.addRange(r);
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      }, multilinePaste);
      await page.waitForFunction(() => (window as unknown as { __readComposer: () => string }).__readComposer() === ';;(deploy_key)line1\nline2');
      const anchorCut = await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        const chip = el.querySelector('.composer-token-chip')!;
        // Inject a leading ZWSP right before 'line1' to simulate typing directly into a chip anchor node.
        const trail = chip.nextSibling as Text;
        if (!trail.data.startsWith('\u200B')) {
          trail.data = `\u200B${trail.data}`;
        }
        const r = document.createRange();
        r.setStart(trail, 0);
        r.setEnd(trail, trail.data.indexOf('line2') + 2);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(r);
        const dt = new DataTransfer();
        const ev = new ClipboardEvent('cut', { bubbles: true, cancelable: true, clipboardData: dt });
        el.dispatchEvent(ev);
        return {
          prevented: ev.defaultPrevented,
          clipboard: dt.getData('text/plain'),
          published: (window as unknown as { __lastPublishedText: string }).__lastPublishedText,
          domText: (window as unknown as { __readComposer: () => string }).__readComposer(),
        };
      });
      expect(anchorCut.prevented).toBe(true);
      expect(anchorCut.clipboard).toBe('line1\nli');
      expect(anchorCut.domText).toBe(';;(deploy_key)ne2');
      expect(anchorCut.published).toBe(';;(deploy_key)ne2');
    } finally {
      await browser.close();
    }
  });
});
