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
<body>
  <div id="root"></div>
</body>
</html>`;

describe('ask.question multi-card deck & multi-question layout + mobile touch swipe in Chromium', () => {
  it('renders 2-col multi-question inside concurrent deck on desktop and supports touch swipe + live card sync on mobile', { timeout: 30000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const sharedDir = resolve(webDir, '../shared');
    const css = readStylesheetWithImports(resolve(webDir, 'src/styles.css'));
    const dialogPath = resolve(webDir, 'src/components/AskQuestionDialog.tsx');
    const chatViewPath = resolve(webDir, 'src/components/ChatView.tsx');

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { useState } from 'preact/hooks';
          import { AskQuestionDialogDeck } from ${JSON.stringify(dialogPath)};
          import { ChatView } from ${JSON.stringify(chatViewPath)};

          window.__mountDeckFixtures = () => {
            const root = document.getElementById('root');
            const makeMultiCard = (sessionName, toolUseId, title, onDismiss = () => {}) => ({
              pending: {
                sessionName,
                toolUseId,
                waitMs: 300000,
                questions: [
                  {
                    header: title + ' Q1',
                    question: 'Pick first target',
                    options: [
                      { label: 'Option Alpha', description: 'First choice detail for swipe' },
                      { label: 'Option Beta', description: 'Second choice detail' },
                    ],
                  },
                  {
                    header: title + ' Q2',
                    question: 'Pick second target',
                    options: [
                      { label: '(Recommended) Fast', description: 'Fast lane' },
                      { label: 'Thorough', description: 'Deep check' },
                    ],
                  },
                  {
                    header: title + ' Q3',
                    question: 'Extra note',
                  },
                ],
              },
              sourceLabel: title,
              sourceKind: 'tab',
              onSubmit: () => {},
              onDismiss,
            });

            const makeSingleCard = (sessionName, toolUseId, title, onDismiss = () => {}) => ({
              pending: {
                sessionName,
                toolUseId,
                waitMs: 300000,
                questions: [
                  {
                    header: title,
                    question: 'Single prompt for ' + title,
                    options: [
                      { label: 'Confirm A', description: 'Detail for Confirm A option' },
                      { label: 'Confirm B', description: 'Detail for Confirm B option' },
                    ],
                  },
                ],
              },
              sourceLabel: title,
              sourceKind: 'subsession',
              onSubmit: () => {},
              onDismiss,
            });

            const App = () => {
              const dismissCard = (sessionName, toolUseId) => {
                window.__dismissedCards = [...(window.__dismissedCards || []), sessionName + ':' + toolUseId];
                setCards((prev) => prev.filter((c) => !(c.pending.sessionName === sessionName && c.pending.toolUseId === toolUseId)));
              };
              const [cards, setCards] = useState([
                makeSingleCard('deck_alpha_brain', 'tu-shared', 'Session A', () => dismissCard('deck_alpha_brain', 'tu-shared')),
                makeMultiCard('deck_beta_brain', 'tu-shared', 'Session B', () => dismissCard('deck_beta_brain', 'tu-shared')),
              ]);
              window.__appendThirdCard = () => {
                setCards((prev) => [
                  ...prev,
                  makeSingleCard('deck_gamma_brain', 'tu-gamma', 'Session C', () => dismissCard('deck_gamma_brain', 'tu-gamma')),
                ]);
              };
              const timelineEvents = [{
                eventId: 'ask-tl-multi',
                sessionId: 'deck_alpha_brain',
                ts: 1700000002000,
                seq: 1,
                epoch: 1,
                source: 'daemon',
                confidence: 'high',
                type: 'ask.question',
                payload: {
                  toolUseId: 'tu-tl-multi',
                  questions: [
                    { header: 'TQ1', question: 'Timeline Q1', options: [{ label: 'T1A' }, { label: 'T1B' }] },
                    { header: 'TQ2', question: 'Timeline Q2', options: [{ label: 'T2A' }, { label: 'T2B' }] },
                  ],
                },
              }];
              return h('div', null, [
                h(ChatView, { events: timelineEvents, loading: false, pendingAskToolUseId: 'tu-tl-multi', onAskAnswer: () => true }),
                h(AskQuestionDialogDeck, { items: cards }),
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

    const browser = await chromium.launch({ headless: true });
    try {
      // 1. Desktop (1280x800): verify side-by-side cards AND 2-col questions inside both concurrent modal and timeline
      const desktopPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await desktopPage.route('https://imcodes.askdeck.test/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: TEST_HTML }),
      );
      await desktopPage.goto('https://imcodes.askdeck.test/');
      await desktopPage.addStyleTag({ content: css });
      await desktopPage.evaluate(compiled.outputFiles[0].text);
      await desktopPage.evaluate(() => (window as unknown as { __mountDeckFixtures: () => void }).__mountDeckFixtures());

      const desktopLayout = await desktopPage.evaluate(() => {
        const deckCards = Array.from(document.querySelectorAll('.ask-deck-track > .ask-dialog'));
        const card1Rect = deckCards[0]!.getBoundingClientRect();
        const card2Rect = deckCards[1]!.getBoundingClientRect();
        const qBlocks = Array.from(deckCards[1]!.querySelectorAll('.ask-questions-grid.is-multi > .ask-question-block'));
        const q1Rect = qBlocks[0]!.getBoundingClientRect();
        const q2Rect = qBlocks[1]!.getBoundingClientRect();
        const tlItems = Array.from(document.querySelectorAll('.ask-question-timeline-list.is-multi > .ask-question-timeline-item'));
        const tl1Rect = tlItems[0]!.getBoundingClientRect();
        const tl2Rect = tlItems[1]!.getBoundingClientRect();
        const deckPagerDisplay = getComputedStyle(document.querySelector('.ask-deck-pager')!).display;
        return {
          cardCount: deckCards.length,
          card1Right: card1Rect.right,
          card2Left: card2Rect.left,
          q1Left: q1Rect.left,
          q2Left: q2Rect.left,
          q1Top: q1Rect.top,
          q2Top: q2Rect.top,
          tl1Left: tl1Rect.left,
          tl2Left: tl2Rect.left,
          tl1Top: tl1Rect.top,
          tl2Top: tl2Rect.top,
          deckPagerDisplay,
        };
      });

      expect(desktopLayout.cardCount).toBe(2);
      expect(desktopLayout.card2Left).toBeGreaterThan(desktopLayout.card1Right - 4);
      expect(desktopLayout.q2Left).toBeGreaterThan(desktopLayout.q1Left + 100);
      expect(Math.abs(desktopLayout.q2Top - desktopLayout.q1Top)).toBeLessThan(8);
      expect(desktopLayout.tl2Left).toBeGreaterThan(desktopLayout.tl1Left + 100);
      expect(Math.abs(desktopLayout.tl2Top - desktopLayout.tl1Top)).toBeLessThan(8);
      expect(desktopLayout.deckPagerDisplay).toBe('none');

      // Clicking empty .ask-dialog-overlay, gap in .ask-deck-track, or pressing Escape must NOT dismiss
      await desktopPage.mouse.click(10, 10);
      const gapX = Math.round((desktopLayout.card1Right + desktopLayout.card2Left) / 2);
      await desktopPage.mouse.click(gapX, 400);
      await desktopPage.keyboard.press('Escape');
      expect(await desktopPage.evaluate(() => ({
        dismissed: (window as unknown as { __dismissedCards?: string[] }).__dismissedCards ?? [],
        count: document.querySelectorAll('.ask-deck-track > .ask-dialog').length,
      }))).toEqual({ dismissed: [], count: 2 });

      // Explicit Cancel button on card 1 dismisses ONLY card 1, leaving card 2 open
      await desktopPage.locator('.ask-deck-track > .ask-dialog').first().locator('button.ask-btn-cancel').click();
      expect(await desktopPage.evaluate(() => ({
        dismissed: (window as unknown as { __dismissedCards?: string[] }).__dismissedCards ?? [],
        count: document.querySelectorAll('.ask-dialog').length,
      }))).toEqual({ dismissed: ['deck_alpha_brain:tu-shared'], count: 1 });
      await desktopPage.close();

      // 2. Mobile touch (390x844): CDP touch swipe from card body text + live background append sync
      const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const mobilePage = await mobileContext.newPage();
      await mobilePage.route('https://imcodes.askdeck.test/**', (route) =>
        mobilePage.goto ? route.fulfill({ contentType: 'text/html', body: TEST_HTML }) : route.abort(),
      );
      await mobilePage.goto('https://imcodes.askdeck.test/');
      await mobilePage.addStyleTag({ content: css });
      await mobilePage.evaluate(compiled.outputFiles[0].text);
      await mobilePage.evaluate(() => (window as unknown as { __mountDeckFixtures: () => void }).__mountDeckFixtures());

      // Ensure card 1 starts cleanly at scrollLeft=0 & 1 / 2
      const initialTrack = await mobilePage.evaluate(() => {
        const track = document.querySelector('.ask-deck-track') as HTMLElement;
        const opt = document.querySelector('.ask-deck-track > .ask-dialog .ask-option-label') as HTMLElement;
        const rect = opt.getBoundingClientRect();
        return {
          width: track.clientWidth,
          scrollLeft: track.scrollLeft,
          pager: document.querySelector('.ask-deck-pager .ask-pager-counter')?.textContent,
          startX: Math.round(rect.left + Math.min(80, rect.width / 2)),
          startY: Math.round(rect.top + rect.height / 2),
        };
      });
      expect(initialTrack.width).toBeGreaterThan(300);
      expect(initialTrack.scrollLeft).toBe(0);
      expect(initialTrack.pager).toBe('1 / 2');

      // Touch drag horizontally across card 1 option label to switch to card 2
      const cdp = await mobileContext.newCDPSession(mobilePage);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: initialTrack.startX, y: initialTrack.startY, id: 1 }],
      });
      for (const frac of [0.25, 0.5, 0.75, 1.0]) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: Math.round(initialTrack.startX - 240 * frac), y: initialTrack.startY, id: 1 }],
        });
      }
      const midSwipeLeft = await mobilePage.evaluate(() => (document.querySelector('.ask-deck-track') as HTMLElement).scrollLeft);
      expect(midSwipeLeft).toBeGreaterThan(50);

      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect.poll(async () => mobilePage.evaluate(() => {
        const track = document.querySelector('.ask-deck-track') as HTMLElement;
        return Math.abs(track.scrollLeft - track.clientWidth) <= 4
          && document.querySelector('.ask-deck-pager .ask-pager-counter')?.textContent === '2 / 2';
      })).toBe(true);

      // Card 2 option click still works on mobile after swipe (Q1 selects 1, Q2 also has recommended default)
      const card2FirstQ = mobilePage.locator('.ask-deck-track > .ask-dialog').nth(1).locator('.ask-question-block').first();
      await card2FirstQ.locator('label.ask-option').first().click();
      expect(await card2FirstQ.locator('label.ask-option.ask-option-selected').count()).toBe(1);

      // Inside card 2 (3-question card), swiping left inside .ask-questions-grid.is-multi switches sub-question Q1 -> Q2
      const qStart = await mobilePage.evaluate(() => {
        const grid = document.querySelectorAll('.ask-deck-track > .ask-dialog')[1]!.querySelector('.ask-questions-grid.is-multi') as HTMLElement;
        const opt = grid.querySelector('.ask-option-label') as HTMLElement;
        const rect = opt.getBoundingClientRect();
        return {
          width: grid.clientWidth,
          startX: Math.round(rect.left + Math.min(80, rect.width / 2)),
          startY: Math.round(rect.top + rect.height / 2),
        };
      });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: qStart.startX, y: qStart.startY, id: 2 }],
      });
      for (const frac of [0.25, 0.5, 0.75, 1.0]) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: Math.round(qStart.startX - 220 * frac), y: qStart.startY, id: 2 }],
        });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect.poll(async () => mobilePage.evaluate(() => {
        const card2 = document.querySelectorAll('.ask-deck-track > .ask-dialog')[1]!;
        const grid = card2.querySelector('.ask-questions-grid.is-multi') as HTMLElement;
        return Math.abs(grid.scrollLeft - grid.clientWidth) <= 4
          && card2.querySelector('.ask-question-pager .ask-pager-counter')?.textContent === '2 / 3';
      })).toBe(true);

      // While viewing card B ('2 / 2'), append background card C -> MUST stay on card B ('2 / 3', both prev & next enabled!)
      await mobilePage.evaluate(() => (window as unknown as { __appendThirdCard: () => void }).__appendThirdCard());
      const afterAppend = await mobilePage.evaluate(() => {
        const track = document.querySelector('.ask-deck-track') as HTMLElement;
        const prevBtn = document.querySelector('.ask-deck-pager .ask-pager-btn.is-prev') as HTMLButtonElement;
        const nextBtn = document.querySelector('.ask-deck-pager .ask-pager-btn.is-next') as HTMLButtonElement;
        return {
          scrollLeft: track.scrollLeft,
          width: track.clientWidth,
          pager: document.querySelector('.ask-deck-pager .ask-pager-counter')?.textContent,
          activeIndex: track.getAttribute('data-active-index'),
          prevDisabled: prevBtn.disabled,
          nextDisabled: nextBtn.disabled,
        };
      });
      expect(Math.abs(afterAppend.scrollLeft - afterAppend.width)).toBeLessThanOrEqual(4);
      expect(afterAppend.pager).toBe('2 / 3');
      expect(afterAppend.activeIndex).toBe('1');
      expect(afterAppend.prevDisabled).toBe(false);
      expect(afterAppend.nextDisabled).toBe(false);

      await mobileContext.close();
    } finally {
      await browser.close();
    }
  });
});
