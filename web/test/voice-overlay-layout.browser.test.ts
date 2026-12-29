/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const sharedRoot = resolve(webRoot, '../shared');

describe('VoiceOverlay responsive mobile header layout in Chromium', () => {
  const require = createRequire(import.meta.url);
  const { chromium } = require('playwright') as typeof import('playwright');
  const executablePath = existsSync(chromium.executablePath())
    ? chromium.executablePath()
    : (existsSync('/snap/bin/chromium') ? '/snap/bin/chromium' : '');

  it('demonstrates pre-fix counterexamples in Chromium', { timeout: 35000 }, async () => {
    if (!executablePath) return;

    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      // Counterexample 1: Original bug on 360x780 (actions push close button off-screen past 360px)
      {
        const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
        await page.setContent(`
          <!doctype html>
          <html>
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>
              * { box-sizing: border-box; margin: 0; padding: 0; }
              body { background: #020617; font-family: sans-serif; }
              .voice-overlay {
                position: fixed; inset: 0; width: 100%;
                padding: 0 20px 20px;
                overflow: hidden;
                background: #020617;
              }
              .voice-overlay-header {
                display: flex; align-items: center; justify-content: space-between;
                gap: 8px; width: 100%; padding: 16px 0 0;
              }
              .voice-overlay-status {
                display: flex; align-items: center; gap: 6px;
                font-size: 12px; color: #a5b4cc; min-width: 0; flex: 1 1 auto;
              }
              .voice-overlay-actions {
                display: flex; align-items: center; gap: 8px; flex-shrink: 0; min-width: 0;
              }
              .voice-engine-select {
                height: 36px; padding: 0 10px; border-radius: 18px;
                max-width: 112px; min-width: 0; flex-shrink: 1; font-size: 13px;
              }
              .voice-notepad-toggle {
                height: 36px; padding: 0 12px; border-radius: 18px; white-space: nowrap; font-size: 13px;
              }
              .voice-overlay-close {
                width: 36px; height: 36px; border-radius: 50%; flex-shrink: 0;
                display: flex; align-items: center; justify-content: center; font-size: 18px;
              }
            </style>
          </head>
          <body>
            <div class="voice-overlay">
              <div class="voice-overlay-header">
                <div class="voice-overlay-status"><span>正在聆听...</span></div>
                <div class="voice-overlay-actions">
                  <select class="voice-engine-select"><option>M3 (Qwen...)</option></select>
                  <button type="button" class="voice-notepad-toggle">语音识别项目热词</button>
                  <button type="button" class="voice-notepad-toggle">📝 记事本</button>
                  <button type="button" class="voice-overlay-close">✕</button>
                </div>
              </div>
            </div>
          </body>
          </html>
        `);

        const result = await page.evaluate(() => {
          const closeBtn = document.querySelector('.voice-overlay-close') as HTMLElement;
          const rect = closeBtn.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          return {
            rectRight: rect.right,
            viewportWidth: window.innerWidth,
            isClippedOffscreen: rect.right > window.innerWidth,
            hitTargetIsCloseBtn: hit === closeBtn,
          };
        });

        expect(result.rectRight).toBeGreaterThan(360);
        expect(result.isClippedOffscreen).toBe(true);
        expect(result.hitTargetIsCloseBtn).toBe(false);
        await page.close();
      }

      // Counterexample 2: Flex-basis: auto wrapping bug from d90be3f6 on 320px with --sat: 32px, English "Tap the microphone to speak", and "00:12" timer
      // Demonstrates that under d90be3f6 CSS, status took line 1 (bottom: 62), close dropped to line 2 (top: 70), actions dropped to line 3 (top: 114)
      {
        const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
        await page.setContent(`
          <!doctype html>
          <html>
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>
              * { box-sizing: border-box; margin: 0; padding: 0; }
              :root {
                --sat: 32px;
                --imcodes-app-font-family: 'SF Mono', 'Fira Code', 'Cascadia Code', monospace;
              }
              body {
                background: #020617;
                font-family: var(--imcodes-app-font-family);
              }
              .voice-overlay {
                position: fixed; inset: 0; width: 100%;
                padding: max(var(--sat, 0px), 0px) 12px 20px;
                overflow: hidden;
                background: #020617;
              }
              /* Exact d90be3f6 CSS where status has flex: 1 1 auto; and flex-wrap drops close to line 2 */
              .voice-overlay-header {
                display: flex; align-items: center; justify-content: space-between;
                gap: 8px; width: 100%; padding: 16px 0 0; z-index: 1;
                min-width: 0; max-width: 100%; box-sizing: border-box;
                flex-wrap: wrap; row-gap: 8px;
              }
              .voice-overlay-status {
                order: 1; flex: 1 1 auto; min-width: 0;
                display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px;
                font-size: 12px; color: #a5b4cc; letter-spacing: 0.3px; padding-right: 4px;
              }
              .voice-overlay-status > span[role="status"] {
                min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
              }
              .voice-status-dot {
                width: 8px; height: 8px; border-radius: 50%; background: #22d3ee; flex-shrink: 0;
              }
              .voice-notepad-elapsed {
                font-variant-numeric: tabular-nums; letter-spacing: 1px; color: #a5f3fc; flex-shrink: 0;
              }
              .voice-overlay-close {
                order: 2; flex-shrink: 0; margin-left: auto;
                background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1);
                color: #94a3b8; font-size: 18px;
                width: 36px; height: 36px; border-radius: 50%;
                display: flex; align-items: center; justify-content: center;
              }
              .voice-overlay-actions {
                order: 3; flex: 1 0 100%; width: 100%; flex-wrap: wrap; gap: 6px; display: flex;
              }
              .voice-notepad-toggle {
                height: 36px; padding: 0 12px; border-radius: 18px; font-size: 13px;
              }
            </style>
          </head>
          <body>
            <div class="voice-overlay">
              <div class="voice-overlay-header">
                <div class="voice-overlay-status">
                  <div class="voice-status-dot"></div>
                  <span role="status" aria-live="polite">Tap the microphone to speak</span>
                  <span class="voice-notepad-elapsed">00:12</span>
                </div>
                <button type="button" class="voice-overlay-close">✕</button>
                <div class="voice-overlay-actions">
                  <button type="button" class="voice-notepad-toggle">📝 Notepad</button>
                </div>
              </div>
            </div>
          </body>
          </html>
        `);

        const flexRowMetrics = await page.evaluate(() => {
          const status = document.querySelector('.voice-overlay-status') as HTMLElement;
          const close = document.querySelector('.voice-overlay-close') as HTMLElement;
          const actions = document.querySelector('.voice-overlay-actions') as HTMLElement;
          const sr = status.getBoundingClientRect();
          const cr = close.getBoundingClientRect();
          const ar = actions.getBoundingClientRect();
          return {
            statusTop: sr.top,
            statusBottom: sr.bottom,
            closeTop: cr.top,
            closeBottom: cr.bottom,
            actionsTop: ar.top,
            sameRow: Math.max(sr.top, cr.top) < Math.min(sr.bottom, cr.bottom),
          };
        });

        // Verifies the exact 3-row failure on d90be3f6:
        // status took line 1 (bottom ~62), close dropped to line 2 (top ~70), actions dropped to line 3 (top ~114)
        expect(flexRowMetrics.sameRow).toBe(false);
        expect(flexRowMetrics.closeTop).toBeGreaterThanOrEqual(flexRowMetrics.statusBottom);
        expect(flexRowMetrics.actionsTop).toBeGreaterThanOrEqual(flexRowMetrics.closeBottom);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });

  it('verifies fixed VoiceOverlay in Chromium across 320x640, 360x780, 390x844, and 1280x800', { timeout: 45000 }, async () => {
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const css = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    const enJson = JSON.parse(readFileSync(resolve(webRoot, 'src/i18n/locales/en.json'), 'utf8'));
    const zhCNJson = JSON.parse(readFileSync(resolve(webRoot, 'src/i18n/locales/zh-CN.json'), 'utf8'));
    const voiceOverlayPath = resolve(webRoot, 'src/components/VoiceOverlay.tsx');

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { useState } from 'preact/hooks';
          import { VoiceOverlay } from ${JSON.stringify(voiceOverlayPath)};

          window.__mountVoiceOverlay = (options = {}) => {
            const root = document.getElementById('root');
            const lang = options.lang || 'zh-CN';
            window.__currentLang = lang;
            window.__closeClicked = false;
            window.__canSwitchEngine = options.showEngineSelect !== false;
            window.__hasRemoteProviders = options.showEngineSelect !== false;
            window.__hasHotwords = options.hasHotwords !== false;

            const App = () => {
              const [open, setOpen] = useState(true);
              if (!open) return null;
              return h(VoiceOverlay, {
                open,
                onClose: () => {
                  window.__closeClicked = true;
                  setOpen(false);
                },
                onSend: () => 'accepted',
                autoStartListening: false,
                initialText: options.initialText || '',
                sessionLabel: 'main-session',
                projectKey: 'proj-test',
                onOpenHotwordsSettings: options.hasHotwords !== false ? (() => {}) : undefined,
              });
            };
            render(h(App), root);
          };
        `,
        resolveDir: webRoot,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      alias: {
        '@shared': sharedRoot,
        react: require.resolve('preact/compat'),
        'react-dom': require.resolve('preact/compat'),
      },
      plugins: [
        {
          name: 'stub-voice-deps',
          setup(b) {
            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'stub' }));
            b.onResolve({ filter: /VoiceInput\.js$/ }, () => ({ path: 'VoiceInput', namespace: 'stub' }));
            b.onResolve({ filter: /remote-voice-client\.js$/ }, () => ({ path: 'remote-voice-client', namespace: 'stub' }));
            b.onResolve({ filter: /voice-recognition-backend\.js$/ }, () => ({ path: 'voice-recognition-backend', namespace: 'stub' }));
            b.onResolve({ filter: /voice-waveform\.js$/ }, () => ({ path: 'voice-waveform', namespace: 'stub' }));
            b.onResolve({ filter: /haptics\.js$/ }, () => ({ path: 'haptics', namespace: 'stub' }));
            b.onResolve({ filter: /screen-awake\.js$/ }, () => ({ path: 'screen-awake', namespace: 'stub' }));
            b.onResolve({ filter: /VoiceStreamingRobot\.js$/ }, () => ({ path: 'VoiceStreamingRobot', namespace: 'stub' }));
            b.onResolve({ filter: /voice-hotwords\.js$/ }, () => ({ path: 'voice-hotwords', namespace: 'stub' }));
            b.onResolve({ filter: /voice-notepad\.js$/ }, () => ({ path: 'voice-notepad', namespace: 'stub' }));
            b.onResolve({ filter: /remote-voice-provider\.js$/ }, () => ({ path: 'remote-voice-provider', namespace: 'stub' }));
            b.onResolve({ filter: /ui-scale\.js$/ }, () => ({ path: 'ui-scale', namespace: 'stub' }));

            b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
              if (args.path === 'react-i18next') {
                return {
                  contents: `
                    const locales = {
                      'en': ${JSON.stringify(enJson)},
                      'zh-CN': ${JSON.stringify(zhCNJson)},
                    };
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
                        t: (k) => {
                          const lang = window.__currentLang || 'zh-CN';
                          const locale = locales[lang] || locales['en'];
                          return lookup(locale, k);
                        }
                      };
                    }
                  `,
                };
              }
              if (args.path === 'VoiceInput') {
                return {
                  contents: `
                    export const canSwitchVoiceEngine = () => window.__canSwitchEngine !== false;
                    export const getVoiceRecognitionEngine = () => 'builtin';
                    export const setVoiceRecognitionEngine = () => {};
                    export const onAudioLevel = () => () => {};
                    export const startListening = async (_partial, onListening) => {
                      if (typeof onListening === 'function') {
                        onListening(false);
                      }
                    };
                    export const stopListening = async () => {};
                    export const getActiveVoiceService = () => null;
                    export const isIosNativePlatform = () => false;
                    export const prewarm = () => {};
                    export const cancelWebGesturePrime = () => {};
                    export const canOpenNativeAppSettings = () => false;
                    export const openNativeAppSettings = async () => false;
                  `,
                };
              }
              if (args.path === 'remote-voice-client') {
                return {
                  contents: `
                    export const getRemoteVoiceState = () => ({
                      providers: window.__hasRemoteProviders !== false ? [
                        {
                          deviceId: 'dev-1',
                          deviceName: 'M3 (Qwen3-ASR 1.7B)',
                          displayName: 'M3 (Qwen3-ASR 1.7B)',
                          modelLabel: 'Qwen3-ASR 1.7B',
                          active: true,
                          latencyMs: 14,
                          engine: 'remote',
                        }
                      ] : []
                    });
                    export const refreshRemoteVoiceProviders = async () => {};
                    export const selectPrimaryRemoteVoiceProvider = () => {};
                    export const subscribeRemoteVoiceState = () => () => {};
                  `,
                };
              }
              if (args.path === 'voice-recognition-backend') {
                return {
                  contents: `
                    export const formatActiveVoiceServiceLabel = () => '';
                    export const formatRemoteVoiceFallbackReason = () => '';
                    export const getActiveVoiceServiceFrom = () => null;
                    export const subscribeActiveVoiceServiceFrom = () => () => {};
                  `,
                };
              }
              if (args.path === 'voice-waveform') {
                return { contents: `export const normalizeVoiceWaveformLevel = () => 0;` };
              }
              if (args.path === 'haptics') {
                return { contents: `export const triggerHaptic = () => {};` };
              }
              if (args.path === 'screen-awake') {
                return { contents: `export const holdScreenAwake = () => () => {};` };
              }
              if (args.path === 'VoiceStreamingRobot') {
                return { contents: `export const VoiceStreamingRobot = () => null;` };
              }
              if (args.path === 'voice-hotwords') {
                return {
                  contents: `
                    export const hasVoiceHotwordsSettingsHandler = () => window.__hasHotwords !== false;
                    export const openVoiceHotwordsSettings = () => {};
                  `,
                };
              }
              if (args.path === 'voice-notepad') {
                return {
                  contents: `
                    export const NOTEPAD_DRAFT_SAVE_INTERVAL_MS = 3000;
                    export const buildNotepadInlineMessage = () => '';
                    export const deleteVoiceNotepadDraft = () => {};
                    export const readVoiceNotepadDraft = () => null;
                    export const writeVoiceNotepadDraft = () => {};
                  `,
                };
              }
              if (args.path === 'remote-voice-provider') {
                return { contents: `export const getLocalPcAppRemoteDeviceId = () => null;` };
              }
              if (args.path === 'ui-scale') {
                return { contents: `export const getActiveCssZoom = () => 1; export const UI_SCALE_EVENT = 'imcodes:ui-scale-change';` };
              }
              return { contents: 'export default {};' };
            });
          },
        },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });

    const bundleJs = compiled.outputFiles[0].text;

    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const testCases = [
        {
          width: 320,
          height: 640,
          lang: 'en',
          sat: 32,
          notepadActive: true,
          showEngineSelect: true,
          hasHotwords: true,
          desc: 'Stress boundary: 320x640, --sat:32px, en production "Tap the microphone to speak", 00:12 elapsed, engine + long hotwords label',
        },
        {
          width: 360,
          height: 780,
          lang: 'zh-CN',
          sat: 0,
          notepadActive: false,
          showEngineSelect: true,
          hasHotwords: true,
          desc: 'Android portrait 360x780: zh-CN with engine select + hotwords + notepad',
        },
        {
          width: 360,
          height: 780,
          lang: 'zh-CN',
          sat: 0,
          notepadActive: false,
          showEngineSelect: false,
          hasHotwords: false,
          desc: 'Narrow 360x780 WITHOUT engine select and WITHOUT hotwords (notepad toggle only)',
        },
        {
          width: 390,
          height: 844,
          lang: 'zh-CN',
          sat: 0,
          notepadActive: false,
          showEngineSelect: true,
          hasHotwords: true,
          desc: 'Standard mobile 390x844: zh-CN with engine select + hotwords + notepad',
        },
        {
          width: 1280,
          height: 800,
          lang: 'zh-CN',
          sat: 0,
          notepadActive: false,
          showEngineSelect: true,
          hasHotwords: true,
          desc: 'Desktop 1280x800 single row layout',
        },
      ];

      for (const tc of testCases) {
        const page = await browser.newPage({ viewport: { width: tc.width, height: tc.height } });

        await page.setContent(`
          <!doctype html>
          <html>
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>
              ${css}
              *, *::before, *::after {
                animation-duration: 0s !important;
                animation-delay: 0s !important;
                transition-duration: 0s !important;
              }
            </style>
          </head>
          <body>
            <div id="root"></div>
            <script>${bundleJs}</script>
          </body>
          </html>
        `);

        // Set safe-area inset variable on html
        if (tc.sat > 0) {
          await page.evaluate((sat) => {
            document.documentElement.style.setProperty('--sat', `${sat}px`);
          }, tc.sat);
        }

        // Mount VoiceOverlay with options
        await page.evaluate((opts) => {
          (window as unknown as { __mountVoiceOverlay: (opts: Record<string, unknown>) => void }).__mountVoiceOverlay({
            lang: opts.lang,
            showEngineSelect: opts.showEngineSelect,
            hasHotwords: opts.hasHotwords,
          });
        }, {
          lang: tc.lang,
          showEngineSelect: tc.showEngineSelect,
          hasHotwords: tc.hasHotwords,
        });

        // If testing active notepad mode with elapsed timer
        if (tc.notepadActive) {
          await page.evaluate(() => {
            const origNow = Date.now;
            let callCount = 0;
            Date.now = () => {
              callCount += 1;
              return origNow() + (callCount > 1 ? 12000 : 0);
            };
          });
          await page.click('.voice-notepad-toggle:not([data-testid="voice-overlay-hotwords-btn"])');
        }

        const metrics = await page.evaluate((opts) => {
          const header = document.querySelector('.voice-overlay-header') as HTMLElement;
          const closeBtn = document.querySelector('.voice-overlay-close') as HTMLElement;
          const actions = document.querySelector('.voice-overlay-actions') as HTMLElement;
          const status = document.querySelector('.voice-overlay-status') as HTMLElement;
          const select = document.querySelector('.voice-engine-select') as HTMLElement | null;
          const hotwordsBtn = document.querySelector('[data-testid="voice-overlay-hotwords-btn"]') as HTMLElement | null;
          const notepadBtn = document.querySelector('.voice-notepad-toggle:not([data-testid="voice-overlay-hotwords-btn"])') as HTMLElement | null;
          const elapsed = document.querySelector('.voice-notepad-elapsed') as HTMLElement | null;
          const statusSpan = status.querySelector('span[role="status"]');

          const closeRect = closeBtn.getBoundingClientRect();
          const headerRect = header.getBoundingClientRect();
          const actionsRect = actions.getBoundingClientRect();
          const statusRect = status.getBoundingClientRect();

          const cx = closeRect.left + closeRect.width / 2;
          const cy = closeRect.top + closeRect.height / 2;
          const hit = document.elementFromPoint(cx, cy);

          return {
            hasEngineSelect: select !== null,
            selectRect: select ? { left: select.getBoundingClientRect().left, right: select.getBoundingClientRect().right } : null,
            hasHotwordsBtn: hotwordsBtn !== null,
            hotwordsRect: hotwordsBtn ? { left: hotwordsBtn.getBoundingClientRect().left, right: hotwordsBtn.getBoundingClientRect().right } : null,
            hasNotepadBtn: notepadBtn !== null,
            notepadRect: notepadBtn ? { left: notepadBtn.getBoundingClientRect().left, right: notepadBtn.getBoundingClientRect().right } : null,
            hasElapsedTimer: elapsed !== null,
            elapsedText: elapsed ? elapsed.textContent : null,
            statusText: statusSpan ? statusSpan.textContent : '',

            closeRect: {
              top: closeRect.top,
              bottom: closeRect.bottom,
              left: closeRect.left,
              right: closeRect.right,
              width: closeRect.width,
              height: closeRect.height,
            },
            statusRect: {
              top: statusRect.top,
              bottom: statusRect.bottom,
              left: statusRect.left,
              right: statusRect.right,
            },
            actionsRect: {
              top: actionsRect.top,
              bottom: actionsRect.bottom,
              left: actionsRect.left,
              right: actionsRect.right,
            },
            headerScrollWidth: header.scrollWidth,
            headerClientWidth: header.clientWidth,
            actionsScrollWidth: actions.scrollWidth,
            actionsClientWidth: actions.clientWidth,

            // Hit test
            hitTargetIsCloseBtn: hit === closeBtn || closeBtn.contains(hit),
            satPx: opts.sat,
          };
        }, { sat: tc.sat });

        // 1. Explicitly assert expected action buttons exist or are omitted
        if (tc.showEngineSelect) {
          expect(metrics.hasEngineSelect, `${tc.desc}: engine select must exist`).toBe(true);
          expect(metrics.selectRect!.left).toBeGreaterThanOrEqual(0);
          expect(metrics.selectRect!.right).toBeLessThanOrEqual(tc.width + 1);
        } else {
          expect(metrics.hasEngineSelect, `${tc.desc}: engine select must be omitted`).toBe(false);
        }

        if (tc.hasHotwords) {
          expect(metrics.hasHotwordsBtn, `${tc.desc}: hotwords button must exist`).toBe(true);
          expect(metrics.hotwordsRect!.left).toBeGreaterThanOrEqual(0);
          expect(metrics.hotwordsRect!.right).toBeLessThanOrEqual(tc.width + 1);
        } else {
          expect(metrics.hasHotwordsBtn, `${tc.desc}: hotwords button must be omitted`).toBe(false);
        }

        expect(metrics.hasNotepadBtn, `${tc.desc}: notepad button must always exist`).toBe(true);
        expect(metrics.notepadRect!.left).toBeGreaterThanOrEqual(0);
        expect(metrics.notepadRect!.right).toBeLessThanOrEqual(tc.width + 1);

        if (tc.notepadActive) {
          expect(metrics.hasElapsedTimer, `${tc.desc}: notepad elapsed timer must exist`).toBe(true);
          expect(metrics.elapsedText, `${tc.desc}: elapsed timer shows 00:12`).toContain('00:12');
          expect(metrics.statusText, `${tc.desc}: status shows actual locale voice.ready text`).toBe('Tap the microphone to speak');
        }

        // 2. Close button containment and geometry
        expect(metrics.closeRect.left, `${tc.desc}: close left >= 0`).toBeGreaterThanOrEqual(0);
        expect(metrics.closeRect.right, `${tc.desc}: close right <= viewportWidth`).toBeLessThanOrEqual(tc.width);
        expect(metrics.closeRect.width, `${tc.desc}: close width >= 36`).toBeGreaterThanOrEqual(36);
        expect(metrics.closeRect.height, `${tc.desc}: close height >= 36`).toBeGreaterThanOrEqual(36);

        // 3. Safe-area top clearance: close button and status are below safe area
        if (tc.sat > 0) {
          expect(metrics.closeRect.top, `${tc.desc}: close button strictly below safe area (${tc.sat}px)`).toBeGreaterThanOrEqual(tc.sat);
          expect(metrics.statusRect.top, `${tc.desc}: status strictly below safe area (${tc.sat}px)`).toBeGreaterThanOrEqual(tc.sat);
        }

        // 4. Mobile row layout assertions (<= 640px):
        // Row 1: status and close must share row 1 (vertical overlap + status left of close)
        // Row 2: actions must be strictly on row 2 (actions.top >= close.bottom - 1)
        if (tc.width <= 640) {
          // Vertical overlap between status and close button
          const verticalOverlap = Math.max(metrics.statusRect.top, metrics.closeRect.top) < Math.min(metrics.statusRect.bottom, metrics.closeRect.bottom);
          expect(verticalOverlap, `${tc.desc}: status and close button must vertically overlap in Row 1`).toBe(true);

          // Horizontal non-collision: status must not overlap close button
          expect(metrics.statusRect.right, `${tc.desc}: status right must be <= close left`).toBeLessThanOrEqual(metrics.closeRect.left);

          // Close button top must be within status vertical band (not dropped below status)
          expect(metrics.closeRect.top, `${tc.desc}: close button top must be within status vertical band`).toBeLessThan(metrics.statusRect.bottom);

          // Row 2 actions must start below Row 1 close button
          expect(metrics.actionsRect.top, `${tc.desc}: actions.top must be >= close.bottom (strictly row 2)`).toBeGreaterThanOrEqual(metrics.closeRect.bottom - 1);
        } else {
          // Desktop single row layout: status, actions, and close all vertically aligned
          expect(Math.abs(metrics.statusRect.top - metrics.actionsRect.top), `${tc.desc}: desktop status & actions aligned`).toBeLessThanOrEqual(10);
        }

        // 5. Zero horizontal scrolling / overflow
        expect(metrics.headerScrollWidth, `${tc.desc}: header zero horizontal scroll`).toBeLessThanOrEqual(metrics.headerClientWidth + 1);
        expect(metrics.actionsScrollWidth, `${tc.desc}: actions zero horizontal scroll`).toBeLessThanOrEqual(metrics.actionsClientWidth + 1);

        // 6. Hit test & click action
        expect(metrics.hitTargetIsCloseBtn, `${tc.desc}: elementFromPoint hits close button`).toBe(true);
        await page.click('.voice-overlay-close');
        const closed = await page.evaluate(() => (window as unknown as { __closeClicked: boolean }).__closeClicked);
        expect(closed, `${tc.desc}: clicking close button fires onClose`).toBe(true);

        await page.close();
      }
    } finally {
      await browser.close();
    }
  });
});
