/**
 * @vitest-environment node
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { encodeWorkspaceAggregateTabId, type ResolvedWorkspaceAggregateTab } from '../../src/workspace-aggregate.js';
import { nodeBuiltinBrowserStubPlugin } from '../helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

const TEST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#0b1120;">
  <div id="root"></div>
</body>
</html>`;

describe('Workspace aggregate tab server badge geometry in Chromium', () => {
  it('keeps >= 6 real characters including BMP emoji, CJK, and shared badges fully inside each tab across desktop, mobile, base, and Android styles', { timeout: 35000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '../..');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const sessionTabsPath = resolve(webDir, 'src/components/SessionTabs.tsx');

    const tabs: ResolvedWorkspaceAggregateTab[] = [
      {
        tabId: encodeWorkspaceAggregateTabId('srv-bmp-emoji', 'deck_x_brain'),
        serverId: 'srv-bmp-emoji',
        serverName: '⚡⚡⚡⚡⚡A',
        serverOnline: true,
        serverMissing: false,
        sessionMissing: false,
        sessionName: 'deck_x_brain',
        projectName: 'x',
        displayLabel: 'x',
        agentType: 'qwen',
        state: 'idle',
      },
      {
        tabId: encodeWorkspaceAggregateTabId('srv-bmp-trunc', 'deck_y_brain'),
        serverId: 'srv-bmp-trunc',
        serverName: '⚡⚡⚡⚡-host-⚡⚡',
        serverOnline: true,
        serverMissing: false,
        sessionMissing: false,
        sessionName: 'deck_y_brain',
        projectName: 'y',
        displayLabel: 'x',
        agentType: 'qwen',
        state: 'running',
      },
      {
        tabId: encodeWorkspaceAggregateTabId('srv-watch', 'deck_z_brain'),
        serverId: 'srv-watch',
        serverName: '⌚⌚⌚⌚⌚B',
        serverOnline: true,
        serverMissing: false,
        sessionMissing: false,
        sessionName: 'deck_z_brain',
        projectName: 'z',
        displayLabel: 'cd',
        agentType: 'agy-sdk',
        state: 'idle',
      },
      {
        tabId: encodeWorkspaceAggregateTabId('srv-cjk', 'deck_cjk_brain'),
        serverId: 'srv-cjk',
        serverName: '生产环境核心管理主机',
        serverOnline: true,
        serverMissing: false,
        sessionMissing: false,
        sessionName: 'deck_cjk_brain',
        projectName: 'cjk',
        displayLabel: 'cd',
        agentType: 'codex-sdk',
        state: 'idle',
      },
      {
        tabId: encodeWorkspaceAggregateTabId('srv-shared', 'deck_sh_brain'),
        serverId: 'srv-shared',
        serverName: 'k1-srv',
        serverOnline: false,
        serverMissing: false,
        sessionMissing: false,
        sessionName: 'deck_sh_brain',
        projectName: 'sh',
        displayLabel: 'a',
        agentType: 'claude-code-sdk',
        state: 'unknown',
        sharedState: { role: 'participant', access: 'view' } as ResolvedWorkspaceAggregateTab['sharedState'],
      },
    ];

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { SessionTabs } from ${JSON.stringify(sessionTabsPath)};

          const noop = () => {};
          window.__mountTabs = (mode, tabs, normalSessions) => {
            document.documentElement.removeAttribute('data-native-platform');
            if (mode.android) {
              document.documentElement.setAttribute('data-native-platform', 'android');
            }
            const root = document.getElementById('root');
            const wrapperClass = mode.layoutClass || '';
            render(
              h('div', { class: wrapperClass, style: { width: '100%' } },
                h(SessionTabs, {
                  sessions: normalSessions || [],
                  activeSession: 'deck_x_brain',
                  sessionsLoaded: true,
                  pinned: new Set(),
                  setPinnedArr: noop,
                  tabOrder: [],
                  setTabOrder: noop,
                  tabOrderHydrated: true,
                  onSelect: noop,
                  onStopProject: noop,
                  onRestartProject: noop,
                  workspaceAggregateMode: tabs ? {
                    tabs,
                    activeServerId: 'srv-bmp-emoji',
                    onSelectTab: noop,
                    onReorder: noop,
                    onRemoveTab: noop,
                    onJumpToServer: noop,
                    onOpenPicker: noop,
                  } : null,
                }),
              ),
              root,
            );
          };
        `,
        resolveDir: webDir,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      plugins: [
        {
          name: 'mock-react-i18next',
          setup(b) {
            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'mock-i18n', namespace: 'mock-i18n' }));
            b.onLoad({ filter: /.*/, namespace: 'mock-i18n' }, () => ({
              contents: 'export const useTranslation = () => ({ t: (k) => k });',
              loader: 'js',
            }));
          },
        },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });

    const browser = await chromium.launch();
    try {
      const modes = [
        { name: 'desktop-layout', width: 1280, height: 800, layoutClass: 'layout', android: false },
        { name: 'mobile-layout', width: 390, height: 844, layoutClass: 'layout layout-mobile', android: false },
        { name: 'base-no-layout', width: 1280, height: 800, layoutClass: '', android: false },
        { name: 'android-mobile', width: 390, height: 844, layoutClass: 'layout layout-mobile', android: true },
      ];

      for (const mode of modes) {
        const page = await browser.newPage({ viewport: { width: mode.width, height: mode.height } });
        await page.setContent(TEST_HTML);
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: compiled.outputFiles[0]!.text });

        await page.evaluate(
          ({ m, t }) => {
            (window as unknown as { __mountTabs: (m: unknown, t: unknown, n: unknown) => void }).__mountTabs(m, t, null);
          },
          { m: mode, t: tabs },
        );

        const measurements = await page.evaluate(() => {
          const bar = document.querySelector('.tab-bar') as HTMLElement;
          const handleCount = bar.querySelectorAll('.tab-drag-handle').length;
          const wraps = Array.from(bar.querySelectorAll<HTMLElement>('.tab-wrap'));
          const items = wraps.map((wrap, idx) => {
            wrap.scrollIntoView({ inline: 'center', block: 'nearest' });
            const tab = wrap.querySelector<HTMLButtonElement>('.tab')!;
            const badgeGroup = wrap.querySelector<HTMLElement>('.tab-top-left-badges')!;
            const badge = wrap.querySelector<HTMLElement>('.tab-server-badge')!;
            const nextWrap = wraps[idx + 1];
            const nextTab = nextWrap?.querySelector<HTMLElement>('.tab') ?? nextWrap ?? null;
            const tabRect = tab.getBoundingClientRect();
            const groupRect = badgeGroup.getBoundingClientRect();
            const badgeRect = badge.getBoundingClientRect();
            const nextRect = nextTab ? nextTab.getBoundingClientRect() : null;

            const textNode = badge.firstChild as Text;
            const text = textNode?.textContent ?? '';
            const codepoints = Array.from(text);
            // Locate UTF-16 offset of the last codepoint (covers both 6th char and truncated tail)
            let lastStartOffset = 0;
            for (let i = 0; i < codepoints.length - 1; i += 1) {
              lastStartOffset += codepoints[i]!.length;
            }
            const range = document.createRange();
            range.setStart(textNode, lastStartOffset);
            range.setEnd(textNode, text.length);
            const lastCharRect = range.getBoundingClientRect();
            const midX = (lastCharRect.left + lastCharRect.right) / 2;
            const midY = (lastCharRect.top + lastCharRect.bottom) / 2;
            const hitEl = document.elementFromPoint(midX, midY);
            const hitOutsideOwnWrap = !hitEl || !wrap.contains(hitEl);

            return {
              text,
              tabWidth: tabRect.width,
              tabHeight: tabRect.height,
              tabRight: tabRect.right,
              tabLeft: tabRect.left,
              groupLeft: groupRect.left,
              groupRight: groupRect.right,
              badgeWidth: badgeRect.width,
              badgeScrollWidth: badge.scrollWidth,
              badgeClientWidth: badge.clientWidth,
              lastCharLeft: lastCharRect.left,
              lastCharRight: lastCharRect.right,
              nextLeft: nextRect ? nextRect.left : null,
              gapPx: nextRect ? nextRect.left - tabRect.right : null,
              hitOutsideOwnWrap,
            };
          });
          return { handleCount, items };
        });

        expect(measurements.handleCount, mode.name).toBe(0);
        expect(measurements.items).toHaveLength(tabs.length);
        for (const m of measurements.items) {
          expect(m.badgeWidth, `${mode.name}:${m.text}`).toBeGreaterThan(0);
          expect(m.badgeScrollWidth, `${mode.name}:${m.text} clipped`).toBeLessThanOrEqual(m.badgeClientWidth + 0.5);
          expect(m.groupLeft, `${mode.name}:${m.text} left`).toBeGreaterThanOrEqual(m.tabLeft - 0.5);
          expect(m.groupRight, `${mode.name}:${m.text} groupRight`).toBeLessThanOrEqual(m.tabRight + 0.5);
          expect(m.lastCharRight, `${mode.name}:${m.text} lastCharRight`).toBeLessThanOrEqual(m.tabRight - 0.5);
          expect(m.hitOutsideOwnWrap, `${mode.name}:${m.text} hit outside`).toBe(false);
          if (m.nextLeft !== null && m.gapPx !== null) {
            expect(m.groupRight, `${mode.name}:${m.text} nextTab`).toBeLessThanOrEqual(m.nextLeft + 0.5);
            expect(m.gapPx, `${mode.name}:${m.text} gap`).toBeGreaterThanOrEqual(2);
            expect(m.gapPx, `${mode.name}:${m.text} gap`).toBeLessThanOrEqual(3.5);
          }
          expect(m.tabHeight, `${mode.name}:${m.text} height`).toBeLessThanOrEqual(mode.android ? 34 : 38);
        }

        // Also check non-aggregate normal tabs remain untouched (display: flex, no .tab-agg-main)
        await page.evaluate(
          ({ m }) => {
            (window as unknown as { __mountTabs: (m: unknown, t: unknown, n: unknown) => void }).__mountTabs(
              m,
              null,
              [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'cd' }],
            );
          },
          { m: mode },
        );
        const normalInfo = await page.evaluate(() => {
          const bar = document.querySelector('.tab-bar')!;
          const tab = bar.querySelector<HTMLElement>('.tab')!;
          return {
            hasAggClass: bar.classList.contains('is-workspace-aggregate'),
            display: window.getComputedStyle(tab).display,
            hasAggMain: Boolean(tab.querySelector('.tab-agg-main')),
          };
        });
        expect(normalInfo).toEqual({
          hasAggClass: false,
          display: 'flex',
          hasAggMain: false,
        });

        await page.close();
      }
    } finally {
      await browser.close();
    }
  });
});
