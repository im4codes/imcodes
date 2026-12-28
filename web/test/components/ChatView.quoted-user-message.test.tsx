/**
 * @vitest-environment jsdom
 */
import { readStylesheetWithImports } from '../helpers/read-css.js';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { AGENT_DELEGATION_SENDER_MARKER } from '../../../shared/agent-delegation.js';
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '../../../shared/chat-message-origin.js';
import type { TimelineEvent } from '../../src/ws-client.js';

let seq = 0;
function makeUserEvent(payload: Record<string, unknown>, ts = 1_700_000_000_000): TimelineEvent {
  seq += 1;
  return {
    eventId: `evt-q-${seq}`,
    sessionId: 'deck_quote_test',
    ts,
    seq,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type: 'user.message',
    payload,
  } as unknown as TimelineEvent;
}

function makeAssistantEvent(text: string, ts = 1_700_000_001_000): TimelineEvent {
  seq += 1;
  return {
    eventId: `evt-a-${seq}`,
    sessionId: 'deck_quote_test',
    ts,
    seq,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type: 'assistant.text',
    payload: { text, streaming: false },
  } as unknown as TimelineEvent;
}

type IOObserverCallback = (entries: IntersectionObserverEntry[]) => void;
interface MockObserverInstance {
  fire: (entries: Array<Partial<IntersectionObserverEntry>>) => void;
}
const ioInstances: MockObserverInstance[] = [];

class FakeIntersectionObserver {
  private callback: IOObserverCallback;
  private target: Element | null = null;
  constructor(callback: IOObserverCallback) {
    this.callback = callback;
    const self = this;
    ioInstances.push({
      fire: (partialEntries) => {
        const entries = partialEntries.map((e) => ({
          target: self.target,
          isIntersecting: false,
          intersectionRatio: 0,
          intersectionRect: { bottom: 0, top: 0, height: 0, width: 0, left: 0, right: 0 } as DOMRectReadOnly,
          boundingClientRect: { bottom: 0, top: 0, height: 0, width: 0, left: 0, right: 0 } as DOMRectReadOnly,
          rootBounds: { bottom: 500, top: 0, height: 500, width: 500, left: 0, right: 500 } as DOMRectReadOnly,
          time: 0,
          ...e,
        })) as IntersectionObserverEntry[];
        self.callback(entries);
      },
    });
  }
  observe(target: Element): void { this.target = target; }
  unobserve(): void { this.target = null; }
  disconnect(): void { this.target = null; }
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

describe('ChatView — collapsed quoted user messages', () => {
  beforeEach(() => {
    ioInstances.length = 0;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('collapses leading quote by default while keeping the actual reply visible and unfolded', () => {
    const thirtyLineQuote = Array.from({ length: 30 }, (_, i) => `> quoted line ${i + 1}`).join('\n');
    const text = `${thirtyLineQuote}\n\nHere is my actual 1-line reply`;
    const { container } = render(
      <ChatView events={[makeUserEvent({ text })]} loading={false} hasOlderHistory={false} sessionId="deck_quote_test" />,
    );

    const bubble = container.querySelector('.chat-user.chat-user-origin-user') as HTMLElement;
    expect(bubble).toBeTruthy();

    const toggle = bubble.querySelector('.chat-user-quote-toggle') as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('data-copy-ignore')).toBe('true');
    expect(toggle.querySelector('.chat-user-quote-label')?.textContent).toBe('chat.quoted_message');
    expect(toggle.querySelector('.chat-user-quote-preview')?.textContent).toBe('quoted line 1');

    // Quote body is collapsed by default
    expect(bubble.querySelector('.chat-user-quote-body')).toBeNull();

    // Actual reply is immediately visible and NOT folded by the 30-line quote
    const fold = bubble.querySelector('.chat-user-message-fold');
    const foldContent = bubble.querySelector('.chat-user-message-fold-content');
    expect(fold?.classList.contains('is-foldable')).toBe(false);
    expect(foldContent?.textContent).toBe('Here is my actual 1-line reply');
    expect(bubble.querySelector('.chat-user-message-fold-toggle')).toBeNull();
  });

  it('expands and collapses full quoted content on click, supporting rich CloudDoc/URL links', () => {
    const onCloudDocClick = vi.fn();
    const text = '> Check [CloudDoc: Plan.md | id=cdoc_123] and https://example.com/docs\n> Second quote line\n\nLooks good!';
    const { container } = render(
      <ChatView
        events={[makeUserEvent({ text })]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_quote_test"
        onCloudDocClick={onCloudDocClick}
      />,
    );

    const toggle = container.querySelector('.chat-user-quote-toggle') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const quoteBody = container.querySelector('.chat-user-quote-body') as HTMLElement;
    expect(quoteBody).toBeTruthy();
    expect(quoteBody.querySelectorAll('.chat-user-quote-block')).toHaveLength(1);
    expect(quoteBody.textContent).toContain('Second quote line');
    const cloudDocEl = quoteBody.querySelector('[data-testid="chat-cloud-doc-link"]') as HTMLElement;
    expect(cloudDocEl).toBeTruthy();
    fireEvent.click(cloudDocEl);
    expect(onCloudDocClick).toHaveBeenCalledWith('cdoc_123');
    expect(quoteBody.querySelector('.chat-external-link')).toBeTruthy();

    // Collapse again
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.chat-user-quote-body')).toBeNull();
  });

  it('displays quote count and multiple blockquotes when multiple quotes are present', () => {
    const text = '> first block\n\n> second block\n> detail\n\nMy response';
    const { container } = render(
      <ChatView events={[makeUserEvent({ text })]} loading={false} hasOlderHistory={false} sessionId="deck_quote_test" />,
    );

    const toggle = container.querySelector('.chat-user-quote-toggle') as HTMLButtonElement;
    expect(toggle.querySelector('.chat-user-quote-label')?.textContent).toBe('chat.quoted_messages_count:2');
    expect(toggle.querySelector('.chat-user-quote-preview')?.textContent).toBe('first block');

    fireEvent.click(toggle);
    const blocks = container.querySelectorAll('.chat-user-quote-block');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.textContent).toContain('first block');
    expect(blocks[1]?.textContent).toContain('second block');
  });

  it('allows long actual reply after short quote to still fold independently at 10 lines', () => {
    const longReply = Array.from({ length: 14 }, (_, i) => `reply line ${i + 1}`).join('\n');
    const text = `> short quote\n\n${longReply}`;
    const { container } = render(
      <ChatView events={[makeUserEvent({ text })]} loading={false} hasOlderHistory={false} sessionId="deck_quote_test" />,
    );

    expect(container.querySelector('.chat-user-quote-toggle')).toBeTruthy();
    const fold = container.querySelector('.chat-user-message-fold');
    expect(fold?.classList.contains('is-foldable')).toBe(true);
    expect(fold?.classList.contains('is-folded')).toBe(true);
    expect(container.querySelector('.chat-user-message-fold-toggle')).toBeTruthy();
  });

  it('does not collapse quote-only messages, agent messages, or system messages', () => {
    const quoteOnly = '> standalone quoted message';
    const agentText = `${AGENT_DELEGATION_SENDER_MARKER}\nMessage from IM.codes session: deck_sub_ag2 (label: Ag2)\n\n> agent quote\n\nagent body`;
    const systemText = '> system quote\n\nsystem body';
    const { container } = render(
      <ChatView
        events={[
          makeUserEvent({ text: quoteOnly }),
          makeUserEvent({ text: agentText }),
          makeUserEvent({ text: systemText, [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM }),
        ]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_quote_test"
      />,
    );

    expect(container.querySelectorAll('.chat-user-quote-card')).toHaveLength(0);
    const humanBubble = container.querySelector('.chat-user.chat-user-origin-user');
    expect(humanBubble?.textContent).toContain('standalone quoted message');
  });

  it('supports image attachments alongside collapsed quotes and visible reply', () => {
    const ws = {
      fsReadFile: vi.fn(() => 'read-image-preview'),
      onMessage: vi.fn(() => () => undefined),
    };
    const onPreviewFile = vi.fn();
    const text = '#1:(/Users/dev/shot.png) > quoted context\n\nLook at this screenshot';
    const { container } = render(
      <ChatView
        events={[makeUserEvent({ text })]}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_quote_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={onPreviewFile}
      />,
    );

    expect(container.querySelector('.chat-user-quote-card')).toBeTruthy();
    expect(container.querySelector('.chat-user-media-pane .chat-local-image-preview')).toBeTruthy();
    expect(container.querySelector('.chat-user-text-pane')?.textContent?.trim()).toBe('Look at this screenshot');
  });

  it('omits quote-toggle chrome when copying via domNodeToPlainText while preserving expanded blockquotes', () => {
    const text = '> quoted line\n\nactual reply';
    const { container } = render(
      <ChatView events={[makeUserEvent({ text })]} loading={false} hasOlderHistory={false} sessionId="deck_quote_test" />,
    );

    const bubble = container.querySelector('.chat-user.chat-user-origin-user') as HTMLElement;
    expect(domNodeToPlainText(bubble)).toBe('actual reply');

    fireEvent.click(bubble.querySelector('.chat-user-quote-toggle') as HTMLButtonElement);
    expect(domNodeToPlainText(bubble)).toBe('> quoted line\n\nactual reply');
  });

  it('surfaces the actual reply instead of `> ...` in the sticky Last sent pinned preview', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver as unknown as typeof IntersectionObserver);
    const events = [
      makeUserEvent({ text: '> very long quoted text from assistant\n> second quoted line\n\nreal user question' }, 1000),
      makeAssistantEvent('Sure, checking now.', 2000),
    ];
    const { container } = render(
      <ChatView events={events} loading={false} hasOlderHistory={false} sessionId="deck_quote_test" />,
    );

    await waitFor(() => expect(ioInstances.length).toBeGreaterThan(0));
    act(() => {
      ioInstances[ioInstances.length - 1]!.fire([{
        isIntersecting: false,
        boundingClientRect: { bottom: -10, top: -30, height: 20, width: 100, left: 0, right: 100 } as DOMRectReadOnly,
        rootBounds: { top: 0, bottom: 500, height: 500, width: 500, left: 0, right: 500 } as DOMRectReadOnly,
      }]);
    });

    const bannerText = container.querySelector('.chat-pinned-last-sent-text')?.textContent;
    expect(bannerText).toBe('real user question');
  });

  it('keeps quote-only messages with literal \\n and \\r\\n uncollapsed in both bubble and pinned preview', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver as unknown as typeof IntersectionObserver);
    const quoteOnlyEscaped = String.raw`> only quoted \n middle \r\n tail`;
    const events = [
      makeUserEvent({ text: quoteOnlyEscaped }, 1000),
      makeAssistantEvent('Ack.', 2000),
    ];
    const { container } = render(
      <ChatView events={events} loading={false} hasOlderHistory={false} sessionId="deck_quote_test" />,
    );

    expect(container.querySelector('.chat-user-quote-card')).toBeNull();
    const foldContent = container.querySelector('.chat-user-message-fold-content');
    expect(foldContent?.textContent).toBe('> only quoted \n middle \n tail');

    await waitFor(() => expect(ioInstances.length).toBeGreaterThan(0));
    act(() => {
      ioInstances[ioInstances.length - 1]!.fire([{
        isIntersecting: false,
        boundingClientRect: { bottom: -10, top: -30, height: 20, width: 100, left: 0, right: 100 } as DOMRectReadOnly,
        rootBounds: { top: 0, bottom: 500, height: 500, width: 500, left: 0, right: 500 } as DOMRectReadOnly,
      }]);
    });
    expect(container.querySelector('.chat-pinned-last-sent-text')?.textContent).toBe('> only quoted middle tail');
  });

  it('keeps literal \\n and \\r\\n inside collapsed quotes without leaking quote tails into the reply body', () => {
    const text = `${String.raw`> quoted \n tail \r\n end`}\n\nmy actual reply`;
    const { container } = render(
      <ChatView events={[makeUserEvent({ text })]} loading={false} hasOlderHistory={false} sessionId="deck_quote_test" />,
    );

    const toggle = container.querySelector('.chat-user-quote-toggle') as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    expect(container.querySelector('.chat-user-message-fold-content')?.textContent).toBe('my actual reply');

    fireEvent.click(toggle);
    const quoteBlock = container.querySelector('.chat-user-quote-block');
    expect(quoteBlock?.textContent).toBe('quoted \n tail \n end');
  });

  it('surfaces the actual reply in the sticky pinned preview even when leading #N:(path) prefixes exceed 180 chars', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver as unknown as typeof IntersectionObserver);
    const ws = {
      fsReadFile: vi.fn(() => 'read-image-preview'),
      onMessage: vi.fn(() => () => undefined),
    };
    const longPath1 = `/Users/example/${'a'.repeat(90)}/one.png`;
    const longPath2 = `/Users/example/${'b'.repeat(90)}/two.png`;
    const text = `#1:(${longPath1}) #2:(${longPath2}) > normal quote\n\nmy reply`;
    const events = [
      makeUserEvent({ text }, 1000),
      makeAssistantEvent('Got it.', 2000),
    ];
    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_quote_test"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={vi.fn()}
      />,
    );

    // Bubble keeps hoisted image previews + collapsed quote + actual reply
    expect(container.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);
    expect(container.querySelector('.chat-user-quote-card')).toBeTruthy();
    expect(container.querySelector('.chat-user-text-pane')?.textContent?.trim()).toBe('my reply');

    await waitFor(() => expect(ioInstances.length).toBeGreaterThan(0));
    act(() => {
      ioInstances[ioInstances.length - 1]!.fire([{
        isIntersecting: false,
        boundingClientRect: { bottom: -10, top: -30, height: 20, width: 100, left: 0, right: 100 } as DOMRectReadOnly,
        rootBounds: { top: 0, bottom: 500, height: 500, width: 500, left: 0, right: 500 } as DOMRectReadOnly,
      }]);
    });

    const bannerText = container.querySelector('.chat-pinned-last-sent-text')?.textContent;
    expect(bannerText).toBe('my reply');
  });

  it('keeps quote card styles overflow-safe, copy-ignored, and defines translations in all 7 locales', async () => {
    const cssPath = join(__dirname, '..', '..', 'src', 'styles.css');
    const css = readStylesheetWithImports(cssPath);
    expect(css).toMatch(/\.chat-user-quote-card\s*\{[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;/);
    expect(css).toMatch(/\.chat-user-quote-preview\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/);
    expect(css).toMatch(/\.chat-user-quote-toggle[\s\S]*?user-select:\s*none;/);

    for (const locale of SUPPORTED_LOCALES) {
      const messages = (await import(`../../src/i18n/locales/${locale}.json`)).default as {
        chat?: Record<string, string>;
      };
      expect(messages.chat?.quoted_message?.trim().length, `${locale}:chat.quoted_message`).toBeGreaterThan(0);
      expect(messages.chat?.quoted_messages_count, `${locale}:chat.quoted_messages_count`).toContain('{{count}}');
    }
  });
});
