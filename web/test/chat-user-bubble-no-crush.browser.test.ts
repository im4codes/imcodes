/**
 * @vitest-environment node
 *
 * Real Chromium regression test verifying that in light theme on small/short
 * viewports with overflowing chat history, `.chat-user.chat-user-origin-user`
 * (and `.chat-virtual-item`, `.chat-linked-event-group`, `.chat-event`,
 * `.chat-assistant`) keep `flex-shrink: 0` and are never vertically crushed or
 * clipped by `overflow: hidden`.
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveChromiumExecutable } from './helpers/chromium-executable.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

const TEST_HTML = `<!doctype html>
<html data-theme="light">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;">
  <div id="root"></div>
</body>
</html>`;

describe('Light-theme user message bubble does not vertically crush on small viewports', () => {
  it('preserves full bubble height and flex-shrink: 0 in .chat-view and .chat-view-preview', { timeout: 30000 }, async (ctx) => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) {
      ctx.skip();
      return;
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const baseCss = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(webDir, 'src/styles-light.css'));

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 480 } });
      await page.setContent(TEST_HTML);
      await page.addStyleTag({ content: `${baseCss}\n${lightCss}` });

      const metrics = await page.evaluate(() => {
        const root = document.getElementById('root')!;
        root.innerHTML = `
          <div class="chat-view" style="height: 240px;">
            <div class="chat-virtual-item">
              <div class="chat-event chat-user chat-user-origin-user" id="u1">
                <div class="chat-user-message-text">Short user message</div>
              </div>
            </div>
            <div class="chat-virtual-item">
              <div class="chat-event chat-assistant" id="a1">Assistant reply line 1<br>Assistant reply line 2<br>Assistant reply line 3</div>
            </div>
            <div class="chat-linked-event-group" id="g1">
              <div class="chat-event chat-user chat-user-origin-user" id="u2">
                <div class="chat-user-message-text">Second user message that is a bit longer and wraps across multiple lines on 375px mobile width</div>
              </div>
            </div>
            <div class="chat-virtual-item">
              <div class="chat-event chat-assistant" id="a2">Another long assistant message<br>More lines<br>Even more lines<br>Overflowing container</div>
            </div>
            <div class="chat-virtual-item">
              <div class="chat-event chat-user chat-user-origin-user" id="u3">
                <div class="chat-user-message-text">Third user message at bottom</div>
              </div>
            </div>
          </div>
          <div class="chat-view chat-view-preview" style="height: 120px; margin-top: 12px;">
            <div class="chat-event chat-user chat-user-origin-user" id="preview-u1">
              <div class="chat-user-message-text">Preview user bubble</div>
            </div>
            <div class="chat-event chat-assistant" id="preview-a1">Preview assistant<br>line 2<br>line 3<br>line 4</div>
          </div>
        `;

        const read = (id: string) => {
          const el = document.getElementById(id)!;
          return {
            clientHeight: el.clientHeight,
            scrollHeight: el.scrollHeight,
            flexShrink: getComputedStyle(el).flexShrink,
          };
        };

        return {
          u1: read('u1'),
          u2: read('u2'),
          u3: read('u3'),
          previewU1: read('preview-u1'),
          a1: read('a1'),
          g1: read('g1'),
          virtualItemShrink: getComputedStyle(document.querySelector('.chat-virtual-item')!).flexShrink,
        };
      });

      for (const bubble of [metrics.u1, metrics.u2, metrics.u3, metrics.previewU1]) {
        expect(bubble.flexShrink).toBe('0');
        expect(bubble.clientHeight).toBeGreaterThanOrEqual(28);
        expect(bubble.scrollHeight).toBeLessThanOrEqual(bubble.clientHeight + 2);
      }
      expect(metrics.a1.flexShrink).toBe('0');
      expect(metrics.g1.flexShrink).toBe('0');
      expect(metrics.virtualItemShrink).toBe('0');
    } finally {
      await browser.close();
    }
  });
});
