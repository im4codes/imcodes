/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE } from '../src/workspace-aggregate-colors.js';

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
  it('auto-adapts to system colorScheme, enforces light contrast across secondary panels, keeps remote desktop dark, and preserves dark mode zero-leakage', { timeout: 60000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webRoot = resolve(here, '..');
    const sharedDir = resolve(webRoot, '../shared');

    const stylesCss = readFileSync(resolve(webRoot, 'src/styles.css'), 'utf8');
    const briefCss = readFileSync(resolve(webRoot, 'src/components/global-task-mode-brief.css'), 'utf8');
    const daemonRdCss = readFileSync(resolve(webRoot, 'src/components/daemon-remote-desktop-setup.css'), 'utf8');
    const rdAccessCss = readFileSync(resolve(webRoot, 'src/components/remote-desktop-access.css'), 'utf8');
    const rdWorkspaceCss = readFileSync(resolve(webRoot, 'src/components/remote-desktop-workspace.css'), 'utf8');
    const lightCss = readFileSync(resolve(webRoot, 'src/styles-light.css'), 'utf8');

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
                <div class="remote-desktop-toolbar-shell"><button type="button">Keyboard</button></div>
              </div>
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

      // 1. Default 'system' mode follows prefers-color-scheme on init and live after mount
      await page.evaluate(() => {
        localStorage.clear();
        (window as any).__initTheme();
        (window as any).__mountThemeDemo();
      });
      await waitForResolvedTheme('light');
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');

      await page.emulateMedia({ colorScheme: 'dark' });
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
        '#launch-qwen-hint > div > div:nth-child(2)',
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
      ];
      const darkPreservedSelectors = [
        '.remote-desktop-stage',
        '.remote-desktop-toolbar-shell',
        '.remote-desktop-toolbar-shell button',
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

  it('opens and verifies every major page, dialog, drawer, popover, and menu in Light Mode (desktop & mobile) and saves /tmp screenshots', async () => {
    const { chromium } = await import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const here = dirname(fileURLToPath(import.meta.url));
    const webRoot = resolve(here, '..');
    const stylesCss = readFileSync(resolve(webRoot, 'src/styles.css'), 'utf8');
    const briefCss = readFileSync(resolve(webRoot, 'src/components/global-task-mode-brief.css'), 'utf8');
    const daemonRdCss = readFileSync(resolve(webRoot, 'src/components/daemon-remote-desktop-setup.css'), 'utf8');
    const rdAccessCss = readFileSync(resolve(webRoot, 'src/components/remote-desktop-access.css'), 'utf8');
    const rdWorkspaceCss = readFileSync(resolve(webRoot, 'src/components/remote-desktop-workspace.css'), 'utf8');
    const lightCss = readFileSync(resolve(webRoot, 'src/styles-light.css'), 'utf8');

    const fullStyleBlock = `${stylesCss}\n${lightCss}\n${briefCss}\n${daemonRdCss}\n${rdAccessCss}\n${rdWorkspaceCss}`;
    const browser = await chromium.launch({ executablePath, headless: true });

    interface SceneSpec {
      id: string;
      viewport: { width: number; height: number };
      proUnlocked?: boolean;
      nativePlatform?: 'ios' | 'mac';
      html: string;
      lightSelectors: string[];
      filledPrimarySelectors?: string[];
      darkPreservedSelectors?: string[];
    }

    const scenes: SceneSpec[] = [
      {
        id: '01-desktop-chat-cards',
        viewport: { width: 1440, height: 900 },
        proUnlocked: true,
        nativePlatform: 'mac',
        html: `
          <div class="layout" style="height:900px;display:flex;">
            <aside class="sidebar" style="width:240px;display:flex;flex-direction:column;">
              <div class="sidebar-header"><span>IM.codes</span><button class="btn desktop-pro-settings-btn is-pro-unlocked">Pro</button></div>
              <div class="sidebar-stats">2 servers online</div>
              <div class="sidebar-footer" style="margin-top:auto;">v0.1.56</div>
            </aside>
            <div style="flex:1;display:flex;flex-direction:column;min-width:0;">
              <div class="tab-bar is-workspace-aggregate">
                <div class="tab-wrap"><button class="tab active"><span class="tab-server-badge" data-server-color-slot="cobalt" style="--agg-server-rgb:48,138,250;--agg-server-badge-fg:#f0f7ff;--agg-server-active-fg:#ffffff;">m3</span><span class="tab-label-text">deck_brain</span></button></div>
                <div class="tab-wrap"><button class="tab"><span class="tab-server-badge" data-server-color-slot="jade" style="--agg-server-rgb:42,184,122;--agg-server-badge-fg:#effcf5;--agg-server-active-fg:#ffffff;">k1</span><span class="tab-label-text">w1</span></button></div>
              </div>
              <div class="shortcuts-row" style="padding:6px 10px;gap:6px;">
                <button class="shortcut-btn">Tools</button>
                <button class="shortcut-btn shortcut-btn-stop is-running"><span class="shortcut-btn-stop-icon">■</span> Stop</button>
                <button class="btn btn-primary">Send</button>
                <div class="font-prefs-popover" style="position:static;display:inline-flex;gap:6px;padding:6px 10px;">
                  <button class="font-prefs-tab">Dark</button>
                  <button class="font-prefs-tab is-active">Light</button>
                </div>
              </div>
              <div class="chat-view" style="flex:1;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:12px;">
                <div class="agent-todos" style="position:static;">
                  <button class="agent-todos-header"><span class="agent-todos-chevron">▾</span><span class="agent-todos-title">Active Tasks</span><span class="agent-todos-count">1/2</span></button>
                  <div class="agent-todos-item agent-todos-item-in_progress"><span class="agent-todos-icon">●</span><span class="agent-todos-text">Audit light-mode contrast across views</span></div>
                </div>
                <div class="chat-user chat-user-origin-user" style="padding:12px;align-self:flex-end;max-width:72%;">
                  <div class="chat-user-message-fold is-folded" style="padding-bottom:32px;">
                    <div class="chat-user-message-fold-content is-folded">User prompt with folded fade gradient and IMG_2374 attachment cards.</div>
                  </div>
                  <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">
                    <figure class="chat-local-image-preview" style="padding:0;">
                      <div style="width:140px;height:60px;background:#dbeafe;display:flex;align-items:center;justify-content:center;color:#0f172a;">PNG</div>
                      <figcaption class="chat-local-image-preview-caption"><span class="chat-path-link">IMG_2374.png</span></figcaption>
                    </figure>
                    <div class="chat-local-image-preview-fallback" style="padding:6px 8px;border:1px solid;border-radius:8px;">
                      <span class="chat-local-image-preview-error-label">Preview unavailable</span>
                      <button class="chat-local-image-preview-retry-btn">Retry</button>
                    </div>
                  </div>
                  <div class="chat-attachment-row" style="margin-top:6px;">
                    <button class="chat-attachment-dl">report.log (12 KB)</button>
                    <button class="chat-user-media-overflow-btn" style="padding:3px 8px;border:1px solid;border-radius:6px;">+2 images</button>
                  </div>
                </div>
                <div class="chat-collab-card" style="padding:10px 12px;border:1px solid;border-radius:10px;">
                  <div class="chat-collab-card-header" style="display:flex;gap:8px;align-items:center;">
                    <span class="chat-collab-card-badge">Collab · mini</span>
                    <button class="chat-collab-card-jump">Jump</button>
                    <button class="chat-collab-card-toggle">Details</button>
                  </div>
                  <div class="chat-collab-card-body">Cross-server handoff ready for light-mode verification.</div>
                  <div class="chat-collab-card-details" style="padding:6px 8px;border:1px solid;border-radius:6px;margin-top:6px;">
                    <div class="chat-collab-card-detail-row"><span class="chat-collab-card-detail-label">Target:</span> <span class="chat-collab-card-detail-text">deck_sub_35014e02</span> <code>HEAD</code></div>
                  </div>
                </div>
                <div class="task-pair-event-card task-pair-card" style="padding:10px 12px;border:1px solid;border-radius:10px;">
                  <div style="display:flex;gap:8px;align-items:center;">
                    <span class="task-pair-chip-task"><strong>Unify Light Mode CSS</strong></span>
                    <span class="task-pair-chip-status status-paused">In Audit</span>
                    <span class="task-pair-card-time">07:20</span>
                  </div>
                  <div class="task-pair-brief">
                    <div class="task-pair-brief-actions">
                      <button class="task-pair-brief-checklist-toggle"><span class="task-pair-brief-checklist-label">Checklist</span><span class="task-pair-brief-checklist-summary">2/2</span></button>
                      <button class="task-pair-brief-copy">Copy</button>
                    </div>
                    <div class="task-pair-brief-checklist-panel" style="padding:6px 8px;border:1px solid;border-radius:7px;margin-top:4px;">
                      <div class="task-pair-brief-checklist">
                        <div class="task-pair-brief-checklist-heading"><span>Impl</span><span>Audit</span><span>Item</span></div>
                        <div class="task-pair-brief-checklist-row"><input type="checkbox" checked readonly /><input type="checkbox" checked readonly /><span>Light & Dark contrast >= 4.5:1</span></div>
                      </div>
                    </div>
                    <div class="task-pair-brief-content"><div class="chat-rich-text"><p>Markdown brief preview inside expanded TaskPair card.</p></div></div>
                    <div class="task-pair-brief-bottom-actions"><button class="task-pair-brief-collapse-bottom">Collapse</button></div>
                  </div>
                  <div class="task-pair-card-history" style="padding:8px;border-radius:6px;margin-top:6px;">
                    <h4>Progression</h4>
                    <div class="task-pair-card-history-item"><span class="task-pair-card-history-actor">Executor -> Auditor</span><p class="task-pair-card-history-note">Checks attached</p></div>
                  </div>
                </div>
                <div class="chat-memory-context" style="padding:8px 10px;border:1px solid;border-radius:8px;">
                  <div class="chat-memory-context-title">Recalled Memory</div>
                  <div class="chat-memory-context-item-summary">Previous contrast check rule matched.</div>
                </div>
                <div class="chat-file-change" style="padding:8px 10px;border:1px solid;border-radius:8px;">
                  <div class="chat-file-change-title">web/src/styles-light.css</div>
                  <pre class="chat-file-change-diff-pre-added">+ html[data-theme="light"] .chat-collab-card</pre>
                  <pre class="chat-file-change-diff-pre-removed">- dark surface leak</pre>
                </div>
                <div class="chat-tool-activity" style="padding:6px 10px;border:1px solid;border-radius:8px;">
                  <span class="chat-tool-activity-label">Tool Activity</span>
                  <span class="chat-tool-activity-collapse-label">Collapsed</span>
                </div>
              </div>
              <div class="chat-tts-settings-popover" style="position:static;margin:6px 12px;">
                <span class="chat-tts-settings-label">Read Aloud Speed</span>
                <button class="chat-tts-settings-rate-btn">1.25x</button>
              </div>
            </div>
          </div>
        `,
        lightSelectors: [
          '.sidebar', '.sidebar-footer', '.desktop-pro-settings-btn.is-pro-unlocked',
          '.font-prefs-tab', '.font-prefs-tab.is-active',
          '.agent-todos', '.agent-todos-title',
          '.chat-user.chat-user-origin-user', '.chat-local-image-preview', '.chat-local-image-preview-caption',
          '.chat-local-image-preview-fallback', '.chat-local-image-preview-error-label', '.chat-local-image-preview-retry-btn',
          '.chat-attachment-dl', '.chat-user-media-overflow-btn',
          '.chat-collab-card', '.chat-collab-card-badge', '.chat-collab-card-details',
          '.task-pair-event-card', '.task-pair-card-history', '.task-pair-brief-actions button', '.task-pair-brief-checklist-label', '.task-pair-brief-checklist-panel', '.task-pair-brief-content', '.task-pair-brief-collapse-bottom', '.chat-memory-context',
          '.chat-file-change-diff-pre-added', '.chat-file-change-diff-pre-removed',
          '.chat-tool-activity', '.chat-tts-settings-popover',
        ],
        filledPrimarySelectors: ['.btn.btn-primary'],
      },
      {
        id: '02-desktop-session-settings-daemon',
        viewport: { width: 1440, height: 900 },
        proUnlocked: true,
        nativePlatform: 'mac',
        html: `
          <div class="dashboard-page" style="display:grid;grid-template-columns:1fr 1fr;gap:16px;padding:16px;min-height:900px;box-sizing:border-box;">
            <div class="session-settings-dialog" style="display:flex;flex-direction:column;position:static;width:100%;">
              <div class="session-settings-header" style="display:flex;justify-content:space-between;align-items:center;">
                <span class="session-settings-title">Session Settings</span>
                <button class="session-settings-close">×</button>
              </div>
              <div class="session-settings-body">
                <div class="session-settings-card">
                  <div class="session-settings-card-title">Execution Pool</div>
                  <select class="input"><option>Primary Pool</option></select>
                  <button class="session-settings-pool-add">+</button>
                  <div class="session-settings-notice">Pool configured cleanly</div>
                </div>
                <div class="verification-machines-section" style="padding:10px;border:1px solid #cbd5e1;border-radius:8px;">
                  <div class="verification-machines-purpose" style="padding:8px;border:1px solid;">Verification Target</div>
                  <select><option>mini (macOS)</option></select>
                  <button class="verification-machine-save">Save</button>
                  <button class="verification-machine-delete">Delete</button>
                </div>
              </div>
              <div class="session-settings-footer" style="padding:12px 18px;display:flex;justify-content:flex-end;gap:8px;border-top:1px solid;">
                <button class="btn btn-secondary">Cancel</button>
                <button class="btn btn-primary">Save</button>
              </div>
            </div>
            <div class="daemon-details-panel" style="position:static;width:100%;padding:16px;border:1px solid;border-radius:12px;">
              <div class="daemon-details-header" style="display:flex;justify-content:space-between;align-items:center;padding:10px;border:1px solid;border-radius:8px;">
                <span class="daemon-details-kicker">DAEMON STATUS · v0.1.56</span>
                <button class="daemon-details-close">×</button>
              </div>
              <div class="daemon-details-card" style="margin-top:10px;padding:12px;border:1px solid;border-radius:8px;">
                <div>CPU 14% · Memory 620 MB</div>
                <div class="daemon-details-disk-track" style="height:6px;border-radius:999px;margin-top:8px;"></div>
              </div>
              <div class="daemon-details-direct-diagnostics" style="margin-top:10px;padding:10px;border:1px solid;border-radius:8px;">
                <div class="daemon-details-direct-result">Direct tunnel reachable (12ms)</div>
                <button class="daemon-details-direct-refresh">Refresh</button>
              </div>
            </div>
          </div>
        `,
        lightSelectors: [
          '.session-settings-dialog', '.session-settings-header', '.session-settings-title', '.session-settings-close',
          '.session-settings-card', '.session-settings-dialog select.input', '.session-settings-pool-add',
          '.session-settings-notice', '.session-settings-footer',
          '.verification-machines-purpose', '.verification-machines-section select', '.verification-machine-save', '.verification-machine-delete',
          '.daemon-details-panel', '.daemon-details-header', '.daemon-details-card', '.daemon-details-direct-diagnostics', '.daemon-details-direct-refresh',
        ],
        filledPrimarySelectors: ['.session-settings-footer .btn-primary'],
      },
      {
        id: '03-desktop-global-task-supervision',
        viewport: { width: 1440, height: 900 },
        proUnlocked: true,
        nativePlatform: 'mac',
        html: `
          <div class="global-task-mode-overlay" style="position:static;min-height:900px;height:auto;padding:16px;display:grid;grid-template-columns:1fr 380px;gap:14px;box-sizing:border-box;overflow:visible;">
            <div style="min-width:0;">
              <div class="global-task-mode-topbar" style="display:flex;gap:8px;align-items:center;padding:10px 14px;border:1px solid;border-radius:10px;">
                <button class="global-task-mode-entry-btn">Tasks</button>
                <button class="global-task-mode-filter-pill is-active">Active <span class="global-task-mode-filter-count">3</span></button>
                <button class="global-task-server-filter-btn">All Servers</button>
              </div>
              <div class="global-task-card" style="margin-top:12px;padding:14px;border:1px solid;border-radius:12px;">
                <div class="global-task-card-title">Light-Mode High-Craft Overhaul</div>
                <div class="global-task-card-timing">2m ago</div>
                <div class="global-task-progress-track" style="height:6px;margin:8px 0;"><div class="global-task-progress-impl-bar" style="width:70%;height:100%;"></div></div>
                <span class="global-task-progress-impl-label">Implemented 70%</span> · <span class="global-task-progress-audit-label">Audited 50%</span>
              </div>
              <div class="global-task-brief-hud-backdrop" style="position:static;margin-top:14px;padding:16px;border-radius:12px;height:auto;">
                <div class="global-task-brief-hud" style="position:static;padding:14px;border:1px solid;border-radius:10px;width:auto;max-height:none;">
                  <div class="global-task-brief-hud-header" style="padding:8px 10px;border-radius:8px;">
                    <span class="global-task-brief-hud-kicker">BRIEF HUD</span>
                    <div class="global-task-brief-hud-title">Verify WCAG AA Contrast</div>
                  </div>
                  <div style="display:flex;gap:8px;margin-top:10px;">
                    <button class="global-task-brief-hud-tab is-active">Checklist</button>
                    <button class="global-task-brief-hud-btn-primary">Approve</button>
                  </div>
                </div>
              </div>
            </div>
            <aside class="supervision-task-console" style="position:static;width:100%;height:auto;border:1px solid;border-radius:12px;display:flex;flex-direction:column;">
              <div class="supervision-task-console-header" style="padding:10px 12px;border-bottom:1px solid;"><h2>Supervision Console</h2></div>
              <div class="supervision-task-console-tabs">
                <button aria-selected="true">Active <span>2</span></button>
                <button>Completed <span>12</span></button>
              </div>
              <div class="supervision-task-console-body">
                <div class="supervision-task-console-task" style="padding:10px;border:1px solid;border-radius:8px;">
                  <div class="supervision-task-console-task-title"><strong>CSS Audit</strong> <small>Round 1</small></div>
                  <div class="supervision-task-console-assignment" style="margin-top:8px;">
                    <div class="supervision-task-console-role">Executor</div>
                    <button class="supervision-task-console-owner">Ag4 <small>deck_sub_4y0g3g5t</small></button>
                  </div>
                  <span class="supervision-task-console-status status-rework">Rework</span>
                  <span class="supervision-task-console-status status-committed">Committed</span>
                </div>
              </div>
            </aside>
          </div>
        `,
        lightSelectors: [
          '.global-task-mode-overlay', '.global-task-mode-topbar', '.global-task-mode-entry-btn',
          '.global-task-mode-filter-pill.is-active', '.global-task-server-filter-btn',
          '.global-task-card', '.global-task-card-title', '.global-task-progress-impl-label', '.global-task-progress-audit-label',
          '.global-task-brief-hud-backdrop', '.global-task-brief-hud', '.global-task-brief-hud-header', '.global-task-brief-hud-title',
          '.supervision-task-console', '.supervision-task-console-header', '.supervision-task-console-tabs button[aria-selected="true"]',
          '.supervision-task-console-task', '.supervision-task-console-assignment', '.supervision-task-console-owner',
          '.supervision-task-console-status.status-rework', '.supervision-task-console-status.status-committed',
        ],
        filledPrimarySelectors: ['.global-task-brief-hud-tab.is-active', '.global-task-brief-hud-btn-primary'],
      },
      {
        id: '04-desktop-controlled-nodes-rd',
        viewport: { width: 1440, height: 900 },
        proUnlocked: true,
        html: `
          <div class="controlled-nodes-panel" style="position:static;min-height:900px;padding:16px;display:flex;flex-direction:column;gap:12px;">
            <div class="controlled-nodes-hero" style="padding:14px;border:1px solid;border-radius:12px;display:flex;justify-content:space-between;align-items:center;">
              <div><span class="controlled-nodes-kicker">CONTROLLED NODES</span><h2>Fleet Manager</h2></div>
              <div class="controlled-nodes-metrics" style="padding:6px 10px;">
                <div class="controlled-nodes-metric is-online"><span>Online</span><strong>4</strong></div>
                <div class="controlled-nodes-metric is-exec"><span>Exec</span><strong>2</strong></div>
              </div>
            </div>
            <div class="controlled-nodes-machine-row" style="border:1px solid;border-radius:10px;">
              <div>
                <div class="controlled-nodes-machine-name">mini (macOS) <span class="controlled-nodes-edition-badge">Pro</span></div>
                <div class="controlled-nodes-machine-meta">Connected · v0.1.56</div>
              </div>
              <div class="controlled-nodes-machine-actions" style="display:flex;gap:8px;">
                <button>Desktop</button>
                <button class="controlled-nodes-danger-action">Disconnect</button>
              </div>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
              <div class="remote-desktop-access-card" style="padding:12px;border:1px solid;border-radius:10px;">
                <div>Remote Access Links</div>
                <button class="daemon-rd-setup-primary" style="margin-top:8px;padding:6px 12px;border-radius:6px;border:1px solid;">Enable RD</button>
              </div>
              <div class="remote-desktop-file-drawer" style="position:static;padding:12px;border:1px solid;border-radius:10px;">
                <div class="remote-desktop-file-drawer-head" style="padding:6px 8px;border:1px solid;border-radius:6px;">
                  <span class="remote-desktop-file-drawer-copy">File Transfer</span>
                  <button class="remote-desktop-file-control is-close">Close</button>
                </div>
                <div class="remote-desktop-file-empty" style="padding:8px;">Drop files to transfer</div>
              </div>
            </div>
            <div class="remote-desktop-stage" style="height:140px;border-radius:10px;padding:10px;">
              <div class="remote-desktop-toolbar-shell" style="display:inline-flex;border-radius:8px;">
                <div class="remote-desktop-toolbar" style="border-radius:8px;gap:8px;">
                  <span>Remote Stage</span>
                  <div class="remote-desktop-files"><button type="button">Keyboard</button></div>
                </div>
              </div>
              <div class="xterm" style="margin-top:8px;padding:6px 10px;background:#090d14;color:#e2e8f0;border-radius:6px;">$ uname -a</div>
            </div>
          </div>
        `,
        lightSelectors: [
          '.controlled-nodes-panel', '.controlled-nodes-hero', '.controlled-nodes-metrics',
          '.controlled-nodes-machine-row', '.controlled-nodes-machine-name', '.controlled-nodes-edition-badge',
          '.controlled-nodes-machine-actions button', '.controlled-nodes-danger-action',
          '.remote-desktop-access-card', '.remote-desktop-file-drawer', '.remote-desktop-file-drawer-head', '.remote-desktop-file-control.is-close',
        ],
        filledPrimarySelectors: ['.daemon-rd-setup-primary'],
        darkPreservedSelectors: ['.remote-desktop-stage', '.remote-desktop-toolbar-shell', '.remote-desktop-toolbar-shell button', '.xterm'],
      },
      {
        id: '05-desktop-cloud-docs-fb-repo',
        viewport: { width: 1440, height: 900 },
        html: `
          <div class="dashboard-page" style="display:grid;grid-template-columns:1fr 1fr;gap:14px;padding:16px;min-height:900px;box-sizing:border-box;align-items:start;">
            <div class="cloud-docs-standalone-root" style="width:100%;height:auto;min-height:0;overflow:visible;padding:12px;border:1px solid;border-radius:12px;display:flex;flex-direction:column;gap:10px;box-sizing:border-box;">
              <div class="cloud-docs-header" style="padding:8px 10px;border:1px solid;border-radius:8px;display:flex;justify-content:space-between;align-items:center;">
                <span class="cloud-docs-brand-title">Cloud Docs</span>
                <button class="btn desktop-cloud-docs-marquee-btn"><span>AI Assist</span></button>
              </div>
              <div class="cloud-docs-list-head" style="padding:6px 10px;border:1px solid;border-radius:8px;">
                <span class="cloud-docs-row-title">Architecture.md</span> · <span class="cloud-docs-time">Updated today</span>
              </div>
              <div class="cloud-docs-mini-chat" style="position:static;width:100%;height:auto;">
                <div class="cloud-docs-mini-chat-header"><span class="cloud-docs-mini-chat-title">Doc Assistant</span><button class="cloud-docs-mini-chat-close">×</button></div>
                <div style="padding:10px;" class="cloud-docs-meta">Ready to edit document.</div>
              </div>
            </div>
            <div class="fb-modal" style="position:static;width:100%;max-width:none;height:auto;max-height:none;border:1px solid;border-radius:12px;display:flex;flex-direction:column;box-sizing:border-box;">
              <div class="fb-header" style="padding:8px 12px;display:flex;justify-content:space-between;align-items:center;">
                <span>Files & Diffs</span>
                <button class="fb-diff-toggle">Inline Diff</button>
              </div>
              <div class="fb-list-toolbar" style="padding:6px 10px;border-bottom:1px solid;"><span class="fb-list-header-cell">styles-light.css</span></div>
              <div class="fb-preview-md" style="padding:12px;">
                <h1>Light Preview Heading</h1>
                <p>Inline <code>code</code> and table cell readability check.</p>
              </div>
              <div class="fb-lightbox-actions" style="position:static;transform:none;margin:8px auto;">
                <button class="fb-lightbox-action">Zoom +</button>
                <button class="fb-lightbox-action">Download</button>
              </div>
            </div>
          </div>
        `,
        lightSelectors: [
          '.cloud-docs-standalone-root', '.cloud-docs-header', '.cloud-docs-brand-title', '.desktop-cloud-docs-marquee-btn',
          '.cloud-docs-list-head', '.cloud-docs-mini-chat', '.cloud-docs-mini-chat-header', '.cloud-docs-mini-chat-title',
          '.fb-modal', '.fb-diff-toggle', '.fb-list-toolbar', '.fb-preview-md', '.fb-preview-md code',
          '.fb-lightbox-actions', '.fb-lightbox-action',
        ],
      },
      {
        id: '06-desktop-secondary-panels',
        viewport: { width: 1440, height: 900 },
        proUnlocked: true,
        html: `
          <div class="dashboard-page" style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;padding:14px;min-height:900px;box-sizing:border-box;align-items:start;">
            <div class="discussions-layout" style="height:auto;min-height:0;overflow:visible;display:flex;flex-direction:column;gap:8px;padding:10px;border:1px solid;border-radius:10px;">
              <div class="discussions-progress-strip" style="padding:8px;border:1px solid;border-radius:8px;">
                <div class="discussions-progress-title">Team Discussion · Round 2</div>
                <div class="discussions-progress-bar" style="height:6px;margin-top:6px;"><div class="discussions-progress-fill" style="width:60%;height:100%;"></div></div>
              </div>
              <div class="p2p-ring-status" style="padding:6px;border:1px solid;border-radius:6px;">P2P Ring Ready</div>
            </div>
            <div class="cron-execution-page" style="height:auto;min-height:0;overflow:visible;padding:10px;border:1px solid;border-radius:10px;">
              <div class="cron-execution-hero" style="padding:8px;border:1px solid;border-radius:8px;">
                <div class="cron-execution-card-title">Nightly Verification</div>
                <button class="cron-btn--primary" style="margin-top:6px;padding:4px 10px;border-radius:6px;border:1px solid;">Run Now</button>
              </div>
            </div>
            <div class="capabilities-panel" style="position:static;width:auto;height:auto;min-height:0;overflow:visible;padding:10px;border:1px solid;border-radius:10px;">
              <div class="cc-preset-row" style="padding:8px;border:1px solid;border-radius:8px;">
                <span class="cc-preset-row-name">Anthropic Preset</span>
                <button class="capability-button-primary" style="margin-left:8px;padding:4px 10px;border-radius:6px;border:1px solid;">Apply</button>
              </div>
              <div class="quick-sdk-model-split" style="height:auto;margin-top:8px;border:1px solid;border-radius:8px;">
                <div class="quick-sdk-model-sdks" style="padding:6px;"><div class="quick-sdk-model-item">Claude Code SDK</div></div>
              </div>
            </div>
            <div class="openspec-auto-details-panel" style="position:static;width:auto;min-width:0;height:auto;min-height:0;overflow:visible;padding:10px;border:1px solid;border-radius:10px;">
              <div class="openspec-auto-hero" style="padding:8px;border:1px solid;border-radius:8px;">
                <span class="openspec-auto-kicker">OPENSPEC</span>
                <div class="openspec-auto-hero-message">Spec check ready</div>
              </div>
            </div>
            <div class="shared-context-shell" style="height:auto;min-height:0;overflow:visible;padding:10px;border:1px solid;border-radius:10px;">
              <div class="message-pins-panel" style="position:static;width:auto;height:auto;padding:8px;border:1px solid;border-radius:8px;">
                <span class="message-pins-count">2 pinned</span>
                <div class="ask-question-timeline-card" style="padding:8px;border:1px solid;border-radius:8px;margin-top:6px;">
                  <div class="ask-question-timeline-question">Confirm deployment target?</div>
                  <button class="ask-btn-submit" style="margin-top:6px;padding:4px 10px;border-radius:6px;border:1px solid;">Confirm</button>
                </div>
              </div>
            </div>
            <div class="settings-page-root" style="position:static;height:auto;min-height:0;overflow:visible;padding:10px;border:1px solid;border-radius:10px;">
              <div class="pc-app-update-banner" style="margin:0;border:1px solid;border-radius:8px;">
                <div><div class="pc-app-update-title">Desktop v0.1.57 Ready</div><div class="pc-app-update-body">Click to restart</div></div>
              </div>
              <div class="client-downloads-header" style="margin-top:8px;padding:8px;border:1px solid;border-radius:8px;display:flex;align-items:center;gap:8px;">
                <span class="client-downloads-os-logo client-downloads-os-apple">Apple</span>
                <span>macOS Universal</span>
              </div>
            </div>
          </div>
        `,
        lightSelectors: [
          '.discussions-layout', '.discussions-progress-strip', '.discussions-progress-title', '.p2p-ring-status',
          '.cron-execution-page', '.cron-execution-hero', '.cron-execution-card-title',
          '.capabilities-panel', '.cc-preset-row', '.cc-preset-row-name', '.quick-sdk-model-sdks', '.quick-sdk-model-item',
          '.openspec-auto-details-panel', '.openspec-auto-hero', '.openspec-auto-hero-message',
          '.shared-context-shell', '.message-pins-panel', '.ask-question-timeline-card',
          '.settings-page-root', '.pc-app-update-banner', '.pc-app-update-title', '.client-downloads-header', '.client-downloads-os-apple',
        ],
        filledPrimarySelectors: ['.cron-btn--primary', '.capability-button-primary', '.ask-btn-submit'],
      },
      {
        id: '07-mobile-chat-menu-voice',
        viewport: { width: 390, height: 844 },
        proUnlocked: true,
        nativePlatform: 'ios',
        html: `
          <div class="layout layout-mobile" style="min-height:844px;height:auto;display:flex;flex-direction:column;position:relative;overflow:visible;">
            <header class="mobile-server-bar" style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid;flex-shrink:0;">
              <button class="mobile-sidebar-toggle">☰</button>
              <button class="mobile-server-btn"><span class="mobile-server-btn-name">m3</span></button>
              <div class="mobile-server-actions"><button class="view-toggle mobile-cloud-docs-marquee-btn"><span>Docs</span></button></div>
            </header>
            <div class="mobile-server-menu" style="position:static;margin:8px;width:auto;max-height:none;flex-shrink:0;">
              <div class="mobile-server-menu-top-row"><button class="mobile-server-menu-item mobile-server-menu-home">All Servers</button><button class="mobile-server-menu-item mobile-server-menu-change">Switch</button></div>
              <div class="mobile-server-menu-desk-row"><span>Workbench</span><button class="mobile-server-menu-item mobile-server-menu-controlled-nodes">Nodes</button></div>
              <div class="mobile-server-menu-server pinned active" style="padding:8px 10px;margin:4px;">m3 (mac) <span class="mobile-server-menu-remark">primary</span></div>
            </div>
            <div class="chat-view" style="flex:0 0 auto;overflow:visible;padding:10px;display:flex;flex-direction:column;gap:10px;">
              <div class="chat-user chat-user-origin-user" style="padding:10px;">
                <div class="chat-user-message-fold is-folded" style="padding-bottom:28px;">Mobile long message fold gradient check</div>
                <figure class="chat-local-image-preview" style="margin-top:6px;"><figcaption class="chat-local-image-preview-caption">IMG_2374.png</figcaption></figure>
              </div>
              <div class="chat-collab-card" style="padding:8px 10px;border:1px solid;border-radius:8px;">
                <span class="chat-collab-card-badge">Collab</span> <span class="chat-collab-card-body">Mobile collab card</span>
              </div>
              <div class="task-pair-event-card" style="padding:8px 10px;border:1px solid;border-radius:8px;">
                <span class="task-pair-chip-task"><strong>Mobile Task Pair</strong></span>
              </div>
            </div>
            <div class="voice-hold-hud-atmosphere" style="position:static;inset:auto;width:auto;height:auto;flex-shrink:0;margin:8px;border-radius:14px;padding:6px;">
              <div class="voice-hold-hud-card" style="position:static;width:auto;max-width:none;flex-shrink:0;padding:12px;border:1px solid;border-radius:14px;display:flex;flex-direction:column;gap:6px;">
                <div class="voice-hold-hud-service">Whisper Streaming</div>
                <div class="voice-hold-hud-waveform" style="display:flex;gap:4px;align-items:center;height:28px;"><span class="voice-hold-hud-bar"></span><span class="voice-hold-hud-bar"></span></div>
                <div class="voice-hold-hud-transcript" style="max-width:100%;">Listening in light mode...</div>
                <div class="voice-hold-hud-active-hint" style="margin-top:4px;">Release to send</div>
              </div>
            </div>
            <div class="mobile-controls" style="margin:6px 8px;flex-shrink:0;">
              <textarea class="mobile-input" rows="1">Reply here...</textarea>
              <div style="display:flex;gap:8px;"><button class="btn-mobile-send" style="flex:1;">Send</button><button class="btn-mobile-stop" style="flex:1;">Stop</button></div>
            </div>
          </div>
        `,
        lightSelectors: [
          '.mobile-server-bar', '.mobile-server-btn', '.mobile-cloud-docs-marquee-btn',
          '.mobile-server-menu', '.mobile-server-menu-home', '.mobile-server-menu-desk-row',
          '.mobile-server-menu-server.pinned.active',
          '.chat-user.chat-user-origin-user', '.chat-local-image-preview-caption',
          '.chat-collab-card', '.task-pair-event-card',
          '.voice-hold-hud-card', '.voice-hold-hud-service', '.voice-hold-hud-transcript', '.voice-hold-hud-active-hint',
          '.mobile-controls', '.mobile-input', '.btn-mobile-send', '.btn-mobile-stop',
        ],
      },
      {
        id: '08-mobile-modals-global-cloud',
        viewport: { width: 390, height: 844 },
        proUnlocked: true,
        nativePlatform: 'ios',
        html: `
          <div class="layout layout-mobile" style="min-height:844px;padding:10px;display:flex;flex-direction:column;gap:12px;box-sizing:border-box;">
            <div class="session-settings-dialog" style="position:static;width:100%;max-width:100%;">
              <div class="session-settings-header"><span class="session-settings-title">Mobile Session Settings</span></div>
              <div class="session-settings-body" style="padding:12px;">
                <select class="input"><option>Default Pool</option></select>
              </div>
              <div class="session-settings-footer" style="padding:10px 12px;display:flex;justify-content:flex-end;gap:8px;">
                <button class="btn btn-primary">Done</button>
              </div>
            </div>
            <div class="global-task-brief-hud-backdrop" style="position:static;padding:10px;border-radius:10px;">
              <div class="global-task-brief-hud" style="position:static;padding:10px;border:1px solid;border-radius:10px;">
                <div class="global-task-brief-hud-title">Mobile Brief HUD</div>
              </div>
            </div>
            <div class="cloud-docs-preview-more-menu" style="position:static;">
              <button class="cloud-docs-popover-item">Export DOCX</button>
              <button class="cloud-docs-popover-item">Share Link</button>
            </div>
            <div class="controlled-nodes-card" style="padding:10px;border:1px solid;border-radius:10px;">
              <div class="controlled-nodes-machine-name">office-win</div>
            </div>
          </div>
        `,
        lightSelectors: [
          '.session-settings-dialog', '.session-settings-footer',
          '.global-task-brief-hud-backdrop', '.global-task-brief-hud', '.global-task-brief-hud-title',
          '.cloud-docs-preview-more-menu', '.cloud-docs-popover-item', '.controlled-nodes-card', '.controlled-nodes-machine-name',
        ],
        filledPrimarySelectors: ['.session-settings-footer .btn-primary'],
      },
    ];

    try {
      for (const scene of scenes) {
        const page = await browser.newPage({ viewport: scene.viewport });
        await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
        await page.setContent(`<!doctype html><html data-theme="light"><head><meta charset="utf-8"><style>${fullStyleBlock}</style></head><body style="margin:0;">${scene.html}</body></html>`);
        await page.evaluate(({ proUnlocked, nativePlatform }) => {
          document.documentElement.dataset.theme = 'light';
          if (proUnlocked) document.documentElement.classList.add('pro-unlocked');
          if (nativePlatform === 'ios') {
            document.documentElement.setAttribute('data-native-platform', 'ios');
            document.documentElement.classList.add('native-ios-mac');
          } else if (nativePlatform === 'mac') {
            document.documentElement.classList.add('native-mac-desktop');
          }
        }, { proUnlocked: Boolean(scene.proUnlocked), nativePlatform: scene.nativePlatform ?? null });
        const waitForTransitions = () => page.evaluate(async () => {
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const animations = document.getAnimations({ subtree: true })
            .filter((a) => typeof CSSTransition !== 'undefined' && a instanceof CSSTransition);
          await Promise.race([
            Promise.all(animations.map((a) => a.finished.catch(() => undefined))),
            new Promise((r) => setTimeout(r, 500)),
          ]);
        });
        await waitForTransitions();

        await page.screenshot({ path: `/tmp/light-mode-verify-${scene.id}.png`, fullPage: true });

        const measurePage = async (fallbackBg: [number, number, number]) => page.evaluate(({ lightSelectors, filledPrimarySelectors, darkPreservedSelectors, fallbackBgRgb }) => {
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
            let out: [number, number, number] = fallbackBgRgb;
            for (let i = chain.length - 1; i >= 0; i--) {
              const [r, g, b, a] = chain[i];
              out = [r * a + out[0] * (1 - a), g * a + out[1] * (1 - a), b * a + out[2] * (1 - a)];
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
            const l1 = luminance(a), l2 = luminance(b);
            return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          }
          const measure = (sels: string[]) => sels.map((sel) => {
            const el = document.querySelector(sel);
            if (!el) return { sel, found: false, bgLum: -1, contrast: 0, bg: '', fg: '' };
            const cs = getComputedStyle(el);
            const bgRgb = effectiveBg(el);
            const fgRaw = parseRgba(cs.color);
            return {
              sel,
              found: true,
              bgLum: luminance(bgRgb),
              contrast: contrast([fgRaw[0], fgRaw[1], fgRaw[2]], bgRgb),
              bg: cs.backgroundColor,
              fg: cs.color,
            };
          });
          return {
            light: measure(lightSelectors),
            filled: measure(filledPrimarySelectors),
            dark: measure(darkPreservedSelectors),
          };
        }, {
          lightSelectors: scene.lightSelectors,
          filledPrimarySelectors: scene.filledPrimarySelectors ?? [],
          darkPreservedSelectors: scene.darkPreservedSelectors ?? [],
          fallbackBgRgb: fallbackBg,
        });

        const metrics = await measurePage([255, 255, 255]);

        for (const r of metrics.light) {
          expect(r.found, `[${scene.id}] Missing ${r.sel}`).toBe(true);
          expect(r.bgLum, `[${scene.id}] ${r.sel} dark bg leak (bg=${r.bg}, lum=${r.bgLum})`).toBeGreaterThan(0.65);
          expect(r.contrast, `[${scene.id}] ${r.sel} contrast ${r.contrast.toFixed(2)} < 4.5 (fg=${r.fg}, bg=${r.bg})`).toBeGreaterThanOrEqual(4.5);
        }
        for (const r of metrics.filled) {
          expect(r.found, `[${scene.id}] Missing primary ${r.sel}`).toBe(true);
          expect(r.contrast, `[${scene.id}] ${r.sel} primary contrast ${r.contrast.toFixed(2)} < 4.5 (fg=${r.fg}, bg=${r.bg})`).toBeGreaterThanOrEqual(4.5);
        }
        for (const r of metrics.dark) {
          expect(r.found, `[${scene.id}] Missing dark preserved ${r.sel}`).toBe(true);
          expect(r.bgLum, `[${scene.id}] ${r.sel} dark surface broken (lum=${r.bgLum})`).toBeLessThan(0.08);
          expect(r.contrast, `[${scene.id}] ${r.sel} dark contrast < 4.5`).toBeGreaterThanOrEqual(4.5);
        }

        // Verify explicit dark mode AND unset default theme remain untouched (zero Light CSS leakage)
        await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
        await page.evaluate(() => {
          document.documentElement.dataset.theme = 'dark';
        });
        await waitForTransitions();
        await page.screenshot({ path: `/tmp/dark-mode-verify-${scene.id}.png`, fullPage: true });
        const explicitDarkMetrics = await measurePage([10, 14, 20]);

        await page.evaluate(() => {
          document.documentElement.removeAttribute('data-theme');
        });
        await waitForTransitions();
        const unsetDarkMetrics = await measurePage([10, 14, 20]);

        expect(unsetDarkMetrics).toEqual(explicitDarkMetrics);
        // Confirm dark mode surfaces stay dark (never stained bright white) and dark-preserved canvases stay dark
        expect(explicitDarkMetrics.light[0].bgLum, `[${scene.id}] dark mode root leaked light bg`).toBeLessThan(0.25);
        for (const r of explicitDarkMetrics.dark) {
          expect(r.bgLum, `[${scene.id}] dark mode ${r.sel} canvas broken`).toBeLessThan(0.08);
        }

        await page.close();
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});
