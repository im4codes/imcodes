/**
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const sharedRoot = resolve(webRoot, '../shared');

describe('VoiceOverlay responsive mobile header layout in Chromium', () => {
  const require = createRequire(import.meta.url);
  const { chromium } = require('playwright') as typeof import('playwright');
  const executablePath = existsSync(chromium.executablePath())
    ? chromium.executablePath()
    : (existsSync('/snap/bin/chromium') ? '/snap/bin/chromium' : '');

  it('demonstrates pre-fix counterexample on 360x780: close button inside actions overflows and is clipped off-screen', { timeout: 35000 }, async () => {
    if (!executablePath) return;

    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage({ viewport: { width: 360, height: 780 } });

      // Pre-fix structure: close button is inside .voice-overlay-actions with flex-shrink: 0 and single row header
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
              <div class="voice-overlay-status">
                <span>正在聆听...</span>
              </div>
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
        const elementAtCenter = document.elementFromPoint(cx, cy);
        return {
          rectRight: rect.right,
          rectLeft: rect.left,
          viewportWidth: window.innerWidth,
          isClippedOffscreen: rect.right > window.innerWidth,
          hitTargetIsCloseBtn: elementAtCenter === closeBtn,
        };
      });

      // Proof of pre-fix failure: close button overflows 360px viewport boundary!
      expect(result.rectRight).toBeGreaterThan(360);
      expect(result.isClippedOffscreen).toBe(true);
      expect(result.hitTargetIsCloseBtn).toBe(false);
    } finally {
      await browser.close();
    }
  });

  it('verifies fixed VoiceOverlay in Chromium across 320x640, 360x780, 390x844, and 1280x800', { timeout: 45000 }, async () => {
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const css = readFileSync(resolve(webRoot, 'src/styles.css'), 'utf8');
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
                onOpenHotwordsSettings: () => {},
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
                    const dict = {
                      'zh-CN': {
                        'voice.starting': '正在启动...',
                        'voice.listening': '正在聆听...',
                        'voice.recognizing': '正在识别...',
                        'voice.ready': '准备就绪',
                        'voice.engine_label': '选择语音引擎',
                        'voice.engine_builtin': '内置引擎',
                        'voice.engine_system': '系统引擎',
                        'voice.engine_local': '本地引擎',
                        'voice.notepad': '记事本',
                        'voice.notepad_hint': '记事本模式',
                        'common.close': '关闭',
                        'settings.voice_hotwords_title': '语音识别项目热词',
                      },
                      'en': {
                        'voice.starting': 'Starting...',
                        'voice.listening': 'Listening...',
                        'voice.recognizing': 'Recognizing...',
                        'voice.ready': 'Ready',
                        'voice.engine_label': 'Select engine',
                        'voice.engine_builtin': 'Built-in',
                        'voice.engine_system': 'System',
                        'voice.engine_local': 'Local',
                        'voice.notepad': 'Notepad',
                        'voice.notepad_hint': 'Notepad mode',
                        'common.close': 'Close',
                        'settings.voice_hotwords_title': 'Voice Recognition Keywords',
                      }
                    };
                    export function useTranslation() {
                      return {
                        t: (k) => {
                          const lang = window.__currentLang || 'zh-CN';
                          return (dict[lang] && dict[lang][k]) || k;
                        }
                      };
                    }
                  `,
                };
              }
              if (args.path === 'VoiceInput') {
                return {
                  contents: `
                    export const canSwitchVoiceEngine = () => true;
                    export const getVoiceRecognitionEngine = () => 'builtin';
                    export const setVoiceRecognitionEngine = () => {};
                    export const onAudioLevel = () => () => {};
                    export const startListening = async () => {};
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
                      providers: [
                        {
                          deviceId: 'dev-1',
                          deviceName: 'M3 (Qwen3-ASR 1.7B)',
                          displayName: 'M3 (Qwen3-ASR 1.7B)',
                          modelLabel: 'Qwen3-ASR 1.7B',
                          active: true,
                          latencyMs: 14,
                          engine: 'remote',
                        }
                      ]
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
                    export const hasVoiceHotwordsSettingsHandler = () => true;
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
        { width: 360, height: 780, lang: 'zh-CN', desc: 'Android portrait 360x780 (zh-CN)' },
        { width: 360, height: 780, lang: 'en', desc: 'Android portrait 360x780 (en, long hotwords label)' },
        { width: 320, height: 640, lang: 'zh-CN', desc: 'Narrow phone 320x640 (zh-CN)' },
        { width: 320, height: 640, lang: 'en', desc: 'Narrow phone 320x640 (en, long hotwords label)' },
        { width: 390, height: 844, lang: 'zh-CN', desc: 'Standard mobile 390x844 (zh-CN)' },
        { width: 1280, height: 800, lang: 'zh-CN', desc: 'Desktop 1280x800' },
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

        await page.evaluate((opts) => {
          (window as unknown as { __mountVoiceOverlay: (opts: { lang: string }) => void }).__mountVoiceOverlay({ lang: opts.lang });
        }, { lang: tc.lang });

        const headerMetrics = await page.evaluate(() => {
          const header = document.querySelector('.voice-overlay-header') as HTMLElement;
          const closeBtn = document.querySelector('.voice-overlay-close') as HTMLElement;
          const actions = document.querySelector('.voice-overlay-actions') as HTMLElement;
          const status = document.querySelector('.voice-overlay-status') as HTMLElement;
          const hotwordsBtn = document.querySelector('[data-testid="voice-overlay-hotwords-btn"]') as HTMLElement;
          const notepadBtn = document.querySelector('.voice-notepad-toggle:not([data-testid="voice-overlay-hotwords-btn"])') as HTMLElement;
          const select = document.querySelector('.voice-engine-select') as HTMLElement;

          const closeRect = closeBtn.getBoundingClientRect();
          const headerRect = header.getBoundingClientRect();
          const actionsRect = actions.getBoundingClientRect();
          const statusRect = status.getBoundingClientRect();

          const cx = closeRect.left + closeRect.width / 2;
          const cy = closeRect.top + closeRect.height / 2;
          const hit = document.elementFromPoint(cx, cy);

          const actionElements = [select, hotwordsBtn, notepadBtn].filter(Boolean);
          const allActionsWithinViewport = actionElements.every((el) => {
            const r = el.getBoundingClientRect();
            return r.left >= 0 && r.right <= window.innerWidth + 1;
          });

          return {
            viewportWidth: window.innerWidth,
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
              right: statusRect.right,
            },
            actionsRect: {
              top: actionsRect.top,
              left: actionsRect.left,
              right: actionsRect.right,
            },
            headerScrollWidth: header.scrollWidth,
            headerClientWidth: header.clientWidth,
            headerHasHorizontalScroll: header.scrollWidth > header.clientWidth + 1,
            closeHitElementTag: hit ? hit.tagName.toLowerCase() : null,
            closeHitElementClass: hit ? hit.className : null,
            hitTargetIsCloseBtn: hit === closeBtn || closeBtn.contains(hit),
            allActionsWithinViewport,
          };
        });

        // 1. Close button must be strictly inside viewport bounds
        expect(headerMetrics.closeRect.left, `${tc.desc}: close button left`).toBeGreaterThanOrEqual(0);
        expect(headerMetrics.closeRect.right, `${tc.desc}: close button right <= viewportWidth`).toBeLessThanOrEqual(tc.width);
        expect(headerMetrics.closeRect.width, `${tc.desc}: close button width >= 36`).toBeGreaterThanOrEqual(36);
        expect(headerMetrics.closeRect.height, `${tc.desc}: close button height >= 36`).toBeGreaterThanOrEqual(36);

        // 2. elementFromPoint must hit the close button
        expect(headerMetrics.hitTargetIsCloseBtn, `${tc.desc}: elementFromPoint hits close button`).toBe(true);

        // 3. Zero horizontal overflow in header and all actions
        expect(headerMetrics.headerHasHorizontalScroll, `${tc.desc}: header zero horizontal scroll`).toBe(false);
        expect(headerMetrics.allActionsWithinViewport, `${tc.desc}: all action buttons inside viewport`).toBe(true);

        // 4. On mobile (<= 640px), close button must be on row 1 (same vertical band as status) and actions on row 2
        if (tc.width <= 640) {
          expect(headerMetrics.actionsRect.top, `${tc.desc}: actions wrapped below status/close row`).toBeGreaterThan(headerMetrics.statusRect.top);
        } else {
          // On desktop (> 640px), status and actions are in a single row
          expect(Math.abs(headerMetrics.statusRect.top - headerMetrics.actionsRect.top), `${tc.desc}: desktop single row`).toBeLessThanOrEqual(10);
        }

        // 5. Clicking close button triggers onClose handler
        await page.click('.voice-overlay-close');
        const closed = await page.evaluate(() => (window as unknown as { __closeClicked: boolean }).__closeClicked);
        expect(closed, `${tc.desc}: close button clicked`).toBe(true);

        await page.close();
      }
    } finally {
      await browser.close();
    }
  });
});
