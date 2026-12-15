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
                      style="--agg-server-rgb: 100, 158, 226; --agg-server-badge-fg: #b6d4f8; --agg-server-active-fg: #e2effd;"
                    >srv-a</span></span>
                    <span class="tab-agg-main"><span class="tab-label-text">Worker A</span></span>
                  </button></div>
                  <div class="tab-wrap"><button id="agg-tab-active" class="tab active">
                    <span class="tab-top-left-badges"><span
                      class="tab-server-badge"
                      data-server-color-slot="sage"
                      style="--agg-server-rgb: 128, 168, 152; --agg-server-badge-fg: #b2cfc3; --agg-server-active-fg: #dfece6;"
                    >srv-b</span></span>
                    <span class="tab-agg-main"><span class="tab-label-text">Worker B</span></span>
                  </button></div>
                  <div class="tab-wrap"><button id="agg-tab-brain-active" class="tab brain active">
                    <span class="tab-top-left-badges"><span
                      class="tab-server-badge"
                      data-server-color-slot="champagne"
                      style="--agg-server-rgb: 212, 174, 112; --agg-server-badge-fg: #ebd2a6; --agg-server-active-fg: #f8ecd6;"
                    >srv-c</span></span>
                    <span class="tab-agg-main"><span class="tab-label-text">Brain C</span></span>
                  </button></div>
                  <div class="tab-wrap"><button id="agg-tab-offline" class="tab tab-workspace-offline">
                    <span class="tab-top-left-badges"><span
                      class="tab-server-badge is-offline"
                      data-server-color-slot="copper"
                      style="--agg-server-rgb: 204, 134, 106; --agg-server-badge-fg: #e6b9a6; --agg-server-active-fg: #f6e1d7;"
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
                      style="--agg-server-rgb: 164, 138, 224; --agg-server-badge-fg: #cec0f4; --agg-server-active-fg: #ebe4fc;"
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
        () => `<style>${stylesCss}\n${briefCss}\n${daemonRdCss}\n${lightCss}</style></head>`,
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
      expect(lightTabVsBadge.badgeInactive.borderTopColor).toContain('100, 158, 226');
      expect(lightTabVsBadge.badgeActive.borderTopColor).toContain('128, 168, 152');
      expect(lightTabVsBadge.badgeBrainActive.borderTopColor).toContain('212, 174, 112');
      expect(lightTabVsBadge.badgeOffline.borderTopColor).toContain('204, 134, 106');
      expect(lightTabVsBadge.badgeMobileActive.borderTopColor).toContain('164, 138, 224');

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
      expect(darkReport['#agg-tab-inactive .tab-server-badge'].color).toBe('rgb(182, 212, 248)');
      expect(darkReport['#agg-tab-active .tab-server-badge'].color).toBe('rgb(223, 236, 230)');
      expect(darkReport['#agg-tab-brain-active .tab-server-badge'].color).toBe('rgb(248, 236, 214)');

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
});
