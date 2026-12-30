/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { h } from 'preact';
import { render, cleanup, fireEvent } from '@testing-library/preact';
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '../../shared/chat-message-origin.js';

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key.split('.').pop() ?? key,
  }),
}));

vi.mock('../src/components/FileBrowser.js', () => ({
  FileBrowser: () => null,
}));

vi.mock('../src/api.js', () => ({
  downloadAttachment: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/hooks/usePref.js', () => ({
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

import { ChatView } from '../src/components/ChatView.js';
import { ChatMarkdown } from '../src/components/ChatMarkdown.js';
import type { TimelineEvent } from '../src/ws-client.js';

function makeEvent(overrides: Partial<TimelineEvent> & { type: string; payload: Record<string, unknown> }): TimelineEvent {
  return {
    eventId: `evt-${Math.random().toString(36).slice(2)}`,
    sessionId: 'test-session',
    ts: Date.now(),
    seq: 1,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    ...overrides,
  } as TimelineEvent;
}

describe('ChatView date and slash-number plain text regression', () => {
  afterEach(() => cleanup());

  it('does not render folder capsules for screenshot dates or slash phrases across tool, user, agent, and assistant events', () => {
    const screenshotText = [
      '把各平台收益合并到最新（平台出账截止 12/29，12/30）',
      '00（已剔12/30预付 7,142）',
      ',224.00',
      '日期 2026/12/30 12/30/2026 3/5 100/200 今天/明天 收/支 12/30.00 /12/30.00 /12/30. /12/30预付 /29 /30 /30预付 /stop /compact HTTP/2 TCP/IP A/B Yes/No v1.2/30',
    ].join(' ');

    const events: TimelineEvent[] = [
      makeEvent({
        eventId: 'tc-date',
        type: 'tool.call',
        payload: { tool: 'Bash', input: { command: screenshotText } },
      }),
      makeEvent({
        eventId: 'tr-date',
        type: 'tool.result',
        payload: { toolCallId: 'tc-date-r', output: screenshotText },
      }),
      makeEvent({
        eventId: 'um-user',
        type: 'user.message',
        payload: { text: screenshotText },
      }),
      makeEvent({
        eventId: 'um-agent',
        type: 'user.message',
        payload: {
          text: screenshotText,
          [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT,
        },
      }),
      makeEvent({
        eventId: 'as-text',
        type: 'assistant.text',
        payload: { text: screenshotText, streaming: false },
      }),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        ws={{ fsReadFile: vi.fn(), onMessage: vi.fn(() => vi.fn()) } as any}
        serverId="server-1"
        onPreviewFile={vi.fn()}
      />,
    );

    expect(Array.from(container.querySelectorAll('.chat-path-link')).map((n) => n.textContent)).toEqual([]);
    expect(container.querySelectorAll('.chat-file-chip')).toHaveLength(0);
    expect(container.querySelectorAll('.chat-dl-btn')).toHaveLength(0);
  });

  it('keeps legitimate local file, directory, and tagged attachment paths clickable alongside date text', () => {
    const events: TimelineEvent[] = [
      makeEvent({
        eventId: 'mixed-tr',
        type: 'tool.result',
        payload: {
          toolCallId: 'mixed-tr-r',
          output: '截止 12/29，12/30，/12/30.00 /12/30. /12/30预付 文件：/tmp/a.txt （/home/k1/app） 目录 /tmp 日志 /var/log/app.log 年份 /var/log/2026 数字文件 /tmp/30.txt 相对 ./local/ok.ts ../src/index.ts ~/codes/app src/main.ts ppt/qisi_antidrug/广西缉毒AI嗅觉方案_政企4K.pptx Win C:\\Users\\admin\\screenshot.png',
        },
      }),
      makeEvent({
        eventId: 'mixed-um',
        type: 'user.message',
        payload: {
          text: '已剔12/30预付 见 #1:(/abs/path/Report (Final).png)',
        },
      }),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        ws={{ fsReadFile: vi.fn(), onMessage: vi.fn(() => vi.fn()) } as any}
        serverId="server-1"
        onPreviewFile={vi.fn()}
      />,
    );

    const texts = Array.from(container.querySelectorAll('.chat-path-link')).map((n) => n.textContent ?? '');
    expect(texts.some((t) => t === '/29' || t === '/30' || t === '/30预付' || t.startsWith('/12/30'))).toBe(false);
    expect(texts).toContain('/tmp/a.txt');
    expect(texts).toContain('/home/k1/app');
    expect(texts).toContain('/tmp');
    expect(texts).toContain('/var/log/app.log');
    expect(texts).toContain('/var/log/2026');
    expect(texts).toContain('/tmp/30.txt');
    expect(texts).toContain('./local/ok.ts');
    expect(texts).toContain('../src/index.ts');
    expect(texts).toContain('~/codes/app');
    expect(texts).toContain('src/main.ts');
    expect(texts).toContain('ppt/qisi_antidrug/广西缉毒AI嗅觉方案_政企4K.pptx');
    expect(texts).toContain('C:\\Users\\admin\\screenshot.png');
    expect(texts.some((t) => t.includes('Report (Final).png'))).toBe(true);
  });

  it('produces zero folder capsules in ChatMarkdown for dates, ratios, Chinese slash phrases, and bare slash commands', () => {
    const sample = [
      '把各平台收益合并到最新（平台出账截止 12/29，12/30）',
      '00（已剔12/30预付 7,142）',
      ',224.00',
      '2026/12/30 12/30/2026 3/5 100/200 今天/明天 收/支 12/30.00 /29 /30 /30预付 /stop /compact',
    ].join(' ');
    const { container } = render(<ChatMarkdown text={sample} onPathClick={vi.fn()} />);
    expect(container.querySelectorAll('.chat-path-link')).toHaveLength(0);
    expect(container.querySelectorAll('.chat-file-chip')).toHaveLength(0);

    // Mixed date/command + real file path in ChatMarkdown must only linkify and pass the real file path.
    const onPathClick = vi.fn();
    const mixedMd = [
      '把各平台收益合并到最新（平台出账截止 12/29，12/30） /tmp/a.txt',
      '00（已剔12/30预付 7,142） /var/log/app.log',
      ' /stop /tmp/b.txt',
      ' /stop 文件：/tmp/c.txt',
      ' /30预付，文件：/tmp/d.txt',
      '/home/user/Docs (old)/report.pdf',
      '/tmp/备份（旧）/报告.pdf',
      '/tmp/Build[1]/main.ts',
    ].join('\n');
    const mixed = render(<ChatMarkdown text={mixedMd} onPathClick={onPathClick} />);
    const links = Array.from(mixed.container.querySelectorAll('.chat-path-link'));
    const expected = [
      '/tmp/a.txt',
      '/var/log/app.log',
      '/tmp/b.txt',
      '/tmp/c.txt',
      '/tmp/d.txt',
      '/home/user/Docs (old)/report.pdf',
      '/tmp/备份（旧）/报告.pdf',
      '/tmp/Build[1]/main.ts',
    ];
    expect(links.map((n) => n.textContent)).toEqual(expected);
    for (const link of links) {
      fireEvent.click(link);
    }
    expect(onPathClick.mock.calls.map((args) => args[0])).toEqual(expected);
  });
});
