/**
 * @vitest-environment jsdom
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: unknown) => {
      if (typeof opts === 'string') return opts;
      if (opts && typeof opts === 'object' && 'count' in opts) {
        return `${key}:${String((opts as { count: unknown }).count)}`;
      }
      return key;
    },
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../src/components/ChatMarkdown.js', () => ({
  ChatMarkdown: ({ text }: { text: string }) => <div>{text}</div>,
}));
vi.mock('../../src/components/FileBrowser.js', () => ({
  FileBrowser: () => null,
}));
vi.mock('../../src/components/FloatingPanel.js', () => ({
  FloatingPanel: ({ children }: { children?: preact.ComponentChildren }) => <div>{children}</div>,
}));
vi.mock('../../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: true,
    rawValue: true,
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    save: async () => undefined,
    set: () => undefined,
    reload: async () => true,
  }),
}));

import { ChatView } from '../../src/components/ChatView.js';
import { domNodeToPlainText } from '../../src/util/dom-to-text.js';
import { SUPPORTED_LOCALES } from '../../src/i18n/locales/index.js';
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '../../../shared/chat-message-origin.js';
import type { TimelineEvent } from '../../src/ws-client.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

let seq = 0;
function makeUserEvent(payload: Record<string, unknown>, ts = 1_700_000_000_000): TimelineEvent {
  seq += 1;
  return {
    eventId: `evt-img-${seq}`,
    sessionId: 'deck_multi_img_test',
    ts,
    seq,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type: 'user.message',
    payload,
  } as unknown as TimelineEvent;
}

function makeImageAttachmentsText(count: number, trailingText = ''): string {
  const tokens = Array.from({ length: count }, (_, idx) => {
    const path = `/Users/example/shots/img-${idx + 1}.png`;
    return `#${idx + 1}:(${path})`;
  }).join(' ');
  return trailingText ? `${tokens}\n\n${trailingText}` : tokens;
}

describe('ChatView — multi-image user bubble collapse & expand', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders 1 image unchanged and displays 2, 3, 4, 6, and 8 image-only user messages as compact grids without overflow', () => {
    const ws = {
      fsReadFile: vi.fn(),
      onMessage: vi.fn(() => () => undefined),
    };
    const { container } = render(
      <ChatView
        events={[
          makeUserEvent({ text: makeImageAttachmentsText(1) }, 1000),
          makeUserEvent({ text: makeImageAttachmentsText(2) }, 2000),
          makeUserEvent({ text: makeImageAttachmentsText(3) }, 3000),
          makeUserEvent({ text: makeImageAttachmentsText(4) }, 4000),
          makeUserEvent({ text: makeImageAttachmentsText(6) }, 5000),
          makeUserEvent({ text: makeImageAttachmentsText(8) }, 6000),
          makeUserEvent({ text: makeImageAttachmentsText(2, 'two shots with text') }, 7000),
        ]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_multi_img_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={vi.fn()}
      />,
    );

    const bubbles = container.querySelectorAll('.chat-user.chat-user-origin-user');
    expect(bubbles).toHaveLength(7);

    // 1 image: untouched, no has-multi-images, no grid class
    expect(bubbles[0]!.querySelector('.chat-user-message-fold.has-multi-images')).toBeNull();
    expect(bubbles[0]!.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(1);
    expect(bubbles[0]!.querySelector('.chat-user-media-overflow-btn')).toBeNull();

    // 2, 3, 4, 6, 8 pure images: grid classes, full count shown, no overflow toggle
    const expectedGrids: Array<[number, number, string]> = [
      [1, 2, 'is-grid-2'],
      [2, 3, 'is-grid-3'],
      [3, 4, 'is-grid-4'],
      [4, 6, 'is-grid-6'],
      [5, 8, 'is-grid-8'],
    ];
    for (const [bubbleIdx, imgCount, gridClass] of expectedGrids) {
      const bubble = bubbles[bubbleIdx]!;
      expect(bubble.querySelector('.chat-user-message-fold.has-multi-images:not(.has-split-layout)')).toBeTruthy();
      const pane = bubble.querySelector('.chat-user-media-pane') as HTMLElement;
      expect(pane.classList.contains(gridClass)).toBe(true);
      expect(pane.classList.contains('has-overflow-images')).toBe(false);
      expect(bubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(imgCount);
      expect(bubble.querySelector('.chat-user-media-overflow-btn')).toBeNull();
    }

    // 2 images + text: split layout, no overflow toggle
    expect(bubbles[6]!.querySelector('.chat-user-message-fold.has-split-layout.has-multi-images')).toBeTruthy();
    expect(bubbles[6]!.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);
    expect(bubbles[6]!.querySelector('.chat-user-media-overflow-btn')).toBeNull();
    expect(bubbles[6]!.querySelector('.chat-user-text-pane')?.textContent?.trim()).toBe('two shots with text');
  });

  it.each([9, 12])('caps %i image-only user messages at 8-tile (4x2) grid by default and toggles expand/collapse cleanly', (count) => {
    const ws = {
      fsReadFile: vi.fn(),
      onMessage: vi.fn(() => () => undefined),
    };
    const { container } = render(
      <ChatView
        events={[makeUserEvent({ text: makeImageAttachmentsText(count) })]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_multi_img_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={vi.fn()}
      />,
    );

    const bubble = container.querySelector('.chat-user.chat-user-origin-user') as HTMLElement;
    expect(bubble).toBeTruthy();
    const mediaPane = bubble.querySelector('.chat-user-media-pane') as HTMLElement;
    expect(mediaPane.classList.contains('is-grid-8')).toBe(true);
    expect(mediaPane.classList.contains('has-overflow-images')).toBe(true);
    expect(mediaPane.classList.contains('is-expanded')).toBe(false);
    expect(bubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(8);

    const btn = bubble.querySelector('.chat-user-media-overflow-btn') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    expect(btn.getAttribute('data-copy-ignore')).toBe('true');
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(btn.textContent).toBe(`chat.user_images_expand:${count - 8}`);

    // Expand to show all images
    fireEvent.click(btn);
    expect(mediaPane.classList.contains('is-expanded')).toBe(true);
    expect(mediaPane.classList.contains('is-grid-8')).toBe(false);
    expect(bubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(count);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect(btn.textContent).toBe('chat.user_images_collapse');

    // Collapse back to 8-tile grid
    fireEvent.click(btn);
    expect(mediaPane.classList.contains('is-expanded')).toBe(false);
    expect(mediaPane.classList.contains('is-grid-8')).toBe(true);
    expect(bubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(8);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(btn.textContent).toBe(`chat.user_images_expand:${count - 8}`);
  });

  it('resets expanded image state when pure or split messages drop below their collapse threshold and grow again', () => {
    const ws = {
      fsReadFile: vi.fn(),
      onMessage: vi.fn(() => () => undefined),
    };
    const pureBase = makeUserEvent({ text: makeImageAttachmentsText(10) }, 1000);
    const splitBase = makeUserEvent({ text: makeImageAttachmentsText(4, 'split note') }, 2000);
    const { container, rerender } = render(
      <ChatView
        events={[pureBase, splitBase]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_multi_img_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={vi.fn()}
      />,
    );

    const initialBtns = container.querySelectorAll('.chat-user-media-overflow-btn');
    expect(initialBtns).toHaveLength(2);
    fireEvent.click(initialBtns[0]!);
    fireEvent.click(initialBtns[1]!);
    const expandedBubbles = container.querySelectorAll('.chat-user.chat-user-origin-user');
    expect(expandedBubbles[0]!.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(10);
    expect(expandedBubbles[1]!.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(4);

    // Drop pure <= 8 and split <= 2
    rerender(
      <ChatView
        events={[
          { ...pureBase, payload: { text: makeImageAttachmentsText(8) } } as unknown as TimelineEvent,
          { ...splitBase, payload: { text: makeImageAttachmentsText(2, 'split note') } } as unknown as TimelineEvent,
        ]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_multi_img_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={vi.fn()}
      />,
    );
    expect(container.querySelectorAll('.chat-user-media-overflow-btn')).toHaveLength(0);

    // Grow back above thresholds: both must start collapsed again
    rerender(
      <ChatView
        events={[pureBase, splitBase]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_multi_img_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={vi.fn()}
      />,
    );
    const resetBubbles = container.querySelectorAll('.chat-user.chat-user-origin-user');
    expect(resetBubbles[0]!.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(8);
    expect(resetBubbles[0]!.querySelector('.chat-user-media-overflow-btn')?.getAttribute('aria-expanded')).toBe('false');
    expect(resetBubbles[1]!.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);
    expect(resetBubbles[1]!.querySelector('.chat-user-media-overflow-btn')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('caps split image+text messages at 2 images, omits toggle chrome from domNodeToPlainText, and leaves agent messages untouched', () => {
    const ws = {
      fsReadFile: vi.fn(),
      onMessage: vi.fn(() => () => undefined),
    };
    const { container } = render(
      <ChatView
        events={[
          makeUserEvent({ text: makeImageAttachmentsText(9, 'please inspect all screenshots') }, 1000),
          makeUserEvent({
            text: makeImageAttachmentsText(4, 'agent status'),
            [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT,
          }, 2000),
        ]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_multi_img_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={vi.fn()}
      />,
    );

    const userBubble = container.querySelector('.chat-user.chat-user-origin-user') as HTMLElement;
    expect(userBubble).toBeTruthy();
    expect(userBubble.querySelector('.chat-user-message-fold.has-split-layout.has-multi-images')).toBeTruthy();
    expect(userBubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);
    expect(userBubble.querySelector('.chat-user-text-pane')?.textContent?.trim()).toBe('please inspect all screenshots');

    const btn = userBubble.querySelector('.chat-user-media-overflow-btn') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    expect(btn.textContent).toBe('chat.user_images_expand:7');

    // Copy text ignores overflow button chrome in both collapsed and expanded states
    const collapsedCopied = domNodeToPlainText(userBubble);
    expect(collapsedCopied).toContain('please inspect all screenshots');
    expect(collapsedCopied).not.toContain('chat.user_images_expand');

    fireEvent.click(btn);
    expect(userBubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(9);
    const expandedCopied = domNodeToPlainText(userBubble);
    expect(expandedCopied).toContain('please inspect all screenshots');
    expect(expandedCopied).not.toContain('chat.user_images_collapse');

    // Agent message is not hoisted or capped by UserMessageFold
    const agentBubble = container.querySelector('.chat-user.chat-user-origin-agent') as HTMLElement;
    expect(agentBubble).toBeTruthy();
    expect(agentBubble.querySelector('.chat-user-media-pane')).toBeNull();
    expect(agentBubble.querySelector('.chat-user-media-overflow-btn')).toBeNull();
  });

  it('keeps full-width/grid CSS rules safe for mobile/desktop widths, single-image/theme contracts intact, and defines i18n keys across all 7 locales', async () => {
    const cssPath = join(__dirname, '..', '..', 'src', 'styles.css');
    const css = readStylesheetWithImports(cssPath);

    // Multi-image user bubbles expand full width instead of wasted fit-content
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user:has\(\.chat-user-message-fold\.has-multi-images\)\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*100%;/);
    // Preserved base border contract
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-local-image-preview\s*\{[^}]*border:\s*1px solid rgba\(186,\s*230,\s*253,\s*0\.36\);/);
    // Split 2-column side-by-side grid + wide clamped left pane + responsive 720px & 259px rules
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-split-layout\.has-multi-images\s+\.chat-user-media-pane\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);[^}]*flex:\s*0\s+0\s+clamp\(156px,\s*52%,\s*340px\);[^}]*max-width:\s*min\(340px,\s*56%\);/);
    expect(css).toMatch(/@media\s*\(min-width:\s*720px\)\s*\{[\s\S]*\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-split-layout\.has-multi-images\s+\.chat-user-media-pane\s*\{[^}]*flex:\s*0\s+0\s+clamp\(220px,\s*48%,\s*380px\);[^}]*max-width:\s*min\(380px,\s*52%\);/);
    // Pure multi-image grid columns & <= 115px collapsed height caps
    expect(css).toMatch(/\.chat-user-message-fold\.has-multi-images:not\(\.has-split-layout\)\s+\.chat-user-media-pane\.is-grid-2,[\s\S]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/);
    expect(css).toMatch(/\.chat-user-message-fold\.has-multi-images:not\(\.has-split-layout\)\s+\.chat-user-media-pane\.is-grid-3,[\s\S]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/);
    expect(css).toMatch(/\.chat-user-message-fold\.has-multi-images:not\(\.has-split-layout\)\s+\.chat-user-media-pane\.is-grid-8\s*\{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/);
    expect(css).toMatch(/\.chat-user-message-fold\.has-multi-images:not\(\.has-split-layout\)\s+\.chat-user-media-pane\.is-grid-4\s+\.chat-local-image-preview-img,[\s\S]*max-height:\s*35px;/);
    expect(css).toMatch(/\.chat-user-message-fold\.has-multi-images:not\(\.has-split-layout\)\s+\.chat-user-media-pane\.is-grid-8\.has-overflow-images:not\(\.is-expanded\)\s+\.chat-local-image-preview-img\s*\{[^}]*max-height:\s*25px;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-multi-images\s+\.chat-user-media-pane:not\(\.is-expanded\)\s+\.chat-local-image-preview-caption\s+\.chat-path-badge-content\s*\{[^}]*display:\s*flex;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-multi-images\s+\.chat-user-media-pane:not\(\.is-expanded\)\s*>\s*\.chat-local-image-preview-loading\[aria-hidden="true"\]\s*\{[^}]*display:\s*none;/);
    expect(css).toMatch(/\.chat-user-media-overflow-btn\s*\{[^}]*white-space:\s*nowrap;[^}]*user-select:\s*none;/);

    for (const locale of SUPPORTED_LOCALES) {
      const messages = (await import(`../../src/i18n/locales/${locale}.json`)).default as {
        chat?: Record<string, string>;
      };
      expect(messages.chat?.user_images_expand, `${locale}:chat.user_images_expand`).toContain('{{count}}');
      expect(messages.chat?.user_images_collapse?.trim().length, `${locale}:chat.user_images_collapse`).toBeGreaterThan(0);
    }
  });

  it('keeps multi-image bubbles full-width, split 2-up side-by-side, and collapsed media height <= 120px across ok/pending/loading/error/mixed states in dark and light Chromium (390px & 1280px)', { timeout: 30000 }, async () => {
    const require = createRequire(import.meta.url);
    let chromium: (typeof import('playwright'))['chromium'];
    try {
      ({ chromium } = require('playwright') as typeof import('playwright'));
    } catch {
      return;
    }
    if (!existsSync(chromium.executablePath())) return;

    const WEB_ROOT = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');
    const css = readStylesheetWithImports(join(WEB_ROOT, 'src/styles.css'));
    const lightCss = readStylesheetWithImports(join(WEB_ROOT, 'src/styles-light.css'));
    const portraitSrc = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="360"><rect width="180" height="360" fill="#1e293b"/></svg>')}`;
    const landscapeSrc = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="220"><rect width="400" height="220" fill="#0f172a"/></svg>')}`;

    // Exact nested caption DOM emitted by chat-path-actions.tsx (ChatPathActions + badgePrefix + download button)
    const captionHtml = (i: number) =>
      `<span class="chat-local-image-preview-caption"><span class="chat-path-actions chat-path-actions-badge"><span class="chat-path-badge-content"><span class="chat-path-badge-index">#${i + 1}</span><span class="chat-path-link">img-${i + 1}_long_screenshot_name.png</span></span><button type="button" class="chat-dl-btn" data-copy-ignore="true">⬇</button></span></span>`;

    type TileMode = 'ok' | 'pending' | 'loading' | 'error';
    const tileHtml = (i: number, mode: TileMode = 'ok') => {
      if (mode === 'loading') {
        return `<span class="chat-local-image-preview chat-local-image-preview-loading">${captionHtml(i)}</span>`;
      }
      if (mode === 'error') {
        return `<span class="chat-local-image-preview chat-local-image-preview-error"><span class="chat-local-image-preview-error-row"><span class="chat-local-image-preview-error-label">Preview unavailable</span><button type="button" class="chat-local-image-preview-retry-btn" data-copy-ignore="true">Retry</button></span>${captionHtml(i)}</span>`;
      }
      const src = i % 2 === 0 ? portraitSrc : landscapeSrc;
      const pendingSibling = mode === 'pending'
        ? '<span class="chat-local-image-preview chat-local-image-preview-loading" aria-hidden="true"></span>'
        : '';
      return `${pendingSibling}<span class="chat-local-image-preview"><img class="chat-local-image-preview-img" src="${src}" alt="img-${i + 1}_long_screenshot_name.png" />${captionHtml(i)}</span>`;
    };

    const pureGridCase = (id: string, gridClass: string, count: number, overflowCount = 0, modeAt?: (i: number) => TileMode) => `
      <div class="chat-event chat-user chat-user-origin-user" data-testid="${id}">
        <div class="chat-user-message-fold has-images has-multi-images">
          <div class="chat-bubble-content chat-user-message-fold-content">
            <div class="chat-user-split-layout"><div class="chat-user-media-pane ${gridClass}${overflowCount > 0 ? ' has-overflow-images' : ''}">${Array.from({ length: count }, (_, i) => tileHtml(i, modeAt ? modeAt(i) : 'ok')).join('')}${overflowCount > 0 ? `<button type="button" class="chat-user-media-overflow-btn">+${overflowCount}</button>` : ''}</div></div>
          </div>
        </div>
      </div>`;

    const splitCase = (id: string, overflowCount = 0, modeAt?: (i: number) => TileMode) => `
      <div class="chat-event chat-user chat-user-origin-user" data-testid="${id}">
        <div class="chat-user-message-fold has-images has-multi-images has-split-layout">
          <div class="chat-bubble-content chat-user-message-fold-content">
            <div class="chat-user-split-layout">
              <div class="chat-user-media-pane${overflowCount > 0 ? ' has-overflow-images' : ''}">${tileHtml(0, modeAt ? modeAt(0) : 'ok')}${tileHtml(1, modeAt ? modeAt(1) : 'ok')}${overflowCount > 0 ? `<button type="button" class="chat-user-media-overflow-btn">+${overflowCount}</button>` : ''}</div>
              <div class="chat-user-text-pane">两张图并排在左，文字在右，多余折叠。</div>
            </div>
          </div>
        </div>
      </div>`;

    const mixedMode = (i: number): TileMode => (['ok', 'pending', 'loading', 'error'] as const)[i % 4]!;

    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}\n${lightCss}</style></head><body>
      <div class="chat-view" style="width:100%;box-sizing:border-box;display:flex;flex-direction:column;gap:8px;padding:8px 10px;">
        <div class="chat-event chat-user chat-user-origin-user" data-testid="single-pure">
          <div class="chat-user-message-fold has-images">
            <div class="chat-bubble-content chat-user-message-fold-content">
              <div class="chat-user-split-layout"><div class="chat-user-media-pane">${tileHtml(0)}</div></div>
            </div>
          </div>
        </div>
        ${pureGridCase('pure-2', 'is-grid-2', 2)}
        ${pureGridCase('pure-3', 'is-grid-3', 3)}
        ${pureGridCase('pure-4', 'is-grid-4', 4)}
        ${pureGridCase('pure-6', 'is-grid-6', 6)}
        ${pureGridCase('pure-8', 'is-grid-8', 8)}
        ${pureGridCase('pure-9-collapsed', 'is-grid-8', 8, 1)}
        ${pureGridCase('pure-8-pending', 'is-grid-8', 8, 0, () => 'pending')}
        ${pureGridCase('pure-9-pending', 'is-grid-8', 8, 1, () => 'pending')}
        ${pureGridCase('pure-8-loading', 'is-grid-8', 8, 0, () => 'loading')}
        ${pureGridCase('pure-8-error', 'is-grid-8', 8, 0, () => 'error')}
        ${pureGridCase('pure-9-mixed', 'is-grid-8', 8, 1, mixedMode)}
        ${splitCase('split-2', 0)}
        ${splitCase('split-3-collapsed', 1)}
        ${splitCase('split-3-pending', 1, () => 'pending')}
        ${splitCase('split-3-error', 1, () => 'error')}
        ${splitCase('split-9-collapsed', 7)}
      </div>
    </body></html>`;

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      const caseIds = [
        'pure-2', 'pure-3', 'pure-4', 'pure-6', 'pure-8', 'pure-9-collapsed',
        'pure-8-pending', 'pure-9-pending', 'pure-8-loading', 'pure-8-error', 'pure-9-mixed',
        'split-2', 'split-3-collapsed', 'split-3-pending', 'split-3-error', 'split-9-collapsed',
      ] as const;

      for (const theme of ['dark', 'light'] as const) {
        await page.evaluate((nextTheme) => {
          if (nextTheme === 'light') document.documentElement.setAttribute('data-theme', 'light');
          else document.documentElement.removeAttribute('data-theme');
        }, theme);

        for (const width of [390, 1280]) {
          await page.setViewportSize({ width, height: 844 });
          const result = await page.evaluate((ids) => {
            const chatView = document.querySelector('.chat-view') as HTMLElement;
            const chatInnerWidth = chatView.clientWidth - 20;
            const measure = (id: string) => {
              const bubble = document.querySelector(`[data-testid="${id}"]`) as HTMLElement;
              const media = bubble.querySelector('.chat-user-media-pane') as HTMLElement;
              const text = bubble.querySelector('.chat-user-text-pane') as HTMLElement | null;
              const btn = bubble.querySelector('.chat-user-media-overflow-btn') as HTMLElement | null;
              const visibleTiles = Array.from(bubble.querySelectorAll('.chat-user-media-pane > .chat-local-image-preview'))
                .filter((el) => window.getComputedStyle(el).display !== 'none');
              const imgs = Array.from(bubble.querySelectorAll('.chat-local-image-preview-img')).map((el) => ({
                display: window.getComputedStyle(el).display,
              }));
              const retryBtns = Array.from(bubble.querySelectorAll('.chat-local-image-preview-retry-btn')).map((el) =>
                el.getBoundingClientRect().toJSON(),
              );
              const badgeRows = Array.from(bubble.querySelectorAll('.chat-path-badge-content')).map((el) => {
                const idx = el.querySelector('.chat-path-badge-index')?.getBoundingClientRect();
                const link = el.querySelector('.chat-path-link')?.getBoundingClientRect();
                return idx && link ? Math.abs(idx.top - link.top) : 0;
              });
              return {
                bubbleWidth: bubble.getBoundingClientRect().width,
                mediaHeight: media.getBoundingClientRect().height,
                mediaRight: media.getBoundingClientRect().right,
                textLeft: text ? text.getBoundingClientRect().left : null,
                btnRect: btn ? btn.getBoundingClientRect().toJSON() : null,
                tiles: visibleTiles.map((el) => el.getBoundingClientRect().toJSON()),
                imgs,
                retryBtns,
                maxBadgeTopDelta: badgeRows.length ? Math.max(...badgeRows) : 0,
              };
            };
            const cases: Record<string, ReturnType<typeof measure>> = {};
            for (const id of ids) cases[id] = measure(id);
            return { chatInnerWidth, single: measure('single-pure'), cases };
          }, [...caseIds]);

          for (const key of caseIds) {
            const item = result.cases[key]!;
            expect(item.bubbleWidth, `${theme} ${width}px ${key} full width`).toBeGreaterThanOrEqual(result.chatInnerWidth - 2);
            expect(item.mediaHeight, `${theme} ${width}px ${key} collapsed media height <= 120px`).toBeLessThanOrEqual(120);
            expect(item.maxBadgeTopDelta, `${theme} ${width}px ${key} badge #N + filename stay single-line`).toBeLessThanOrEqual(4);
            if (item.btnRect) {
              expect(item.btnRect.width, `${theme} ${width}px ${key} +N visible`).toBeGreaterThan(0);
              expect(item.btnRect.height, `${theme} ${width}px ${key} +N visible`).toBeGreaterThan(0);
            }
            for (const imgStyle of item.imgs) {
              expect(imgStyle.display, `${theme} ${width}px ${key} real <img> stays in flow`).not.toBe('none');
            }
            for (const rb of item.retryBtns) {
              expect(rb.width, `${theme} ${width}px ${key} Retry clickable`).toBeGreaterThan(0);
              expect(rb.height, `${theme} ${width}px ${key} Retry clickable`).toBeGreaterThan(0);
            }
            if (key.startsWith('split-')) {
              expect(item.tiles, `${theme} ${width}px ${key} keeps 2 visible split tiles`).toHaveLength(2);
              expect(Math.abs(item.tiles[0]!.top - item.tiles[1]!.top), `${theme} ${width}px ${key} side-by-side`).toBeLessThanOrEqual(2);
              expect(item.tiles[1]!.left, `${theme} ${width}px ${key} tile2 right of tile1`).toBeGreaterThan(item.tiles[0]!.left);
              expect(item.textLeft!, `${theme} ${width}px ${key} text right of media`).toBeGreaterThanOrEqual(item.mediaRight - 1);
            }
          }

          // Pending two-siblings must stay exactly 8 visible grid cells (4x2), not 16
          expect(result.cases['pure-8-pending']!.tiles).toHaveLength(8);
          expect(result.cases['pure-9-pending']!.tiles).toHaveLength(8);
          expect(result.cases['pure-9-mixed']!.tiles).toHaveLength(8);

          // Pure 4/6/8 grids stay strictly 2 rows with 2x2 / 3x2 / 4x2 column placement
          const p4 = result.cases['pure-4']!;
          expect(Math.abs(p4.tiles[0]!.top - p4.tiles[1]!.top), `${theme} ${width}px pure4 row1`).toBeLessThanOrEqual(2);
          expect(p4.tiles[2]!.top, `${theme} ${width}px pure4 row2`).toBeGreaterThan(p4.tiles[0]!.bottom - 2);

          const p6 = result.cases['pure-6']!;
          expect(Math.abs(p6.tiles[0]!.top - p6.tiles[2]!.top), `${theme} ${width}px pure6 row1 3-up`).toBeLessThanOrEqual(2);
          expect(p6.tiles[3]!.top, `${theme} ${width}px pure6 row2`).toBeGreaterThan(p6.tiles[0]!.bottom - 2);

          const p8 = result.cases['pure-8']!;
          expect(Math.abs(p8.tiles[0]!.top - p8.tiles[3]!.top), `${theme} ${width}px pure8 row1 4-up`).toBeLessThanOrEqual(2);
          expect(p8.tiles[4]!.top, `${theme} ${width}px pure8 row2`).toBeGreaterThan(p8.tiles[0]!.bottom - 2);
        }
      }
    } finally {
      await browser.close();
    }
  });
});
