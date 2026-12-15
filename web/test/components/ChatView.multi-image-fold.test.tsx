/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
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

  it('renders 1 and 2 user images completely unchanged without an overflow toggle', () => {
    const ws = {
      fsReadFile: vi.fn(),
      onMessage: vi.fn(() => () => undefined),
    };
    const { container } = render(
      <ChatView
        events={[
          makeUserEvent({ text: makeImageAttachmentsText(1) }, 1000),
          makeUserEvent({ text: makeImageAttachmentsText(2, 'two shots with text') }, 2000),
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
    expect(bubbles).toHaveLength(2);

    expect(bubbles[0]!.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(1);
    expect(bubbles[0]!.querySelector('.chat-user-media-overflow-btn')).toBeNull();

    expect(bubbles[1]!.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);
    expect(bubbles[1]!.querySelector('.chat-user-media-overflow-btn')).toBeNull();
    expect(bubbles[1]!.querySelector('.chat-user-text-pane')?.textContent?.trim()).toBe('two shots with text');
  });

  it.each([3, 9])('caps %i image-only user messages at 2 previews by default and toggles expand/collapse cleanly', (count) => {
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
    expect(mediaPane.classList.contains('has-overflow-images')).toBe(true);
    expect(mediaPane.classList.contains('is-expanded')).toBe(false);
    expect(bubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);

    const btn = bubble.querySelector('.chat-user-media-overflow-btn') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    expect(btn.getAttribute('data-copy-ignore')).toBe('true');
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(btn.textContent).toBe(`chat.user_images_expand:${count - 2}`);

    // Expand to show all images
    fireEvent.click(btn);
    expect(mediaPane.classList.contains('is-expanded')).toBe(true);
    expect(bubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(count);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect(btn.textContent).toBe('chat.user_images_collapse');

    // Collapse back to 2 images
    fireEvent.click(btn);
    expect(mediaPane.classList.contains('is-expanded')).toBe(false);
    expect(bubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(btn.textContent).toBe(`chat.user_images_expand:${count - 2}`);
  });

  it('resets expanded image state when the same message drops below the 2-image threshold and grows again', () => {
    const ws = {
      fsReadFile: vi.fn(),
      onMessage: vi.fn(() => () => undefined),
    };
    const eventBase = makeUserEvent({ text: makeImageAttachmentsText(4) });
    const { container, rerender } = render(
      <ChatView
        events={[eventBase]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_multi_img_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={vi.fn()}
      />,
    );

    const btn = container.querySelector('.chat-user-media-overflow-btn') as HTMLButtonElement;
    fireEvent.click(btn);
    expect(container.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(4);

    rerender(
      <ChatView
        events={[{ ...eventBase, payload: { text: makeImageAttachmentsText(2) } } as unknown as TimelineEvent]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_multi_img_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={vi.fn()}
      />,
    );
    expect(container.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);
    expect(container.querySelector('.chat-user-media-overflow-btn')).toBeNull();

    rerender(
      <ChatView
        events={[{ ...eventBase, payload: { text: makeImageAttachmentsText(4) } } as unknown as TimelineEvent]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_multi_img_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={vi.fn()}
      />,
    );
    expect(container.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);
    expect(container.querySelector('.chat-user-media-overflow-btn')?.getAttribute('aria-expanded')).toBe('false');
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
    expect(userBubble.querySelector('.chat-user-message-fold.has-split-layout')).toBeTruthy();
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

  it('keeps CSS rules safe for mobile/desktop widths and defines i18n keys across all 7 locales', async () => {
    const cssPath = join(__dirname, '..', '..', 'src', 'styles.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toMatch(/\.chat-user-media-overflow-btn\s*\{[^}]*white-space:\s*nowrap;[^}]*user-select:\s*none;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-multi-images:not\(\.has-split-layout\)\s+\.chat-user-media-pane\.has-overflow-images:not\(\.is-expanded\)\s+\.chat-local-image-preview\s*\{[^}]*max-width:\s*min\(210px,\s*calc\(50%\s*-\s*4px\)\);/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-local-image-preview\s*\{[^}]*border:\s*1px solid rgba\(186,\s*230,\s*253,\s*0\.36\);/);

    for (const locale of SUPPORTED_LOCALES) {
      const messages = (await import(`../../src/i18n/locales/${locale}.json`)).default as {
        chat?: Record<string, string>;
      };
      expect(messages.chat?.user_images_expand, `${locale}:chat.user_images_expand`).toContain('{{count}}');
      expect(messages.chat?.user_images_collapse?.trim().length, `${locale}:chat.user_images_collapse`).toBeGreaterThan(0);
    }
  });
});
