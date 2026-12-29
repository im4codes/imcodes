/**
 * @vitest-environment node
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE } from '../src/workspace-aggregate-colors.js';
import { APP_THEME_MODE, APP_THEME_STORAGE_KEY } from '../../shared/theme.js';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from './helpers/read-css.js';
function decodePngPixels(pngBuffer: Buffer): { width: number; height: number; getRgb: (x: number, y: number) => [number, number, number] } {
  const ihdrLen = pngBuffer.readUInt32BE(8);
  const width = pngBuffer.readUInt32BE(16);
  const height = pngBuffer.readUInt32BE(20);
  const colorType = pngBuffer[25];
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!bpp) throw new Error(`Unsupported PNG colorType=${colorType}`);
  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 8 <= pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.subarray(offset + 4, offset + 8).toString('ascii');
    if (type === 'IDAT') idatChunks.push(pngBuffer.subarray(offset + 8, offset + 8 + len));
    if (type === 'IEND') break;
    offset += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const outStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + x]!;
      const a = x >= bpp ? recon[outStart + x - bpp]! : 0;
      const b = y > 0 ? recon[outStart - stride + x]! : 0;
      const c = x >= bpp && y > 0 ? recon[outStart - stride + x - bpp]! : 0;
      let outVal = val;
      if (filter === 1) outVal = (val + a) & 0xff;
      else if (filter === 2) outVal = (val + b) & 0xff;
      else if (filter === 3) outVal = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) outVal = (val + paeth(a, b, c)) & 0xff;
      recon[outStart + x] = outVal;
    }
  }
  return {
    width,
    height,
    getRgb(x: number, y: number): [number, number, number] {
      const px = Math.max(0, Math.min(width - 1, Math.round(x)));
      const py = Math.max(0, Math.min(height - 1, Math.round(y)));
      const idx = py * stride + px * bpp;
      return [recon[idx]!, recon[idx + 1]!, recon[idx + 2]!];
    },
  };
}

function rgbLuminance([r, g, b]: readonly [number, number, number]): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function rgbContrast(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const l1 = rgbLuminance(a);
  const l2 = rgbLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const TEST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;">
  <div id="workbench"></div>
  <div id="usage"></div>
  <div id="preview"></div>
  <div id="doc-share"></div>
  <div id="session-launch"></div>
  <div id="secondary"></div>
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

describe('Global Light Theme & Secondary Panels in real Chromium', () => {
  it('auto-adapts to system colorScheme, enforces light contrast across secondary panels & remote desktop, keeps xterm dark, and preserves dark mode zero-leakage', { timeout: 60000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webRoot = resolve(here, '..');
    const sharedDir = resolve(webRoot, '../shared');

    const stylesCss = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    const briefCss = readFileSync(resolve(webRoot, 'src/components/global-task-mode-brief.css'), 'utf8');
    const daemonRdCss = readFileSync(resolve(webRoot, 'src/components/daemon-remote-desktop-setup.css'), 'utf8');
    const rdAccessCss = readFileSync(resolve(webRoot, 'src/components/remote-desktop-access.css'), 'utf8');
    const rdWorkspaceCss = readFileSync(resolve(webRoot, 'src/components/remote-desktop-workspace.css'), 'utf8');
    const lightCss = readStylesheetWithImports(resolve(webRoot, 'src/styles-light.css'));

    const themePath = resolve(webRoot, 'src/theme.ts');
    const usageSummaryPath = resolve(webRoot, 'src/pages/UsageSummaryPage.tsx');
    const filePreviewPath = resolve(webRoot, 'src/components/FilePreviewPane.tsx');
    const docSharePath = resolve(webRoot, 'src/components/DocShareDialog.tsx');
    const fontDropdownPath = resolve(webRoot, 'src/components/FontPrefsDropdown.tsx');
    const sdkModeRecPath = resolve(webRoot, 'src/components/SdkModeRecommendation.tsx');
    const qwenHintPath = resolve(webRoot, 'src/components/QwenCodingPlanHint.tsx');

    const compiled = await build({
      stdin: {
        contents: `
          import { render } from 'preact';
          import { initAppTheme, applyAppTheme } from ${JSON.stringify(themePath)};
          import { UsageSummaryPage } from ${JSON.stringify(usageSummaryPath)};
          import FilePreviewPane from ${JSON.stringify(filePreviewPath)};
          import { DocShareDialog } from ${JSON.stringify(docSharePath)};
          import { FontPrefsDropdown, DEFAULT_CHAT_FONT } from ${JSON.stringify(fontDropdownPath)};
          import { SdkModeRecommendation } from ${JSON.stringify(sdkModeRecPath)};
          import { QwenCodingPlanHint } from ${JSON.stringify(qwenHintPath)};

          window.fetch = async (url) => {
            const s = String(url);
            if (s.includes('/api/usage-summary')) {
              return new Response(JSON.stringify({
                totals: { inputTokens: 12000, outputTokens: 4500, cacheTokens: 800, costUsd: 0.42, sessionCount: 2 },
                facets: { servers: ['m3'], providers: ['anthropic'], models: ['claude-sonnet-4'], sessions: ['deck_app_brain'] },
                rows: [{
                  bucket: '2026-12-16',
                  serverId: 'srv-1',
                  serverName: 'm3',
                  provider: 'anthropic',
                  model: 'claude-sonnet-4',
                  sessionName: 'deck_app_brain',
                  inputTokens: 12000,
                  outputTokens: 4500,
                  cacheTokens: 800,
                  costUsd: 0.42,
                }],
              }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({ shares: [], docs: [], groups: [], items: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          };

          window.__initTheme = () => initAppTheme();
          window.__setTheme = (mode) => applyAppTheme(mode);

          window.__mountThemeDemo = () => {
            render(
              <div class="chat-view">
                <header class="session-header">
                  <span class="session-title">IM.codes Light Check</span>
                  <FontPrefsDropdown prefs={DEFAULT_CHAT_FONT} onChange={() => {}} />
                </header>
                <div class="chat-msg">
                  <div class="chat-msg-body">Primary response body contrast sample</div>
                </div>
              </div>,
              document.getElementById('workbench'),
            );

            render(
              <UsageSummaryPage onBack={() => {}} />,
              document.getElementById('usage'),
            );

            render(
              <div class="fb-preview-panel">
                <FilePreviewPane
                  path="src/sample.ts"
                  content={'const answer: number = 42;\\nexport function greet(name: string) { return name; }'}
                />
              </div>,
              document.getElementById('preview'),
            );

            render(
              <DocShareDialog
                serverId="srv-1"
                targetPath="/repo/docs/spec.md"
                targetKind="file"
                onClose={() => {}}
              />,
              document.getElementById('doc-share'),
            );

            render(
              <div class="dialog session-launch-dialog" style="position:static">
                <div class="dialog-body">
                  <div id="launch-sdk-rec">
                    <SdkModeRecommendation agentType="claude-code-sdk" />
                  </div>
                  <div id="launch-cli-warn">
                    <SdkModeRecommendation agentType="claude-code" />
                  </div>
                  <div id="launch-qwen-hint">
                    <QwenCodingPlanHint selected={true} />
                  </div>
                </div>
              </div>,
              document.getElementById('session-launch'),
            );

            document.getElementById('secondary').innerHTML = \`
              <div class="global-task-mode-overlay" style="position:static">
                <div class="global-task-mode-topbar"><span class="global-task-overview-banner-text">Global Tasks</span></div>
                <div class="global-task-card"><span class="global-task-card-title">Task Title</span></div>
              </div>
              <div class="global-task-brief-hud-backdrop" style="position:static">
                <div class="global-task-brief-hud">
                  <div class="global-task-brief-hud-header">
                    <div class="global-task-brief-hud-title">Brief Title</div>
                    <span class="global-task-brief-hud-chip">Chip</span>
                    <div class="global-task-brief-hud-progress-panel">
                      <span class="global-task-brief-hud-impl-text">2/2</span>
                      <span class="global-task-brief-hud-audit-text">1/2</span>
                    </div>
                  </div>
                </div>
              </div>
              <aside class="supervision-task-console" style="position:static">
                <div class="supervision-task-console-header"><h2>Console</h2></div>
                <div class="supervision-task-console-task"><strong>Supervised Run</strong></div>
              </aside>
              <section class="cloud-docs-panel" style="position:static">
                <div class="cloud-docs-card">Cloud Doc Item</div>
              </section>
              <section class="cn-panel" style="position:static">
                <div class="cn-card">Controlled Node</div>
              </section>
              <div class="machine-terminal-shell-root">
                <div class="machine-terminal-toolbar"><button class="machine-terminal-tool-btn">Bash</button></div>
              </div>
              <div class="ask-question-timeline-card-interactive">
                <div class="ask-question-timeline-header">Approve action?</div>
              </div>
              <div class="settings-page">Settings Section</div>
              <div class="admin-page">Admin Section</div>
              <div class="p2p-config-panel">P2P Config</div>
              <div class="remote-desktop-stage" style="width:320px;height:120px">
                <div>Stage Ready</div>
                <div class="remote-desktop-toolbar-shell"><button type="button">Keyboard</button></div>
              </div>
              <div class="xterm" style="width:320px;padding:8px;background:#090d14;color:#e2e8f0">$ ls -la</div>
              <div class="layout">
                <div class="tab-bar">
                  <div class="tab-wrap"><button id="plain-tab-inactive" class="tab"><span class="tab-label-text">Plain</span></button></div>
                  <div class="tab-wrap"><button id="plain-tab-active" class="tab active"><span class="tab-label-text">Plain Active</span></button></div>
                </div>
                <div class="tab-bar is-workspace-aggregate">
                  <div class="tab-wrap"><button id="agg-tab-inactive" class="tab">
                    <span class="tab-top-left-badges"><span
                      class="tab-server-badge"
                      data-server-color-slot="cobalt"
                      style="--agg-server-rgb: 48, 138, 250; --agg-server-badge-fg: #f0f7ff; --agg-server-active-fg: #ffffff;"
                    >srv-a</span></span>
                    <span class="tab-agg-main"><span class="tab-label-text">Worker A</span></span>
                  </button></div>
                  <div class="tab-wrap"><button id="agg-tab-active" class="tab active">
                    <span class="tab-top-left-badges"><span
                      class="tab-server-badge"
                      data-server-color-slot="jade"
                      style="--agg-server-rgb: 42, 184, 122; --agg-server-badge-fg: #effcf5; --agg-server-active-fg: #ffffff;"
                    >srv-b</span></span>
                    <span class="tab-agg-main"><span class="tab-label-text">Worker B</span></span>
                  </button></div>
                  <div class="tab-wrap"><button id="agg-tab-brain-active" class="tab brain active">
                    <span class="tab-top-left-badges"><span
                      class="tab-server-badge"
                      data-server-color-slot="amber"
                      style="--agg-server-rgb: 226, 162, 34; --agg-server-badge-fg: #fff9eb; --agg-server-active-fg: #ffffff;"
                    >srv-c</span></span>
                    <span class="tab-agg-main"><span class="tab-label-text">Brain C</span></span>
                  </button></div>
                  <div class="tab-wrap"><button id="agg-tab-offline" class="tab tab-workspace-offline">
                    <span class="tab-top-left-badges"><span
                      class="tab-server-badge is-offline"
                      data-server-color-slot="coral"
                      style="--agg-server-rgb: 236, 104, 58; --agg-server-badge-fg: #fff4ef; --agg-server-active-fg: #ffffff;"
                    >srv-d</span></span>
                    <span class="tab-agg-main"><span class="tab-label-text">Offline D</span></span>
                  </button></div>
                </div>
              </div>
              <div class="layout layout-mobile">
                <div class="tab-bar is-workspace-aggregate">
                  <div class="tab-wrap"><button id="agg-tab-mobile-active" class="tab brain active">
                    <span class="tab-top-left-badges"><span
                      class="tab-server-badge"
                      data-server-color-slot="amethyst"
                      style="--agg-server-rgb: 160, 96, 246; --agg-server-badge-fg: #f6f2ff; --agg-server-active-fg: #ffffff;"
                    >srv-m</span></span>
                    <span class="tab-agg-main"><span class="tab-label-text">Mobile M</span></span>
                  </button></div>
                </div>
              </div>
            \`;
          };
        `,
        resolveDir: webRoot,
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
          name: 'shared-alias',
          setup(b) {
            b.onResolve({ filter: /^@shared\// }, (args) => {
              const rel = args.path.slice('@shared/'.length).replace(/\.js$/, '.ts');
              return { path: resolve(sharedDir, rel) };
            });
          },
        },
        {
          name: 'mock-i18n',
          setup(b) {
            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'mock-i18n' }));
            b.onLoad({ filter: /.*/, namespace: 'mock-i18n' }, () => ({
              contents: `
                export const initReactI18next = { type: '3rdParty', init: () => {} };
                export function useTranslation() {
                  return {
                    t: (k, o) => typeof o === 'string' ? o : (o?.defaultValue ?? k),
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
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.emulateMedia({ colorScheme: 'light' });
      const htmlWithStyles = TEST_HTML.replace(
        '</head>',
        () => `<style>${stylesCss}\n${lightCss}\n${briefCss}\n${daemonRdCss}\n${rdAccessCss}\n${rdWorkspaceCss}</style></head>`,
      );
      await page.route('https://imcodes.test/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: htmlWithStyles }),
      );
      await page.goto('https://imcodes.test/');
      await page.addScriptTag({ content: bundleCode });

      const waitForResolvedTheme = (expected: 'light' | 'dark') =>
        page.waitForFunction(
          (theme) => document.documentElement.dataset.theme === theme,
          expected,
          { timeout: 5_000 },
        );

      // 1. Unset localStorage defaults to 'light' even under dark OS preference; explicit 'system' follows prefers-color-scheme live
      await page.evaluate(() => {
        localStorage.clear();
        (window as any).__initTheme();
        (window as any).__mountThemeDemo();
        return new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      });
      await waitForResolvedTheme('light');
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');

      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction(() => !window.matchMedia('(prefers-color-scheme: light)').matches, undefined, { timeout: 5_000 });
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))));
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');

      await page.evaluate(([storageKey, systemMode]) => {
        localStorage.setItem(storageKey, systemMode);
        (window as any).__setTheme(systemMode);
      }, [APP_THEME_STORAGE_KEY, APP_THEME_MODE.SYSTEM] as const);
      await waitForResolvedTheme('dark');
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');

      await page.emulateMedia({ colorScheme: 'light' });
      await waitForResolvedTheme('light');
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');

      // Helper in browser context to inspect computed effective background + text luminance & WCAG contrast
      const inspectLightAndDark = async (selectors: string[]) => {
        return page.evaluate((sels: string[]) => {
          function parseRgba(str: string): [number, number, number, number] {
            const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
            if (!m) return [0, 0, 0, 0];
            return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
          }
          function effectiveBg(el: Element): [number, number, number] {
            const chain: Array<[number, number, number, number]> = [];
            let cur: Element | null = el;
            while (cur) {
              const rgba = parseRgba(getComputedStyle(cur).backgroundColor);
              if (rgba[3] > 0) chain.push(rgba);
              if (rgba[3] >= 0.99) break;
              cur = cur.parentElement;
            }
            const bodyRgba = parseRgba(getComputedStyle(document.body).backgroundColor);
            let out: [number, number, number] = bodyRgba[3] >= 0.99 ? [bodyRgba[0], bodyRgba[1], bodyRgba[2]] : [255, 255, 255];
            for (let i = chain.length - 1; i >= 0; i--) {
              const [r, g, b, a] = chain[i];
              out = [
                r * a + out[0] * (1 - a),
                g * a + out[1] * (1 - a),
                b * a + out[2] * (1 - a),
              ];
            }
            return out;
          }
          function luminance([r, g, b]: [number, number, number]): number {
            const chan = [r, g, b].map((v) => {
              const s = v / 255;
              return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
          }
          function contrast(a: [number, number, number], b: [number, number, number]): number {
            const l1 = luminance(a);
            const l2 = luminance(b);
            return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          }

          const out: Record<string, {
            found: boolean;
            bg: string;
            color: string;
            bgLum: number;
            contrast: number;
          }> = {};
          for (const sel of sels) {
            const el = document.querySelector(sel);
            if (!el) {
              out[sel] = { found: false, bg: '', color: '', bgLum: -1, contrast: 0 };
              continue;
            }
            const cs = getComputedStyle(el);
            const bgRgb = effectiveBg(el);
            const fgRaw = parseRgba(cs.color);
            const fgRgb: [number, number, number] = [fgRaw[0], fgRaw[1], fgRaw[2]];
            out[sel] = {
              found: true,
              bg: cs.backgroundColor,
              color: cs.color,
              bgLum: luminance(bgRgb),
              contrast: contrast(fgRgb, bgRgb),
            };
          }
          return out;
        }, selectors);
      };

      const lightSurfaceSelectors = [
        '.chat-view',
        '.chat-msg-body',
        '.session-header',
        '#usage > div',
        '.fb-preview-code.hljs',
        '.hljs-keyword',
        '[data-testid="doc-share-dialog"] > div',
        '.global-task-mode-overlay',
        '.global-task-card',
        '.global-task-brief-hud',
        '.global-task-brief-hud-backdrop',
        '.global-task-brief-hud-progress-panel',
        '.supervision-task-console',
        '.supervision-task-console-task',
        '.cloud-docs-panel',
        '.cn-panel',
        '.machine-terminal-shell-root',
        '.machine-terminal-tool-btn',
        '.ask-question-timeline-card-interactive',
        '.settings-page',
        '.admin-page',
        '.p2p-config-panel',
        '#launch-sdk-rec [role="note"]',
        '#launch-sdk-rec [role="note"] strong',
        '#launch-cli-warn [role="note"]',
        '#launch-cli-warn [role="note"] strong',
        '#launch-qwen-hint > div',
        '#launch-qwen-hint > div > div',
        '#agg-tab-inactive',
        '#agg-tab-inactive .tab-server-badge',
        '#agg-tab-active',
        '#agg-tab-active .tab-server-badge',
        '#agg-tab-brain-active',
        '#agg-tab-brain-active .tab-server-badge',
        '#agg-tab-offline',
        '#agg-tab-offline .tab-server-badge',
        '#agg-tab-mobile-active',
        '#agg-tab-mobile-active .tab-server-badge',
        '.remote-desktop-stage',
        '.remote-desktop-toolbar-shell',
        '.remote-desktop-toolbar-shell button',
      ];
      const darkPreservedSelectors = [
        '.xterm',
      ];
      const allSelectors = [...lightSurfaceSelectors, ...darkPreservedSelectors];

      const waitForThemeTransitions = () => page.evaluate(async () => {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const transitions = document.getAnimations({ subtree: true })
          .filter((a) => typeof CSSTransition !== 'undefined' && a instanceof CSSTransition);
        await Promise.race([
          Promise.all(transitions.map((a) => a.finished.catch(() => undefined))),
          new Promise((r) => setTimeout(r, 500)),
        ]);
      });

      // Even under native iOS html attribute + pro-unlocked, light mode must win on aggregate tabs
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-native-platform', 'ios');
        document.documentElement.classList.add('pro-unlocked');
      });
      await waitForThemeTransitions();

      const lightReport = await inspectLightAndDark(allSelectors);
      for (const sel of lightSurfaceSelectors) {
        const entry = lightReport[sel];
        expect(entry.found, `Missing selector ${sel}`).toBe(true);
        expect(entry.bgLum, `${sel} background should be bright in light mode (bg=${entry.bg}, lum=${entry.bgLum})`).toBeGreaterThan(0.7);
        expect(entry.contrast, `${sel} contrast should meet WCAG AA >= 4.5 (fg=${entry.color}, bg=${entry.bg}, contrast=${entry.contrast})`).toBeGreaterThanOrEqual(4.5);
      }

      // Verify distinct per-server accent borders appear ONLY on .tab-server-badge in Light Mode,
      // while aggregate .tab buttons keep standard neutral borders/backgrounds identical to plain tabs.
      const lightTabVsBadge = await page.evaluate(() => {
        const styleOf = (sel: string) => {
          const s = getComputedStyle(document.querySelector(sel)!);
          return {
            borderColor: s.borderColor,
            borderTopColor: s.borderTopColor,
            borderBottomColor: s.borderBottomColor,
            backgroundColor: s.backgroundColor,
            backgroundImage: s.backgroundImage,
            boxShadow: s.boxShadow,
          };
        };
        return {
          plainInactive: styleOf('#plain-tab-inactive'),
          plainActive: styleOf('#plain-tab-active'),
          aggInactive: styleOf('#agg-tab-inactive'),
          aggActive: styleOf('#agg-tab-active'),
          badgeInactive: styleOf('#agg-tab-inactive .tab-server-badge'),
          badgeActive: styleOf('#agg-tab-active .tab-server-badge'),
          badgeBrainActive: styleOf('#agg-tab-brain-active .tab-server-badge'),
          badgeOffline: styleOf('#agg-tab-offline .tab-server-badge'),
          badgeMobileActive: styleOf('#agg-tab-mobile-active .tab-server-badge'),
        };
      });
      expect(lightTabVsBadge.aggInactive).toEqual(lightTabVsBadge.plainInactive);
      expect(lightTabVsBadge.aggActive).toEqual(lightTabVsBadge.plainActive);
      expect(lightTabVsBadge.badgeInactive.borderTopColor).toContain('48, 138, 250');
      expect(lightTabVsBadge.badgeActive.borderTopColor).toContain('42, 184, 122');
      expect(lightTabVsBadge.badgeBrainActive.borderTopColor).toContain('226, 162, 34');
      expect(lightTabVsBadge.badgeOffline.borderTopColor).toContain('236, 104, 58');
      expect(lightTabVsBadge.badgeMobileActive.borderTopColor).toContain('160, 96, 246');

      // Verify full symmetric 4-corner pill rounding, equal 1px borders, active distinction & mobile 5+ agg tabs
      const lightTabCapsules = await page.evaluate(() => {
        const readTabGeom = (sel: string) => {
          const el = document.querySelector(sel) as HTMLElement;
          const s = getComputedStyle(el);
          const bef = getComputedStyle(el, '::before');
          return {
            tl: s.borderTopLeftRadius,
            tr: s.borderTopRightRadius,
            bl: s.borderBottomLeftRadius,
            br: s.borderBottomRightRadius,
            bt: s.borderTopWidth,
            bb: s.borderBottomWidth,
            blw: s.borderLeftWidth,
            brw: s.borderRightWidth,
            bg: s.backgroundColor,
            bgImg: s.backgroundImage,
            shadow: s.boxShadow,
            beforeDisplay: bef.display,
          };
        };
        const barAfterRadius = getComputedStyle(document.querySelector('.tab-bar')!, '::after').borderTopLeftRadius;
        return {
          barAfterRadius,
          plainInactive: readTabGeom('#plain-tab-inactive'),
          plainActive: readTabGeom('#plain-tab-active'),
          aggInactive: readTabGeom('#agg-tab-inactive'),
          aggActive: readTabGeom('#agg-tab-active'),
          aggBrainActive: readTabGeom('#agg-tab-brain-active'),
        };
      });
      expect(lightTabCapsules.barAfterRadius).not.toBe('0px');
      for (const tabGeom of [
        lightTabCapsules.plainInactive,
        lightTabCapsules.plainActive,
        lightTabCapsules.aggInactive,
        lightTabCapsules.aggActive,
        lightTabCapsules.aggBrainActive,
      ]) {
        expect(tabGeom.tl).toBe('6px');
        expect(tabGeom.tr).toBe('6px');
        expect(tabGeom.bl).toBe('6px');
        expect(tabGeom.br).toBe('6px');
        expect(tabGeom.bt).toBe('1px');
        expect(tabGeom.bb).toBe('1px');
        expect(tabGeom.blw).toBe('1px');
        expect(tabGeom.brw).toBe('1px');
      }
      expect(lightTabCapsules.plainActive.bg).not.toBe(lightTabCapsules.plainInactive.bg);
      expect(lightTabCapsules.aggBrainActive.bg).toBe('rgb(252, 254, 255)');
      expect(lightTabCapsules.aggBrainActive.bgImg).toContain('linear-gradient');
      expect(lightTabCapsules.plainActive.bgImg).toContain('linear-gradient');
      expect(lightTabCapsules.aggBrainActive.shadow).not.toContain('124, 58, 237');
      expect(lightTabCapsules.plainActive.beforeDisplay).toBe('none');
      expect(lightTabCapsules.aggBrainActive.beforeDisplay).toBe('none');

      const mobileAgg5Page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      try {
        // Verify BOTH regular and Pro unlocked aggregate bars on mobile 390x844 & desktop, mixing brain/plain/incognito active+inactive tabs:
        // zero double padding (equal heights & label tops), crisp 6px rectangular 1px borders, and dashed 1px borders preserved on all .incognito tabs.
        for (const barCase of [
          { htmlCls: '', layoutCls: 'layout layout-mobile', width: 390 },
          { htmlCls: 'pro-unlocked', layoutCls: 'layout layout-mobile', width: 390 },
          { htmlCls: 'pro-unlocked', layoutCls: 'layout', width: 960 },
        ]) {
          await mobileAgg5Page.setContent(
            `<!doctype html><html data-theme="light" class="${barCase.htmlCls}"><head><meta charset="utf-8"><style>${stylesCss}\n${lightCss}</style></head><body style="margin:0;"><div class="${barCase.layoutCls}" style="width:${barCase.width}px;"><div class="tab-bar is-workspace-aggregate">${[
              { id: 'slot0', rgb: '48, 138, 250', srv: 'mini', label: 'Brain-Long-Workbench', cls: 'tab brain active', inc: false },
              { id: 'slot1', rgb: '42, 184, 122', srv: 'k1-srv', label: 'Ag1-Worker', cls: 'tab', inc: false },
              { id: 'slot2', rgb: '226, 162, 34', srv: 'prod-eu', label: 'Ag2-Incognito', cls: 'tab incognito', inc: true },
              { id: 'slot3', rgb: '236, 104, 58', srv: 'offline', label: 'Ag3-Incog-Act', cls: 'tab incognito active', inc: true },
              { id: 'slot4', rgb: '160, 96, 246', srv: 'gpu-01', label: 'Brain-Incog-Act', cls: 'tab brain incognito active', inc: true },
            ].map((item, idx) => `<div class="tab-wrap"><button class="${item.cls}" type="button"><span class="tab-top-left-badges"><sup class="session-tab-seq">${idx + 1}</sup><span class="agent-badge" style="background:#0284c7">ag</span><span class="tab-server-badge" data-server-color-slot="${item.id}" style="--agg-server-rgb:${item.rgb}">${item.srv}</span></span><span class="tab-agg-main"><span class="tab-label-text">${item.label}</span></span></button></div>`).join('')}</div></div></body></html>`,
          );
          const aggChecks = await mobileAgg5Page.evaluate(() => {
            const bar = document.querySelector('.tab-bar')!;
            const barRect = bar.getBoundingClientRect();
            const tabs = Array.from(bar.querySelectorAll('.tab'));
            return {
              count: tabs.length,
              rows: tabs.map((t) => {
                const ts = getComputedStyle(t);
                const tr = t.getBoundingClientRect();
                const bg = t.querySelector('.tab-top-left-badges')!.getBoundingClientRect();
                const lbl = t.querySelector('.tab-label-text')!.getBoundingClientRect();
                return {
                  incognito: t.classList.contains('incognito'),
                  bl: ts.borderBottomLeftRadius,
                  bb: ts.borderBottomWidth,
                  padTop: ts.paddingTop,
                  padBottom: ts.paddingBottom,
                  borderStyles: [ts.borderTopStyle, ts.borderRightStyle, ts.borderBottomStyle, ts.borderLeftStyle],
                  height: tr.height,
                  labelTopOffset: lbl.top - tr.top,
                  badgeInsideTop: bg.top >= tr.top + 1 && tr.top >= barRect.top + 1,
                  noLabelOverlap: bg.bottom <= lbl.top + 1.5,
                };
              }),
            };
          });
          expect(aggChecks.count).toBe(5);
          const firstHeight = aggChecks.rows[0]!.height;
          const firstLabelTop = aggChecks.rows[0]!.labelTopOffset;
          for (const r of aggChecks.rows) {
            expect(r.bl).toBe('6px');
            expect(r.bb).toBe('1px');
            expect(r.padTop).toBe('0px');
            expect(r.padBottom).toBe('0px');
            expect(Math.abs(r.height - firstHeight)).toBeLessThanOrEqual(1);
            expect(Math.abs(r.labelTopOffset - firstLabelTop)).toBeLessThanOrEqual(1);
            expect(r.badgeInsideTop).toBe(true);
            expect(r.noLabelOverlap).toBe(true);
            expect(r.borderStyles).toEqual(r.incognito ? ['dashed', 'dashed', 'dashed', 'dashed'] : ['solid', 'solid', 'solid', 'solid']);
          }
        }

        // Verify mobile & desktop .subsession-window preserves --subsession-accent-color border even without .subsession-window-active
        // and verify .subcard keeps overflow:visible (unclipped resize handle) + visible colored top stripe painted above opaque .subcard-header.
        await mobileAgg5Page.setViewportSize({ width: 1024, height: 844 });
        await mobileAgg5Page.setContent(
          `<!doctype html><html data-theme="light" class="pro-unlocked"><head><meta charset="utf-8"><style>${stylesCss}\n${lightCss}</style></head><body style="margin:0;padding:24px;background:#eef2f6;"><div class="layout layout-mobile" style="width:390px;height:auto;"><div id="mob-subwin" class="subsession-window" style="--subsession-accent-color: rgb(168, 85, 247); position:relative;"><div class="subsession-header"><span class="subsession-drag-icon">⠿</span><span class="subsession-title">Worker</span></div></div></div><div class="layout" style="width:900px;height:auto;gap:16px;margin-top:16px;"><div id="desk-subwin" class="subsession-window" style="--subsession-accent-color: rgb(14, 165, 233); position:relative;"><div class="subsession-header"><span class="subsession-drag-icon">⠿</span><span class="subsession-title">DeskWin</span></div></div><div id="desk-subcard" class="subcard subcard-open" style="--subsession-accent-color: rgb(168, 85, 247); position:relative; width:260px; height:140px;"><div class="subcard-header"><span class="subcard-label">Worker</span></div><div class="subcard-preview"></div><div class="subcard-resize-handle"></div></div><div id="desk-subsession-card" class="subsession-card" style="--subsession-accent-color: rgb(14, 165, 233);"><div class="subsession-card-header">Card</div></div></div><div id="collab-wrap" class="chat-event chat-user chat-user-collab chat-user-origin-agent"><div class="chat-collab-card" style="height:64px;">Collab</div></div><div id="cron-wrap" class="chat-event chat-user chat-user-cron-run chat-user-origin-system"><div class="chat-cron-run" style="height:64px;">Cron</div></div><div id="sup-wrap" class="chat-event chat-user chat-user-supervision-prompt chat-user-origin-system"><div style="height:32px;">Prompt</div></div></body></html>`,
        );
        const subWinCheck = await mobileAgg5Page.evaluate(() => {
          const win = document.getElementById('mob-subwin')!;
          const deskWin = document.getElementById('desk-subwin')!;
          const hdr = win.querySelector('.subsession-header')!;
          const drag = win.querySelector('.subsession-drag-icon')!;
          const card = document.getElementById('desk-subcard')!;
          const cardHdr = card.querySelector('.subcard-header')!;
          const cardRect = card.getBoundingClientRect();
          const scCard = document.getElementById('desk-subsession-card')!;
          const ws = getComputedStyle(win);
          const dws = getComputedStyle(deskWin);
          const hs = getComputedStyle(hdr);
          const ds = getComputedStyle(drag);
          const bef = getComputedStyle(win, '::before');
          const cs = getComputedStyle(card);
          const chs = getComputedStyle(cardHdr);
          const scs = getComputedStyle(scCard);
          const innerHit = document.elementFromPoint(cardRect.right - 6, cardRect.top + cardRect.height / 2);
          const outerHit = document.elementFromPoint(cardRect.right + 4, cardRect.top + cardRect.height / 2);
          const wrappers = ['collab-wrap', 'cron-wrap', 'sup-wrap'].map((id) => {
            const s = getComputedStyle(document.getElementById(id)!);
            return { id, bg: s.backgroundColor, bgImg: s.backgroundImage, border: s.borderTopWidth };
          });
          return {
            borderWidth: ws.borderTopWidth,
            borderColor: ws.borderTopColor,
            deskBorderWidth: dws.borderTopWidth,
            deskBorderColor: dws.borderTopColor,
            boxShadow: ws.boxShadow,
            beforeBg: bef.backgroundColor,
            headerBg: hs.backgroundColor,
            dragColor: ds.color,
            cardTopWidth: cs.borderTopWidth,
            cardLeftWidth: cs.borderLeftWidth,
            cardRadius: cs.borderTopLeftRadius,
            cardOverflow: cs.overflow,
            cardHeaderRadius: chs.borderTopLeftRadius,
            cardHeaderShadow: chs.boxShadow,
            innerHitIsHandle: innerHit?.classList.contains('subcard-resize-handle') ?? false,
            outerHitIsHandle: outerHit?.classList.contains('subcard-resize-handle') ?? false,
            scBorderTopColor: scs.borderTopColor,
            wrappers,
          };
        });
        expect(subWinCheck.borderWidth).toBe('2px');
        expect(subWinCheck.borderColor).toBe('rgb(168, 85, 247)');
        expect(subWinCheck.deskBorderWidth).toBe('2px');
        expect(subWinCheck.deskBorderColor).toBe('rgb(14, 165, 233)');
        expect(subWinCheck.beforeBg).toBe('rgb(168, 85, 247)');
        expect(subWinCheck.headerBg).not.toBe('rgb(238, 242, 246)');
        expect(subWinCheck.dragColor).not.toBe('rgb(100, 116, 139)');
        expect(subWinCheck.cardTopWidth).toBe(subWinCheck.cardLeftWidth);
        expect(subWinCheck.cardRadius).toBe('10px');
        expect(subWinCheck.cardOverflow).toBe('visible');
        expect(subWinCheck.cardHeaderRadius).toBe('9px');
        expect(subWinCheck.cardHeaderShadow).toContain('168, 85, 247');
        expect(subWinCheck.innerHitIsHandle).toBe(true);
        expect(subWinCheck.outerHitIsHandle).toBe(true);
        expect(subWinCheck.scBorderTopColor).toBe('rgb(14, 165, 233)');
        for (const w of subWinCheck.wrappers) {
          expect(w.bg, `${w.id} outer wrapper must have transparent backgroundColor`).toBe('rgba(0, 0, 0, 0)');
          expect(w.bgImg, `${w.id} outer wrapper must have no backgroundImage`).toBe('none');
          expect(w.border, `${w.id} outer wrapper must have 0px border`).toBe('0px');
        }
        // Pixel verification: sample rendered top accent stripe of #desk-subcard (y=2 inside 1px border & 3px header stripe)
        const cardShot = decodePngPixels(await mobileAgg5Page.locator('#desk-subcard').screenshot());
        const [sr, sg, sb] = cardShot.getRgb(Math.floor(cardShot.width / 2), 2);
        expect(sr).toBeGreaterThan(155);
        expect(sg).toBeLessThan(115);
        expect(sb).toBeGreaterThan(225);

        // Verify VoiceStreamingRobot Pro crown / wave bars / head contrast & non-Pro sky-blue contrast in light mode (IMG_2401)
        await mobileAgg5Page.setContent(
          `<!doctype html><html data-theme="light" class="pro-unlocked"><head><meta charset="utf-8"><style>${stylesCss}\n${lightCss}</style></head><body style="margin:0;background:#fff;"><span id="vr-pro" class="voice-streaming-robot-cursor is-active is-pro"><svg class="voice-streaming-robot-svg" viewBox="-5 -5 34 34" width="22" height="22" fill="none"><g class="voice-robot-wave-ring"><circle class="voice-robot-wave-halo" cx="12" cy="12" r="13.2" stroke="rgba(245,196,81,0.55)" stroke-width="1.15"/><g><rect class="voice-robot-wave-bar" x="11.25" y="-3.6" width="1.5" height="4" rx="0.75" fill="#fde68a"/></g></g><circle class="voice-robot-aura" cx="12" cy="2.3" r="3.1" fill="rgba(251,191,36,0.36)"/><g class="voice-robot-crown"><path d="M7.2 7.2L6.5 3.1l3.1 2.2L12 2.1l2.4 3.2 3.1-2.2-.7 4.1H7.2Z" fill="#f5c451" stroke="#fde68a" stroke-width="0.9"/><rect x="7.4" y="6.5" width="9.2" height="1.2" rx="0.6" fill="#fbbf24"/></g><circle class="voice-robot-antenna" cx="12" cy="2.1" r="1.15" fill="#fde68a"/><rect x="4.5" y="7" width="15" height="12" rx="4.2" fill="#0f172a" stroke="#f5c451" stroke-width="1.7"/><line x1="3" y1="12.5" x2="4.5" y2="12.5" stroke="#f5c451"/><circle class="voice-robot-eye" cx="9.2" cy="12.2" r="1.45" fill="#fde68a"/><path d="M9.4 15.6c.8.7 1.7 1 2.6 1s1.8-.3 2.6-1" stroke="#fbbf24"/></svg></span><span id="vr-std" class="voice-streaming-robot-cursor is-active"><svg class="voice-streaming-robot-svg" viewBox="-5 -5 34 34" width="22" height="22" fill="none"><g class="voice-robot-wave-ring"><circle class="voice-robot-wave-halo" cx="12" cy="12" r="13.2" stroke="rgba(56,189,248,0.45)"/><g><rect class="voice-robot-wave-bar" x="11.25" y="-3.6" width="1.5" height="4" rx="0.75" fill="#67e8f9"/></g></g><circle class="voice-robot-aura" cx="12" cy="4" r="3" fill="rgba(34,211,238,0.28)"/><line x1="12" y1="7" x2="12" y2="4.8" stroke="#67e8f9"/><circle class="voice-robot-antenna" cx="12" cy="4" r="1.6" fill="#67e8f9"/><rect x="4.5" y="7" width="15" height="12" rx="4.2" fill="#0f172a" stroke="#38bdf8" stroke-width="1.7"/></svg></span><svg class="login-brand-pro-crown" viewBox="0 0 32 22"><path d="M5.5 16.5L3.2 7l6.8 4.4L16 3.8l6 7.6L28.8 7l-2.3 9.5H5.5Z" fill="#f5c451" stroke="#fde68a"/><rect x="6" y="17.8" width="20" height="2.4" rx="1.2" fill="#fbbf24"/></svg></body></html>`,
        );
        const robotCheck = await mobileAgg5Page.evaluate(() => {
          const pro = document.getElementById('vr-pro')!;
          const std = document.getElementById('vr-std')!;
          const crownPath = pro.querySelector('.voice-robot-crown path')!;
          const crownRect = pro.querySelector('.voice-robot-crown rect')!;
          const waveBar = pro.querySelector('.voice-robot-wave-bar')!;
          const headRect = pro.querySelector('.voice-streaming-robot-svg > rect')!;
          const stdBar = std.querySelector('.voice-robot-wave-bar')!;
          const loginPath = document.querySelector('.login-brand-pro-crown path')!;
          return {
            proFilter: getComputedStyle(pro).filter,
            crownFill: getComputedStyle(crownPath).fill,
            crownStroke: getComputedStyle(crownPath).stroke,
            crownStrokeWidth: getComputedStyle(crownPath).strokeWidth,
            crownBaseFill: getComputedStyle(crownRect).fill,
            proWaveFill: getComputedStyle(waveBar).fill,
            proHeadStroke: getComputedStyle(headRect).stroke,
            stdWaveFill: getComputedStyle(stdBar).fill,
            loginCrownStroke: getComputedStyle(loginPath).stroke,
          };
        });
        expect(robotCheck.proFilter).not.toContain('245, 196, 81');
        expect(robotCheck.crownFill).toBe('rgb(251, 191, 36)');
        expect(robotCheck.crownStroke).toBe('rgb(146, 64, 14)');
        expect(robotCheck.crownStrokeWidth).toBe('1.05px');
        expect(robotCheck.crownBaseFill).toBe('rgb(180, 83, 9)');
        expect(robotCheck.proWaveFill).toBe('rgb(180, 83, 9)');
        expect(robotCheck.proHeadStroke).toBe('rgb(180, 83, 9)');
        expect(robotCheck.stdWaveFill).toBe('rgb(2, 132, 199)');
        expect(robotCheck.loginCrownStroke).toBe('rgb(146, 64, 14)');
      } finally {
        await mobileAgg5Page.close();
      }

      for (const sel of darkPreservedSelectors) {
        const entry = lightReport[sel];
        expect(entry.found, `Missing selector ${sel}`).toBe(true);
        expect(entry.bgLum, `${sel} must remain dark in light mode`).toBeLessThan(0.08);
        expect(entry.contrast, `${sel} dark-stage text must stay readable`).toBeGreaterThanOrEqual(4.5);
      }

      // 2. Capture pure dark mode baseline (attribute removed / 'dark') and compare after toggling back
      await page.evaluate(() => {
        document.documentElement.removeAttribute('data-native-platform');
        document.documentElement.classList.remove('pro-unlocked');
        (window as any).__setTheme('dark');
      });
      await waitForThemeTransitions();
      const darkReport = await inspectLightAndDark(allSelectors);

      // Toggle dark -> light -> dark again to prove zero leakage
      await page.evaluate(() => { (window as any).__setTheme('light'); });
      await waitForThemeTransitions();
      await page.evaluate(() => { (window as any).__setTheme('dark'); });
      await waitForThemeTransitions();
      const darkAfterRoundtrip = await inspectLightAndDark(allSelectors);

      expect(darkAfterRoundtrip).toEqual(darkReport);
      // Confirm dark surfaces really are dark again (< 0.15 luminance on main workbench & aggregate tabs)
      expect(darkReport['.chat-view'].bgLum).toBeLessThan(0.1);
      expect(darkReport['#usage > div'].bgLum).toBeLessThan(0.1);
      expect(darkReport['.global-task-brief-hud'].bgLum).toBeLessThan(0.1);
      expect(darkReport['#agg-tab-inactive'].bgLum).toBeLessThan(0.1);
      expect(darkReport['#agg-tab-active'].bgLum).toBeLessThan(0.1);
      expect(darkReport['#agg-tab-brain-active'].bgLum).toBeLessThan(0.1);
      // Confirm dark-mode aggregate tabs keep neutral tab styling and only badges receive mineral accent colors
      const darkTabVsBadge = await page.evaluate(() => ({
        plainInactiveBorder: getComputedStyle(document.querySelector('#plain-tab-inactive')!).borderColor,
        plainInactiveBg: getComputedStyle(document.querySelector('#plain-tab-inactive')!).backgroundImage,
        aggInactiveBorder: getComputedStyle(document.querySelector('#agg-tab-inactive')!).borderColor,
        aggInactiveBg: getComputedStyle(document.querySelector('#agg-tab-inactive')!).backgroundImage,
        plainActiveBorder: getComputedStyle(document.querySelector('#plain-tab-active')!).borderColor,
        plainActiveColor: getComputedStyle(document.querySelector('#plain-tab-active')!).color,
        aggActiveBorder: getComputedStyle(document.querySelector('#agg-tab-active')!).borderColor,
        aggActiveColor: getComputedStyle(document.querySelector('#agg-tab-active')!).color,
      }));
      expect(darkTabVsBadge.aggInactiveBorder).toBe(darkTabVsBadge.plainInactiveBorder);
      expect(darkTabVsBadge.aggInactiveBg).toBe(darkTabVsBadge.plainInactiveBg);
      expect(darkTabVsBadge.aggActiveBorder).toBe(darkTabVsBadge.plainActiveBorder);
      expect(darkTabVsBadge.aggActiveColor).toBe(darkTabVsBadge.plainActiveColor);
      expect(darkReport['#agg-tab-inactive .tab-server-badge'].color).toBe('rgb(240, 247, 255)');
      expect(darkReport['#agg-tab-active .tab-server-badge'].color).toBe('rgb(255, 255, 255)');
      expect(darkReport['#agg-tab-brain-active .tab-server-badge'].color).toBe('rgb(255, 255, 255)');

      // Confirm dark-mode inline banner text colors stay exact
      expect(darkReport['#launch-sdk-rec [role="note"] strong'].color).toBe('rgb(134, 239, 172)');
      expect(darkReport['#launch-sdk-rec [role="note"]'].color).toBe('rgb(187, 247, 208)');
      expect(darkReport['#launch-cli-warn [role="note"] strong'].color).toBe('rgb(252, 165, 165)');
      expect(darkReport['#launch-cli-warn [role="note"]'].color).toBe('rgb(254, 202, 202)');

      // 3. Dedicated overlay-free Chromium compositor check for all 8 palette colors x 4 states
      // (normal, active, offline, active+offline) across desktop & mobile under Light iOS Pro, Dark default, and Dark iOS Pro.
      const matrixPage = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      await matrixPage.setContent(
        `<!doctype html><html><head><meta charset="utf-8"><style>${stylesCss}\n${lightCss}</style></head><body style="margin:0;"><div id="agg-contrast-matrix"></div></body></html>`,
      );
      await matrixPage.evaluate((palette) => {
        const host = document.getElementById('agg-contrast-matrix')!;
        const states = [
          { key: 'normal', tabCls: 'tab', badgeCls: 'tab-server-badge' },
          { key: 'active', tabCls: 'tab active', badgeCls: 'tab-server-badge' },
          { key: 'offline', tabCls: 'tab tab-workspace-offline', badgeCls: 'tab-server-badge is-offline' },
          { key: 'active_offline', tabCls: 'tab active tab-workspace-offline', badgeCls: 'tab-server-badge is-offline' },
        ];
        const buildSection = (layoutCls: string, tag: string) => {
          const layout = document.createElement('div');
          layout.className = layoutCls;
          layout.style.height = 'auto';
          layout.style.flexDirection = 'column';
          for (const st of states) {
            const bar = document.createElement('div');
            bar.className = 'tab-bar is-workspace-aggregate';
            bar.style.overflow = 'visible';
            bar.style.paddingTop = '8px';
            for (const c of palette) {
              const wrap = document.createElement('div');
              wrap.className = 'tab-wrap';
              const btn = document.createElement('button');
              btn.className = st.tabCls;
              const topBadges = document.createElement('span');
              topBadges.className = 'tab-top-left-badges';
              const seq = document.createElement('sup');
              seq.className = 'session-tab-seq';
              seq.textContent = '1';
              const badge = document.createElement('span');
              badge.className = st.badgeCls;
              badge.setAttribute('data-server-color-slot', c.id);
              badge.setAttribute('data-matrix-badge', `${tag}:${st.key}:${c.id}`);
              badge.style.setProperty('--agg-server-rgb', c.rgb);
              badge.style.setProperty('--agg-server-badge-fg', c.badgeFg);
              badge.style.setProperty('--agg-server-active-fg', c.activeFg);
              badge.style.display = 'inline-flex';
              badge.style.gap = '2px';
              const fgSwatch = document.createElement('span');
              fgSwatch.setAttribute('data-swatch', 'fg');
              fgSwatch.style.cssText = 'display:inline-block;width:10px;height:10px;background:currentColor;';
              const bgSwatch = document.createElement('span');
              bgSwatch.setAttribute('data-swatch', 'bg');
              bgSwatch.style.cssText = 'display:inline-block;width:10px;height:10px;background:transparent;';
              badge.append(fgSwatch, bgSwatch);
              topBadges.append(seq, badge);
              const main = document.createElement('span');
              main.className = 'tab-agg-main';
              const label = document.createElement('span');
              label.className = 'tab-label-text';
              label.textContent = c.id;
              main.append(label);
              btn.append(topBadges, main);
              wrap.append(btn);
              bar.append(wrap);
            }
            layout.append(bar);
          }
          return layout;
        };
        host.append(
          buildSection('layout', 'desktop'),
          buildSection('layout layout-mobile', 'mobile'),
        );
      }, [...WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE]);

      const verifyMatrixCompositedContrast = async (modeLabel: string) => {
        await matrixPage.evaluate(async () => {
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const transitions = document.getAnimations({ subtree: true })
            .filter((a) => typeof CSSTransition !== 'undefined' && a instanceof CSSTransition);
          await Promise.race([
            Promise.all(transitions.map((a) => a.finished.catch(() => undefined))),
            new Promise((r) => setTimeout(r, 500)),
          ]);
        });
        const matrixEl = matrixPage.locator('#agg-contrast-matrix');
        const pngBuf = await matrixEl.screenshot({ type: 'png' });
        const png = decodePngPixels(pngBuf);
        const rects = await matrixPage.evaluate(() => {
          const hostRect = document.getElementById('agg-contrast-matrix')!.getBoundingClientRect();
          const out: Array<{ key: string; badgeOpacity: string; mainOpacity: string; fgX: number; fgY: number; bgX: number; bgY: number }> = [];
          for (const badge of document.querySelectorAll('#agg-contrast-matrix [data-matrix-badge]')) {
            const key = badge.getAttribute('data-matrix-badge')!;
            const fgR = badge.querySelector('[data-swatch="fg"]')!.getBoundingClientRect();
            const bgR = badge.querySelector('[data-swatch="bg"]')!.getBoundingClientRect();
            const mainEl = badge.closest('.tab')!.querySelector('.tab-agg-main')!;
            out.push({
              key,
              badgeOpacity: getComputedStyle(badge).opacity,
              mainOpacity: getComputedStyle(mainEl).opacity,
              fgX: fgR.left - hostRect.left + fgR.width / 2,
              fgY: fgR.top - hostRect.top + fgR.height / 2,
              bgX: bgR.left - hostRect.left + bgR.width / 2,
              bgY: bgR.top - hostRect.top + bgR.height / 2,
            });
          }
          return out;
        });
        expect(rects.length).toBe(2 * WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE.length * 4);
        for (const item of rects) {
          expect(item.fgX, `${modeLabel} ${item.key} fgX inside screenshot`).toBeGreaterThan(0);
          expect(item.fgX, `${modeLabel} ${item.key} fgX within PNG width`).toBeLessThan(png.width);
          expect(item.bgX, `${modeLabel} ${item.key} bgX within PNG width`).toBeLessThan(png.width);
          expect(item.badgeOpacity, `${modeLabel} ${item.key} badge opacity`).toBe('1');
          if (item.key.includes('offline')) {
            expect(Number(item.mainOpacity), `${modeLabel} ${item.key} dimmed title`).toBeCloseTo(0.72, 2);
          } else {
            expect(item.mainOpacity, `${modeLabel} ${item.key} normal title`).toBe('1');
          }
          const fg = png.getRgb(item.fgX, item.fgY);
          const bg = png.getRgb(item.bgX, item.bgY);
          const ratio = rgbContrast(fg, bg);
          expect(
            ratio,
            `${modeLabel} ${item.key} composited pixel contrast ${ratio.toFixed(2)} < 4.5 (fg=${fg.join(',')}, bg=${bg.join(',')})`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      };

      await matrixPage.evaluate(() => {
        document.documentElement.dataset.theme = 'light';
        document.documentElement.setAttribute('data-native-platform', 'ios');
        document.documentElement.classList.add('pro-unlocked');
      });
      await verifyMatrixCompositedContrast('light-ios-pro');

      await matrixPage.evaluate(() => {
        document.documentElement.dataset.theme = 'dark';
        document.documentElement.removeAttribute('data-native-platform');
        document.documentElement.classList.remove('pro-unlocked');
      });
      await verifyMatrixCompositedContrast('dark-default');

      await matrixPage.evaluate(() => {
        document.documentElement.dataset.theme = 'dark';
        document.documentElement.setAttribute('data-native-platform', 'ios');
        document.documentElement.classList.add('pro-unlocked');
      });
      await verifyMatrixCompositedContrast('dark-ios-pro');
    } finally {
      await browser.close();
    }
  });

  it('mounts real Preact TSX pages, dialogs, drawers, menus, and dark stages across Desktop/Mobile & Regular/Pro in Light and Dark modes without regression', { timeout: 420000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webRoot = resolve(here, '..');
    const sharedDir = resolve(webRoot, '../shared');

    const stylesCss = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    const briefCss = readFileSync(resolve(webRoot, 'src/components/global-task-mode-brief.css'), 'utf8');
    const daemonRdCss = readFileSync(resolve(webRoot, 'src/components/daemon-remote-desktop-setup.css'), 'utf8');
    const rdAccessCss = readFileSync(resolve(webRoot, 'src/components/remote-desktop-access.css'), 'utf8');
    const rdWorkspaceCss = readFileSync(resolve(webRoot, 'src/components/remote-desktop-workspace.css'), 'utf8');
    const lightCss = readStylesheetWithImports(resolve(webRoot, 'src/styles-light.css'));
    const zhJson = JSON.parse(readFileSync(resolve(webRoot, 'src/i18n/locales/zh-CN.json'), 'utf8')) as Record<string, unknown>;

    const entrySource = `
      import { h, render } from 'preact';
      import { useEffect, useRef, useState } from 'preact/hooks';
      import { initAppTheme, applyAppTheme } from ${JSON.stringify(resolve(webRoot, 'src/theme.ts'))};
      import { ServerList } from ${JSON.stringify(resolve(webRoot, 'src/components/ServerList.tsx'))};
      import { DashboardPage } from ${JSON.stringify(resolve(webRoot, 'src/pages/DashboardPage.tsx'))};
      import { SettingsPage } from ${JSON.stringify(resolve(webRoot, 'src/pages/SettingsPage.tsx'))};
      import { RepoPage } from ${JSON.stringify(resolve(webRoot, 'src/pages/RepoPage.tsx'))};
      import { ControlledNodesPanel } from ${JSON.stringify(resolve(webRoot, 'src/components/ControlledNodesPanel.tsx'))};
      import { ControlledNodeMachineMenu } from ${JSON.stringify(resolve(webRoot, 'src/components/ControlledNodeMachineMenu.tsx'))};
      import { GlobalTaskModeView } from ${JSON.stringify(resolve(webRoot, 'src/components/GlobalTaskModeView.tsx'))};
      import { GlobalTaskBriefModal } from ${JSON.stringify(resolve(webRoot, 'src/components/GlobalTaskBriefModal.tsx'))};
      import { SupervisionTaskConsoleView } from ${JSON.stringify(resolve(webRoot, 'src/components/SupervisionTaskConsole.tsx'))};
      import { CloudDocsPanel } from ${JSON.stringify(resolve(webRoot, 'src/components/CloudDocsPanel.tsx'))};
      import { FileBrowser } from ${JSON.stringify(resolve(webRoot, 'src/components/FileBrowser.tsx'))};
      import FilePreviewPane from ${JSON.stringify(resolve(webRoot, 'src/components/FilePreviewPane.tsx'))};
      import { DocShareDialog } from ${JSON.stringify(resolve(webRoot, 'src/components/DocShareDialog.tsx'))};
      import { ChatView } from ${JSON.stringify(resolve(webRoot, 'src/components/ChatView.tsx'))};
      import { ChatMachinePresenceContext } from ${JSON.stringify(resolve(webRoot, 'src/chat-machine-presence.tsx'))};
      import { MessagePinsBar } from ${JSON.stringify(resolve(webRoot, 'src/components/MessagePinsBar.tsx'))};
      import { SubSessionBar } from ${JSON.stringify(resolve(webRoot, 'src/components/SubSessionBar.tsx'))};
      import { MobileServerMenu } from ${JSON.stringify(resolve(webRoot, 'src/components/MobileServerMenu.tsx'))};
      import { MobileSharedEntriesMenu } from ${JSON.stringify(resolve(webRoot, 'src/components/MobileSharedEntriesMenu.tsx'))};
      import { Sidebar } from ${JSON.stringify(resolve(webRoot, 'src/components/Sidebar.tsx'))};
      import { SidebarPinnedPanel } from ${JSON.stringify(resolve(webRoot, 'src/components/SidebarPinnedPanel.tsx'))};
      import ${JSON.stringify(resolve(webRoot, 'src/components/pinnedPanelTypes.tsx'))};
      import { SessionTree } from ${JSON.stringify(resolve(webRoot, 'src/components/SessionTree.tsx'))};
      import { R2RelayToggle } from ${JSON.stringify(resolve(webRoot, 'src/components/R2RelayToggle.tsx'))};
      import { setFileRelayUser, setServerR2RelayEnabled } from ${JSON.stringify(resolve(webRoot, 'src/r2-relay-preference.ts'))};
      import { SessionSettingsDialog } from ${JSON.stringify(resolve(webRoot, 'src/components/SessionSettingsDialog.tsx'))};
      import { VoiceOverlay } from ${JSON.stringify(resolve(webRoot, 'src/components/VoiceOverlay.tsx'))};
      import { PeerAuditAuditorChooser } from ${JSON.stringify(resolve(webRoot, 'src/peerAudit/PeerAuditAuditorChooser.tsx'))};
      import { AgentSkillsPanel } from ${JSON.stringify(resolve(webRoot, 'src/components/AgentSkillsPanel.tsx'))};
      import { CronManager } from ${JSON.stringify(resolve(webRoot, 'src/pages/CronManager.tsx'))};
      import { DiscussionsPage } from ${JSON.stringify(resolve(webRoot, 'src/pages/DiscussionsPage.tsx'))};
      import { P2pProgressCard } from ${JSON.stringify(resolve(webRoot, 'src/components/P2pProgressCard.tsx'))};
      import { P2pComboManager } from ${JSON.stringify(resolve(webRoot, 'src/components/P2pComboManager.tsx'))};
      import { SharedContextManagementPanel } from ${JSON.stringify(resolve(webRoot, 'src/components/SharedContextManagementPanel.tsx'))};
      import { AskQuestionDialog } from ${JSON.stringify(resolve(webRoot, 'src/components/AskQuestionDialog.tsx'))};
      import { ClientDownloadsModal } from ${JSON.stringify(resolve(webRoot, 'src/components/ClientDownloadsModal.tsx'))};
      import { UsageSummaryPage } from ${JSON.stringify(resolve(webRoot, 'src/pages/UsageSummaryPage.tsx'))};
      import { FontPrefsDropdown, DEFAULT_CHAT_FONT } from ${JSON.stringify(resolve(webRoot, 'src/components/FontPrefsDropdown.tsx'))};
      import { SdkModeRecommendation } from ${JSON.stringify(resolve(webRoot, 'src/components/SdkModeRecommendation.tsx'))};
      import { QwenCodingPlanHint } from ${JSON.stringify(resolve(webRoot, 'src/components/QwenCodingPlanHint.tsx'))};
      import { ProPrestigeButton } from ${JSON.stringify(resolve(webRoot, 'src/components/ProBadge.tsx'))};
      import { SessionControls } from ${JSON.stringify(resolve(webRoot, 'src/components/SessionControls.tsx'))};
      import { TeamManagementPanel } from ${JSON.stringify(resolve(webRoot, 'src/components/TeamManagementPanel.tsx'))};
      import { NewSessionDialog } from ${JSON.stringify(resolve(webRoot, 'src/components/NewSessionDialog.tsx'))};
      import { UsageFooter } from ${JSON.stringify(resolve(webRoot, 'src/components/UsageFooter.tsx'))};
      import { ServerIconBar } from ${JSON.stringify(resolve(webRoot, 'src/components/ServerIconBar.tsx'))};
      import {
        MobileComputerKeyboard,
      } from ${JSON.stringify(resolve(webRoot, 'src/components/MobileComputerKeyboard.tsx'))};
      import {
        RemoteDesktopVirtualMouseBar,
      } from ${JSON.stringify(resolve(webRoot, 'src/components/RemoteDesktopVirtualMouseBar.tsx'))};
      import { FileEditor, FileEditorContent } from ${JSON.stringify(resolve(webRoot, 'src/components/FileEditor.tsx'))};
      import { saveUserPref } from ${JSON.stringify(resolve(webRoot, 'src/api.ts'))};
      import { PREF_KEY_NON_DEVELOPER_MODE } from ${JSON.stringify(resolve(webRoot, 'src/constants/prefs.ts'))};
      import { NON_DEVELOPER_MODE_PREF_VALUES } from ${JSON.stringify(resolve(sharedDir, 'non-developer-mode.ts'))};
      import { AGENT_AVAILABILITY_MSG, AGENT_INSTALL_STAGE, AGENT_INSTALL_STATUS } from ${JSON.stringify(resolve(sharedDir, 'agent-availability.ts'))};
      import { MEMORY_WS } from ${JSON.stringify(resolve(sharedDir, 'memory-ws.ts'))};
      import { MEMORY_FEATURE_FLAGS_BY_NAME, memoryFeatureFlagEnvKey } from ${JSON.stringify(resolve(sharedDir, 'feature-flags.ts'))};
      import { CRON_COMPLETION_POLICY, CRON_STATUS } from ${JSON.stringify(resolve(sharedDir, 'cron-types.ts'))};
      import {
        DEFAULT_SUPERVISION_BACKEND,
        DEFAULT_SUPERVISION_MAX_AUDIT_LOOPS,
        DEFAULT_SUPERVISION_MAX_AUTO_CONTINUE_STREAK,
        DEFAULT_SUPERVISION_MAX_AUTO_CONTINUE_TOTAL,
        DEFAULT_SUPERVISION_MAX_PARSE_RETRIES,
        DEFAULT_SUPERVISION_MODEL_BY_BACKEND,
        DEFAULT_SUPERVISION_TIMEOUT_MS,
        SUPERVISION_MODE,
        SUPERVISION_PROMPT_VERSION,
        SUPERVISION_TRANSPORT_CONFIG_KEY,
      } from ${JSON.stringify(resolve(sharedDir, 'supervision-config.ts'))};
      import { globalTaskModeStore } from ${JSON.stringify(resolve(webRoot, 'src/global-task-mode-store.ts'))};
      import { buildCollabInboundMessageText } from ${JSON.stringify(resolve(sharedDir, 'cross-server-collab.ts'))};

      const supervisedAuditTransportConfig = {
        [SUPERVISION_TRANSPORT_CONFIG_KEY]: {
          mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
          backend: DEFAULT_SUPERVISION_BACKEND,
          model: DEFAULT_SUPERVISION_MODEL_BY_BACKEND[DEFAULT_SUPERVISION_BACKEND],
          timeoutMs: DEFAULT_SUPERVISION_TIMEOUT_MS,
          promptVersion: SUPERVISION_PROMPT_VERSION,
          auditTargetSessionName: 'deck_sub_35014e02',
          maxAuditLoops: DEFAULT_SUPERVISION_MAX_AUDIT_LOOPS,
          maxParseRetries: DEFAULT_SUPERVISION_MAX_PARSE_RETRIES,
          maxAutoContinueStreak: DEFAULT_SUPERVISION_MAX_AUTO_CONTINUE_STREAK,
          maxAutoContinueTotal: DEFAULT_SUPERVISION_MAX_AUTO_CONTINUE_TOTAL,
        },
      };

      const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADklEQVR4nGNg+M9AAAQAAQAA/wFhVwAAAABJRU5ErkJggg==';
      setFileRelayUser('user-k1');
      setServerR2RelayEnabled(true);

      const sampleDiff = '--- a/styles-light.css\\n+++ b/styles-light.css\\n@@ -1,3 +1,3 @@\\n-html[data-theme="light"] .old { color: #94a3b8; }\\n+html[data-theme="light"] .old { color: #334155; }\\n .kept { color: #0f172a; }';
      const sampleDiffHtml = '<table class="diff-table"><tbody><tr class="diff-row-file"><td colspan="4" class="diff-file-header">styles-light.css</td></tr><tr class="diff-row-hunk"><td colspan="4" class="diff-hunk-header">@@ -1,3 +1,3 @@</td></tr><tr class="diff-row-change"><td class="diff-ln diff-ln-del">1</td><td class="diff-cell diff-del">html[data-theme="light"] .old { color: #94a3b8; }</td><td class="diff-ln diff-ln-add">1</td><td class="diff-cell diff-add">html[data-theme="light"] .old { color: #334155; }</td></tr><tr class="diff-row-ctx"><td class="diff-ln">2</td><td class="diff-cell diff-ctx">.kept { color: #0f172a; }</td><td class="diff-ln">2</td><td class="diff-cell diff-ctx">.kept { color: #0f172a; }</td></tr></tbody></table>';

      function createMockWs() {
        const listeners = new Set();
        const ws = {
          connected: true,
          targetsServer() { return true; },
          getServerId() { return 'srv-mini'; },
          getExternalRelayOrigin() { return null; },
          getExplicitAccountUserId() { return null; },
          emit(msg) {
            for (const fn of listeners) {
              try { fn(msg); } catch {}
            }
          },
          onMessage(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          send(msg) {
            const type = msg && msg.type;
            const reqId = msg && msg.requestId;
            setTimeout(() => {
              if (type === 'repo.detect') {
                ws.emit({
                  type: 'repo.detect_response',
                  requestId: reqId,
                  projectDir: msg.projectDir || '/repo',
                  context: {
                    status: 'ok',
                    provider: 'github',
                    cliInstalled: true,
                    cliVersion: '2.60.0',
                    cliAuth: { authenticated: true, user: 'k1' },
                    info: { status: 'ok', branch: 'dev', remoteUrl: 'https://github.com/im4codes/imcodes.git', provider: 'github', repoName: 'imcodes', commitCount: 42, dirtyCount: 2, ahead: 1, behind: 0 },
                  },
                });
              } else if (type === 'repo.list_prs') {
                ws.emit({ type: 'repo.prs_response', requestId: reqId, projectDir: msg.projectDir || '/repo', page: 1, items: [{ number: 184, title: 'Light Mode High-Craft UI Overhaul', state: 'open', author: 'k1', headBranch: 'feat/light-mode', baseBranch: 'dev', updatedAt: Date.now() - 120000, additions: 420, deletions: 18, url: 'https://github.com/im4codes/imcodes/pull/184' }], hasMore: false });
              } else if (type === 'repo.list_issues') {
                ws.emit({ type: 'repo.issues_response', requestId: reqId, projectDir: msg.projectDir || '/repo', page: 1, items: [{ number: 92, title: 'Verify dark-canvas isolation in light mode', state: 'open', author: 'k1', updatedAt: Date.now() - 300000, comments: 3 }], hasMore: false });
              } else if (type === 'repo.list_actions') {
                ws.emit({ type: 'repo.actions_response', requestId: reqId, projectDir: msg.projectDir || '/repo', page: 1, items: [{ id: 1, name: 'Web & Browser Suite', status: 'completed', conclusion: 'success', branch: 'dev', updatedAt: Date.now() - 60000 }], hasMore: false });
              } else if (type === 'repo.list_commits') {
                ws.emit({ type: 'repo.commits_response', requestId: reqId, projectDir: msg.projectDir || '/repo', page: 1, items: [{ sha: 'abc1234', message: 'fix(web): light theme contrast', author: 'k1', date: new Date().toISOString() }], hasMore: false });
              } else if (type === 'repo.list_branches') {
                ws.emit({ type: 'repo.branches_response', requestId: reqId, projectDir: msg.projectDir || '/repo', page: 1, items: [{ name: 'dev', current: true }, { name: 'main', current: false }] });
              } else if (type === 'fs.ls') {
                ws.emit({
                  type: 'fs.ls_response',
                  requestId: reqId,
                  path: msg.path || '/repo',
                  resolvedPath: '/repo',
                  status: 'ok',
                  entries: [
                    { name: 'src', path: '/repo/src', isDir: true, size: 0, mtime: Date.now() },
                    { name: 'styles-light.css', path: '/repo/styles-light.css', isDir: false, size: 18420, mtime: Date.now() },
                    { name: 'README.md', path: '/repo/README.md', isDir: false, size: 2048, mtime: Date.now() },
                  ],
                });
              } else if (type === 'fs.git_status') {
                ws.emit({
                  type: 'fs.git_status_response',
                  requestId: reqId,
                  status: 'ok',
                  files: [{ path: '/repo/styles-light.css', code: 'M' }, { path: '/repo/README.md', code: 'A' }],
                });
              } else if (type === 'fs.git_diff') {
                ws.emit({
                  type: 'fs.git_diff_response',
                  requestId: reqId,
                  status: 'ok',
                  diff: sampleDiff,
                });
              } else if (type === 'fs.read') {
                const reqPath = String(msg.path || '/repo/styles-light.css');
                if (reqPath.includes('missing-shot')) {
                  ws.emit({ type: 'fs.read_response', requestId: reqId, path: reqPath, status: 'error', error: 'ENOENT: image missing' });
                } else if (reqPath.includes('IMG_2385') || reqPath.includes('IMG_2384')) {
                  const portraitSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="390"><rect width="180" height="390" fill="#dbeafe"/><rect x="14" y="24" width="152" height="52" rx="10" fill="#0284c7"/><rect x="14" y="96" width="152" height="240" rx="10" fill="#ffffff"/></svg>';
                  ws.emit({
                    type: 'fs.read_response',
                    requestId: reqId,
                    path: reqPath,
                    status: 'ok',
                    encoding: 'base64',
                    mimeType: 'image/svg+xml',
                    content: btoa(portraitSvg),
                  });
                } else if (reqPath.endsWith('.png')) {
                  ws.emit({
                    type: 'fs.read_response',
                    requestId: reqId,
                    path: reqPath,
                    status: 'ok',
                    encoding: 'base64',
                    mimeType: 'image/png',
                    content: tinyPng.split(',')[1],
                  });
                } else {
                  ws.emit({
                    type: 'fs.read_response',
                    requestId: reqId,
                    path: reqPath,
                    status: 'ok',
                    content: '/* light mode rule */\\nhtml[data-theme="light"] .chat-collab-card { color: #0f172a; }',
                  });
                }
              } else if (type === 'p2p.list_discussions') {
                ws.emit({
                  type: 'p2p.list_discussions_response',
                  requestId: reqId,
                  discussions: [{ id: 'disc-1', fileName: 'light-mode-audit.md', path: '/repo/.imcodes/discussions/light-mode-audit.md', preview: 'Contrast alignment across desktop & mobile cards.', mtime: Date.now() - 45000 }],
                });
              } else if (type === 'p2p.read_discussion') {
                ws.emit({
                  type: 'p2p.read_discussion_response',
                  requestId: reqId,
                  id: msg.id || 'disc-1',
                  content: '## Light Mode Convergence\\n\\n- Verified Desktop & Mobile surfaces\\n- Verified WCAG AA >= 4.5:1 across all state pills.',
                });
              } else if (type === MEMORY_WS.PERSONAL_QUERY) {
                ws.emit({
                  type: MEMORY_WS.PERSONAL_RESPONSE,
                  requestId: reqId,
                  stats: { totalRecords: 2, matchedRecords: 2, latestUpdatedAt: Date.now() - 10000, localUnavailable: false },
                  records: [{ id: 'mem-loc-1', summary: 'Light-mode contrast threshold >= 4.5:1 enforced across all controls.', scope: 'personal', projectionClass: 'durable_memory_candidate', projectId: 'github.com/im4codes/imcodes', updatedAt: Date.now() - 15000 }],
                  pendingRecords: [],
                  projects: [{ projectId: 'github.com/im4codes/imcodes', displayName: 'imcodes', recordCount: 2, latestUpdatedAt: Date.now() - 15000 }],
                });
              } else if (type === MEMORY_WS.FEATURES_QUERY) {
                const flags = Object.values(MEMORY_FEATURE_FLAGS_BY_NAME);
                ws.emit({
                  type: MEMORY_WS.FEATURES_RESPONSE,
                  requestId: reqId,
                  records: flags.map((flag) => ({
                    flag,
                    enabled: true,
                    requested: true,
                    source: 'config',
                    envKey: memoryFeatureFlagEnvKey(flag),
                    dependencies: [],
                    dependencyBlocked: [],
                    disabledBehavior: 'Disabled when turned off.',
                  })),
                });
              } else if (type === MEMORY_WS.PREF_QUERY) {
                ws.emit({ type: MEMORY_WS.PREF_RESPONSE, requestId: reqId, records: [{ id: 'pref-1', category: 'ui', state: 'active', text: 'Preserve dark stages in light theme.', content: 'Preserve dark stages in light theme.', updatedAt: Date.now() - 20000 }] });
              } else if (type === MEMORY_WS.SKILL_QUERY) {
                ws.emit({ type: MEMORY_WS.SKILL_RESPONSE, requestId: reqId, entries: [] });
              } else if (type === MEMORY_WS.OBSERVATION_QUERY) {
                ws.emit({ type: MEMORY_WS.OBSERVATION_RESPONSE, requestId: reqId, records: [] });
              } else if (type === MEMORY_WS.MCP_STATUS_QUERY) {
                ws.emit({
                  type: MEMORY_WS.MCP_STATUS_RESPONSE,
                  requestId: reqId,
                  updatedAt: Date.now(),
                  providers: [
                    { providerId: 'claude-code-sdk', status: 'healthy', enabled: true, toolCallsCount: 14, lastSeenAt: Date.now() - 5000 },
                    { providerId: 'codex-sdk', status: 'healthy', enabled: true, toolCallsCount: 9, lastSeenAt: Date.now() - 8000 },
                  ],
                  toolFamilies: [
                    { family: 'memory', enabled: true, allowedProviders: ['claude-code-sdk', 'codex-sdk'] },
                  ],
                  recentCalls: [
                    { id: 'mc-1', providerId: 'claude-code-sdk', toolName: 'search_memory', status: 'ok', durationMs: 18, occurredAt: Date.now() - 12000, family: 'memory' },
                  ],
                });
              }
            }, 0);
          },
          onSessionMessage() { return () => {}; },
          onDaemonCapabilitySnapshot(fn) {
            try { fn({ daemonVersion: '0.1.56', platform: 'darwin', availableSdks: [] }); } catch {}
            return () => {};
          },
          onTerminalRaw() { return () => {}; },
          onTerminalRawReplay() { return () => {}; },
          onMachineTerminalEvent() { return () => {}; },
          onLatency() {},
          onPongLiveness() {},
          p2pListDiscussions() { const id = 'req-' + Math.random(); ws.send({ type: 'p2p.list_discussions', requestId: id }); return id; },
          p2pReadDiscussion(discId) { const id = 'req-' + Math.random(); ws.send({ type: 'p2p.read_discussion', id: discId, requestId: id }); return id; },
          p2pStatus() { return 'req-' + Math.random(); },
          subSessionRebuild() {},
          subSessionDetectShells() {},
          fsListDir(path) { const id = 'req-' + Math.random(); ws.send({ type: 'fs.ls', path, requestId: id }); return id; },
          fsReadFile(path) { const id = 'req-' + Math.random(); ws.send({ type: 'fs.read', path, requestId: id }); return id; },
          fsGitStatus(path) { const id = 'req-' + Math.random(); ws.send({ type: 'fs.git_status', path, requestId: id }); return id; },
          fsGitDiff(path) { const id = 'req-' + Math.random(); ws.send({ type: 'fs.git_diff', path, requestId: id }); return id; },
          repoDetect(projectDir) { const id = 'req-' + Math.random(); ws.send({ type: 'repo.detect', projectDir, requestId: id }); return id; },
          repoListIssues(projectDir) { const id = 'req-' + Math.random(); ws.send({ type: 'repo.list_issues', projectDir, requestId: id }); return id; },
          repoListPRs(projectDir) { const id = 'req-' + Math.random(); ws.send({ type: 'repo.list_prs', projectDir, requestId: id }); return id; },
          repoListBranches(projectDir) { const id = 'req-' + Math.random(); ws.send({ type: 'repo.list_branches', projectDir, requestId: id }); return id; },
          repoListCommits(projectDir) { const id = 'req-' + Math.random(); ws.send({ type: 'repo.list_commits', projectDir, requestId: id }); return id; },
          repoListActions(projectDir) { const id = 'req-' + Math.random(); ws.send({ type: 'repo.list_actions', projectDir, requestId: id }); return id; },
          sendTimelineHistoryRequest() { return 'req-' + Math.random(); },
          sendTimelinePageRequest() { return 'req-' + Math.random(); },
          sendTimelineReplayRequest() { return 'req-' + Math.random(); },
          sendSnapshotRequest() {},
          detectAgents() {
            setTimeout(() => {
              ws.emit({
                type: AGENT_AVAILABILITY_MSG.RESULT,
                checkedAt: Date.now(),
                agents: {
                  'claude-code-sdk': { installed: true },
                  'codex-sdk': { installed: false, installable: true },
                  'qoder-sdk': { installed: false, installable: true },
                  'copilot-sdk': { installed: false, installable: true },
                  shell: { installed: true },
                },
              });
              ws.emit({
                type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
                agentId: 'qoder-sdk',
                status: AGENT_INSTALL_STATUS.RUNNING,
                stage: AGENT_INSTALL_STAGE.DOWNLOADING,
                percent: 62,
                detail: 'Downloading...',
                updatedAt: Date.now(),
              });
              ws.emit({
                type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
                agentId: 'copilot-sdk',
                status: AGENT_INSTALL_STATUS.FAILED,
                stage: AGENT_INSTALL_STAGE.FAILED,
                error: 'Network timeout',
                updatedAt: Date.now() + 1,
              });
            }, 0);
          },
          installAgent(agentId) {
            setTimeout(() => {
              ws.emit({
                type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
                agentId,
                status: AGENT_INSTALL_STATUS.RUNNING,
                stage: AGENT_INSTALL_STAGE.INSTALLING,
                percent: 35,
                updatedAt: Date.now() + 2,
              });
            }, 0);
          },
        };
        return new Proxy(ws, {
          get(target, prop) {
            if (prop in target) return target[prop];
            return () => {};
          },
        });
      }

      const servers = [
        {
          id: 'srv-mini',
          name: 'mini',
          remark: 'Mac Studio Build Host',
          status: 'online',
          version: '0.1.56',
          createdAt: Date.now() - 86400000,
          updatedAt: Date.now(),
          lastHeartbeatAt: Date.now(),
          boundMachineId: 'adef966c',
          privateDeviceBlocked: false,
          cliControlEnabled: true,
          cliControlAutoUnlockEnabled: true,
          cliControlTeamIds: ['grp-1'],
          cliControlRuntimeStatus: 'pending',
        },
        {
          id: 'srv-211',
          name: '211',
          remark: 'Linux CI Node',
          status: 'offline',
          version: '0.1.55',
          createdAt: Date.now() - 172800000,
          updatedAt: Date.now() - 3600000,
          lastHeartbeatAt: Date.now() - 3600000,
          boundMachineId: '52875714',
        },
      ];
      const cliControl = {
        'srv-mini': {
          availableTeams: [
            { id: 'grp-1', name: 'Primary', displayPath: 'Org / Primary Dev' },
            { id: 'grp-2', name: 'Ops', displayPath: 'Org / Ops Team' },
          ],
          hostHasBoundGroups: true,
          runtimeStatus: 'pending',
          loading: false,
          loadAttempted: true,
        },
      };
      const subSessions = [
        { id: 'deck_sub_4y0g3g5t', sessionName: 'deck_sub_4y0g3g5t', type: 'claude-code-sdk', runtimeType: 'transport', label: 'Ag4', state: 'working', cwd: '/repo', parentSession: 'deck_cd_brain', activeModel: 'claude-sonnet-4-6', requestedModel: 'claude-sonnet-4-6', ccSessionId: null, geminiSessionId: null, transportConfig: null },
        { id: 'deck_sub_35014e02', sessionName: 'deck_sub_35014e02', type: 'codex-sdk', runtimeType: 'transport', label: 'Cx4', state: 'idle', cwd: '/repo', parentSession: 'deck_cd_brain', activeModel: 'gpt-5.4', requestedModel: 'gpt-5.4', ccSessionId: null, geminiSessionId: null, transportConfig: null },
      ];
      const mainSessions = [
        { name: 'deck_cd_brain', label: 'Brain', state: 'working', project: 'imcodes', projectDir: '/repo', agentType: 'claude-code-sdk', runtimeType: 'transport', activeModel: 'claude-opus-4-6' },
      ];
      const taskId = 'tsk_79a8f086de';
      const baseBrief = '### Goal\\n- [x][ ] Audit contrast ratios across panels\\n- [x][x] Preserve dark remote desktop stages';
      const nowMs = Date.now();
      const sampleTaskSummary = {
        taskId,
        serverId: 'srv-mini',
        serverName: 'mini',
        brainSession: 'deck_cd_brain',
        projectName: 'imcodes',
        title: 'Light-Mode High-Craft Overhaul',
        status: 'in_audit',
        flags: [],
        round: 2,
        reworkCount: 1,
        p0Count: 0,
        isTerminal: false,
        updatedAt: nowMs - 15000,
        createdAt: nowMs - 600000,
        brief: baseBrief,
        liveSummary: 'Auditing all Desktop & Mobile light/dark component contrast.',
        checklist: { total: 5, implemented: 5, audited: 4 },
        executor: 'deck_sub_4y0g3g5t',
        executorLabel: 'Ag4',
        auditor: 'deck_sub_35014e02',
        auditorLabel: 'Cx4',
      };

      const mixedDiscussion = {
        id: 'disc-1',
        fileId: 'light-mode-audit',
        topic: 'Light Mode Multi-State Progress Audit',
        state: 'running',
        modeKey: 'audit',
        currentRound: 2,
        maxRounds: 4,
        completedHops: 2,
        totalHops: 5,
        activeHop: 3,
        activePhase: 'hop',
        startedAt: nowMs - 95000,
        hopStartedAt: nowMs - 18000,
        hopStates: [
          { hopIndex: 0, roundIndex: 0, session: 'Ag4', mode: 'audit', status: 'completed' },
          { hopIndex: 1, roundIndex: 0, session: 'Cx4', mode: 'review', status: 'cancelled' },
          { hopIndex: 2, roundIndex: 0, session: 'Brain', mode: 'decide', status: 'running' },
          { hopIndex: 3, roundIndex: 0, session: 'Ag4', mode: 'verify', status: 'queued' },
          { hopIndex: 4, roundIndex: 0, session: 'Cx4', mode: 'pass', status: 'queued' },
        ],
        nodes: [
          { label: 'Ag4', displayLabel: 'Ag4', agentType: 'claude-code-sdk', mode: 'audit', phase: 'initial', status: 'done' },
          { label: 'Cx2', displayLabel: 'Cx2', agentType: 'codex-sdk', mode: 'review', phase: 'hop', status: 'skipped' },
          { label: 'Cx4', displayLabel: 'Cx4', agentType: 'codex-sdk', mode: 'review', phase: 'hop', status: 'active' },
          { label: 'Brain', displayLabel: 'Brain', agentType: 'claude-code-sdk', mode: 'decide', phase: 'summary', status: 'pending' },
        ],
      };

      window.__IM = {
        initAppTheme,
        applyAppTheme,
        async mountScene(sceneId, opts = {}) {
          const root = document.getElementById('scene-root');
          render(null, root);
          root.innerHTML = '';
          const layout = document.getElementById('app-layout');
          layout.className = opts.mobile ? 'layout layout-mobile' : 'layout';
          const ws = createMockWs();
          await saveUserPref(
            PREF_KEY_NON_DEVELOPER_MODE,
            sceneId === '07e-chat-nondev-summary'
              ? NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER
              : NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER,
          ).catch(() => {});

          if (sceneId === '01-dashboard-servers') {
            render(
              h('div', { class: 'dashboard-page', style: 'min-height:100vh;' },
                h(DashboardPage, {
                  servers,
                  onSelectServer: () => {},
                  onDeleteServer: () => {},
                  onUpdateServerRemark: async () => {},
                  onLogout: () => {},
                  onOpenUsageSummary: () => {},
                  sharedEntries: [
                    { id: 'sh-1', serverId: 'srv-mini', serverName: 'mini', target: { kind: 'main', sessionName: 'deck_cd_brain' }, targetLabel: 'Shared Brain', role: 'participant', status: 'active' },
                  ],
                  sharedEntriesLoading: false,
                  sharedEntriesLoaded: true,
                  sharedEntriesError: null,
                  openingSharedEntryId: null,
                  onOpenSharedEntry: () => {},
                  onRefreshSharedEntries: () => {},
                  proUnlocked: Boolean(opts.pro),
                  nativeProSupported: true,
                  onOpenPro: () => {},
                }),
                h('div', { style: 'padding:0 16px 24px;' },
                  h(ServerList, {
                    servers,
                    onSelectServer: () => {},
                    onDeleteServer: () => {},
                    onUpdateRemark: async () => {},
                    cliControlStateByServer: cliControl,
                    onUpdateCliControl: async () => {},
                  })
                )
              ),
              root
            );
          } else if (sceneId === '02-settings-downloads') {
            render(
              h('div', { style: 'height:100vh;min-height:640px;display:flex;flex-direction:column;' },
                h(SettingsPage, {
                  displayName: 'k1',
                  username: 'k1',
                  hasPassword: true,
                  emailAuthEnabled: true,
                  userEmail: 'k1@im.codes',
                  emailVerified: true,
                  isAdmin: true,
                  initialTab: 'notifications',
                  onBack: () => {},
                  onDisplayNameChanged: () => {},
                  onUserAuthUpdated: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '02b-settings-voice-profile' || sceneId === '02c-settings-security-devices') {
            render(
              h('div', { style: 'height:100vh;min-height:640px;display:flex;flex-direction:column;' },
                h(SettingsPage, {
                  displayName: 'k1',
                  username: 'k1',
                  hasPassword: true,
                  emailAuthEnabled: true,
                  userEmail: 'k1@im.codes',
                  emailVerified: true,
                  isAdmin: true,
                  initialTab: sceneId === '02b-settings-voice-profile' ? 'profile' : 'security',
                  onBack: () => {},
                  onDisplayNameChanged: () => {},
                  onUserAuthUpdated: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '03-repo-workspace') {
            render(
              h('div', { style: 'height:100vh;min-height:640px;display:flex;flex-direction:column;' },
                h(RepoPage, { ws, sessionId: 'deck_cd_brain', projectDir: '/repo', serverId: 'srv-mini', initialTab: 'prs' })
              ),
              root
            );
          } else if (sceneId === '04-controlled-nodes-menu') {
            const anchorRef = { current: null };
            render(
              h('div', { style: 'display:flex;flex-direction:column;gap:16px;padding:12px;' },
                h('div', { ref: anchorRef, style: 'display:inline-flex;gap:8px;align-items:center;' },
                  h('button', { class: 'btn btn-primary', type: 'button' }, 'Quick Switcher')
                ),
                h(ControlledNodesPanel, {
                  isAdmin: true,
                  onOpenRemoteDesktop: () => {},
                  onOpenTerminal: () => {},
                  onOpenRemoteDesktopWall: () => {},
                  projectKey: 'imcodes',
                }),
                h(ControlledNodeMachineMenu, {
                  anchorRef,
                  open: true,
                  isSelectable: (m) => Boolean(m.execEnabled),
                  onClose: () => {},
                  onSelect: () => {},
                  onOpenInWindow: () => {},
                  onOpenTerminal: () => {},
                  onCiteMachine: () => {},
                  onCopyDirectLink: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '05-global-task-mode') {
            // Keep seeded connected state deterministic across dark/light snapshot comparisons without hitting live /api sync.
            globalTaskModeStore.acquire = () => () => {};
            globalTaskModeStore.start = async () => {};
            globalTaskModeStore.stop = () => {};
            globalTaskModeStore.setState({
              connected: true,
              connecting: false,
              loading: false,
              error: null,
              servers: [{ id: 'srv-mini', name: 'mini', online: true, lastSeenAt: nowMs }],
              brains: [{ serverId: 'srv-mini', serverName: 'mini', sessionName: 'deck_cd_brain', projectName: 'imcodes', label: 'Brain', state: 'working', activeModel: 'claude-opus-4-6' }],
              tasks: [sampleTaskSummary],
              stats: {
                h24: { completedCount: 4, avgDurationMs: 185000 },
                h48: { completedCount: 9, avgDurationMs: 210000 },
                w1: { completedCount: 24, avgDurationMs: 240000 },
                m1: { completedCount: 53, avgDurationMs: 260000 },
              },
            });
            render(
              h('div', { style: 'min-height:100vh;display:flex;flex-direction:column;' },
                h(GlobalTaskModeView, { onExit: () => {}, onJumpToSession: () => {}, proUnlocked: Boolean(opts.pro) })
              ),
              root
            );
          } else if (sceneId === '05c-supervision-console') {
            const supState = {
              scope: { kind: 'main', serverId: 'srv-mini', sessionName: 'deck_cd_brain' },
              subscriptionId: 'sub-1',
              phase: 'ready',
              hasAuthoritativeSnapshot: true,
              syncing: false,
              syncState: 'synced',
              lastSyncedAt: nowMs,
              schemaVersion: 1,
              statusContractVersion: 1,
              projectionVersion: 1,
              lastDurableEventId: 12,
              projectionEpoch: 'ep-1',
              pairRevision: 2,
              pairProjection: true,
              inertPairs: 0,
              tasks: {
                [taskId]: {
                  taskId,
                  title: 'Light-Mode High-Craft Overhaul',
                  brief: baseBrief,
                  status: 'in_audit',
                  round: 2,
                  reworkCount: 1,
                  p0Count: 0,
                  createdAt: nowMs - 3600000,
                  updatedAt: nowMs - 30000,
                  executorSessionName: 'deck_sub_4y0g3g5t',
                  auditorSessionName: 'deck_sub_35014e02',
                  workspacePath: '/repo',
                  pair: {
                    taskId,
                    status: 'in_audit',
                    round: 2,
                    blocking: ['P0'],
                    flags: [],
                    executor: 'deck_sub_4y0g3g5t',
                    auditor: 'deck_sub_35014e02',
                    brief: baseBrief,
                    briefRevision: 'rev-2',
                    checklist: { total: 2, implemented: 2, audited: 1 },
                  },
                },
              },
              assignments: {
                a1: { assignmentId: 'a1', taskId, role: 'executor', sessionName: 'deck_sub_4y0g3g5t', label: 'Ag4', status: 'committed', updatedAt: nowMs - 40000, head: '4d067dce' },
                a2: { assignmentId: 'a2', taskId, role: 'auditor', sessionName: 'deck_sub_35014e02', label: 'Cx4', status: 'rework', updatedAt: nowMs - 20000 },
              },
              eventsByTask: {},
              pools: [],
              resyncReason: null,
              resyncGeneration: 0,
              error: null,
            };
            render(
              h('div', { style: 'position:relative;min-height:560px;padding:12px;' },
                h(SupervisionTaskConsoleView, {
                  state: supState,
                  mobile: Boolean(opts.mobile),
                  width: opts.mobile ? 370 : 420,
                  maxWidth: 460,
                  onClose: () => {},
                  onNavigateSession: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '05b-global-task-brief-hud') {
            render(
              h(GlobalTaskBriefModal, {
                task: sampleTaskSummary,
                initialTab: 'checklist',
                statusLabel: 'In Audit',
                executorDisplay: 'Ag4',
                auditorDisplay: 'Cx4',
                onClose: () => {},
                onJumpToSession: () => {},
              }),
              root
            );
          } else if (sceneId === '06a-cloud-docs') {
            render(
              h('div', { style: 'padding:12px;display:flex;flex-direction:column;gap:12px;' },
                h(CloudDocsPanel, { initialTab: 'recent', companionAccounts: [], primaryAccount: { id: 'u-1', name: 'k1' } })
              ),
              root
            );
          } else if (sceneId === '06b-file-browser-diff') {
            render(
              h('div', { class: 'fb-preview-panel', style: 'min-height:460px;margin:12px;border:1px solid var(--light-border,rgba(148,163,184,0.2));border-radius:10px;padding:8px;display:flex;flex-direction:column;gap:8px;' },
                h(FileBrowser, {
                  ws,
                  mode: 'file-single',
                  initialPath: '/repo',
                  changesRootPath: '/repo',
                  serverId: 'srv-mini',
                  layout: 'panel',
                  hideFooter: true,
                  autoPreviewPreferDiff: true,
                  initialPreview: {
                    status: 'ok',
                    path: '/repo/styles-light.css',
                    content: 'html[data-theme="light"] .old { color: #334155; }',
                    diff: sampleDiff,
                    diffHtml: sampleDiffHtml,
                  },
                })
              ),
              root
            );
          } else if (sceneId === '06c-file-editor') {
            const sampleCss = '/* Theme editor contrast verification */\\nhtml[data-theme="light"] .chat-collab-card {\\n  color: #0f172a;\\n  background: #ffffff;\\n}\\n.task-pair-card-decision-error button {\\n  background: #1e293b;\\n  color: #e0f2fe;\\n}\\n';
            render(
              h('div', {
                class: 'fb-preview-panel',
                style: 'height:560px;margin:12px;display:flex;flex-direction:column;border:1px solid var(--light-border,rgba(148,163,184,0.2));border-radius:10px;overflow:hidden;',
              },
                h(FileEditor, {
                  ws,
                  path: '/repo/styles-light.css',
                  content: sampleCss,
                  mtime: Date.now() - 10000,
                  onClose: () => {},
                  onSaved: () => {},
                  onMessage: ws.onMessage,
                  sessionName: 'deck_cd_brain',
                }),
                h(FileEditorContent, {
                  ws,
                  path: '/repo/styles-light.css',
                  content: sampleCss,
                  mtime: Date.now() - 10000,
                  onMessage: ws.onMessage,
                  onDirtyChange: () => {},
                  onContentChange: () => {},
                  onSaved: () => {},
                  sessionName: 'deck_cd_brain',
                })
              ),
              root
            );
          } else if (sceneId === '16-modals-file-browser') {
            render(
              h(FileBrowser, {
                ws,
                mode: 'file-multi',
                initialPath: '/repo',
                serverId: 'srv-mini',
                layout: 'modal',
                alreadyInserted: [],
                onInsertPath: () => {},
                onConfirm: () => {},
                onClose: () => {},
              }),
              root
            );
          } else if (sceneId === '07-chat-cards-ask') {
            const longPrompt = Array.from({ length: 16 }, (_, i) => 'Line ' + (i + 1) + ': Verify folded gradient edge, contrast >= 4.5:1, and attachment error/retry row inside light user bubble.').join('\\n');
            const events = [
              {
                eventId: 'ev-user-split',
                type: 'user.message',
                ts: nowMs - 160000,
                payload: {
                  text: longPrompt + '\\n#1:(/repo/IMG_2374.png)\\n#2:(/repo/missing-shot.png)',
                  origin: 'user',
                },
              },
              {
                eventId: 'ev-tool-1',
                type: 'tool.call',
                ts: nowMs - 65000,
                payload: { tool: 'Read', input: 'web/src/styles-light.css' },
              },
              {
                eventId: 'ev-tool-1r',
                type: 'tool.result',
                ts: nowMs - 64000,
                payload: { tool: 'Read', ok: true, output: 'OK' },
              },
              {
                eventId: 'ev-asst-1',
                type: 'assistant.text',
                ts: nowMs - 40000,
                payload: { text: 'Verified inline cards, split folded user bubble with error retry, pins bar, and code blocks match regular chat typography.' },
              },
            ];
            render(
              h('div', { style: 'display:flex;flex-direction:column;gap:12px;' },
                h('header', { class: 'session-header', style: 'position:relative;z-index:20;display:flex;justify-content:space-between;align-items:center;padding:8px 12px;margin-bottom:156px;' },
                  h('div', { style: 'display:flex;gap:8px;align-items:center;' },
                    h('span', { class: 'session-title' }, 'deck_cd_brain'),
                    h(ProPrestigeButton, { proUnlocked: Boolean(opts.pro), onClick: () => {} })
                  ),
                  h('div', { style: 'display:flex;gap:8px;align-items:center;' },
                    h(MessagePinsBar, {
                      pins: [
                        { id: 'pin-1', serverId: 'srv-mini', sessionName: 'deck_cd_brain', eventId: 'ev-asst-1', eventType: 'assistant.text', text: 'Keep dark remote desktop stages untouched.', createdAt: nowMs - 50000 },
                      ],
                      currentSessionName: 'deck_cd_brain',
                      onLocate: () => {},
                      onUnpin: () => {},
                    }),
                    h(FontPrefsDropdown, { prefs: DEFAULT_CHAT_FONT, onChange: () => {} })
                  )
                ),
                h(ChatView, {
                  events,
                  loading: false,
                  showToolCalls: false,
                  sessionState: 'idle',
                  sessionId: 'deck_cd_brain',
                  sessions: [{ name: 'deck_cd_brain', label: 'Brain', activeModel: 'claude-opus-4-6' }],
                  ws,
                  workdir: '/repo',
                  serverId: 'srv-mini',
                  onPreviewFile: () => {},
                  onCloudDocClick: () => {},
                  onRemoteDesktopClick: () => {},
                  onCollabJump: () => {},
                }),
                h('div', { style: 'padding:0 12px 16px;display:flex;flex-direction:column;gap:10px;' },
                  h(SdkModeRecommendation, { agentType: 'claude-code-sdk' }),
                  h(QwenCodingPlanHint, { selected: true })
                )
              ),
              root
            );
          } else if (sceneId === '07b-chat-cards-folds' || sceneId === '07d-chat-cards-folds-status') {
            const longPrompt = Array.from({ length: 16 }, (_, i) => 'Line ' + (i + 1) + ': Verify single-column folded edge contrast across user, agent, pending, and failed bubbles.').join('\\n');
            const events = sceneId === '07b-chat-cards-folds'
              ? [
                  {
                    eventId: 'ev-user-text',
                    type: 'user.message',
                    ts: nowMs - 140000,
                    payload: { text: longPrompt, messageOrigin: 'user' },
                  },
                  {
                    eventId: 'ev-agent-text',
                    type: 'user.message',
                    ts: nowMs - 120000,
                    payload: { text: longPrompt, messageOrigin: 'agent' },
                  },
                ]
              : [
                  {
                    eventId: 'ev-user-pending',
                    type: 'user.message',
                    ts: nowMs - 110000,
                    payload: { text: longPrompt, messageOrigin: 'user', pending: true },
                  },
                  {
                    eventId: 'ev-user-failed',
                    type: 'user.message',
                    ts: nowMs - 105000,
                    payload: { text: longPrompt, messageOrigin: 'user', failed: true, failureReason: 'Network timeout' },
                  },
                ];
            render(
              h('div', { style: 'display:flex;flex-direction:column;gap:12px;padding:8px 12px;' },
                h(ChatView, {
                  events,
                  loading: false,
                  showToolCalls: true,
                  sessionState: 'idle',
                  sessionId: 'deck_cd_brain',
                  sessions: [{ name: 'deck_cd_brain', label: 'Brain', activeModel: 'claude-opus-4-6' }],
                  ws,
                  workdir: '/repo',
                  serverId: 'srv-mini',
                  onPreviewFile: () => {},
                  onCloudDocClick: () => {},
                  onRemoteDesktopClick: () => {},
                  onCollabJump: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '07c-chat-cards-collab-brief') {
            const events = [
              {
                eventId: 'ev-collab-1',
                type: 'user.message',
                ts: nowMs - 95000,
                payload: {
                  text: buildCollabInboundMessageText({
                    messageId: 'msg_demo1',
                    correlationId: 'corr_demo1',
                    replyToMessageId: null,
                    fromServerId: 'srv-mini',
                    fromServerName: 'mini',
                    fromSession: 'deck_sub_35014e02',
                    fromProject: 'imcodes',
                    toServerId: 'srv-mini',
                    toSession: 'deck_cd_brain',
                    toProject: 'imcodes',
                    body: 'Please inspect ' + String.fromCharCode(96) + 'styles-light.css' + String.fromCharCode(96) + ', [RemoteDesktop: mini | id=mach-mini], and [RemoteDesktop: 211 | id=mach-211] screenshots under /tmp/.',
                    createdAt: nowMs - 95000,
                    expiresAt: nowMs + 3600000,
                  }),
                },
              },
              {
                eventId: 'ev-tp-2',
                type: 'task_pair.event',
                ts: nowMs - 80000,
                payload: {
                  taskId,
                  title: 'Light-Mode High-Craft CSS & Dual-Theme Audit',
                  verb: 'READY_FOR_AUDIT',
                  toStatus: 'in_audit',
                  round: 2,
                  executor: 'deck_sub_4y0g3g5t',
                  auditor: 'deck_sub_35014e02',
                  writer: 'deck_sub_4y0g3g5t',
                  brief: baseBrief,
                  checklist: { total: 2, implemented: 2, audited: 1 },
                },
              },
            ];
            const machinePresenceValue = {
              machines: [
                { id: 'mach-mini', name: 'mini', online: true, os: 'darwin', hostname: 'mini.local', canRemoteDesktop: true, canTerminal: true, capabilities: { remoteDesktop: true, terminal: true } },
                { id: 'mach-211', name: '211', online: false, os: 'linux', hostname: 'lab-211', canRemoteDesktop: true, canTerminal: true, capabilities: { remoteDesktop: true, terminal: true } },
              ],
              servers: [
                { id: 'mach-mini', name: 'mini', status: 'online' },
                { id: 'mach-211', name: '211', status: 'offline' },
              ],
              onTerminalClick: () => {},
              terminalLabel: 'Terminal',
            };
            render(
              h(ChatMachinePresenceContext.Provider, { value: machinePresenceValue },
                h('div', { style: 'display:flex;flex-direction:column;gap:12px;padding:8px 12px;' },
                  h(ChatView, {
                    events,
                    loading: false,
                    showToolCalls: true,
                    sessionState: 'idle',
                    sessionId: 'deck_cd_brain',
                    sessions: [{ name: 'deck_cd_brain', label: 'Brain', activeModel: 'claude-opus-4-6' }],
                    ws,
                    workdir: '/repo',
                    serverId: 'srv-mini',
                    onPreviewFile: () => {},
                    onCloudDocClick: () => {},
                    onRemoteDesktopClick: () => {},
                    onCollabJump: () => {},
                    onQuote: () => {},
                  })
                )
              ),
              root
            );
          } else if (sceneId === '07i-chat-split-and-upload-progress') {
            const machinePresenceValue = {
              machines: [
                { id: 'mach-mini', name: 'mini', online: true, os: 'darwin', hostname: 'mini.local', canRemoteDesktop: true, canTerminal: true, capabilities: { remoteDesktop: true, terminal: true } },
                { id: 'mach-211', name: '211', online: false, os: 'linux', hostname: 'lab-211', canRemoteDesktop: true, canTerminal: true, capabilities: { remoteDesktop: true, terminal: true } },
              ],
              servers: [
                { id: 'mach-mini', name: 'mini', status: 'online' },
                { id: 'mach-211', name: '211', status: 'offline' },
              ],
              onTerminalClick: () => {},
              terminalLabel: 'Terminal',
            };
            const splitEvents = [
              {
                eventId: 'ev-split-2up',
                type: 'user.message',
                ts: nowMs - 40000,
                payload: {
                  messageOrigin: 'user',
                  text: '#1:(/tmp/IMG_2385.png) #2:(/tmp/IMG_2384.png) 检查 390px 下两张竖屏截图横向并排、右侧文字对齐且左侧媒体区 <= 120px',
                },
              },
              {
                eventId: 'ev-remote-parsed',
                type: 'assistant.text',
                ts: nowMs - 20000,
                payload: {
                  text: '已解析远桌设备 [RemoteDesktop: mini | id=mach-mini]、离线节点 [RemoteDesktop: 211 | id=mach-211] 与未知节点 [RemoteDesktop: lab-box | id=mach-unknown]，关联样式 ' + String.fromCharCode(96) + 'styles-light.css' + String.fromCharCode(96) + '。',
                },
              },
            ];
            render(
              h(ChatMachinePresenceContext.Provider, { value: machinePresenceValue },
                h('div', {
                  class: opts.mobile ? 'layout layout-mobile' : 'layout',
                  style: 'min-height:100vh;display:flex;flex-direction:column;justify-content:space-between;background:var(--light-canvas, #0f172a);',
                },
                  h('div', { style: 'flex:1;display:flex;flex-direction:column;min-height:0;' },
                    h(ChatView, {
                      events: splitEvents,
                      loading: false,
                      showToolCalls: true,
                      messagePinsEnabled: true,
                      sessionState: 'idle',
                      sessionId: 'deck_cd_brain',
                      sessions: [{ name: 'deck_cd_brain', label: 'Brain', activeModel: 'claude-opus-4-6' }],
                      ws,
                      workdir: '/repo',
                      serverId: 'srv-mini',
                      onPreviewFile: () => {},
                      onCloudDocClick: () => {},
                      onRemoteDesktopClick: () => {},
                      onCollabJump: () => {},
                      onQuote: () => {},
                    }),
                    h('div', { class: 'chat-titlebar', style: 'display:flex;align-items:center;gap:6px;padding:4px 8px;flex-wrap:wrap;' },
                      h('div', { class: 'task-pair-status-panel is-collapsed' },
                        h('button', { type: 'button', class: 'task-pair-status-toggle task-pair-status-compact' },
                          h('span', { class: 'task-pair-status-icons' },
                            h('span', { class: 'task-pair-status-icon is-running' }, '▶ 1'),
                            h('span', { class: 'task-pair-status-mobile-label' }, '任务状态')
                          )
                        )
                      )
                    )
                  ),
                  h('div', { class: 'controls-wrapper', style: 'padding:8px;display:flex;flex-direction:column;gap:8px;' },
                    h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;' },
                      h('button', { type: 'button', class: 'shortcut-btn shortcut-btn-auto shortcut-btn-auto-audit shortcut-btn-auto-active' },
                        h('span', { class: 'shortcut-btn-auto-dot', 'aria-hidden': 'true' }),
                        h('span', { class: 'shortcut-btn-auto-label' }, '审计'),
                        h('span', { class: 'shortcut-btn-auto-caret', 'aria-hidden': 'true' }, '▾')
                      ),
                      h('button', { type: 'button', class: 'shortcut-btn shortcut-btn-auto shortcut-btn-auto-supervised shortcut-btn-auto-active' },
                        h('span', { class: 'shortcut-btn-auto-dot', 'aria-hidden': 'true' }),
                        h('span', { class: 'shortcut-btn-auto-label' }, '监督'),
                        h('span', { class: 'shortcut-btn-auto-caret', 'aria-hidden': 'true' }, '▾')
                      )
                    ),
                    h('div', { class: 'composer-upload-list' },
                      h('div', { class: 'composer-upload-row composer-upload-row-connecting' },
                        h('span', { class: 'composer-upload-name' }, 'connecting-shot.png'),
                        h('span', { class: 'composer-upload-transport composer-upload-transport-connecting' },
                          h('span', { class: 'composer-upload-transport-signal' }),
                          'Connecting'
                        ),
                        h('button', { type: 'button', class: 'composer-upload-cancel' }, 'Cancel'),
                        h('div', { class: 'composer-upload-progress-track' }, h('div', { class: 'composer-upload-progress-fill', style: 'width:32%' })),
                        h('span', { class: 'composer-upload-progress-value' }, '32%'),
                        h('div', { class: 'composer-upload-stats' }, h('span', null, '240 KB / 750 KB'))
                      ),
                      h('div', { class: 'composer-upload-row composer-upload-row-direct' },
                        h('span', { class: 'composer-upload-name' }, 'direct-video.mov'),
                        h('span', { class: 'composer-upload-transport composer-upload-transport-direct' },
                          h('span', { class: 'composer-upload-transport-signal' }),
                          'Direct'
                        ),
                        h('button', { type: 'button', class: 'composer-upload-cancel' }, 'Cancel'),
                        h('div', { class: 'composer-upload-progress-track' }, h('div', { class: 'composer-upload-progress-fill', style: 'width:68%' })),
                        h('span', { class: 'composer-upload-progress-value' }, '68%'),
                        h('div', { class: 'composer-upload-stats' }, h('span', null, '12.4 MB/s'))
                      ),
                      h('div', { class: 'composer-upload-row composer-upload-row-relay' },
                        h('span', { class: 'composer-upload-name' }, 'relay-failed.zip'),
                        h('span', { class: 'composer-upload-transport composer-upload-transport-relay' },
                          h('span', { class: 'composer-upload-transport-signal' }),
                          'Relay'
                        ),
                        h('div', { class: 'composer-upload-error-actions' },
                          h('button', { type: 'button', class: 'composer-upload-retry' }, 'Retry'),
                          h('button', { type: 'button', class: 'composer-upload-dismiss' }, 'Dismiss')
                        ),
                        h('div', { class: 'composer-upload-progress-track' }, h('div', { class: 'composer-upload-progress-fill composer-upload-progress-fill-error', style: 'width:45%' })),
                        h('span', { class: 'composer-upload-progress-value' }, '45%'),
                        h('div', { class: 'composer-upload-stats' }, h('span', null, 'Interrupted'))
                      )
                    ),
                    h('div', { class: 'download-transfer-progress', style: 'width:100%' }, h('span', { style: 'width:62%' }))
                  )
                )
              ),
              root
            );
          } else if (sceneId === '07e-chat-nondev-summary') {
            const nonDevEvents = [
              {
                eventId: 'nd-tc1',
                type: 'tool.call',
                ts: nowMs - 180000,
                payload: { tool: 'WebSearch', toolCallId: 'nd-w1', input: { query: 'light mode contrast audit' } },
              },
              {
                eventId: 'nd-tr1',
                type: 'tool.result',
                ts: nowMs - 178500,
                payload: { toolCallId: 'nd-w1', output: '12 results', detail: { durationMs: 1500 } },
              },
              {
                eventId: 'nd-tc2',
                type: 'tool.call',
                ts: nowMs - 175000,
                payload: { tool: 'Grep', toolCallId: 'nd-g2', input: { pattern: 'styles-light', path: 'web/src' } },
              },
              {
                eventId: 'nd-tr2',
                type: 'tool.result',
                ts: nowMs - 173200,
                payload: { toolCallId: 'nd-g2', error: 'Regex timeout', detail: { durationMs: 1800 } },
              },
              {
                eventId: 'nd-a1',
                type: 'assistant.text',
                ts: nowMs - 170000,
                payload: { text: 'Non-developer mode collapsed tool strip shows search/pattern & error state without expanding.' },
              },
            ];
            const scQuickData = {
              data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
              loaded: true,
              recordHistory: () => {},
              refresh: () => {},
              addCommand: () => {},
              addPhrase: () => {},
              removeCommand: () => {},
              removePhrase: () => {},
            };
            render(
              h('div', { style: 'display:flex;flex-direction:column;gap:8px;padding:8px 12px;' },
                h(ChatView, {
                  events: nonDevEvents,
                  loading: false,
                  showToolCalls: false,
                  sessionState: 'idle',
                  sessionId: 'deck_cd_brain',
                  sessions: [{ name: 'deck_cd_brain', label: 'Brain', activeModel: 'claude-opus-4-6' }],
                  ws,
                  workdir: '/repo',
                  serverId: 'srv-mini',
                  onPreviewFile: () => {},
                  onCloudDocClick: () => {},
                  onRemoteDesktopClick: () => {},
                  onCollabJump: () => {},
                }),
                h(UsageFooter, {
                  usage: { inputTokens: 12000, cacheTokens: 2000, contextWindow: 200000 },
                  sessionName: 'deck_cd_brain',
                  agentType: 'claude-code-sdk',
                  sessionState: 'idle',
                }),
                h(SessionControls, {
                  ws,
                  activeSession: {
                    name: 'deck_cd_brain',
                    project: 'imcodes',
                    role: 'brain',
                    agentType: 'claude-code-sdk',
                    state: 'idle',
                    runtimeType: 'transport',
                    projectDir: '/repo',
                  },
                  quickData: scQuickData,
                  sessions: mainSessions,
                  subSessions,
                  serverId: 'srv-mini',
                  onSettings: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '07f-chat-multigrid-expanded') {
            const mkImgs = (n) => Array.from({ length: n }, (_, i) => '#' + (i + 1) + ':(/repo/img-' + (i + 1) + '.png)').join('\\n');
            const gridEvents = [
              {
                eventId: 'mg-u4',
                type: 'user.message',
                ts: nowMs - 150000,
                payload: { text: mkImgs(4), origin: 'user' },
              },
              {
                eventId: 'mg-u6',
                type: 'user.message',
                ts: nowMs - 130000,
                payload: { text: mkImgs(6), origin: 'user' },
              },
              {
                eventId: 'mg-u8',
                type: 'user.message',
                ts: nowMs - 110000,
                payload: { text: mkImgs(8), origin: 'user' },
              },
              {
                eventId: 'mg-u9',
                type: 'user.message',
                ts: nowMs - 90000,
                payload: { text: mkImgs(9), origin: 'user' },
              },
            ];
            render(
              h('div', { style: 'display:flex;flex-direction:column;gap:8px;padding:8px 12px;' },
                h(ChatView, {
                  events: gridEvents,
                  loading: false,
                  showToolCalls: false,
                  sessionState: 'idle',
                  sessionId: 'deck_cd_brain',
                  sessions: [{ name: 'deck_cd_brain', label: 'Brain', activeModel: 'claude-opus-4-6' }],
                  ws,
                  workdir: '/repo',
                  serverId: 'srv-mini',
                  onPreviewFile: () => {},
                  onCloudDocClick: () => {},
                  onRemoteDesktopClick: () => {},
                  onCollabJump: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '07g-mobile-multiline-composer') {
            const bgEvents = [
              {
                eventId: 'ml-u1',
                type: 'user.message',
                ts: nowMs - 140000,
                payload: { text: 'Inspect Light Liquid Glass translucency behind mobile multiline composer and embedded actions.', origin: 'user' },
              },
              {
                eventId: 'ml-a1',
                type: 'assistant.text',
                ts: nowMs - 120000,
                payload: { text: 'Scrolling content beneath controls-wrapper & header refracts softly through frosted glass while maintaining >= 4.5:1 text contrast.' },
              },
            ];
            const mlQuickData = {
              data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
              loaded: true,
              recordHistory: () => {},
              refresh: () => {},
              addCommand: () => {},
              addPhrase: () => {},
              removeCommand: () => {},
              removePhrase: () => {},
            };
            render(
              h('div', {
                class: opts.mobile ? 'layout layout-mobile' : 'layout',
                style: 'min-height:100vh;display:flex;flex-direction:column;justify-content:space-between;',
              },
                opts.mobile
                  ? h('div', { class: 'mobile-server-bar', style: 'display:flex;align-items:center;justify-content:space-between;padding:8px 12px;' },
                      h('button', { type: 'button', class: 'mobile-sidebar-toggle' }, '☰'),
                      h('button', { type: 'button', class: 'mobile-server-btn' },
                        h('span', { class: 'mobile-server-btn-name' }, 'mini'),
                        h('span', { class: 'mobile-server-latency' }, '12ms')
                      ),
                      h('div', { class: 'mobile-server-actions' },
                        h('button', { type: 'button', class: 'view-toggle' }, '终端')
                      )
                    )
                  : null,
                h('div', { class: 'main', style: 'flex:1;display:flex;flex-direction:column;justify-content:flex-end;min-height:0;' },
                  h(ChatView, {
                    events: bgEvents,
                    loading: false,
                    showToolCalls: false,
                    sessionState: 'idle',
                    sessionId: 'deck_cd_brain',
                    sessions: [{ name: 'deck_cd_brain', label: 'Brain', activeModel: 'claude-opus-4-6' }],
                    ws,
                    workdir: '/repo',
                    serverId: 'srv-mini',
                    onPreviewFile: () => {},
                    onCloudDocClick: () => {},
                    onRemoteDesktopClick: () => {},
                    onCollabJump: () => {},
                  }),
                  h(SessionControls, {
                    ws,
                    activeSession: {
                      name: 'deck_cd_brain',
                      project: 'imcodes',
                      role: 'brain',
                      agentType: 'claude-code-sdk',
                      state: 'idle',
                      runtimeType: 'transport',
                      projectDir: '/repo',
                    },
                    quickData: mlQuickData,
                    sessions: mainSessions,
                    subSessions,
                    serverId: 'srv-mini',
                    onSettings: () => {},
                  })
                )
              ),
              root
            );
          } else if (sceneId === '07h-remote-mobile-keyboard-press') {
            function ProductionMouseAndKeyboardStage() {
              const [inputEnabled, setInputEnabled] = useState(true);
              return h('div', { class: 'layout layout-mobile', style: 'min-height:100vh;display:flex;flex-direction:column;justify-content:flex-end;gap:10px;padding:12px;' },
                h('button', {
                  type: 'button',
                  'data-testid': 'toggle-rd-mouse-enabled',
                  'aria-label': 'Toggle remote mouse input',
                  style: 'position:fixed;top:8px;right:8px;opacity:0.01;width:24px;height:24px;',
                  onClick: () => setInputEnabled((v) => !v),
                }),
                h(RemoteDesktopVirtualMouseBar, {
                  inputEnabled,
                  style: 'position:static;transform:none;translate:none;left:auto;right:auto;bottom:auto;width:100%;max-width:340px;margin:0 auto;box-sizing:border-box;',
                  onButtonPointer: () => {},
                  onWheelPointerDown: () => {},
                  onHandlePointerDown: () => {},
                  onPointerMove: () => {},
                  onPointerUp: () => {},
                  onPointerCancel: () => {},
                  onLostPointerCapture: () => {},
                }),
                h(MobileComputerKeyboard, {
                  inputEnabled,
                  targetPlatform: 'darwin',
                  tab: 'keys',
                  voiceAvailable: true,
                  onClose: () => {},
                  onImeText: () => {},
                  onKeyPress: () => {},
                  onVoiceTrigger: () => {},
                })
              );
            }
            render(h(ProductionMouseAndKeyboardStage, null), root);
          } else if (sceneId === '08c-server-icon-rail') {
            render(
              h('div', { style: 'display:flex;align-items:stretch;min-height:480px;padding:12px;gap:12px;' },
                h(ServerIconBar, {
                  servers: [
                    { id: 'srv-mini', name: 'mini', status: 'online', lastHeartbeatAt: nowMs, daemonVersion: '0.1.56' },
                    { id: 'srv-211', name: '211', status: 'offline', lastHeartbeatAt: nowMs - 3600000, daemonVersion: '0.1.55' },
                    { id: 'srv-lab', name: 'lab', status: 'online', lastHeartbeatAt: nowMs, isSharedIn: true, daemonVersion: '0.1.56' },
                  ],
                  activeServerId: 'srv-mini',
                  onSelectServer: () => {},
                  workspaceAggregateActive: false,
                  workspaceAggregateCount: 3,
                  onSelectWorkspaceAggregate: () => {},
                  onToggleSidebar: () => {},
                  onDownloads: () => {},
                  onSettings: () => {},
                  onHome: () => {},
                  isAdmin: true,
                  onAdmin: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '17-modals-new-session-install') {
            render(
              h(NewSessionDialog, {
                ws,
                serverId: 'srv-mini',
                onClose: () => {},
                onSessionStarted: () => {},
                isProviderConnected: () => true,
              }),
              root
            );
          } else if (sceneId === '11-modals-downloads') {
            render(
              h(ClientDownloadsModal, { open: true, onClose: () => {} }),
              root
            );
          } else if (sceneId === '12-modals-ask') {
            render(
              h(AskQuestionDialog, {
                pending: {
                  sessionName: 'deck_cd_brain',
                  toolUseId: 'ask-1',
                  questions: [{
                    header: 'Theme Audit',
                    question: 'Confirm light/dark theme convergence?',
                    options: [
                      { label: 'Approve & proceed (Recommended)', description: 'Both themes meet contrast target.' },
                      { label: 'Inspect details', description: 'Review screenshots manually first.' },
                    ],
                  }],
                },
                onSubmit: () => {},
                onDismiss: () => {},
              }),
              root
            );
          } else if (sceneId === '08-subsession-daemon-settings') {
            render(
              h('div', { style: 'display:flex;flex-direction:column;gap:14px;padding:12px;' },
                h('div', { class: 'session-header', style: 'display:flex;align-items:center;gap:8px;position:relative;z-index:20;' },
                  h('div', { class: 'mobile-server-switcher-wrap' },
                    h('button', { type: 'button', class: 'btn btn-secondary', style: 'min-height:32px;' }, 'mini ▾'),
                    h(MobileServerMenu, { footer: h('span', null, 'zh-CN') },
                      h('button', { class: 'mobile-server-menu-item active' }, 'mini (macOS)'),
                      h('button', { class: 'mobile-server-menu-item' }, '211 (Offline)'),
                      h(MobileSharedEntriesMenu, {
                        entries: [
                          { id: 'sh-invite-1', serverId: 'srv-remote', serverName: 'shared-lab', target: { kind: 'main', sessionName: 'deck_lab_brain' }, targetLabel: 'Lab Brain', role: 'participant', status: 'active' },
                        ],
                        groupServers: [
                          { id: 'srv-remote', name: 'shared-lab', isOwner: false, blockMyPrivateDevices: false },
                        ],
                        onOpen: () => {},
                        onRefresh: () => {},
                        onTogglePrivateDeviceBlock: () => {},
                      })
                    )
                  )
                ),
                h(SubSessionBar, {
                  subSessions,
                  openIds: new Set(['deck_sub_4y0g3g5t']),
                  maximizedIds: new Set(),
                  desktopLayoutCapable: !opts.mobile,
                  onOpen: () => {},
                  onFocus: () => {},
                  onClose: () => {},
                  onRestart: () => {},
                  ws,
                  connected: true,
                  onDiff: () => () => {},
                  onHistory: () => {},
                  serverId: 'srv-mini',
                  daemonBadgeState: 'online',
                })
              ),
              root
            );
          } else if (sceneId === '08b-daemon-stats-modal') {
            render(
              h('div', { style: 'display:flex;flex-direction:column;gap:14px;padding:12px;' },
                h(SubSessionBar, {
                  subSessions,
                  openIds: new Set(['deck_sub_4y0g3g5t']),
                  maximizedIds: new Set(),
                  desktopLayoutCapable: !opts.mobile,
                  onOpen: () => {},
                  onFocus: () => {},
                  onClose: () => {},
                  onRestart: () => {},
                  ws,
                  connected: true,
                  onDiff: () => () => {},
                  onHistory: () => {},
                  serverId: 'srv-mini',
                  daemonBadgeState: 'online',
                })
              ),
              root
            );
            requestAnimationFrame(() => {
              setTimeout(() => {
                ws.emit({
                  type: 'daemon.stats',
                  daemonVersion: '0.1.56',
                  cpu: 18.4,
                  memUsed: 4200 * 1024 * 1024,
                  memTotal: 16384 * 1024 * 1024,
                  load1: 1.12,
                  load5: 0.98,
                  load15: 0.85,
                  uptime: 172800,
                  disks: [
                    { mount: '/Users', usedBytes: 142 * 1024 ** 3, totalBytes: 512 * 1024 ** 3, usedPercent: 27.7 },
                    { mount: '/Volumes/Data', usedBytes: 860 * 1024 ** 3, totalBytes: 1024 * 1024 ** 3, usedPercent: 84.0 },
                  ],
                  directConnectivity: {
                    availability: 'ready',
                    capabilities: ['ice', 'quic'],
                  },
                });
              }, 30);
            });
          } else if (sceneId === '09-peer-skills-supervision') {
            const scQuickData = {
              data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
              loaded: true,
              recordHistory: () => {},
              refresh: () => {},
              addCommand: () => {},
              addPhrase: () => {},
              removeCommand: () => {},
              removePhrase: () => {},
            };
            render(
              h('div', { style: 'display:flex;flex-direction:column;gap:14px;padding:210px 12px 16px;max-width:100%;box-sizing:border-box;' },
                h(SessionControls, {
                  ws,
                  activeSession: {
                    name: 'deck_cd_brain',
                    project: 'imcodes',
                    role: 'brain',
                    agentType: 'claude-code-sdk',
                    state: 'idle',
                    runtimeType: 'transport',
                    projectDir: '/repo',
                    transportConfig: supervisedAuditTransportConfig,
                  },
                  quickData: scQuickData,
                  sessions: mainSessions,
                  subSessions,
                  serverId: 'srv-mini',
                  onSettings: () => {},
                }),
                h(PeerAuditAuditorChooser, {
                  api: {
                    state: {
                      kind: 'chooser',
                      reason: 'no_candidate',
                      candidates: {
                        revision: 'rev-1',
                        candidates: [{
                          sessionName: 'deck_sub_35014e02',
                          sessionInstanceId: 'inst-1',
                          runtimeEpoch: 'ep-1',
                          label: 'Cx4',
                          normalizedModelId: 'gpt-5.4',
                          providerFamily: 'openai',
                          eligible: true,
                        }],
                      },
                    },
                    start: () => {},
                    confirmConsent: () => {},
                    cancelConsent: () => {},
                    selectCandidate: () => {},
                    cancelChooser: () => {},
                    acknowledgeResult: () => {},
                    cancelPending: () => {},
                  },
                  onClose: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '09f-sidebar-pinned') {
            const pinnedCtx = {
              serverId: 'srv-mini',
              ws,
              t: (k, d) => d || k,
              sessions: mainSessions,
              subSessions,
              activeSession: 'deck_cd_brain',
              onSelectSession: () => {},
              onSelectSubSession: () => {},
            };
            const treeAndPinned = [
              h(SessionTree, {
                serverId: 'srv-mini',
                sessions: mainSessions,
                subSessions,
                activeSession: 'deck_cd_brain',
                unreadCounts: new Map([['deck_sub_4y0g3g5t', 2]]),
                proUnlocked: Boolean(opts.pro),
                nativeProSupported: true,
                onOpenPro: () => {},
                onSelectSession: () => {},
                onSelectSubSession: () => {},
              }),
              h('div', { style: 'padding:4px 10px;' }, h(R2RelayToggle, null)),
              h(SidebarPinnedPanel, {
                panel: { id: 'pin-sub-1', type: 'subsession', props: { sessionName: 'deck_sub_4y0g3g5t', label: 'Ag4' } },
                height: 150,
                onUnpin: () => {},
                onResize: () => {},
                ctx: pinnedCtx,
              }),
            ];
            if (opts.mobile) {
              render(
                h('div', { class: 'mobile-sidebar-overlay open', style: 'position:relative;min-height:620px;display:flex;background:transparent;' },
                  h('div', { class: 'mobile-sidebar-panel', style: 'position:relative;width:min(340px,100%);height:auto;max-height:600px;transform:none;visibility:visible;' },
                    h('div', { class: 'mobile-sidebar-header' },
                      h('div', { class: 'mobile-sidebar-brand-group' },
                        h('span', { style: 'font-weight:700;font-size:14px;' }, 'IM.codes')
                      )
                    ),
                    ...treeAndPinned
                  )
                ),
                root
              );
            } else {
              render(
                h('div', { style: 'display:flex;padding:12px;gap:14px;' },
                  h(Sidebar, { collapsed: false, serverId: 'srv-mini', pinnedPanels: [] }, ...treeAndPinned)
                ),
                root
              );
            }
          } else if (sceneId === '09i-agent-skills') {
            render(
              h('div', { style: 'padding:12px;max-width:100%;box-sizing:border-box;' },
                h(AgentSkillsPanel, { serverId: 'srv-mini' })
              ),
              root
            );
          } else if (sceneId === '09b-cron-manager') {
            render(
              h('div', { style: 'padding:12px;max-width:100%;box-sizing:border-box;min-height:420px;display:flex;flex-direction:column;' },
                h(CronManager, {
                  serverId: 'srv-mini',
                  projectName: 'imcodes',
                  sessions: mainSessions,
                  subSessions,
                  activeSession: 'deck_cd_brain',
                  onBack: () => {},
                  ws,
                })
              ),
              root
            );
          } else if (sceneId === '09g-discussions-p2p') {
            render(
              h('div', { style: 'display:flex;flex-direction:column;gap:10px;padding:10px;max-width:100%;box-sizing:border-box;overflow-x:hidden;' },
                h(P2pProgressCard, {
                  discussion: mixedDiscussion,
                  mobile: Boolean(opts.mobile),
                  onClick: () => {},
                }),
                h('div', { style: 'min-height:220px;display:flex;flex-direction:column;min-width:0;max-width:100%;' },
                  h(DiscussionsPage, {
                    ws,
                    initialSelectedId: 'disc-1',
                    initialTab: 'team',
                    serverId: 'srv-mini',
                    liveDiscussions: [mixedDiscussion],
                  })
                ),
                h(P2pComboManager, { customCombos: ['Ag4+Cx4'], onCustomCombosChange: () => {}, compact: Boolean(opts.mobile) })
              ),
              root
            );
          } else if (sceneId === '09h-usage-page') {
            render(
              h('div', { style: 'width:100%;max-width:100%;box-sizing:border-box;min-height:560px;display:flex;flex-direction:column;' },
                h(UsageSummaryPage, { onBack: () => {} })
              ),
              root
            );
          } else if (sceneId === '09c-shared-context-memory' || sceneId === '09d-shared-context-mcp') {
            render(
              h('div', { style: 'min-height:640px;display:flex;flex-direction:column;' },
                h(SharedContextManagementPanel, {
                  serverId: 'srv-mini',
                  ws,
                  activeProjectDir: '/repo',
                  memoryProjectCandidates: [{ id: 'proj:imcodes', projectDir: '/repo', displayName: 'imcodes', status: 'resolved', canonicalRepoId: 'github.com/im4codes/imcodes' }],
                })
              ),
              root
            );
          } else if (sceneId === '09e-team-management') {
            render(
              h('div', { style: 'padding:12px;display:flex;flex-direction:column;gap:12px;' },
                h(TeamManagementPanel, {
                  machines: [
                    { serverId: 'srv-mini', nodeId: '2519154400', refName: 'mini', displayName: 'mini (macOS)', online: true, execEnabled: true, os: 'darwin', edition: 'pro', version: '0.1.56', groupId: 'grp-prod', groupName: 'Prod', capabilities: [] },
                  ],
                  onMachinesChanged: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '13-modals-doc-share') {
            render(
              h(DocShareDialog, { serverId: 'srv-mini', targetPath: '/repo/README.md', targetKind: 'file', onClose: () => {} }),
              root
            );
          } else if (sceneId === '14-modals-session-settings') {
            render(
              h(SessionSettingsDialog, {
                serverId: 'srv-mini',
                sessionName: 'deck_cd_brain',
                label: 'Brain',
                description: 'Coordinator',
                cwd: '/repo',
                type: 'claude-code-sdk',
                surface: 'supervision',
                canControlAutomaticSupervision: true,
                onAddPoolSession: () => {},
                peerAuditSessions: subSessions.map((s) => ({
                  sessionName: s.sessionName,
                  label: s.label,
                  type: s.type,
                  parentSession: s.parentSession,
                  activeModel: s.activeModel,
                  state: s.state,
                })),
                onClose: () => {},
                onSaved: () => {},
              }),
              root
            );
          } else if (sceneId === '15-modals-voice-overlay') {
            render(
              h(VoiceOverlay, { open: true, onClose: () => {}, onSend: () => {}, autoStartListening: false, sessionLabel: 'Brain' }),
              root
            );
          } else if (sceneId === '15b-voice-hold-hud') {
            const scQuickData = {
              data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
              loaded: true,
              recordHistory: () => {},
              refresh: () => {},
              addCommand: () => {},
              addPhrase: () => {},
              removeCommand: () => {},
              removePhrase: () => {},
            };
            const hudBgEvents = [
              {
                eventId: 'hud-u1',
                type: 'user.message',
                ts: nowMs - 140000,
                payload: { text: 'Underlying chat message that should softly blur behind VoiceHoldHud in Light Mode.', origin: 'user' },
              },
              {
                eventId: 'hud-a1',
                type: 'assistant.text',
                ts: nowMs - 120000,
                payload: { text: 'Aurora glow spans 72% height with smooth soft-focus backdrop and zero hard edges across send, cancel, and edit zones.' },
              },
            ];
            render(
              h('div', {
                class: opts.mobile ? 'layout layout-mobile' : 'layout',
                style: 'height:100vh;max-height:100vh;display:flex;flex-direction:column;justify-content:flex-end;gap:12px;padding:12px;box-sizing:border-box;overflow:hidden;',
              },
                h('div', { style: 'flex:1;min-height:0;display:flex;flex-direction:column;justify-content:flex-end;overflow:hidden;' },
                  h(ChatView, {
                    events: hudBgEvents,
                    loading: false,
                    showToolCalls: false,
                    sessionState: 'idle',
                    sessionId: 'deck_cd_brain',
                    sessions: [{ name: 'deck_cd_brain', label: 'Brain', activeModel: 'claude-opus-4-6' }],
                    ws,
                    workdir: '/repo',
                    serverId: 'srv-mini',
                    onPreviewFile: () => {},
                    onCloudDocClick: () => {},
                    onRemoteDesktopClick: () => {},
                    onCollabJump: () => {},
                  })
                ),
                h(SessionControls, {
                  ws,
                  activeSession: {
                    name: 'deck_cd_brain',
                    project: 'imcodes',
                    role: 'brain',
                    agentType: 'claude-code-sdk',
                    state: 'idle',
                    runtimeType: 'transport',
                    projectDir: '/repo',
                  },
                  quickData: scQuickData,
                  sessions: mainSessions,
                  subSessions,
                  serverId: 'srv-mini',
                  onSettings: () => {},
                })
              ),
              root
            );
          } else if (sceneId === '10-dark-stages-preserved') {
            root.innerHTML = \`
              <div style="padding:12px;display:flex;flex-direction:column;gap:12px;--sat:24px;">
                <div class="remote-desktop-workspace-tabbar" style="position:static;border-radius:10px;padding:6px 10px;display:flex;gap:8px;align-items:center;">
                  <div class="remote-desktop-workspace-host-tab is-active" style="padding:4px 10px;display:inline-flex;align-items:center;gap:6px;">
                    <button type="button" class="remote-desktop-workspace-tab" aria-selected="true">mini (macOS)</button>
                    <button type="button" class="remote-desktop-workspace-tab-close">×</button>
                  </div>
                  <div class="remote-desktop-workspace-host-tab" style="padding:4px 10px;display:inline-flex;align-items:center;">
                    <button type="button" class="remote-desktop-workspace-tab">win-tv</button>
                  </div>
                  <button type="button" class="remote-desktop-workspace-add">+</button>
                </div>
                <div class="floating-panel \${opts.mobile ? 'is-mobile' : ''} remote-desktop-floating-shell" style="position:static;inset:auto;width:100%;height:auto;max-height:none;border-radius:14px;overflow:hidden;display:flex;flex-direction:column;">
                  <div class="floating-panel-safe-area" style="height:24px;flex-shrink:0;background:var(--chrome-panel, #12161c);"></div>
                  <div class="floating-panel-content" style="display:flex;flex-direction:column;">
                    <div class="remote-desktop-panel is-direct" style="position:static;display:flex;flex-direction:column;min-height:0;">
                      <div class="remote-desktop-header" style="padding:8px 12px;display:flex;justify-content:space-between;align-items:center;gap:8px;">
                        <div>
                          <strong class="remote-desktop-diagnostic-machine">win-tv</strong>
                          <span>Direct Video</span>
                        </div>
                        <button type="button">Reconnect</button>
                      </div>
                      <div class="remote-desktop-toolbar-shell is-toolbar-expanded" style="position:static;">
                        <div class="remote-desktop-toolbar" style="padding:6px 10px;gap:8px;flex-wrap:wrap;height:auto;">
                          <div class="remote-desktop-display-tabs">
                            <button type="button" aria-selected="true">Screen 1</button>
                            <button type="button" aria-selected="false">Screen 2</button>
                          </div>
                          <div class="remote-desktop-mode-switch">
                            <button type="button" aria-pressed="false">Watch</button>
                            <button type="button" aria-pressed="true">Control</button>
                          </div>
                          <button type="button" class="remote-desktop-unlock-trigger">Unlock</button>
                          <button type="button" class="remote-desktop-files-trigger" aria-pressed="true">Files</button>
                          <button type="button" disabled>Disabled</button>
                        </div>
                      </div>
                      <div class="remote-desktop-stage is-controlling" style="position:static;min-height:120px;padding:12px;display:flex;flex-direction:column;gap:8px;align-items:center;justify-content:center;">
                        <video style="width:120px;height:40px;display:block;"></video>
                        <div class="remote-desktop-stage-placeholder" style="position:static;padding:8px;">
                          <div>Desktop Stream</div>
                          <button type="button">Connect</button>
                        </div>
                        <div class="remote-desktop-connection-progress" style="position:static;padding:8px 12px;">
                          <strong>Connecting...</strong>
                        </div>
                      </div>
                      <div class="remote-desktop-footer" style="position:static;padding:6px 10px;display:flex;justify-content:space-between;align-items:center;">
                        <div class="remote-desktop-diagnostics"><span>Direct</span><span>60 FPS</span><span>3840x2160</span></div>
                        <button type="button" class="remote-desktop-nerd-toggle" aria-expanded="true">Stats</button>
                      </div>
                    </div>
                  </div>
                </div>
                <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-start;">
                  <div class="remote-desktop-quality-popover" style="position:static;padding:10px;">
                    <div class="remote-desktop-quality-popover-title">Quality</div>
                    <button type="button" class="remote-desktop-quality-mode" aria-checked="true">Balanced</button>
                    <button type="button" class="remote-desktop-quality-mode" aria-checked="false">Crisp</button>
                  </div>
                  <div class="remote-desktop-resolution-menu" style="position:static;padding:10px;">
                    <strong>Resolution</strong>
                    <button type="button" aria-checked="true"><span>4K</span><small>3840×2160</small></button>
                    <button type="button" aria-checked="false"><span>1080p</span><small>1920×1080</small></button>
                    <button type="button" aria-checked="true" disabled><span>4K Watch</span><small>3840×2160</small></button>
                    <button type="button" aria-checked="false" disabled><span>8K</span><small>7680×4320</small></button>
                  </div>
                </div>
                <div class="remote-desktop-file-drawer \${opts.mobile ? 'is-mobile' : ''}" style="position:static;inset:auto;max-height:none;padding:10px;border-radius:12px;display:flex;flex-direction:column;gap:8px;">
                  <div class="remote-desktop-file-drawer-head">
                    <div class="remote-desktop-file-drawer-copy"><strong>File Transfer</strong><span>Ready</span></div>
                    <button type="button" class="remote-desktop-file-control">×</button>
                  </div>
                  \${opts.mobile ? \`
                    <div class="remote-desktop-mobile-action-bar">
                      <button type="button" class="remote-desktop-mobile-action-btn is-primary"><span class="remote-desktop-mobile-action-label">Send (1)</span></button>
                      <button type="button" class="remote-desktop-mobile-action-btn is-download" disabled><span class="remote-desktop-mobile-action-label">Download selected</span></button>
                    </div>
                  \` : \`
                    <div class="remote-desktop-file-explorer" style="min-height:auto;">
                      <div class="remote-desktop-file-pane">
                        <div class="remote-desktop-local-file-row"><span>screenshot.png</span><small>128 KB</small><button type="button">Remove</button></div>
                      </div>
                      <div class="remote-desktop-file-direction-actions">
                        <button type="button" disabled><strong>Send to Remote</strong><small>Select local files</small></button>
                        <button type="button" disabled><strong>Fetch to Local</strong><small>Select remote file</small></button>
                      </div>
                    </div>
                  \`}
                  <div class="remote-desktop-file-drop" style="padding:10px;min-height:48px;">
                    <span>Drop files to upload</span>
                  </div>
                  <div class="remote-desktop-remote-browser" style="margin-top:8px;">
                    <div class="fb-panel" style="min-height:auto;padding:8px;">
                      <div class="fb-nav-stack" style="padding:6px;display:flex;gap:6px;">
                        <button type="button" class="fb-quick-access-btn">Desktop</button>
                        <button type="button" class="fb-nav-btn" disabled>Up</button>
                      </div>
                      <div class="fb-macos-fda-prompt" style="margin-top:6px;padding:6px;display:flex;justify-content:space-between;align-items:center;">
                        <span class="fb-macos-fda-prompt-text">Full Disk Access</span>
                        <button type="button" class="fb-macos-fda-prompt-btn">Grant</button>
                      </div>
                    </div>
                  </div>
                  <div class="remote-desktop-transfer-queue" style="margin-top:8px;padding:8px;">
                    <div class="remote-desktop-transfer-row" style="display:flex;gap:8px;align-items:center;">
                      <span class="remote-desktop-transfer-direction">Upload</span>
                      <span class="remote-desktop-transfer-paths">report.pdf</span>
                    </div>
                  </div>
                </div>
                <div class="remote-desktop-wall" style="position:static;padding:8px;border-radius:10px;">
                  <div class="remote-desktop-wall-tile" style="position:relative;padding:32px 8px 8px;min-height:96px;">
                    <div class="remote-desktop-wall-tile-title"><span>Wall Host</span></div>
                    <div class="remote-desktop-wall-state" style="position:static;padding:8px;">
                      <span class="remote-desktop-wall-state-copy">Reconnecting</span>
                      <button type="button" class="remote-desktop-wall-tile-retry">Retry</button>
                    </div>
                  </div>
                </div>
                <div class="xterm" style="padding:12px;background:#090d14;color:#e2e8f0;border-radius:10px;font-family:monospace;">
                  <div>$ npm run test:web</div>
                  <div>PASS web/test/styles-contract.test.ts</div>
                </div>
              </div>
            \`;
          }
        },
      };
    `;

    const bundleResult = await build({
      stdin: {
        contents: entrySource,
        resolveDir: webRoot,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'IMThemesBundle',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      alias: {
        '@shared': sharedDir,
        'react': resolve(webRoot, 'node_modules/preact/compat'),
        'react-dom': resolve(webRoot, 'node_modules/preact/compat'),
      },
      plugins: [{
        name: 'stub-browser-test-runtime',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, () => ({ path: 'stub.css', namespace: 'css-stub' }));
          b.onLoad({ filter: /.*/, namespace: 'css-stub' }, () => ({ contents: '', loader: 'js' }));
          b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'i18n', namespace: 'i18n-stub' }));
          b.onLoad({ filter: /.*/, namespace: 'i18n-stub' }, () => ({
            contents: `
              const tr = ${JSON.stringify(zhJson)};
              function lookup(key, opts) {
                const parts = String(key).split('.');
                let cur = tr;
                for (const p of parts) cur = cur && typeof cur === 'object' ? cur[p] : undefined;
                if (typeof cur === 'string') {
                  if (opts && typeof opts === 'object') {
                    return cur.replace(/\\{\\{(\\w+)\\}\\}/g, (_, k) => (opts[k] !== undefined ? String(opts[k]) : ''));
                  }
                  return cur;
                }
                return (typeof opts === 'string' ? opts : (opts && opts.defaultValue)) || String(key);
              }
              export const useTranslation = () => ({ t: lookup, i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN', changeLanguage: async () => {} } });
              export const Trans = ({ i18nKey, children }) => children || lookup(i18nKey || '');
              export default { useTranslation, Trans };
            `,
            loader: 'js',
          }));
          b.onResolve({ filter: /^(@capacitor|@capgo|@imcodes\/streaming-speech|@xterm)/ }, (args) => ({ path: args.path, namespace: 'cap-stub' }));
          b.onLoad({ filter: /.*/, namespace: 'cap-stub' }, () => ({
            contents: `
              const noopProxy = new Proxy({}, { get: () => async () => ({}) });
              export const Capacitor = { isNativePlatform: () => false, getPlatform: () => 'web' };
              export const registerPlugin = () => noopProxy;
              export const KeepAwake = { keepAwake: async () => {}, allowSleep: async () => {} };
              export const App = { addListener: () => ({ remove: () => {} }) };
              export const SpeechRecognition = noopProxy;
              export const Browser = { open: async () => {} };
              export const Clipboard = { write: async () => {} };
              export const Preferences = { get: async () => ({ value: null }), set: async () => {} };
              export const SplashScreen = { hide: async () => {} };
              export const StatusBar = { setStyle: async () => {}, setBackgroundColor: async () => {} };
              export const Terminal = class { open(){} dispose(){} loadAddon(){} writeln(){} onData(){return{dispose(){}}} resize(){} focus(){} clear(){} };
              export const FitAddon = class { fit(){} };
              export const WebLinksAddon = class {};
              export default {};
            `,
            loader: 'js',
          }));
        },
      },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });

    const bundleJs = bundleResult.outputFiles[0].text;
    const componentCss = `${daemonRdCss}\n${rdAccessCss}\n${rdWorkspaceCss}`;
    // Exact production load order matching web/src/main.tsx:31-34
    const hostHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style id="imcodes-core-css">${stylesCss}</style><style id="imcodes-light-css">${lightCss}</style><style id="imcodes-brief-css">${briefCss}</style><style id="imcodes-component-css">${componentCss}</style></head><body style="margin:0;"><div id="app-layout" class="layout" style="height:auto;min-height:100vh;"><div id="scene-root" style="flex:1;min-width:0;min-height:100vh;display:flex;flex-direction:column;"></div></div><script>${bundleJs}</script></body></html>`;

    const browser = await chromium.launch({ executablePath, headless: true });
    const auditShotDir = mkdtempSync(join(tmpdir(), 'imcodes-light-audit-'));
    const screenshotIndex: Array<{ scene: string; mode: string; pro: boolean; path: string }> = [];

    const sceneConfigs: Array<{ id: string; proVariants: boolean[]; isDarkStageOnly?: boolean }> = [
      { id: '01-dashboard-servers', proVariants: [false, true] },
      { id: '02-settings-downloads', proVariants: [false, true] },
      { id: '02b-settings-voice-profile', proVariants: [false, true] },
      { id: '02c-settings-security-devices', proVariants: [false, true] },
      { id: '03-repo-workspace', proVariants: [false, true] },
      { id: '04-controlled-nodes-menu', proVariants: [false, true] },
      { id: '05-global-task-mode', proVariants: [false, true] },
      { id: '05b-global-task-brief-hud', proVariants: [false, true] },
      { id: '05c-supervision-console', proVariants: [false, true] },
      { id: '06a-cloud-docs', proVariants: [false, true] },
      { id: '06b-file-browser-diff', proVariants: [false, true] },
      { id: '06c-file-editor', proVariants: [false, true] },
      { id: '07-chat-cards-ask', proVariants: [false, true] },
      { id: '07b-chat-cards-folds', proVariants: [false, true] },
      { id: '07d-chat-cards-folds-status', proVariants: [false, true] },
      { id: '07c-chat-cards-collab-brief', proVariants: [false, true] },
      { id: '07e-chat-nondev-summary', proVariants: [false, true] },
      { id: '07f-chat-multigrid-expanded', proVariants: [false, true] },
      { id: '07g-mobile-multiline-composer', proVariants: [false, true] },
      { id: '07h-remote-mobile-keyboard-press', proVariants: [false, true] },
      { id: '07i-chat-split-and-upload-progress', proVariants: [false, true] },
      { id: '08-subsession-daemon-settings', proVariants: [false, true] },
      { id: '08b-daemon-stats-modal', proVariants: [false, true] },
      { id: '08c-server-icon-rail', proVariants: [false, true] },
      { id: '09-peer-skills-supervision', proVariants: [false, true] },
      { id: '09f-sidebar-pinned', proVariants: [false, true] },
      { id: '09i-agent-skills', proVariants: [false, true] },
      { id: '09b-cron-manager', proVariants: [false, true] },
      { id: '09g-discussions-p2p', proVariants: [false, true] },
      { id: '09h-usage-page', proVariants: [false, true] },
      { id: '09c-shared-context-memory', proVariants: [false, true] },
      { id: '09d-shared-context-mcp', proVariants: [false, true] },
      { id: '09e-team-management', proVariants: [false, true] },
      { id: '10-dark-stages-preserved', proVariants: [false, true], isDarkStageOnly: true },
      { id: '11-modals-downloads', proVariants: [false, true] },
      { id: '12-modals-ask', proVariants: [false, true] },
      { id: '13-modals-doc-share', proVariants: [false, true] },
      { id: '14-modals-session-settings', proVariants: [false, true] },
      { id: '15-modals-voice-overlay', proVariants: [false, true] },
      { id: '15b-voice-hold-hud', proVariants: [false, true] },
      { id: '16-modals-file-browser', proVariants: [false, true] },
      { id: '17-modals-new-session-install', proVariants: [false, true] },
    ];
    for (const sc of sceneConfigs) {
      expect(sc.proVariants, `Scene ${sc.id} must cover both Regular (false) and Pro (true)`).toEqual([false, true]);
    }

    const supervisorDefaultsPayload = {
      defaults: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [
            { capabilityId: 'cap:claude-code-sdk:claude-sonnet-4-6', agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-sonnet-4-6', role: 'executor' },
          ],
        },
        economyTaskPool: {
          configs: [
            { capabilityId: 'cap:codex-sdk:gpt-5.4', agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.4', role: 'executor' },
          ],
        },
      },
      accountDefaults: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [
            { capabilityId: 'cap:claude-code-sdk:claude-sonnet-4-6', agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-sonnet-4-6', role: 'executor' },
          ],
        },
        economyTaskPool: { configs: [] },
      },
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    };

    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const prefOverrides = new Map<string, unknown>();
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
        Object.defineProperty(navigator, 'permissions', {
          configurable: true,
          value: {
            query: async () => ({
              state: 'granted',
              onchange: null,
              addEventListener() {},
              removeEventListener() {},
            }),
          },
        });
        class FakeSpeechRecognition {
          continuous = true;
          interimResults = true;
          lang = 'zh-CN';
          onstart: (() => void) | null = null;
          onaudiostart: (() => void) | null = null;
          onresult: ((ev: unknown) => void) | null = null;
          onerror: ((ev: unknown) => void) | null = null;
          onend: (() => void) | null = null;
          _timer: ReturnType<typeof setInterval> | null = null;
          start() {
            const emit = () => {
              const item = Object.assign([{ transcript: 'Verify press-and-hold speech overlay contrast across Light & Dark themes.' }], { isFinal: false });
              const results = Object.assign([item], { length: 1 });
              this.onresult?.({ resultIndex: 0, results });
            };
            setTimeout(() => {
              this.onstart?.();
              this.onaudiostart?.();
              emit();
              this._timer = setInterval(emit, 300);
            }, 15);
          }
          stop() {
            if (this._timer) {
              clearInterval(this._timer);
              this._timer = null;
            }
            setTimeout(() => {
              this.onend?.();
            }, 10);
          }
          abort() {
            if (this._timer) {
              clearInterval(this._timer);
              this._timer = null;
            }
          }
        }
        (window as unknown as Record<string, unknown>).SpeechRecognition = FakeSpeechRecognition;
        (window as unknown as Record<string, unknown>).webkitSpeechRecognition = FakeSpeechRecognition;
      });
      await context.route('https://imcodes.test/**', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/' || url.pathname === '/index.html') {
          await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: hostHtml });
          return;
        }
        if (url.pathname === '/api/missing-image-404.png') {
          await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
          return;
        }
        if (url.pathname.startsWith('/api/machines')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              machines: [
                { serverId: 'srv-mini', nodeId: '2519154400', refName: 'mini', displayName: 'mini (macOS)', online: true, execEnabled: true, os: 'darwin', edition: 'pro', version: '0.1.56', groupId: 'grp-prod', groupName: 'Prod', capabilities: [] },
                { serverId: 'srv-win', nodeId: '7454097385', refName: 'office-win', displayName: 'office-win (disabled)', online: true, execEnabled: false, os: 'windows', edition: 'enterprise', version: '0.1.55', outdated: true, groupId: 'grp-prod', groupName: 'Prod', capabilities: [] },
              ],
            }),
          });
          return;
        }
        if (url.pathname.includes('/supervision/execution-pool-catalog')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              sessions: [
                { sessionName: 'deck_sub_4y0g3g5t', parentSession: 'deck_cd_brain', type: 'claude-code-sdk', runtimeType: 'transport', label: 'Ag4', activeModel: 'claude-sonnet-4-6', providerId: 'anthropic', ccPresetId: null, capabilityId: 'cap:claude-code-sdk:claude-sonnet-4-6', ownerCatalog: true },
                { sessionName: 'deck_sub_35014e02', parentSession: 'deck_cd_brain', type: 'codex-sdk', runtimeType: 'transport', label: 'Cx4', activeModel: 'gpt-5.4', providerId: 'openai', ccPresetId: null, capabilityId: 'cap:codex-sdk:gpt-5.4', ownerCatalog: true },
              ],
            }),
          });
          return;
        }
        if (url.pathname.includes('/supervision/defaults')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(supervisorDefaultsPayload),
          });
          return;
        }
        if (url.pathname.startsWith('/api/token-usage/summary') || url.pathname.startsWith('/api/usage-summary')) {
          const row = {
            factCount: 2,
            inputTokens: 24000,
            outputTokens: 8200,
            cacheTokens: 1600,
            totalTokens: 33800,
            costUsdMicros: 780000,
            metadataCompleteness: 'complete',
            costCompleteness: 'complete',
          };
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              accountTotal: row,
              byDate: [{ date: '2026-12-16', ...row }],
              byServer: [{ serverId: 'srv-mini', serverName: 'mini', ...row }],
              byProviderModel: [{ provider: 'anthropic', model: 'claude-sonnet-4', ...row }],
              byMainSession: [{ sessionName: 'deck_cd_brain', ...row }],
              bySubSession: [],
              byParentSession: [],
              bySessionModelDate: [],
              meta: { from: null, to: null, generatedAtMs: Date.now(), filters: {}, primaryBucket: 'accountTotal', partialBuckets: [], appliedLimits: {} },
            }),
          });
          return;
        }
        if (url.pathname.startsWith('/api/supervision') || url.pathname.startsWith('/api/global-tasks')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              tasks: [{
                taskId: 'tsk_79a8f086de',
                serverId: 'srv-mini',
                serverName: 'mini',
                sessionName: 'deck_cd_brain',
                projectName: 'imcodes',
                title: 'Light-Mode High-Craft Overhaul',
                status: 'in_audit',
                round: 2,
                reworkCount: 1,
                p0Count: 0,
                updatedAt: Date.now() - 25000,
                brief: '- [x][ ] Check all scenes\\n- [x][x] Keep dark canvas untouched',
                executorSessionName: 'deck_sub_4y0g3g5t',
                auditorSessionName: 'deck_sub_35014e02',
              }],
              overview: { summary: 'All contrast suites active.', generatedAt: Date.now() },
              items: [],
            }),
          });
          return;
        }
        if (url.pathname.includes('/tasks/') && url.pathname.endsWith('/brief')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              taskId: 'tsk_79a8f086de',
              brief: '### Goal\\n- [x][ ] Audit contrast ratios across panels\\n- [x][x] Preserve dark remote desktop stages',
              briefRevision: 'rev-2',
              checklist: { total: 2, implemented: 2, audited: 1 },
              lastAudit: { verb: 'REWORK', round: 1, blocking: ['P0'] },
            }),
          });
          return;
        }
        if (url.pathname.startsWith('/api/shared-context/runtime-config') || url.pathname.includes('/shared-context/runtime-config')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              snapshot: {
                persisted: {
                  modelSelectionMode: 'manual',
                  primaryContextBackend: 'claude-code-sdk',
                  primaryContextModel: 'claude-sonnet-4-6',
                  backupContextBackend: 'codex-sdk',
                  backupContextModel: 'gpt-5.4',
                  enablePersonalMemorySync: true,
                  memoryRecallMinScore: 0.4,
                  memoryScoringWeights: { similarity: 0.45, recency: 0.25, frequency: 0.15, projectAffinity: 0.15 },
                },
                effective: {
                  modelSelectionMode: 'manual',
                  primaryContextBackend: 'claude-code-sdk',
                  primaryContextModel: 'claude-sonnet-4-6',
                  backupContextBackend: 'codex-sdk',
                  backupContextModel: 'gpt-5.4',
                  enablePersonalMemorySync: true,
                  memoryRecallMinScore: 0.4,
                },
                envPrimaryOverrideActive: false,
                envBackupOverrideActive: false,
                defaultPrimaryContextBackend: 'codex-sdk',
                defaultPrimaryContextModel: 'gpt-6-luna',
              },
            }),
          });
          return;
        }
        if (url.pathname.startsWith('/api/shared-context/personal-memory')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              stats: { totalRecords: 2, matchedRecords: 2, latestUpdatedAt: Date.now() - 10000 },
              records: [{ id: 'pm-1', summary: 'Cloud synced contrast verification summary.', scope: 'personal', projectionClass: 'durable_memory_candidate', projectId: 'github.com/im4codes/imcodes', updatedAt: Date.now() - 12000 }],
              pendingRecords: [],
            }),
          });
          return;
        }
        if (url.pathname === '/api/team') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              teams: [{ id: 'team-1', name: 'Core Platform Team', role: 'owner', memberCount: 2, machineCount: 1, createdAt: Date.now() - 86400000 }],
            }),
          });
          return;
        }
        if (url.pathname.startsWith('/api/team/')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              id: 'team-1',
              name: 'Core Platform Team',
              myRole: 'owner',
              members: [
                { user_id: 'u-1', username: 'k1', display_name: 'k1', role: 'owner', joined_at: Date.now() - 86400000 },
                { user_id: 'u-2', username: 'alice', display_name: 'Alice', role: 'admin', joined_at: Date.now() - 43200000 },
              ],
            }),
          });
          return;
        }
        if (url.pathname.startsWith('/api/agent-mcp')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              servers: [
                {
                  name: 'context7',
                  transport: 'stdio',
                  command: 'npx',
                  packageName: '@upstash/context7-mcp',
                  envNames: ['CONTEXT7_API_KEY'],
                  headerNames: [],
                  agents: ['claude-code', 'codex'],
                },
                {
                  name: 'imcodes-memory',
                  transport: 'stdio',
                  command: 'imcodes',
                  envNames: [],
                  headerNames: [],
                  agents: ['claude-code', 'codex'],
                },
              ],
              agents: [
                { agent: 'claude-code', displayName: 'Claude Code' },
                { agent: 'codex', displayName: 'Codex' },
              ],
            }),
          });
          return;
        }
        if (url.pathname.startsWith('/api/cloud-docs')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              docs: [{ id: 'cdoc_demo1', name: 'Light-Mode-Audit.md', kind: 'md', size: 4210, updatedAt: Date.now() - 120000, serverName: 'mini' }],
              items: [{ id: 'cdoc_demo1', name: 'Light-Mode-Audit.md', kind: 'md', size: 4210, updatedAt: Date.now() - 120000, serverName: 'mini' }],
              folders: [],
              sharedFolders: [],
              sharedDocs: [],
              teams: [],
              recentItems: [{ id: 'cdoc_demo1', name: 'Light-Mode-Audit.md', kind: 'md', size: 4210, updatedAt: Date.now() - 120000, serverName: 'mini' }],
            }),
          });
          return;
        }
        if (url.pathname.startsWith('/api/capabilities') || url.pathname.startsWith('/api/agent-skills')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              skills: [{ name: 'theme-audit', source: 'local', description: 'Verify WCAG AA contrast', installed: true, scope: 'project' }],
              items: [{ name: 'theme-audit', source: 'local', description: 'Verify WCAG AA contrast', installed: true, scope: 'project' }],
              featured: [],
            }),
          });
          return;
        }
        if (url.pathname.includes('/cron')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              jobs: [
                {
                  id: 'cron-1',
                  server_id: 'srv-mini',
                  name: 'Contrast Watch',
                  cron_expr: '*/30 * * * *',
                  project_name: 'imcodes',
                  target_role: 'brain',
                  target_session_name: 'deck_cd_brain',
                  action: JSON.stringify({ type: 'command', command: 'npm test', onlyWhenIdle: true }),
                  status: 'active',
                  last_run_at: Date.now() - 300000,
                  next_run_at: Date.now() + 600000,
                  expires_at: null,
                  completion_policy: 'recurring',
                  created_at: Date.now() - 86400000,
                },
              ],
              executions: [],
            }),
          });
          return;
        }
        if (url.pathname === '/api/auth/passkey/credentials') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              credentials: [
                {
                  id: 'pk-audit-1',
                  deviceName: 'iPhone 16 Pro (Passkey)',
                  createdAt: Date.now() - 86_400_000 * 7,
                  lastUsedAt: Date.now() - 3_600_000,
                },
              ],
            }),
          });
          return;
        }
        if (url.pathname.startsWith('/api/preferences/')) {
          const key = decodeURIComponent(url.pathname.slice('/api/preferences/'.length));
          if (route.request().method() === 'PUT') {
            try {
              const body = route.request().postDataJSON() as { value?: unknown };
              prefOverrides.set(key, body?.value);
            } catch {}
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
          } else {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ value: prefOverrides.get(key) ?? null }) });
          }
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            shares: [],
            docs: [],
            folders: [],
            sharedFolders: [],
            sharedDocs: [],
            teams: [],
            recentItems: [],
            groups: [],
            items: [],
            sessions: [],
            servers: [
              { id: 'srv-mini', name: 'mini', remark: 'Mac Studio Build Host', status: 'online', lastHeartbeatAt: Date.now() - 5000, statusObservedAt: Date.now() - 5000, version: '0.1.56', createdAt: Date.now() - 86400000, updatedAt: Date.now() },
              { id: 'srv-211', name: '211', remark: 'Linux CI Node', status: 'offline', lastHeartbeatAt: Date.now() - 3600000, statusObservedAt: Date.now() - 3600000, version: '0.1.55', createdAt: Date.now() - 172800000, updatedAt: Date.now() - 3600000 },
            ],
            machines: [],
            presets: [],
            keys: [],
            jobs: [],
            ok: true,
          }),
        });
      });

      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(`${err.message} @@ ${(err.stack || '').split('\\n').slice(0, 3).join(' | ')}`));

      await page.goto('https://imcodes.test/');

      const waitFrame = () => page.evaluate(async () => {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        for (const anim of document.getAnimations({ subtree: true })) {
          try {
            const iters = anim.effect?.getComputedTiming().iterations;
            if (iters === Infinity) {
              anim.pause();
              anim.currentTime = 0;
            } else {
              anim.finish();
            }
          } catch {}
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      });

      const interactScene = async (sceneId: string, vp: { width: number; height: number; mobile: boolean }) => {
        await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
        if (sceneId === '05c-supervision-console') {
          await page.evaluate(() => {
            const briefBtn = document.querySelector('.supervision-task-console-task .task-pair-brief-toggle, .supervision-task-console-task button') as HTMLElement | null;
            if (briefBtn) briefBtn.click();
          });
          await waitFrame();
        } else if (sceneId === '07-chat-cards-ask') {
          await page.evaluate(() => {
            const pinTrig = document.querySelector('[data-testid="message-pins-trigger"]') as HTMLElement | null;
            if (pinTrig && !document.querySelector('.message-pins-panel')) pinTrig.click();
          });
          await waitFrame();
        } else if (sceneId === '07c-chat-cards-collab-brief') {
          await page.evaluate(() => {
            const chip = document.querySelector('.task-pair-event-card .task-pair-chip, .task-pair-event-card button') as HTMLElement | null;
            if (chip && !document.querySelector('.task-pair-card-body')) chip.click();
          });
          await waitFrame();
          await page.evaluate(() => {
            for (const el of Array.from(document.querySelectorAll('.task-pair-brief-checklist-toggle')) as HTMLElement[]) {
              const scope = el.closest('.task-pair-brief-card, .task-pair-card-body, .supervision-task-console') ?? el.parentElement;
              if (!scope?.querySelector('.task-pair-brief-checklist-panel')) el.click();
            }
            for (const el of Array.from(document.querySelectorAll('.task-pair-brief-toggle')) as HTMLElement[]) {
              const scope = el.closest('.task-pair-brief-card, .task-pair-card-body, .supervision-task-console') ?? el.parentElement;
              if (!scope?.querySelector('.task-pair-brief-content:not(.task-pair-brief-checklist-panel)')) el.click();
            }
          });
          await waitFrame();
        } else if (sceneId === '07f-chat-multigrid-expanded') {
          await page.evaluate(() => {
            const overflowBtns = Array.from(document.querySelectorAll('.chat-user-media-overflow-btn')) as HTMLElement[];
            const lastBtn = overflowBtns[overflowBtns.length - 1];
            if (lastBtn) lastBtn.click();
          });
          await waitFrame();
        } else if (sceneId === '07g-mobile-multiline-composer') {
          await page.evaluate(() => {
            const input = document.querySelector('.controls-input') as HTMLElement | null;
            if (input) {
              input.textContent = 'Line 1: Verify frosted Liquid Glass capsule\\nLine 2: Check multiline bottom bar without dark strip\\nLine 3: Inspect embedded voice, paste and send icons';
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }
          });
          await page.evaluate(() => new Promise((r) => setTimeout(r, 90)));
          await waitFrame();
        } else if (sceneId === '17-modals-new-session-install') {
          await page.evaluate(() => new Promise((r) => setTimeout(r, 60)));
          await waitFrame();
        } else if (sceneId === '08b-daemon-stats-modal') {
          await page.waitForSelector('.daemon-stats-trigger', { state: 'visible', timeout: 5000 });
          await page.evaluate(() => {
            const trig = document.querySelector('.daemon-stats-trigger') as HTMLElement | null;
            if (trig && !document.querySelector('.daemon-details-panel')) trig.click();
          });
          await page.waitForSelector('.daemon-details-panel', { state: 'visible', timeout: 5000 });
          await waitFrame();
        } else if (sceneId === '09-peer-skills-supervision') {
          await page.evaluate(() => {
            const btn = document.querySelector('.shortcut-btn-auto') as HTMLElement | null;
            if (btn && !document.querySelector('.menu-dropdown-auto')) btn.click();
          });
          await waitFrame();
        } else if (sceneId === '09c-shared-context-memory') {
          await page.evaluate(() => {
            for (const det of Array.from(document.querySelectorAll('.shared-context-shell-tech details'))) {
              (det as HTMLDetailsElement).open = true;
            }
          });
          await waitFrame();
        } else if (sceneId === '09d-shared-context-mcp') {
          await page.evaluate(() => {
            const mcpTab = Array.from(document.querySelectorAll('.shared-context-tab-tech'))
              .find((el) => (el.textContent || '').trim() === 'MCP') as HTMLElement | undefined;
            mcpTab?.click();
          });
          await page.evaluate(() => new Promise((r) => setTimeout(r, 80)));
          await waitFrame();
        } else if (sceneId === '15b-voice-hold-hud') {
          if (!vp.mobile) {
            await page.setViewportSize({ width: 390, height: 844 });
            await page.evaluate(() => new Promise((r) => setTimeout(r, 60)));
            await waitFrame();
          }
          const box = await page.locator('.controls-input').boundingBox();
          expect(box, `[15b/${vp.mobile ? 'mobile' : 'desktop'}] Missing .controls-input`).not.toBeNull();
          const startX = box!.x + Math.min(40, box!.width / 3);
          const startY = box!.y + box!.height / 2;
          await page.mouse.move(startX, startY);
          await page.mouse.down();
          await page.waitForSelector('.voice-hold-hud[data-phase="recording"]', { timeout: 5000 });
          if (!vp.mobile) {
            await page.setViewportSize({ width: vp.width, height: vp.height });
          }
          await waitFrame();
          await page.evaluate(({ x, y }) => {
            (window as unknown as { __voiceHudAnchor?: { x: number; y: number } }).__voiceHudAnchor = { x, y };
          }, { x: startX, y: startY });
        }
      };

      type ScrollStateSnapshot = {
        winX: number;
        winY: number;
        docTop: number;
        docLeft: number;
        bodyTop: number;
        bodyLeft: number;
        nonZero: Array<{ tag: string; cls: string; top: number; left: number }>;
      };

      const readScrollState = (): Promise<ScrollStateSnapshot> => page.evaluate(() => {
        const nonZero: Array<{ tag: string; cls: string; top: number; left: number }> = [];
        for (const el of Array.from(document.querySelectorAll('*'))) {
          if (el === document.documentElement || el === document.body) continue;
          if (el.scrollTop !== 0 || el.scrollLeft !== 0) {
            nonZero.push({
              tag: el.tagName,
              cls: typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '',
              top: Math.round(el.scrollTop),
              left: Math.round(el.scrollLeft),
            });
          }
        }
        return {
          winX: Math.round(window.scrollX),
          winY: Math.round(window.scrollY),
          docTop: Math.round(document.documentElement.scrollTop),
          docLeft: Math.round(document.documentElement.scrollLeft),
          bodyTop: Math.round(document.body.scrollTop),
          bodyLeft: Math.round(document.body.scrollLeft),
          nonZero,
        };
      });

      const resetAllScroll = () => page.evaluate(() => {
        window.scrollTo(0, 0);
        document.documentElement.scrollTop = 0;
        document.documentElement.scrollLeft = 0;
        document.body.scrollTop = 0;
        document.body.scrollLeft = 0;
        for (const el of Array.from(document.querySelectorAll('*'))) {
          if (el.scrollTop !== 0) el.scrollTop = 0;
          if (el.scrollLeft !== 0) el.scrollLeft = 0;
        }
      });

      const assertSameScrollState = (before: ScrollStateSnapshot, after: ScrollStateSnapshot, label: string) => {
        expect(after, `[${label}] Scroll drifted between screenshot capture and coordinate/hit-test verification`).toEqual(before);
      };

      const assertTargetsVisiblyRendered = (selectors: string[]) =>
        page.evaluate((sels) => {
          const results: Array<{ selector: string; ok: boolean; reason?: string; hitTag?: string; hitCls?: string; cx?: number; cy?: number; docY?: number }> = [];
          for (const selector of sels) {
            const el = document.querySelector(selector);
            if (!el) {
              results.push({ selector, ok: false, reason: 'missing_in_dom' });
              continue;
            }
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.05) {
              results.push({ selector, ok: false, reason: `hidden_style:${cs.display}/${cs.visibility}/${cs.opacity}` });
              continue;
            }
            let r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) {
              results.push({ selector, ok: false, reason: `empty_rect:${r.width}x${r.height}` });
              continue;
            }
            let cl = Math.max(0, r.left);
            let ct = Math.max(0, r.top);
            let cr = Math.min(window.innerWidth, r.right);
            let cb = Math.min(window.innerHeight, r.bottom);
            let cur = el.parentElement;
            while (cur && cur !== document.documentElement) {
              const pcs = getComputedStyle(cur);
              if (pcs.overflowX !== 'visible' || pcs.overflowY !== 'visible' || pcs.overflow !== 'visible') {
                const pr = cur.getBoundingClientRect();
                if (pcs.overflowX !== 'visible') {
                  cl = Math.max(cl, pr.left);
                  cr = Math.min(cr, pr.right);
                }
                if (pcs.overflowY !== 'visible') {
                  ct = Math.max(ct, pr.top);
                  cb = Math.min(cb, pr.bottom);
                }
              }
              cur = cur.parentElement;
            }
            if (cr - cl < Math.min(8, r.width) || cb - ct < Math.min(8, r.height)) {
              results.push({ selector, ok: false, reason: `clipped_or_offscreen:[${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)}]->[${Math.round(cl)},${Math.round(ct)},${Math.round(cr)},${Math.round(cb)}]` });
              continue;
            }
            const cx = (cl + cr) / 2;
            const cy = (ct + cb) / 2;
            const hit = document.elementFromPoint(cx, cy);
            const hitOk = Boolean(hit && (el === hit || el.contains(hit) || hit.contains(el)));
            if (!hitOk) {
              results.push({
                selector,
                ok: false,
                reason: 'occluded_at_center',
                hitTag: hit?.tagName || 'null',
                hitCls: typeof hit?.className === 'string' ? hit.className : '',
                cx,
                cy,
              });
              continue;
            }
            results.push({ selector, ok: true, cx, cy, docY: cy + window.scrollY });
          }
          return results;
        }, selectors);

      const collectDomSnapshot = () => page.evaluate(() => {
        function isVisible(el: Element): boolean {
          const det = el.closest('details');
          if (det && !det.open && !el.closest('summary')) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return false;
          let cur: Element | null = el;
          while (cur) {
            if (Number(getComputedStyle(cur).opacity) === 0) return false;
            cur = cur.parentElement;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }
        function parseRgba(str: string): [number, number, number, number] {
          const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
          if (!m) return [0, 0, 0, 0];
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
        }
        function blendRgb(fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] {
          const a = fg[3];
          return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
        }
        // CSS stacking/group-opacity exact compositing: renders each ancestor surface bottom-up and
        // applies each layer's own CSS opacity to its composed subtree over parent canvas.
        function resolveCompositedColors(el: Element, fgStr: string): { fg: [number, number, number]; bg: [number, number, number] } {
          const ancestors: Element[] = [];
          let cur: Element | null = el;
          while (cur) {
            ancestors.push(cur);
            cur = cur.parentElement;
          }
          ancestors.reverse(); // html -> ... -> el
          const isDark = document.documentElement.dataset.theme !== 'light';
          const rootBg: [number, number, number] = isDark ? [10, 14, 20] : [245, 247, 250];
          const fgRgba = parseRgba(fgStr);

          function renderSubtreeAt(idx: number, outerBg: [number, number, number], withText: boolean): [number, number, number] {
            if (idx >= ancestors.length) {
              return withText ? blendRgb(fgRgba, outerBg) : outerBg;
            }
            const node = ancestors[idx];
            const cs = getComputedStyle(node);
            const nodeOpacity = Math.max(0, Math.min(1, Number(cs.opacity ?? '1')));
            const bgRgba = parseRgba(cs.backgroundColor);
            const localBg = bgRgba[3] > 0 ? blendRgb(bgRgba, outerBg) : outerBg;
            const innerRendered = renderSubtreeAt(idx + 1, localBg, withText);
            if (nodeOpacity >= 0.999) return innerRendered;
            return blendRgb([innerRendered[0], innerRendered[1], innerRendered[2], nodeOpacity], outerBg);
          }

          return {
            bg: renderSubtreeAt(0, rootBg, false),
            fg: renderSubtreeAt(0, rootBg, true),
          };
        }
        function lum([r, g, b]: [number, number, number]): number {
          const f = (v: number) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        }
        function contrast(a: [number, number, number], b: [number, number, number]): number {
          const l1 = lum(a), l2 = lum(b);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        }

        const DARK_EXEMPT = '.xterm, .remote-desktop-wall-picture video, .remote-desktop-guest-video, .remote-desktop-stage video';
        const isLightTheme = document.documentElement.dataset.theme === 'light';
        const all = Array.from(document.querySelectorAll('body *'))
          .filter((el) => !['SCRIPT', 'STYLE', 'HEAD', 'TITLE', 'META', 'LINK'].includes(el.tagName))
          .filter(isVisible);
        const signature: Array<{ tag: string; cls: string; color: string; bg: string; bgImg: string; borderTop: string }> = [];
        const contrastIssues: Array<{ sel: string; text: string; fg: string; bg: string; ratio: number }> = [];
        const darkSurfaceIssues: Array<{ sel: string; bg: string; lum: number }> = [];
        const darkStageMetrics: Array<{ sel: string; bgLum: number; textContrast: number }> = [];

        const SURFACE_SELECTOR = '[class*="-panel"], [class*="-card"], [class*="-dialog"], [class*="-modal"], [class*="-drawer"], [class*="-menu"], [class*="-dropdown"], [class*="-shell"], [class*="-strip"], [class*="-header"], [class*="-footer"], .discussions-progress-segment, .controlled-node-quick-row, input, select, textarea, button';

        for (const el of all) {
          const cs = getComputedStyle(el);
          signature.push({
            tag: el.tagName,
            cls: typeof el.className === 'string' ? el.className : '',
            color: cs.color,
            bg: cs.backgroundColor,
            bgImg: cs.backgroundImage,
            borderTop: cs.borderTopColor,
          });
          if (el.closest(DARK_EXEMPT)) {
            if (el.matches('.xterm')) {
              const { bg, fg } = resolveCompositedColors(el, cs.color);
              darkStageMetrics.push({
                sel: el.className,
                bgLum: lum(bg),
                textContrast: contrast(fg, bg),
              });
            }
            continue;
          }

          if (isLightTheme && el.matches(SURFACE_SELECTOR) && !el.closest('.pro-prestige-btn')) {
            const selfBgRgba = parseRgba(cs.backgroundColor);
            if (selfBgRgba[3] > 0.25) {
              const { bg } = resolveCompositedColors(el, cs.color);
              const bgL = lum(bg);
              const isSaturatedBrandButton = el.matches('button:not(:disabled)') && (Math.max(bg[0], bg[1], bg[2]) - Math.min(bg[0], bg[1], bg[2]) >= 80);
              const isIntentionalAccentControl = isSaturatedBrandButton || el.matches('.btn-primary:not(:disabled), .is-primary:not(:disabled), .is-copied, .cloud-docs-btn.is-primary:not(:disabled), .voice-hold-zone-cancel.is-active, .voice-hold-zone-send.is-active, .voice-hold-zone-edit.is-active, .voice-overlay-send:not(:disabled), .tab.active, .session-tab-seq, .global-task-brief-hud-btn-primary, .subsession-close-all-strip:not(:disabled), [aria-pressed="true"]') || el.closest('button[aria-pressed="true"]');
              if (!isIntentionalAccentControl && bgL < 0.24) {
                darkSurfaceIssues.push({
                  sel: `${el.tagName.toLowerCase()}.${String(el.className || '').trim().split(/\s+/).filter(Boolean).join('.')}`,
                  bg: `rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])})`,
                  lum: Number(bgL.toFixed(3)),
                });
              }
            }
          }

          const checks: Array<{ text: string; fgStr: string; kind: string }> = [];
          const directText = Array.from(el.childNodes)
            .filter((n) => n.nodeType === 3 && (n.textContent || '').trim().length > 0)
            .map((n) => (n.textContent || '').trim())
            .join(' ');
          if (directText) checks.push({ text: directText, fgStr: cs.color, kind: 'text' });

          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            if (el.value.trim()) {
              checks.push({ text: el.value.trim(), fgStr: cs.color, kind: 'value' });
            } else if (el.placeholder.trim()) {
              const phColor = getComputedStyle(el, '::placeholder').color;
              checks.push({ text: el.placeholder.trim(), fgStr: phColor || cs.color, kind: 'placeholder' });
            }
          } else if (el instanceof HTMLSelectElement) {
            const optText = el.selectedOptions[0]?.text?.trim() || '';
            if (optText) checks.push({ text: optText, fgStr: cs.color, kind: 'select' });
          }

          for (const chk of checks) {
            const { fg, bg } = resolveCompositedColors(el, chk.fgStr);
            const ratio = contrast(fg, bg);
            if (ratio < 4.5) {
              contrastIssues.push({
                sel: `${el.tagName.toLowerCase()}.${String(el.className || '').trim().split(/\s+/).filter(Boolean).join('.')}[${chk.kind}]`,
                text: chk.text.slice(0, 60),
                fg: `rgb(${Math.round(fg[0])},${Math.round(fg[1])},${Math.round(fg[2])})`,
                bg: `rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])})`,
                ratio: Number(ratio.toFixed(2)),
              });
            }
          }
        }
        return { count: all.length, signature, contrastIssues, darkSurfaceIssues, darkStageMetrics };
      });

      const allContrastIssues: Array<{ scene: string; viewport: string; pro: boolean; sel: string; text: string; fg: string; bg: string; ratio: number }> = [];
      const allDarkSurfaceIssues: Array<{ scene: string; viewport: string; pro: boolean; sel: string; bg: string; lum: number }> = [];

      for (const sc of sceneConfigs) {
        const viewports: Array<{ key: 'desktop' | 'mobile'; width: number; height: number; mobile: boolean }> = [
          { key: 'desktop', width: 1440, height: 900, mobile: false },
          { key: 'mobile', width: 390, height: 844, mobile: true },
        ];

        for (const pro of sc.proVariants) {
          for (const vp of viewports) {
            await page.mouse.up().catch(() => {});
            await page.setViewportSize({ width: vp.width, height: vp.height });
            await resetAllScroll();

            // 1. TRUE DARK BASELINE (#imcodes-light-css disabled, data-theme unset)
            await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
            await page.evaluate(async ({ id, mobile, pro }) => {
              for (const child of Array.from(document.body.children)) {
                if (child.id !== 'app-layout' && child.tagName !== 'SCRIPT') child.remove();
              }
              const lightEl = document.getElementById('imcodes-light-css') as HTMLStyleElement | null;
              if (lightEl) lightEl.disabled = true;
              document.documentElement.removeAttribute('data-theme');
              document.documentElement.classList.toggle('pro-unlocked', Boolean(pro));
              document.documentElement.classList.toggle('native-mac-desktop', !mobile && Boolean(pro));
              if (mobile) {
                document.documentElement.setAttribute('data-native-platform', 'ios');
                document.documentElement.classList.remove('native-ios-mac');
              } else {
                document.documentElement.removeAttribute('data-native-platform');
                document.documentElement.classList.remove('native-ios-mac');
              }
              await (window as unknown as { __IM: { mountScene: (s: string, o: Record<string, unknown>) => Promise<void> } }).__IM.mountScene(id, { mobile, pro });
            }, { id: sc.id, mobile: vp.mobile, pro });
            await waitFrame();
            await interactScene(sc.id, vp);
            await resetAllScroll();
            await waitFrame();
            const scrollAtCapture = await readScrollState();
            const trueDarkBaseline = await collectDomSnapshot();
            expect(trueDarkBaseline.count, `[${sc.id}/${vp.key}/pro=${pro}] rendered empty DOM`).toBeGreaterThan(3);

            // 2. EXPLICIT data-theme="dark" (#imcodes-light-css enabled) -> parity + dark contrast non-regression
            await page.evaluate(() => {
              const lightEl = document.getElementById('imcodes-light-css') as HTMLStyleElement | null;
              if (lightEl) lightEl.disabled = false;
              document.documentElement.dataset.theme = 'dark';
            });
            await waitFrame();
            const explicitDarkSnap = await collectDomSnapshot();
            expect(explicitDarkSnap.signature, `[${sc.id}/${vp.key}/pro=${pro}] explicit dark leaked styles-light.css`).toEqual(trueDarkBaseline.signature);
            expect(explicitDarkSnap.contrastIssues, `[${sc.id}/${vp.key}/pro=${pro}] explicit dark contrast drifted`).toEqual(trueDarkBaseline.contrastIssues);
            const darkShotPath = join(auditShotDir, `dark-final-audit-${sc.id}-${vp.key}${pro ? '-pro' : ''}.png`);
            await page.screenshot({ path: darkShotPath, fullPage: true });
            screenshotIndex.push({ scene: sc.id, mode: `dark-${vp.key}`, pro, path: darkShotPath });
            if (sc.id === '07c-chat-cards-collab-brief') {
              const hasRetryBtn = await page.evaluate(() => Boolean(document.querySelector('.task-pair-card-decision-error button')));
              expect(hasRetryBtn, `[07c/${vp.key}/pro=${pro}] Missing .task-pair-card-decision-error button`).toBe(true);
            }

            // 3. UNSET data-theme in dark OS (#imcodes-light-css enabled) -> parity + dark contrast non-regression
            await page.evaluate(() => {
              document.documentElement.removeAttribute('data-theme');
            });
            await waitFrame();
            const unsetDarkSnap = await collectDomSnapshot();
            expect(unsetDarkSnap.signature, `[${sc.id}/${vp.key}/pro=${pro}] unset dark leaked styles-light.css`).toEqual(trueDarkBaseline.signature);
            expect(unsetDarkSnap.contrastIssues, `[${sc.id}/${vp.key}/pro=${pro}] unset dark contrast drifted`).toEqual(trueDarkBaseline.contrastIssues);

            // 4. LIGHT MODE (explicit data-theme="light" + OS colorScheme="light")
            await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
            await page.evaluate(() => {
              document.documentElement.dataset.theme = 'light';
            });
            await waitFrame();
            const lightSnap = await collectDomSnapshot();
            const lightShotPath = join(auditShotDir, `light-final-audit-${sc.id}-${vp.key}${pro ? '-pro' : ''}.png`);
            const lightShotBuf = await page.screenshot({ path: lightShotPath, fullPage: true });
            screenshotIndex.push({ scene: sc.id, mode: `light-${vp.key}`, pro, path: lightShotPath });
            const png = decodePngPixels(lightShotBuf);

            // Scene-specific real functional & PNG pixel checks
            if (sc.id === '01-dashboard-servers') {
              const s01 = await page.evaluate(() => {
                const groups = document.querySelectorAll('.dashboard-server-cli-group-list');
                const autoUnlock = document.querySelectorAll('.dashboard-server-cli-auto-unlock');
                const statuses = Array.from(document.querySelectorAll('.dashboard-server-status')).map((el) => getComputedStyle(el).color);
                return { groups: groups.length, autoUnlock: autoUnlock.length, statuses };
              });
              expect(s01.groups, `[01/${vp.key}] Missing CLI group list`).toBeGreaterThan(0);
              expect(s01.autoUnlock, `[01/${vp.key}] Missing auto-unlock hint/toggle`).toBeGreaterThan(0);
              expect(s01.statuses.length).toBeGreaterThanOrEqual(2);
              expect(new Set(s01.statuses).size, `[01/${vp.key}] Online vs offline status colors flattened: ${JSON.stringify(s01.statuses)}`).toBeGreaterThanOrEqual(2);
            }

            if (sc.id === '04-controlled-nodes-menu') {
              const s04 = await page.evaluate(() => {
                const enabledRow = document.querySelector('.controlled-node-quick-row:not(.is-disabled)');
                const disabledRow = document.querySelector('.controlled-node-quick-row.is-disabled');
                if (!enabledRow || !disabledRow) return null;
                const dName = disabledRow.querySelector('.controlled-node-quick-title-row strong, .controlled-node-quick-identity > strong');
                const dCode = disabledRow.querySelector('code');
                const rEnabled = enabledRow.getBoundingClientRect();
                const rDisabled = disabledRow.getBoundingClientRect();
                const rName = dName?.getBoundingClientRect();
                const rCode = dCode?.getBoundingClientRect();
                return {
                  disabledOpacity: Number(getComputedStyle(disabledRow).opacity),
                  enabledBg: getComputedStyle(enabledRow).backgroundColor,
                  disabledBg: getComputedStyle(disabledRow).backgroundColor,
                  enabledPt: { x: rEnabled.left + 20, y: rEnabled.top + rEnabled.height / 2 },
                  disabledPt: { x: rDisabled.left + 20, y: rDisabled.top + rDisabled.height / 2 },
                  nameBox: rName ? { x1: rName.left, y1: rName.top, x2: rName.right, y2: rName.bottom } : null,
                  codeBox: rCode ? { x1: rCode.left, y1: rCode.top, x2: rCode.right, y2: rCode.bottom } : null,
                };
              });
              expect(s04, `[04/${vp.key}] Missing both enabled and disabled quick rows`).not.toBeNull();
              expect(s04!.disabledOpacity, `[04/${vp.key}] .is-disabled row retains opacity dimming`).toBe(1);
              expect(s04!.disabledBg).not.toBe(s04!.enabledBg);
              const sampleContrastBox = (box: { x1: number; y1: number; x2: number; y2: number }) => {
                let minLum = 1, maxLum = 0;
                for (let x = Math.floor(box.x1); x < Math.ceil(box.x2); x++) {
                  for (let y = Math.floor(box.y1); y < Math.ceil(box.y2); y++) {
                    const l = rgbLuminance(png.getRgb(x, y));
                    if (l < minLum) minLum = l;
                    if (l > maxLum) maxLum = l;
                  }
                }
                return (maxLum + 0.05) / (minLum + 0.05);
              };
              if (s04!.nameBox) expect(sampleContrastBox(s04!.nameBox), `[04/${vp.key}] Disabled row name PNG contrast < 4.5`).toBeGreaterThanOrEqual(4.5);
              if (s04!.codeBox) expect(sampleContrastBox(s04!.codeBox), `[04/${vp.key}] Disabled row code PNG contrast < 4.5`).toBeGreaterThanOrEqual(4.5);
            }

            if (sc.id === '05-global-task-mode') {
              const vis05 = await assertTargetsVisiblyRendered(['.global-task-card']);
              expect(vis05.every((r) => r.ok), `[05/${vp.key}] GlobalTaskModeView card not visibly rendered: ${JSON.stringify(vis05)}`).toBe(true);
            }

            if (sc.id === '05c-supervision-console') {
              const vis05c = await assertTargetsVisiblyRendered(['.supervision-task-console', '.supervision-task-console-task']);
              expect(vis05c.every((r) => r.ok), `[05c/${vp.key}] SupervisionTaskConsole not visibly rendered: ${JSON.stringify(vis05c)}`).toBe(true);
            }

            if (sc.id === '06a-cloud-docs') {
              const vis06a = await assertTargetsVisiblyRendered(['.cloud-docs-panel']);
              expect(vis06a.every((r) => r.ok), `[06a/${vp.key}] CloudDocsPanel occluded/clipped: ${JSON.stringify(vis06a)}`).toBe(true);
            }

            if (sc.id === '06b-file-browser-diff') {
              const vis06b = await assertTargetsVisiblyRendered(['.fb-diff', '.fb-diff .diff-cell.diff-add', '.fb-diff .diff-cell.diff-del']);
              expect(vis06b.every((r) => r.ok), `[06b/${vp.key}] FileBrowser diff occluded/clipped: ${JSON.stringify(vis06b)}`).toBe(true);
            }

            if (sc.id === '07-chat-cards-ask') {
              const vis07 = await assertTargetsVisiblyRendered(['.message-pins-panel', '.chat-local-image-preview-error', '.chat-user-message-fold.is-folded']);
              expect(vis07.every((r) => r.ok), `[07/${vp.key}] Visible chat targets failed hit-test: ${JSON.stringify(vis07)}`).toBe(true);
              const chatAudit = await page.evaluate(() => {
                const splitTextPane = document.querySelector('.chat-user-message-fold.has-split-layout .chat-user-text-pane.is-folded');
                const foldSamples: Array<{ cls: string; x: number; y: number }> = [];
                for (const fold of Array.from(document.querySelectorAll('.chat-user-message-fold.is-folded'))) {
                  const targets = [fold, fold.querySelector('.chat-user-text-pane.is-folded')].filter(Boolean) as Element[];
                  for (const tgt of targets) {
                    const acs = getComputedStyle(tgt, '::after');
                    if (acs.content !== 'none' && acs.content !== '') {
                      const r = tgt.getBoundingClientRect();
                      const bottomOff = Number.parseFloat(acs.bottom || '0') || 0;
                      const heightPx = Number.parseFloat(acs.height || '28') || 28;
                      foldSamples.push({
                        cls: `${fold.closest('.chat-user')?.className || ''} -> ${tgt.className}`,
                        x: r.left + r.width * 0.5,
                        y: r.bottom - bottomOff - Math.min(6, heightPx * 0.25),
                      });
                    }
                  }
                }
                return { hasSplitTextPane: Boolean(splitTextPane), foldSamples };
              });
              if (!vp.mobile) expect(chatAudit.hasSplitTextPane, `[07/${vp.key}] Missing desktop split-layout fold`).toBe(true);
              expect(chatAudit.foldSamples.length, `[07/${vp.key}] No active ::after fold targets found`).toBeGreaterThanOrEqual(1);
              for (const sample of chatAudit.foldSamples) {
                const px = png.getRgb(sample.x, sample.y);
                expect(rgbLuminance(px), `[07/${vp.key}] Fold ::after dark fade at ${sample.cls}: rgb(${px.join(',')})`).toBeGreaterThan(0.70);
              }
            }

            if (sc.id === '07b-chat-cards-folds' || sc.id === '07d-chat-cards-folds-status') {
              const sels = sc.id === '07b-chat-cards-folds'
                ? ['.chat-user.chat-user-origin-user .chat-user-message-fold.is-folded', '.chat-user.chat-user-origin-agent .chat-user-message-fold.is-folded']
                : ['.chat-user.chat-pending .chat-user-message-fold.is-folded', '.chat-user.chat-failed .chat-user-message-fold.is-folded'];
              const visFolds = await assertTargetsVisiblyRendered(sels);
              expect(visFolds.every((r) => r.ok), `[${sc.id}/${vp.key}] Single-col fold targets missing/occluded: ${JSON.stringify(visFolds)}`).toBe(true);
              const foldAudit = await page.evaluate(() => {
                const foldSamples: Array<{ cls: string; x: number; y: number }> = [];
                for (const fold of Array.from(document.querySelectorAll('.chat-user-message-fold.is-folded'))) {
                  const acs = getComputedStyle(fold, '::after');
                  if (acs.content !== 'none' && acs.content !== '') {
                    const r = fold.getBoundingClientRect();
                    const bottomOff = Number.parseFloat(acs.bottom || '0') || 0;
                    const heightPx = Number.parseFloat(acs.height || '28') || 28;
                    foldSamples.push({
                      cls: `${fold.closest('.chat-user')?.className || ''} -> ${fold.className}`,
                      x: r.left + r.width * 0.5,
                      y: r.bottom - bottomOff - Math.min(6, heightPx * 0.25),
                    });
                  }
                }
                return { foldSamples };
              });
              expect(foldAudit.foldSamples.length, `[${sc.id}/${vp.key}] Expected 2 single-col fold targets`).toBeGreaterThanOrEqual(2);
              for (const sample of foldAudit.foldSamples) {
                const px = png.getRgb(sample.x, sample.y);
                expect(rgbLuminance(px), `[${sc.id}/${vp.key}] Fold ::after dark fade at ${sample.cls}: rgb(${px.join(',')})`).toBeGreaterThan(0.70);
              }
              if (sc.id === '07b-chat-cards-folds') {
                const userBubbleStyle = await page.evaluate(() => {
                  const el = document.querySelector('.chat-user.chat-user-origin-user');
                  if (!el) return null;
                  const s = getComputedStyle(el);
                  return {
                    tl: s.borderTopLeftRadius,
                    tr: s.borderTopRightRadius,
                    bl: s.borderBottomLeftRadius,
                    br: s.borderBottomRightRadius,
                    bt: s.borderTopWidth,
                    brw: s.borderRightWidth,
                    overflow: s.overflow,
                  };
                });
                expect(userBubbleStyle, `[07b/${vp.key}] Missing .chat-user-origin-user`).not.toBeNull();
                expect(userBubbleStyle!.tl).toBe('12px');
                expect(userBubbleStyle!.tr).toBe('12px');
                expect(userBubbleStyle!.bl).toBe('12px');
                expect(userBubbleStyle!.br).toBe('12px');
                expect(userBubbleStyle!.brw).toBe(userBubbleStyle!.bt);
                expect(userBubbleStyle!.overflow).toBe('hidden');
              }
            }

            if (sc.id === '07c-chat-cards-collab-brief') {
              const vis07c = await assertTargetsVisiblyRendered([
                '.chat-collab-card',
                '.task-pair-event-card',
                '.task-pair-card-body',
                '.task-pair-event-card .task-pair-brief-checklist-panel',
                '.task-pair-event-card .task-pair-brief-content:not(.task-pair-brief-checklist-panel)',
                '.task-pair-brief-checklist-panel',
                '.task-pair-brief-content:not(.task-pair-brief-checklist-panel)',
              ]);
              expect(vis07c.every((r) => r.ok), `[07c/${vp.key}] Collab/TaskPair/Checklist/Brief targets occluded or offscreen: ${JSON.stringify(vis07c)}`).toBe(true);
              const cardBorderChecks = await page.evaluate(() => ['.chat-collab-card', '.task-pair-event-card'].map((sel) => {
                const el = document.querySelector(sel);
                if (!el) return { sel, found: false };
                const s = getComputedStyle(el);
                return {
                  sel,
                  found: true,
                  tl: s.borderTopLeftRadius,
                  tr: s.borderTopRightRadius,
                  bl: s.borderBottomLeftRadius,
                  br: s.borderBottomRightRadius,
                  bt: s.borderTopWidth,
                  blw: s.borderLeftWidth,
                  overflow: s.overflow,
                };
              }));
              for (const card of cardBorderChecks) {
                expect(card.found, `[07c/${vp.key}] Missing ${card.sel}`).toBe(true);
                expect(card.tl).toBe('12px');
                expect(card.tr).toBe('12px');
                expect(card.bl).toBe('12px');
                expect(card.br).toBe('12px');
                expect(card.blw).toBe(card.bt);
                expect(card.overflow).toBe('hidden');
              }
              const collabWrapperInfo = await page.evaluate(() => {
                const wrap = document.querySelector('.chat-user.chat-user-collab') as HTMLElement | null;
                if (!wrap) return { found: false as const };
                const s = getComputedStyle(wrap);
                const r = wrap.getBoundingClientRect();
                return {
                  found: true as const,
                  bg: s.backgroundColor,
                  bgImg: s.backgroundImage,
                  box: { x: r.left, y: r.top, w: r.width, h: r.height },
                };
              });
              expect(collabWrapperInfo.found, `[07c/${vp.key}] Missing .chat-user.chat-user-collab`).toBe(true);
              if (collabWrapperInfo.found) {
                expect(collabWrapperInfo.bg, `[07c/${vp.key}] Outer .chat-user-collab must be transparent`).toBe('rgba(0, 0, 0, 0)');
                expect(collabWrapperInfo.bgImg, `[07c/${vp.key}] Outer .chat-user-collab must have no background-image`).toBe('none');
                const shot = decodePngPixels(await page.screenshot({ clip: { x: Math.max(0, collabWrapperInfo.box.x), y: Math.max(0, collabWrapperInfo.box.y), width: Math.max(8, collabWrapperInfo.box.w), height: Math.max(8, collabWrapperInfo.box.h) } }));
                const [cr, cg, cb] = shot.getRgb(1, 1);
                // Outside rounded corner of inner collab card must match light chat canvas (#f4f8fc / <= 249 green/red), NOT solid white rgb(254,254,254)
                expect(cr).toBeLessThan(250);
                expect(cr + cg + cb).toBeLessThan(748);
              }
            }

            if (sc.id === '07e-chat-nondev-summary') {
              const vis07e = await assertTargetsVisiblyRendered([
                '[data-testid="chat-tool-nondev-summary"]',
                '[data-testid="nondev-mode-toggle"]',
              ]);
              expect(vis07e.every((r) => r.ok), `[07e/${vp.key}] Non-dev tool summary or toggle missing/occluded: ${JSON.stringify(vis07e)}`).toBe(true);
              const nonDevChecks = await page.evaluate(() => {
                const chip = document.querySelector('[data-testid="chat-tool-nondev-summary"]');
                const hasError = chip?.classList.contains('has-error') ?? false;
                const lastInput = chip?.querySelector('.chat-tool-activity-last-input')?.textContent?.trim() || '';
                const hasChevron = Boolean(chip?.querySelector('.chat-tool-activity-chevron'));
                const hasDetails = Boolean(document.querySelector('.chat-tool-activity-details'));
                return { hasError, lastInput, hasChevron, hasDetails };
              });
              expect(nonDevChecks.hasError, `[07e/${vp.key}] Expected has-error on non-dev summary`).toBe(true);
              expect(nonDevChecks.lastInput, `[07e/${vp.key}] Expected search pattern styles-light on non-dev summary`).toBe('styles-light');
              expect(nonDevChecks.hasChevron, `[07e/${vp.key}] Non-dev summary must have no chevron`).toBe(false);
              expect(nonDevChecks.hasDetails, `[07e/${vp.key}] Non-dev summary must stay collapsed`).toBe(false);
            }

            if (sc.id === '07f-chat-multigrid-expanded') {
              const gridStats = await page.evaluate(() => ({
                paneCount: document.querySelectorAll('.chat-user-media-pane').length,
                expandedCount: document.querySelectorAll('.chat-user-media-pane.is-expanded').length,
                overflowBtnCount: document.querySelectorAll('.chat-user-media-overflow-btn').length,
              }));
              expect(gridStats.paneCount, `[07f/${vp.key}] Expected 4/6/8/9 image panes`).toBeGreaterThanOrEqual(4);
              expect(gridStats.expandedCount, `[07f/${vp.key}] Expected 9-image pane expanded`).toBe(1);
              expect(gridStats.overflowBtnCount, `[07f/${vp.key}] Expected overflow toggle on 9-image grid`).toBe(1);
            }

            if (sc.id === '07g-mobile-multiline-composer' && vp.mobile) {
              if (!pro) {
                await page.screenshot({ path: join(auditShotDir, 'light-final-audit-mobile-multiline-composer.png'), fullPage: true });
                await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
                await waitFrame();
                await page.screenshot({ path: join(auditShotDir, 'dark-final-audit-mobile-multiline-composer.png'), fullPage: true });
                await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
                await waitFrame();
              }
              const mlProbe = await page.evaluate(() => {
                const multiline = document.querySelector('.controls-mobile-multiline');
                const wrapper = document.querySelector('.controls-wrapper') as HTMLElement | null;
                const actions = document.querySelector('.controls-composer-trailing-actions') as HTMLElement | null;
                const quickTriggers = document.querySelector('.controls-composer-quick-triggers') as HTMLElement | null;
                const composer = document.querySelector('.controls-composer') as HTMLElement | null;
                const r = actions?.getBoundingClientRect() ?? composer?.getBoundingClientRect();
                const pickActionsBgPoint = (target: HTMLElement | null, fallback: DOMRect | undefined) => {
                  if (!target && !fallback) return null;
                  const rect = target?.getBoundingClientRect() ?? fallback!;
                  const padBottom = target ? Number.parseFloat(getComputedStyle(target).paddingBottom || '0') : 0;
                  const candidates = [
                    ...(padBottom >= 4 ? [{ x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.bottom - padBottom / 2) }] : []),
                    { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) },
                    { x: Math.round(rect.left + 8), y: Math.round(rect.top + rect.height / 2) },
                  ];
                  for (const pt of candidates) {
                    const hit = document.elementFromPoint(pt.x, pt.y);
                    if (target && hit === target) {
                      return { x: pt.x, y: pt.y, right: rect.right, bottom: rect.bottom, hitIsActionsBg: true, hitTag: hit.tagName };
                    }
                  }
                  const fallbackPt = candidates[0]!;
                  const hit = document.elementFromPoint(fallbackPt.x, fallbackPt.y);
                  return { x: fallbackPt.x, y: fallbackPt.y, right: rect.right, bottom: rect.bottom, hitIsActionsBg: Boolean(target && hit === target), hitTag: hit?.tagName || 'null' };
                };
                const qtRect = quickTriggers?.getBoundingClientRect() ?? null;
                const actRect = actions?.getBoundingClientRect() ?? null;
                const readBlur = (el: HTMLElement | null, pseudo?: string) => {
                  if (!el) return '';
                  const c = getComputedStyle(el, pseudo);
                  return c.backdropFilter || (c as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || '';
                };
                const wrapperSelfBlur = readBlur(wrapper);
                const wrapperBorderTop = wrapper ? getComputedStyle(wrapper).borderTopColor : '';
                const wrapperBorderTopW = wrapper ? getComputedStyle(wrapper).borderTopWidth : '';
                const iosWrapperAfterBlur = readBlur(wrapper, '::after');
                const iosComposerBlur = readBlur(composer);
                const shortcutBtn = document.querySelector('.controls-wrapper .shortcut-btn') as HTMLElement | null;
                document.documentElement.removeAttribute('data-native-platform');
                const wrapperAfterBlur = readBlur(wrapper, '::after');
                const browserComposerBlur = readBlur(composer);
                const shortcutBtnBlur = readBlur(shortcutBtn);
                document.documentElement.classList.add('native-ios-mac');
                const iosMacBlur = readBlur(composer);
                document.documentElement.classList.remove('native-ios-mac');
                document.documentElement.classList.add('native-mac-desktop');
                const macDesktopBlur = readBlur(composer);
                document.documentElement.classList.remove('native-mac-desktop');
                document.documentElement.setAttribute('data-native-platform', 'ios');
                return {
                  hasMultiline: Boolean(multiline),
                  actionsBox: pickActionsBgPoint(actions, r),
                  quickTriggersRight: qtRect?.right ?? null,
                  trailingActionsLeft: actRect?.left ?? null,
                  wrapperSelfBlur,
                  wrapperBorderTop,
                  wrapperBorderTopW,
                  iosWrapperAfterBlur,
                  iosComposerBlur,
                  wrapperAfterBlur,
                  browserComposerBlur,
                  shortcutBtnBlur,
                  iosMacBlur,
                  macDesktopBlur,
                };
              });
              expect(mlProbe.hasMultiline, `[07g/${vp.key}] Expected .controls-mobile-multiline active`).toBe(true);
              expect(mlProbe.wrapperSelfBlur, `[07g/${vp.key}] .controls-wrapper itself must not hold backdropFilter (would trap fixed children)`).toBe('none');
              expect(mlProbe.iosWrapperAfterBlur, `[07g/${vp.key}] data-native-platform="ios" .controls-wrapper::after must disable backdropFilter`).toBe('none');
              expect(mlProbe.iosComposerBlur, `[07g/${vp.key}] data-native-platform="ios" .controls-composer must disable backdropFilter`).toBe('none');
              expect(mlProbe.wrapperAfterBlur, `[07g/${vp.key}] Normal mobile browser .controls-wrapper::after must carry Liquid Glass blur`).toMatch(/blur\(/);
              expect(mlProbe.browserComposerBlur, `[07g/${vp.key}] Normal mobile browser .controls-composer must carry Liquid Glass blur`).toMatch(/blur\(/);
              if (mlProbe.shortcutBtnBlur) {
                expect(mlProbe.shortcutBtnBlur, `[07g/${vp.key}] Child .shortcut-btn inside .controls-wrapper::after must not stack nested backdropFilter`).toBe('none');
              }
              expect(mlProbe.wrapperBorderTopW, `[07g/${vp.key}] Expected crisp hairline separator above .controls-wrapper`).toBe('1px');
              expect(mlProbe.wrapperBorderTop, `[07g/${vp.key}] .controls-wrapper top border must not revert to invisible white`).not.toMatch(/255,\s*255,\s*255/);
              expect(mlProbe.iosMacBlur, `[07g/${vp.key}] .native-ios-mac host must keep backdropFilter disabled`).toBe('none');
              expect(mlProbe.macDesktopBlur, `[07g/${vp.key}] .native-mac-desktop host must keep backdropFilter disabled`).toBe('none');
              expect(mlProbe.actionsBox, `[07g/${vp.key}] Missing multiline trailing actions rect`).not.toBeNull();
              expect(mlProbe.actionsBox!.hitIsActionsBg, `[07g/${vp.key}] Sample point must hit .controls-composer-trailing-actions bg, not ${mlProbe.actionsBox!.hitTag}`).toBe(true);
              if (mlProbe.quickTriggersRight !== null && mlProbe.trailingActionsLeft !== null) {
                expect(mlProbe.quickTriggersRight, `[07g/${vp.key}] Quick triggers overlap trailing actions`).toBeLessThanOrEqual(mlProbe.trailingActionsLeft + 0.5);
              }
              expect(mlProbe.actionsBox!.x).toBeGreaterThanOrEqual(0);
              expect(mlProbe.actionsBox!.x).toBeLessThan(vp.width);
              expect(mlProbe.actionsBox!.y).toBeGreaterThanOrEqual(0);
              expect(mlProbe.actionsBox!.y).toBeLessThan(vp.height);
              {
                const px = png.getRgb(mlProbe.actionsBox!.x, mlProbe.actionsBox!.y);
                expect(rgbLuminance(px), `[07g/${vp.key}] Trailing actions bar leaked dark bg at ${JSON.stringify(mlProbe.actionsBox)}: rgb(${px.join(',')})`).toBeGreaterThan(0.72);
              }

              // Expand mobile composer via .btn-input-expand and verify BOTH Light & Dark across full 844px and shrunk visual viewport (--vvh: 420px).
              await page.click('.btn-input-expand');
              await waitFrame();
              const assertExpandedReachable = async (themeLabel: 'light' | 'dark', maxHeight: number, tag: string) => {
                const probe = await page.evaluate((limitH) => {
                  const expanded = document.querySelector('.controls-composer.controls-composer-mobile-expanded') as HTMLElement | null;
                  const collapseBtn = document.querySelector('.controls-wrapper-mobile-expanded .btn-input-expand-floating') as HTMLElement | null;
                  const sendBtn = document.querySelector('.controls-composer-mobile-expanded .btn-send-embedded-compact') as HTMLElement | null;
                  const actions = document.querySelector('.controls-composer-trailing-actions') as HTMLElement | null;
                  const c = expanded ? getComputedStyle(expanded) : null;
                  const blur = c ? (c.backdropFilter || (c as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || '') : '';
                  const prevNativePlatform = document.documentElement.getAttribute('data-native-platform');
                  if (prevNativePlatform) document.documentElement.removeAttribute('data-native-platform');
                  const cBrowser = expanded ? getComputedStyle(expanded) : null;
                  const browserBlur = cBrowser ? (cBrowser.backdropFilter || (cBrowser as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || '') : '';
                  if (prevNativePlatform) document.documentElement.setAttribute('data-native-platform', prevNativePlatform);
                  const checkCenterHit = (el: HTMLElement | null) => {
                    if (!el) return { ok: false, reason: 'missing' };
                    const rect = el.getBoundingClientRect();
                    const cx = Math.round(rect.left + rect.width / 2);
                    const cy = Math.round(rect.top + rect.height / 2);
                    const hit = document.elementFromPoint(cx, cy);
                    const hitOk = Boolean(hit && (el === hit || el.contains(hit) || hit.contains(el)));
                    return {
                      ok: rect.top >= 0 && rect.left >= 0 && rect.bottom <= limitH + 1 && rect.right <= window.innerWidth + 1 && hitOk,
                      rect: { top: Math.round(rect.top), left: Math.round(rect.left), bottom: Math.round(rect.bottom), right: Math.round(rect.right) },
                      hitOk,
                      hitTag: hit?.tagName || 'null',
                      hitClass: typeof hit?.className === 'string' ? hit.className : '',
                    };
                  };
                  const expRect = expanded ? expanded.getBoundingClientRect() : null;
                  const actRect = actions?.getBoundingClientRect() ?? expRect;
                  const qtRect = document.querySelector('.controls-composer-quick-triggers')?.getBoundingClientRect() ?? null;
                  const actSample = (() => {
                    if (!actRect) return null;
                    const candidates = [
                      { x: Math.round(actRect.left + actRect.width / 2), y: Math.round(actRect.top + actRect.height / 2) },
                      { x: Math.round(actRect.left + 8), y: Math.round(actRect.top + actRect.height / 2) },
                    ];
                    for (const pt of candidates) {
                      const hit = document.elementFromPoint(pt.x, pt.y);
                      if (actions && hit === actions) {
                        return { x: pt.x, y: pt.y, top: actRect.top, bottom: actRect.bottom, left: actRect.left, right: actRect.right, hitIsActionsBg: true, hitTag: hit.tagName };
                      }
                    }
                    const fallbackPt = candidates[0]!;
                    const hit = document.elementFromPoint(fallbackPt.x, fallbackPt.y);
                    return { x: fallbackPt.x, y: fallbackPt.y, top: actRect.top, bottom: actRect.bottom, left: actRect.left, right: actRect.right, hitIsActionsBg: Boolean(actions && hit === actions), hitTag: hit?.tagName || 'null' };
                  })();
                  return {
                    hasExpanded: Boolean(expanded),
                    blur,
                    browserBlur,
                    expRect: expRect ? { top: Math.round(expRect.top), left: Math.round(expRect.left), bottom: Math.round(expRect.bottom), right: Math.round(expRect.right), height: Math.round(expRect.height) } : null,
                    collapseHit: checkCenterHit(collapseBtn),
                    sendHit: checkCenterHit(sendBtn),
                    actionsSample: actSample,
                    quickTriggersRight: qtRect?.right ?? null,
                    trailingActionsLeft: actRect?.left ?? null,
                  };
                }, maxHeight);
                expect(probe.hasExpanded, `[07g/${vp.key}/${tag}] Missing .controls-composer-mobile-expanded`).toBe(true);
                if (themeLabel === 'light') {
                  expect(probe.blur, `[07g/${vp.key}/${tag}] Native iOS expanded mobile composer must disable blur`).toBe('none');
                  expect(probe.browserBlur, `[07g/${vp.key}/${tag}] Normal browser expanded mobile composer missing Liquid Glass blur`).toMatch(/blur\(/);
                }
                expect(probe.expRect, `[07g/${vp.key}/${tag}] Missing expanded bounding box`).not.toBeNull();
                expect(probe.expRect!.top, `[07g/${vp.key}/${tag}] Expanded composer top out of viewport: ${JSON.stringify(probe.expRect)}`).toBeGreaterThanOrEqual(0);
                expect(probe.expRect!.left, `[07g/${vp.key}/${tag}] Expanded composer left out of viewport`).toBeGreaterThanOrEqual(0);
                expect(probe.expRect!.bottom, `[07g/${vp.key}/${tag}] Expanded composer pushed past visual viewport (${maxHeight}px): ${JSON.stringify(probe.expRect)}`).toBeLessThanOrEqual(maxHeight + 1);
                expect(probe.expRect!.right, `[07g/${vp.key}/${tag}] Expanded composer right out of viewport`).toBeLessThanOrEqual(vp.width + 1);
                expect(probe.collapseHit.ok, `[07g/${vp.key}/${tag}] Collapse button unreachable/occluded: ${JSON.stringify(probe.collapseHit)}`).toBe(true);
                expect(probe.sendHit.ok, `[07g/${vp.key}/${tag}] Send button unreachable/occluded: ${JSON.stringify(probe.sendHit)}`).toBe(true);
                expect(probe.actionsSample, `[07g/${vp.key}/${tag}] Missing actions sample point`).not.toBeNull();
                expect(probe.actionsSample!.x, `[07g/${vp.key}/${tag}] Sample X out of viewport`).toBeGreaterThanOrEqual(0);
                expect(probe.actionsSample!.x, `[07g/${vp.key}/${tag}] Sample X out of viewport`).toBeLessThan(vp.width);
                expect(probe.actionsSample!.y, `[07g/${vp.key}/${tag}] Sample Y out of visual viewport`).toBeGreaterThanOrEqual(0);
                expect(probe.actionsSample!.y, `[07g/${vp.key}/${tag}] Sample Y out of visual viewport`).toBeLessThan(maxHeight);
                return probe;
              };

              const expSnap = await collectDomSnapshot();
              expect(expSnap.contrastIssues, `[07g/${vp.key}] Expanded mobile composer contrast issues: ${JSON.stringify(expSnap.contrastIssues)}`).toEqual([]);
              const lightExpProbe = await assertExpandedReachable('light', vp.height, 'light-full');
              if (!pro) {
                expect(lightExpProbe.actionsSample!.hitIsActionsBg, `[07g/${vp.key}] Expanded sample must hit .controls-composer-trailing-actions bg, not ${lightExpProbe.actionsSample!.hitTag}`).toBe(true);
                if (lightExpProbe.quickTriggersRight !== null && lightExpProbe.trailingActionsLeft !== null) {
                  expect(lightExpProbe.quickTriggersRight, `[07g/${vp.key}] Expanded quick triggers overlap trailing actions`).toBeLessThanOrEqual(lightExpProbe.trailingActionsLeft + 0.5);
                }
                const expPng = decodePngPixels(await page.screenshot({ path: join(auditShotDir, 'light-final-audit-mobile-composer-expanded.png'), fullPage: true }));
                const epx = expPng.getRgb(lightExpProbe.actionsSample!.x, lightExpProbe.actionsSample!.y);
                expect(rgbLuminance(epx), `[07g/${vp.key}] Expanded composer trailing bar leaked dark bg: rgb(${epx.join(',')})`).toBeGreaterThan(0.72);
              }

              // Shrunk visual viewport (--vvh: 420px, simulating soft keyboard open) in Light & Dark
              await page.evaluate(() => { document.documentElement.style.setProperty('--vvh', '420px'); });
              await waitFrame();
              await assertExpandedReachable('light', 420, 'light-vvh420');

              await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
              await waitFrame();
              await assertExpandedReachable('dark', 420, 'dark-vvh420');

              await page.evaluate(() => { document.documentElement.style.removeProperty('--vvh'); });
              await waitFrame();
              await assertExpandedReachable('dark', vp.height, 'dark-full');
              if (!pro) {
                await page.screenshot({ path: join(auditShotDir, 'dark-final-audit-mobile-composer-expanded.png'), fullPage: true });
              }
              await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
              await waitFrame();
              await page.click('.btn-input-expand');
              await waitFrame();
            }

            if (sc.id === '07h-remote-mobile-keyboard-press') {
              const mouseLeft = page.locator('.remote-desktop-virtual-mouse [data-mouse-button="left"]');
              const mouseRight = page.locator('.remote-desktop-virtual-mouse [data-mouse-button="right"]');
              const mouseHandle = page.locator('.remote-desktop-virtual-mouse .remote-desktop-virtual-mouse-handle');
              const dpad = page.locator('.remote-desktop-combo-bar .remote-desktop-combo-dpad');
              const modBtn = page.locator('.remote-desktop-combo-modifiers button').first();
              const targetKey = page.locator('.remote-desktop-computer-keyboard-page').nth(1).locator('.remote-desktop-computer-keyboard-row button').first();

              const controls = [
                { name: 'left-mouse', loc: mouseLeft },
                { name: 'right-mouse', loc: mouseRight },
                { name: 'mouse-handle', loc: mouseHandle },
                { name: 'dpad', loc: dpad },
                { name: 'modifier', loc: modBtn },
                { name: 'keycap', loc: targetKey },
              ] as const;

              const tapLoc = async (loc: ReturnType<typeof page.locator>) => {
                const box = await loc.boundingBox();
                expect(box, `[07h/${vp.key}] Missing boundingBox`).not.toBeNull();
                expect(box!.x, `[07h/${vp.key}] Control clipped left offscreen: ${JSON.stringify(box)}`).toBeGreaterThanOrEqual(0);
                expect(box!.x + box!.width, `[07h/${vp.key}] Control clipped right offscreen: ${JSON.stringify(box)}`).toBeLessThanOrEqual(vp.width + 1);
                await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
                await page.mouse.down();
                await page.mouse.up();
              };

              const readState = (loc: ReturnType<typeof page.locator>) => loc.evaluate((el) => {
                const st = getComputedStyle(el);
                return {
                  hasClass: el.classList.contains('is-key-pressed'),
                  bg: st.backgroundColor,
                  bgImage: st.backgroundImage,
                  borderColor: st.borderColor,
                  fg: st.color,
                  transitionDuration: st.transitionDuration,
                  transform: st.transform,
                };
              });

              // 1. Reduced-motion=reduce check in Light + Dark across Left Click, Right Click, Mouse Handle, D-pad, Modifier, and Keycap
              for (const theme of ['light', 'dark'] as const) {
                await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
                await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
                await waitFrame();
                for (const ctrl of controls) {
                  const rest = await readState(ctrl.loc);
                  expect(rest.hasClass, `[07h/${vp.key}/${theme}/${ctrl.name}] Expected unpressed rest state`).toBe(false);
                  await tapLoc(ctrl.loc);
                  const pressed = await readState(ctrl.loc);
                  expect(pressed.hasClass, `[07h/${vp.key}/${theme}/${ctrl.name}] Missing .is-key-pressed on rapid tap`).toBe(true);
                  expect(pressed.transitionDuration, `[07h/${vp.key}/${theme}/${ctrl.name}] Press transitionDuration must be 0s`).toBe('0s');
                  expect(pressed.transform, `[07h/${vp.key}/${theme}/${ctrl.name}] reducedMotion:reduce must disable press transform`).toBe('none');
                  expect(`${pressed.bg}|${pressed.bgImage}|${pressed.borderColor}`, `[07h/${vp.key}/${theme}/${ctrl.name}] Pressed surface did not change from rest`).not.toBe(`${rest.bg}|${rest.bgImage}|${rest.borderColor}`);
                  if (ctrl.name !== 'mouse-handle' || theme === 'light') {
                    expect(pressed.fg, `[07h/${vp.key}/${theme}/${ctrl.name}] Pressed text contrast color mismatch`).toBe(
                      theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(3, 19, 29)',
                    );
                  }
                }
                await page.evaluate(() => new Promise((r) => setTimeout(r, 240)));
                for (const ctrl of controls) {
                  const cleared = await ctrl.loc.evaluate((el) => el.classList.contains('is-key-pressed'));
                  expect(cleared, `[07h/${vp.key}/${theme}/${ctrl.name}] Expected .is-key-pressed to clear after 180ms`).toBe(false);
                }
              }

              // 2. Verify actual rendered pixels of Light Mode virtual mouse drag handle at rest (no dark #246688 bleed)
              await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
              await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
              await waitFrame();
              const handleBox = await mouseHandle.boundingBox();
              expect(handleBox, `[07h/${vp.key}] Missing mouseHandle boundingBox`).not.toBeNull();
              expect(handleBox!.x).toBeGreaterThanOrEqual(0);
              expect(handleBox!.x + handleBox!.width).toBeLessThanOrEqual(vp.width + 1);
              expect(handleBox!.y).toBeGreaterThanOrEqual(0);
              expect(handleBox!.y + handleBox!.height).toBeLessThanOrEqual(vp.height + 1);
              {
                const restHandlePng = decodePngPixels(await page.screenshot({ fullPage: true }));
                const sampleX = Math.round(handleBox!.x + handleBox!.width * 0.25);
                const sampleY = Math.round(handleBox!.y + handleBox!.height / 2);
                const surroundRgb = restHandlePng.getRgb(sampleX, sampleY);
                expect(rgbLuminance(surroundRgb), `[07h/${vp.key}] Light mouse drag handle leaked dark radial bg at (${sampleX},${sampleY}): rgb(${surroundRgb.join(',')})`).toBeGreaterThan(0.72);
              }

              // 3. Normal motion + simultaneous active capture for Light & Dark visual review
              for (const theme of ['light', 'dark'] as const) {
                await page.emulateMedia({ colorScheme: theme, reducedMotion: 'no-preference' });
                await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
                await waitFrame();
                await tapLoc(mouseLeft);
                await tapLoc(dpad);
                await tapLoc(modBtn);
                await tapLoc(targetKey);
                const activeKey = await readState(targetKey);
                expect(activeKey.hasClass).toBe(true);
                expect(activeKey.transform, `[07h/${vp.key}/${theme}] Expected non-reduced motion scale transform`).not.toBe('none');
                if (vp.mobile && !pro) {
                  await page.screenshot({ path: join(auditShotDir, `${theme}-final-audit-remote-kb-active.png`), fullPage: true });
                }
                await page.evaluate(() => new Promise((r) => setTimeout(r, 240)));
                const cleared = await targetKey.evaluate((el) => el.classList.contains('is-key-pressed'));
                expect(cleared, `[07h/${vp.key}/${theme}] Expected .is-key-pressed to clear cleanly`).toBe(false);
              }

              // 4. Disabled state: clears active flash immediately and refuses new flashes on tap
              await tapLoc(mouseLeft);
              expect(await mouseLeft.evaluate((el) => el.classList.contains('is-key-pressed'))).toBe(true);
              await page.click('[data-testid="toggle-rd-mouse-enabled"]');
              await waitFrame();
              expect(await mouseLeft.evaluate((el) => el.disabled && !el.classList.contains('is-key-pressed')), `[07h/${vp.key}] Disabled state must clear .is-key-pressed`).toBe(true);
              await tapLoc(mouseRight);
              expect(await mouseRight.evaluate((el) => el.classList.contains('is-key-pressed')), `[07h/${vp.key}] Disabled mouse button must not flash`).toBe(false);
              await page.click('[data-testid="toggle-rd-mouse-enabled"]');
              await waitFrame();

              await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
              await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
              await waitFrame();
            }

            if (sc.id === '07i-chat-split-and-upload-progress') {
              const runSplitUploadCheck = async (themeLabel: 'light' | 'dark') => {
                const probe = await page.evaluate(() => {
                  const mediaPane = document.querySelector('.chat-user.chat-user-origin-user .chat-user-message-fold.has-split-layout.has-multi-images .chat-user-media-pane') as HTMLElement | null;
                  const textPane = document.querySelector('.chat-user.chat-user-origin-user .chat-user-message-fold.has-split-layout.has-multi-images .chat-user-text-pane') as HTMLElement | null;
                  const tiles = mediaPane
                    ? Array.from(mediaPane.querySelectorAll(':scope > .chat-local-image-preview')).filter((el) => getComputedStyle(el).display !== 'none').map((el) => el.getBoundingClientRect().toJSON())
                    : [];
                  const auditBtn = document.querySelector('.shortcut-btn-auto.shortcut-btn-auto-audit.shortcut-btn-auto-active') as HTMLElement | null;
                  const auditAfter = auditBtn ? getComputedStyle(auditBtn, '::after').backgroundImage + '|' + getComputedStyle(auditBtn, '::after').backgroundColor : '';
                  const pinsBg = document.querySelector('.message-pins-summary') ? getComputedStyle(document.querySelector('.message-pins-summary')!).backgroundColor : '';
                  const directChipColor = document.querySelector('.composer-upload-transport-direct') ? getComputedStyle(document.querySelector('.composer-upload-transport-direct')!).color : '';
                  const connectingChipColor = document.querySelector('.composer-upload-transport-connecting') ? getComputedStyle(document.querySelector('.composer-upload-transport-connecting')!).color : '';
                  const remoteIconColor = document.querySelector('.chat-remote-desktop-chip:not(.is-offline):not(.is-unknown) .chat-remote-desktop-icon')
                    ? getComputedStyle(document.querySelector('.chat-remote-desktop-chip:not(.is-offline):not(.is-unknown) .chat-remote-desktop-icon')!).color
                    : '';
                  return {
                    hasSplitMulti: Boolean(mediaPane && textPane),
                    mediaRect: mediaPane ? mediaPane.getBoundingClientRect().toJSON() : null,
                    textRect: textPane ? textPane.getBoundingClientRect().toJSON() : null,
                    tiles,
                    auditAfter,
                    pinsBg,
                    directChipColor,
                    connectingChipColor,
                    remoteIconColor,
                  };
                });
                expect(probe.hasSplitMulti, `[07i/${vp.key}/${themeLabel}] Missing 2-image split layout`).toBe(true);
                expect(probe.tiles, `[07i/${vp.key}/${themeLabel}] Expected 2 visible media tiles`).toHaveLength(2);
                expect(probe.mediaRect!.height, `[07i/${vp.key}/${themeLabel}] Split 2-image mediaPane height exceeded 120px: ${probe.mediaRect!.height}`).toBeLessThanOrEqual(120);
                expect(Math.abs(probe.tiles[0]!.top - probe.tiles[1]!.top), `[07i/${vp.key}/${themeLabel}] 2 portrait images stacked vertically instead of 2 columns: ${JSON.stringify(probe.tiles)}`).toBeLessThanOrEqual(2);
                expect(probe.tiles[1]!.left, `[07i/${vp.key}/${themeLabel}] Tile #2 not right of Tile #1`).toBeGreaterThan(probe.tiles[0]!.left);
                expect(probe.textRect!.left, `[07i/${vp.key}/${themeLabel}] Text pane not right of mediaPane`).toBeGreaterThanOrEqual(probe.mediaRect!.right - 1);
                if (themeLabel === 'light') {
                  expect(probe.auditAfter, `[07i/${vp.key}] Audit pill ::after fell back to dark purple/slate`).not.toMatch(/35,\s*15,\s*51|15,\s*23,\s*42/);
                  expect(probe.pinsBg, `[07i/${vp.key}] Pins summary leaked dark brown bg`).not.toMatch(/69,\s*39,\s*5|120,\s*53,\s*15/);
                  expect(probe.directChipColor, `[07i/${vp.key}] Upload direct chip leaked light neon green`).toBe('rgb(22, 101, 52)');
                  expect(probe.connectingChipColor, `[07i/${vp.key}] Upload connecting chip leaked pale cyan`).toBe('rgb(3, 105, 161)');
                  expect(probe.remoteIconColor, `[07i/${vp.key}] Online remote desktop icon leaked #6ee7b7`).toBe('rgb(4, 120, 87)');
                }
              };
              await page.evaluate(() => { document.documentElement.setAttribute('data-native-platform', 'ios'); });
              await waitFrame();
              await runSplitUploadCheck('light');
              if (!pro) {
                await page.screenshot({ path: join(auditShotDir, vp.mobile ? 'light-final-audit-07i-split-upload-mobile.png' : 'light-final-audit-07i-split-upload-desktop.png'), fullPage: true });
              }
              await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
              await waitFrame();
              await runSplitUploadCheck('dark');
              if (!pro && vp.mobile) {
                await page.screenshot({ path: join(auditShotDir, 'dark-final-audit-07i-split-upload-mobile.png'), fullPage: true });
              }
              await page.evaluate(() => {
                document.documentElement.dataset.theme = 'light';
                document.documentElement.removeAttribute('data-native-platform');
              });
              await waitFrame();
            }

            if (sc.id === '17-modals-new-session-install') {
              const sels17 = vp.mobile
                ? ['.session-launch-dialog']
                : [
                    '.session-launch-dialog',
                    '.session-agent-card-row.has-install',
                    '[data-testid="session-agent-install-codex-sdk"]',
                    '[data-testid="session-agent-install-progress-qoder-sdk"]',
                    '[data-testid="session-agent-install-copilot-sdk"].is-retry',
                  ];
              const vis17 = await assertTargetsVisiblyRendered(sels17);
              expect(vis17.every((r) => r.ok), `[17/${vp.key}] AgentInstallControl states missing or occluded: ${JSON.stringify(vis17)}`).toBe(true);
              const dom17 = await page.evaluate(() => ({
                installBtn: Boolean(document.querySelector('[data-testid="session-agent-install-codex-sdk"]')),
                progressBar: Boolean(document.querySelector('[data-testid="session-agent-install-progress-qoder-sdk"]')),
                retryBtn: Boolean(document.querySelector('[data-testid="session-agent-install-copilot-sdk"].is-retry')),
              }));
              expect(dom17.installBtn && dom17.progressBar && dom17.retryBtn, `[17/${vp.key}] Missing install control DOM states: ${JSON.stringify(dom17)}`).toBe(true);
            }

            if (sc.id === '08-subsession-daemon-settings') {
              const vis08 = await assertTargetsVisiblyRendered(['.mobile-server-menu', '.mobile-server-menu-shared .shared-entry-row']);
              expect(vis08.every((r) => r.ok), `[08/${vp.key}] MobileServerMenu or invite entry offscreen/clipped/occluded: ${JSON.stringify(vis08)}`).toBe(true);
              for (const hit of vis08) {
                if (hit.cx != null && hit.docY != null) {
                  const bg = png.getRgb(hit.cx, hit.docY);
                  expect(rgbLuminance(bg), `[08/${vp.key}] MobileServerMenu pixel at (${hit.cx},${hit.docY}) not light: rgb(${bg.join(',')})`).toBeGreaterThan(0.5);
                }
              }
            }

            if (sc.id === '08b-daemon-stats-modal') {
              const vis08b = await assertTargetsVisiblyRendered(['.daemon-details-panel', '.daemon-details-disk']);
              expect(vis08b.every((r) => r.ok), `[08b/${vp.key}] DaemonStatsModal disks missing/occluded: ${JSON.stringify(vis08b)}`).toBe(true);
            }

            if (sc.id === '09-peer-skills-supervision') {
              const vis09 = await assertTargetsVisiblyRendered([
                '.shortcut-btn-auto.shortcut-btn-auto-audit',
                '.menu-dropdown-auto',
                '.menu-dropdown-auto .menu-item.menu-item-active',
                '.peer-audit-chooser',
              ]);
              expect(vis09.every((r) => r.ok), `[09/${vp.key}] Supervised-audit button/dropdown/chooser occluded/clipped: ${JSON.stringify(vis09)}`).toBe(true);
              const supMeta = await page.evaluate(() => ({
                activeItemText: document.querySelector('.menu-dropdown-auto .menu-item.menu-item-active')?.textContent?.trim() || '',
                allItems: Array.from(document.querySelectorAll('.menu-dropdown-auto .menu-item')).map((el) => el.textContent?.trim() || ''),
              }));
              expect(
                supMeta.activeItemText.includes('监督+审计') || /Supervised\s*\+\s*Audit/i.test(supMeta.activeItemText),
                `[09/${vp.key}] Expected active menu item to be Supervised+Audit, got: ${JSON.stringify(supMeta)}`,
              ).toBe(true);
            }

            if (sc.id === '06b-file-browser-diff') {
              const fbTabCheck = await page.evaluate(() => {
                const tabsWrap = document.querySelector('.fb-panel-tabs') as HTMLElement | null;
                const activeTab = document.querySelector('.fb-panel-tab.active') as HTMLElement | null;
                const inactiveTab = document.querySelector('.fb-panel-tab:not(.active)') as HTMLElement | null;
                if (!tabsWrap || !activeTab || !inactiveTab) return { found: false };
                const as = getComputedStyle(activeTab);
                const is = getComputedStyle(inactiveTab);
                const ws = getComputedStyle(tabsWrap);
                return {
                  found: true,
                  wrapBg: ws.backgroundColor,
                  activeBg: as.backgroundImage + '|' + as.backgroundColor,
                  inactiveBg: is.backgroundImage + '|' + is.backgroundColor,
                  activeBorderBottom: as.borderBottomColor,
                  activeBorderBottomWidth: as.borderBottomWidth,
                  activeColor: as.color,
                };
              });
              expect(fbTabCheck.found, `[06b/${vp.key}] Missing .fb-panel-tabs active/inactive buttons`).toBe(true);
              expect(fbTabCheck.activeBorderBottom, `[06b/${vp.key}] Active .fb-panel-tab must have vivid #0284c7 bottom highlight`).toBe('rgb(2, 132, 199)');
              expect(fbTabCheck.activeBorderBottomWidth, `[06b/${vp.key}] Active .fb-panel-tab bottom underline width`).toBe('3px');
              expect(fbTabCheck.activeBg, `[06b/${vp.key}] Active .fb-panel-tab background must differ clearly from inactive tab`).not.toBe(fbTabCheck.inactiveBg);
              expect(fbTabCheck.activeColor, `[06b/${vp.key}] Active .fb-panel-tab color must be vivid sky blue`).toBe('rgb(3, 105, 161)');
            }

            if (sc.id === '08-subsession-daemon-settings') {
              const subcardCheck = await page.evaluate(() => {
                const card = document.querySelector('.subcard, .subsession-card:not(.subsession-card-rail)') as HTMLElement | null;
                if (!card) return { found: false };
                const cs = getComputedStyle(card);
                return {
                  found: true,
                  isSubcard: card.classList.contains('subcard'),
                  borderTopWidth: cs.borderTopWidth,
                  borderLeftWidth: cs.borderLeftWidth,
                  borderTopColor: cs.borderTopColor,
                  borderRadius: cs.borderTopLeftRadius,
                  overflow: cs.overflow,
                };
              });
              if (subcardCheck.found) {
                if (subcardCheck.isSubcard) {
                  expect(subcardCheck.borderTopWidth, `[08/${vp.key}] .subcard top border must match 1px side borders`).toBe(subcardCheck.borderLeftWidth);
                  expect(subcardCheck.borderRadius, `[08/${vp.key}] .subcard rounded corner`).toBe('10px');
                  expect(subcardCheck.overflow, `[08/${vp.key}] .subcard overflow visible for resize handle`).toBe('visible');
                } else {
                  expect(subcardCheck.borderTopColor, `[08/${vp.key}] .subsession-card must preserve colored accent`).not.toBe('rgba(15, 23, 42, 0.12)');
                }
              }
            }

            if (sc.id === '09f-sidebar-pinned') {
              const targetSel = vp.mobile ? '.mobile-sidebar-panel' : '.sidebar-panel';
              const vis09f = await assertTargetsVisiblyRendered([targetSel, '.sidebar-pinned-panel']);
              expect(vis09f.every((r) => r.ok), `[09f/${vp.key}] Sidebar/pinned missing or occluded: ${JSON.stringify(vis09f)}`).toBe(true);
              const handleProbe = await page.evaluate(() => {
                const pinnedHandle = document.querySelector('.sidebar-pinned-resize-handle') as HTMLElement | null;
                const sidebarHandle = document.querySelector('.sidebar-resize-handle') as HTMLElement | null;
                if (!pinnedHandle) return { found: false };
                const hs = getComputedStyle(pinnedHandle);
                const hb = getComputedStyle(pinnedHandle, '::before');
                const hr = pinnedHandle.getBoundingClientRect();
                const sAfter = sidebarHandle ? getComputedStyle(sidebarHandle, '::after') : null;
                return {
                  found: true,
                  height: hr.height,
                  bgImage: hs.backgroundImage,
                  borderTop: hs.borderTopColor,
                  beforeContent: hb.content,
                  beforeWidth: Number.parseFloat(hb.width || '0'),
                  beforeHeight: Number.parseFloat(hb.height || '0'),
                  beforeBg: hb.backgroundColor,
                  sidebarAfterBg: sAfter ? sAfter.backgroundColor : null,
                };
              });
              expect(handleProbe.found, `[09f/${vp.key}] Missing .sidebar-pinned-resize-handle`).toBe(true);
              expect(handleProbe.height, `[09f/${vp.key}] Expected visible resize handle height >= 8px`).toBeGreaterThanOrEqual(8);
              expect(handleProbe.beforeContent, `[09f/${vp.key}] Expected permanent ::before grip pill`).not.toBe('none');
              expect(handleProbe.beforeWidth, `[09f/${vp.key}] Expected visible grip pill width >= 30px`).toBeGreaterThanOrEqual(30);
              expect(handleProbe.beforeHeight, `[09f/${vp.key}] Expected visible grip pill height >= 2.5px`).toBeGreaterThanOrEqual(2.5);
              expect(handleProbe.beforeBg, `[09f/${vp.key}] Grip pill must use dark slate contrast instead of white`).toContain('15, 23, 42');
              expect(handleProbe.borderTop, `[09f/${vp.key}] Expected hairline separator on pinned resize handle`).toContain('15, 23, 42');
              if (!vp.mobile) {
                expect(handleProbe.sidebarAfterBg, `[09f/${vp.key}] Expected visible .sidebar-resize-handle::after grip`).toContain('15, 23, 42');
              }
            }

            if (sc.id === '09i-agent-skills') {
              const vis09i = await assertTargetsVisiblyRendered(['.capabilities-panel']);
              expect(vis09i.every((r) => r.ok), `[09i/${vp.key}] AgentSkillsPanel occluded/clipped: ${JSON.stringify(vis09i)}`).toBe(true);
            }

            if (sc.id === '09b-cron-manager') {
              const vis09b = await assertTargetsVisiblyRendered(['.cron-manager', '.cron-task-card']);
              expect(vis09b.every((r) => r.ok), `[09b/${vp.key}] CronManager/task card occluded/clipped: ${JSON.stringify(vis09b)}`).toBe(true);
              const cronText = await page.evaluate(() => document.body.innerText || '');
              expect(cronText, `[09b/${vp.key}] Cron task Contrast Watch missing`).toContain('Contrast Watch');
            }

            if (sc.id === '09g-discussions-p2p') {
              const overflow = await page.evaluate(() => ({
                scrollWidth: document.documentElement.scrollWidth,
                innerWidth: window.innerWidth,
              }));
              expect(overflow.scrollWidth, `[09g/${vp.key}] Horizontal overflow cropped page: ${JSON.stringify(overflow)}`).toBeLessThanOrEqual(overflow.innerWidth + 2);
              const segAudit = await page.evaluate((isMobile) => {
                const segStates = ['is-done', 'is-active', 'is-pending'];
                const segBgs = segStates.map((st) => {
                  const el = document.querySelector(`.discussions-progress-segment.${st}`);
                  if (!el) return null;
                  const cs = getComputedStyle(el);
                  const idx = el.querySelector('.discussions-progress-segment-index');
                  return { st, bg: cs.backgroundColor, fg: idx ? getComputedStyle(idx).color : '' };
                });
                const nodeStates = ['is-done', 'is-skipped', 'is-active', 'is-pending'];
                const nodeBgs = nodeStates.map((st) => {
                  const el = document.querySelector(`.discussions-progress-node.${st}`);
                  if (!el) return null;
                  const cs = getComputedStyle(el);
                  return { st, bg: cs.backgroundColor, fg: cs.color, border: cs.borderTopColor };
                });
                const mobileCard = Boolean(document.querySelector('.discussions-progress-card-mobile'));
                const mobileActiveNode = Boolean(document.querySelector('.discussions-progress-node.is-active'));
                const hasLoadedDisc = document.querySelectorAll('.discussions-list-item, .discussions-file-preview').length > 0 && !document.querySelector('.discussions-loading');
                return { isMobile, segBgs, nodeBgs, mobileCard, mobileActiveNode, hasLoadedDisc };
              }, vp.mobile);
              expect(segAudit.hasLoadedDisc, `[09g/${vp.key}] DiscussionsPage still loading or empty`).toBe(true);
              if (!vp.mobile) {
                expect(segAudit.segBgs.every((x) => x !== null), `[09g/${vp.key}] Missing desktop segment states: ${JSON.stringify(segAudit.segBgs)}`).toBe(true);
                const distinctSegBgs = new Set(segAudit.segBgs.map((x) => x!.bg));
                expect(distinctSegBgs.size, `[09g/${vp.key}] Desktop segment fills collapsed to identical background: ${JSON.stringify(segAudit.segBgs)}`).toBe(3);
                expect(segAudit.nodeBgs.every((x) => x !== null), `[09g/${vp.key}] Missing desktop node states: ${JSON.stringify(segAudit.nodeBgs)}`).toBe(true);
                const distinctNodeStyles = new Set(segAudit.nodeBgs.map((x) => `${x!.bg}|${x!.fg}|${x!.border}`));
                expect(distinctNodeStyles.size, `[09g/${vp.key}] Desktop node states collapsed: ${JSON.stringify(segAudit.nodeBgs)}`).toBe(4);
              } else {
                expect(segAudit.mobileCard, `[09g/${vp.key}] Missing mobile ultra-compact progress card`).toBe(true);
                expect(segAudit.mobileActiveNode, `[09g/${vp.key}] Missing mobile active progress node`).toBe(true);
              }
            }

            if (sc.id === '09h-usage-page') {
              const usageAudit = await page.evaluate(() => ({
                scrollWidth: document.documentElement.scrollWidth,
                innerWidth: window.innerWidth,
                hasTotals: (document.body.innerText || '').includes('33,800'),
              }));
              expect(usageAudit.hasTotals, `[09h/${vp.key}] Usage totals missing`).toBe(true);
              expect(usageAudit.scrollWidth, `[09h/${vp.key}] Usage horizontal overflow cropped page: ${JSON.stringify(usageAudit)}`).toBeLessThanOrEqual(usageAudit.innerWidth + 2);
            }

            if (sc.id === '09c-shared-context-memory') {
              const bodyText = await page.evaluate(() => document.body.innerText || '');
              expect(bodyText, `[09c/${vp.key}] SharedContext processing error leaked`).not.toContain('无法加载此服务器的处理设置');
              const vis09c = await assertTargetsVisiblyRendered(['.shared-context-shell-tech', '.shared-context-hero-tech', '.shared-context-tab-tech.is-active']);
              expect(vis09c.every((r) => r.ok), `[09c/${vp.key}] SharedContext memory targets failed hit-test: ${JSON.stringify(vis09c)}`).toBe(true);
            }

            if (sc.id === '09d-shared-context-mcp') {
              const mcpAudit = await page.evaluate(() => ({
                activeTabText: document.querySelector('.shared-context-tab-tech.is-active')?.textContent?.trim() || '',
                hasCapabilities: Boolean(document.querySelector('.shared-context-capability-panel, .capabilities-panel')),
                hasProviderCard: (document.body.innerText || '').includes('claude-code-sdk') || (document.body.innerText || '').includes('search_memory'),
                hasLoadedServer: (document.body.innerText || '').includes('context7') && !(document.body.innerText || '').includes('加载中...'),
              }));
              expect(mcpAudit.activeTabText, `[09d/${vp.key}] Did not switch to MCP tab`).toBe('MCP');
              expect(mcpAudit.hasCapabilities && mcpAudit.hasProviderCard && mcpAudit.hasLoadedServer, `[09d/${vp.key}] MCP panel missing content or stuck loading: ${JSON.stringify(mcpAudit)}`).toBe(true);
            }

            if (sc.id === '09e-team-management') {
              const teamAudit = await page.evaluate(() => ({
                hasTeamText: (document.body.innerText || '').includes('Core Platform Team'),
                hasMember: (document.body.innerText || '').includes('Alice') || (document.body.innerText || '').includes('alice'),
              }));
              expect(teamAudit.hasTeamText && teamAudit.hasMember, `[09e/${vp.key}] Team panel missing loaded team/member data: ${JSON.stringify(teamAudit)}`).toBe(true);
            }

            if (sc.id === '15b-voice-hold-hud') {
              const closeHit = await assertTargetsVisiblyRendered(['.voice-hold-hud-close']);
              expect(closeHit.every((r) => r.ok), `[15b/${vp.key}] VoiceHoldHud close button occluded/offscreen: ${JSON.stringify(closeHit)}`).toBe(true);
              const hudGeom = await page.evaluate(() => {
                const hud = document.querySelector('.voice-hold-hud') as HTMLElement | null;
                const atmo = document.querySelector('.voice-hold-hud-atmosphere') as HTMLElement | null;
                const hudCs = hud ? getComputedStyle(hud) : null;
                const hudBlur = hudCs ? (hudCs.backdropFilter || (hudCs as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || '') : '';
                const prevNativePlatform = document.documentElement.getAttribute('data-native-platform');
                if (prevNativePlatform) document.documentElement.removeAttribute('data-native-platform');
                const hudBrowserCs = hud ? getComputedStyle(hud) : null;
                const hudBrowserBlur = hudBrowserCs ? (hudBrowserCs.backdropFilter || (hudBrowserCs as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || '') : '';
                if (prevNativePlatform) document.documentElement.setAttribute('data-native-platform', prevNativePlatform);
                const atmoBgImg = atmo ? getComputedStyle(atmo).backgroundImage : '';
                const hudZ = hudCs ? Number(hudCs.zIndex) : 0;
                const items = ['.voice-hold-hud', '.voice-hold-hud-card', '.voice-hold-hud-transcript', '.voice-hold-zone-send.is-active', '.voice-hold-zone-send .voice-hold-zone-label']
                  .map((sel) => {
                    const el = document.querySelector(sel) as HTMLElement | null;
                    if (!el) return { sel, ok: false, reason: 'missing' };
                    const cs = getComputedStyle(el);
                    const r = el.getBoundingClientRect();
                    const inVp = r.width >= 8 && r.height >= 8 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1;
                    const vis = cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05;
                    return { sel, ok: inVp && vis, inVp, vis, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)] };
                  });
                return {
                  hudZ,
                  hudBlur,
                  hudBrowserBlur,
                  atmoBgImg,
                  hasRealAurora: Boolean(document.querySelector('.voice-hold-hud-aurora') && document.querySelector('.voice-hold-hud[data-phase="recording"]')),
                  items,
                };
              });
              expect(hudGeom.hudZ, `[15b/${vp.key}] VoiceHoldHud z-index dropped`).toBeGreaterThanOrEqual(2147483022);
              if (vp.mobile || pro) {
                expect(hudGeom.hudBlur, `[15b/${vp.key}/pro=${pro}] Native iOS / Mac desktop host must disable backdropFilter`).toBe('none');
              } else {
                expect(hudGeom.hudBlur, `[15b/${vp.key}/pro=${pro}] VoiceHoldHud missing Liquid Glass blur`).toMatch(/blur\(/);
              }
              if (vp.mobile) {
                expect(hudGeom.hudBrowserBlur, `[15b/${vp.key}/pro=${pro}] Normal mobile browser VoiceHoldHud missing Liquid Glass blur`).toMatch(/blur\(/);
              }
              expect(hudGeom.atmoBgImg, `[15b/${vp.key}] VoiceHoldHud atmosphere missing gradient`).toMatch(/gradient\(/);
              expect(hudGeom.hasRealAurora, `[15b/${vp.key}] Missing real VoiceHoldHud aurora/recording portal`).toBe(true);
              expect(hudGeom.items.every((x) => x.ok), `[15b/${vp.key}] Real VoiceHoldHud elements offscreen/hidden: ${JSON.stringify(hudGeom.items)}`).toBe(true);

              if (vp.mobile && !pro) {
                const anchor = await page.evaluate(() => (window as unknown as { __voiceHudAnchor?: { x: number; y: number } }).__voiceHudAnchor ?? null);
                if (anchor) {
                  const readZoneGlass = () => page.evaluate(() => {
                    const hud = document.querySelector('.voice-hold-hud') as HTMLElement | null;
                    const atmo = document.querySelector('.voice-hold-hud-atmosphere') as HTMLElement | null;
                    const cs = hud ? getComputedStyle(hud) : null;
                    const blur = cs ? (cs.backdropFilter || (cs as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || '') : '';
                    const prevNativePlatform = document.documentElement.getAttribute('data-native-platform');
                    if (prevNativePlatform) document.documentElement.removeAttribute('data-native-platform');
                    const browserCs = hud ? getComputedStyle(hud) : null;
                    const browserBlur = browserCs ? (browserCs.backdropFilter || (browserCs as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || '') : '';
                    if (prevNativePlatform) document.documentElement.setAttribute('data-native-platform', prevNativePlatform);
                    return {
                      blur,
                      browserBlur,
                      atmoBgImg: atmo ? getComputedStyle(atmo).backgroundImage : '',
                    };
                  });

                  await page.mouse.move(Math.max(4, anchor.x - 70), anchor.y);
                  await page.waitForSelector('.voice-hold-hud-zone-cancel', { timeout: 3000 });
                  await waitFrame();
                  const cancelGlass = await readZoneGlass();
                  expect(cancelGlass.blur, `[15b/${vp.key}/cancel] Native iOS VoiceHoldHud must disable blur`).toBe('none');
                  expect(cancelGlass.browserBlur, `[15b/${vp.key}/cancel] Normal mobile browser VoiceHoldHud missing blur`).toMatch(/blur\(/);
                  expect(cancelGlass.atmoBgImg, `[15b/${vp.key}/cancel] Atmosphere missing gradient`).toMatch(/gradient\(/);
                  await page.screenshot({ path: join(auditShotDir, 'light-final-audit-voice-hud-cancel.png'), fullPage: true });
                  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
                  await waitFrame();
                  await page.screenshot({ path: join(auditShotDir, 'dark-final-audit-voice-hud-cancel.png'), fullPage: true });
                  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });

                  await page.mouse.move(anchor.x + 70, anchor.y);
                  await page.waitForSelector('.voice-hold-hud-zone-edit', { timeout: 3000 });
                  await waitFrame();
                  const editGlass = await readZoneGlass();
                  expect(editGlass.blur, `[15b/${vp.key}/edit] Native iOS VoiceHoldHud must disable blur`).toBe('none');
                  expect(editGlass.browserBlur, `[15b/${vp.key}/edit] Normal mobile browser VoiceHoldHud missing blur`).toMatch(/blur\(/);
                  expect(editGlass.atmoBgImg, `[15b/${vp.key}/edit] Atmosphere missing gradient`).toMatch(/gradient\(/);
                  await page.screenshot({ path: join(auditShotDir, 'light-final-audit-voice-hud-edit.png'), fullPage: true });
                  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
                  await waitFrame();
                  await page.screenshot({ path: join(auditShotDir, 'dark-final-audit-voice-hud-edit.png'), fullPage: true });
                  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });

                  await page.mouse.move(anchor.x, anchor.y);
                  await waitFrame();
                }
              }
            }

            if (sc.id === '14-modals-session-settings') {
              const s14 = await page.evaluate(() => {
                const roleSelects = document.querySelectorAll('[data-testid^="supervision-execution-pool-role-"]');
                const addBtns = document.querySelectorAll('.session-settings-pool-add');
                const saveBtn = document.querySelector('.session-settings-footer .btn-primary') as HTMLButtonElement | null;
                return {
                  roleCount: roleSelects.length,
                  addCount: addBtns.length,
                  saveDisabled: Boolean(saveBtn?.disabled),
                  saveOpacity: saveBtn ? Number(getComputedStyle(saveBtn).opacity) : 0,
                  saveBg: saveBtn ? getComputedStyle(saveBtn).backgroundColor : '',
                };
              });
              expect(s14.roleCount, `[14/${vp.key}] Missing pool role selects`).toBeGreaterThan(0);
              expect(s14.addCount, `[14/${vp.key}] Missing pool + buttons`).toBeGreaterThan(0);
              expect(s14.saveDisabled, `[14/${vp.key}] Expected disabled Save button test`).toBe(true);
              expect(s14.saveOpacity, `[14/${vp.key}] Disabled Save button uses opacity dimming`).toBe(1);
            }

            assertSameScrollState(scrollAtCapture, await readScrollState(), `${sc.id}/${vp.key}/pro=${pro}`);

            if (sc.isDarkStageOnly) {
              expect(lightSnap.darkStageMetrics.length).toBeGreaterThan(0);
              for (const m of lightSnap.darkStageMetrics) {
                expect(m.bgLum, `[${sc.id}/${vp.key}] dark stage ${m.sel} lightened`).toBeLessThan(0.15);
                expect(m.textContrast, `[${sc.id}/${vp.key}] dark stage ${m.sel} low contrast`).toBeGreaterThanOrEqual(4.5);
              }
              const rdLightAudit = await page.evaluate(() => {
                const lumOf = (sel: string) => {
                  const el = document.querySelector(sel);
                  if (!el) return null;
                  const cs = getComputedStyle(el);
                  const parse = (c: string) => {
                    const m = c.match(/rgba?\(([^)]+)\)/);
                    if (!m) return [0, 0, 0, 0];
                    const p = m[1].split(',').map((s) => Number.parseFloat(s.trim()));
                    return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0, p[3] ?? 1];
                  };
                  const chain: number[][] = [];
                  let cur: Element | null = el;
                  while (cur) {
                    chain.push(parse(getComputedStyle(cur).backgroundColor));
                    cur = cur.parentElement;
                  }
                  let out = [255, 255, 255];
                  for (let i = chain.length - 1; i >= 0; i--) {
                    const [r, g, b, a] = chain[i];
                    out = [r * a + out[0] * (1 - a), g * a + out[1] * (1 - a), b * a + out[2] * (1 - a)];
                  }
                  const f = (v: number) => {
                    const s = v / 255;
                    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
                  };
                  return 0.2126 * f(out[0]) + 0.7152 * f(out[1]) + 0.0722 * f(out[2]);
                };
                const disabledBtn = document.querySelector('.remote-desktop-toolbar button:disabled');
                const videoEl = document.querySelector('.remote-desktop-stage video');
                return {
                  safeArea: lumOf('.remote-desktop-floating-shell .floating-panel-safe-area'),
                  header: lumOf('.remote-desktop-header'),
                  toolbar: lumOf('.remote-desktop-toolbar'),
                  stage: lumOf('.remote-desktop-stage'),
                  footer: lumOf('.remote-desktop-footer'),
                  fileDrawer: lumOf('.remote-desktop-file-drawer'),
                  fbPanel: lumOf('.remote-desktop-remote-browser > .fb-panel'),
                  tabbar: lumOf('.remote-desktop-workspace-tabbar'),
                  wallTileTitle: lumOf('.remote-desktop-wall-tile-title'),
                  placeholder: lumOf('.remote-desktop-stage-placeholder'),
                  disabledOpacity: disabledBtn ? Number(getComputedStyle(disabledBtn).opacity) : -1,
                  videoBg: videoEl ? getComputedStyle(videoEl).backgroundColor : '',
                };
              });
              for (const [k, v] of Object.entries(rdLightAudit)) {
                if (k === 'disabledOpacity') {
                  expect(v, `[${sc.id}/${vp.key}] RD disabled button uses opacity dimming`).toBe(1);
                } else if (k === 'videoBg') {
                  expect(v, `[${sc.id}/${vp.key}] RD <video> container must be transparent in light mode`).toBe('rgba(0, 0, 0, 0)');
                } else {
                  expect(v, `[${sc.id}/${vp.key}] Missing RD element ${k}`).not.toBeNull();
                  expect(v as number, `[${sc.id}/${vp.key}] RD surface ${k} remained dark in light mode (${v})`).toBeGreaterThan(0.65);
                }
              }
            }
            for (const iss of lightSnap.contrastIssues) {
              allContrastIssues.push({ scene: sc.id, viewport: vp.key, pro, ...iss });
            }
            for (const dsi of lightSnap.darkSurfaceIssues) {
              allDarkSurfaceIssues.push({ scene: sc.id, viewport: vp.key, pro, ...dsi });
            }
          }
        }
      }

      // Counterexample regression checks proving detectors catch:
      // 1) opacity dimming, 2) dark-surface leaks, 3) identical 4-state segment fills,
      // 4) offscreen/clipped menus, and 5) occluded targets covered by an overlay.
      await page.mouse.up().catch(() => {});
      await page.setViewportSize({ width: 800, height: 600 });
      await page.evaluate(() => {
        const root = document.getElementById('scene-root')!;
        root.innerHTML = '';
        document.documentElement.dataset.theme = 'light';
        const badBtn = document.createElement('button');
        badBtn.textContent = 'Disabled Opacity Regression';
        badBtn.style.cssText = 'opacity:0.46;background:#0284c7;color:#ffffff;padding:8px 14px;';
        const badCard = document.createElement('div');
        badCard.className = 'demo-card';
        badCard.textContent = 'Dark Card Regression';
        badCard.style.cssText = 'background:#080b10;color:#ffffff;padding:12px;';
        const segWrap = document.createElement('div');
        segWrap.className = 'discussions-progress-bar';
        for (const st of ['is-done', 'is-active', 'is-skipped', 'is-pending']) {
          const seg = document.createElement('div');
          seg.className = `discussions-progress-segment ${st}`;
          seg.style.cssText = 'width:40px;height:14px;';
          segWrap.appendChild(seg);
        }
        const offscreenMenu = document.createElement('div');
        offscreenMenu.id = 'offscreen-menu-counterexample';
        offscreenMenu.className = 'mobile-server-menu';
        offscreenMenu.style.cssText = 'position:absolute;top:-320px;left:0;width:240px;height:160px;';
        const occludedTarget = document.createElement('div');
        occludedTarget.id = 'occluded-card-counterexample';
        occludedTarget.style.cssText = 'position:fixed;top:120px;left:120px;width:200px;height:80px;background:#ffffff;z-index:10;';
        occludedTarget.textContent = 'Occluded Card';
        const overlayScrim = document.createElement('div');
        overlayScrim.id = 'overlay-scrim-counterexample';
        overlayScrim.style.cssText = 'position:fixed;top:100px;left:100px;width:260px;height:140px;background:#ffffff;z-index:20;';
        root.append(badBtn, badCard, segWrap, offscreenMenu, occludedTarget, overlayScrim);
      });
      await waitFrame();
      const counterexampleSnap = await collectDomSnapshot();
      expect(counterexampleSnap.contrastIssues.some((i) => i.text.includes('Disabled Opacity Regression') && i.ratio < 4.5)).toBe(true);
      expect(counterexampleSnap.darkSurfaceIssues.some((i) => i.sel.includes('demo-card') && i.lum < 0.24)).toBe(true);
      const visCounterexamples = await assertTargetsVisiblyRendered(['#offscreen-menu-counterexample', '#occluded-card-counterexample']);
      expect(visCounterexamples[0]?.ok, 'Offscreen menu counterexample must fail').toBe(false);
      expect(visCounterexamples[0]?.reason).toContain('clipped_or_offscreen');
      expect(visCounterexamples[1]?.ok, 'Occluded card counterexample must fail').toBe(false);
      expect(visCounterexamples[1]?.reason).toBe('occluded_at_center');
      const allFourSegBgs = await page.evaluate(() =>
        ['is-done', 'is-active', 'is-skipped', 'is-pending'].map((st) =>
          getComputedStyle(document.querySelector(`.discussions-progress-segment.${st}`)!).backgroundColor
        )
      );
      expect(new Set(allFourSegBgs).size, `All 4 segment states must be distinct: ${JSON.stringify(allFourSegBgs)}`).toBe(4);
      const scrollBeforeCe = await readScrollState();
      await page.evaluate(() => {
        const scroller = document.createElement('div');
        scroller.id = 'scroll-drift-counterexample';
        scroller.style.cssText = 'height:120px;overflow:auto;';
        scroller.innerHTML = '<div style="height:400px;">tall</div>';
        document.getElementById('scene-root')!.appendChild(scroller);
        scroller.scrollTop = 140;
      });
      const scrollAfterCe = await readScrollState();
      expect(() => assertSameScrollState(scrollBeforeCe, scrollAfterCe, 'scroll-after-screenshot counterexample')).toThrow();

      for (const sc of sceneConfigs) {
        for (const pro of [false, true]) {
          for (const vpMode of ['light-desktop', 'light-mobile', 'dark-desktop', 'dark-mobile']) {
            expect(
              screenshotIndex.some((e) => e.scene === sc.id && e.pro === pro && e.mode === vpMode),
              `Missing screenshot manifest entry for ${sc.id} / ${vpMode} / pro=${pro}`,
            ).toBe(true);
          }
        }
      }

      writeFileSync(join(auditShotDir, 'theme-verify-screenshots.json'), JSON.stringify(screenshotIndex, null, 2));
      expect(
        allContrastIssues,
        `Light mode contrast issues (${allContrastIssues.length}):\n${allContrastIssues.map((i) => `[${i.scene}/${i.viewport}/pro=${i.pro}] ${i.sel} "${i.text}" ratio=${i.ratio} fg=${i.fg} bg=${i.bg}`).join('\n')}`
      ).toEqual([]);
      expect(
        allDarkSurfaceIssues,
        `Unintended dark surfaces in light mode (${allDarkSurfaceIssues.length}):\n${allDarkSurfaceIssues.map((i) => `[${i.scene}/${i.viewport}/pro=${i.pro}] ${i.sel} bg=${i.bg} lum=${i.lum}`).join('\n')}`
      ).toEqual([]);
      expect(pageErrors, `Uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([]);
    } finally {
      await browser.close();
      rmSync(auditShotDir, { recursive: true, force: true });
    }
  });

  it('renders Remote Desktop real floating/standalone/390x844 fullscreen layouts, fit/wall video backdrops, safe areas, failed placeholder, and drawer/resolution contrast in Chromium', { timeout: 60000 }, async () => {
    const { chromium } = await import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const baseCss = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    const rdWorkspaceCss = readFileSync(resolve(webRoot, 'src/components/remote-desktop-workspace.css'), 'utf8');
    const lightCss = readStylesheetWithImports(resolve(webRoot, 'src/styles-light.css'));

    const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;"></body></html>`);
      await page.addStyleTag({ content: baseCss });
      await page.addStyleTag({ content: rdWorkspaceCss });
      const lightStyleHandle = await page.addStyleTag({ content: lightCss });

      const waitFrame = () => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

      const attachCanvasStream = async (selector: string, width: number, height: number) => {
        await page.evaluate(async ({ sel, w, h }) => {
          const video = document.querySelector(sel) as HTMLVideoElement | null;
          if (!video) throw new Error(`Missing video: ${sel}`);
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d')!;
          const paint = () => {
            ctx.fillStyle = '#3366cc';
            ctx.fillRect(0, 0, w, h);
          };
          paint();
          const stream = canvas.captureStream(30);
          const timer = window.setInterval(paint, 50);
          (window as unknown as { __rdTimers?: number[]; __rdStreams?: MediaStream[] }).__rdTimers ??= [];
          (window as unknown as { __rdStreams?: MediaStream[] }).__rdStreams ??= [];
          (window as unknown as { __rdTimers: number[] }).__rdTimers.push(timer);
          (window as unknown as { __rdStreams: MediaStream[] }).__rdStreams.push(stream);
          video.srcObject = stream;
          await video.play().catch(() => {});
          await new Promise<void>((res, rej) => {
            const deadline = Date.now() + 6000;
            const poll = () => {
              if (video.readyState >= 2 && video.videoWidth === w && video.videoHeight === h) {
                res();
                return;
              }
              if (Date.now() > deadline) {
                rej(new Error(`Timed out waiting for video dimensions: ${sel}`));
                return;
              }
              requestAnimationFrame(poll);
            };
            poll();
          });
          await new Promise<void>((res) => {
            let settled = false;
            const timeout = window.setTimeout(finish, 3000);
            function finish() {
              if (settled) return;
              settled = true;
              window.clearTimeout(timeout);
              res();
            }
            const requestFrame = (video as HTMLVideoElement & {
              requestVideoFrameCallback?: (callback: (now: number, metadata: unknown) => void) => number;
            }).requestVideoFrameCallback;
            if (typeof requestFrame === 'function') requestFrame.call(video, finish);
          });
        }, { sel: selector, w: width, h: height });
        await waitFrame();
      };

      const cleanupStreams = async () => {
        await page.evaluate(() => {
          const w = window as unknown as { __rdTimers?: number[]; __rdStreams?: MediaStream[] };
          for (const t of w.__rdTimers ?? []) clearInterval(t);
          for (const s of w.__rdStreams ?? []) s.getTracks().forEach((tr) => tr.stop());
          w.__rdTimers = [];
          w.__rdStreams = [];
        });
      };

      // 1. Mobile 390x844 fullscreen layout with 1600x900 .is-fit landscape stream + safe areas
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'light';
        document.documentElement.setAttribute('data-native-platform', 'ios');
        document.documentElement.style.setProperty('--sat', '44px');
        document.documentElement.style.setProperty('--sab', '24px');
        document.body.innerHTML = `
          <div class="floating-panel is-mobile remote-desktop-floating-shell" style="position:fixed;inset:0;width:100%;height:100%;display:flex;flex-direction:column;">
            <div class="floating-panel-safe-area" style="height:max(var(--sat, 0px), 0px);flex-shrink:0;background:var(--chrome-panel, #12161c);"></div>
            <div class="floating-panel-content" style="flex:1;min-height:0;display:flex;flex-direction:column;">
              <div class="remote-desktop-panel is-direct">
                <header class="remote-desktop-header">
                  <div><strong class="remote-desktop-diagnostic-machine">win-tv</strong><span>Direct</span></div>
                  <button type="button">Reconnect</button>
                </header>
                <div class="remote-desktop-toolbar-shell is-toolbar-expanded">
                  <div class="remote-desktop-toolbar">
                    <div class="remote-desktop-display-tabs"><button type="button" aria-selected="true">Screen 1</button></div>
                    <div class="remote-desktop-mode-switch"><button type="button" aria-pressed="true">Control</button></div>
                  </div>
                </div>
                <div class="remote-desktop-stage is-fit is-controlling">
                  <video autoplay playsinline muted></video>
                </div>
                <footer class="remote-desktop-footer" style="padding-bottom:max(6px, var(--sab, 0px));">
                  <div class="remote-desktop-diagnostics"><span>Direct</span><span>60 FPS</span></div>
                </footer>
              </div>
            </div>
          </div>
        `;
      });
      await attachCanvasStream('.remote-desktop-stage video', 1600, 900);

      const fitGeometry = await page.evaluate(() => {
        const safe = document.querySelector('.floating-panel-safe-area')!.getBoundingClientRect();
        const stage = document.querySelector('.remote-desktop-stage')!.getBoundingClientRect();
        const footer = document.querySelector('.remote-desktop-footer')!.getBoundingClientRect();
        return {
          safeMidY: Math.round(safe.top + safe.height / 2),
          stageTopLetterboxY: Math.round(stage.top + 20),
          stageCenterY: Math.round(stage.top + stage.height / 2),
          stageBottomLetterboxY: Math.round(stage.bottom - 20),
          footerBottomY: Math.round(footer.bottom - 6),
          stageHeight: stage.height,
        };
      });
      expect(fitGeometry.stageHeight).toBeGreaterThan(500);

      const lightFitPng = decodePngPixels(await page.screenshot());
      expect(rgbLuminance(lightFitPng.getRgb(195, fitGeometry.safeMidY)), 'Light mobile top safe-area must not be black').toBeGreaterThan(0.75);
      expect(rgbLuminance(lightFitPng.getRgb(50, fitGeometry.stageTopLetterboxY)), 'Light .is-fit top letterbox must not be black').toBeGreaterThan(0.70);
      expect(rgbLuminance(lightFitPng.getRgb(50, fitGeometry.stageBottomLetterboxY)), 'Light .is-fit bottom letterbox must not be black').toBeGreaterThan(0.70);
      expect(rgbLuminance(lightFitPng.getRgb(195, fitGeometry.footerBottomY)), 'Light mobile footer/bottom safe-area must not be black').toBeGreaterThan(0.70);
      const lightCenterPixel = lightFitPng.getRgb(195, fitGeometry.stageCenterY);
      expect(lightCenterPixel[2], `Expected actual #3366cc stream pixel at center, got ${JSON.stringify(lightCenterPixel)}`).toBeGreaterThan(165);
      expect(lightCenterPixel[0]).toBeLessThan(85);

      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await waitFrame();
      const darkFitPng = decodePngPixels(await page.screenshot());
      expect(rgbLuminance(darkFitPng.getRgb(50, fitGeometry.stageTopLetterboxY)), 'Dark .is-fit top letterbox must stay dark').toBeLessThan(0.08);
      expect(rgbLuminance(darkFitPng.getRgb(50, fitGeometry.stageBottomLetterboxY)), 'Dark .is-fit bottom letterbox must stay dark').toBeLessThan(0.08);
      const darkCenterPixel = darkFitPng.getRgb(195, fitGeometry.stageCenterY);
      expect(darkCenterPixel[2], `Expected actual #3366cc stream pixel in dark mode, got ${JSON.stringify(darkCenterPixel)}`).toBeGreaterThan(165);
      await cleanupStreams();

      // 2. No-frame FAILED placeholder contrast + pixel backdrop at 390x844
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'light';
        const stage = document.querySelector('.remote-desktop-stage')!;
        stage.innerHTML = '<video></video><div class="remote-desktop-stage-placeholder" role="status"><span>Remote desktop disconnected: timeout</span><button type="button">Retry</button></div>';
      });
      await waitFrame();
      const placeholderPng = decodePngPixels(await page.screenshot());
      const placeholderMetrics = await page.evaluate(() => {
        const ph = document.querySelector('.remote-desktop-stage-placeholder')!;
        const span = ph.querySelector('span')!;
        const btn = ph.querySelector('button')!;
        const rect = ph.getBoundingClientRect();
        return {
          rect: { x: Math.round(rect.left + 40), y: Math.round(rect.top + 40) },
          spanColor: getComputedStyle(span).color,
          spanBg: getComputedStyle(ph).backgroundColor,
          btnColor: getComputedStyle(btn).color,
          btnBg: getComputedStyle(btn).backgroundColor,
        };
      });
      expect(rgbLuminance(placeholderPng.getRgb(placeholderMetrics.rect.x, placeholderMetrics.rect.y)), 'Light failed placeholder backdrop must not bleed black').toBeGreaterThan(0.70);
      const parseCssRgb = (c: string): [number, number, number] => {
        const m = c.match(/\d+/g) ?? ['0', '0', '0'];
        return [Number(m[0]), Number(m[1]), Number(m[2])];
      };
      expect(rgbContrast(parseCssRgb(placeholderMetrics.spanColor), parseCssRgb(placeholderMetrics.spanBg)), 'Failed placeholder text contrast < 4.5').toBeGreaterThanOrEqual(4.5);
      expect(rgbContrast(parseCssRgb(placeholderMetrics.btnColor), parseCssRgb(placeholderMetrics.btnBg)), 'Failed placeholder button contrast < 4.5').toBeGreaterThanOrEqual(4.5);

      // 3. Multi-host Wall 318x178 tile with 900x1600 portrait stream
      await page.setViewportSize({ width: 800, height: 600 });
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'light';
        document.documentElement.removeAttribute('data-native-platform');
        document.body.innerHTML = `
          <div class="remote-desktop-wall" style="padding:16px;width:400px;height:260px;">
            <div class="remote-desktop-wall-tile" style="width:318px;height:178px;position:relative;">
              <div class="remote-desktop-wall-picture" style="width:100%;height:100%;">
                <video autoplay playsinline muted style="width:100%;height:100%;object-fit:contain;"></video>
              </div>
              <div class="remote-desktop-wall-tile-title"><span>Wall Host</span></div>
            </div>
          </div>
        `;
      });
      await attachCanvasStream('.remote-desktop-wall-picture video', 900, 1600);
      const wallBox = await page.evaluate(() => {
        const r = document.querySelector('.remote-desktop-wall-tile')!.getBoundingClientRect();
        return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      });
      const lightWallPng = decodePngPixels(await page.screenshot());
      expect(rgbLuminance(lightWallPng.getRgb(wallBox.x + 20, wallBox.y + 100)), 'Light wall portrait left pillarbox must be bright').toBeGreaterThan(0.75);
      expect(rgbLuminance(lightWallPng.getRgb(wallBox.x + wallBox.w - 20, wallBox.y + 100)), 'Light wall portrait right pillarbox must be bright').toBeGreaterThan(0.75);
      expect(lightWallPng.getRgb(wallBox.x + Math.round(wallBox.w / 2), wallBox.y + 100)[2], 'Light wall center video pixel must stay #3366cc').toBeGreaterThan(165);

      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await waitFrame();
      const darkWallPng = decodePngPixels(await page.screenshot());
      expect(rgbLuminance(darkWallPng.getRgb(wallBox.x + 20, wallBox.y + 100)), 'Dark wall portrait left pillarbox must stay dark').toBeLessThan(0.08);
      expect(darkWallPng.getRgb(wallBox.x + Math.round(wallBox.w / 2), wallBox.y + 100)[2], 'Dark wall center video pixel must stay #3366cc').toBeGreaterThan(165);
      await cleanupStreams();

      // 4. Desktop Floating (1440x900) + Standalone Window + File Explorer Disabled & Selected 4K <small> Contrast
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'light';
        document.body.innerHTML = `
          <div class="floating-panel remote-desktop-floating-shell" style="position:fixed;left:120px;top:60px;width:960px;height:620px;display:flex;flex-direction:column;">
            <div class="floating-panel-titlebar" style="display:flex;align-items:center;justify-content:space-between;padding:4px 10px;">
              <span>Remote Desktop</span><button type="button">×</button>
            </div>
            <div class="floating-panel-content" style="flex:1;min-height:0;display:flex;flex-direction:column;">
              <div class="remote-desktop-panel is-direct" style="flex:1;min-height:0;">
                <header class="remote-desktop-header">
                  <div><strong class="remote-desktop-diagnostic-machine">float-win</strong><span>Direct</span></div>
                  <button type="button">Reconnect</button>
                </header>
                <div class="remote-desktop-toolbar-shell is-toolbar-expanded">
                  <div class="remote-desktop-toolbar">
                    <div class="remote-desktop-display-tabs"><button type="button" aria-selected="true">Main</button></div>
                    <div class="remote-desktop-mode-switch"><button type="button" aria-pressed="true">Control</button></div>
                  </div>
                </div>
                <div class="remote-desktop-stage is-fit is-controlling"><video autoplay playsinline muted></video></div>
                <footer class="remote-desktop-footer"><div class="remote-desktop-diagnostics"><span>Direct</span><span>60 FPS</span></div></footer>
              </div>
            </div>
          </div>
        `;
      });
      await attachCanvasStream('.remote-desktop-floating-shell video', 900, 1600);
      const floatBox = await page.evaluate(() => {
        const st = document.querySelector('.remote-desktop-floating-shell .remote-desktop-stage')!.getBoundingClientRect();
        const tb = document.querySelector('.remote-desktop-floating-shell .floating-panel-titlebar')!.getBoundingClientRect();
        return {
          tbY: Math.round(tb.top + tb.height / 2),
          tbX: Math.round(tb.left + 40),
          leftEdgeX: Math.round(st.left + 20),
          rightEdgeX: Math.round(st.right - 20),
          centerX: Math.round(st.left + st.width / 2),
          midY: Math.round(st.top + st.height / 2),
        };
      });
      const lightFloatPng = decodePngPixels(await page.screenshot());
      expect(rgbLuminance(lightFloatPng.getRgb(floatBox.tbX, floatBox.tbY)), 'Desktop floating titlebar must be bright in light mode').toBeGreaterThan(0.75);
      expect(rgbLuminance(lightFloatPng.getRgb(floatBox.leftEdgeX, floatBox.midY)), 'Desktop floating portrait pillarbox must not be black in light mode').toBeGreaterThan(0.75);
      expect(rgbLuminance(lightFloatPng.getRgb(floatBox.rightEdgeX, floatBox.midY)), 'Desktop floating portrait right pillarbox must not be black in light mode').toBeGreaterThan(0.75);
      expect(lightFloatPng.getRgb(floatBox.centerX, floatBox.midY)[2], 'Desktop floating stream pixel must preserve #3366cc').toBeGreaterThan(165);
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await waitFrame();
      const darkFloatPng = decodePngPixels(await page.screenshot());
      expect(rgbLuminance(darkFloatPng.getRgb(floatBox.leftEdgeX, floatBox.midY)), 'Desktop floating pillarbox must stay dark in dark mode').toBeLessThan(0.08);
      await cleanupStreams();

      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'light';
        document.body.innerHTML = `
          <div class="remote-desktop-standalone-root" style="width:1440px;height:900px;display:flex;flex-direction:column;">
            <div class="remote-desktop-panel is-standalone is-direct" style="flex:1;min-height:0;">
              <header class="remote-desktop-header">
                <div><strong class="remote-desktop-diagnostic-machine">build-mac</strong><span>Direct</span></div>
                <button type="button" data-test="hdr-btn">Disconnect</button>
              </header>
              <div class="remote-desktop-toolbar-shell is-toolbar-expanded">
                <div class="remote-desktop-toolbar">
                  <div class="remote-desktop-display-tabs">
                    <button type="button" aria-selected="true" data-test="tab-btn">Main</button>
                    <button type="button" aria-selected="true" disabled data-test="tab-selected-disabled">HDMI 2</button>
                    <button type="button" aria-selected="false" disabled data-test="tab-unselected-disabled">Offline</button>
                  </div>
                  <div class="remote-desktop-mode-switch">
                    <button type="button" aria-pressed="false" data-test="watch-btn">Watch</button>
                    <button type="button" aria-pressed="true" data-test="ctrl-btn">Control</button>
                  </div>
                  <div class="remote-desktop-mode-switch">
                    <button type="button" aria-pressed="false" data-test="watch-connecting-btn">Watch</button>
                    <button type="button" aria-pressed="true" disabled data-test="ctrl-pressed-disabled-btn">Control</button>
                  </div>
                  <div class="remote-desktop-mode-switch">
                    <button type="button" aria-pressed="true" data-test="watch-readonly-btn">Watch</button>
                    <button type="button" aria-pressed="false" disabled data-test="ctrl-unpressed-disabled-btn">Control</button>
                  </div>
                  <div class="remote-desktop-quality-switch">
                    <button type="button" class="remote-desktop-quality-trigger" aria-expanded="true" disabled data-test="quality-expanded-disabled">720p</button>
                  </div>
                  <button type="button" class="remote-desktop-files-trigger" aria-expanded="true" aria-pressed="true" disabled data-test="files-active-disabled">Files</button>
                </div>
              </div>
              <div class="remote-desktop-stage is-fit is-controlling">
                <div class="remote-desktop-resolution-menu" style="position:relative;top:0;left:0;display:block;">
                  <strong>Resolution</strong>
                  <button type="button" aria-checked="true" data-test="res-4k-enabled"><span>4K</span><small>3840×2160</small></button>
                  <button type="button" aria-checked="false" data-test="res-1080-enabled"><span>1080p</span><small>1920×1080</small></button>
                  <button type="button" aria-checked="true" disabled data-test="res-4k-watch-disabled"><span>4K</span><small>3840×2160</small></button>
                  <button type="button" aria-checked="false" disabled data-test="res-8k-disabled"><span>8K</span><small>7680×4320</small></button>
                </div>
                <div class="remote-desktop-file-drawer is-mobile" style="position:relative;inset:auto;max-height:none;margin-top:8px;">
                  <div class="remote-desktop-mobile-action-bar">
                    <button type="button" class="remote-desktop-mobile-action-btn is-download" data-test="mobile-dl" disabled><span class="remote-desktop-mobile-action-label">Download selected</span></button>
                  </div>
                </div>
                <div class="remote-desktop-file-drawer" style="position:relative;inset:auto;max-height:none;margin-top:8px;">
                  <div class="remote-desktop-file-explorer" style="min-height:auto;">
                    <div class="remote-desktop-file-pane">
                      <div class="remote-desktop-local-file-row" data-test="local-row"><span>screenshot.png</span><small>128 KB</small><button type="button">Remove</button></div>
                    </div>
                    <div class="remote-desktop-file-direction-actions">
                      <button type="button" data-test="dir-send" disabled><strong>Send to Remote</strong><small>Select local files</small></button>
                    </div>
                  </div>
                </div>
              </div>
              <footer class="remote-desktop-footer">
                <div class="remote-desktop-diagnostics"><span data-test="diag-span">Direct</span><span>60 FPS</span></div>
              </footer>
            </div>
          </div>
        `;
      });
      await waitFrame();

      const measureControls = () => page.evaluate(() => {
        const isDark = document.documentElement.dataset.theme !== 'light';
        const parseRgba = (str: string): [number, number, number, number] => {
          const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
          if (!m) return [0, 0, 0, 0];
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
        };
        const blend = (fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] => {
          const a = fg[3];
          return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
        };
        const lum = ([r, g, b]: [number, number, number]) => {
          const f = (v: number) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const ratioOf = (el: Element) => {
          const ancestors: Element[] = [];
          let cur: Element | null = el;
          while (cur) { ancestors.push(cur); cur = cur.parentElement; }
          ancestors.reverse();
          const fgRgba = parseRgba(getComputedStyle(el).color);
          const render = (idx: number, outer: [number, number, number], withText: boolean): [number, number, number] => {
            if (idx >= ancestors.length) return withText ? blend(fgRgba, outer) : outer;
            const n = ancestors[idx];
            const cs = getComputedStyle(n);
            const op = Math.max(0, Math.min(1, Number(cs.opacity ?? '1')));
            const bgRgba = parseRgba(cs.backgroundColor);
            const local = bgRgba[3] > 0 ? blend(bgRgba, outer) : outer;
            const inner = render(idx + 1, local, withText);
            return op >= 0.999 ? inner : blend([inner[0], inner[1], inner[2], op], outer);
          };
          const base: [number, number, number] = isDark ? [10, 14, 20] : [245, 247, 250];
          const bg = render(0, base, false);
          const fg = render(0, base, true);
          const l1 = lum(fg), l2 = lum(bg);
          return {
            ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
            opacity: Number(getComputedStyle(el).opacity),
          };
        };
        return {
          hdrBtn: ratioOf(document.querySelector('[data-test="hdr-btn"]')!),
          tabBtn: ratioOf(document.querySelector('[data-test="tab-btn"]')!),
          tabSelectedDisabled: ratioOf(document.querySelector('[data-test="tab-selected-disabled"]')!),
          tabUnselectedDisabled: ratioOf(document.querySelector('[data-test="tab-unselected-disabled"]')!),
          watchBtn: ratioOf(document.querySelector('[data-test="watch-btn"]')!),
          ctrlBtn: ratioOf(document.querySelector('[data-test="ctrl-btn"]')!),
          watchConnectingBtn: ratioOf(document.querySelector('[data-test="watch-connecting-btn"]')!),
          ctrlPressedDisabledBtn: ratioOf(document.querySelector('[data-test="ctrl-pressed-disabled-btn"]')!),
          watchReadonlyBtn: ratioOf(document.querySelector('[data-test="watch-readonly-btn"]')!),
          ctrlUnpressedDisabledBtn: ratioOf(document.querySelector('[data-test="ctrl-unpressed-disabled-btn"]')!),
          qualityExpandedDisabled: ratioOf(document.querySelector('[data-test="quality-expanded-disabled"]')!),
          filesActiveDisabled: ratioOf(document.querySelector('[data-test="files-active-disabled"]')!),
          diagSpan: ratioOf(document.querySelector('[data-test="diag-span"]')!),
          res4kEnabledSpan: ratioOf(document.querySelector('[data-test="res-4k-enabled"] span')!),
          res4kEnabledSmall: ratioOf(document.querySelector('[data-test="res-4k-enabled"] small')!),
          res1080EnabledSpan: ratioOf(document.querySelector('[data-test="res-1080-enabled"] span')!),
          res1080EnabledSmall: ratioOf(document.querySelector('[data-test="res-1080-enabled"] small')!),
          res4kWatchDisabledSpan: ratioOf(document.querySelector('[data-test="res-4k-watch-disabled"] span')!),
          res4kWatchDisabledSmall: ratioOf(document.querySelector('[data-test="res-4k-watch-disabled"] small')!),
          res8kDisabledSpan: ratioOf(document.querySelector('[data-test="res-8k-disabled"] span')!),
          res8kDisabledSmall: ratioOf(document.querySelector('[data-test="res-8k-disabled"] small')!),
          localRowName: ratioOf(document.querySelector('[data-test="local-row"] span')!),
          localRowSize: ratioOf(document.querySelector('[data-test="local-row"] small')!),
          mobileDlLabel: ratioOf(document.querySelector('[data-test="mobile-dl"] .remote-desktop-mobile-action-label')!),
          dirSendStrong: ratioOf(document.querySelector('[data-test="dir-send"] strong')!),
          dirSendSmall: ratioOf(document.querySelector('[data-test="dir-send"] small')!),
          standaloneStageBg: lum(parseRgba(getComputedStyle(document.querySelector('.remote-desktop-stage')!).backgroundColor).slice(0, 3) as [number, number, number]),
        };
      });

      const lightControlChecks = await measureControls();
      expect(lightControlChecks.standaloneStageBg).toBeGreaterThan(0.75);
      for (const opaqueKey of [
        'tabSelectedDisabled', 'tabUnselectedDisabled',
        'ctrlPressedDisabledBtn', 'ctrlUnpressedDisabledBtn',
        'qualityExpandedDisabled', 'filesActiveDisabled',
        'res4kEnabledSpan', 'res4kEnabledSmall',
        'res1080EnabledSpan', 'res1080EnabledSmall',
        'res4kWatchDisabledSpan', 'res4kWatchDisabledSmall',
        'res8kDisabledSpan', 'res8kDisabledSmall',
      ] as const) {
        expect(lightControlChecks[opaqueKey].opacity, `Light ${opaqueKey} uses opacity dimming`).toBe(1);
      }
      for (const key of [
        'hdrBtn', 'tabBtn', 'tabSelectedDisabled', 'tabUnselectedDisabled',
        'watchBtn', 'ctrlBtn', 'watchConnectingBtn', 'ctrlPressedDisabledBtn',
        'watchReadonlyBtn', 'ctrlUnpressedDisabledBtn',
        'qualityExpandedDisabled', 'filesActiveDisabled', 'diagSpan',
        'res4kEnabledSpan', 'res4kEnabledSmall',
        'res1080EnabledSpan', 'res1080EnabledSmall',
        'res4kWatchDisabledSpan', 'res4kWatchDisabledSmall',
        'res8kDisabledSpan', 'res8kDisabledSmall',
        'localRowName', 'localRowSize', 'mobileDlLabel', 'dirSendStrong', 'dirSendSmall',
      ] as const) {
        expect(lightControlChecks[key].ratio, `Light ${key} contrast < 4.5`).toBeGreaterThanOrEqual(4.5);
      }

      // Dark mode parity check on standalone window & enabled RD controls (base dark preserved untouched)
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await waitFrame();
      const darkControlChecks = await measureControls();
      await page.evaluate((el) => {
        (el as HTMLStyleElement).disabled = true;
        document.documentElement.removeAttribute('data-theme');
      }, lightStyleHandle);
      await waitFrame();
      const trueDarkBaselineChecks = await measureControls();
      expect(darkControlChecks, 'Dark RD controls must exactly match true-dark baseline with zero styles-light.css leakage').toEqual(trueDarkBaselineChecks);
      expect(darkControlChecks.standaloneStageBg, 'Dark standalone stage must remain dark').toBeLessThan(0.08);
      for (const key of ['hdrBtn', 'tabBtn', 'ctrlBtn', 'diagSpan', 'res4kEnabledSpan', 'res4kEnabledSmall', 'res1080EnabledSpan', 'res1080EnabledSmall', 'localRowName', 'localRowSize'] as const) {
        expect(darkControlChecks[key].ratio, `Dark ${key} contrast regressed < 4.5`).toBeGreaterThanOrEqual(4.5);
      }
    } finally {
      await browser.close();
    }
  });

  it('keeps Light mobile task-pair panels, titlebar popovers, and tab context menu unoccluded at 390x844 and <=350px', { timeout: 60000 }, async () => {
    const { chromium } = await import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const baseCss = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(webRoot, 'src/styles-light.css'));

    const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;"></body></html>`);
      await page.addStyleTag({ content: baseCss });
      const lightStyleHandle = await page.addStyleTag({ content: lightCss });

      const waitFrame = () => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

      type VariantConfig = { htmlCls: string; nativePlatform: string | null; width: number; height: number; panelMaxH: string };
      const variants: VariantConfig[] = [
        { htmlCls: 'pro-unlocked', nativePlatform: 'ios', width: 390, height: 844, panelMaxH: '620px' },
        { htmlCls: '', nativePlatform: null, width: 390, height: 844, panelMaxH: '620px' },
        { htmlCls: 'pro-unlocked', nativePlatform: 'ios', width: 340, height: 700, panelMaxH: '500px' },
      ];

      for (const variant of variants) {
        await page.setViewportSize({ width: variant.width, height: variant.height });
        const setupDom = async (opts: {
          panelMode: 'collapsed' | 'fullscreen' | 'overlay';
          popover?: 'pins' | 'tts' | 'font' | null;
          tabMenu?: boolean;
          expandedComposer?: boolean;
          theme?: 'light' | 'dark';
        }) => {
          await page.evaluate(({ v, o }) => {
            document.documentElement.dataset.theme = o.theme ?? 'light';
            document.documentElement.className = v.htmlCls;
            if (v.nativePlatform) document.documentElement.setAttribute('data-native-platform', v.nativePlatform);
            else document.documentElement.removeAttribute('data-native-platform');

            const panelClass =
              o.panelMode === 'fullscreen'
                ? 'task-pair-status-panel is-mobile is-fullscreen'
                : o.panelMode === 'overlay'
                  ? 'task-pair-status-panel is-mobile is-overlay'
                  : 'task-pair-status-panel is-mobile is-collapsed';

            const panelContent =
              o.panelMode === 'collapsed'
                ? `<button type="button" class="task-pair-status-toggle task-pair-status-compact"><span class="task-pair-status-icons"><span class="task-pair-status-icon is-running">▶ 1</span><span class="task-pair-status-mobile-label">Tasks</span></span></button>`
                : `<button type="button" class="task-pair-status-toggle" aria-expanded="true"><strong>Task Status</strong><span class="task-pair-status-summary"><span class="task-pair-status-icon is-running">▶ 1</span><span class="task-pair-status-collapse-icon" aria-label="Collapse">×</span></span></button><div class="task-pair-status-body"><div class="task-pair-status-rows">${Array.from({ length: 12 }, (_, idx) => `<div class="task-pair-status-row" data-row-idx="${idx}"><div class="task-pair-status-row-main"><span class="task-pair-status-session">Task row ${idx + 1}</span><span class="task-pair-status-row-meta">working</span></div></div>`).join('')}</div></div>`;

            const pinsHtml = o.popover === 'pins'
              ? `<div class="message-pins-panel" style="height:260px;"><div class="message-pins-list"><div class="message-pin-row"><button type="button" class="message-pin-open">Jump to pinned message</button></div></div></div>`
              : '';
            const ttsHtml = o.popover === 'tts'
              ? `<div class="chat-tts-settings-popover" style="top:138px;right:8px;"><div class="chat-tts-settings-row"><span class="chat-tts-settings-label">Auto Read</span><button type="button" class="chat-tts-settings-switch">On</button></div></div>`
              : '';
            const fontHtml = o.popover === 'font'
              ? `<div class="font-prefs-popover" style="position:absolute;top:calc(100% + 4px);left:0;z-index:80;width:240px;height:220px;"><button type="button" class="font-prefs-size-btn">+</button></div>`
              : '';
            const tabMenuHtml = o.tabMenu
              ? `<div class="tab-context-menu" style="left:16px;top:92px;width:190px;"><button type="button" class="menu-item session-action-menu-item">Pin tab</button><button type="button" class="menu-item session-action-menu-item">Rename tab</button><button type="button" class="menu-item menu-item-danger session-action-menu-item">Close tab</button></div>`
              : '';
            const controlsCls = o.expandedComposer ? 'controls-wrapper controls-wrapper-mobile-expanded' : 'controls-wrapper';
            const composerCls = o.expandedComposer ? 'controls-composer controls-composer-mobile-expanded' : 'controls-composer';

            document.body.innerHTML = `
              <div class="layout layout-mobile" style="height:${v.height}px;">
                <div class="main" style="flex:1;min-width:0;display:flex;flex-direction:column;">
                  <div class="mobile-server-bar" style="display:flex;height:44px;align-items:center;justify-content:space-between;padding:7px 9px;">
                    <button type="button" class="mobile-sidebar-toggle">☰</button>
                    <button type="button" class="mobile-server-btn"><span class="mobile-server-btn-name">mini</span></button>
                    <div class="mobile-server-actions"><button type="button" class="view-toggle">Term</button></div>
                  </div>
                  <div class="tab-bar" style="min-height:50px;">
                    <button type="button" class="tab active">Brain</button>
                  </div>
                  ${tabMenuHtml}
                  <div class="chat-view-wrap" style="flex:1;min-height:0;">
                    <div class="chat-top-actions">
                      <button type="button" class="chat-panel-toggle chat-sync-btn" aria-label="Sync">↻</button>
                      <button type="button" class="chat-panel-toggle chat-sdk-agents-toggle" aria-label="Agents"><span class="chat-sdk-agents-badge">1</span></button>
                      <button type="button" class="chat-panel-toggle chat-file-panel-btn" aria-label="Files">⊞</button>
                    </div>
                    <div class="chat-main" style="flex:1;min-height:0;">
                      <div class="chat-titlebar" style="--chat-top-actions-reserve:114px;display:flex;align-items:center;gap:6px;padding:4px 8px;min-height:34px;">
                        <div style="position:relative;display:inline-flex;">
                          <button type="button" class="font-prefs-trigger">Aa</button>
                          ${fontHtml}
                        </div>
                        <button type="button" class="message-pins-summary">Pins</button>
                        ${pinsHtml}
                        ${ttsHtml}
                        <div class="${panelClass}" style="--task-pair-panel-max-h:${v.panelMaxH};">${panelContent}</div>
                      </div>
                      <div class="chat-pinned-last-sent" style="min-height:36px;">
                        <div class="chat-pinned-last-sent-meta"><span class="chat-pinned-last-sent-label">Last sent</span></div>
                        <span class="chat-pinned-last-sent-text">Pinned last message banner text that must stay under expanded overlays</span>
                      </div>
                      <div class="chat-scroll-region" style="flex:1;min-height:0;overflow:auto;">
                        <div class="chat-view" style="height:500px;padding:12px;">
                          <div class="chat-assistant" style="height:180px;">Assistant response body</div>
                        </div>
                      </div>
                      <div class="${controlsCls}">
                        <div class="controls">
                          ${o.expandedComposer ? '<div class="controls-composer-backdrop"></div><button type="button" class="btn-input-expand-floating" aria-label="Collapse">↙</button>' : ''}
                          <div class="${composerCls}" style="min-height:44px;">
                            <div class="controls-input" contenteditable="true">Draft</div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            `;
          }, { v: variant, o: opts });
          await waitFrame();
        };

        const checkHit = (selector: string) => page.evaluate((sel) => {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (!el) return { found: false, hitOk: false, hitDesc: 'missing', rect: null };
          const r = el.getBoundingClientRect();
          const cx = Math.max(1, Math.min(window.innerWidth - 2, r.left + r.width / 2));
          const cy = Math.max(1, Math.min(window.innerHeight - 2, r.top + r.height / 2));
          const hit = document.elementFromPoint(cx, cy);
          const hitOk = Boolean(hit && (hit === el || el.contains(hit)));
          return {
            found: true,
            hitOk,
            hitDesc: hit ? `${hit.tagName}.${String((hit as HTMLElement).className ?? '')}` : 'null',
            rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
          };
        }, selector);

        const topActionSelectors = ['.chat-top-actions .chat-sync-btn', '.chat-top-actions .chat-sdk-agents-toggle', '.chat-top-actions .chat-file-panel-btn'] as const;
        const assertTopActionsClickable = async (label: string, expectedZ?: string) => {
          if (expectedZ !== undefined) {
            const actualZ = await page.evaluate(() => getComputedStyle(document.querySelector('.chat-top-actions')!).zIndex);
            expect(actualZ, `[${label}] .chat-top-actions z-index`).toBe(expectedZ);
          }
          for (const sel of topActionSelectors) {
            const hit = await checkHit(sel);
            expect(hit.hitOk, `[${label}] ${sel} occluded by ${hit.hitDesc}`).toBe(true);
          }
        };

        // 1. Collapsed strip + ::before glass + top-actions clickable
        await setupDom({ panelMode: 'collapsed' });
        const collapsedState = await page.evaluate(() => {
          const tb = document.querySelector('.chat-titlebar')!;
          const before = getComputedStyle(tb, '::before');
          const toggle = tb.querySelector('.task-pair-status-panel .task-pair-status-toggle') as HTMLElement;
          const r = toggle.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return {
            isolation: getComputedStyle(tb).isolation,
            beforeBg: before.backgroundColor,
            beforeZ: before.zIndex,
            toggleHitOk: Boolean(hit && (hit === toggle || toggle.contains(hit))),
            hitDesc: hit ? `${hit.tagName}.${String((hit as HTMLElement).className ?? '')}` : 'null',
          };
        });
        expect(collapsedState.isolation, `Variant ${JSON.stringify(variant)} collapsed isolation`).toBe('isolate');
        expect(collapsedState.beforeZ).toBe('-1');
        expect(collapsedState.beforeBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(collapsedState.toggleHitOk, `Collapsed toggle occluded by ${collapsedState.hitDesc}`).toBe(true);
        await assertTopActionsClickable(`collapsed/${variant.width}`, '10');

        // 2. Fullscreen mobile task panel: escapes .chat-titlebar, covers mobile-server-bar / tab-bar / pinned / top-actions / controls
        await setupDom({ panelMode: 'fullscreen' });
        const fsMetrics = await page.evaluate((topSels) => {
          const tb = document.querySelector('.chat-titlebar')!;
          const topActions = document.querySelector('.chat-top-actions')!;
          const panel = document.querySelector('.task-pair-status-panel')!;
          const pr = panel.getBoundingClientRect();
          const topHit = document.elementFromPoint(Math.round(pr.left + pr.width / 2), 10);
          const midY = Math.round(window.innerHeight * 0.65);
          const bodyHit = document.elementFromPoint(Math.round(pr.left + pr.width / 2), midY);
          const bottomHit = document.elementFromPoint(Math.round(pr.left + pr.width / 2), window.innerHeight - 16);
          const topBtnCovered = topSels.map((sel) => {
            const btn = document.querySelector(sel)!;
            const br = btn.getBoundingClientRect();
            const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
            return {
              sel,
              coveredByPanel: Boolean(hit && panel.contains(hit) && !topActions.contains(hit)),
              hitDesc: hit ? `${hit.tagName}.${String((hit as HTMLElement).className ?? '')}` : 'null',
            };
          });
          return {
            tbIsolation: getComputedStyle(tb).isolation,
            tbZ: getComputedStyle(tb).zIndex,
            topActionsZ: getComputedStyle(topActions).zIndex,
            pr: { left: pr.left, top: pr.top, right: pr.right, bottom: pr.bottom },
            topOk: Boolean(topHit && panel.contains(topHit)),
            topDesc: topHit ? `${topHit.tagName}.${String((topHit as HTMLElement).className ?? '')}` : 'null',
            bodyOk: Boolean(bodyHit && panel.contains(bodyHit)),
            bodyDesc: bodyHit ? `${bodyHit.tagName}.${String((bodyHit as HTMLElement).className ?? '')}` : 'null',
            bottomOk: Boolean(bottomHit && panel.contains(bottomHit)),
            bottomDesc: bottomHit ? `${bottomHit.tagName}.${String((bottomHit as HTMLElement).className ?? '')}` : 'null',
            topBtnCovered,
          };
        }, [...topActionSelectors]);
        expect(fsMetrics.tbIsolation).toBe('auto');
        expect(fsMetrics.topActionsZ).toBe('10');
        expect(fsMetrics.pr.left).toBeLessThanOrEqual(0);
        expect(fsMetrics.pr.top).toBeLessThanOrEqual(0);
        expect(fsMetrics.pr.right).toBeGreaterThanOrEqual(variant.width);
        expect(fsMetrics.pr.bottom).toBeGreaterThanOrEqual(variant.height);
        expect(fsMetrics.topOk, `Fullscreen top (y=10 over mobile-server-bar) hit ${fsMetrics.topDesc}`).toBe(true);
        expect(fsMetrics.bodyOk, `Fullscreen body hit ${fsMetrics.bodyDesc}`).toBe(true);
        expect(fsMetrics.bottomOk, `Fullscreen bottom (over controls-wrapper) hit ${fsMetrics.bottomDesc}`).toBe(true);
        for (const item of fsMetrics.topBtnCovered) {
          expect(item.coveredByPanel, `Fullscreen must cover ${item.sel}, got ${item.hitDesc}`).toBe(true);
        }
        expect((await checkHit('.task-pair-status-panel .task-pair-status-toggle')).hitOk).toBe(true);
        expect((await checkHit('.task-pair-status-panel .task-pair-status-collapse-icon')).hitOk).toBe(true);
        expect((await checkHit('.task-pair-status-panel .task-pair-status-row[data-row-idx="0"]')).hitOk).toBe(true);
        expect((await checkHit('.task-pair-status-panel .task-pair-status-row[data-row-idx="2"]')).hitOk).toBe(true);

        // 3. Overlay mobile task panel: panel sits above pinned/controls while top-actions stay clickable above titlebar
        await setupDom({ panelMode: 'overlay' });
        const ovMetrics = await page.evaluate(() => {
          const tb = document.querySelector('.chat-titlebar')!;
          return {
            tbZ: getComputedStyle(tb).zIndex,
            beforeBg: getComputedStyle(tb, '::before').backgroundColor,
          };
        });
        expect(ovMetrics.tbZ).toBe('25');
        expect(ovMetrics.beforeBg).not.toBe('rgba(0, 0, 0, 0)');
        await assertTopActionsClickable(`overlay/${variant.width}`, '61');
        expect((await checkHit('.task-pair-status-panel .task-pair-status-toggle')).hitOk).toBe(true);
        expect((await checkHit('.task-pair-status-panel .task-pair-status-collapse-icon')).hitOk).toBe(true);
        const row0Hit = await checkHit('.task-pair-status-panel .task-pair-status-row[data-row-idx="0"]');
        expect(row0Hit.hitOk, `Overlay row 0 (over pinned-last-sent) hit ${row0Hit.hitDesc}`).toBe(true);
        const row3Hit = await checkHit('.task-pair-status-panel .task-pair-status-row[data-row-idx="3"]');
        expect(row3Hit.hitOk, `Overlay row 3 hit ${row3Hit.hitDesc}`).toBe(true);

        // 4. Titlebar popovers (.message-pins-panel, .chat-tts-settings-popover, .font-prefs-popover) keep top-actions clickable
        await setupDom({ panelMode: 'collapsed', popover: 'pins' });
        await assertTopActionsClickable(`pins/${variant.width}`, '61');
        expect((await checkHit('.message-pins-panel .message-pin-open')).hitOk).toBe(true);
        await setupDom({ panelMode: 'collapsed', popover: 'tts' });
        await assertTopActionsClickable(`tts/${variant.width}`, '61');
        expect((await checkHit('.chat-tts-settings-popover .chat-tts-settings-switch')).hitOk).toBe(true);
        await setupDom({ panelMode: 'collapsed', popover: 'font' });
        await assertTopActionsClickable(`font/${variant.width}`, '61');
        expect((await checkHit('.font-prefs-popover .font-prefs-size-btn')).hitOk).toBe(true);

        // 5. Tab bar context menu + preserved ::after light chrome + z=100 beats overlapping z=61 top-actions in BOTH light & dark modes
        await setupDom({ panelMode: 'collapsed', tabMenu: true, popover: 'pins', theme: 'light' });
        const lightTabState = await page.evaluate(() => {
          const bar = document.querySelector('.tab-bar')!;
          const topActions = document.querySelector('.chat-top-actions') as HTMLElement;
          const menu = document.querySelector('.tab-context-menu') as HTMLElement;
          const tRectBefore = topActions.getBoundingClientRect();
          menu.style.left = `${Math.max(8, Math.round(tRectBefore.right - 140))}px`;
          menu.style.top = `${Math.round(tRectBefore.top)}px`;
          const mRect = menu.getBoundingClientRect();
          const tRect = topActions.getBoundingClientRect();
          const itemRect = (menu.querySelector('.menu-item') as HTMLElement).getBoundingClientRect();
          const itemCx = itemRect.left + itemRect.width / 2;
          const itemCy = itemRect.top + itemRect.height / 2;
          return {
            theme: document.documentElement.dataset.theme,
            barZIndex: getComputedStyle(bar).zIndex,
            menuZIndex: getComputedStyle(menu).zIndex,
            topActionsZIndex: getComputedStyle(topActions).zIndex,
            afterBg: getComputedStyle(bar, '::after').backgroundColor,
            overlapsTopActions: mRect.top < tRect.bottom && mRect.bottom > tRect.top && mRect.left < tRect.right && mRect.right > tRect.left,
            menuItemCenterOnTopActions: itemCx >= tRect.left && itemCx <= tRect.right && itemCy >= tRect.top && itemCy <= tRect.bottom,
          };
        });
        await waitFrame();
        expect(lightTabState.theme).toBe('light');
        expect(lightTabState.barZIndex).toBe('100');
        expect(lightTabState.menuZIndex).toBe('100');
        expect(lightTabState.topActionsZIndex).toBe('61');
        expect(lightTabState.afterBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(lightTabState.overlapsTopActions).toBe(true);
        expect(lightTabState.menuItemCenterOnTopActions).toBe(true);
        expect((await checkHit('.tab-context-menu .menu-item')).hitOk).toBe(true);
        expect((await checkHit('.tab-context-menu .menu-item-danger')).hitOk).toBe(true);

        // Dark mode counterpart with styles-light.css disabled and competing .chat-top-actions forced to z-index: 61
        await setupDom({ panelMode: 'collapsed', tabMenu: true, theme: 'dark' });
        await page.evaluate((el) => { (el as HTMLStyleElement).disabled = true; }, lightStyleHandle);
        const darkTabState = await page.evaluate(() => {
          const topActions = document.querySelector('.chat-top-actions') as HTMLElement;
          const menu = document.querySelector('.tab-context-menu') as HTMLElement;
          topActions.style.zIndex = '61';
          const tRectBefore = topActions.getBoundingClientRect();
          menu.style.left = `${Math.max(8, Math.round(tRectBefore.right - 140))}px`;
          menu.style.top = `${Math.round(tRectBefore.top)}px`;
          const mRect = menu.getBoundingClientRect();
          const tRect = topActions.getBoundingClientRect();
          const itemRect = (menu.querySelector('.menu-item') as HTMLElement).getBoundingClientRect();
          const itemCx = itemRect.left + itemRect.width / 2;
          const itemCy = itemRect.top + itemRect.height / 2;
          return {
            theme: document.documentElement.dataset.theme,
            menuZIndex: getComputedStyle(menu).zIndex,
            topActionsZIndex: getComputedStyle(topActions).zIndex,
            overlapsTopActions: mRect.top < tRect.bottom && mRect.bottom > tRect.top && mRect.left < tRect.right && mRect.right > tRect.left,
            menuItemCenterOnTopActions: itemCx >= tRect.left && itemCx <= tRect.right && itemCy >= tRect.top && itemCy <= tRect.bottom,
          };
        });
        await waitFrame();
        expect(darkTabState.theme).toBe('dark');
        expect(darkTabState.menuZIndex).toBe('100');
        expect(darkTabState.topActionsZIndex).toBe('61');
        expect(darkTabState.overlapsTopActions).toBe(true);
        expect(darkTabState.menuItemCenterOnTopActions).toBe(true);
        expect((await checkHit('.tab-context-menu .menu-item')).hitOk).toBe(true);
        expect((await checkHit('.tab-context-menu .menu-item-danger')).hitOk).toBe(true);
        await page.evaluate((el) => { (el as HTMLStyleElement).disabled = false; }, lightStyleHandle);

        // 6. Expanded mobile composer remains viewport-anchored above chrome
        await setupDom({ panelMode: 'collapsed', expandedComposer: true });
        expect((await checkHit('.controls-wrapper-mobile-expanded .btn-input-expand-floating')).hitOk).toBe(true);
        expect((await checkHit('.controls-wrapper-mobile-expanded .controls-composer-mobile-expanded')).hitOk).toBe(true);

        // 7. Dark baseline smoke check with styles-light.css disabled
        await setupDom({ panelMode: 'fullscreen', theme: 'dark' });
        await page.evaluate((el) => { (el as HTMLStyleElement).disabled = true; }, lightStyleHandle);
        await waitFrame();
        expect((await checkHit('.task-pair-status-panel .task-pair-status-row[data-row-idx="0"]')).hitOk).toBe(true);
        await page.evaluate((el) => { (el as HTMLStyleElement).disabled = false; }, lightStyleHandle);
      }
    } finally {
      await browser.close();
    }
  });
});
