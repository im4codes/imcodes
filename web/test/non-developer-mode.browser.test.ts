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
<body style="margin:0;background:#0f172a;color:#e2e8f0;">
  <div id="app" style="width:100%;height:100%;min-height:100%;display:flex;flex-direction:column;"></div>
  <div id="subwin-root"></div>
</body>
</html>`;

function resolveChromiumExecutable(chromiumPkg: typeof import('playwright').chromium): string | null {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override && existsSync(override)) return override;
  const bundled = chromiumPkg.executablePath();
  if (existsSync(bundled)) return bundled;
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

describe('Non-Developer Mode layout & sub-session geometry in real Chromium', () => {
  it('renders cleanly at 390px mobile and desktop sub-session window with zero overflow and zero control overlap', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium, devices } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(here, '../src/styles.css'));
    const usageFooterPath = resolve(here, '../src/components/UsageFooter.tsx');
    const sessionControlsPath = resolve(here, '../src/components/SessionControls.tsx');
    const subSessionBarPath = resolve(here, '../src/components/SubSessionBar.tsx');
    const subSessionWindowPath = resolve(here, '../src/components/SubSessionWindow.tsx');
    const useNonDeveloperModePath = resolve(here, '../src/hooks/useNonDeveloperMode.ts');
    const prefsPath = resolve(here, '../src/constants/prefs.ts');
    const uiScalePath = resolve(here, '../src/ui-scale.ts');

    const compiled = await build({
      stdin: {
        contents: `
          import { render } from 'preact';
          import { useState } from 'preact/hooks';
          import { UsageFooter } from ${JSON.stringify(usageFooterPath)};
          import { SessionControls } from ${JSON.stringify(sessionControlsPath)};
          import { SubSessionBar } from ${JSON.stringify(subSessionBarPath)};
          import { SubSessionWindow } from ${JSON.stringify(subSessionWindowPath)};
          import { useNonDeveloperMode } from ${JSON.stringify(useNonDeveloperModePath)};
          import { PREF_KEY_NON_DEVELOPER_MODE } from ${JSON.stringify(prefsPath)};
          import { applyUiScale, UI_SCALE_EVENT } from ${JSON.stringify(uiScalePath)};

          const prefMap = new Map();
          window.__setNonDevPref = (val) => prefMap.set(PREF_KEY_NON_DEVELOPER_MODE, val);
          window.__applyUiScale = (pct) => {
            applyUiScale(pct);
            window.dispatchEvent(new CustomEvent(UI_SCALE_EVENT));
          };

          window.fetch = async (url, init) => {
            const path = String(url);
            if (path.includes('/api/preferences')) {
              const method = (init?.method || 'GET').toUpperCase();
              const rawKey = decodeURIComponent(path.split('/api/preferences/')[1] || '');
              const key = rawKey.split('?')[0];
              if (method === 'PUT' || method === 'PATCH') {
                const body = init?.body ? JSON.parse(String(init.body)) : {};
                prefMap.set(key, body.value);
                return new Response(JSON.stringify({ ok: true, value: body.value }), { status: 200, headers: { 'Content-Type': 'application/json' } });
              }
              return new Response(JSON.stringify({ value: prefMap.has(key) ? prefMap.get(key) : null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (path.includes('/supervision/auto-resolve')) {
              const snap = {
                mode: 'supervised_audit',
                backend: 'claude-code-sdk',
                model: 'sonnet',
                timeoutMs: 30000,
                promptVersion: 'supervision_decision_v1',
                maxParseRetries: 2,
                maxAutoContinueStreak: 3,
                maxAutoContinueTotal: 10,
                maxAuditLoops: 3,
                taskRunPromptVersion: 'task_run_v1',
                executionPools: {
                  state: 'configured',
                  primaryDevelopmentPool: {
                    configs: [{
                      capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:sonnet',
                      agentType: 'claude-code-sdk',
                      providerFamily: 'anthropic',
                      runtimeType: 'transport',
                      model: 'sonnet',
                    }],
                  },
                  economyTaskPool: { configs: [] },
                },
              };
              return new Response(JSON.stringify({
                ok: true,
                defaults: snap,
                transportConfig: { supervision: snap },
                autoConfigured: true,
              }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (path.includes('/supervision')) {
              return new Response(JSON.stringify({ ok: true, transportConfig: { supervision: { mode: 'off' } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({ docs: [], machines: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          };

          const fakeWs = {
            connected: true,
            sessionName: 'deck_app_brain',
            send: () => {},
            sendSessionCommand: () => {},
            sendSessionCommandUrgent: () => {},
            onMessage: () => () => {},
            onDaemonCapabilitySnapshot: () => () => {},
            getDaemonCapabilitySnapshot: () => ({ capabilities: [] }),
            isDaemonCapabilityStale: () => false,
            transportListModels: () => 'req-1',
            fsGitStatus: () => 'req-fs',
          };

          const quickData = {
            data: { history: [], sessionHistory: {}, commands: ['/review'], phrases: [] },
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

          const mainSession = {
            name: 'deck_app_brain',
            project: 'app',
            role: 'brain',
            agentType: 'claude-code-sdk',
            runtimeType: 'transport',
            state: 'idle',
            projectDir: '/home/k/proj',
            requestedModel: 'opus',
            activeModel: 'opus',
            transportConfig: null,
          };

          const subSession = {
            id: 'sub-1',
            sessionName: 'deck_sub_sub-1',
            type: 'claude-code-sdk',
            runtimeType: 'transport',
            state: 'idle',
            label: 'Helper Sub-Session',
            cwd: '/home/k/proj',
            parentSession: 'deck_app_brain',
            requestedModel: 'sonnet',
            activeModel: 'sonnet',
          };

          function MainHarness({ isMobile }) {
            const [session, setSession] = useState(mainSession);
            const { enabled: nonDeveloperMode } = useNonDeveloperMode();
            return (
              <div
                class={isMobile ? 'layout layout-mobile' : 'layout'}
                data-non-developer-mode={nonDeveloperMode ? 'true' : undefined}
                style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
              >
                <div class="tab-bar" role="tablist">
                  <button class="tab active" role="tab">Brain</button>
                  <button class="tab" role="tab">Worker</button>
                </div>
                <main class="main" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                  <div style={{ flex: 1, minHeight: 0 }} />
                  <SessionControls
                    ws={fakeWs}
                    connected={true}
                    serverId="srv-1"
                    activeSession={session}
                    sessions={[session]}
                    subSessions={[subSession]}
                    quickData={quickData}
                    onTransportConfigSaved={(transportConfig) => setSession((prev) => ({ ...prev, transportConfig }))}
                  />
                  <UsageFooter
                    usage={{ inputTokens: 1200, cacheTokens: 300, contextWindow: 200000 }}
                    sessionName={session.name}
                    agentType={session.agentType}
                    modelOverride="opus"
                    showCost={true}
                  />
                  <SubSessionBar
                    subSessions={[subSession]}
                    openIds={new Set()}
                    maximizedIds={new Set()}
                    desktopLayoutCapable={!isMobile}
                    collapsed={true}
                    onOpen={() => {}}
                    onFocus={() => {}}
                    onClose={() => {}}
                    onCloseAllOpen={() => {}}
                    onRestoreQuickClosed={() => {}}
                    onRestart={() => {}}
                    onViewDiscussions={() => {}}
                    onViewRepo={() => {}}
                    discussions={[{
                      id: 'disc-1',
                      topic: 'Review',
                      state: 'discussing',
                      currentRound: 1,
                      maxRounds: 2,
                      completedHops: 0,
                      totalHops: 2,
                      activeAgent: 'codex',
                      participants: [],
                    }]}
                    totalRunningDiscussions={1}
                    onStopDiscussion={() => {}}
                    ws={fakeWs}
                    connected={true}
                    onDiff={() => {}}
                    onHistory={() => {}}
                    serverId="srv-1"
                    quickData={quickData}
                    sessions={[session]}
                    allSubSessions={[subSession]}
                    daemonBadgeState="online"
                  />
                </main>
              </div>
            );
          }

          window.__mountMain = (isMobile) => {
            render(<MainHarness isMobile={isMobile} />, document.getElementById('app'));
          };

          window.__mountSubWindow = (isMobile) => {
            render(
              <SubSessionWindow
                sub={subSession}
                ws={fakeWs}
                connected={true}
                active={true}
                visible={true}
                desktopLayoutCapable={!isMobile}
                maximized={isMobile}
                onViewModeChange={() => {}}
                onDiff={() => {}}
                onHistory={() => {}}
                onMinimize={() => {}}
                onClose={() => {}}
                onRestart={() => {}}
                onRename={() => {}}
                sessions={[mainSession]}
                subSessions={[subSession]}
                serverId="srv-1"
                quickData={quickData}
                zIndex={6000}
              />,
              document.getElementById('subwin-root'),
            );
          };
        `,
        resolveDir: resolve(here, '..'),
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      loader: { '.css': 'empty' },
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
                      'non_dev_mode.toggle_label': 'Non-Dev',
                      'non_dev_mode.supervision_on': 'Co-pilot: On',
                      'non_dev_mode.supervision_off': 'Co-pilot: Off',
                      'non_dev_mode.stop_active_automation': 'Stop',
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

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const withCssInHead = (html: string) => html.replace('</head>', () => `<style>${css}</style></head>`);

      // SubSessionWindow uses the user agent to select its mobile layout.
      const mobilePage = await browser.newPage({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 } });
      await mobilePage.route('https://imcodes.test/**', (route) => route.fulfill({ contentType: 'text/html', body: withCssInHead(TEST_HTML) }));
      await mobilePage.goto('https://imcodes.test/');
      await mobilePage.addScriptTag({ content: bundleCode });

      // Render main view at 390px and flip Non-Developer Mode ON via the real toggle
      await mobilePage.evaluate(() => { window.__mountMain(true); });
      const mobileToggle = mobilePage.getByTestId('nondev-mode-toggle');
      const mobileIcon = mobileToggle.locator('svg');
      const mobileToggleRect = await mobileToggle.boundingBox();
      const wrenchRect = await mobilePage.locator('.session-usage-footer .shortcut-btn-tools').boundingBox();
      expect(wrenchRect).not.toBeNull();
      expect(mobileToggleRect).not.toBeNull();
      expect(wrenchRect!.width).toBeCloseTo(26, 1);
      expect(mobileToggleRect!.width).toBeCloseTo(26, 1);
      expect(mobileToggleRect!.height).toBeCloseTo(wrenchRect!.height, 1);
      expect(mobileToggleRect!.y).toBeCloseTo(wrenchRect!.y, 1);
      const mobileIconRect = await mobileIcon.boundingBox();
      expect(mobileIconRect).not.toBeNull();
      expect(mobileIconRect!.width).toBeCloseTo(13, 1);
      expect(mobileIconRect!.height).toBeCloseTo(13, 1);
      const developerIcon = await mobileIcon.innerHTML();
      const screenshotPath = process.env.NONDEV_BUTTON_SCREENSHOT_PATH;
      const developerScreenshot = screenshotPath ? await mobileToggle.screenshot() : null;
      await mobileToggle.tap();
      await mobilePage.waitForSelector('[data-testid="nondev-supervision-toggle"]');
      expect(await mobilePage.locator('[data-testid="nondev-active-openspec-stop"]').count()).toBe(0);
      await mobilePage.waitForSelector('[data-testid="nondev-active-discussion-stop"]');
      await mobilePage.waitForSelector('[data-testid="session-model-trigger"]');
      expect(await mobileToggle.getAttribute('aria-pressed')).toBe('true');
      const mobileToggleRectAfter = await mobileToggle.boundingBox();
      expect(mobileToggleRectAfter).not.toBeNull();
      expect(mobileToggleRectAfter!.width).toBeCloseTo(26, 1);
      expect(mobileToggleRectAfter!.height).toBeCloseTo(mobileToggleRect!.height, 1);
      const mobileIconRectAfter = await mobileIcon.boundingBox();
      expect(mobileIconRectAfter).not.toBeNull();
      expect(mobileIconRectAfter!.width).toBeCloseTo(13, 1);
      expect(mobileIconRectAfter!.height).toBeCloseTo(13, 1);
      const ordinaryIcon = await mobileIcon.innerHTML();
      expect(ordinaryIcon).not.toBe(developerIcon);
      if (screenshotPath && developerScreenshot) {
        const ordinaryScreenshot = await mobileToggle.screenshot();
        const comparison = await browser.newPage({ viewport: { width: 206, height: 82 }, deviceScaleFactor: 2 });
        await comparison.setContent(`<body style="margin:0;display:flex;justify-content:space-evenly;align-items:center;height:100vh;background:#0f172a;color:#e2e8f0;font:12px system-ui">
          <figure style="margin:0;text-align:center"><img width="26" src="data:image/png;base64,${developerScreenshot.toString('base64')}" alt=""><figcaption>开发者模式</figcaption></figure>
          <figure style="margin:0;text-align:center"><img width="26" src="data:image/png;base64,${ordinaryScreenshot.toString('base64')}" alt=""><figcaption>普通模式</figcaption></figure>
        </body>`);
        await comparison.screenshot({ path: screenshotPath });
        await comparison.close();
      }

      const mobileGeometry = await mobilePage.evaluate(() => {
        const vw = window.innerWidth;
        const docOverflow = document.documentElement.scrollWidth > vw;
        const checkContainerNoOverlap = (selector: string) => {
          const root = document.querySelector(selector) as HTMLElement | null;
          if (!root) return { found: false, overflow: false, outOfBounds: [] as string[], overlaps: [] as string[] };
          const buttons = Array.from(root.querySelectorAll('button')).filter((el) => {
            const style = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          });
          const rects = buttons.map((el) => ({
            id: el.getAttribute('data-testid') || el.className || el.textContent?.trim() || 'btn',
            r: el.getBoundingClientRect(),
          }));
          const outOfBounds = rects
            .filter(({ r }) => r.left < -1 || r.right > vw + 1)
            .map(({ id, r }) => `${id}[${Math.round(r.left)}..${Math.round(r.right)}]`);
          const overlaps: string[] = [];
          for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
              const a = rects[i]!.r;
              const b = rects[j]!.r;
              const intersectX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const intersectY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (intersectX > 1 && intersectY > 1) {
                overlaps.push(`${rects[i]!.id}<->${rects[j]!.id}`);
              }
            }
          }
          return {
            found: true,
            overflow: root.scrollWidth > root.clientWidth + 1,
            outOfBounds,
            overlaps,
            count: rects.length,
          };
        };

        return {
          vw,
          docOverflow,
          hasToolsBtn: Boolean(document.querySelector('.shortcut-btn-tools-wrapper')),
          hasModelBtn: Boolean(document.querySelector('[data-testid="session-model-trigger"]')),
          hasTeamBtn: Boolean(document.querySelector('[data-testid="p2p-compact-toggle"]')),
          controls: checkContainerNoOverlap('.shortcuts-row'),
          composerControls: checkContainerNoOverlap('.controls'),
          footer: checkContainerNoOverlap('.session-usage-footer'),
          subbar: checkContainerNoOverlap('.subcard-bar'),
          subCard: (() => {
            const card = document.querySelector('.subsession-card:not(.subsession-card-rail)') as HTMLElement | null;
            const label = card?.querySelector('.subsession-card-label') as HTMLElement | null;
            const model = card?.querySelector('.subsession-card-model') as HTMLElement | null;
            if (!card || !label || !model) return null;
            const cs = getComputedStyle(card);
            return {
              flexDirection: cs.flexDirection,
              borderTopWidth: cs.borderTopWidth,
              transform: cs.transform,
              cardRect: card.getBoundingClientRect(),
              labelRect: label.getBoundingClientRect(),
              modelRect: model.getBoundingClientRect(),
            };
          })(),
        };
      });

      expect(mobileGeometry.vw).toBe(390);
      expect(mobileGeometry.docOverflow).toBe(false);
      expect(mobileGeometry.hasToolsBtn).toBe(false);
      expect(mobileGeometry.hasModelBtn).toBe(true);
      expect(mobileGeometry.hasTeamBtn).toBe(false);
      expect(mobileGeometry.controls.found).toBe(true);
      expect(mobileGeometry.controls.outOfBounds).toEqual([]);
      expect(mobileGeometry.controls.overlaps).toEqual([]);
      expect(mobileGeometry.composerControls.found).toBe(true);
      expect(mobileGeometry.composerControls.outOfBounds).toEqual([]);
      expect(mobileGeometry.composerControls.overlaps).toEqual([]);
      expect(mobileGeometry.footer.found).toBe(true);
      expect(mobileGeometry.footer.outOfBounds).toEqual([]);
      expect(mobileGeometry.footer.overlaps).toEqual([]);
      expect(mobileGeometry.subbar.found).toBe(true);
      expect(mobileGeometry.subbar.outOfBounds).toEqual([]);
      expect(mobileGeometry.subbar.overlaps).toEqual([]);
      // Mobile Non-Developer Mode defaults sub-session buttons to collapsed with zero preview cards.
      expect(mobileGeometry.subCard).toBeNull();
      expect(await mobilePage.locator('.subcard-scroll').count()).toBe(0);
      const mobileSubToggle = mobilePage.getByTestId('mobile-subsession-toggle');
      expect(await mobileSubToggle.getAttribute('aria-expanded')).toBe('false');
      expect(await mobilePage.getByTestId('mobile-subsession-folded-count').textContent()).toBe('1');

      // Clicking the left toolbar button expands ONLY the compact button strip (never card mode).
      await mobileSubToggle.tap();
      await mobilePage.waitForSelector('.subsession-card:not(.subsession-card-rail)');
      expect(await mobileSubToggle.getAttribute('aria-expanded')).toBe('true');
      expect(await mobilePage.locator('.subcard-scroll').count()).toBe(0);

      const expandedMobileSubCard = await mobilePage.evaluate(() => {
        const card = document.querySelector('.subsession-card:not(.subsession-card-rail)') as HTMLElement | null;
        const label = card?.querySelector('.subsession-card-label') as HTMLElement | null;
        const model = card?.querySelector('.subsession-card-model') as HTMLElement | null;
        if (!card || !label || !model) return null;
        const cs = getComputedStyle(card);
        return {
          flexDirection: cs.flexDirection,
          borderTopWidth: cs.borderTopWidth,
          transform: cs.transform,
          cardRect: card.getBoundingClientRect(),
          labelRect: label.getBoundingClientRect(),
          modelRect: model.getBoundingClientRect(),
        };
      });
      expect(expandedMobileSubCard).not.toBeNull();
      expect(expandedMobileSubCard!.flexDirection).toBe('column');
      expect(expandedMobileSubCard!.cardRect.width).toBeLessThanOrEqual(68);
      expect(expandedMobileSubCard!.modelRect.top).toBeGreaterThanOrEqual(expandedMobileSubCard!.labelRect.bottom - 2);
      expect(expandedMobileSubCard!.borderTopWidth).toBe('0px');
      expect(expandedMobileSubCard!.transform).toBe('none');

      // Clicking again collapses the mobile button strip back cleanly.
      await mobileSubToggle.tap();
      await mobilePage.waitForSelector('.subsession-card', { state: 'hidden' });
      expect(await mobileSubToggle.getAttribute('aria-expanded')).toBe('false');

      const mobileModelTrigger = mobilePage.getByTestId('session-model-trigger');
      await mobileModelTrigger.tap();
      await mobilePage.waitForSelector('.menu-dropdown [title="sonnet"]');
      await mobileModelTrigger.tap();
      await mobilePage.waitForSelector('.menu-dropdown [title="sonnet"]', { state: 'hidden' });

      // Mount mobile SubSessionWindow at 390px with .tab-bar and .subcard-bar remaining visible
      await mobilePage.evaluate(() => {
        window.__mountSubWindow(true);
      });
      await mobilePage.waitForSelector('.subsession-window [data-testid="nondev-mode-toggle"]');
      await mobilePage.waitForSelector('.subsession-window [data-testid="session-model-trigger"]');
      await mobilePage.waitForTimeout(150);

      const subWinMobile = await mobilePage.evaluate(() => {
        const vw = window.innerWidth;
        const win = document.querySelector('.subsession-window') as HTMLElement | null;
        if (!win) {
          return {
            found: false,
            docOverflow: false,
            winOverflow: false,
            windowWidth: 0,
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            tabBarBottom: 0,
            subCardBarTop: 0,
            borderRadius: '',
            outOfBounds: [] as string[],
            overlaps: [] as string[],
            hasTools: true,
            hasModel: true,
          };
        }
        const shortcutRow = win.querySelector('.shortcuts-row') as HTMLElement | null;
        const btns = shortcutRow
          ? Array.from(shortcutRow.querySelectorAll('button')).filter((el) => {
              const r = el.getBoundingClientRect();
              return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0;
            })
          : [];
        const rects = btns.map((el) => ({
          id: el.getAttribute('data-testid') || el.className,
          r: el.getBoundingClientRect(),
        }));
        const outOfBounds = rects
          .filter(({ r }) => r.left < -1 || r.right > vw + 1)
          .map(({ id, r }) => `${id}[${Math.round(r.left)}..${Math.round(r.right)}]`);
        const overlaps: string[] = [];
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i]!.r;
            const b = rects[j]!.r;
            if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1
              && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
              overlaps.push(`${rects[i]!.id}<->${rects[j]!.id}`);
            }
          }
        }
        const winRect = win.getBoundingClientRect();
        const tabBarRect = document.querySelector('.tab-bar')?.getBoundingClientRect();
        const subCardBarRect = document.querySelector('.subcard-bar')?.getBoundingClientRect();
        return {
          found: true,
          docOverflow: document.documentElement.scrollWidth > vw,
          winOverflow: win.scrollWidth > win.clientWidth + 1,
          windowWidth: Math.round(winRect.width),
          left: Math.round(winRect.left),
          right: Math.round(winRect.right),
          top: Math.round(winRect.top),
          bottom: Math.round(winRect.bottom),
          tabBarBottom: Math.round(tabBarRect?.bottom ?? 0),
          subCardBarTop: Math.round(subCardBarRect?.top ?? 0),
          borderRadius: getComputedStyle(win).borderRadius,
          outOfBounds,
          overlaps,
          hasTools: Boolean(win.querySelector('.shortcut-btn-tools-wrapper')),
          hasModel: Boolean(win.querySelector('[data-testid="session-model-trigger"]')),
        };
      });

      expect(subWinMobile.found).toBe(true);
      expect(subWinMobile.docOverflow).toBe(false);
      expect(subWinMobile.winOverflow).toBe(false);
      expect(subWinMobile.windowWidth).toBe(382);
      expect(subWinMobile.left).toBe(4);
      expect(subWinMobile.right).toBe(386);
      expect(subWinMobile.top).toBeGreaterThanOrEqual(subWinMobile.tabBarBottom + 1);
      expect(subWinMobile.bottom).toBeLessThanOrEqual(subWinMobile.subCardBarTop - 1);
      expect(subWinMobile.borderRadius).toBe('14px');
      expect(subWinMobile.outOfBounds).toEqual([]);
      expect(subWinMobile.overlaps).toEqual([]);
      expect(subWinMobile.hasTools).toBe(false);
      expect(subWinMobile.hasModel).toBe(true);
      const mobileSubWinShot = process.env.SUBWIN_MOBILE_SCREENSHOT_PATH;
      if (mobileSubWinShot) {
        await mobilePage.screenshot({ path: mobileSubWinShot });
      }

      // 95% cssZoom mobile check with both bars visible
      await mobilePage.evaluate(() => window.__applyUiScale(95));
      await mobilePage.waitForTimeout(150);
      const subWinMobile95 = await mobilePage.evaluate(() => {
        const vw = window.innerWidth;
        const win = document.querySelector('.subsession-window') as HTMLElement;
        const winRect = win.getBoundingClientRect();
        const tabBarRect = document.querySelector('.tab-bar')!.getBoundingClientRect();
        const subCardBarRect = document.querySelector('.subcard-bar')!.getBoundingClientRect();
        return {
          docOverflow: document.documentElement.scrollWidth > vw,
          winOverflow: win.scrollWidth > win.clientWidth + 1,
          width: Math.round(winRect.width),
          top: Math.round(winRect.top),
          bottom: Math.round(winRect.bottom),
          tabBarBottom: Math.round(tabBarRect.bottom),
          subCardBarTop: Math.round(subCardBarRect.top),
          borderRadius: getComputedStyle(win).borderRadius,
        };
      });
      expect(subWinMobile95.docOverflow).toBe(false);
      expect(subWinMobile95.winOverflow).toBe(false);
      expect(subWinMobile95.width).toBe(382);
      expect(subWinMobile95.borderRadius).toBe('14px');
      expect(subWinMobile95.top).toBeGreaterThanOrEqual(subWinMobile95.tabBarBottom + 1);
      expect(subWinMobile95.bottom).toBeLessThanOrEqual(subWinMobile95.subCardBarTop - 1);

      // Keyboard-open visualViewport shrink check (844 -> 500)
      await mobilePage.evaluate(() => {
        window.__applyUiScale(100);
        document.documentElement.classList.add('kb-open', 'input-focused');
      });
      await mobilePage.setViewportSize({ width: 390, height: 500 });
      await mobilePage.waitForTimeout(200);
      const subWinKeyboard = await mobilePage.evaluate(() => {
        const vw = window.innerWidth;
        const win = document.querySelector('.subsession-window') as HTMLElement;
        const winRect = win.getBoundingClientRect();
        const tabBarRect = document.querySelector('.tab-bar')!.getBoundingClientRect();
        const subBarDisplay = getComputedStyle(document.querySelector('.subcard-bar')!).display;
        return {
          subBarDisplay,
          docOverflow: document.documentElement.scrollWidth > vw,
          winOverflow: win.scrollWidth > win.clientWidth + 1,
          top: Math.round(winRect.top),
          bottom: Math.round(winRect.bottom),
          height: Math.round(winRect.height),
          tabBarBottom: Math.round(tabBarRect.bottom),
          borderRadius: getComputedStyle(win).borderRadius,
        };
      });
      expect(subWinKeyboard.subBarDisplay).toBe('none');
      expect(subWinKeyboard.docOverflow).toBe(false);
      expect(subWinKeyboard.winOverflow).toBe(false);
      expect(subWinKeyboard.borderRadius).toBe('14px');
      expect(subWinKeyboard.top).toBeGreaterThanOrEqual(subWinKeyboard.tabBarBottom + 1);
      expect(subWinKeyboard.bottom).toBeLessThanOrEqual(500);
      expect(subWinKeyboard.height).toBeLessThan(500);

      // Desktop 1280x800 check with SubSessionWindow floating
      const desktopPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await desktopPage.route('https://imcodes.test/**', (route) => route.fulfill({ contentType: 'text/html', body: withCssInHead(TEST_HTML) }));
      await desktopPage.goto('https://imcodes.test/');
      await desktopPage.addScriptTag({ content: bundleCode });
      await desktopPage.evaluate(() => {
        window.__setNonDevPref('non_developer');
        window.__mountSubWindow(false);
      });
      await desktopPage.waitForSelector('.subsession-window [data-testid="session-model-trigger"]');

      const desktopWin = await desktopPage.evaluate(() => {
        const win = document.querySelector('.subsession-window') as HTMLElement | null;
        if (!win) return { found: false, winOverflow: false, borderRadius: '', hasTools: true, hasTargetMachine: false, hasStop: false };
        return {
          found: true,
          winOverflow: win.scrollWidth > win.clientWidth + 1,
          borderRadius: getComputedStyle(win).borderRadius,
          hasTools: Boolean(win.querySelector('.shortcut-btn-tools-wrapper')),
          hasTargetMachine: Boolean(win.querySelector('[data-testid="target-machine-btn"]')),
          hasStop: Boolean(win.querySelector('.shortcut-btn-stop')),
        };
      });
      expect(desktopWin.found).toBe(true);
      expect(desktopWin.winOverflow).toBe(false);
      expect(desktopWin.borderRadius).toBe('14px');
      const desktopSubWinShot = process.env.SUBWIN_DESKTOP_SCREENSHOT_PATH;
      if (desktopSubWinShot) {
        await desktopPage.screenshot({ path: desktopSubWinShot });
      }
      expect(desktopWin.hasTools).toBe(false);
      expect(desktopWin.hasTargetMachine).toBe(true);
      expect(desktopWin.hasStop).toBe(true);
      const desktopToggle = desktopPage.getByRole('button', { name: 'non_dev_mode.toggle_aria' });
      const desktopIcon = desktopToggle.locator('svg');
      const desktopRect = await desktopToggle.boundingBox();
      expect(desktopRect).not.toBeNull();
      expect(desktopRect!.width).toBeCloseTo(28, 1);
      expect(await desktopIcon.innerHTML()).toBe(ordinaryIcon);
      await desktopToggle.press('Enter');
      await expect.poll(() => desktopToggle.getAttribute('aria-pressed')).toBe('false');
      expect(await desktopIcon.innerHTML()).toBe(developerIcon);
      const desktopRectAfter = await desktopToggle.boundingBox();
      expect(desktopRectAfter).not.toBeNull();
      expect(desktopRectAfter!.width).toBeCloseTo(28, 1);
      expect(desktopRectAfter!.height).toBeCloseTo(desktopRect!.height, 1);
      const desktopWrench = desktopPage.locator('.subsession-window .shortcut-btn-tools');
      const wrenchPressed = await desktopWrench.getAttribute('aria-pressed');
      await desktopWrench.click();
      await expect.poll(() => desktopWrench.getAttribute('aria-pressed')).toBe(wrenchPressed === 'true' ? 'false' : 'true');
      await desktopToggle.press('Space');
      await expect.poll(() => desktopToggle.getAttribute('aria-pressed')).toBe('true');
      expect(await desktopIcon.innerHTML()).toBe(ordinaryIcon);
    } finally {
      await browser.close();
    }
  });

  it('keeps mobile header buttons >=28px, strictly single-row, unclipped, non-overlapping, and hit-testable at 320px/360px Android and 375px/393px (with and without shared-return + RD) when data-non-developer-mode="true"', { timeout: 30000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium, devices } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(here, '../src/styles.css'));
    const buildShellHtml = (withSharedReturn: boolean, nativePlatform?: 'android') => `<!doctype html>
      <html${nativePlatform ? ` data-native-platform="${nativePlatform}"` : ''}>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width,initial-scale=1">
          <style>${css}</style>
        </head>
        <body style="margin:0;background:#080b10;color:#f1f4f7;">
          <div class="layout layout-mobile" data-non-developer-mode="true" style="width:100vw;height:100vh;display:flex;flex-direction:column;overflow:hidden;">
            <main class="main" style="flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;">
              <div class="mobile-server-bar${withSharedReturn ? ' has-shared-return' : ''}">
                <button class="mobile-sidebar-toggle" type="button">≡</button>
                <div class="mobile-server-switcher-wrap">
                  <button type="button" class="mobile-server-btn">
                    <span class="mobile-server-btn-icon">☁</span>
                    ${withSharedReturn ? '<span class="share-state-indicator share-state-indicator-icon-only"><span class="share-state-icon">⇄</span></span>' : ''}
                    <span class="mobile-server-btn-name">Production Primary Long Server Name</span>
                    <span class="mobile-server-latency">48ms</span>
                    <span class="mobile-server-btn-chevron">▾</span>
                  </button>
                </div>
                ${withSharedReturn ? '<button type="button" class="mobile-shared-return-btn" data-testid="shared-return-quick-btn">←</button>' : ''}
                <div class="mobile-server-actions">
                  <div class="mobile-remote-desktop-group" data-testid="mobile-remote-desktop-group">
                    <button type="button" class="view-toggle daemon-remote-desktop-btn" data-testid="mobile-rd-btn"><svg width="16" height="16" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/></svg></button>
                    <button type="button" class="controlled-nodes-quick-trigger" data-testid="mobile-rd-quick-btn">▾</button>
                  </div>
                  <button type="button" class="view-toggle" data-testid="mobile-files-btn">📁<span class="file-badge">4</span></button>
                  <button type="button" class="view-toggle" data-testid="mobile-browser-btn">🌐</button>
                  <button type="button" class="view-toggle global-task-mode-entry-btn mobile-task-mode-btn" data-testid="mobile-task-mode-btn"><svg width="16" height="16" viewBox="0 0 24 24"><path d="m3 7 2 2 3-4"/></svg><span class="global-task-mode-badge">2</span></button>
                  <button type="button" class="view-toggle mobile-cloud-docs-marquee-btn" data-testid="mobile-cloud-docs-btn" aria-pressed="false"><svg width="17" height="17" viewBox="0 0 24 24"><path d="M5.5 3.5h7.25L18.5 9.25V20.5H5.5z"/></svg></button>
                  <button type="button" class="view-toggle" data-testid="mobile-view-toggle-btn">⌨</button>
                </div>
              </div>
              <div class="tab-bar" role="tablist">
                <div class="tab-wrap"><button class="tab brain active" role="tab">cd</button></div>
                <div class="tab-wrap"><button class="tab" role="tab">aip</button></div>
                <div class="tab-wrap"><button class="tab" role="tab">dj</button></div>
                <button class="tab-add-btn" type="button">＋</button>
              </div>
              <div class="chat-view" style="flex:1;min-height:0;"></div>
              <div class="session-usage-footer">
                <div class="session-usage-stats">
                  <span style="margin-left:auto;display:flex;gap:6px;align-items:center;">
                    <button type="button" data-testid="nondev-mode-toggle" class="shortcut-btn shortcut-btn-icon shortcut-btn-nondev-mode is-on" aria-pressed="true">N</button>
                  </span>
                </div>
              </div>
              <div class="controls-wrapper">
                <div class="controls">
                  <div class="composer-mobile-side-actions">
                    <button type="button" class="btn btn-voice btn-attachment-mobile-stacked">＋</button>
                  </div>
                  <div class="controls-composer controls-composer-with-trailing controls-composer-voice-ready">
                    <div class="controls-input controls-input-with-trailing controls-input-with-trailing-2" contenteditable="false" data-placeholder="Hold to talk"></div>
                    <div class="controls-composer-trailing-actions">
                      <button type="button" class="btn btn-voice btn-voice-embedded-compact">🎤</button>
                      <button type="button" class="btn btn-primary btn-send-embedded-compact">↑</button>
                    </div>
                  </div>
                </div>
              </div>
              <div class="subcard-bar subcard-bar-mobile">
                <div class="subsession-bar">
                  <button type="button" class="subsession-card mobile open"><span class="subsession-card-icon">cc</span><span class="subsession-card-label">Ag3</span></button>
                  <button type="button" class="subsession-card mobile"><span class="subsession-card-icon">cx</span><span class="subsession-card-label">Cx1</span></button>
                </div>
              </div>
            </main>
          </div>
        </body>
      </html>`;

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const viewports: Array<{ width: number; height: number; nativePlatform?: 'android' }> = [
        { width: 320, height: 640, nativePlatform: 'android' },
        { width: 360, height: 800, nativePlatform: 'android' },
        { width: 375, height: 812 },
        { width: 393, height: 852 },
      ];
      for (const viewport of viewports) {
        for (const withSharedReturn of [false, true]) {
          const page = await browser.newPage({
            ...devices['iPhone 13 mini'],
            viewport: { width: viewport.width, height: viewport.height },
          });
          try {
            await page.setContent(buildShellHtml(withSharedReturn, viewport.nativePlatform));

            const metrics = await page.evaluate(() => {
              const vw = window.innerWidth;
              const header = document.querySelector('.mobile-server-bar') as HTMLElement;
              const actions = document.querySelector('.mobile-server-actions') as HTMLElement;
              const serverBtn = document.querySelector('.mobile-server-btn') as HTMLElement;
              const serverName = document.querySelector('.mobile-server-btn-name') as HTMLElement;
              const cloudBtn = document.querySelector('[data-testid="mobile-cloud-docs-btn"]') as HTMLElement;
              const nonDevBtn = document.querySelector('[data-testid="nondev-mode-toggle"]') as HTMLElement;
              const composer = document.querySelector('.controls-composer') as HTMLElement;
              const tabBar = document.querySelector('.tab-bar') as HTMLElement;
              const tabWraps = Array.from(tabBar.querySelectorAll('.tab-wrap')) as HTMLElement[];
              const lastTabRect = tabWraps[tabWraps.length - 1]!.getBoundingClientRect();
              const tabAddBtn = tabBar.querySelector('.tab-add-btn') as HTMLElement;
              const tabAddRect = tabAddBtn.getBoundingClientRect();
              const subBar = document.querySelector('.subsession-bar') as HTMLElement;

              const headerButtons = Array.from(header.querySelectorAll('button')).map((el) => {
                const r = el.getBoundingClientRect();
                const cx = r.left + r.width / 2;
                const cy = r.top + r.height / 2;
                const hit = document.elementFromPoint(cx, cy);
                const id = el.getAttribute('data-testid') || el.className;
                return {
                  id,
                  width: r.width,
                  height: r.height,
                  left: r.left,
                  right: r.right,
                  top: r.top,
                  bottom: r.bottom,
                  hitInsideButton: Boolean(hit && (hit === el || el.contains(hit))),
                };
              });

              const overlaps: string[] = [];
              let maxCenterYDelta = 0;
              for (let i = 0; i < headerButtons.length; i += 1) {
                for (let j = i + 1; j < headerButtons.length; j += 1) {
                  const a = headerButtons[i]!;
                  const b = headerButtons[j]!;
                  const cyDelta = Math.abs((a.top + a.height / 2) - (b.top + b.height / 2));
                  if (cyDelta > maxCenterYDelta) maxCenterYDelta = cyDelta;
                  if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5
                    && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) {
                    overlaps.push(`${a.id}<->${b.id}`);
                  }
                }
              }

              return {
                vw,
                docOverflow: document.documentElement.scrollWidth > vw,
                headerFlexWrap: getComputedStyle(header).flexWrap,
                headerHeight: header.getBoundingClientRect().height,
                headerRight: Math.round(header.getBoundingClientRect().right),
                actionsRight: Math.round(actions.getBoundingClientRect().right),
                serverBtnWidth: serverBtn.getBoundingClientRect().width,
                serverNameTextOverflow: getComputedStyle(serverName).textOverflow,
                serverNameTruncated: serverName.scrollWidth > serverName.clientWidth,
                maxCenterYDelta,
                cloudRect: cloudBtn.getBoundingClientRect(),
                nonDevRect: nonDevBtn.getBoundingClientRect(),
                headerButtons,
                overlaps,
                composerRadius: getComputedStyle(composer).borderRadius,
                tabBarRadius: getComputedStyle(tabBar).borderRadius,
                tabAddGapAfterLastTab: tabAddRect.left - lastTabRect.right,
                tabAddWidth: tabAddRect.width,
                tabAddHeight: tabAddRect.height,
                tabAddMarginLeft: getComputedStyle(tabAddBtn).marginLeft,
                subBarRadius: getComputedStyle(subBar).borderRadius,
                mainBg: getComputedStyle(document.querySelector('.main') as HTMLElement).backgroundColor,
              };
            });

            expect(metrics.docOverflow).toBe(false);
            expect(metrics.headerFlexWrap).toBe('nowrap');
            expect(metrics.headerHeight, `${viewport.width}px shared=${withSharedReturn} single-row header height`).toBeLessThanOrEqual(46);
            expect(metrics.maxCenterYDelta, `${viewport.width}px shared=${withSharedReturn} single-row center alignment`).toBeLessThanOrEqual(6);
            expect(metrics.headerRight).toBeLessThanOrEqual(metrics.vw + 1);
            expect(metrics.actionsRight).toBeLessThanOrEqual(metrics.vw + 1);
            if (viewport.width >= 360) {
              expect(metrics.serverBtnWidth).toBeGreaterThanOrEqual(80);
            }
            expect(metrics.serverNameTextOverflow).toBe('ellipsis');
            expect(metrics.serverNameTruncated).toBe(true);
            expect(metrics.overlaps).toEqual([]);
            for (const btn of metrics.headerButtons) {
              expect(btn.width, `${viewport.width}px shared=${withSharedReturn} ${btn.id} width >= 28`).toBeGreaterThanOrEqual(27.9);
              expect(btn.height, `${viewport.width}px shared=${withSharedReturn} ${btn.id} height >= 28`).toBeGreaterThanOrEqual(27.9);
              expect(btn.left, `${viewport.width}px shared=${withSharedReturn} ${btn.id} left >= 0`).toBeGreaterThanOrEqual(-0.5);
              expect(btn.right, `${viewport.width}px shared=${withSharedReturn} ${btn.id} right <= vw`).toBeLessThanOrEqual(metrics.vw + 0.5);
              expect(btn.hitInsideButton, `${viewport.width}px shared=${withSharedReturn} ${btn.id} center hit`).toBe(true);
            }
            expect(metrics.cloudRect.width).toBeGreaterThanOrEqual(27.9);
            expect(metrics.cloudRect.height).toBeGreaterThanOrEqual(27.9);
            expect(metrics.nonDevRect.width).toBeGreaterThanOrEqual(26);
            expect(metrics.nonDevRect.right).toBeLessThanOrEqual(metrics.vw + 1);
            expect(metrics.composerRadius).toBe('26px');
            expect(metrics.tabBarRadius).toBe('14px');
            expect(metrics.tabAddGapAfterLastTab).toBeGreaterThanOrEqual(0);
            expect(metrics.tabAddGapAfterLastTab).toBeLessThanOrEqual(12);
            expect(metrics.tabAddMarginLeft).toBe('2px');
            expect(metrics.tabAddWidth).toBeCloseTo(28, 0);
            expect(metrics.tabAddHeight).toBeCloseTo(28, 0);
            expect(metrics.subBarRadius).toBe('14px');
            expect(metrics.mainBg).toBe('rgb(8, 11, 16)');

            // Regression check: opening MobileServerMenu inside .mobile-server-switcher-wrap must NOT be clipped
            // by header/wrapper overflow and its items must remain visible and hit-testable below the header.
            const menuMetrics = await page.evaluate(() => {
              const wrap = document.querySelector('.mobile-server-switcher-wrap') as HTMLElement;
              const header = document.querySelector('.mobile-server-bar') as HTMLElement;
              const menu = document.createElement('div');
              menu.className = 'mobile-server-menu';
              menu.innerHTML = '<div class="mobile-server-menu-body"><button type="button" class="mobile-server-menu-item mobile-server-menu-server" data-testid="mobile-server-menu-option">Server Two</button></div>';
              wrap.appendChild(menu);

              const headerRect = header.getBoundingClientRect();
              const menuRect = menu.getBoundingClientRect();
              const item = menu.querySelector('[data-testid="mobile-server-menu-option"]') as HTMLElement;
              const itemRect = item.getBoundingClientRect();
              const cx = itemRect.left + itemRect.width / 2;
              const cy = itemRect.top + itemRect.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              return {
                wrapOverflow: getComputedStyle(wrap).overflowY,
                headerHeightAfterMenu: headerRect.height,
                docOverflowAfterMenu: document.documentElement.scrollWidth > window.innerWidth,
                menuHeight: menuRect.height,
                itemTop: itemRect.top,
                itemBottom: itemRect.bottom,
                itemHeight: itemRect.height,
                headerBottom: headerRect.bottom,
                hitInsideItem: Boolean(hit && (hit === item || item.contains(hit))),
              };
            });
            expect(menuMetrics.wrapOverflow).toBe('visible');
            expect(menuMetrics.headerHeightAfterMenu).toBeLessThanOrEqual(46);
            expect(menuMetrics.docOverflowAfterMenu).toBe(false);
            expect(menuMetrics.menuHeight).toBeGreaterThan(20);
            expect(menuMetrics.itemTop).toBeGreaterThanOrEqual(menuMetrics.headerBottom);
            expect(menuMetrics.itemHeight).toBeGreaterThanOrEqual(28);
            expect(menuMetrics.hitInsideItem, `${viewport.width}px shared=${withSharedReturn} server menu item clickable`).toBe(true);
          } finally {
            await page.close();
          }
        }
      }
    } finally {
      await browser.close();
    }
  });

  it('stacks Non-Developer sub-session cards vertically with compact width, zero child overlap, and smooth horizontal scroll on mobile and desktop', { timeout: 30000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium, devices } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(here, '../src/styles.css'));
    const buildCardsHtml = (nonDev: boolean, androidNarrow = false) => `<!doctype html>
      <html ${androidNarrow ? 'data-native-platform="android"' : ''}>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width,initial-scale=1">
          <style>${css}</style>
        </head>
        <body style="margin:0;background:#080b10;color:#f1f4f7;">
          <div class="layout layout-mobile" ${nonDev ? 'data-non-developer-mode="true"' : ''} style="width:100vw;height:100vh;display:flex;flex-direction:column;overflow:hidden;">
            <main class="main" style="flex:1;min-height:0;display:flex;flex-direction:column;justify-content:flex-end;overflow:hidden;">
              <div class="subcard-bar subcard-bar-mobile">
                <div class="subsession-row-with-close">
                  <button type="button" class="subsession-close-all-strip">×</button>
                  <div class="subsession-bar">
                    <button type="button" class="subsession-card has-seq mobile open focused subcard-running-pulse">
                      <sup class="subsession-card-seq">10</sup>
                      <span class="subsession-card-icon">ag</span>
                      <span class="subsession-card-label">ArchitectureReview</span>
                      <sub class="subsession-card-team">T</sub>
                      <span class="subsession-card-model">claude-sonnet-4-6</span>
                      <span class="subsession-card-custom-api">◉</span>
                      <span class="subcard-running">●</span>
                      <span class="subsession-card-pin">📌</span>
                      <span class="share-state-indicator share-state-indicator-icon-only"><span class="share-state-icon">⇄</span></span>
                      <span class="subsession-card-ctx"><span class="subsession-card-ctx-fill" style="width:65%"></span></span>
                    </button>
                    <button type="button" class="subsession-card has-seq mobile">
                      <sup class="subsession-card-seq">20</sup>
                      <span class="subsession-card-icon">cx</span>
                      <span class="subsession-card-label">CodexExecutor</span>
                      <sub class="subsession-card-team">T</sub>
                      <span class="subsession-card-model">gpt-5.3-codex</span>
                      <span class="subsession-card-custom-api">◉</span>
                      <span class="subsession-card-badge">⚠️</span>
                      <span class="subsession-card-pin">📌</span>
                      <span class="share-state-indicator share-state-indicator-icon-only"><span class="share-state-icon">⇄</span></span>
                      <span class="subsession-card-ctx"><span class="subsession-card-ctx-fill" style="width:40%"></span></span>
                    </button>
                    <button type="button" class="subsession-card has-seq mobile">
                      <sup class="subsession-card-seq">3</sup>
                      <span class="subsession-card-icon">gm</span>
                      <span class="subsession-card-label">GeminiWorker</span>
                      <sub class="subsession-card-team">T</sub>
                      <span class="subsession-card-model">gemini-2.5-pro</span>
                      <span class="subsession-card-badge">…</span>
                      <span class="subsession-card-pin">📌</span>
                      <span class="share-state-indicator share-state-indicator-icon-only"><span class="share-state-icon">⇄</span></span>
                      <span class="subsession-card-ctx"><span class="subsession-card-ctx-fill" style="width:85%"></span></span>
                    </button>
                    <button type="button" class="subsession-card has-seq mobile incognito"><sup class="subsession-card-seq">4</sup><span class="subsession-card-icon">cc</span><span class="subsession-card-label">SubFour</span><span class="subsession-card-model">haiku-4-5</span></button>
                    <button type="button" class="subsession-card has-seq mobile"><sup class="subsession-card-seq">5</sup><span class="subsession-card-icon">cx</span><span class="subsession-card-label">SubFive</span><span class="subsession-card-model">o4-mini</span></button>
                    <button type="button" class="subsession-card has-seq mobile"><sup class="subsession-card-seq">6</sup><span class="subsession-card-icon">cc</span><span class="subsession-card-label">SubSix</span><span class="subsession-card-model">sonnet</span></button>
                    <button type="button" class="subsession-card has-seq mobile"><sup class="subsession-card-seq">7</sup><span class="subsession-card-icon">cx</span><span class="subsession-card-label">SubSeven</span><span class="subsession-card-model">gpt-5.3-codex</span></button>
                    <button type="button" class="subsession-card has-seq mobile"><sup class="subsession-card-seq">8</sup><span class="subsession-card-icon">sh</span><span class="subsession-card-label">Sh1</span></button>
                  </div>
                </div>
              </div>
            </main>
          </div>
        </body>
      </html>`;

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      for (const cfg of [
        { width: 375, height: 812, androidNarrow: false },
        { width: 390, height: 844, androidNarrow: false },
        { width: 375, height: 812, androidNarrow: true },
        { width: 1280, height: 800, androidNarrow: false },
      ]) {
        const viewport = { width: cfg.width, height: cfg.height };
        const page = await browser.newPage({
          ...(viewport.width <= 430 ? devices['iPhone 13 mini'] : {}),
          viewport,
        });
        try {
          await page.setContent(buildCardsHtml(true, cfg.androidNarrow));
          const report = await page.evaluate(() => {
            const vw = window.innerWidth;
            const bar = document.querySelector('.subsession-bar') as HTMLElement;
            const barRect = bar.getBoundingClientRect();
            const cards = Array.from(bar.querySelectorAll('.subsession-card:not(.subsession-card-rail)')) as HTMLElement[];
            const cardReports = cards.map((card, idx) => {
              const cs = getComputedStyle(card);
              const cr = card.getBoundingClientRect();
              const icon = card.querySelector('.subsession-card-icon') as HTMLElement | null;
              const label = card.querySelector('.subsession-card-label') as HTMLElement | null;
              const model = card.querySelector('.subsession-card-model') as HTMLElement | null;
              const labelCs = label ? getComputedStyle(label) : null;
              const modelCs = model ? getComputedStyle(model) : null;
              const ir = icon?.getBoundingClientRect() ?? null;
              const lr = label?.getBoundingClientRect() ?? null;
              const mr = model?.getBoundingClientRect() ?? null;
              const parts = [
                '.subsession-card-seq',
                '.subsession-card-team',
                '.subsession-card-pin',
                '.subsession-card-icon',
                '.subsession-card-label',
                '.subsession-card-model',
                '.subcard-running',
                '.subsession-card-custom-api',
                '.subsession-card-badge',
                '.share-state-indicator',
                '.subsession-card-ctx',
              ]
                .map((sel) => {
                  const el = card.querySelector(sel) as HTMLElement | null;
                  return el ? { sel, rect: el.getBoundingClientRect() } : null;
                })
                .filter((x): x is { sel: string; rect: DOMRect } => x !== null);
              const childOverlaps: string[] = [];
              for (let i = 0; i < parts.length; i += 1) {
                for (let j = i + 1; j < parts.length; j += 1) {
                  const a = parts[i]!.rect;
                  const b = parts[j]!.rect;
                  if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.1
                    && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.1) {
                    childOverlaps.push(`${parts[i]!.sel}<->${parts[j]!.sel}`);
                  }
                }
              }
              const minTop = Math.min(cr.top, ...parts.map((p) => p.rect.top));
              const maxBottom = Math.max(cr.bottom, ...parts.map((p) => p.rect.bottom));
              return {
                idx,
                isOpen: card.classList.contains('open'),
                isFocused: card.classList.contains('focused'),
                isIncognito: card.classList.contains('incognito'),
                outlineStyle: cs.outlineStyle,
                boxShadow: cs.boxShadow,
                flexDirection: cs.flexDirection,
                borderTopWidth: cs.borderTopWidth,
                transform: cs.transform,
                width: cr.width,
                height: cr.height,
                iconBottom: ir?.bottom ?? null,
                labelTop: lr?.top ?? null,
                labelBottom: lr?.bottom ?? null,
                labelWidth: lr?.width ?? null,
                labelEllipsis: labelCs?.textOverflow ?? null,
                modelTop: mr?.top ?? null,
                modelWidth: mr?.width ?? null,
                modelEllipsis: modelCs?.textOverflow ?? null,
                clippedTop: minTop < barRect.top - 0.5,
                clippedBottom: maxBottom > barRect.bottom + 0.5,
                childOverlaps,
                parts,
              };
            });
            const crossCardOverlaps: string[] = [];
            for (let i = 0; i + 1 < cardReports.length; i += 1) {
              const aParts = cardReports[i]!.parts;
              const bParts = cardReports[i + 1]!.parts;
              for (const a of aParts) {
                for (const b of bParts) {
                  if (Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left) > 0.1
                    && Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top) > 0.1) {
                    crossCardOverlaps.push(`c${i}:${a.sel}<->c${i + 1}:${b.sel}`);
                  }
                }
              }
            }
            return {
              vw,
              docOverflow: document.documentElement.scrollWidth > vw,
              barHeight: barRect.height,
              barRadius: getComputedStyle(bar).borderRadius,
              barScrollable: bar.scrollWidth > bar.clientWidth,
              crossCardOverlaps,
              cardReports,
            };
          });

          const tag = `vp=${viewport.width} android=${cfg.androidNarrow}`;
          expect(report.docOverflow, tag).toBe(false);
          expect(report.barRadius, tag).toBe('14px');
          expect(report.barHeight, `${tag} compressed bar height`).toBeLessThanOrEqual(50);
          expect(report.crossCardOverlaps, `${tag} cross-card badge overlaps`).toEqual([]);
          if (viewport.width <= 430 && !cfg.androidNarrow) {
            expect(report.barScrollable, tag).toBe(true);
          }
          expect(report.cardReports.length, tag).toBe(8);
          for (const c of report.cardReports) {
            expect(c.flexDirection, `${tag} card=${c.idx}`).toBe('column');
            expect(c.width, `${tag} card=${c.idx} compact width`).toBeLessThanOrEqual(cfg.androidNarrow ? 48 : 68);
            expect(c.height, `${tag} card=${c.idx} compressed height`).toBeLessThanOrEqual(38);
            expect(c.borderTopWidth, `${tag} card=${c.idx}`).toBe('0px');
            expect(c.boxShadow, `${tag} card=${c.idx} visible border ring`).not.toBe('none');
            expect(c.transform, `${tag} card=${c.idx}`).toBe('none');
            if (c.isIncognito) {
              expect(c.outlineStyle, `${tag} card=${c.idx} incognito outline`).toBe('dashed');
            }
            expect(c.labelTop!, `${tag} card=${c.idx}`).toBeGreaterThanOrEqual(c.iconBottom! - 2);
            expect(c.labelWidth!, `${tag} card=${c.idx}`).toBeLessThanOrEqual(c.width + 0.5);
            expect(c.labelEllipsis, `${tag} card=${c.idx}`).toBe('ellipsis');
            if (c.modelTop !== null) {
              expect(c.modelTop, `${tag} card=${c.idx}`).toBeGreaterThanOrEqual(c.labelBottom! - 2);
              expect(c.modelWidth!, `${tag} card=${c.idx}`).toBeLessThanOrEqual(c.width + 0.5);
              expect(c.modelEllipsis, `${tag} card=${c.idx}`).toBe('ellipsis');
            }
            expect(c.clippedTop, `${tag} card=${c.idx} clippedTop`).toBe(false);
            expect(c.clippedBottom, `${tag} card=${c.idx} clippedBottom`).toBe(false);
            expect(c.childOverlaps, `${tag} card=${c.idx} overlaps`).toEqual([]);
          }

          // Developer Mode now shares the Global Apple Liquid Glass visual style when data-non-developer-mode is absent
          if (viewport.width === 375 && !cfg.androidNarrow) {
            await page.setContent(buildCardsHtml(false));
            const devOpenCard = await page.evaluate(() => {
              const card = document.querySelector('.subsession-card.open') as HTMLElement;
              const cs = getComputedStyle(card);
              return { borderTopWidth: cs.borderTopWidth, transform: cs.transform, flexDirection: cs.flexDirection };
            });
            expect(devOpenCard.flexDirection).toBe('column');
            expect(devOpenCard.borderTopWidth).toBe('0px');
            expect(devOpenCard.transform).toBe('none');
          }
        } finally {
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  });

  it('applies Global Apple Liquid Glass chrome to Developer Mode while hiding desktop composer scrollbar, keeping ChatView intact, and preserving desktop top-edge drag resize', { timeout: 30000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(here, '../src/styles.css'));
    const buildDesktopHtml = (nonDevMode: boolean) => `<!doctype html>
      <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width,initial-scale=1">
          <style>${css}</style>
        </head>
        <body style="margin:0;background:#080b10;color:#f1f4f7;">
          <div class="layout"${nonDevMode ? ' data-non-developer-mode="true"' : ''} style="width:100vw;height:100vh;display:flex;overflow:hidden;">
            <div class="server-icon-bar"><button type="button" class="server-icon server-icon-active">S</button></div>
            <div class="sidebar-panel" style="width:220px;"><div class="sidebar-panel-header">Servers</div><div class="sidebar-content"><div class="sidebar-header">Sessions</div><button type="button" class="server-item active">main</button><button type="button" class="session-tree-node session-tree-node--active">cd</button></div><div class="sidebar-pinned-panel"><div class="sidebar-pinned-header"><span class="sidebar-pinned-title">Pinned</span></div></div></div>
            <div class="subsession-vertical-rail-host subsession-vertical-rail-host-left">
              <div class="subsession-vertical-rail">
                <div class="subsession-vertical-rail-header"><span class="subsession-vertical-rail-title">Subs</span></div>
                <div class="subsession-vertical-rail-scroll">
                  <button type="button" class="subsession-card subsession-card-rail" data-testid="rail-closed" style="--subsession-accent-color:#f59e0b"><span class="subsession-card-label">closed</span></button>
                  <button type="button" class="subsession-card subsession-card-rail open" data-testid="rail-open" style="--subsession-accent-color:#f59e0b"><span class="subsession-card-label">open</span></button>
                </div>
              </div>
            </div>
            <main class="main" style="flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;">
              <div class="tab-bar" role="tablist">
                <div class="tab-wrap"><button class="tab brain active" role="tab">cd</button></div>
                <button class="tab-add-btn" type="button">＋</button>
              </div>
              <div class="chat-view" style="flex:1;min-height:0;overflow:auto;">
                <div class="chat-msg">
                  <div class="chat-bubble">Hello world</div>
                  <div class="chat-assistant">Assistant slate</div>
                  <div class="chat-user chat-user-origin-user">User message</div>
                  <div class="chat-user chat-user-origin-agent">Agent delivery</div>
                  <div class="chat-tool-card">Tool output</div>
                </div>
              </div>
              <div class="subcard" style="--subsession-accent-color:#34d399;height:90px;"><div class="subcard-header">card</div></div>
              <div class="subsession-window subsession-window-active" style="--subsession-accent-color:#f59e0b;min-height:40px;"><div class="subsession-header">win</div></div>
              <div class="task-pair-status-panel is-collapsed"></div>
              <div class="session-usage-footer">
                <div class="session-usage-stats">
                  <span data-testid="dev-ctx-cost">ctx 18% · $0.12</span>
                  <button type="button" data-testid="nondev-mode-toggle" class="shortcut-btn shortcut-btn-icon shortcut-btn-nondev-mode${nonDevMode ? ' is-on' : ''}">N</button>
                </div>
              </div>
              <div class="controls-wrapper">
                <div class="shortcuts-row">
                  <button type="button" data-testid="tools-on-btn" class="shortcut-btn shortcut-btn-tools is-on">Tools</button>
                  <button type="button" data-testid="clones-btn" class="shortcut-btn shortcut-btn-execution-clones">Clones</button>
                </div>
                <div class="controls">
                  <div class="controls-composer">
                    <div class="controls-composer-resize-edge resize-hover-surface" role="separator" tabindex="0"></div>
                    <div class="controls-input" contenteditable="true" role="textbox" aria-multiline="true" style="height:100px;min-height:100px;max-height:100px;">${Array.from({ length: 24 }, (_, i) => `<div>Line ${i + 1} with long text content</div>`).join('')}</div>
                  </div>
                  <button type="button" class="btn btn-secondary">Attach</button>
                  <button type="button" class="btn btn-primary">Send</button>
                </div>
              </div>
              <div class="subcard-bar">
                <div class="subcard-toolbar"><button type="button" class="subcard-add">+ New</button></div>
                <div class="subsession-bar">
                  <button type="button" class="subsession-card" data-testid="dev-sub-closed" style="--subsession-accent-color:#f59e0b"><span class="subsession-card-icon">cc</span><span class="subsession-card-label">Ag2</span></button>
                  <button type="button" class="subsession-card open" data-testid="dev-sub-open" style="--subsession-accent-color:#f59e0b"><span class="subsession-card-icon">cc</span><span class="subsession-card-label">Ag3</span><span class="subsession-card-model">opus</span></button>
                </div>
              </div>
            </main>
            <aside class="supervision-task-console is-desktop" style="width:200px;"><div class="supervision-task-console-header"><h2>Tasks</h2></div></aside>
          </div>
          <div class="menu-dropdown" style="position:fixed;top:0;left:0;">Menu</div>
          <div class="ask-dialog" style="position:fixed;top:0;left:0;">Ask</div>
          <div class="subsession-context-menu" style="position:fixed;top:0;left:0;">Ctx</div>
          <script>
            const edge = document.querySelector('.controls-composer-resize-edge');
            const input = document.querySelector('.controls-input');
            let resizing = false;
            let startY = 0;
            let startH = 100;
            edge.addEventListener('pointerdown', (e) => {
              resizing = true;
              startY = e.clientY;
              startH = parseFloat(input.style.height) || input.getBoundingClientRect().height;
              document.body.classList.add('composer-height-resizing', 'composer-height-resizing-top');
            });
            window.addEventListener('pointermove', (e) => {
              if (!resizing) return;
              const next = Math.max(56, Math.min(360, startH + (startY - e.clientY)));
              input.style.height = next + 'px';
              input.style.minHeight = next + 'px';
              input.style.maxHeight = next + 'px';
            });
            window.addEventListener('pointerup', () => {
              resizing = false;
              document.body.classList.remove('composer-height-resizing', 'composer-height-resizing-top');
            });
          </script>
        </body>
      </html>`;

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      try {
        await page.setContent(buildDesktopHtml(false));

        const initial = await page.evaluate(() => {
          const main = document.querySelector('.main') as HTMLElement;
          const tabBar = document.querySelector('.tab-bar') as HTMLElement;
          const controls = document.querySelector('.controls') as HTMLElement;
          const input = document.querySelector('.controls-input') as HTMLElement;
          const edge = document.querySelector('.controls-composer-resize-edge') as HTMLElement;
          const subBar = document.querySelector('.subsession-bar') as HTMLElement;
          const shortcuts = document.querySelector('.shortcuts-row') as HTMLElement;
          const subToolbar = document.querySelector('.subcard-toolbar') as HTMLElement;
          const stats = document.querySelector('[data-testid="dev-ctx-cost"]') as HTMLElement;
          const chatBubble = document.querySelector('.chat-bubble') as HTMLElement;
          const controlsCs = getComputedStyle(controls);
          const inputCs = getComputedStyle(input);
          const edgeRect = edge.getBoundingClientRect();
          const controlsRect = controls.getBoundingClientRect();
          const hit = document.elementFromPoint(edgeRect.left + edgeRect.width / 2, edgeRect.top + edgeRect.height / 2);
          input.scrollTop = 120;
          return {
            mainBg: getComputedStyle(main).backgroundColor,
            tabBarRadius: getComputedStyle(tabBar).borderRadius,
            subBarRadius: getComputedStyle(subBar).borderRadius,
            controlsRadius: controlsCs.borderRadius,
            controlsFlexWrap: controlsCs.flexWrap,
            controlsBorderTopWidth: controlsCs.borderTopWidth,
            controlsBoxShadowIdle: controlsCs.boxShadow,
            shortcutsVisible: getComputedStyle(shortcuts).display !== 'none',
            subToolbarVisible: getComputedStyle(subToolbar).display !== 'none',
            statsVisible: getComputedStyle(stats).display !== 'none',
            chatBubbleBg: getComputedStyle(chatBubble).backgroundColor,
            chatViewBg: getComputedStyle(document.querySelector('.chat-view') as HTMLElement).backgroundColor,
            chatAssistantBg: getComputedStyle(document.querySelector('.chat-assistant') as HTMLElement).backgroundColor,
            chatOriginAgentBg: getComputedStyle(document.querySelector('.chat-user-origin-agent') as HTMLElement).backgroundColor,
            serverBarBgImg: getComputedStyle(document.querySelector('.server-icon-bar') as HTMLElement).backgroundImage,
            sidebarPanelBgImg: getComputedStyle(document.querySelector('.sidebar-panel') as HTMLElement).backgroundImage,
            railHeaderBgImg: getComputedStyle(document.querySelector('.subsession-vertical-rail-header') as HTMLElement).backgroundImage,
            supConsoleBgImg: getComputedStyle(document.querySelector('.supervision-task-console') as HTMLElement).backgroundImage,
            askDialogBgImg: getComputedStyle(document.querySelector('.ask-dialog') as HTMLElement).backgroundImage,
            menuDropdownBgImg: getComputedStyle(document.querySelector('.menu-dropdown') as HTMLElement).backgroundImage,
            subClosedShadow: getComputedStyle(document.querySelector('[data-testid="dev-sub-closed"]') as HTMLElement).boxShadow,
            subOpenShadow: getComputedStyle(document.querySelector('[data-testid="dev-sub-open"]') as HTMLElement).boxShadow,
            railClosedTop: getComputedStyle(document.querySelector('[data-testid="rail-closed"]') as HTMLElement).borderTopColor,
            railOpenTop: getComputedStyle(document.querySelector('[data-testid="rail-open"]') as HTMLElement).borderTopColor,
            subWinBorderColor: getComputedStyle(document.querySelector('.subsession-window') as HTMLElement).borderTopColor,
            nonDevOffStyle: (() => {
              const btn = document.querySelector('[data-testid="nondev-mode-toggle"]') as HTMLElement;
              const cs = getComputedStyle(btn);
              return { bgImage: cs.backgroundImage, color: cs.color, borderColor: cs.borderTopColor, boxShadow: cs.boxShadow };
            })(),
            toolsOnStyle: (() => {
              const btn = document.querySelector('[data-testid="tools-on-btn"]') as HTMLElement;
              const cs = getComputedStyle(btn);
              return { bgColor: cs.backgroundColor, color: cs.color, borderColor: cs.borderTopColor };
            })(),
            clonesStyle: (() => {
              const btn = document.querySelector('[data-testid="clones-btn"]') as HTMLElement;
              const cs = getComputedStyle(btn);
              return { color: cs.color, borderColor: cs.borderTopColor };
            })(),
            scrollbarWidth: inputCs.scrollbarWidth,
            inputScrollable: input.scrollHeight > input.clientHeight,
            inputScrollTop: input.scrollTop,
            inputScrollbarGutterWidth:
              input.offsetWidth
              - input.clientWidth
              - (parseFloat(inputCs.borderLeftWidth) || 0)
              - (parseFloat(inputCs.borderRightWidth) || 0),
            edgeCursor: getComputedStyle(edge).cursor,
            edgeHit: Boolean(hit && (hit === edge || edge.contains(hit))),
            edgeAfterLeft: getComputedStyle(edge, '::after').left,
            edgeAfterRight: getComputedStyle(edge, '::after').right,
            edgeAfterRadius: getComputedStyle(edge, '::after').borderRadius,
            edgeRect: { x: edgeRect.left + edgeRect.width / 2, y: edgeRect.top + edgeRect.height / 2 },
            controlsTop: controlsRect.top,
            inputHeight: input.getBoundingClientRect().height,
          };
        });

        expect(initial.mainBg).toBe('rgb(8, 11, 16)');
        expect(initial.chatViewBg).toBe('rgb(17, 21, 29)');
        expect(initial.chatAssistantBg).toBe('rgb(29, 34, 43)');
        expect(initial.chatOriginAgentBg).toBe('rgb(29, 34, 43)');
        expect(initial.serverBarBgImg).not.toContain('repeating-linear-gradient');
        expect(initial.sidebarPanelBgImg).not.toContain('repeating-linear-gradient');
        expect(initial.railHeaderBgImg).not.toContain('34, 211, 238');
        expect(initial.supConsoleBgImg).not.toContain('34, 211, 238');
        expect(initial.askDialogBgImg).toContain('linear-gradient');
        expect(initial.menuDropdownBgImg).toContain('linear-gradient');
        expect(initial.subClosedShadow).toContain('rgba(255, 255, 255, 0.08)');
        expect(initial.subOpenShadow).not.toBe(initial.subClosedShadow);
        expect(initial.subOpenShadow).not.toContain('rgba(255, 255, 255, 0.08)');
        expect(initial.railClosedTop).toBe('rgba(255, 255, 255, 0.1)');
        expect(initial.railOpenTop).not.toBe('rgba(255, 255, 255, 0.1)');
        expect(initial.subWinBorderColor).toBe('rgb(245, 158, 11)');
        expect(initial.tabBarRadius).toBe('14px');
        expect(initial.subBarRadius).toBe('14px');
        expect(initial.controlsRadius).toBe('22px');
        expect(initial.controlsFlexWrap).toBe('wrap');
        expect(initial.controlsBorderTopWidth).toBe('0px');
        expect(initial.shortcutsVisible).toBe(true);
        expect(initial.subToolbarVisible).toBe(true);
        expect(initial.statsVisible).toBe(true);
        expect(initial.scrollbarWidth).toBe('none');
        expect(initial.inputScrollable).toBe(true);
        expect(initial.inputScrollTop).toBeGreaterThan(0);
        expect(initial.inputScrollbarGutterWidth).toBe(0);
        expect(initial.edgeCursor).toBe('ns-resize');
        expect(initial.edgeHit).toBe(true);
        expect(initial.edgeAfterLeft).toBe('16px');
        expect(initial.edgeAfterRight).toBe('16px');
        expect(initial.edgeAfterRadius).toBe('999px');
        expect(initial.inputHeight).toBeCloseTo(100, 1);

        // Hover top edge -> pill-inset highlight + .controls top inset highlight activates (wait past 0.14s CSS transition)
        await page.mouse.move(initial.edgeRect.x, initial.edgeRect.y);
        await expect.poll(async () => page.evaluate(() => {
          const edge = document.querySelector('.controls-composer-resize-edge') as HTMLElement;
          return parseFloat(getComputedStyle(edge, '::after').opacity);
        }), { timeout: 2000 }).toBe(1);
        const hovered = await page.evaluate(() => {
          const controls = document.querySelector('.controls') as HTMLElement;
          const edge = document.querySelector('.controls-composer-resize-edge') as HTMLElement;
          return {
            controlsBoxShadow: getComputedStyle(controls).boxShadow,
            afterOpacity: getComputedStyle(edge, '::after').opacity,
            afterBoxShadow: getComputedStyle(edge, '::after').boxShadow,
          };
        });
        expect(parseFloat(hovered.afterOpacity)).toBeGreaterThanOrEqual(0.99);
        expect(hovered.afterBoxShadow).not.toBe('none');
        expect(hovered.controlsBoxShadow).not.toBe(initial.controlsBoxShadowIdle);

        // Dragging top edge UP increases composer height; dragging DOWN decreases it
        await page.mouse.down();
        await page.mouse.move(initial.edgeRect.x, initial.edgeRect.y - 60);
        const grown = await page.evaluate(() => ({
          resizingClass: document.body.classList.contains('composer-height-resizing-top'),
          height: (document.querySelector('.controls-input') as HTMLElement).getBoundingClientRect().height,
        }));
        expect(grown.resizingClass).toBe(true);
        expect(grown.height).toBeCloseTo(160, 1);

        await page.mouse.move(initial.edgeRect.x, initial.edgeRect.y + 20);
        await page.mouse.up();
        const shrunk = await page.evaluate(() => ({
          resizingClass: document.body.classList.contains('composer-height-resizing-top'),
          height: (document.querySelector('.controls-input') as HTMLElement).getBoundingClientRect().height,
        }));
        expect(shrunk.resizingClass).toBe(false);
        expect(shrunk.height).toBeCloseTo(80, 1);

        // Toggle .shortcut-btn-nondev-mode ON vs OFF and semantic active shortcuts retain highlight styles (not overridden by neutral shortcut selector)
        expect(initial.nonDevOffStyle.bgImage).toBe('none');
        expect(initial.nonDevOffStyle.color).toBe('rgb(203, 213, 225)');
        expect(initial.nonDevOffStyle.borderColor).toBe('rgba(255, 255, 255, 0.14)');
        expect(initial.nonDevOffStyle.boxShadow).toBe('none');
        expect(initial.toolsOnStyle.color).toBe('rgb(134, 239, 172)');
        expect(initial.toolsOnStyle.borderColor).toBe('rgba(52, 211, 153, 0.62)');
        expect(initial.clonesStyle.color).toBe('rgb(221, 214, 254)');

        await page.setContent(buildDesktopHtml(true));
        const nonDevOnStyle = await page.evaluate(() => {
          const btn = document.querySelector('[data-testid="nondev-mode-toggle"]') as HTMLElement;
          const cs = getComputedStyle(btn);
          return { bgImage: cs.backgroundImage, color: cs.color, borderColor: cs.borderTopColor, boxShadow: cs.boxShadow };
        });
        expect(nonDevOnStyle.bgImage).toContain('linear-gradient');
        expect(nonDevOnStyle.color).toBe('rgb(255, 255, 255)');
        expect(nonDevOnStyle.borderColor).toBe('rgba(255, 255, 255, 0.3)');
        expect(nonDevOnStyle.boxShadow).not.toBe('none');
      } finally {
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });

  it('removes the double safe-area gap below mobile .subsession-bar when .subcard-mobile-footer-status is rendered while keeping seq badges clear and preserving footer safe-area clearance', { timeout: 30000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium, devices } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(here, '../src/styles.css'));
    const buildHtml = (opts: {
      sab: number;
      capSafeBottom?: number;
      android: boolean;
      withFooter: boolean;
      expanded: boolean;
      inlineFooter?: boolean;
      emptyNonInline?: boolean;
    }) => {
      const resolvedCss = css.replace(/env\(safe-area-inset-bottom,\s*0px\)/g, `${opts.sab}px`);
      const capStyle = opts.capSafeBottom !== undefined ? `--safe-area-inset-bottom:${opts.capSafeBottom}px;` : '';
      const barClasses = [
        'subcard-bar',
        'subcard-bar-mobile',
        opts.expanded ? 'subcard-bar-mobile-expanded' : '',
        opts.inlineFooter || opts.emptyNonInline ? 'subcard-bar-mobile-empty' : '',
        opts.inlineFooter ? 'subcard-bar-mobile-inline-footer' : '',
      ].filter(Boolean).join(' ');
      const footerMarkup = opts.withFooter
        ? `<div class="subcard-mobile-footer-status${opts.inlineFooter ? ' subcard-mobile-footer-status-inline' : ''}" data-testid="mobile-subsession-footer-status">
            <span class="daemon-local-clock subcard-mobile-footer-clock">14:56:33</span>
            <span class="badge badge-online">● Online</span>
            <span class="subcard-mobile-footer-version">v20261211</span>
          </div>`
        : '';
      return `<!doctype html>
        <html style="--sab:${opts.sab}px;${capStyle}"${opts.android ? ' data-native-platform="android"' : ''}>
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width,initial-scale=1">
            <style>${resolvedCss}</style>
          </head>
          <body style="margin:0;background:#080b10;color:#f1f4f7;">
            <div class="layout layout-mobile" data-non-developer-mode="true" style="width:100vw;height:100vh;display:flex;flex-direction:column;overflow:hidden;">
              <main class="main" style="flex:1;min-height:0;display:flex;flex-direction:column;justify-content:flex-end;overflow:hidden;">
                <div class="${barClasses}">
                  <div class="subcard-toolbar">
                    <button type="button" class="subcard-toolbar-btn">▲</button>
                    ${opts.inlineFooter ? footerMarkup : ''}
                  </div>
                  ${!opts.inlineFooter && !opts.emptyNonInline ? `
                  <div class="subsession-row-with-close">
                    <button type="button" class="subsession-close-all-strip">×</button>
                    ${opts.expanded
                      ? '<div class="subcard-scroll subcard-single"><div class="subcard" style="height:120px;"><div class="subcard-header">sub-1</div></div></div>'
                      : `<div class="subsession-bar">
                          <button type="button" class="subsession-card has-seq mobile open focused">
                            <sup class="subsession-card-seq">10</sup>
                            <span class="subsession-card-icon">ag</span>
                            <span class="subsession-card-label">Worker1</span>
                            <sub class="subsession-card-team">T</sub>
                            <span class="subsession-card-model">opus</span>
                            <span class="share-state-indicator share-state-indicator-icon-only"><span class="share-state-icon">⇄</span></span>
                          </button>
                        </div>`}
                  </div>` : ''}
                  ${opts.emptyNonInline ? '<div class="subcard-empty-state">No active sub-sessions</div>' : ''}
                  ${!opts.inlineFooter ? footerMarkup : ''}
                </div>
              </main>
            </div>
          </body>
        </html>`;
    };

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ ...devices['iPhone 13 mini'], viewport: { width: 390, height: 844 } });
      try {
        for (const scenario of [
          { sab: 0, android: false, withFooter: true, expanded: false },
          { sab: 34, android: false, withFooter: true, expanded: false },
          { sab: 0, android: true, withFooter: true, expanded: false },
          { sab: 24, android: true, withFooter: true, expanded: false },
          { sab: 48, android: true, withFooter: true, expanded: false },
          { sab: 34, android: true, withFooter: true, expanded: false },
          { sab: 0, capSafeBottom: 24, android: true, withFooter: true, expanded: false },
          { sab: 24, android: true, withFooter: true, expanded: false, inlineFooter: true },
          { sab: 48, android: true, withFooter: true, expanded: true, emptyNonInline: true },
          { sab: 24, android: true, withFooter: true, expanded: true },
          { sab: 34, android: false, withFooter: true, expanded: true },
          { sab: 34, android: false, withFooter: false, expanded: false },
          { sab: 24, android: true, withFooter: true, expanded: false, width: 440 },
        ]) {
          await page.setViewportSize({ width: scenario.width ?? 390, height: 844 });
          await page.setContent(buildHtml(scenario));
          const geom = await page.evaluate(({ expanded, inlineFooter, emptyNonInline }) => {
            const row = document.querySelector('.subsession-row-with-close') as HTMLElement | null;
            const subBar = expanded || inlineFooter || emptyNonInline ? null : (document.querySelector('.subsession-bar') as HTMLElement);
            const footer = document.querySelector('[data-testid="mobile-subsession-footer-status"]') as HTMLElement | null;
            const seqBadges = Array.from(document.querySelectorAll('.subsession-card-seq')).map((el) => el.getBoundingClientRect());
            const footerChildren = footer ? Array.from(footer.children).map((el) => el.getBoundingClientRect()) : [];
            const fr = footer?.getBoundingClientRect() ?? null;
            const sbr = subBar?.getBoundingClientRect() ?? null;
            const rr = row?.getBoundingClientRect() ?? null;
            const contentTop = footerChildren.length > 0 ? Math.min(...footerChildren.map((r) => r.top)) : null;
            const contentBottom = footerChildren.length > 0 ? Math.max(...footerChildren.map((r) => r.bottom)) : null;
            return {
              subBarMarginBottom: subBar ? getComputedStyle(subBar).marginBottom : null,
              subBarBottom: sbr?.bottom ?? null,
              rowBottom: rr?.bottom ?? null,
              seqMaxBottom: seqBadges.length > 0 ? Math.max(...seqBadges.map((r) => r.bottom)) : null,
              footerTop: fr?.top ?? null,
              footerContentTop: contentTop,
              viewportBottomClearance: contentBottom !== null ? window.innerHeight - contentBottom : null,
            };
          }, { expanded: scenario.expanded, inlineFooter: !!scenario.inlineFooter, emptyNonInline: !!scenario.emptyNonInline });

          const expectedSafeBottom = Math.max(scenario.sab, scenario.capSafeBottom ?? 0);
          const tag = `sab=${scenario.sab} cap=${scenario.capSafeBottom ?? 0} w=${scenario.width ?? 390} android=${scenario.android} footer=${scenario.withFooter} expanded=${scenario.expanded} inline=${!!scenario.inlineFooter} empty=${!!scenario.emptyNonInline}`;
          if (scenario.android && scenario.withFooter) {
            expect(geom.viewportBottomClearance!, `${tag} Android full bottom safe clearance`).toBeGreaterThanOrEqual(expectedSafeBottom + 4 - 0.5);
            // Legacy WebView (< 140) where DecorView already pads systemBars passes 0px to CSS: keep clearance compact without double-padding
            if (expectedSafeBottom === 0) {
              expect(geom.viewportBottomClearance!, `${tag} Android legacy WebView no double-padding`).toBeLessThanOrEqual(12);
            }
          }
          if (scenario.withFooter && !scenario.expanded && !scenario.inlineFooter && !scenario.emptyNonInline) {
            expect(geom.subBarMarginBottom, tag).toBe('4px');
            const gap = geom.footerContentTop! - geom.subBarBottom!;
            expect(gap, `${tag} compact gap`).toBeGreaterThanOrEqual(2);
            expect(gap, `${tag} compact gap`).toBeLessThanOrEqual(10);
            expect(geom.seqMaxBottom!, `${tag} seq unclipped by subsession-bar`).toBeLessThanOrEqual(geom.subBarBottom! + 0.5);
            expect(geom.seqMaxBottom!, `${tag} seq above footer content`).toBeLessThanOrEqual(geom.footerContentTop!);
            if (scenario.sab === 34 && !scenario.android) {
              expect(geom.viewportBottomClearance!, `${tag} home indicator clearance`).toBeGreaterThanOrEqual(16);
            }
          } else if (scenario.withFooter && scenario.expanded && !scenario.emptyNonInline) {
            expect(geom.footerTop!, `${tag} footer below expanded cards`).toBeGreaterThanOrEqual(geom.rowBottom! - 0.5);
            if (!scenario.android) {
              expect(geom.viewportBottomClearance!, `${tag} expanded home indicator clearance`).toBeGreaterThanOrEqual(16);
            }
          } else if (!scenario.withFooter) {
            expect(geom.subBarMarginBottom, `${tag} preserves safe-area when no footer`).toBe('38px');
          }
        }

        // Keyboard open/close cycle on Android (Capacitor SystemBars zeros bottom systemBars inset while IME is open)
        await page.setViewportSize({ width: 390, height: 844 });
        await page.setContent(buildHtml({ sab: 0, capSafeBottom: 24, android: true, withFooter: true, expanded: false }));
        const readFooterClearance = async () => page.evaluate(() => {
          const bar = document.querySelector('.subcard-bar') as HTMLElement;
          const footer = document.querySelector('[data-testid="mobile-subsession-footer-status"]') as HTMLElement;
          const children = Array.from(footer.children).map((el) => el.getBoundingClientRect());
          const contentBottom = Math.max(...children.map((r) => r.bottom));
          return {
            barDisplay: getComputedStyle(bar).display,
            clearance: window.innerHeight - contentBottom,
          };
        });
        expect((await readFooterClearance()).clearance).toBeGreaterThanOrEqual(27.5);
        // Simulate IME open while focused inside a subcard: SystemBars subtracts ime from systemBars -> 0px
        await page.evaluate(() => {
          document.documentElement.classList.add('kb-open', 'subcard-input-focused');
          document.documentElement.style.setProperty('--safe-area-inset-bottom', '0px');
        });
        const kbOpenSubcard = await readFooterClearance();
        expect(kbOpenSubcard.barDisplay).not.toBe('none');
        expect(kbOpenSubcard.clearance).toBeGreaterThanOrEqual(3.5);
        expect(kbOpenSubcard.clearance).toBeLessThanOrEqual(12);
        // Main session IME open (.kb-open without subcard focus) hides .subcard-bar cleanly
        await page.evaluate(() => {
          document.documentElement.classList.remove('subcard-input-focused');
        });
        expect(await page.evaluate(() => getComputedStyle(document.querySelector('.subcard-bar')!).display)).toBe('none');
        // Keyboard close restores full nav-bar clearance with no residual bottom margin
        await page.evaluate(() => {
          document.documentElement.classList.remove('kb-open');
          document.documentElement.style.setProperty('--safe-area-inset-bottom', '24px');
        });
        const kbClosed = await readFooterClearance();
        expect(kbClosed.barDisplay).not.toBe('none');
        expect(kbClosed.clearance).toBeGreaterThanOrEqual(27.5);
      } finally {
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });

  it('keeps mobile-server-bar single-row without overflow or collapsing server name at 320/360/375/390px (normal and shared-return) with mobile-topbar-pro-btn', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium, devices } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readStylesheetWithImports(resolve(here, '../src/styles.css'));
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      for (const width of [320, 360, 375, 390]) {
        for (const withSharedReturn of [false, true]) {
          for (const nonDev of [true, false]) {
            const page = await browser.newPage({
              ...devices['iPhone 13 mini'],
              viewport: { width, height: 640 },
            });
            try {
              await page.setContent(`<!doctype html>
                <html>
                  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head>
                  <body style="margin:0;background:#080b10;color:#f1f4f7;">
                    <div class="layout layout-mobile"${nonDev ? ' data-non-developer-mode="true"' : ''} style="width:100vw;height:100vh;display:flex;flex-direction:column;overflow:hidden;">
                      <main class="main" style="flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;">
                        <div class="mobile-server-bar${withSharedReturn ? ' has-shared-return' : ''}">
                          <button class="mobile-sidebar-toggle" type="button">≡</button>
                          <div class="mobile-server-switcher-wrap">
                            <button type="button" class="mobile-server-btn${withSharedReturn ? ' mobile-server-btn-return-hint' : ''}">
                              <span class="mobile-server-btn-icon">☁</span>
                              <span class="mobile-server-btn-name">Production Primary Long Server Name</span>
                              ${withSharedReturn ? '<span class="share-state-indicator share-state-indicator-icon-only"><span class="share-state-icon">⇄</span></span>' : ''}
                              <span class="mobile-server-latency"><span class="server-latency-dot"></span><span>48ms</span></span>
                              <span class="mobile-server-btn-chevron">▾</span>
                            </button>
                          </div>
                          ${withSharedReturn ? '<button type="button" class="mobile-shared-return-btn" data-testid="shared-return-quick-btn">←</button>' : ''}
                          <button type="button" class="pro-prestige-btn is-pro-unlocked is-icon-only mobile-topbar-pro-btn" data-testid="mobile-topbar-pro-btn">
                            <svg class="pro-crown-glyph" viewBox="0 0 24 24" width="12" height="12"><path d="M3 17L2 8l5 4 5-7 5 7 5-4-1 9H3Z" fill="currentColor"/></svg>
                          </button>
                          <div class="mobile-server-actions">
                            <div class="mobile-remote-desktop-group">
                              <button type="button" class="view-toggle daemon-remote-desktop-btn">🖥</button>
                              <button type="button" class="controlled-nodes-quick-trigger">▾</button>
                            </div>
                            <button type="button" class="view-toggle">📁</button>
                            <button type="button" class="view-toggle">🌐</button>
                            <button type="button" class="view-toggle mobile-task-mode-btn">⚡</button>
                            <button type="button" class="view-toggle mobile-cloud-docs-marquee-btn">📄</button>
                            <button type="button" class="view-toggle">⌨</button>
                          </div>
                        </div>
                      </main>
                    </div>
                  </body>
                </html>`);

              const metrics = await page.evaluate(() => {
                const vw = window.innerWidth;
                const header = document.querySelector('.mobile-server-bar') as HTMLElement;
                const actions = document.querySelector('.mobile-server-actions') as HTMLElement;
                const proBtn = document.querySelector('[data-testid="mobile-topbar-pro-btn"]') as HTMLElement;
                const serverName = document.querySelector('.mobile-server-btn-name') as HTMLElement;
                const buttons = Array.from(header.querySelectorAll('button')).map((el) => {
                  const r = el.getBoundingClientRect();
                  return { id: el.getAttribute('data-testid') || el.className, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
                });
                const overlaps: string[] = [];
                for (let i = 0; i < buttons.length; i += 1) {
                  for (let j = i + 1; j < buttons.length; j += 1) {
                    const a = buttons[i]!;
                    const b = buttons[j]!;
                    if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) {
                      overlaps.push(`${a.id}<->${b.id}`);
                    }
                  }
                }
                return {
                  vw,
                  docOverflow: document.documentElement.scrollWidth > vw,
                  headerFlexWrap: getComputedStyle(header).flexWrap,
                  headerHeight: header.getBoundingClientRect().height,
                  actionsRight: Math.round(actions.getBoundingClientRect().right),
                  proBtnWidth: proBtn.getBoundingClientRect().width,
                  proBtnHeight: proBtn.getBoundingClientRect().height,
                  serverNameWidth: serverName.getBoundingClientRect().width,
                  overlaps,
                };
              });

              const tag = `vw=${width} shared=${withSharedReturn} nonDev=${nonDev}`;
              expect(metrics.docOverflow, `${tag} docOverflow`).toBe(false);
              expect(metrics.headerFlexWrap, `${tag} flexWrap`).toBe('nowrap');
              expect(metrics.headerHeight, `${tag} height`).toBeLessThanOrEqual(46);
              expect(metrics.actionsRight, `${tag} actionsRight`).toBeLessThanOrEqual(metrics.vw + 1);
              expect(metrics.proBtnWidth, `${tag} proBtnWidth`).toBeGreaterThanOrEqual(21.5);
              expect(metrics.proBtnHeight, `${tag} proBtnHeight`).toBeGreaterThanOrEqual(21.5);
              expect(metrics.serverNameWidth, `${tag} serverNameWidth`).toBeGreaterThanOrEqual(20);
              expect(metrics.overlaps, `${tag} overlaps`).toEqual([]);
            } finally {
              await page.close();
            }
          }
        }
      }
    } finally {
      await browser.close();
    }
  });

  it('renders desktop-voice-engine-select adjacent to desktop mic with zero overflow or overlap in narrow desktop and sub-session windows across dark and light themes', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium, devices } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const darkCss = readStylesheetWithImports(resolve(here, '../src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(here, '../src/styles-light.css'));
    const sessionControlsPath = resolve(here, '../src/components/SessionControls.tsx');
    const subSessionWindowPath = resolve(here, '../src/components/SubSessionWindow.tsx');
    const remoteVoiceClientPath = resolve(here, '../src/remote-voice-client.ts');

    const compiled = await build({
      stdin: {
        contents: `
          import { render } from 'preact';
          import { SessionControls } from ${JSON.stringify(sessionControlsPath)};
          import { SubSessionWindow } from ${JSON.stringify(subSessionWindowPath)};
          import { resetRemoteVoiceClientForTesting } from ${JSON.stringify(remoteVoiceClientPath)};

          window.__IMCODES_PC_APP__ = {
            isElectron: true,
            platform: 'darwin',
            voice: {
              available: true,
              isNativeSpeechSupported: () => true,
              getInputDevices: async () => [
                { uid: 'uid-lg', name: 'LG UltraFine Display Audio (USB)', transport: 'USB', isDefault: true, isPhysical: true },
                { uid: 'uid-builtin', name: 'MacBook Pro Microphone', transport: 'BuiltIn', isDefault: false, isPhysical: true },
              ],
              getInputDevice: async () => 'uid-lg',
              setInputDevice: async (uid) => uid,
            },
          };

          const fakeWs = {
            connected: true,
            sessionName: 'deck_app_brain',
            send: () => {},
            sendSessionCommand: () => {},
            sendSessionCommandUrgent: () => {},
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

          const mainSession = {
            name: 'deck_app_brain',
            project: 'app',
            role: 'brain',
            agentType: 'claude-code-sdk',
            runtimeType: 'transport',
            state: 'idle',
            projectDir: '/work/app',
          };

          const subSession = {
            id: 'sub-voice-1',
            sessionName: 'deck_sub_voice-1',
            type: 'claude-code-sdk',
            runtimeType: 'transport',
            state: 'idle',
            label: 'Voice Sub-Session',
            cwd: '/work/app',
            parentSession: 'deck_app_brain',
          };

          function seedRemoteProviders() {
            resetRemoteVoiceClientForTesting({
              primaryDeviceId: null,
              providers: [
                {
                  deviceId: 'env-default',
                  displayName: 'Official Cloud Speech Recognition Service (Ultra Long Display Name)',
                  model: 'whisper-large-v3-turbo',
                  modelLabel: 'Whisper Large v3 Turbo',
                  ready: true,
                  busy: false,
                  shareScope: 'server',
                  providerKind: 'http_asr',
                  isOwnDevice: false,
                },
              ],
            });
          }

          window.__mountDesktopVoice = ({ theme, width, subWindow }) => {
            document.documentElement.setAttribute('data-theme', theme);
            seedRemoteProviders();
            const app = document.getElementById('app');
            const subRoot = document.getElementById('subwin-root');
            render(null, app);
            render(null, subRoot);
            if (subWindow) {
              render(
                <SubSessionWindow
                  sub={subSession}
                  ws={fakeWs}
                  connected={true}
                  active={true}
                  visible={true}
                  desktopLayoutCapable={true}
                  maximized={false}
                  initialBounds={{ x: 0, y: 0, width, height: 500 }}
                  onViewModeChange={() => {}}
                  onDiff={() => {}}
                  onHistory={() => {}}
                  onMinimize={() => {}}
                  onClose={() => {}}
                  onRestart={() => {}}
                  onRename={() => {}}
                  sessions={[mainSession]}
                  subSessions={[subSession]}
                  serverId="srv-1"
                  quickData={quickData}
                  zIndex={6000}
                />,
                subRoot,
              );
            } else {
              render(
                <div class="layout" style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                  <main class="main" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                    <div style={{ flex: 1, minHeight: 0 }} />
                    <SessionControls
                      ws={fakeWs}
                      connected={true}
                      serverId="srv-1"
                      activeSession={mainSession}
                      sessions={[mainSession]}
                      subSessions={[subSession]}
                      quickData={quickData}
                    />
                  </main>
                </div>,
                app,
              );
            }
          };

          window.__mountMobileVoice = () => {
            document.documentElement.setAttribute('data-theme', 'dark');
            seedRemoteProviders();
            render(
              <div class="layout layout-mobile" style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <main class="main" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                  <div style={{ flex: 1, minHeight: 0 }} />
                  <SessionControls
                    ws={fakeWs}
                    connected={true}
                    serverId="srv-1"
                    activeSession={mainSession}
                    sessions={[mainSession]}
                    subSessions={[subSession]}
                    quickData={quickData}
                  />
                </main>
              </div>,
              document.getElementById('app'),
            );
          };
        `,
        resolveDir: resolve(here, '..'),
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      loader: { '.css': 'empty' },
      plugins: [
        {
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
                        'voice.engine_label': 'Voice engine',
                        'voice.engine_local': 'Local recognition',
                        'voice.mic_select_label': 'Microphone',
                        'voice.mic_auto': 'System default',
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
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const html = TEST_HTML.replace('</head>', () => `<style>${darkCss}\n${lightCss}</style></head>`);
      const cases = [
        { theme: 'dark', width: 760, subWindow: false },
        { theme: 'light', width: 760, subWindow: false },
        { theme: 'dark', width: 520, subWindow: true },
        { theme: 'light', width: 520, subWindow: true },
      ] as const;

      for (const tc of cases) {
        const page = await browser.newPage({ viewport: { width: tc.subWindow ? 900 : tc.width, height: 700 } });
        try {
          await page.route('https://imcodes.test/**', (route) => route.fulfill({ contentType: 'text/html', body: html }));
          await page.goto('https://imcodes.test/');
          await page.addScriptTag({ content: bundleCode });
          await page.evaluate((arg) => { window.__mountDesktopVoice(arg); }, tc);
          await page.waitForSelector('[data-testid="desktop-voice-engine-select"]');
          await page.waitForSelector('[data-testid="pc-voice-mic-select"]');

          const engineSelect = page.getByTestId('desktop-voice-engine-select');
          await engineSelect.selectOption('remote:env-default');
          expect(await engineSelect.inputValue()).toBe('remote:env-default');
          await engineSelect.selectOption('local');
          expect(await engineSelect.inputValue()).toBe('local');

          const metrics = await page.evaluate((subWindow) => {
            const root = (subWindow ? document.querySelector('.subsession-window') : document.querySelector('.controls-wrapper')) as HTMLElement | null;
            const select = document.querySelector('[data-testid="desktop-voice-engine-select"]') as HTMLSelectElement | null;
            const micSelect = document.querySelector('[data-testid="pc-voice-mic-select"]') as HTMLSelectElement | null;
            const micBtn = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLElement | null;
            if (!root || !select || !micSelect || !micBtn) {
              return { found: false };
            }
            const controlsRow = select.parentElement as HTMLElement;
            const rowRect = controlsRow.getBoundingClientRect();
            const rootRect = root.getBoundingClientRect();
            const items = Array.from(controlsRow.querySelectorAll('button, select')).filter((el) => {
              const s = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
            });
            const rects = items.map((el) => ({
              id: el.getAttribute('data-testid') || el.getAttribute('data-voice-trigger') || el.className || 'ctl',
              r: el.getBoundingClientRect(),
            }));
            const overlaps: string[] = [];
            for (let i = 0; i < rects.length; i += 1) {
              for (let j = i + 1; j < rects.length; j += 1) {
                const a = rects[i]!.r;
                const b = rects[j]!.r;
                if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
                  overlaps.push(`${rects[i]!.id}<->${rects[j]!.id}`);
                }
              }
            }
            const selectRect = select.getBoundingClientRect();
            const micRect = micBtn.getBoundingClientRect();
            return {
              found: true,
              adjacent: select.previousElementSibling === micBtn,
              selectToRightOfMic: selectRect.left >= micRect.right - 2 || selectRect.top >= micRect.bottom - 2,
              selectWidth: Math.round(selectRect.width),
              rowOverflow: controlsRow.scrollWidth > controlsRow.clientWidth + 1,
              rootOverflow: root.scrollWidth > root.clientWidth + 1,
              selectOutsideRoot: selectRect.left < rootRect.left - 1 || selectRect.right > rootRect.right + 1,
              micSelectOutsideRoot: micSelect.getBoundingClientRect().right > rootRect.right + 1,
              rowRightClipped: rowRect.right > rootRect.right + 1,
              overlaps,
            };
          }, tc.subWindow);

          const label = `theme=${tc.theme} width=${tc.width} subWindow=${tc.subWindow}`;
          expect(metrics.found, label).toBe(true);
          expect(metrics.adjacent, label).toBe(true);
          expect(metrics.selectToRightOfMic, label).toBe(true);
          expect(metrics.selectWidth, label).toBeGreaterThan(24);
          expect(metrics.selectWidth, label).toBeLessThanOrEqual(133);
          expect(metrics.rowOverflow, label).toBe(false);
          expect(metrics.rootOverflow, label).toBe(false);
          expect(metrics.selectOutsideRoot, label).toBe(false);
          expect(metrics.micSelectOutsideRoot, label).toBe(false);
          expect(metrics.rowRightClipped, label).toBe(false);
          expect(metrics.overlaps, label).toEqual([]);
        } finally {
          await page.close();
        }
      }

      // Mobile 390px: desktop switcher MUST stay hidden.
      const mobilePage = await browser.newPage({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 } });
      try {
        await mobilePage.route('https://imcodes.test/**', (route) => route.fulfill({ contentType: 'text/html', body: html }));
        await mobilePage.goto('https://imcodes.test/');
        await mobilePage.addScriptTag({ content: bundleCode });
        await mobilePage.evaluate(() => { window.__mountMobileVoice(); });
        expect(await mobilePage.locator('[data-testid="desktop-voice-engine-select"]').count()).toBe(0);
      } finally {
        await mobilePage.close();
      }
    } finally {
      await browser.close();
    }
  });
});
