/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';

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
    const css = readFileSync(resolve(webDir, 'src/styles.css'), 'utf8');
    const usageFooterPath = resolve(webDir, 'src/components/UsageFooter.tsx');
    const prefsPath = resolve(webDir, 'src/constants/prefs.ts');

    const compiled = await build({
      stdin: {
        contents: `
          import { render } from 'preact';
          import { UsageFooter } from ${JSON.stringify(usageFooterPath)};
          import { PREF_KEY_NON_DEVELOPER_MODE } from ${JSON.stringify(prefsPath)};

          let nonDev = null;
          window.__setNonDev = (val) => { nonDev = val; };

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
                activeToolCall={Boolean(opts.activeToolCall)}
                statusText={opts.statusText}
                agentType={opts.agentType ?? 'agy-sdk'}
                quotaMeta={opts.quotaMeta}
                wsClient={opts.withWs === false ? null : fakeWs}
                connected={true}
                isMobile={Boolean(opts.isMobile)}
                now={0}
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
                    };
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
    } finally {
      await browser.close();
    }
  });
});
