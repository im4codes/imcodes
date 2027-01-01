/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatMarkdown } from '../../src/components/ChatMarkdown.js';
import { __ChatEventForTests } from '../../src/components/ChatView.js';
import {
  ChatDeliverableBookmarkContext,
  renderAgentSkillAction,
  renderAliasRefAction,
  renderQuickCollabRefAction,
  renderRemoteDesktopAction,
  renderServerRefAction,
} from '../../src/chat-path-actions.js';
import { splitTextByCloudDocQuoteTags } from '../../src/cloud-docs-reference.js';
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
            '[src](/repo/src)',
            '[Dockerfile](/repo/Dockerfile)',
          ].join(' ')}
          onPathClick={onPathClick}
          onDownload={onDownload}
          onHtmlPreview={onHtmlPreview}
          onRemoteDesktopQuote={onQuote}
        />
      </ChatDeliverableBookmarkContext.Provider>,
    );

    const wraps = container.querySelectorAll('.chat-path-actions.chat-ref-capsule-wrap.is-file');
    expect(wraps).toHaveLength(6);

    // Pure filename textContent (SVG glyph has zero <text> nodes)
    const links = Array.from(container.querySelectorAll('.chat-path-link.chat-file-chip'));
    expect(links.map((el) => el.textContent)).toEqual([
      'Report',
      '/repo/src/index.ts',
      '/repo/src/app.ts',
      'components',
      'src',
      'Dockerfile',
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

    // Directory capsule (trailing slash AND no trailing slash) shows folder icon, hides download, keeps copy & quote
    const trailingDirWrap = wraps[3]!;
    expect(trailingDirWrap.querySelector('[data-file-icon="folder-closed"]')).not.toBeNull();
    expect(trailingDirWrap.querySelector('.chat-dl-btn:not([data-testid="chat-save-deliverable-btn"])')).toBeNull();
    expect(trailingDirWrap.querySelector('[data-testid="chat-file-copy-btn"]')).not.toBeNull();
    expect(trailingDirWrap.querySelector('[data-testid="chat-file-quote-btn"]')).not.toBeNull();

    const bareDirWrap = wraps[4]!;
    expect(bareDirWrap.querySelector('[data-file-icon="folder-closed"]')).not.toBeNull();
    expect(bareDirWrap.querySelector('.chat-dl-btn:not([data-testid="chat-save-deliverable-btn"])')).toBeNull();
    expect(bareDirWrap.querySelector('[data-testid="chat-file-copy-btn"]')).not.toBeNull();
    expect(bareDirWrap.querySelector('[data-testid="chat-file-quote-btn"]')).not.toBeNull();

    // Recognized extensionless special file keeps its specific icon (not folder)
    const dockerWrap = wraps[5]!;
    expect(dockerWrap.querySelector('[data-file-icon="docker"]')).not.toBeNull();

    // Copy-selection text ignores all icons and trailing action buttons
    const selectionText = domNodeToPlainText(firstWrap);
    expect(selectionText).not.toContain('common.copy');
    expect(selectionText).not.toContain('common.quote');
    expect(selectionText).toContain(spacedPath);
  });

  it('renders bare cdoc_ and markdown cdoc_ links as canonical citations across copy, quote, and selection copy', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onCloudDocClick = vi.fn();
    const onQuote = vi.fn();

    const { container } = render(
      <ChatMarkdown
        text={'See cdoc_abc12345 and [Roadmap | Q1\\] Draft](cdoc_def67890) and [CloudDoc: Spec | id=cdoc_99999999]'}
        onCloudDocClick={onCloudDocClick}
        onRemoteDesktopQuote={onQuote}
      />,
    );

    const wraps = container.querySelectorAll('.chat-ref-capsule-wrap.is-cloud-doc');
    expect(wraps).toHaveLength(3);
    const links = container.querySelectorAll('[data-testid="chat-cloud-doc-link"]');
    const copyBtns = container.querySelectorAll('[data-testid="chat-cloud-doc-copy-btn"]');
    const quoteBtns = container.querySelectorAll('[data-testid="chat-cloud-doc-quote-btn"]');
    expect(copyBtns).toHaveLength(3);
    expect(quoteBtns).toHaveLength(3);

    const expected = [
      { id: 'cdoc_abc12345', citation: '[CloudDoc: cdoc_abc12345 | id=cdoc_abc12345]' },
      { id: 'cdoc_def67890', citation: '[CloudDoc: Roadmap Q1 Draft | id=cdoc_def67890]' },
      { id: 'cdoc_99999999', citation: '[CloudDoc: Spec | id=cdoc_99999999]' },
    ];
    for (let i = 0; i < expected.length; i += 1) {
      expect(links[i]!.getAttribute('data-copy-text')).toBe(expected[i]!.citation);
      fireEvent.click(copyBtns[i]!);
      expect(writeText).toHaveBeenLastCalledWith(expected[i]!.citation);
      fireEvent.click(quoteBtns[i]!);
      expect(onQuote).toHaveBeenLastCalledWith(expected[i]!.citation);
      const parsed = splitTextByCloudDocQuoteTags(expected[i]!.citation);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({ type: 'cloud_doc', docId: expected[i]!.id });
    }

    // 300 / 301 / 320 / surrogate-pair (299 + 😀) boundary: serialized citation stays parseable while display keeps full title
    const boundaryCases = [
      { title: 'a'.repeat(300), expectedLen: 300, docId: 'cdoc_len300' },
      { title: 'b'.repeat(301), expectedLen: 300, docId: 'cdoc_len301' },
      { title: 'c'.repeat(320), expectedLen: 300, docId: 'cdoc_len320' },
      { title: `${'d'.repeat(299)}😀`, expectedLen: 299, docId: 'cdoc_surr299' },
    ];
    for (const tc of boundaryCases) {
      const rendered = render(
        <ChatMarkdown
          text={`[${tc.title}](${tc.docId})`}
          onCloudDocClick={onCloudDocClick}
          onRemoteDesktopQuote={onQuote}
        />,
      );
      const link = rendered.container.querySelector('[data-testid="chat-cloud-doc-link"]')!;
      const copyBtn = rendered.container.querySelector('[data-testid="chat-cloud-doc-copy-btn"]')!;
      const quoteBtn = rendered.container.querySelector('[data-testid="chat-cloud-doc-quote-btn"]')!;
      expect(link.querySelector('.chat-cloud-doc-label')?.textContent).toBe(tc.title);
      const citation = link.getAttribute('data-copy-text')!;
      fireEvent.click(copyBtn);
      expect(writeText).toHaveBeenLastCalledWith(citation);
      fireEvent.click(quoteBtn);
      expect(onQuote).toHaveBeenLastCalledWith(citation);
      const parsed = splitTextByCloudDocQuoteTags(citation);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({ type: 'cloud_doc', docId: tc.docId });
      expect((parsed[0] as { label: string }).label.length).toBe(tc.expectedLen);
    }
  });

  it('forwards quote callback and labels on tool result inline file path capsules in ChatView', () => {
    const onQuote = vi.fn();
    const { container } = render(
      <__ChatEventForTests
        event={{
          eventId: 'ev-tool-result-1',
          sessionId: 'deck_app_main',
          ts: 1700000000000,
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'authoritative',
          type: 'tool.result',
          payload: {
            output: 'Wrote /repo/src/output.ts successfully',
          },
        } as any}
        visible
        onPathClick={vi.fn()}
        onRemoteDesktopQuote={onQuote}
      />,
    );

    const wrap = container.querySelector('.chat-path-actions.chat-ref-capsule-wrap.is-file');
    expect(wrap).not.toBeNull();
    const copyBtn = wrap!.querySelector('[data-testid="chat-file-copy-btn"]');
    const quoteBtn = wrap!.querySelector('[data-testid="chat-file-quote-btn"]');
    expect(copyBtn).not.toBeNull();
    expect(quoteBtn).not.toBeNull();
    fireEvent.click(quoteBtn!);
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote.mock.calls[0]![0]).toContain('/repo/src/output.ts');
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

  it('strips raw serverId, deck_* main slugs, and deck_sub_* composite aliases in visible capsule labels while keeping exact copy markers', () => {
    const { container: mainContainer } = render(
      renderQuickCollabRefAction({
        key: 'qc-main-composite',
        serverId: 'srv_raw',
        sessionKey: 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
        alias: 'srv_raw:deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
      }),
    );
    const mainText = mainContainer.textContent ?? '';
    expect(mainText).toContain('董事长办公室');
    expect(mainText).not.toContain('srv_raw');
    expect(mainText).not.toContain('deck_u8463');

    const { container: subContainer } = render(
      renderQuickCollabRefAction({
        key: 'qc-sub-composite',
        serverId: 'srv_raw',
        sessionKey: 'deck_sub_abc123',
        alias: 'srv_raw:deck_sub_abc123:abc123',
      }),
    );
    const subText = subContainer.textContent ?? '';
    expect(subText).toContain('quick_collab_approval.kind_sub');
    expect(subText).not.toContain('srv_raw');
    expect(subText).not.toContain('deck_sub_abc123');
    expect(subText).not.toContain('abc123');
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
