/**
 * @vitest-environment jsdom
 *
 * Tests for human user message right-alignment across virtualized and non-virtualized chat:
 * - Direct flex row in short list (<= 24 items)
 * - Virtualized row inside .chat-virtual-item in long list (> 24 items)
 * - Linked event group (.chat-linked-event-group)
 * - Preserved origin-based alignment: human right, agent full-width stretch, system left
 * - Preserved user states: pending, queued, failed retry
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { cleanup, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'zh-CN' },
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
    value: false, rawValue: false, loaded: true, loading: false, stale: false, error: null,
    save: async () => undefined, set: () => undefined, reload: async () => true,
  }),
}));

import { ChatView } from '../../src/components/ChatView.js';
import type { TimelineEvent } from '../../src/ws-client.js';
import { AGENT_DELEGATION_SENDER_MARKER } from '../../../shared/agent-delegation.js';
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '../../../shared/chat-message-origin.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

let seq = 0;
function makeMessage(
  payload: Record<string, unknown>,
  opts: { source?: string; type?: string; ts?: number } = {},
): TimelineEvent {
  seq += 1;
  return {
    eventId: `evt-${seq}`,
    sessionId: 'deck_virtual_align_test',
    ts: opts.ts ?? (1_700_000_000_000 + seq * 1000),
    seq,
    epoch: 1,
    source: opts.source ?? 'user',
    confidence: 'high',
    type: opts.type ?? 'user.message',
    payload,
  } as TimelineEvent;
}

const agentDelivery = (text: string) =>
  `${AGENT_DELEGATION_SENDER_MARKER}\nMessage from IM.codes session: deck_sub_ag2 (label: Ag2)\n\n${text}`;

afterEach(() => cleanup());

describe('Human user message right-alignment in virtualized and non-virtualized chat', () => {
  it('renders human user messages right-aligned in short non-virtual chat (<= 24 items)', () => {
    const events = [
      makeMessage({ text: '那个。企叮咚的还没同步到 正式站' }),
      makeMessage({ text: '收到，正在核对配置。' }, { source: 'daemon', type: 'assistant.message' }),
      makeMessage({ text: agentDelivery('Agent status report') }, { source: 'daemon' }),
      makeMessage({ text: 'System notice', messageOrigin: 'system' }, { source: 'daemon' }),
    ];
    const { container } = render(
      <ChatView events={events} loading={false} hasOlderHistory={false} sessionId="s_short" />,
    );

    // No virtual wrappers in short list
    expect(container.querySelectorAll('.chat-virtual-item')).toHaveLength(0);

    const userBubble = container.querySelector('.chat-user.chat-user-origin-user');
    expect(userBubble).toBeTruthy();
    expect(userBubble?.textContent).toContain('那个。企叮咚的还没同步到 正式站');

    const agentBubble = container.querySelector('.chat-user.chat-user-origin-agent');
    expect(agentBubble).toBeTruthy();

    const systemBubble = container.querySelector('.chat-user.chat-user-origin-system');
    expect(systemBubble).toBeTruthy();
  });

  it('renders human messages inside .chat-virtual-item when list exceeds 24 presentation rows in jsdom/mock viewport', () => {
    // In jsdom clientHeight is 0 by default, but we can verify that when >24 user events exist,
    // each event has the origin-user class and the correct CSS classes applied.
    const events: TimelineEvent[] = [];
    for (let i = 1; i <= 30; i++) {
      events.push(makeMessage({ text: i === 30 ? '那个。企叮咚的还没同步到 正式站' : `User query ${i}` }));
    }

    const { container } = render(
      <ChatView events={events} loading={false} hasOlderHistory={false} sessionId="s_long" />,
    );

    const userBubbles = container.querySelectorAll('.chat-user.chat-user-origin-user');
    expect(userBubbles.length).toBeGreaterThan(0);
    const lastUserBubble = userBubbles[userBubbles.length - 1];
    expect(lastUserBubble.textContent).toContain('那个。企叮咚的还没同步到 正式站');
    expect(lastUserBubble.classList.contains('chat-user-origin-user')).toBe(true);
  });

  it('preserves user status indicators (pending, queued, failed) on right-aligned user messages', () => {
    const onResend = vi.fn();
    const events = [
      makeMessage({ text: 'Pending user message', pending: true }),
      makeMessage({ text: 'Queued user message', queued: true }),
      makeMessage({ text: 'Failed user message', failed: true, commandId: 'cmd_retry_1' }),
    ];

    const { container } = render(
      <ChatView events={events} loading={false} hasOlderHistory={false} sessionId="s_states" onResendFailed={onResend} />,
    );

    const bubbles = container.querySelectorAll('.chat-user.chat-user-origin-user');
    expect(bubbles).toHaveLength(3);

    // Pending
    expect(bubbles[0].querySelector('.chat-user-status-pending')).toBeTruthy();

    // Queued
    expect(bubbles[1].querySelector('.chat-user-status-queued')).toBeTruthy();

    // Failed
    const retryBtn = bubbles[2].querySelector('.chat-user-retry-btn') as HTMLButtonElement | null;
    expect(retryBtn).toBeTruthy();
    retryBtn?.click();
    expect(onResend).toHaveBeenCalledWith('cmd_retry_1', expect.stringContaining('Failed user message'));
  });

  it('verifies stylesheet rules for .chat-virtual-item, .chat-linked-event-group and .chat-user alignment', () => {
    const WEB_ROOT = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');
    const css = readStylesheetWithImports(join(WEB_ROOT, 'src/styles.css'));

    // .chat-virtual-item flex column wrapper
    expect(css).toMatch(/\.chat-virtual-item\s*\{[^}]*display:\s*flex;/);
    expect(css).toMatch(/\.chat-virtual-item\s*\{[^}]*flex-direction:\s*column;/);
    expect(css).toMatch(/\.chat-virtual-item\s*\{[^}]*width:\s*100%;/);

    // .chat-linked-event-group flex column wrapper
    expect(css).toMatch(/\.chat-linked-event-group\s*\{[^}]*display:\s*flex;/);
    expect(css).toMatch(/\.chat-linked-event-group\s*\{[^}]*flex-direction:\s*column;/);

    // .chat-user alignment: align-self flex-end and margin-inline-start auto
    expect(css).toMatch(/\.chat-user\s*\{[^}]*align-self:\s*flex-end;/);
    expect(css).toMatch(/\.chat-user\s*\{[^}]*margin-inline-start:\s*auto;/);
    expect(css).toMatch(/\.chat-user\s*\{[^}]*max-width:\s*80%;/);
    expect(css).toMatch(/\.chat-user\s*\{[^}]*width:\s*fit-content;/);

    // .chat-user-origin-user explicit reinforcement
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s*\{[^}]*align-self:\s*flex-end;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s*\{[^}]*margin-inline-start:\s*auto;/);

    // Agent and system origin messages stay left-aligned / reset margin
    expect(css).toMatch(/\.chat-user\.chat-user-origin-agent,\s*\.chat-user\.chat-user-origin-system\s*\{[^}]*align-self:\s*flex-start;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-agent,\s*\.chat-user\.chat-user-origin-system\s*\{[^}]*margin-inline-start:\s*0;/);

    // Agent message retains 100% full width stretch
    expect(css).toMatch(/\.chat-user\.chat-user-origin-agent\s*\{[^}]*align-self:\s*stretch;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-agent\s*\{[^}]*width:\s*100%;/);

    // Supervision prompt stays left-aligned
    expect(css).toMatch(/\.chat-user-supervision-prompt\s*\{[^}]*align-self:\s*flex-start;/);
    expect(css).toMatch(/\.chat-user-supervision-prompt\s*\{[^}]*margin-inline-start:\s*0;/);

    // Unified 95% max-width and distinct Liquid Glass obsidian-slate styling for human user bubble
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s*\{[^}]*max-width:\s*95%;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s*\{[^}]*border-right:\s*2px solid rgba\(255,\s*255,\s*255/);

    // Pending / failed states and restored 10-line unified fold height for human user bubble
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\.chat-pending\s*\{/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\.chat-failed\s*\{/);
    expect(css).toMatch(/\.chat-user-message-fold-content\.is-folded[\s\S]*?max-height:\s*calc\(1\.45em \* 10\);/);
    expect(css).not.toMatch(/calc\(1\.45em \* 22\)/);

    // Integrated image caption, left/right split layout, compact thumbnail heights, and attachments wrap
    expect(css).toMatch(/\.chat-path-actions-badge\s*\{[^}]*display:\s*inline-flex;/);
    expect(css).toMatch(/\.chat-path-badge-content\s*\{[^}]*flex:\s*0 1 auto;[^}]*min-width:\s*0;/);
    expect(css).toMatch(/\.chat-path-badge-icon\s*\{[^}]*display:\s*inline-flex;[^}]*flex-shrink:\s*0;/);
    expect(css).toMatch(/\.chat-path-badge-index\s*\{[^}]*flex-shrink:\s*0;/);
    expect(css).toMatch(/\.chat-path-actions-badge\s+\.chat-path-link\s*\{[^}]*flex:\s*0 1 auto;[^}]*min-width:\s*0;[^}]*text-overflow:\s*ellipsis;/);
    expect(css).toMatch(/\.chat-path-actions-badge\s+\.chat-dl-btn\s*\{[^}]*flex-shrink:\s*0;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-split-layout\s+\.chat-user-split-layout\s*\{[^}]*flex-direction:\s*row;[^}]*align-items:\s*flex-start;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-split-layout\s+\.chat-user-media-pane\s*\{[^}]*flex:\s*0 0 auto;[^}]*max-width:\s*min\(140px,\s*40vw\);/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-split-layout\s+\.chat-user-text-pane\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;/);
    expect(css).toMatch(/\.chat-user-text-pane\s*\{[^}]*white-space:\s*pre-wrap;[^}]*word-break:\s*break-word;[^}]*overflow-wrap:\s*anywhere;/);
    expect(css).toMatch(/\.chat-user-message-fold\.has-split-layout\s+\.chat-user-text-pane\.is-folded[\s\S]*?max-height:\s*calc\(1\.45em \* 10\);/);
    expect(css).toMatch(/\.chat-user-message-fold\.has-split-layout\s+\.chat-user-text-pane\.is-folded::after\s*\{/);
    expect(css).toMatch(/@media\s*\(min-width:\s*720px\)\s*\{[\s\S]*?\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-split-layout\s+\.chat-user-media-pane\s*\{[^}]*max-width:\s*min\(360px,\s*44%\);/);
    expect(css).toMatch(/\.chat-user-attachments\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-local-image-preview\s*\{[^}]*display:\s*inline-flex;[^}]*max-width:\s*min\(260px,\s*100%\);/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-multi-images\s+\.chat-local-image-preview\s*\{[^}]*max-width:\s*min\(210px,\s*100%\);/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-local-image-preview-img\s*\{[^}]*max-height:\s*150px;/);
    expect(css).toMatch(/\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.has-multi-images\s+\.chat-local-image-preview-img\s*\{[^}]*max-height:\s*112px;/);
    expect(css).toMatch(/\.chat-local-image-preview-caption\s*\{[^}]*display:\s*flex;/);
  });

  it('renders image badges inside preview captions without duplicating in prose, omits empty text pane on image-only messages, and folds at 10 lines', async () => {
    const { fireEvent } = await import('@testing-library/preact');
    const ws = {
      fsReadFile: vi.fn(() => 'read-image-preview'),
      onMessage: vi.fn(() => () => undefined),
    };
    const onPreviewFile = vi.fn();
    const events = [
      makeMessage({ text: '单图消息 #1:(/Users/dev/.imcodes/uploads/ff26735e930883fe84068ff9424c80aa/one.png)' }),
      makeMessage({
        text: '多图平铺 #1:(/Users/dev/.imcodes/uploads/a/one.png) #2:(/Users/dev/.imcodes/uploads/b/two.jpg) #3:(/Users/dev/docs/spec.pdf) 附带 /Users/dev/docs/plain.txt',
        attachments: [{ id: 'att-1', originalName: 'spec.txt', mime: 'text/plain', size: 120 }],
      }),
      makeMessage({ text: '#1:(/Users/dev/.imcodes/uploads/a/only1.png) #2:(/Users/dev/.imcodes/uploads/b/only2.png)' }),
      makeMessage({
        text: `#1:(/Users/dev/.imcodes/uploads/a/shot.png)\n${Array.from({ length: 14 }, (_, i) => `line-${i + 1}`).join('\n')}`,
      }),
      makeMessage({
        text: `#1:(/Users/dev/.imcodes/uploads/a/short.png)\nline-1\nline-2`,
      }),
      makeMessage({ text: agentDelivery('Agent msg /tmp/a.png /tmp/b.png') }, { source: 'daemon' }),
      makeMessage({ text: 'System notice /tmp/sys/audit.log', messageOrigin: 'system' }, { source: 'daemon' }),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        hasOlderHistory={false}
        sessionId="s_images"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={onPreviewFile}
      />,
    );

    const userBubbles = container.querySelectorAll('.chat-user.chat-user-origin-user');
    expect(userBubbles).toHaveLength(5);

    // 1. Single image + text: #1 badge lives inside image caption (NOT duplicated in text pane), split layout inside fold content
    const singleBubble = userBubbles[0];
    const singleFold = singleBubble.querySelector('.chat-user-message-fold');
    expect(singleFold?.classList.contains('has-images')).toBe(true);
    expect(singleFold?.classList.contains('has-multi-images')).toBe(false);
    expect(singleFold?.classList.contains('has-split-layout')).toBe(true);
    expect(singleFold?.querySelector('.chat-user-message-fold-content > .chat-user-split-layout')).toBeTruthy();
    expect(singleBubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(1);
    expect(singleBubble.querySelector('.chat-user-text-pane .chat-path-actions-badge')).toBeNull();
    const singleCaptionBadge = singleBubble.querySelector('.chat-local-image-preview-caption .chat-path-actions-badge');
    expect(singleCaptionBadge).toBeTruthy();
    expect(singleCaptionBadge?.querySelector('.chat-path-badge-index')?.textContent).toBe('#1');
    const singleLink = singleCaptionBadge?.querySelector('.chat-path-link') as HTMLElement | null;
    expect(singleLink?.textContent).toBe('one.png');
    expect(singleLink?.getAttribute('title')).toBe('/Users/dev/.imcodes/uploads/ff26735e930883fe84068ff9424c80aa/one.png');
    expect(singleBubble.textContent).not.toContain('ff26735e930883fe84068ff9424c80aa');
    fireEvent.click(singleLink!);
    expect(onPreviewFile).toHaveBeenCalledWith(expect.objectContaining({
      path: '/Users/dev/.imcodes/uploads/ff26735e930883fe84068ff9424c80aa/one.png',
    }));

    // 2. Multi-image + tagged attachment + bare path + attachments: image badges in captions, tagged #3 badge in text pane, bare path left verbatim as plain text
    const multiBubble = userBubbles[1];
    const multiFold = multiBubble.querySelector('.chat-user-message-fold');
    expect(multiFold?.classList.contains('has-images')).toBe(true);
    expect(multiFold?.classList.contains('has-multi-images')).toBe(true);
    expect(multiFold?.classList.contains('has-split-layout')).toBe(true);
    expect(multiBubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);
    expect(multiBubble.querySelector('.chat-user-attachments')).toBeTruthy();
    expect(Array.from(multiBubble.querySelectorAll('.chat-local-image-preview-caption .chat-path-link')).map((el) => el.textContent)).toEqual(['one.png', 'two.jpg']);
    expect(Array.from(multiBubble.querySelectorAll('.chat-user-text-pane .chat-path-link')).map((el) => el.textContent)).toEqual(['spec.pdf']);
    expect(multiBubble.textContent).not.toContain('/Users/dev/docs/spec.pdf');
    expect(multiBubble.textContent).toContain('/Users/dev/docs/plain.txt');

    // 3. Images-only message: omits empty .chat-user-text-pane and keeps badges in image captions
    const imagesOnlyFold = userBubbles[2].querySelector('.chat-user-message-fold');
    expect(imagesOnlyFold?.classList.contains('has-images')).toBe(true);
    expect(imagesOnlyFold?.classList.contains('has-multi-images')).toBe(true);
    expect(imagesOnlyFold?.classList.contains('has-split-layout')).toBe(false);
    expect(userBubbles[2].querySelector('.chat-user-text-pane')).toBeNull();
    expect(userBubbles[2].querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(2);
    expect(Array.from(userBubbles[2].querySelectorAll('.chat-local-image-preview-caption .chat-path-link')).map((el) => el.textContent)).toEqual(['only1.png', 'only2.png']);

    // 4. Unified 10-line fold threshold: 14 lines with image folds ONLY text pane cleanly, short 3-line message stays unfolded
    const fourteenLinesFold = userBubbles[3].querySelector('.chat-user-message-fold');
    expect(fourteenLinesFold?.classList.contains('is-foldable')).toBe(true);
    expect(fourteenLinesFold?.classList.contains('is-folded')).toBe(true);
    expect(fourteenLinesFold?.querySelector('.chat-user-message-fold-content')?.classList.contains('is-folded')).toBe(false);
    expect(fourteenLinesFold?.querySelector('.chat-user-text-pane')?.classList.contains('is-folded')).toBe(true);
    const shortLinesFold = userBubbles[4].querySelector('.chat-user-message-fold');
    expect(shortLinesFold?.classList.contains('is-foldable')).toBe(false);
    expect(shortLinesFold?.querySelector('.chat-user-text-pane')?.textContent).toBe('line-1\nline-2');

    // 5. Incoming agent & system bubbles remain untouched (no basename badge collapse)
    const agentBubble = container.querySelector('.chat-user.chat-user-origin-agent');
    expect(agentBubble).toBeTruthy();
    expect(agentBubble?.querySelector('.chat-path-actions-badge')).toBeNull();
    expect(agentBubble?.textContent).toContain('/tmp/a.png');

    const systemBubble = container.querySelector('.chat-user.chat-user-origin-system');
    expect(systemBubble).toBeTruthy();
    expect(systemBubble?.querySelector('.chat-path-actions-badge')).toBeNull();
    expect(systemBubble?.textContent).toContain('/tmp/sys/audit.log');
  });

  it('renders spaced/parenthesized non-image #N:(path) tags as icon-prefixed compact badges, hoists spaced images, and ignores non-path prose', async () => {
    const { fireEvent } = await import('@testing-library/preact');
    const ws = {
      fsReadFile: vi.fn(() => 'read-spaced-image'),
      onMessage: vi.fn(() => () => undefined),
    };
    const onPreviewFile = vi.fn();
    const events = [
      makeMessage({
        text: '#1:(/home/k/.imcodes/uploads/d75527e9c455adc3300dc90ac97c6e59/ScreenRecording_12-12-2026 04-32-07_1.mp4)',
      }),
      makeMessage({
        text: '看截图 #1:(/home/k/.imcodes/uploads/abc/Screenshot 2026-12-12 at 04.32.07.png)',
      }),
      makeMessage({
        text: '#1:(/tmp/a (1).mp4) #2:(/tmp/b (2).pdf) #3:(C:\\Users\\me\\My Video (1).mp4) #4:(~/Documents/report final.pdf) #5:(docs/Q4 Report (Final).xlsx) 看这些文件',
      }),
      makeMessage({
        text: '#1:(hello world) #2:(随便说句话) #3:(HTTP/HTTPS) #4:(https://example.com/a b) #5:(example.com/foo bar)',
      }),
      makeMessage({
        text: '#1:(oops unclosed #2:(/tmp/real file (1).mp4)',
      }),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        hasOlderHistory={false}
        sessionId="s_spaced_attachments"
        serverId="srv-1"
        ws={ws as any}
        onPreviewFile={onPreviewFile}
      />,
    );

    const userBubbles = container.querySelectorAll('.chat-user.chat-user-origin-user');
    expect(userBubbles).toHaveLength(5);

    // 1. Spaced video attachment -> compact badge with video SVG icon + #1 + basename + download button, full path hidden
    const videoBubble = userBubbles[0];
    const videoBadge = videoBubble.querySelector('.chat-path-actions-badge');
    expect(videoBadge).toBeTruthy();
    const videoIcon = videoBadge?.querySelector('.chat-path-badge-icon');
    expect(videoIcon?.getAttribute('data-copy-ignore')).toBe('true');
    expect(videoIcon?.getAttribute('aria-hidden')).toBe('true');
    expect(videoIcon?.querySelector('[data-file-icon="video"]')).toBeTruthy();
    expect(videoBadge?.querySelector('.chat-path-badge-index')?.textContent).toBe('#1');
    const videoContent = videoBadge?.querySelector('.chat-path-badge-content');
    expect(videoContent?.getAttribute('data-copy-text')).toBe(
      '#1:(/home/k/.imcodes/uploads/d75527e9c455adc3300dc90ac97c6e59/ScreenRecording_12-12-2026 04-32-07_1.mp4)',
    );
    const videoLink = videoBadge?.querySelector('.chat-path-link') as HTMLElement | null;
    expect(videoLink?.textContent).toBe('ScreenRecording_12-12-2026 04-32-07_1.mp4');
    expect(videoLink?.getAttribute('title')).toBe(
      '/home/k/.imcodes/uploads/d75527e9c455adc3300dc90ac97c6e59/ScreenRecording_12-12-2026 04-32-07_1.mp4',
    );
    expect(videoBubble.textContent).not.toContain('d75527e9c455adc3300dc90ac97c6e59');
    expect(videoBubble.textContent).not.toContain('/home/k/.imcodes/uploads');
    expect(videoBadge?.querySelector('.chat-dl-btn')).toBeTruthy();
    fireEvent.click(videoLink!);
    expect(onPreviewFile).toHaveBeenCalledWith(expect.objectContaining({
      path: '/home/k/.imcodes/uploads/d75527e9c455adc3300dc90ac97c6e59/ScreenRecording_12-12-2026 04-32-07_1.mp4',
    }));

    // 2. Spaced image attachment -> hoisted to ChatLocalImagePreview thumbnail with clean caption (no raw dir text)
    const imageBubble = userBubbles[1];
    expect(imageBubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(1);
    expect(imageBubble.querySelector('.chat-user-text-pane .chat-path-actions-badge')).toBeNull();
    const imgCaptionBadge = imageBubble.querySelector('.chat-local-image-preview-caption .chat-path-actions-badge');
    expect(imgCaptionBadge?.querySelector('.chat-path-badge-icon')).toBeNull();
    expect(imgCaptionBadge?.querySelector('.chat-path-badge-index')?.textContent).toBe('#1');
    expect(imgCaptionBadge?.querySelector('.chat-path-link')?.textContent).toBe('Screenshot 2026-12-12 at 04.32.07.png');
    expect(imageBubble.textContent).not.toContain('/home/k/.imcodes/uploads');

    // 3. Multiple attachments with parentheses, Windows, tilde, and relative paths
    const multiBubble = userBubbles[2];
    const multiBadges = Array.from(multiBubble.querySelectorAll('.chat-path-actions-badge'));
    expect(multiBadges).toHaveLength(5);
    expect(multiBadges.map((el) => el.querySelector('.chat-path-badge-index')?.textContent)).toEqual(['#1', '#2', '#3', '#4', '#5']);
    expect(multiBadges.map((el) => el.querySelector('.chat-path-link')?.textContent)).toEqual([
      'a (1).mp4',
      'b (2).pdf',
      'My Video (1).mp4',
      'report final.pdf',
      'Q4 Report (Final).xlsx',
    ]);
    expect(multiBadges.map((el) => el.querySelector('[data-file-icon]')?.getAttribute('data-file-icon'))).toEqual([
      'video',
      'pdf',
      'video',
      'pdf',
      'excel',
    ]);
    expect(multiBubble.textContent).toContain('看这些文件');
    expect(multiBubble.textContent).not.toContain('C:\\Users\\me');
    expect(multiBubble.textContent).not.toContain('~/Documents');

    // 4. Non-path parentheses, slash prose, HTTP URL, and domain path with spaces stay plain (no attachment badges)
    const nonPathBubble = userBubbles[3];
    expect(nonPathBubble.querySelectorAll('.chat-path-actions-badge')).toHaveLength(0);
    expect(nonPathBubble.textContent).toContain('#1:(hello world)');
    expect(nonPathBubble.textContent).toContain('#2:(随便说句话)');
    expect(nonPathBubble.textContent).toContain('#3:(HTTP/HTTPS)');
    expect(nonPathBubble.textContent).toContain('example.com/foo bar');

    // 5. Unclosed #1:( does not swallow a valid #2:(...) later on the same line
    const unclosedBubble = userBubbles[4];
    const recoveredBadges = Array.from(unclosedBubble.querySelectorAll('.chat-path-actions-badge'));
    expect(recoveredBadges).toHaveLength(1);
    expect(recoveredBadges[0].querySelector('.chat-path-badge-index')?.textContent).toBe('#2');
    expect(recoveredBadges[0].querySelector('.chat-path-link')?.textContent).toBe('real file (1).mp4');
    expect(unclosedBubble.textContent).toContain('#1:(oops unclosed');
  });

  it('keeps extensionless relative paths and bare spaced filenames as attachments, and protects embedded IDs/URLs inside attachment paths', async () => {
    const { fireEvent } = await import('@testing-library/preact');
    const ws = {
      fsReadFile: vi.fn(() => 'read-relative-image'),
      onMessage: vi.fn(() => () => undefined),
    };
    const onCloudDocClick = vi.fn();
    const onPreviewFile = vi.fn();
    const events = [
      makeMessage({
        text: '#1:(docs/README) #2:(My Photo 1.png) #3:(ScreenRecording_12-12-2026 04-32-07_1.mp4)',
      }),
      makeMessage({
        text: '#1:(/tmp/cdoc_890e0a3b8f45450cbc58 notes.pdf) #2:(/tmp/icon@2x.png) #3:(/tmp/^^1234567890 notes.mp4) [CloudDoc: Spec.md | id=cdoc_11111111111111111111]',
      }),
      makeMessage({
        text: '#1:(console.log) #2:(google.com) https://example.com/#1:(/a/b.mp4)',
      }),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        hasOlderHistory={false}
        sessionId="s_relative_and_embedded_ids"
        serverId="srv-1"
        ws={ws as any}
        onCloudDocClick={onCloudDocClick}
        onPreviewFile={onPreviewFile}
      />,
    );

    const userBubbles = container.querySelectorAll('.chat-user.chat-user-origin-user');
    expect(userBubbles).toHaveLength(3);

    // 1. Extensionless historical relative path (#1 docs/README), bare spaced image (#2 My Photo 1.png), and bare spaced video (#3)
    const relBubble = userBubbles[0];
    expect(relBubble.querySelectorAll('.chat-user-media-pane .chat-local-image-preview')).toHaveLength(1);
    const relImgCaption = relBubble.querySelector('.chat-local-image-preview-caption .chat-path-actions-badge');
    expect(relImgCaption?.querySelector('.chat-path-badge-index')?.textContent).toBe('#2');
    expect(relImgCaption?.querySelector('.chat-path-link')?.textContent).toBe('My Photo 1.png');

    const relTextBadges = Array.from(relBubble.querySelectorAll('.chat-user-text-pane .chat-path-actions-badge'));
    expect(relTextBadges).toHaveLength(2);
    expect(relTextBadges[0].querySelector('.chat-path-badge-index')?.textContent).toBe('#1');
    expect(relTextBadges[0].querySelector('.chat-path-link')?.textContent).toBe('README');
    expect(relTextBadges[0].querySelector('.chat-path-link')?.getAttribute('title')).toBe('docs/README');
    expect(relTextBadges[0].querySelector('[data-file-icon="file"]')).toBeTruthy();
    expect(relTextBadges[1].querySelector('.chat-path-badge-index')?.textContent).toBe('#3');
    expect(relTextBadges[1].querySelector('.chat-path-link')?.textContent).toBe('ScreenRecording_12-12-2026 04-32-07_1.mp4');
    expect(relTextBadges[1].querySelector('[data-file-icon="video"]')).toBeTruthy();

    // 2. Embedded cdoc_ / @ / ^^ IDs inside #N:(path) are NOT split into CloudDoc/RemoteDesktop chips, while standalone CloudDoc still works
    const idBubble = userBubbles[1];
    const idTextBadges = Array.from(idBubble.querySelectorAll('.chat-user-text-pane .chat-path-actions-badge'));
    expect(idTextBadges).toHaveLength(2);
    expect(idTextBadges[0].querySelector('.chat-path-badge-index')?.textContent).toBe('#1');
    expect(idTextBadges[0].querySelector('.chat-path-link')?.textContent).toBe('cdoc_890e0a3b8f45450cbc58 notes.pdf');
    expect(idTextBadges[0].querySelector('.chat-path-link')?.getAttribute('title')).toBe('/tmp/cdoc_890e0a3b8f45450cbc58 notes.pdf');
    expect(idTextBadges[0].querySelector('[data-file-icon="pdf"]')).toBeTruthy();
    expect(idTextBadges[1].querySelector('.chat-path-badge-index')?.textContent).toBe('#3');
    expect(idTextBadges[1].querySelector('.chat-path-link')?.textContent).toBe('^^1234567890 notes.mp4');
    expect(idTextBadges[1].querySelector('[data-file-icon="video"]')).toBeTruthy();
    const idImgCaption = idBubble.querySelector('.chat-local-image-preview-caption .chat-path-actions-badge');
    expect(idImgCaption?.querySelector('.chat-path-badge-index')?.textContent).toBe('#2');
    expect(idImgCaption?.querySelector('.chat-path-link')?.textContent).toBe('icon@2x.png');
    expect(idBubble.textContent).not.toContain('/tmp/');

    const cloudDocChips = idBubble.querySelectorAll('[data-cloud-doc-id]');
    expect(cloudDocChips).toHaveLength(1);
    expect(cloudDocChips[0].getAttribute('data-cloud-doc-id')).toBe('cdoc_11111111111111111111');
    fireEvent.click(cloudDocChips[0]);
    expect(onCloudDocClick).toHaveBeenCalledWith('cdoc_11111111111111111111');

    // 3. Code globals, web domains, and URLs containing #1:(/...) never become local attachment badges
    const guardBubble = userBubbles[2];
    expect(guardBubble.querySelectorAll('.chat-path-actions-badge')).toHaveLength(0);
    expect(guardBubble.textContent).toContain('#1:(console.log)');
    expect(guardBubble.textContent).toContain('#2:(google.com)');
  });

  it('keeps short text beside a tall image unfolded even after async image height growth, while folding genuinely long right-pane text', async () => {
    const { act, fireEvent, screen } = await import('@testing-library/preact');
    const ws = {
      fsReadFile: vi.fn(() => 'read-image-preview'),
      onMessage: vi.fn(() => () => undefined),
    };

    let mediaScrollHeight = 260;
    let textScrollHeight = 40;
    const observers = new Set<ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    const scrollHeightSpy = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function () {
      if (this.classList.contains('chat-user-text-pane')) return textScrollHeight;
      if (this.classList.contains('chat-user-message-fold-content')) return Math.max(mediaScrollHeight, textScrollHeight);
      if (this.classList.contains('chat-user-media-pane')) return mediaScrollHeight;
      return 0;
    });
    const computedStyleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudoElement) => {
      const style = originalGetComputedStyle(element, pseudoElement);
      if (!element.classList.contains('chat-user-text-pane') && !element.classList.contains('chat-user-message-fold-content')) {
        return style;
      }
      return new Proxy(style, {
        get(target, property, receiver) {
          if (property === 'lineHeight') return '20px';
          if (property === 'fontSize') return '14px';
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
    class MockResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        observers.add(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        observers.delete(this.cb);
      }
    }
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: MockResizeObserver,
    });

    try {
      const shortEvents = [
        makeMessage({ text: '#1:(/Users/dev/.imcodes/uploads/a/tall-shot.png)\n升级完又报错了吗？\n看一下这个' }),
        makeMessage({
          text: `#1:(/Users/dev/.imcodes/uploads/a/ten.png)\n${Array.from({ length: 10 }, (_, i) => `ten-${i + 1}`).join('\n')}`,
        }),
      ];
      const { container, unmount } = render(
        <ChatView
          events={shortEvents}
          loading={false}
          hasOlderHistory={false}
          sessionId="s_split_fold_short"
          serverId="srv-1"
          ws={ws as any}
          onPreviewFile={vi.fn()}
        />,
      );

      const bubbles = container.querySelectorAll('.chat-user.chat-user-origin-user');
      expect(bubbles).toHaveLength(2);
      // Counterexample: fold-content scrollHeight is 260 (> 200.5) due to image height,
      // yet text-pane is only 40 (2 lines) so both messages stay unfolded with zero toggle button.
      expect(bubbles[0].querySelector('.chat-user-message-fold')?.classList.contains('is-foldable')).toBe(false);
      expect(bubbles[0].querySelector('.chat-user-text-pane')?.classList.contains('is-folded')).toBe(false);
      expect(bubbles[0].querySelector('.chat-user-text-pane')?.textContent).toBe('升级完又报错了吗？\n看一下这个');
      // 10 lines of text after #1:(...) is NOT prematurely counted as 11 lines.
      expect(bubbles[1].querySelector('.chat-user-message-fold')?.classList.contains('is-foldable')).toBe(false);
      expect(screen.queryByRole('button', { name: 'chat.user_message_expand' })).toBeNull();

      // Simulate async image finish load increasing media height further while text stays 2 lines
      mediaScrollHeight = 320;
      act(() => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(bubbles[0].querySelector('.chat-user-message-fold')?.classList.contains('is-foldable')).toBe(false);
      unmount();
      cleanup();

      // Genuinely soft-wrapped long text (12 visual lines = 240px) next to image folds ONLY text pane and toggles cleanly
      textScrollHeight = 240;
      const longRender = render(
        <ChatView
          events={[makeMessage({ text: '#1:(/Users/dev/.imcodes/uploads/a/tall-shot.png) 这是一段在窄屏下会折行超过十行的长说明文字。' })]}
          loading={false}
          hasOlderHistory={false}
          sessionId="s_split_fold_long"
          serverId="srv-1"
          ws={ws as any}
          onPreviewFile={vi.fn()}
        />,
      );
      const longFold = longRender.container.querySelector('.chat-user-message-fold');
      const longContent = longRender.container.querySelector('.chat-user-message-fold-content');
      const longTextPane = longRender.container.querySelector('.chat-user-text-pane');
      expect(longFold?.classList.contains('has-split-layout')).toBe(true);
      expect(longFold?.classList.contains('is-foldable')).toBe(true);
      expect(longFold?.classList.contains('is-folded')).toBe(true);
      expect(longContent?.classList.contains('is-folded')).toBe(false);
      expect(longTextPane?.classList.contains('is-folded')).toBe(true);
      expect(longTextPane?.textContent).toBe('这是一段在窄屏下会折行超过十行的长说明文字。');

      const expandBtn = screen.getByRole('button', { name: 'chat.user_message_expand' });
      fireEvent.click(expandBtn);
      expect(longFold?.classList.contains('is-folded')).toBe(false);
      expect(longTextPane?.classList.contains('is-folded')).toBe(false);

      const collapseBtn = screen.getByRole('button', { name: 'chat.user_message_collapse' });
      fireEvent.click(collapseBtn);
      expect(longTextPane?.classList.contains('is-folded')).toBe(true);
    } finally {
      scrollHeightSpy.mockRestore();
      computedStyleSpy.mockRestore();
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: originalResizeObserver,
      });
    }
  });

  it('lays out image on the left and wrapped text on the right across narrow mobile (320px/390px) and desktop (1280px) in Chromium without false folding', { timeout: 30000 }, async () => {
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
    // Tall portrait SVG (180x360) and landscape SVG (400x220) embedded as data URIs
    const portraitSrc = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="360"><rect width="180" height="360" fill="#1e293b"/></svg>')}`;
    const landscapeSrc = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="220"><rect width="400" height="220" fill="#0f172a"/></svg>')}`;
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>
      <div class="chat-view" style="width:100%;box-sizing:border-box;display:flex;flex-direction:column;gap:8px;padding:8px 10px;">
        <div class="chat-event chat-user chat-user-origin-user" data-testid="short-portrait">
          <div class="chat-user-message-fold has-images has-split-layout">
            <div class="chat-bubble-content chat-user-message-fold-content">
              <div class="chat-user-split-layout">
                <div class="chat-user-media-pane">
                  <span class="chat-local-image-preview">
                    <img class="chat-local-image-preview-img" src="${portraitSrc}" alt="IMG_2339.png" />
                    <span class="chat-local-image-preview-caption"><span class="chat-path-actions-badge"><span class="chat-path-badge-index">#1</span><span class="chat-path-link">IMG_2339.png</span></span></span>
                  </span>
                </div>
                <div class="chat-user-text-pane">升级完又报错了吗？这里右边应该直接换行显示，不应该被折叠或者放到图片下面去。</div>
              </div>
            </div>
          </div>
        </div>
        <div class="chat-event chat-user chat-user-origin-user" data-testid="multi-landscape">
          <div class="chat-user-message-fold has-images has-multi-images has-split-layout">
            <div class="chat-bubble-content chat-user-message-fold-content">
              <div class="chat-user-split-layout">
                <div class="chat-user-media-pane">
                  <span class="chat-local-image-preview"><img class="chat-local-image-preview-img" src="${landscapeSrc}" alt="one.png" /><span class="chat-local-image-preview-caption">#1 one.png</span></span>
                  <span class="chat-local-image-preview"><img class="chat-local-image-preview-img" src="${portraitSrc}" alt="two.png" /><span class="chat-local-image-preview-caption">#2 two.png</span></span>
                </div>
                <div class="chat-user-text-pane">多图场景也保持左图右文，并且不会挤压图片成一条细线。https://example.com/very-long-unbreakable-token-for-wrapping-check</div>
              </div>
            </div>
          </div>
        </div>
        <div class="chat-event chat-user chat-user-origin-user" data-testid="long-folded">
          <div class="chat-user-message-fold has-images has-split-layout is-foldable is-folded">
            <div class="chat-bubble-content chat-user-message-fold-content">
              <div class="chat-user-split-layout">
                <div class="chat-user-media-pane">
                  <span class="chat-local-image-preview"><img class="chat-local-image-preview-img" src="${portraitSrc}" alt="shot.png" /><span class="chat-local-image-preview-caption">#1 shot.png</span></span>
                </div>
                <div class="chat-user-text-pane is-folded">${Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 行长文本内容`).join('\n')}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </body></html>`;

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'load' });

      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        const metrics = await page.evaluate(() => {
          const readCase = (id: string) => {
            const bubble = document.querySelector(`[data-testid="${id}"]`) as HTMLElement;
            const media = bubble.querySelector('.chat-user-media-pane') as HTMLElement;
            const text = bubble.querySelector('.chat-user-text-pane') as HTMLElement;
            const img = bubble.querySelector('.chat-local-image-preview-img') as HTMLElement;
            const cs = window.getComputedStyle(text);
            const lh = Number.parseFloat(cs.lineHeight);
            return {
              bubbleRect: bubble.getBoundingClientRect().toJSON(),
              mediaRect: media.getBoundingClientRect().toJSON(),
              textRect: text.getBoundingClientRect().toJSON(),
              imgRect: img.getBoundingClientRect().toJSON(),
              textScrollHeight: text.scrollHeight,
              textClientHeight: text.clientHeight,
              textScrollWidth: text.scrollWidth,
              textClientWidth: text.clientWidth,
              lineHeight: lh,
            };
          };
          return {
            short: readCase('short-portrait'),
            multi: readCase('multi-landscape'),
            folded: readCase('long-folded'),
          };
        });

        // Side-by-side: text sits strictly to the right of media, aligned at top, with usable wrapped width and no horizontal overflow
        for (const key of ['short', 'multi', 'folded'] as const) {
          const item = metrics[key];
          expect(item.textRect.left, `${width}px ${key} text left >= media right`).toBeGreaterThanOrEqual(item.mediaRect.right - 1);
          expect(Math.abs(item.textRect.top - item.mediaRect.top), `${width}px ${key} top aligned`).toBeLessThanOrEqual(4);
          expect(item.textRect.width, `${width}px ${key} text width readable`).toBeGreaterThanOrEqual(110);
          expect(item.textScrollWidth, `${width}px ${key} no horizontal overflow`).toBeLessThanOrEqual(item.textClientWidth + 1);
          expect(item.mediaRect.width, `${width}px ${key} media not squished`).toBeGreaterThanOrEqual(45);
          expect(item.imgRect.height, `${width}px ${key} img not clipped vertically`).toBeGreaterThanOrEqual(45);
        }

        // Short text beside tall portrait image does NOT exceed 10 lines -> would NOT trigger fold in live layout
        expect(metrics.short.textScrollHeight).toBeLessThanOrEqual(metrics.short.lineHeight * 10);

        // Long text (> 10 lines) folds ONLY the text pane while keeping left image preview unclipped
        expect(metrics.folded.textScrollHeight).toBeGreaterThan(metrics.folded.textClientHeight + 20);
        expect(metrics.folded.textClientHeight).toBeLessThanOrEqual(Math.ceil(metrics.folded.lineHeight * 10) + 2);
        expect(metrics.folded.mediaRect.height).toBeGreaterThanOrEqual(120);
      }
    } finally {
      await browser.close();
    }
  });
});
