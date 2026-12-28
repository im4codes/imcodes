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
<body style="margin:0;background:#0b0f18;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,sans-serif;">
  <div class="layout" style="height:auto;min-height:0;width:100%;">
    <div id="host" style="width:100%;min-width:0;"></div>
  </div>
</body>
</html>`;

function resolveChromiumExecutable(chromiumPkg: typeof import('playwright').chromium): string | null {
  const bundled = chromiumPkg.executablePath();
  if (existsSync(bundled)) return bundled;
  if (process.platform === 'darwin') {
    const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (existsSync(systemChrome)) return systemChrome;
  }
  return null;
}

describe('UsageFooter responsive quota + stats row layout in real Chromium', () => {
  it('merges quota to the far right on wide desktop (>=641px), wraps cleanly to 2 rows when narrow or on mobile (<=640px), and supports Non-Dev Mode + quota-less renders', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const repoRoot = resolve(webDir, '..');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const usageFooterPath = resolve(webDir, 'src/components/UsageFooter.tsx');
    const prefsPath = resolve(webDir, 'src/constants/prefs.ts');

    const compiled = await build({
      stdin: {
        contents: `
          import { render } from 'preact';
          import { UsageFooter } from ${JSON.stringify(usageFooterPath)};
          import { PREF_KEY_NON_DEVELOPER_MODE } from ${JSON.stringify(prefsPath)};
          import { getContainedDurationWidth } from ${JSON.stringify(resolve(webDir, 'src/util/tool-duration.ts'))};

          window.__getContainedDurationWidth = getContainedDurationWidth;

          let nonDev = null;
          window.__setNonDev = (val) => { nonDev = val; };
          window.__thinkingTemplate = 'Thinking · {{sec}}s';
          window.__setThinkingTemplate = (tpl) => { window.__thinkingTemplate = tpl; };

          window.fetch = async (url) => {
            const path = String(url);
            if (path.includes('/api/preferences')) {
              const key = decodeURIComponent(path.split('/api/preferences/')[1] || '').split('?')[0];
              if (key === PREF_KEY_NON_DEVELOPER_MODE) {
                return new Response(JSON.stringify({ value: nonDev }), { status: 200, headers: { 'Content-Type': 'application/json' } });
              }
              return new Response(JSON.stringify({ value: 'true' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
          };

          const fakeWs = {
            connected: true,
            send: () => {},
            onMessage: () => () => {},
          };

          window.__mountFooter = async (opts) => {
            const host = document.getElementById('host');
            host.style.width = opts.containerWidthPx ? (opts.containerWidthPx + 'px') : '100%';
            render(null, host);
            await new Promise((r) => setTimeout(r, 20));
            render(
              <UsageFooter
                usage={{
                  inputTokens: 155_000,
                  cacheTokens: 300_000,
                  contextWindow: 1_000_000,
                  model: 'hydrogen-high',
                }}
                sessionName="deck_app_brain"
                sessionState={opts.sessionState ?? 'idle'}
                activeThinkingTs={opts.activeThinkingTs ?? null}
                activeToolCall={Boolean(opts.activeToolCall)}
                statusText={opts.statusText}
                sessionError={opts.sessionError ?? null}
                agentType={opts.agentType ?? 'agy-sdk'}
                quotaMeta={opts.quotaMeta}
                wsClient={opts.withWs === false ? null : fakeWs}
                connected={true}
                isMobile={Boolean(opts.isMobile)}
                now={opts.now ?? 0}
              />,
              host,
            );
            await new Promise((r) => setTimeout(r, 60));
          };
        `,
        resolveDir: webDir,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      loader: { '.css': 'empty' },
      alias: {
        react: 'preact/compat',
        'react-dom': 'preact/compat',
        '@shared': resolve(repoRoot, 'shared'),
        '@enterprise': resolve(webDir, 'src/enterprise/noop.ts'),
      },
      plugins: [{
        name: 'mock-i18n',
        setup(b) {
          b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'mock-i18n' }));
          b.onLoad({ filter: /.*/, namespace: 'mock-i18n' }, () => ({
            contents: `
              export const initReactI18next = { type: '3rdParty', init: () => {} };
              export function useTranslation() {
                return {
                  t: (k, o) => {
                    const map = {
                      'session.reset_credits': 'Reset Credits',
                      'session.state_idle': 'Idle',
                      'session.state_running': 'Working...',
                      'session.state_error': 'Session error',
                      'session.state_error_detail': 'Error: ' + String(o?.error ?? ''),
                      'transport_chat.streaming': 'Thinking...',
                    };
                    if (k === 'chat.thinking_running') {
                      return String(window.__thinkingTemplate || 'Thinking · {{sec}}s').replace('{{sec}}', String(o?.sec ?? ''));
                    }
                    if (map[k]) return map[k];
                    return typeof o === 'string' ? o : (o?.defaultValue ?? k);
                  },
                  i18n: { language: 'en', resolvedLanguage: 'en', changeLanguage: async () => {} },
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
    const bundleCode = compiled.outputFiles[0].text;

    const groupedQuota = {
      groups: [
        {
          id: 'gemini',
          label: 'Gemini',
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 3600 },
          secondary: null,
        },
        {
          id: 'claude_gpt',
          label: 'Claude/GPT',
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 3600 },
          secondary: null,
        },
      ],
    };
    const longGroupedQuota = {
      groups: [
        {
          id: 'gemini',
          label: 'Gemini Pro Ultra Window',
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 3600 },
          secondary: { usedPercent: 72, windowDurationMins: 10080, resetsAt: 86400 },
        },
        {
          id: 'claude_gpt',
          label: 'Claude / GPT Team Pool',
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 3600 },
          secondary: { usedPercent: 64, windowDurationMins: 10080, resetsAt: 86400 },
        },
      ],
    };

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.route('https://imcodes.test/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: TEST_HTML.replace('</head>', () => `<style>${css}</style></head>`) }),
      );
      await page.goto('https://imcodes.test/');
      await page.addScriptTag({ content: bundleCode });

      const measure = async () => page.evaluate(() => {
        const footer = document.querySelector('.session-usage-footer') as HTMLElement;
        const meta = document.querySelector('.session-usage-meta') as HTMLElement;
        const codexRow = document.querySelector('.session-usage-codex-row') as HTMLElement | null;
        const statsRow = document.querySelector('.session-usage-stats') as HTMLElement;
        const rightSpan = statsRow.lastElementChild as HTMLElement;
        const liveStatus = statsRow.querySelector('.session-live-status-inline') as HTMLElement | null;
        const cs = getComputedStyle(footer);
        const fRect = footer.getBoundingClientRect();
        const padLeft = parseFloat(cs.paddingLeft) || 0;
        const padRight = parseFloat(cs.paddingRight) || 0;
        return {
          footerScrollW: footer.scrollWidth,
          footerClientW: footer.clientWidth,
          metaScrollW: meta.scrollWidth,
          metaClientW: meta.clientWidth,
          contentLeft: fRect.left + padLeft,
          contentRight: fRect.right - padRight,
          codexRect: codexRow ? codexRow.getBoundingClientRect().toJSON() : null,
          statsRect: statsRow.getBoundingClientRect().toJSON(),
          rightRect: rightSpan.getBoundingClientRect().toJSON(),
          liveRect: liveStatus ? liveStatus.getBoundingClientRect().toJSON() : null,
        };
      });

      // 1. Wide desktop (1280px): quota sits at the far right of the SAME single row after stats.
      await page.evaluate(async (quotaMeta) => {
        window.__setNonDev(null);
        await window.__mountFooter({ quotaMeta });
      }, groupedQuota);
      const wide = await measure();
      expect(wide.codexRect).not.toBeNull();
      expect(Math.abs(wide.codexRect!.top - wide.statsRect.top)).toBeLessThan(8);
      expect(wide.rightRect.right).toBeLessThanOrEqual(wide.codexRect!.left);
      expect(Math.abs(wide.codexRect!.right - wide.contentRight)).toBeLessThanOrEqual(4);
      expect(wide.footerScrollW).toBeLessThanOrEqual(wide.footerClientW + 1);
      expect(wide.metaScrollW).toBeLessThanOrEqual(wide.metaClientW + 1);

      // 2. Wide desktop in Non-Developer Mode with reset credits + grouped quota: still merged cleanly with quota at far right.
      await page.evaluate(async (quotaMeta) => {
        window.__setNonDev('1');
        await window.__mountFooter({ quotaMeta, sessionState: 'running', statusText: 'Working...' });
      }, groupedQuota);
      const wideNonDev = await measure();
      expect(wideNonDev.codexRect).not.toBeNull();
      expect(Math.abs(wideNonDev.codexRect!.top - wideNonDev.statsRect.top)).toBeLessThan(8);
      expect(wideNonDev.rightRect.right).toBeLessThanOrEqual(wideNonDev.codexRect!.left);
      expect(Math.abs(wideNonDev.codexRect!.right - wideNonDev.contentRight)).toBeLessThanOrEqual(4);
      if (wideNonDev.liveRect) {
        expect(wideNonDev.liveRect.right).toBeLessThanOrEqual(wideNonDev.rightRect.left + 1);
      }
      expect(wideNonDev.footerScrollW).toBeLessThanOrEqual(wideNonDev.footerClientW + 1);
      expect(wideNonDev.metaScrollW).toBeLessThanOrEqual(wideNonDev.metaClientW + 1);

      // 3. Narrow desktop (460px) & .subcard (350px) with long grouped quota + live status:
      // codex-row wraps cleanly onto row 2 right-aligned below stats with zero horizontal overflow.
      for (const widthPx of [460, 350]) {
        await page.evaluate(async ({ quotaMeta, containerWidthPx }) => {
          window.__setNonDev(null);
          await window.__mountFooter({
            quotaMeta,
            containerWidthPx,
            sessionState: 'running',
            activeToolCall: true,
            statusText: 'Working on multi-file verification and responsive layout',
          });
        }, { quotaMeta: longGroupedQuota, containerWidthPx: widthPx });
        const narrow = await measure();
        expect(narrow.codexRect, `width=${widthPx}`).not.toBeNull();
        expect(narrow.statsRect.bottom, `width=${widthPx} data=${JSON.stringify(narrow)}`).toBeLessThanOrEqual(narrow.codexRect!.top + 1);
        expect(Math.abs(narrow.codexRect!.right - narrow.contentRight), `width=${widthPx}`).toBeLessThanOrEqual(8);
        expect(narrow.footerScrollW, `width=${widthPx} data=${JSON.stringify(narrow)}`).toBeLessThanOrEqual(narrow.footerClientW + 1);
      }

      // 4. Desktop without quota: no .session-usage-codex-row and .session-usage-stats fills row cleanly.
      await page.evaluate(async () => {
        window.__setNonDev(null);
        await window.__mountFooter({ agentType: 'claude-code-sdk', withWs: false });
      });
      const noQuota = await measure();
      expect(noQuota.codexRect).toBeNull();
      expect(Math.abs(noQuota.statsRect.width - (noQuota.contentRight - noQuota.contentLeft))).toBeLessThanOrEqual(4);
      expect(noQuota.footerScrollW).toBeLessThanOrEqual(noQuota.footerClientW + 1);

      // 5. Mobile (390px <= 640px): ALWAYS stays 2-row stacked even with compact short quota.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(async (quotaMeta) => {
        window.__setNonDev(null);
        await window.__mountFooter({ quotaMeta, isMobile: true });
      }, {
        groups: [{ id: 'gemini', label: 'Gemini', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 3600 }, secondary: null }],
      });
      const mobile = await measure();
      expect(mobile.codexRect).not.toBeNull();
      expect(mobile.codexRect!.bottom).toBeLessThanOrEqual(mobile.statsRect.top + 1);
      expect(Math.abs(mobile.codexRect!.right - mobile.contentRight)).toBeLessThanOrEqual(8);
      expect(mobile.footerScrollW).toBeLessThanOrEqual(mobile.footerClientW + 1);

      // 6. Narrow 320px viewport: 1Hz ticking leaves own strict containment, tabular-nums, translateZ(0),
      //    and translated thinking / error / tool text + daemon clock + running tool duration never clip.
      await page.setViewportSize({ width: 320, height: 640 });
      for (const tpl of [
        'Thinking · {{sec}}s',
        'Pensando · {{sec}}s',
        'Думаю · {{sec}}s',
        '思考中 · {{sec}}s',
        '考え中 · {{sec}}s',
        '생각 중 · {{sec}}s',
      ]) {
        for (const sec of [120, 9999, 10000, 10800, 1234567]) {
          await page.evaluate(async ({ template, elapsedSec }) => {
            window.__setNonDev(null);
            window.__setThinkingTemplate(template);
            await window.__mountFooter({
              containerWidthPx: 320,
              sessionState: 'running',
              activeThinkingTs: 1_000,
              now: 1_000 + elapsedSec * 1_000,
              isMobile: true,
              withWs: false,
            });
          }, { template: tpl, elapsedSec: sec });
          const check = await page.evaluate(() => {
            const footer = document.querySelector('.session-usage-footer') as HTMLElement;
            const statusText = document.querySelector('.session-live-status-text') as HTMLElement;
            const secLeaf = document.querySelector('.session-live-status-thinking-sec') as HTMLElement;
            const thought = document.querySelector('.session-live-status-emoji.thought') as HTMLElement;
            const textCs = getComputedStyle(statusText);
            const leafCs = getComputedStyle(secLeaf);
            const thoughtCs = getComputedStyle(thought);
            return {
              footerOverflow: footer.scrollWidth - footer.clientWidth,
              textOverflowPx: statusText.scrollWidth - statusText.clientWidth,
              textOverflowCss: textCs.overflow,
              textEllipsisCss: textCs.textOverflow,
              leafOverflowPx: secLeaf.scrollWidth - secLeaf.clientWidth,
              leafContain: leafCs.contain,
              leafTransform: leafCs.transform,
              leafTabular: leafCs.fontVariantNumeric,
              leafText: secLeaf.textContent,
              thoughtAnim: thoughtCs.animationName,
            };
          });
          expect(check.leafContain, `${tpl} sec=${sec}`).toBe('strict');
          expect(check.leafTransform, `${tpl} sec=${sec}`).not.toBe('none');
          expect(check.leafTabular, `${tpl} sec=${sec}`).toContain('tabular-nums');
          expect(check.leafOverflowPx, `${tpl} sec=${sec} leaf=${check.leafText}`).toBeLessThanOrEqual(0);
          expect(check.textOverflowCss, `${tpl} sec=${sec}`).not.toBe('hidden');
          expect(check.textEllipsisCss, `${tpl} sec=${sec}`).not.toBe('ellipsis');
          expect(check.textOverflowPx, `${tpl} sec=${sec}`).toBeLessThanOrEqual(0);
          expect(check.footerOverflow, `${tpl} sec=${sec}`).toBeLessThanOrEqual(1);
          expect(check.thoughtAnim, `${tpl} sec=${sec}`).not.toBe('none');
        }
      }

      // Long error detail and long tool name must wrap cleanly without horizontal clipping at 320px.
      for (const opts of [
        {
          sessionState: 'error',
          sessionError: 'Connection timed out while streaming response from remote daemon endpoint',
        },
        {
          sessionState: 'running',
          activeToolCall: true,
          statusText: 'Reading /very/long/workspace/path/components/UsageFooter.tsx for layout verification',
        },
      ]) {
        await page.evaluate(async (o) => {
          window.__setNonDev(null);
          await window.__mountFooter({
            containerWidthPx: 320,
            isMobile: true,
            withWs: false,
            ...o,
          });
        }, opts);
        const longCheck = await page.evaluate(() => {
          const footer = document.querySelector('.session-usage-footer') as HTMLElement;
          const statusText = document.querySelector('.session-live-status-text') as HTMLElement;
          return {
            footerOverflow: footer.scrollWidth - footer.clientWidth,
            textOverflowPx: statusText.scrollWidth - statusText.clientWidth,
          };
        });
        expect(longCheck.textOverflowPx, JSON.stringify(opts)).toBeLessThanOrEqual(0);
        expect(longCheck.footerOverflow, JSON.stringify(opts)).toBeLessThanOrEqual(1);
      }

      // DaemonStatsModal clock & running ToolCallRow duration leaves at 320px.
      const extraLeafChecks = await page.evaluate(() => {
        const host = document.getElementById('host')!;
        host.style.width = '320px';
        host.innerHTML = `
          <div class="daemon-details-modal" style="width:296px;">
            <div class="daemon-details-health-row">
              <span>Local time</span>
              <span class="daemon-details-clock">2026-12-26 23:59:59</span>
            </div>
          </div>
          <div class="chat-event chat-tool chat-tool-command-row" style="width:320px;display:flex;">
            <span class="chat-tool-name">Bash</span>
            <span class="chat-tool-meta">
              <span class="chat-tool-duration is-running" data-case="base">999h59m</span>
              <span class="chat-bubble-time">23:59</span>
            </span>
          </div>
          <div class="chat-event chat-tool chat-tool-command-row" style="width:320px;display:flex;">
            <span class="chat-tool-name">Bash</span>
            <span class="chat-tool-meta">
              <span class="chat-tool-duration is-running" data-case="rollover-4">1000h00m</span>
              <span class="chat-bubble-time">23:59</span>
            </span>
          </div>
          <div class="chat-event chat-tool chat-tool-command-row" style="width:320px;display:flex;">
            <span class="chat-tool-name">Bash</span>
            <span class="chat-tool-meta">
              <span class="chat-tool-duration is-running" data-case="rollover-5">10000h00m</span>
              <span class="chat-bubble-time">23:59</span>
            </span>
          </div>
        `;
        const clock = host.querySelector('.daemon-details-clock') as HTMLElement;
        const cCs = getComputedStyle(clock);
        const results: Record<string, { contain: string; transform: string; tabular: string; overflowPx: number }> = {
          clock: {
            contain: cCs.contain,
            transform: cCs.transform,
            tabular: cCs.fontVariantNumeric,
            overflowPx: clock.scrollWidth - clock.clientWidth,
          },
        };
        for (const dur of Array.from(host.querySelectorAll('.chat-tool-duration.is-running')) as HTMLElement[]) {
          const text = dur.textContent ?? '';
          const w = window.__getContainedDurationWidth(text.length, 7, 'ch', 1.1);
          if (w) dur.style.width = w;
          const dCs = getComputedStyle(dur);
          results[`dur:${text}`] = {
            contain: dCs.contain,
            transform: dCs.transform,
            tabular: dCs.fontVariantNumeric,
            overflowPx: dur.scrollWidth - dur.clientWidth,
          };
        }
        return results;
      });
      for (const [name, info] of Object.entries(extraLeafChecks)) {
        expect(info.contain, name).toBe('strict');
        expect(info.transform, name).not.toBe('none');
        expect(info.tabular, name).toContain('tabular-nums');
        expect(info.overflowPx, name).toBeLessThanOrEqual(0);
      }
    } finally {
      await browser.close();
    }
  });
});
