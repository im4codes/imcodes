/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildCollabInboundMessageText } from '../../shared/cross-server-collab.js';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

const TEST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#0b1120;">
  <div id="root"></div>
</body>
</html>`;

describe('CollabMessageCard mobile 390px & desktop layout in Chromium', () => {
  it('wraps long peer identity cleanly at 390px without overflow or badge overlap, and fires jump + details toggles', { timeout: 35000 }, async () => {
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
    const zhJson = JSON.parse(readFileSync(resolve(webDir, 'src/i18n/locales/zh-CN.json'), 'utf8'));
    const cardPath = resolve(webDir, 'src/components/CollabMessageCard.tsx');
    const parserPath = resolve(sharedDir, 'cross-server-collab-markers.ts');

    const inboundText = buildCollabInboundMessageText({
      messageId: 'msg_layout_390',
      correlationId: 'corr_layout_390',
      replyToMessageId: null,
      fromServerId: 'srv_win_8435862698',
      fromServerName: '临平移动机房 (win)',
      fromSession: 'deck_codedeck_enterprise_brain',
      fromProject: 'codedeck-enterprise-gateway',
      toServerId: 'srv_linux_211',
      toSession: 'deck_codedeck_brain',
      toProject: 'codedeck',
      body: '**跨机同步完成**\n\n- 已完成 Windows 归档检查\n- 请核对 [RemoteDesktop: WinNode | id=node_390]',
      createdAt: 1,
      expiresAt: 2,
    });

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { CollabMessageCard } from ${JSON.stringify(cardPath)};
          import { parseCollabInboundMessage } from ${JSON.stringify(parserPath)};

          window.__mountCollabCard = (rawText) => {
            const parsed = parseCollabInboundMessage(rawText);
            window.__collabJumps = [];
            window.__rdClicks = [];
            const root = document.getElementById('root');
            render(
              h('div', { class: 'chat-view', style: { width: '100%', maxWidth: '100%', padding: '8px', boxSizing: 'border-box' } },
                h('div', { class: 'chat-event chat-user chat-user-collab chat-user-origin-agent' },
                  h(CollabMessageCard, {
                    message: parsed,
                    eventId: 'evt-390',
                    ts: 1700000000000,
                    visible: true,
                    onCollabJump: (target) => window.__collabJumps.push(target),
                    onRemoteDesktopClick: (id) => window.__rdClicks.push(id),
                  })
                )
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
          name: 'stub-i18n',
          setup(b) {
            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'stub-i18n' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-i18n' }, () => ({
              contents: `
                const zh = ${JSON.stringify(zhJson)};
                function lookup(obj, path) {
                  const parts = path.split('.');
                  let cur = obj;
                  for (const p of parts) {
                    if (!cur || typeof cur !== 'object') return path;
                    cur = cur[p];
                  }
                  return typeof cur === 'string' ? cur : path;
                }
                export function useTranslation() {
                  return {
                    t: (k, opts) => {
                      let res = typeof opts === 'string' ? opts : lookup(zh, k);
                      if (opts && typeof opts === 'object') {
                        for (const [vKey, vVal] of Object.entries(opts)) {
                          res = res.replace(new RegExp('{{' + vKey + '}}', 'g'), String(vVal));
                        }
                      }
                      return res;
                    },
                    i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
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

    const js = compiled.outputFiles[0]!.text;
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.setContent(TEST_HTML);
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: js });
      await page.evaluate((txt) => {
        (window as unknown as { __mountCollabCard: (t: string) => void }).__mountCollabCard(txt);
      }, inboundText);

      const mobileMetrics = await page.evaluate(() => {
        const card = document.querySelector('.chat-collab-card')!.getBoundingClientRect();
        const badge = document.querySelector('.chat-collab-card-badge')!.getBoundingClientRect();
        const jump = document.querySelector('.chat-collab-card-jump')!.getBoundingClientRect();
        const noOverlap = (jump.top >= badge.bottom - 0.5) || (jump.left >= badge.right - 0.5);
        return {
          docScrollWidth: document.documentElement.scrollWidth,
          cardLeft: card.left,
          cardRight: card.right,
          cardWidth: card.width,
          badgeBottom: badge.bottom,
          jumpTop: jump.top,
          jumpLeft: jump.left,
          jumpRight: jump.right,
          jumpHeight: jump.height,
          noOverlap,
        };
      });

      expect(mobileMetrics.docScrollWidth).toBeLessThanOrEqual(390);
      expect(mobileMetrics.cardLeft).toBeGreaterThanOrEqual(0);
      expect(mobileMetrics.cardRight).toBeLessThanOrEqual(390);
      expect(mobileMetrics.jumpRight).toBeLessThanOrEqual(mobileMetrics.cardRight + 0.5);
      expect(mobileMetrics.noOverlap).toBe(true);

      await page.click('.chat-collab-card-jump');
      await page.click('.chat-collab-card-toggle');
      const detailsVisible = await page.isVisible('.chat-collab-card-details');
      expect(detailsVisible).toBe(true);

      await page.setViewportSize({ width: 1280, height: 800 });
      const desktopMetrics = await page.evaluate(() => {
        const card = document.querySelector('.chat-collab-card')!.getBoundingClientRect();
        const jump = document.querySelector('.chat-collab-card-jump')!.getBoundingClientRect();
        return {
          docScrollWidth: document.documentElement.scrollWidth,
          cardRight: card.right,
          jumpRight: jump.right,
        };
      });
      expect(desktopMetrics.docScrollWidth).toBeLessThanOrEqual(1280);
      expect(desktopMetrics.jumpRight).toBeLessThanOrEqual(desktopMetrics.cardRight + 0.5);

      const jumps = await page.evaluate(() => (window as unknown as { __collabJumps: unknown[] }).__collabJumps);
      expect(jumps).toEqual([
        {
          serverId: 'srv_win_8435862698',
          serverName: '临平移动机房 (win)',
          sessionName: 'deck_codedeck_enterprise_brain',
          project: 'codedeck-enterprise-gateway',
        },
      ]);
    } finally {
      await browser.close();
    }
  });
});
