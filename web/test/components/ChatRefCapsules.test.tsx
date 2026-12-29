/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatMarkdown } from '../../src/components/ChatMarkdown.js';
import {
  ChatDeliverableBookmarkContext,
  renderAgentSkillAction,
  renderAliasRefAction,
  renderQuickCollabRefAction,
  renderRemoteDesktopAction,
  renderServerRefAction,
} from '../../src/chat-path-actions.js';
import { domNodeToPlainText } from '../../src/util/dom-to-text.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

describe('Unified chat reference capsules', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders local file links, inline code paths, plain-text paths, and directories as capsules with copy/quote/download/preview/star actions', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onPathClick = vi.fn();
    const onDownload = vi.fn();
    const onHtmlPreview = vi.fn();
    const onQuote = vi.fn();
    const onSaveDeliverable = vi.fn();
    const spacedPath = '/tmp/my dir (1)/report.html';

    const { container } = render(
      <ChatDeliverableBookmarkContext.Provider value={{
        saveLabel: 'Save',
        savedLabel: 'Saved',
        onSaveDeliverable,
      }}>
        <ChatMarkdown
          text={[
            `[Report](<${spacedPath}>)`,
            '`/repo/src/index.ts`',
            '/repo/src/app.ts',
            '[components](/repo/src/components/)',
          ].join(' ')}
          onPathClick={onPathClick}
          onDownload={onDownload}
          onHtmlPreview={onHtmlPreview}
          onRemoteDesktopQuote={onQuote}
        />
      </ChatDeliverableBookmarkContext.Provider>,
    );

    const wraps = container.querySelectorAll('.chat-path-actions.chat-ref-capsule-wrap.is-file');
    expect(wraps).toHaveLength(4);

    // Pure filename textContent (SVG glyph has zero <text> nodes)
    const links = Array.from(container.querySelectorAll('.chat-path-link.chat-file-chip'));
    expect(links.map((el) => el.textContent)).toEqual([
      'Report',
      '/repo/src/index.ts',
      '/repo/src/app.ts',
      'components',
    ]);

    // First capsule (HTML file) has download, HTML preview, star, copy, and quote buttons
    const firstWrap = wraps[0]!;
    expect(firstWrap.querySelector('.chat-file-chip-icon')).not.toBeNull();
    expect(firstWrap.querySelector('.chat-dl-btn')).not.toBeNull();
    expect(firstWrap.querySelector('.chat-html-preview-btn')).not.toBeNull();
    expect(firstWrap.querySelector('[data-testid="chat-save-deliverable-btn"]')).not.toBeNull();
    const copyBtn = firstWrap.querySelector('[data-testid="chat-file-copy-btn"]') as HTMLButtonElement;
    const quoteBtn = firstWrap.querySelector('[data-testid="chat-file-quote-btn"]') as HTMLButtonElement;
    expect(copyBtn).not.toBeNull();
    expect(quoteBtn).not.toBeNull();
    expect(copyBtn.getAttribute('data-copy-ignore')).toBe('true');
    expect(quoteBtn.getAttribute('data-copy-ignore')).toBe('true');

    // Click copy -> copies exact full path with spaces/parens
    fireEvent.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith(spacedPath);

    // Click quote -> quotes canonical file reference
    fireEvent.click(quoteBtn);
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote.mock.calls[0]![0]).toContain(spacedPath);

    // Click capsule body -> opens path
    fireEvent.click(links[0]!);
    expect(onPathClick).toHaveBeenCalledWith(spacedPath);

    // Directory capsule has no download button but still has copy & quote
    const dirWrap = wraps[3]!;
    expect(dirWrap.querySelector('.chat-dl-btn:not([data-testid="chat-save-deliverable-btn"])')).toBeNull();
    expect(dirWrap.querySelector('[data-testid="chat-file-copy-btn"]')).not.toBeNull();
    expect(dirWrap.querySelector('[data-testid="chat-file-quote-btn"]')).not.toBeNull();

    // Copy-selection text ignores all icons and trailing action buttons
    const selectionText = domNodeToPlainText(firstWrap);
    expect(selectionText).not.toContain('common.copy');
    expect(selectionText).not.toContain('common.quote');
    expect(selectionText).toContain(spacedPath);
  });

  it('renders bare cdoc_ and markdown cdoc_ links as unified capsules with copy & quote buttons', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onCloudDocClick = vi.fn();
    const onQuote = vi.fn();

    const { container } = render(
      <ChatMarkdown
        text="See cdoc_abc12345 and [Roadmap](cdoc_def67890) and [CloudDoc: Spec | id=cdoc_99999999]"
        onCloudDocClick={onCloudDocClick}
        onRemoteDesktopQuote={onQuote}
      />,
    );

    const wraps = container.querySelectorAll('.chat-ref-capsule-wrap.is-cloud-doc');
    expect(wraps).toHaveLength(3);
    const copyBtns = container.querySelectorAll('[data-testid="chat-cloud-doc-copy-btn"]');
    const quoteBtns = container.querySelectorAll('[data-testid="chat-cloud-doc-quote-btn"]');
    expect(copyBtns).toHaveLength(3);
    expect(quoteBtns).toHaveLength(3);

    fireEvent.click(copyBtns[0]!);
    expect(writeText).toHaveBeenCalledWith('cdoc_abc12345');
    fireEvent.click(copyBtns[1]!);
    expect(writeText).toHaveBeenCalledWith('[CloudDoc: Roadmap | id=cdoc_def67890]');
    fireEvent.click(quoteBtns[2]!);
    expect(onQuote).toHaveBeenCalledWith('[CloudDoc: Spec | id=cdoc_99999999]');
  });

  it('keeps copy button visible on quick-collab @ capsules even when onQuote is omitted', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const { container } = render(
      renderQuickCollabRefAction({
        key: 'qc1',
        serverId: 'srv1',
        sessionKey: 'deck_app_w1',
        alias: 'Alice',
      }),
    );

    expect(container.querySelector('.chat-ref-capsule-wrap.is-quick-collab')).not.toBeNull();
    const copyBtn = container.querySelector('[data-testid="chat-quick-collab-copy-btn"]') as HTMLButtonElement | null;
    expect(copyBtn).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-quick-collab-quote-btn"]')).toBeNull();
    fireEvent.click(copyBtn!);
    expect(writeText).toHaveBeenCalledWith('@(srv1/deck_app_w1)-(Alice)');
  });

  it('renders remote desktop, skill, server, and alias references with unified capsule wrappers and trailing copy/quote buttons', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onQuote = vi.fn();

    const { container } = render(
      <div>
        {renderRemoteDesktopAction({
          key: 'rd1',
          targetId: '1234567890',
          content: 'mini-mac',
          onRemoteDesktopClick: vi.fn(),
          onRemoteDesktopQuote: onQuote,
        })}
        {renderAgentSkillAction({
          key: 'sk1',
          name: 'web-perf',
          onQuote,
        })}
        {renderServerRefAction({
          key: 'sv1',
          serverId: 'srv-prod',
          label: 'Prod',
          onQuote,
        })}
        {renderAliasRefAction({
          key: 'al1',
          name: 'SSH_KEY',
          onQuote,
        })}
      </div>,
    );

    const selectors = [
      '.chat-ref-capsule-wrap.is-remote-desktop',
      '.chat-ref-capsule-wrap.is-skill',
      '.chat-ref-capsule-wrap.is-server',
      '.chat-ref-capsule-wrap.is-alias',
    ];
    for (const sel of selectors) {
      const wrap = container.querySelector(sel);
      expect(wrap).not.toBeNull();
      const body = wrap!.querySelector('[data-copy-text]');
      expect(body).not.toBeNull();
      const copyBtn = wrap!.querySelector('.chat-ref-action-btn.is-copy') as HTMLButtonElement | null;
      const quoteBtn = wrap!.querySelector('.chat-ref-action-btn.is-quote') as HTMLButtonElement | null;
      expect(copyBtn).not.toBeNull();
      expect(quoteBtn).not.toBeNull();
      expect(copyBtn!.getAttribute('data-copy-ignore')).toBe('true');
      expect(quoteBtn!.getAttribute('data-copy-ignore')).toBe('true');
      fireEvent.click(copyBtn!);
      fireEvent.click(quoteBtn!);
      const copied = domNodeToPlainText(wrap!);
      expect(copied).not.toContain('common.copy');
      expect(copied).not.toContain('common.quote');
    }
    expect(writeText).toHaveBeenCalledTimes(4);
    expect(onQuote).toHaveBeenCalledTimes(4);
  });
});
