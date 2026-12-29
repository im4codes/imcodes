/**
 * @vitest-environment node
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveChromiumExecutable } from './helpers/chromium-executable.js';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

const TEST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body>
  <div id="root"></div>
</body>
</html>`;

describe('ask.question option clickability & real computed styles in Chromium', () => {
  it('applies distinct selected/hover/focus computed styles, visible indicators, stacked descriptions, and zero overflow across desktop & zoomed mobile', { timeout: 30000 }, async (ctx) => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) {
      ctx.skip();
      return;
    }

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const sharedDir = resolve(webDir, '../shared');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const chatViewPath = resolve(webDir, 'src/components/ChatView.tsx');
    const dialogPath = resolve(webDir, 'src/components/AskQuestionDialog.tsx');

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { useState } from 'preact/hooks';
          import { ChatView } from ${JSON.stringify(chatViewPath)};
          import { AskQuestionDialog } from ${JSON.stringify(dialogPath)};

          window.__mountAskFixtures = () => {
            window.__submitted = [];
            const root = document.getElementById('root');
            const App = () => {
              const [modalOpen, setModalOpen] = useState(true);
              const historyEvents = Array.from({ length: 16 }, (_, idx) => ({
                eventId: 'h-msg-' + idx,
                sessionId: 'deck_proj_brain',
                ts: 1699999900000 + idx * 1000,
                seq: idx + 1,
                epoch: 1,
                source: 'daemon',
                confidence: 'high',
                type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
                payload: {
                  text: 'History entry ' + idx + ' for scroll verification when an ask question card is pending at the bottom of the chat timeline.',
                  streaming: false,
                },
              }));
              const events = [
                ...historyEvents,
                {
                  eventId: 'ask-answered',
                  sessionId: 'deck_proj_brain',
                  ts: 1700000000000,
                  seq: 101,
                  epoch: 1,
                  source: 'daemon',
                  confidence: 'high',
                  type: 'ask.question',
                  payload: {
                    toolUseId: 'tu-old',
                    questions: [{ header: 'Old', question: 'Done?', options: [{ label: 'Yes', description: 'Completed' }] }],
                  },
                },
                {
                  eventId: 'u-answered',
                  sessionId: 'deck_proj_brain',
                  ts: 1700000001000,
                  seq: 102,
                  epoch: 1,
                  source: 'user',
                  confidence: 'high',
                  type: 'user.message',
                  payload: { text: 'Yes' },
                },
                {
                  eventId: 'a-normal-msg',
                  sessionId: 'deck_proj_brain',
                  ts: 1700000001500,
                  seq: 103,
                  epoch: 1,
                  source: 'daemon',
                  confidence: 'high',
                  type: 'assistant.text',
                  payload: { text: 'Normal assistant message for touch positive control', streaming: false },
                },
                {
                  eventId: 'ask-pending',
                  sessionId: 'deck_proj_brain',
                  ts: 1700000002000,
                  seq: 104,
                  epoch: 1,
                  source: 'daemon',
                  confidence: 'high',
                  type: 'ask.question',
                  payload: {
                    toolUseId: 'tu-live',
                    questions: [
                      {
                        header: 'Target',
                        question: 'Where should we deploy?',
                        options: [
                          { label: 'Staging', description: 'Internal pre-release validation cluster' },
                          { label: 'Production', description: 'Customer-facing cluster with gradual rollout' },
                        ],
                      },
                      {
                        header: 'Checks',
                        question: 'Which checks should run?',
                        multiSelect: true,
                        options: [
                          { label: 'Unit', description: 'Fast component checks' },
                          { label: 'Browser', description: 'Real Chromium geometry check' },
                          { label: 'Lint', description: 'Style and localization parity checks' },
                          { label: 'Security', description: 'Boundary and sanitization audit checks' },
                        ],
                      },
                    ],
                  },
                },
              ];
              return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100vh' } }, [
                h(ChatView, {
                  events,
                  loading: false,
                  onAskAnswer: (toolUseId, answer) => {
                    window.__submitted.push({ toolUseId, answer });
                    return true;
                  },
                }),
                modalOpen ? h(AskQuestionDialog, {
                  pending: {
                    sessionName: 'deck_proj_brain',
                    toolUseId: 'tu-modal',
                    waitMs: 300000,
                    questions: [{
                      header: 'Modal',
                      question: 'Choose modal option',
                      options: [
                        { label: 'Modal A', description: 'First modal choice' },
                        { label: 'Modal B', description: 'Second modal choice' },
                      ],
                    }],
                  },
                  onDismiss: () => setModalOpen(false),
                  onSubmit: (answer) => {
                    window.__submitted.push({ toolUseId: 'tu-modal', answer });
                    setModalOpen(false);
                  },
                }) : null,
              ]);
            };
            render(h(App, null), root);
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
      plugins: [{
        name: 'stub-i18next',
        setup(b) {
          b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: `export function useTranslation() { return { t: (k, o) => (o && typeof o.defaultValue === 'string' ? o.defaultValue : k), i18n: { language: 'en' } }; }`,
            loader: 'js',
          }));
        },
      },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });

    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.route('https://imcodes.ask.test/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: TEST_HTML }),
      );
      await page.goto('https://imcodes.ask.test/');
      await page.addStyleTag({ content: css });
      await page.evaluate(compiled.outputFiles[0].text);
      await page.evaluate(() => (window as unknown as { __mountAskFixtures: () => void }).__mountAskFixtures());

      // 1. Verify AskQuestionDialog modal option click changes computed border & background + stacks vertically
      const modalOptions = page.locator('.ask-dialog label.ask-option');
      await expect.poll(() => modalOptions.count()).toBe(2);
      const modalBefore = await modalOptions.nth(1).evaluate((el) => {
        const cs = getComputedStyle(el);
        return { borderColor: cs.borderColor, backgroundColor: cs.backgroundColor };
      });
      await modalOptions.nth(1).locator('.ask-option-desc').click();
      let modalAfter!: {
        checked: boolean;
        hasClass: boolean;
        borderColor: string;
        backgroundColor: string;
        indicatorW: number;
        indicatorH: number;
        labelBottom: number;
        descTop: number;
      };
      await expect.poll(async () => {
        modalAfter = await modalOptions.nth(1).evaluate((el) => {
          const cs = getComputedStyle(el);
          const input = el.querySelector('input') as HTMLInputElement;
          const indicator = el.querySelector('.ask-option-indicator')!.getBoundingClientRect();
          const label = el.querySelector('.ask-option-label')!.getBoundingClientRect();
          const desc = el.querySelector('.ask-option-desc')!.getBoundingClientRect();
          return {
            checked: input.checked,
            hasClass: el.classList.contains('ask-option-selected'),
            borderColor: cs.borderColor,
            backgroundColor: cs.backgroundColor,
            indicatorW: indicator.width,
            indicatorH: indicator.height,
            labelBottom: label.bottom,
            descTop: desc.top,
          };
        });
        return modalAfter.checked
          && modalAfter.hasClass
          && modalAfter.borderColor !== modalBefore.borderColor
          && modalAfter.backgroundColor !== modalBefore.backgroundColor;
      }).toBe(true);
      expect(modalAfter.indicatorW).toBeGreaterThanOrEqual(12);
      expect(modalAfter.descTop).toBeGreaterThanOrEqual(modalAfter.labelBottom - 1);

      // Dismiss modal so inline timeline card is exposed
      await page.locator('.ask-dialog .ask-btn-cancel').click();
      await expect.poll(() => page.locator('.ask-dialog').count()).toBe(0);

      // 2. Verify answered/read-only card renders compactly with answer summary, zero option boxes, and non-interactive default cursor
      const roCard = page.locator('[data-event-id="ask-answered"]');
      const roInfo = await roCard.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          compact: el.classList.contains('ask-question-timeline-card-compact'),
          answered: el.classList.contains('ask-question-timeline-card-answered'),
          state: el.getAttribute('data-ask-state'),
          cursor: cs.cursor,
          bg: cs.backgroundColor,
          border: cs.borderColor,
          inputs: el.querySelectorAll('input').length,
          buttons: el.querySelectorAll('button').length,
          labels: el.querySelectorAll('label').length,
          indicators: el.querySelectorAll('.ask-option-indicator').length,
          options: el.querySelectorAll('.ask-question-timeline-option').length,
          answerText: el.querySelector('.ask-question-compact-answer')?.textContent?.trim() ?? '',
          text: el.textContent ?? '',
        };
      });
      expect(roInfo.compact).toBe(true);
      expect(roInfo.answered).toBe(true);
      expect(roInfo.state).toBe('answered');
      expect(roInfo.inputs).toBe(0);
      expect(roInfo.buttons).toBe(0);
      expect(roInfo.labels).toBe(0);
      expect(roInfo.indicators).toBe(0);
      expect(roInfo.options).toBe(0);
      expect(roInfo.cursor).toBe('default');
      expect(roInfo.answerText).toBe('Yes');
      expect(roInfo.text).not.toContain('Completed');

      await roCard.hover();
      await page.waitForTimeout(20);
      const roHover = await roCard.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { bg: cs.backgroundColor, border: cs.borderColor };
      });
      expect(roHover).toEqual({ bg: roInfo.bg, border: roInfo.border });

      // 2b. Verify pending card sits at the bottom of .chat-view (after trailing messages),
      //     has NO max-height limit or internal scrollbar, and uses .chat-view's single natural scroll.
      const desktopDockMetrics = await page.locator('.chat-view > .chat-pending-ask-dock').evaluate((dock) => {
        const chatView = dock.closest('.chat-view')!;
        const cs = getComputedStyle(dock);
        const card = dock.querySelector('[data-event-id="ask-pending"]')!;
        const lastNormalMsg = chatView.querySelector('[data-event-id="a-normal-msg"]')!;
        const dockRect = dock.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const cvRect = chatView.getBoundingClientRect();
        return {
          inChatView: Boolean(dock.closest('.chat-view')),
          inScrollRegion: Boolean(dock.closest('.chat-scroll-region')),
          afterMessages: Boolean(lastNormalMsg.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING),
          maxHeight: cs.maxHeight,
          overflowY: cs.overflowY,
          noInternalScroll: dock.scrollHeight <= dock.clientHeight + 1,
          dockHeight: dockRect.height,
          cardHeight: cardRect.height,
          uncappedCard: dockRect.height >= cardRect.height - 1,
          dockVisibleAtBottom: dockRect.bottom <= cvRect.bottom + 2,
        };
      });
      expect(desktopDockMetrics.inChatView).toBe(true);
      expect(desktopDockMetrics.inScrollRegion).toBe(true);
      expect(desktopDockMetrics.afterMessages).toBe(true);
      expect(desktopDockMetrics.maxHeight).toBe('none');
      expect(desktopDockMetrics.overflowY).toBe('visible');
      expect(desktopDockMetrics.noInternalScroll).toBe(true);
      expect(desktopDockMetrics.cardHeight).toBeGreaterThan(360);
      expect(desktopDockMetrics.uncappedCard).toBe(true);
      expect(desktopDockMetrics.dockVisibleAtBottom).toBe(true);

      // Scroll up via real mouse wheel: dock scrolls naturally with .chat-view and .chat-scroll-btn appears inside .chat-scroll-region
      const cvBoxDesktop = await page.locator('.chat-view').boundingBox();
      expect(cvBoxDesktop).not.toBeNull();
      await page.mouse.move(cvBoxDesktop!.x + cvBoxDesktop!.width / 2, cvBoxDesktop!.y + cvBoxDesktop!.height / 2);
      for (let step = 0; step < 5; step += 1) {
        await page.mouse.wheel(0, -300);
      }
      await expect.poll(() => page.locator('.chat-scroll-btn').count()).toBe(1);
      const scrollBtnGeometry = await page.evaluate(() => {
        const btn = document.querySelector('.chat-scroll-btn')!.getBoundingClientRect();
        const cv = document.querySelector('.chat-view')!.getBoundingClientRect();
        return {
          btnInsideView: btn.bottom <= cv.bottom + 1 && btn.top >= cv.top,
        };
      });
      expect(scrollBtnGeometry).toEqual({ btnInsideView: true });

      // Return to bottom via .chat-scroll-btn and verify pending dock is back at the bottom
      await page.locator('.chat-scroll-btn').click();
      await expect.poll(() => page.locator('.chat-scroll-btn').count()).toBe(0);
      await expect.poll(async () => {
        return await page.evaluate(() => {
          const dock = document.querySelector('.chat-view > .chat-pending-ask-dock')!.getBoundingClientRect();
          const cv = document.querySelector('.chat-view')!.getBoundingClientRect();
          return dock.bottom <= cv.bottom + 2 && dock.top < cv.bottom - 40;
        });
      }).toBe(true);

      // 3. Verify interactive inline card: unselected vs hover vs selected computed styles + vertical stacking
      const inlineCard = page.locator('[data-event-id="ask-pending"]');
      const inlineOptions = inlineCard.locator('label.ask-question-timeline-option');
      const opt0 = inlineOptions.nth(0);
      const opt1 = inlineOptions.nth(1);

      const beforeSelect = await opt1.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { borderColor: cs.borderColor, backgroundColor: cs.backgroundColor };
      });

      await opt1.hover();
      await expect.poll(async () => {
        const onHover = await opt1.evaluate((el) => {
          const cs = getComputedStyle(el);
          return { borderColor: cs.borderColor, backgroundColor: cs.backgroundColor };
        });
        return onHover.borderColor !== beforeSelect.borderColor || onHover.backgroundColor !== beforeSelect.backgroundColor;
      }).toBe(true);

      // Click visible description of Production (option 1) and Browser (option 3)
      await opt1.locator('.ask-option-desc').click();
      await inlineOptions.nth(3).locator('.ask-option-label').click();

      let afterSelect!: {
        checked: boolean;
        hasClass: boolean;
        borderColor: string;
        backgroundColor: string;
        indBg: string;
        indW: number;
        indH: number;
        labelBottom: number;
        descTop: number;
      };
      await expect.poll(async () => {
        afterSelect = await opt1.evaluate((el) => {
          const cs = getComputedStyle(el);
          const input = el.querySelector('input') as HTMLInputElement;
          const indicator = el.querySelector('.ask-option-indicator')!;
          const indCs = getComputedStyle(indicator);
          const indRect = indicator.getBoundingClientRect();
          const labelRect = el.querySelector('.ask-option-label')!.getBoundingClientRect();
          const descRect = el.querySelector('.ask-option-desc')!.getBoundingClientRect();
          return {
            checked: input.checked,
            hasClass: el.classList.contains('ask-option-selected'),
            borderColor: cs.borderColor,
            backgroundColor: cs.backgroundColor,
            indBg: indCs.backgroundColor,
            indW: indRect.width,
            indH: indRect.height,
            labelBottom: labelRect.bottom,
            descTop: descRect.top,
          };
        });
        return afterSelect.checked
          && afterSelect.hasClass
          && afterSelect.borderColor !== beforeSelect.borderColor
          && afterSelect.backgroundColor !== beforeSelect.backgroundColor;
      }).toBe(true);
      expect(afterSelect.indW).toBeGreaterThanOrEqual(12);
      expect(afterSelect.indH).toBeGreaterThanOrEqual(12);
      expect(afterSelect.descTop).toBeGreaterThanOrEqual(afterSelect.labelBottom - 1);

      // Unselected option stays unselected
      const opt0State = await opt0.evaluate((el) => ({
        checked: (el.querySelector('input') as HTMLInputElement).checked,
        borderColor: getComputedStyle(el).borderColor,
        backgroundColor: getComputedStyle(el).backgroundColor,
      }));
      expect(opt0State.checked).toBe(false);
      expect(opt0State.borderColor).not.toBe(afterSelect.borderColor);

      // 4. Keyboard accessibility: Tab onto checkbox option input -> focus-visible outline + Space toggles
      await inlineCard.locator('input.ask-custom-input').first().focus();
      await page.keyboard.press('Tab');
      const focusedInfo = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        const label = active?.closest('label.ask-option');
        return {
          tag: active?.tagName,
          type: (active as HTMLInputElement | null)?.type,
          labelFound: Boolean(label),
          outlineStyle: label ? getComputedStyle(label).outlineStyle : '',
          outlineWidth: label ? getComputedStyle(label).outlineWidth : '',
        };
      });
      expect(focusedInfo.tag).toBe('INPUT');
      expect(focusedInfo.type).toBe('checkbox');
      expect(focusedInfo.labelFound).toBe(true);
      expect(focusedInfo.outlineStyle).toBe('solid');
      expect(parseFloat(focusedInfo.outlineWidth)).toBeGreaterThanOrEqual(2);

      // Keyboard Space toggles focused multi-select option on & off cleanly
      await page.keyboard.press('Space');
      await page.waitForTimeout(20);
      expect(await inlineOptions.nth(2).evaluate((el) => (el.querySelector('input') as HTMLInputElement).checked)).toBe(true);
      await page.keyboard.press('Space');
      await page.waitForTimeout(20);
      expect(await inlineOptions.nth(2).evaluate((el) => (el.querySelector('input') as HTMLInputElement).checked)).toBe(false);

      // 5. Mobile 390x844 across 75%, 85%, 100% zoom: no horizontal overflow,
      //    AND scrolling up in .chat-view keeps .chat-pending-ask-dock locked at the bottom while .chat-scroll-btn sits above it.
      for (const zoom of [0.75, 0.85, 1]) {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate((z) => {
          document.documentElement.style.zoom = String(z);
          document.documentElement.style.setProperty('--imcodes-ui-zoom', String(z));
        }, zoom);
        await expect.poll(async () => {
          const overflow = await page.evaluate(() => ({
            scrollW: document.documentElement.scrollWidth,
            clientW: document.documentElement.clientWidth,
          }));
          return overflow.scrollW <= overflow.clientW + 1;
        }).toBe(true);
        if (zoom === 1) {
          await page.locator('.chat-view').evaluate((cv) => {
            cv.scrollTop = cv.scrollHeight;
          });
          await expect.poll(async () => await page.locator('.chat-view > .chat-pending-ask-dock').evaluate((dock) => {
            const chatView = dock.closest('.chat-view')!;
            const cs = getComputedStyle(dock);
            const dockRect = dock.getBoundingClientRect();
            const chatViewRect = chatView.getBoundingClientRect();
            const multiGrid = dock.querySelector('.ask-question-timeline-list.ask-questions-grid.is-multi') as HTMLElement | null;
            return {
              maxHeight: cs.maxHeight,
              overflowY: cs.overflowY,
              noInternalScroll: dock.scrollHeight <= dock.clientHeight + 1,
              dockHeightOk: dockRect.height > 360,
              dockBottomInView: dockRect.bottom <= chatViewRect.bottom + 2,
              chatScrollable: chatView.scrollHeight > chatView.clientHeight,
              hasHorizontalMultiSwipe: Boolean(multiGrid && multiGrid.scrollWidth > multiGrid.clientWidth + 10),
            };
          })).toEqual({
            maxHeight: 'none',
            overflowY: 'visible',
            noInternalScroll: true,
            dockHeightOk: true,
            dockBottomInView: true,
            chatScrollable: true,
            hasHorizontalMultiSwipe: true,
          });

          // Scroll up inside .chat-view: question scrolls out naturally below viewport so full history is unobstructed
          const cvBoxMobile = await page.locator('.chat-view').boundingBox();
          expect(cvBoxMobile).not.toBeNull();
          await page.mouse.move(cvBoxMobile!.x + cvBoxMobile!.width / 2, cvBoxMobile!.y + cvBoxMobile!.height / 2);
          for (let step = 0; step < 8; step += 1) {
            await page.mouse.wheel(0, -300);
          }
          await expect.poll(async () => {
            return await page.evaluate(() => {
              const cv = document.querySelector('.chat-view')!;
              const dockRect = document.querySelector('.chat-view > .chat-pending-ask-dock')!.getBoundingClientRect();
              const cvRect = cv.getBoundingClientRect();
              const topHistory = document.querySelector('[data-event-id="h-msg-0"]')!.getBoundingClientRect();
              const btn = document.querySelector('.chat-scroll-btn')?.getBoundingClientRect() ?? null;
              return {
                scrollTop: cv.scrollTop,
                dockScrolledBelowView: dockRect.top >= cvRect.bottom - 1,
                topHistoryVisible: topHistory.top >= cvRect.top - 1 && topHistory.bottom <= cvRect.bottom + 1,
                hasScrollBtn: Boolean(btn),
              };
            });
          }).toEqual({
            scrollTop: 0,
            dockScrolledBelowView: true,
            topHistoryVisible: true,
            hasScrollBtn: true,
          });

          // Clicking .chat-scroll-btn jumps cleanly back to bottom question card
          await page.locator('.chat-scroll-btn').click();
          await expect.poll(() => page.locator('.chat-scroll-btn').count()).toBe(0);
          await expect.poll(async () => {
            return await page.evaluate(() => {
              const cvRect = document.querySelector('.chat-view')!.getBoundingClientRect();
              const dockRect = document.querySelector('.chat-view > .chat-pending-ask-dock')!.getBoundingClientRect();
              return dockRect.bottom <= cvRect.bottom + 2 && dockRect.top < cvRect.bottom - 40;
            });
          }).toBe(true);

          // While .ask-custom-input in dock is focused (even while .chat-view is scrolled up),
          // Home/End/Arrow/Space work inside input without moving .chat-view scrollTop
          await page.mouse.wheel(0, -120);
          await page.waitForTimeout(30);
          const customInput = page.locator('.chat-pending-ask-dock input.ask-custom-input').first();
          await customInput.scrollIntoViewIfNeeded();
          const beforeTop = await page.evaluate(() => {
            const el = document.querySelector('.chat-pending-ask-dock input.ask-custom-input') as HTMLInputElement;
            el.focus();
            el.value = 'abc';
            return document.querySelector('.chat-view')!.scrollTop;
          });
          await page.keyboard.press('Home');
          expect(await customInput.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(0);
          await page.keyboard.press('End');
          await page.waitForTimeout(30);
          expect(await customInput.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(3);
          expect(await page.locator('.chat-view').evaluate((cv) => cv.scrollTop)).toBe(beforeTop);
          await page.locator('.chat-view').evaluate((cv) => {
            cv.scrollTop = cv.scrollHeight;
          });
          await page.waitForTimeout(30);
        }
      }

      // Extreme short viewport safety: .chat-pending-ask-dock still renders at full natural height inside .chat-view
      // (no max-height clip, no internal scrollbar), and .chat-view single-scroll reaches both the top and submit button.
      await page.setViewportSize({ width: 1280, height: 260 });
      await expect.poll(async () => {
        await page.locator('.chat-view').evaluate((cv) => {
          cv.scrollTop = cv.scrollHeight;
        });
        return await page.evaluate(() => {
          const cv = document.querySelector('.chat-view')!;
          const cvRect = cv.getBoundingClientRect();
          const dock = document.querySelector('.chat-view > .chat-pending-ask-dock') as HTMLElement;
          const dockRect = dock.getBoundingClientRect();
          const cs = getComputedStyle(dock);
          const submit = dock.querySelector('button.ask-btn-submit')!.getBoundingClientRect();
          return {
            cvHeightOk: cvRect.height > 40 && cvRect.height < 240,
            maxHeight: cs.maxHeight,
            overflowY: cs.overflowY,
            dockExceedsViewport: dockRect.height > cvRect.height,
            noInternalScroll: dock.scrollHeight <= dock.clientHeight + 1,
            cvScrollable: cv.scrollHeight > cv.clientHeight,
            submitReachableAtBottom: submit.bottom <= cvRect.bottom + 2,
          };
        });
      }).toEqual({
        cvHeightOk: true,
        maxHeight: 'none',
        overflowY: 'visible',
        dockExceedsViewport: true,
        noInternalScroll: true,
        cvScrollable: true,
        submitReachableAtBottom: true,
      });
      await page.locator('.chat-view > .chat-pending-ask-dock [data-event-id="ask-pending"] .ask-question-timeline-question').first().scrollIntoViewIfNeeded();
      await expect.poll(async () => await page.evaluate(() => {
        const cvRect = document.querySelector('.chat-view')!.getBoundingClientRect();
        const qRect = document.querySelector('.chat-view > .chat-pending-ask-dock [data-event-id="ask-pending"] .ask-question-timeline-question')!.getBoundingClientRect();
        return qRect.top >= cvRect.top - 1 && qRect.bottom <= cvRect.bottom + 2;
      })).toBe(true);
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect.poll(async () => await page.evaluate(() => document.querySelector('.chat-view')!.getBoundingClientRect().height > 600)).toBe(true);

      // 5b. Desktop right-click on .ask-custom-input (inside .chat-view) must preserve native contextmenu
      //     (defaultPrevented === false, no .chat-sel-menu, no .chat-highlight), while normal history keeps custom contextmenu.
      await page.evaluate(() => {
        (window as unknown as { __ctxLogs?: Array<{ id: string; defaultPrevented: boolean }> }).__ctxLogs = [];
        document.addEventListener('contextmenu', (ev) => {
          const el = ev.target as HTMLElement | null;
          const id = el?.classList.contains('ask-custom-input')
            ? 'custom-input'
            : (el?.closest('[data-event-id]')?.getAttribute('data-event-id') ?? 'other');
          (window as unknown as { __ctxLogs: Array<{ id: string; defaultPrevented: boolean }> }).__ctxLogs.push({
            id,
            defaultPrevented: ev.defaultPrevented,
          });
        });
      });

      const desktopCustomInput = page.locator('.chat-pending-ask-dock input.ask-custom-input').first();
      await desktopCustomInput.scrollIntoViewIfNeeded();
      await desktopCustomInput.click({ button: 'right' });
      await page.waitForTimeout(30);
      expect(await page.locator('.chat-sel-menu').count()).toBe(0);
      expect(await page.locator('.chat-highlight').count()).toBe(0);

      const normalMsg = page.locator('[data-event-id="a-normal-msg"]');
      await normalMsg.scrollIntoViewIfNeeded();
      await normalMsg.click({ button: 'right' });
      await expect.poll(() => page.locator('.chat-sel-menu').count()).toBe(1);
      expect(await page.locator('.chat-highlight').count()).toBe(1);

      const ctxLogs = await page.evaluate(() => (window as unknown as { __ctxLogs: Array<{ id: string; defaultPrevented: boolean }> }).__ctxLogs);
      expect(ctxLogs).toEqual([
        { id: 'custom-input', defaultPrevented: false },
        { id: 'a-normal-msg', defaultPrevented: true },
      ]);

      await page.waitForTimeout(420);
      await page.locator('.chat-view').click({ position: { x: 8, y: 8 } });
      await expect.poll(() => page.locator('.chat-sel-menu').count()).toBe(0);

      // Submit inline answer and verify payload + instant transition into compact non-interactive answered card
      await inlineCard.locator('button.ask-btn-submit').click();
      await expect.poll(() => page.locator('.chat-pending-ask-dock').count()).toBe(0);
      const submitted = await page.evaluate(() => (window as unknown as { __submitted: unknown[] }).__submitted);
      expect(submitted).toEqual([
        { toolUseId: 'tu-live', answer: '[Target] Production\n[Checks] Browser' },
      ]);
      const settledInfo = await page.locator('.chat-view [data-event-id="ask-pending"]').evaluate((el) => ({
        compact: el.classList.contains('ask-question-timeline-card-compact'),
        answered: el.classList.contains('ask-question-timeline-card-answered'),
        interactive: el.classList.contains('ask-question-timeline-card-interactive'),
        state: el.getAttribute('data-ask-state'),
        cursor: getComputedStyle(el).cursor,
        inputs: el.querySelectorAll('input').length,
        buttons: el.querySelectorAll('button').length,
        labels: el.querySelectorAll('label').length,
        options: el.querySelectorAll('.ask-question-timeline-option').length,
        height: el.getBoundingClientRect().height,
        answerText: el.querySelector('.ask-question-compact-answer')?.textContent?.trim() ?? '',
      }));
      expect(settledInfo.compact).toBe(true);
      expect(settledInfo.answered).toBe(true);
      expect(settledInfo.interactive).toBe(false);
      expect(settledInfo.state).toBe('answered');
      expect(settledInfo.cursor).toBe('default');
      expect(settledInfo.inputs).toBe(0);
      expect(settledInfo.buttons).toBe(0);
      expect(settledInfo.labels).toBe(0);
      expect(settledInfo.options).toBe(0);
      expect(settledInfo.height).toBeLessThan(desktopDockMetrics.cardHeight);
      expect(settledInfo.answerText).toBe('[Target] Production\n[Checks] Browser');

      // 6. Coarse-pointer touch Chromium context: 540ms+ long-press on normal message opens .chat-sel-menu,
      //    while long-press on interactive ask option does NOT open .chat-sel-menu or highlight, and tap selects cleanly.
      const touchCtx = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
      try {
        const touchPage = await touchCtx.newPage();
        await touchPage.route('https://imcodes.ask.test/**', (route) =>
          route.fulfill({ contentType: 'text/html', body: TEST_HTML }),
        );
        await touchPage.goto('https://imcodes.ask.test/');
        await touchPage.addStyleTag({ content: css });
        await touchPage.evaluate(compiled.outputFiles[0].text);
        await touchPage.evaluate(() => (window as unknown as { __mountAskFixtures: () => void }).__mountAskFixtures());
        await touchPage.locator('.ask-dialog .ask-btn-cancel').click();
        await expect.poll(() => touchPage.locator('.ask-dialog').count()).toBe(0);

        const triggerTouchHold = async (selector: string) => {
          await touchPage.evaluate((sel) => {
            const el = document.querySelector(sel) as HTMLElement;
            const r = el.getBoundingClientRect();
            const pt = new Touch({
              identifier: 1,
              target: el,
              clientX: r.left + r.width / 2,
              clientY: r.top + r.height / 2,
            });
            el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [pt], targetTouches: [pt], changedTouches: [pt] }));
          }, selector);
          await touchPage.waitForTimeout(560);
        };

        // Positive control: normal assistant message opens .chat-sel-menu + .chat-highlight
        await triggerTouchHold('[data-event-id="a-normal-msg"]');
        expect(await touchPage.locator('.chat-sel-menu').count()).toBe(1);
        expect(await touchPage.locator('.chat-highlight').count()).toBe(1);

        // Dismiss by clicking outside, then test long-press on interactive ask option
        await touchPage.reload();
        await touchPage.addStyleTag({ content: css });
        await touchPage.evaluate(compiled.outputFiles[0].text);
        await touchPage.evaluate(() => (window as unknown as { __mountAskFixtures: () => void }).__mountAskFixtures());
        await touchPage.locator('.ask-dialog .ask-btn-cancel').click();
        await expect.poll(() => touchPage.locator('.ask-dialog').count()).toBe(0);

        await triggerTouchHold('[data-event-id="ask-pending"] label.ask-question-timeline-option:nth-of-type(2) .ask-option-label');
        expect(await touchPage.locator('.chat-sel-menu').count()).toBe(0);
        expect(await touchPage.locator('.chat-highlight').count()).toBe(0);

        // Real touch tap still selects Production and submits cleanly
        await touchPage.locator('[data-event-id="ask-pending"] label.ask-question-timeline-option').nth(1).tap();
        await touchPage.waitForTimeout(30);
        expect(
          await touchPage.locator('[data-event-id="ask-pending"] label.ask-question-timeline-option').nth(1).evaluate((el) => ({
            checked: (el.querySelector('input') as HTMLInputElement).checked,
            selected: el.classList.contains('ask-option-selected'),
          })),
        ).toEqual({ checked: true, selected: true });
      } finally {
        await touchCtx.close();
      }
    } finally {
      await browser.close();
    }
  });

  it('keeps non-blocking ask.question uncapped at the bottom of .chat-view despite trailing messages and scrolling up in real Chromium', { timeout: 30_000 }, async (ctx) => {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    let chromium: (typeof import('playwright'))['chromium'];
    try {
      ({ chromium } = require('playwright') as typeof import('playwright'));
    } catch {
      ctx.skip();
      return;
    }
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) {
      ctx.skip();
      return;
    }

    const webDir = resolve(import.meta.dirname, '..');
    const sharedDir = resolve(webDir, '..', 'shared');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const esbuild = await import('esbuild');
    const compiled = await esbuild.build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { ChatView } from './src/components/ChatView.js';

          window.__mountNonBlockingAsk = () => {
            window.__nbSubmitted = [];
            const root = document.getElementById('root')!;
            const t0 = 1797258000000;
            const events = [
              {
                eventId: 'nb-ask-1',
                sessionId: 'deck_proj_brain',
                ts: t0,
                seq: 1,
                epoch: 1,
                source: 'daemon',
                confidence: 'high',
                type: 'ask.question',
                payload: {
                  toolUseId: 'tu-nb-browser',
                  nonBlocking: true,
                  questions: [{
                    header: 'Rollout',
                    question: 'Should non-blocking question stay locked at bottom?',
                    options: [{ label: 'Keep locked' }, { label: 'Later' }],
                  }],
                },
              },
              ...Array.from({ length: 40 }, (_, idx) => ({
                eventId: \`nb-msg-\${idx}\`,
                sessionId: 'deck_proj_brain',
                ts: t0 + (idx + 1) * 1000,
                seq: idx + 2,
                epoch: 1,
                source: 'daemon',
                confidence: 'high',
                type: 'assistant.text',
                payload: { text: \`Assistant output line \${idx}: detailed progress update that pushes history well past one screen.\`, streaming: false },
              })),
            ];
            render(
              h('div', { style: { display: 'flex', flexDirection: 'column', height: '100vh' } }, [
                h(ChatView, {
                  events,
                  sessionId: 'deck_proj_brain',
                  serverId: 'srv-1',
                  loading: false,
                  onAskAnswer: (toolUseId, answer, eventId) => {
                    window.__nbSubmitted.push({ toolUseId, answer, eventId });
                    return true;
                  },
                }),
              ]),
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
      plugins: [{
        name: 'stub-i18next',
        setup(b) {
          b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: `export function useTranslation() { return { t: (k, o) => (o && typeof o.defaultValue === 'string' ? o.defaultValue : k), i18n: { language: 'en' } }; }`,
            loader: 'js',
          }));
        },
      },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });

    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage({ viewport: { width: 1024, height: 640 } });
      await page.route('https://imcodes.ask.test/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: TEST_HTML }),
      );
      await page.goto('https://imcodes.ask.test/');
      await page.addStyleTag({ content: css });
      await page.evaluate(compiled.outputFiles[0].text);
      await page.evaluate(() => (window as unknown as { __mountNonBlockingAsk: () => void }).__mountNonBlockingAsk());

      // Non-blocking card sits at the bottom of .chat-view > .chat-pending-ask-dock after trailing messages, not duplicated
      await expect.poll(() => page.locator('.chat-view > .chat-pending-ask-dock [data-event-id="nb-ask-1"]').count()).toBe(1);
      expect(await page.locator('.chat-main > .chat-pending-ask-dock').count()).toBe(0);
      expect(await page.locator('.chat-view [data-event-id="nb-ask-1"]').count()).toBe(1);
      const nbPlacement = await page.evaluate(() => {
        const dock = document.querySelector('.chat-view > .chat-pending-ask-dock')!;
        // Consecutive assistant.text events merge into one block keyed by the first event id (`nb-msg-0`)
        const mergedTrailing = document.querySelector('[data-event-id="nb-msg-0"]')!;
        const cs = getComputedStyle(dock);
        return {
          hasTailLine39: Boolean(mergedTrailing?.textContent?.includes('Assistant output line 39')),
          afterTrailing: Boolean(mergedTrailing && (mergedTrailing.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING)),
          maxHeight: cs.maxHeight,
          overflowY: cs.overflowY,
        };
      });
      expect(nbPlacement).toEqual({
        hasTailLine39: true,
        afterTrailing: true,
        maxHeight: 'none',
        overflowY: 'visible',
      });

      // Scroll .chat-view all the way to the top -> top history visible cleanly, pending card naturally below viewport, .chat-scroll-btn returns to bottom
      const cvBox = await page.locator('.chat-view').boundingBox();
      expect(cvBox).not.toBeNull();
      await page.mouse.move(cvBox!.x + cvBox!.width / 2, cvBox!.y + cvBox!.height / 2);
      for (let step = 0; step < 12; step += 1) {
        await page.mouse.wheel(0, -400);
      }
      await expect.poll(async () => page.evaluate(() => {
        const cv = document.querySelector('.chat-view')!;
        const dock = document.querySelector('.chat-view > .chat-pending-ask-dock')!.getBoundingClientRect();
        const cvRect = cv.getBoundingClientRect();
        const btn = document.querySelector('.chat-scroll-btn')?.getBoundingClientRect() ?? null;
        return {
          atTop: cv.scrollTop === 0,
          dockScrolledBelowView: dock.top >= cvRect.bottom - 1,
          hasScrollBtn: Boolean(btn),
        };
      })).toEqual({ atTop: true, dockScrolledBelowView: true, hasScrollBtn: true });

      await page.locator('.chat-scroll-btn').click();
      await expect.poll(() => page.locator('.chat-scroll-btn').count()).toBe(0);

      // Answer inside dock -> dock clears and card returns inside .chat-view in answered compact state before nb-msg-0
      const dockCard = page.locator('.chat-pending-ask-dock [data-event-id="nb-ask-1"]');
      await dockCard.locator('label.ask-option').first().click();
      await dockCard.locator('button.ask-btn-submit').click();
      await expect.poll(() => page.locator('.chat-pending-ask-dock').count()).toBe(0);
      await expect.poll(() => page.locator('.chat-view [data-event-id="nb-ask-1"]').count()).toBe(1);
      const returnedState = await page.locator('.chat-view [data-event-id="nb-ask-1"]').evaluate((el) => ({
        askState: el.getAttribute('data-ask-state'),
        beforeFirstMsg: Boolean(el.compareDocumentPosition(document.querySelector('[data-event-id="nb-msg-0"]')!) & Node.DOCUMENT_POSITION_FOLLOWING),
      }));
      expect(returnedState).toEqual({ askState: 'answered', beforeFirstMsg: true });
    } finally {
      await browser.close();
    }
  });

  it('stacks tall multiple pending cards uncapped (>500px) at bottom of .chat-view on mobile 390x844 and isolates answering', { timeout: 30_000 }, async (ctx) => {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    let chromium: (typeof import('playwright'))['chromium'];
    try {
      ({ chromium } = require('playwright') as typeof import('playwright'));
    } catch {
      ctx.skip();
      return;
    }
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) {
      ctx.skip();
      return;
    }

    const webDir = resolve(import.meta.dirname, '..');
    const sharedDir = resolve(webDir, '..', 'shared');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const esbuild = await import('esbuild');
    const compiled = await esbuild.build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { ChatView } from './src/components/ChatView.js';

          window.__mountStackedAsks = () => {
            window.__stackSubmitted = [];
            const root = document.getElementById('root')!;
            const t0 = 1797259000000;
            const events = [
              {
                eventId: 'stack-nb-1',
                sessionId: 'deck_proj_brain',
                ts: t0,
                seq: 1,
                epoch: 1,
                source: 'daemon',
                confidence: 'high',
                type: 'ask.question',
                payload: {
                  toolUseId: 'tu-stack-1',
                  nonBlocking: true,
                  questions: [{
                    header: 'Async Check',
                    question: 'Which release channel should receive the non-blocking canary build?',
                    options: [
                      { label: 'Canary Alpha', description: 'Earliest validation cluster with verbose telemetry' },
                      { label: 'Canary Beta', description: 'Staging cluster mirroring production traffic' },
                      { label: 'Skip', description: 'Leave existing rollout channels untouched' },
                    ],
                  }],
                },
              },
              {
                eventId: 'stack-msg-mid',
                sessionId: 'deck_proj_brain',
                ts: t0 + 1000,
                seq: 2,
                epoch: 1,
                source: 'daemon',
                confidence: 'high',
                type: 'assistant.text',
                payload: { text: 'Trailing progress message above stacked bottom questions.', streaming: false },
              },
              {
                eventId: 'stack-block-2',
                sessionId: 'deck_proj_brain',
                ts: t0 + 2000,
                seq: 3,
                epoch: 1,
                source: 'daemon',
                confidence: 'high',
                type: 'ask.question',
                payload: {
                  toolUseId: 'tu-stack-2',
                  questions: [{
                    header: 'Final Gate',
                    question: 'Confirm blocking deployment policy before continuing execution?',
                    options: [
                      { label: 'Approve Full Rollout', description: 'Deploy across all active regions immediately' },
                      { label: 'Gradual 10%', description: 'Roll out to 10 percent and hold for metrics' },
                      { label: 'Pause', description: 'Hold pipeline until manual verification finishes' },
                      { label: 'Abort', description: 'Cancel pending rollout and retain baseline' },
                    ],
                  }],
                },
              },
            ];
            render(
              h('div', { style: { display: 'flex', flexDirection: 'column', height: '100vh' } }, [
                h(ChatView, {
                  events,
                  sessionId: 'deck_proj_brain',
                  serverId: 'srv-1',
                  loading: false,
                  onAskAnswer: (toolUseId, answer, eventId) => {
                    window.__stackSubmitted.push({ toolUseId, answer, eventId });
                    return true;
                  },
                }),
              ]),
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
      plugins: [{
        name: 'stub-i18next',
        setup(b) {
          b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: `export function useTranslation() { return { t: (k, o) => (o && typeof o.defaultValue === 'string' ? o.defaultValue : k), i18n: { language: 'en' } }; }`,
            loader: 'js',
          }));
        },
      },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });

    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.route('https://imcodes.ask.test/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: TEST_HTML }),
      );
      await page.goto('https://imcodes.ask.test/');
      await page.addStyleTag({ content: css });
      await page.evaluate(compiled.outputFiles[0].text);
      await page.evaluate(() => (window as unknown as { __mountStackedAsks: () => void }).__mountStackedAsks());

      await expect.poll(() => page.locator('.chat-view > .chat-pending-ask-dock .ask-question-timeline-card').count()).toBe(2);
      const metrics = await page.evaluate(() => {
        const cv = document.querySelector('.chat-view')!;
        const dock = cv.querySelector(':scope > .chat-pending-ask-dock')!;
        const mid = cv.querySelector('[data-event-id="stack-msg-mid"]')!;
        const cards = Array.from(dock.querySelectorAll('.ask-question-timeline-card'));
        const cs = getComputedStyle(dock);
        const dockRect = dock.getBoundingClientRect();
        const cardHeights = cards.map((c) => c.getBoundingClientRect().height);
        return {
          maxHeight: cs.maxHeight,
          overflowY: cs.overflowY,
          noInternalScroll: dock.scrollHeight <= dock.clientHeight + 1,
          dockHeight: dockRect.height,
          idsInOrder: cards.map((c) => c.getAttribute('data-event-id')),
          afterMid: Boolean(mid.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING),
          card1Uncrushed: cardHeights[0]! >= cards[0]!.scrollHeight - 1,
          card2Uncrushed: cardHeights[1]! >= cards[1]!.scrollHeight - 1,
        };
      });
      expect(metrics.maxHeight).toBe('none');
      expect(metrics.overflowY).toBe('visible');
      expect(metrics.noInternalScroll).toBe(true);
      expect(metrics.dockHeight).toBeGreaterThan(500);
      expect(metrics.idsInOrder).toEqual(['stack-nb-1', 'stack-block-2']);
      expect(metrics.afterMid).toBe(true);
      expect(metrics.card1Uncrushed).toBe(true);
      expect(metrics.card2Uncrushed).toBe(true);

      // Answering first card returns only it to timeline before stack-msg-mid while keeping stack-block-2 docked
      const firstCard = page.locator('.chat-view > .chat-pending-ask-dock [data-event-id="stack-nb-1"]');
      await firstCard.locator('label.ask-option').first().click();
      await firstCard.locator('button.ask-btn-submit').click();
      await expect.poll(() => page.locator('.chat-view > .chat-pending-ask-dock .ask-question-timeline-card').count()).toBe(1);
      const remaining = await page.evaluate(() => {
        const dock = document.querySelector('.chat-view > .chat-pending-ask-dock')!;
        const card1 = document.querySelector('.chat-view [data-event-id="stack-nb-1"]')!;
        const mid = document.querySelector('.chat-view [data-event-id="stack-msg-mid"]')!;
        return {
          dockedId: dock.querySelector('.ask-question-timeline-card')?.getAttribute('data-event-id'),
          card1State: card1.getAttribute('data-ask-state'),
          card1BeforeMid: Boolean(card1.compareDocumentPosition(mid) & Node.DOCUMENT_POSITION_FOLLOWING),
        };
      });
      expect(remaining).toEqual({
        dockedId: 'stack-block-2',
        card1State: 'answered',
        card1BeforeMid: true,
      });
    } finally {
      await browser.close();
    }
  });
});
