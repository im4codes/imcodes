import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';

// ChatMarkdown's CodeBlock uses react-i18next for the per-block copy button's
// tooltip. The runtime build aliases react → preact/compat via @preact/preset-vite,
// but vitest doesn't, so loading react-i18next directly crashes on its bare
// `import 'react'`. Mock to a no-op translator — the tests below don't assert
// on tooltip text.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const parts = key.split('.');
      return parts[parts.length - 1];
    },
  }),
}));

import { ChatMarkdown } from '../../src/components/ChatMarkdown';
import { ChatMachinePresenceProvider } from '../../src/chat-machine-presence.js';
import { renderRemoteDesktopAction, splitTextWithCloudDocsAndUrls } from '../../src/chat-path-actions.js';
import { formatCloudDocCitation } from '@shared/cloud-docs.js';
import * as machinesApi from '../../src/api/machines.js';
import { MACHINE_TERMINAL_CAPABILITY } from '@shared/machine-terminal.js';
import { REMOTE_DESKTOP_CAPABILITY } from '@shared/remote-desktop.js';
import { domNodeToPlainText } from '../../src/util/dom-to-text';
import { RICH_TEXT_ENHANCEMENT_CHAR_LIMIT } from '../../src/chat-render-limits';
import { STREAMING_MARKDOWN_REFRESH_MS } from '../../src/streaming-markdown';

describe('ChatMarkdown', () => {
  it('adds preview and direct actions to detected loopback links when the preview host is available', () => {
    const { container } = render(
      <ChatMarkdown
        text="本机访问：http://127.0.0.1:8787/"
        onOpenLocalWebPreview={() => {}}
        onUrlClick={() => {}}
      />,
    );

    expect(container.querySelector('.chat-loopback-link')).not.toBeNull();
    expect(container.querySelectorAll('.chat-loopback-action')).toHaveLength(2);
  });

  it('renders oversized text without markdown parsing', () => {
    const text = `# ${'large message '.repeat(Math.ceil(RICH_TEXT_ENHANCEMENT_CHAR_LIMIT / 14))}`;
    const { container } = render(<ChatMarkdown text={text} />);

    expect(container.querySelector('h1')).toBeNull();
    expect(container.textContent).toBe(text);
  });

  it('detects relative paths with dots', () => {
    const { container } = render(
      <ChatMarkdown 
        text="Check ../src/main.ts and ./README.md" 
        onPathClick={() => {}}
      />
    );
    const links = container.querySelectorAll('.chat-path-link');
    expect(links.length).toBe(2);
    expect(links[0].textContent).toBe('../src/main.ts');
    expect(links[1].textContent).toBe('./README.md');
  });

  it('renders a backtick-wrapped marker example as literal inline code, not parsed HTML', () => {
    const { container } = render(
      <ChatMarkdown text="queued without a brief: give it one with `<!-- IMCODES_TASK QUEUE tsk_x -->`, then its brief, then `<!-- IMCODES_TASK_END tsk_x -->`." />,
    );
    const codeSpans = container.querySelectorAll('code.chat-inline-code');
    expect(codeSpans.length).toBeGreaterThanOrEqual(2);
    expect(codeSpans[0]!.textContent).toBe('<!-- IMCODES_TASK QUEUE tsk_x -->');
    expect(codeSpans[1]!.textContent).toBe('<!-- IMCODES_TASK_END tsk_x -->');
  });

  it('detects paths inside backtick code spans', () => {
    const clicked: string[] = [];
    const { container } = render(
      <ChatMarkdown
        text="生成完毕：`~/.openclaw-ppt/projects/digital-town/output/digital-town.pdf`"
        onPathClick={(p) => clicked.push(p)}
      />
    );
    const links = container.querySelectorAll('.chat-path-link');
    expect(links.length).toBe(1);
    expect(links[0].textContent).toBe('~/.openclaw-ppt/projects/digital-town/output/digital-town.pdf');
    // Should also have inline-code styling
    expect(links[0].classList.contains('chat-inline-code')).toBe(true);
  });

  it('renders a download button for plain file paths and calls onDownload', () => {
    const onDownload = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text="Open ./README.md"
        onPathClick={() => {}}
        onDownload={onDownload}
      />
    );

    const button = container.querySelector('.chat-dl-btn') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    fireEvent.click(button!);
    expect(onDownload).toHaveBeenCalledWith('./README.md');
  });

  it('shows download progress and failure state for async path downloads', async () => {
    const onDownload = vi.fn().mockRejectedValue(new Error('missing download handle'));
    const { container } = render(
      <ChatMarkdown
        text="Open ./missing.pdf"
        onPathClick={() => {}}
        onDownload={onDownload}
      />
    );

    const button = container.querySelector('.chat-dl-btn') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    fireEvent.click(button!);

    expect(button!.disabled).toBe(true);
    expect(button!.textContent).toBe('…');
    await waitFor(() => expect(button!.disabled).toBe(false));
    expect(button!.classList.contains('is-error')).toBe(true);
    expect(button!.textContent).toBe('!');
    expect(button!.title).toBe('missing download handle');
  });

  it('keeps an ambiguous daemon resolution visible after a successful download', async () => {
    const onDownload = vi.fn().mockResolvedValue('resolved newest of 2: /repo/new/report.pdf');
    const { container } = render(
      <ChatMarkdown text="report.pdf" onPathClick={() => {}} onDownload={onDownload} />,
    );
    const button = container.querySelector('.chat-dl-btn') as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(button.title).toBe('resolved newest of 2: /repo/new/report.pdf');
  });

  it('renders a download button for backtick file paths and calls onDownload', () => {
    const onDownload = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text="生成完毕：`./dist/report.pdf`"
        onPathClick={() => {}}
        onDownload={onDownload}
      />
    );

    const button = container.querySelector('.chat-dl-btn') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    fireEvent.click(button!);
    expect(onDownload).toHaveBeenCalledWith('./dist/report.pdf');
  });

  it('detects file paths inside bash code blocks and preserves preview/download actions', () => {
    const clicked: string[] = [];
    const onDownload = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text={'```bash\n/home/dev/Desktop/拼团经济模型v1.0.docx\n```'}
        onPathClick={(path) => clicked.push(path)}
        onDownload={onDownload}
      />
    );

    const pathLink = container.querySelector('.chat-code-block .chat-path-link') as HTMLElement | null;
    expect(pathLink).not.toBeNull();
    expect(pathLink?.textContent).toBe('/home/dev/Desktop/拼团经济模型v1.0.docx');
    fireEvent.click(pathLink!);
    expect(clicked).toEqual(['/home/dev/Desktop/拼团经济模型v1.0.docx']);

    const button = container.querySelector('.chat-code-block .chat-dl-btn') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    fireEvent.click(button!);
    expect(onDownload).toHaveBeenCalledWith('/home/dev/Desktop/拼团经济模型v1.0.docx');
  });


  it('code block copy button copies only the original code text, not rendered links or download buttons', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const { container } = render(
      <ChatMarkdown
        text={'```bash\n/home/dev/Desktop/拼团经济模型v1.0.docx\n```'}
        onPathClick={() => {}}
        onDownload={() => {}}
      />
    );

    expect(container.querySelector('.chat-code-block .chat-path-link')).not.toBeNull();
    expect(container.querySelector('.chat-code-block .chat-dl-btn')).not.toBeNull();

    const copyButton = container.querySelector('.chat-code-copy-btn') as HTMLButtonElement | null;
    expect(copyButton).not.toBeNull();
    fireEvent.click(copyButton!);

    expect(writeText).toHaveBeenCalledWith('/home/dev/Desktop/拼团经济模型v1.0.docx');
  });

  it('places the code block copy button next to the language title', () => {
    const { container } = render(
      <ChatMarkdown text={'```bash\necho hi\n```'} />
    );

    const titlebar = container.querySelector('.chat-code-titlebar');
    const lang = titlebar?.querySelector('.chat-code-lang');
    const copyButton = titlebar?.querySelector('.chat-code-copy-btn');

    expect(titlebar).not.toBeNull();
    expect(lang?.textContent).toBe('bash');
    expect(copyButton).not.toBeNull();
  });

  it('renders a download button for local markdown links with file extensions', () => {
    const onDownload = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text="[report](./dist/report.pdf)"
        onPathClick={() => {}}
        onDownload={onDownload}
      />
    );

    const button = container.querySelector('.chat-dl-btn') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    fireEvent.click(button!);
    expect(onDownload).toHaveBeenCalledWith('./dist/report.pdf');
  });

  it.each([
    ['absolute POSIX', '[release notes](/Users/dev/output/release.pdf)', '/Users/dev/output/release.pdf'],
    ['spaces and parentheses', '[final report](</Users/dev/My Files/report (final).pdf>)', '/Users/dev/My Files/report (final).pdf'],
    ['percent encoding', '[季度报告](/Users/dev/My%20Files/%E5%AD%A3%E5%BA%A6%E6%8A%A5%E5%91%8A.pdf)', '/Users/dev/My Files/季度报告.pdf'],
    ['non-ASCII', '[设计稿](</Users/dev/交付/最终设计稿.pdf>)', '/Users/dev/交付/最终设计稿.pdf'],
    ['Windows drive', String.raw`[Windows report](<C:\Users\dev\My Files\report (final).pdf>)`, String.raw`C:\Users\dev\My Files\report (final).pdf`],
  ])('keeps only the display name visible and passes the decoded full path for %s links', (_name, text, expectedPath) => {
    const onPathClick = vi.fn();
    const onDownload = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text={text}
        onPathClick={onPathClick}
        onDownload={onDownload}
      />,
    );

    const link = container.querySelector('.chat-path-link') as HTMLElement | null;
    expect(link).not.toBeNull();
    expect(link?.textContent).toBe(text.slice(1, text.indexOf(']')));
    expect(container.textContent).not.toContain(expectedPath);
    fireEvent.click(link!);
    expect(onPathClick).toHaveBeenCalledWith(expectedPath);

    const download = container.querySelector('.chat-dl-btn') as HTMLButtonElement | null;
    expect(download).not.toBeNull();
    fireEvent.click(download!);
    expect(onDownload).toHaveBeenCalledWith(expectedPath);
  });

  it.each([
    [
      'a Windows hidden-directory destination',
      String.raw`[artifact](C:\Users\dev\.imcodes\uploads\a.png)`,
      String.raw`C:\Users\dev\.imcodes\uploads\a.png`,
      'artifact',
    ],
    [
      'an angle-wrapped Windows destination containing spaces',
      String.raw`[artifact](<C:\Users\dev\.imcodes\My Files\a.png>)`,
      String.raw`C:\Users\dev\.imcodes\My Files\a.png`,
      'artifact',
    ],
    [
      'a POSIX destination containing spaces without angle brackets',
      '[报告](/Users/dev/My Docs/报告.pdf)',
      '/Users/dev/My Docs/报告.pdf',
      '报告',
    ],
    [
      'a Linux hidden directory and CJK underscore filename',
      '[企享云外贸财税申报管理系统_代码.pdf](/home/ai/.imcodes/交付包/企享云外贸财税申报管理系统_代码.pdf)',
      '/home/ai/.imcodes/交付包/企享云外贸财税申报管理系统_代码.pdf',
      '企享云外贸财税申报管理系统_代码.pdf',
    ],
    [
      'an NFD Linux filename',
      `[NFD](</home/ai/.work/${'留住彼此'.normalize('NFD')}_代码.pdf>)`,
      `/home/ai/.work/${'留住彼此'.normalize('NFD')}_代码.pdf`,
      'NFD',
    ],
    [
      'a literal percent decoded exactly once',
      '[percent](/home/ai/交付包/完成率100%25_代码.pdf)',
      '/home/ai/交付包/完成率100%_代码.pdf',
      'percent',
    ],
  ])('preserves the exact local path from %s', (_name, text, expectedPath, expectedLabel) => {
    const onPathClick = vi.fn();
    const onDownload = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text={text}
        onPathClick={onPathClick}
        onDownload={onDownload}
      />,
    );

    const link = container.querySelector('.chat-path-link') as HTMLElement | null;
    expect(link?.textContent).toBe(expectedLabel);
    fireEvent.click(link!);
    expect(onPathClick).toHaveBeenCalledWith(expectedPath);
    fireEvent.click(container.querySelector('.chat-dl-btn') as HTMLButtonElement);
    expect(onDownload).toHaveBeenCalledWith(expectedPath);
  });

  it.each([
    ['relative Markdown', '[报告](dist/报告.pdf)', 'dist/报告.pdf'],
    ['relative Markdown image', '![预览](images/结果.png)', 'images/结果.png'],
    ['local file URL', '[报告](file:///home/ai/%E4%BA%A4%E4%BB%98/report.pdf)', '/home/ai/交付/report.pdf'],
    ['bare filename', '请下载 report.pdf', 'report.pdf'],
    ['source line suffix', '源码在 ./src/report.ts:42:7。', './src/report.ts'],
    ['trailing Chinese punctuation', '文件：../交付/报告.pdf，', '../交付/报告.pdf'],
    ['full-width parentheses', '文件：./交付/报告（最终）.pdf。', './交付/报告（最终）.pdf'],
  ])('supports non-contract %s file references', (_label, text, expectedPath) => {
    const onDownload = vi.fn();
    const { container } = render(
      <ChatMarkdown text={text} onPathClick={() => {}} onDownload={onDownload} />,
    );
    const button = container.querySelector('.chat-dl-btn') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    fireEvent.click(button!);
    expect(onDownload).toHaveBeenCalledWith(expectedPath);
  });

  it('keeps remote file URLs outside local file actions', () => {
    const { container } = render(
      <ChatMarkdown
        text="[remote](file://server/share/a.pdf) and example.com"
        onPathClick={() => {}}
        onDownload={() => {}}
      />,
    );
    expect(container.querySelector('.chat-dl-btn')).toBeNull();
  });

  it('keeps UNC link and image destinations out of local file actions', () => {
    const { container } = render(
      <ChatMarkdown
        text={String.raw`[share](\\server\share\report.pdf) ![image](\\server\share\image.png)`}
        onPathClick={() => {}}
        onDownload={() => {}}
        onImagePreview={() => Promise.resolve('data:image/png;base64,aW1n')}
      />,
    );

    expect(container.querySelector('.chat-path-link')).toBeNull();
    expect(container.querySelector('.chat-dl-btn')).toBeNull();
    expect(container.querySelector('.chat-local-image-preview')).toBeNull();
  });

  it.each([
    ['plain standalone path', '/home/ai/.work/我的 报告_代码.pdf'],
    ['backticked path', '`/home/ai/.work/我的 报告_代码.pdf`'],
  ])('keeps the complete Linux CJK path for %s', (_name, text) => {
    const expectedPath = '/home/ai/.work/我的 报告_代码.pdf';
    const onDownload = vi.fn();
    const { container } = render(
      <ChatMarkdown text={text} onPathClick={() => {}} onDownload={onDownload} />,
    );

    expect(container.querySelector('.chat-path-link')?.textContent).toBe(expectedPath);
    fireEvent.click(container.querySelector('.chat-dl-btn') as HTMLButtonElement);
    expect(onDownload).toHaveBeenCalledWith(expectedPath);
  });

  it.each([
    [
      'Windows hidden directory',
      String.raw`![preview](C:\Users\dev\.hidden\renders\a.png)`,
      String.raw`C:\Users\dev\.hidden\renders\a.png`,
    ],
    [
      'unwrapped POSIX spaces',
      '![预览](/Users/dev/My Renders/成品.png)',
      '/Users/dev/My Renders/成品.png',
    ],
  ])('preserves the exact local image path for %s', (_name, text, expectedPath) => {
    const onDownload = vi.fn();
    const onImagePreview = vi.fn().mockResolvedValue('data:image/png;base64,aW1n');
    const { container } = render(
      <ChatMarkdown
        text={text}
        onPathClick={() => {}}
        onDownload={onDownload}
        onImagePreview={onImagePreview}
      />,
    );

    expect(onImagePreview).toHaveBeenCalledWith(expectedPath);
    fireEvent.click(container.querySelector('.chat-dl-btn') as HTMLButtonElement);
    expect(onDownload).toHaveBeenCalledWith(expectedPath);
  });

  it('does not normalize markdown-looking local links inside inline or fenced code', () => {
    const markdownLookingPath = '[报告](/Users/dev/My Docs/报告.pdf)';
    const { container } = render(
      <ChatMarkdown
        text={`\`${markdownLookingPath}\`\n\n\`\`\`text\n${markdownLookingPath}\n\`\`\``}
        onPathClick={() => {}}
        onDownload={() => {}}
      />,
    );

    expect(container.querySelector('.chat-inline-code')?.textContent).toContain(markdownLookingPath);
    const codeBlockText = container.querySelector('.chat-code-block code')?.textContent ?? '';
    expect(codeBlockText).toContain('[报告](/Users/dev/My Docs/报告.pdf');
    expect(Array.from(container.querySelectorAll('.chat-path-link')).some((node) => node.textContent === '报告')).toBe(false);
  });

  it('preserves decoded full-path actions inside list, table, blockquote, and bold markdown', () => {
    const onDownload = vi.fn();
    const paths = [
      '/Users/dev/My Files/list.pdf',
      '/Users/dev/My Files/table.pdf',
      '/Users/dev/My Files/quote.pdf',
      '/Users/dev/My Files/bold.pdf',
    ];
    const text = [
      '- [list](</Users/dev/My Files/list.pdf>)',
      '',
      '| artifact |',
      '| --- |',
      '| [table](/Users/dev/My%20Files/table.pdf) |',
      '',
      '> [quote](</Users/dev/My Files/quote.pdf>)',
      '',
      '**[bold](/Users/dev/My%20Files/bold.pdf)**',
    ].join('\n');
    const { container } = render(
      <ChatMarkdown text={text} onPathClick={() => {}} onDownload={onDownload} />,
    );

    expect(Array.from(container.querySelectorAll('.chat-path-link')).map((node) => node.textContent))
      .toEqual(['list', 'table', 'quote', 'bold']);
    const buttons = container.querySelectorAll('.chat-dl-btn');
    expect(buttons).toHaveLength(paths.length);
    buttons.forEach((button) => fireEvent.click(button));
    expect(onDownload.mock.calls.map(([path]) => path)).toEqual(paths);
  });

  it('keeps HTTP markdown links external and bare or backticked paths on their existing path flow', () => {
    const onUrlClick = vi.fn();
    const onDownload = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text={'[site](https://example.test/file.pdf)\n\nBare /Users/dev/out/bare.pdf and `/Users/dev/out/code.pdf`'}
        onPathClick={() => {}}
        onUrlClick={onUrlClick}
        onDownload={onDownload}
      />,
    );

    expect(container.querySelector('.chat-external-link')?.textContent).toBe('site');
    expect(Array.from(container.querySelectorAll('.chat-path-link')).map((node) => node.textContent))
      .toEqual(['/Users/dev/out/bare.pdf', '/Users/dev/out/code.pdf']);
    expect(container.querySelectorAll('.chat-dl-btn')).toHaveLength(2);
  });

  it('does not turn a percent-encoded HTTP destination into a local file action', () => {
    const { container } = render(
      <ChatMarkdown
        text="[encoded site](%68%74%74%70%73%3A%2F%2Fexample.test%2Ffile.pdf)"
        onPathClick={() => {}}
        onUrlClick={() => {}}
        onDownload={() => {}}
      />,
    );

    expect(container.querySelector('.chat-path-link')).toBeNull();
    expect(container.querySelector('.chat-dl-btn')).toBeNull();
    expect(container.querySelector('.chat-external-link')?.textContent).toBe('encoded site');
  });

  it.each([
    ['plain text path', 'Open ./dist/index.html', './dist/index.html'],
    ['markdown link', '[preview](./dist/INDEX.HTML)', './dist/INDEX.HTML'],
    ['code span', 'Open `./dist/index.htm`', './dist/index.htm'],
    ['fenced code block', '```bash\n./dist/index.html\n```', './dist/index.html'],
  ])('renders download then HTML preview actions for %s', (_name, text, expectedPath) => {
    const onDownload = vi.fn();
    const onHtmlPreview = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text={text}
        onPathClick={() => {}}
        onDownload={onDownload}
        onHtmlPreview={onHtmlPreview}
      />,
    );

    const action = container.querySelector('.chat-path-actions') as HTMLElement | null;
    expect(action).not.toBeNull();
    const children = Array.from(action!.children);
    expect(children[0].classList.contains('chat-path-link')).toBe(true);
    expect(children[1].classList.contains('chat-dl-btn')).toBe(true);
    expect(children[2].classList.contains('chat-html-preview-btn')).toBe(true);

    fireEvent.click(children[1] as HTMLButtonElement);
    expect(onDownload).toHaveBeenCalledWith(expectedPath);
    fireEvent.click(children[2] as HTMLButtonElement);
    expect(onHtmlPreview).toHaveBeenCalledWith(expectedPath);
  });

  it('does not render HTML preview for non-HTML paths or without a preview callback', () => {
    const withNonHtml = render(
      <ChatMarkdown
        text="Open ./dist/readme.md"
        onPathClick={() => {}}
        onHtmlPreview={() => {}}
      />,
    );
    expect(withNonHtml.container.querySelector('.chat-html-preview-btn')).toBeNull();

    const withoutCallback = render(
      <ChatMarkdown
        text="Open ./dist/index.html"
        onPathClick={() => {}}
        onDownload={() => {}}
      />,
    );
    expect(withoutCallback.container.querySelector('.chat-html-preview-btn')).toBeNull();
  });

  it('renders local image paths inline and reuses the shared lightbox zoom', async () => {
    const onImagePreview = vi.fn().mockResolvedValue({
      dataUrl: 'data:image/png;base64,aW1n',
      alt: 'result.png',
    });
    const { container } = render(
      <ChatMarkdown
        text="Open ./screenshots/result.png"
        onPathClick={() => {}}
        onImagePreview={onImagePreview}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('.chat-local-image-preview-img')).not.toBeNull();
    });
    expect(onImagePreview).toHaveBeenCalledWith('./screenshots/result.png');

    const image = container.querySelector('.chat-local-image-preview-img') as HTMLImageElement;
    expect(image.src).toBe('data:image/png;base64,aW1n');

    // tsk_5rf R2: a resolved URL is no longer treated as a loaded image, so the
    // preview stays in its loading phase until the real load event. jsdom never
    // loads images on its own, so fire it here exactly as a browser would
    // before the thumbnail becomes interactive.
    fireEvent.load(image);
    await waitFor(() => expect(container.querySelector('.chat-local-image-preview-loading')).toBeNull());

    fireEvent.click(image);
    const lightbox = document.querySelector('.fb-lightbox') as HTMLDivElement | null;
    expect(lightbox).not.toBeNull();
    expect(lightbox?.parentElement).toBe(document.body);
    fireEvent.keyDown(lightbox as HTMLDivElement, { key: 'Escape' });
    expect(document.querySelector('.fb-lightbox')).toBeNull();

    fireEvent.click(image);
    expect(document.querySelector('.fb-lightbox')).not.toBeNull();
    fireEvent.click(document.querySelector('.fb-lightbox-close') as HTMLButtonElement);
    expect(document.querySelector('.fb-lightbox')).toBeNull();
  });

  it('renders local markdown image links through the same inline preview path', async () => {
    const onImagePreview = vi.fn().mockResolvedValue('data:image/webp;base64,d2VicA==');
    const { container } = render(
      <ChatMarkdown
        text="![rendered preview](./out/page.webp)"
        onPathClick={() => {}}
        onImagePreview={onImagePreview}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('.chat-local-image-preview-img')).not.toBeNull();
    });
    expect(container.querySelector('.chat-path-link')?.textContent).toBe('rendered preview');
    expect(onImagePreview).toHaveBeenCalledWith('./out/page.webp');
  });

  it('decodes the full path for a local markdown image preview while keeping its alt text visible', async () => {
    const onImagePreview = vi.fn().mockResolvedValue('data:image/png;base64,aW1n');
    const onDownload = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text="![rendered image](</Users/dev/My Files/%E6%88%90%E5%93%81 (1).png>)"
        onPathClick={() => {}}
        onDownload={onDownload}
        onImagePreview={onImagePreview}
      />,
    );

    await waitFor(() => expect(onImagePreview).toHaveBeenCalled());
    expect(container.querySelector('.chat-path-link')?.textContent).toBe('rendered image');
    expect(container.textContent).not.toContain('/Users/dev/My Files/成品 (1).png');
    expect(onImagePreview).toHaveBeenCalledWith('/Users/dev/My Files/成品 (1).png');
    fireEvent.click(container.querySelector('.chat-dl-btn') as HTMLButtonElement);
    expect(onDownload).toHaveBeenCalledWith('/Users/dev/My Files/成品 (1).png');
  });

  it('does not detect paths inside URLs', () => {
    const { container } = render(
      <ChatMarkdown 
        text="Visit https://example.com/some/path" 
        onPathClick={() => {}}
      />
    );
    const pathLinks = container.querySelectorAll('.chat-path-link');
    expect(pathLinks.length).toBe(0);
    const externalLinks = container.querySelectorAll('.chat-external-link');
    expect(externalLinks.length).toBe(1);
  });

  it('keeps public mp4 URLs followed by the download glyph as external links', () => {
    const url = 'https://media.example.test/public-results/pixelle/demo-video.mp4';
    const text = `公网链接：${url}⬇为什么被标记为内部链接了, 这不是http url吗?`;
    const { container } = render(
      <ChatMarkdown
        text={text}
        onPathClick={() => {}}
        onUrlClick={() => {}}
        onDownload={() => {}}
      />
    );

    const externalLink = container.querySelector('.chat-external-link') as HTMLAnchorElement | null;
    expect(externalLink).not.toBeNull();
    expect(externalLink?.textContent).toBe(url);
    expect(externalLink?.href).toBe(url);
    expect(container.textContent).toContain('⬇为什么被标记为内部链接了');
    expect(container.querySelector('.chat-path-link')).toBeNull();
    expect(container.querySelector('.chat-dl-btn')).toBeNull();
  });

  it('keeps public rich mp4 URLs as external links before path detection', () => {
    const url = 'https://media.example.test/public-results/pixelle/demo-video-rich.mp4';
    const { container } = render(
      <ChatMarkdown
        text={url}
        onPathClick={() => {}}
        onUrlClick={() => {}}
        onDownload={() => {}}
      />
    );

    const externalLink = container.querySelector('.chat-external-link') as HTMLAnchorElement | null;
    expect(externalLink).not.toBeNull();
    expect(externalLink?.textContent).toBe(url);
    expect(externalLink?.href).toBe(url);
    expect(container.querySelector('.chat-path-link')).toBeNull();
    expect(container.querySelector('.chat-dl-btn')).toBeNull();
  });

  it('keeps backticked public URLs external instead of previewable local paths', () => {
    const url = 'https://media.example.test/public-results/pixelle/demo-video-rich.mp4';
    const { container } = render(
      <ChatMarkdown
        text={`\`${url}\``}
        onPathClick={() => {}}
        onUrlClick={() => {}}
        onDownload={() => {}}
      />
    );

    const externalLink = container.querySelector('.chat-external-link') as HTMLAnchorElement | null;
    expect(externalLink).not.toBeNull();
    expect(externalLink?.textContent).toBe(url);
    expect(container.querySelector('.chat-path-link')).toBeNull();
    expect(container.querySelector('.chat-dl-btn')).toBeNull();
  });
});

it('reuses finalized ASTs and invalidates only the changed revision', async () => {
  const markdown = await import('../../src/components/ChatMarkdown');
  markdown.__resetChatMarkdownCacheForTests();
  const { rerender } = render(<markdown.ChatMarkdown text="**frozen**" cacheKey="event-1" />);
  const firstSize = markdown.__getChatMarkdownCacheSizeForTests();
  rerender(<markdown.ChatMarkdown text="**frozen**" cacheKey="event-1" />);
  expect(markdown.__getChatMarkdownCacheSizeForTests()).toBe(firstSize);
  rerender(<markdown.ChatMarkdown text="**changed**" cacheKey="event-1" />);
  expect(markdown.__getChatMarkdownCacheSizeForTests()).toBe(firstSize + 1);
});

it('publishes the finalized streaming text immediately after throttled updates', async () => {
  vi.useFakeTimers();
  const { container, rerender } = render(<ChatMarkdown text="partial" cacheKey="stream-1" streaming />);
  rerender(<ChatMarkdown text="final" cacheKey="stream-1" streaming={false} />);
  expect(container.textContent).toContain('final');
  vi.useRealTimers();
});

describe('streaming render mode', () => {
  // The owner's recording: the streaming bubble alternated between the Markdown
  // rendering and the raw text ("**bold**", "---" shown literally) because the
  // snapshot timer was a debounce (reset by every chunk) and a lagging snapshot
  // was rendered as a raw <span>. Every state a viewer can see must be Markdown.
  const REPLY = [
    '好的，这次换一篇不同题材的。',
    '',
    '---',
    '',
    '**深夜的便利店**',
    '',
    '凌晨一点四十分，便利店的自动门"叮咚"响了一声。',
    '',
    '- 第一条',
    '- 第二条',
  ].join('\n');

  // Raw mode = the bubble is one bare <span> of text (the Markdown renderer emits
  // block elements; its own empty <span> separators sit between them).
  const isRawMode = (container: Element) => {
    const root = container.querySelector('.chat-rich-text');
    const bareText = root?.children.length === 1 && root.firstElementChild?.tagName === 'SPAN';
    return Boolean(bareText) || /\*\*|^---$/m.test(container.textContent ?? '');
  };

  it('never shows the raw text while chunks keep arriving faster than the refresh interval', async () => {
    vi.useFakeTimers();
    try {
      const { container, rerender } = render(<ChatMarkdown text="好的，" cacheKey="stream-mode" streaming />);
      const modes: boolean[] = [];
      for (let end = 8; end <= REPLY.length; end += 4) {
        rerender(<ChatMarkdown text={REPLY.slice(0, end)} cacheKey="stream-mode" streaming />);
        modes.push(isRawMode(container));
        await vi.advanceTimersByTimeAsync(40);
        modes.push(isRawMode(container));
      }
      expect(modes.filter(Boolean)).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('keeps one render mode when chunks arrive in bursts with gaps longer than the refresh interval', async () => {
    vi.useFakeTimers();
    try {
      const { container, rerender } = render(<ChatMarkdown text="好的，" cacheKey="stream-burst" streaming />);
      const modes: boolean[] = [];
      let end = 8;
      for (let burst = 0; end <= REPLY.length; burst += 1) {
        for (let i = 0; i < 3 && end <= REPLY.length; i += 1, end += 3) {
          rerender(<ChatMarkdown text={REPLY.slice(0, end)} cacheKey="stream-burst" streaming />);
          modes.push(isRawMode(container));
          await vi.advanceTimersByTimeAsync(15);
          modes.push(isRawMode(container));
        }
        await vi.advanceTimersByTimeAsync(250);
        modes.push(isRawMode(container));
      }
      expect(modes.filter(Boolean)).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('follows the stream at most one refresh interval behind and is exact once it stops', async () => {
    vi.useFakeTimers();
    try {
      const { container, rerender } = render(<ChatMarkdown text="a" cacheKey="stream-lag" streaming />);
      rerender(<ChatMarkdown text={'a\n\n**b**'} cacheKey="stream-lag" streaming />);
      await vi.advanceTimersByTimeAsync(150);
      expect(container.querySelector('strong')?.textContent).toBe('b');
      rerender(<ChatMarkdown text={'a\n\n**b**\n\n# c'} cacheKey="stream-lag" streaming />);
      await vi.advanceTimersByTimeAsync(150);
      expect(container.querySelector('h1')?.textContent).toBe('c');
    } finally { vi.useRealTimers(); }
  });

  it('a long single message that crosses the enhancement limit stays raw from then on (one switch, never back)', () => {
    const big = `# ${'x '.repeat(RICH_TEXT_ENHANCEMENT_CHAR_LIMIT)}`;
    const { container, rerender } = render(<ChatMarkdown text="# small" cacheKey="stream-big" streaming />);
    expect(container.querySelector('h1')).not.toBeNull();
    rerender(<ChatMarkdown text={big} cacheKey="stream-big" streaming />);
    expect(container.querySelector('h1')).toBeNull();
    rerender(<ChatMarkdown text={`${big}more`} cacheKey="stream-big" streaming />);
    expect(container.querySelector('h1')).toBeNull();
  });

  it('routes CloudDoc quote tags, paired filenames, and cdoc_ IDs to onCloudDocClick without local file download actions', () => {
    const onCloudDocClick = vi.fn();
    const onPathClick = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text={[
          '引用 [CloudDoc: 无标题表格.xlsx | id=cdoc_503c1c6e391e458b9e56]',
          '已将结果写入 **`芝加哥机房配件箱设备清单.xlsx`**（`id=cdoc_503c1c6e391e458b9e56`，版本 `v2`），也可直接看 `cdoc_abcdef123456` 或本地 `local-only.xlsx`。',
        ].join('\n\n')}
        serverId="srv-1"
        onPathClick={onPathClick}
        onDownload={vi.fn()}
        onCloudDocClick={onCloudDocClick}
      />,
    );

    const cloudChips = Array.from(container.querySelectorAll('.chat-cloud-doc-chip'));
    expect(cloudChips).toHaveLength(1);
    expect(cloudChips[0]?.textContent).toContain('无标题表格.xlsx');
    expect(cloudChips[0]?.textContent).not.toContain('[CloudDoc:');

    const cloudLinks = Array.from(container.querySelectorAll('.chat-cloud-doc-link'));
    expect(cloudLinks.map((el) => el.textContent)).toEqual([
      '芝加哥机房配件箱设备清单.xlsx',
      'id=cdoc_503c1c6e391e458b9e56',
      'cdoc_abcdef123456',
    ]);

    // Only the genuinely unpaired local file gets a download button and local path link
    const dlButtons = Array.from(container.querySelectorAll('.chat-dl-btn'));
    expect(dlButtons).toHaveLength(1);
    const localLinks = Array.from(container.querySelectorAll('.chat-path-link'));
    expect(localLinks.map((el) => el.textContent)).toEqual(['local-only.xlsx']);

    fireEvent.click(cloudChips[0]!);
    fireEvent.click(cloudLinks[0]!);
    fireEvent.click(cloudLinks[1]!);
    fireEvent.click(cloudLinks[2]!);
    expect(onCloudDocClick).toHaveBeenNthCalledWith(1, 'cdoc_503c1c6e391e458b9e56');
    expect(onCloudDocClick).toHaveBeenNthCalledWith(2, 'cdoc_503c1c6e391e458b9e56');
    expect(onCloudDocClick).toHaveBeenNthCalledWith(3, 'cdoc_503c1c6e391e458b9e56');
    expect(onCloudDocClick).toHaveBeenNthCalledWith(4, 'cdoc_abcdef123456');
    expect(onPathClick).not.toHaveBeenCalled();

    fireEvent.click(localLinks[0]!);
    expect(onPathClick).toHaveBeenCalledTimes(1);
    expect(onPathClick).toHaveBeenCalledWith('local-only.xlsx');
  });

  it('bounds pathological emphasis and strikethrough backtracking while keeping normal formatting intact', () => {
    const cases = [
      `**bold** *italic* ~~gone~~ ${'*.ts *.tsx *.js '.repeat(1_100)}`,
      `**real** ${'**a ** '.repeat(2_800)}`,
      `~~real~~ ${'~~a ~~ '.repeat(2_800)}`,
    ];
    for (const [idx, text] of cases.entries()) {
      expect(text.length).toBeLessThanOrEqual(RICH_TEXT_ENHANCEMENT_CHAR_LIMIT);
      const t0 = performance.now();
      const { container, unmount } = render(<ChatMarkdown text={text} cacheKey={`pathological-${idx}`} />);
      const elapsedMs = performance.now() - t0;
      if (idx === 0) {
        expect(container.querySelector('strong')?.textContent).toBe('bold');
        expect(container.querySelector('em')?.textContent).toBe('italic');
        expect(container.querySelector('del')?.textContent).toBe('gone');
      } else if (idx === 1) {
        expect(container.querySelector('strong')?.textContent).toBe('real');
      } else {
        expect(container.querySelector('del')?.textContent).toBe('real');
      }
      expect(elapsedMs).toBeLessThan(400);
      unmount();
    }
  });

  it('shares live node presence across markdown and plain chat citations and opens the terminal independently', async () => {
    const online: machinesApi.MachineListItem = {
      serverId: 'dual', nodeId: '6000000001', refName: 'dual', displayName: 'Dual',
      online: true, execEnabled: true, accessRole: 'owner',
      capabilities: [REMOTE_DESKTOP_CAPABILITY, MACHINE_TERMINAL_CAPABILITY],
    };
    const offline = { ...online, online: false };
    const inventory = vi.spyOn(machinesApi, 'listControllableMachines').mockResolvedValue([online]);
    const primary = vi.fn();
    const terminal = vi.fn();
    const { container, unmount } = render(
      <ChatMachinePresenceProvider scope="account-a" onTerminalClick={terminal} terminalLabel="打开终端">
        <ChatMarkdown text="[RemoteDesktop: Dual | id=6000000001]" onRemoteDesktopClick={primary} />
        {renderRemoteDesktopAction({ targetId: 'dual', content: 'Dual', onRemoteDesktopClick: primary })}
        <ChatMarkdown text="^^(7000000001)-(Unknown)" onRemoteDesktopClick={primary} />
      </ChatMachinePresenceProvider>,
    );
    try {
      await waitFor(() => expect(container.querySelectorAll('.chat-remote-desktop-chip.is-online')).toHaveLength(2));
      expect(inventory).toHaveBeenCalledTimes(1);
      expect(container.querySelectorAll('.chat-remote-desktop-chip.is-unknown')).toHaveLength(1);
      const terminalButtons = container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-machine-terminal-btn"]');
      expect(terminalButtons).toHaveLength(2);
      expect(terminalButtons[0]?.getAttribute('aria-label')).toBe('打开终端: Dual');
      fireEvent.click(terminalButtons[0]!);
      expect(terminal).toHaveBeenCalledWith('6000000001');
      expect(primary).not.toHaveBeenCalled();
      fireEvent.click(container.querySelector('.chat-remote-desktop-chip')!);
      expect(primary).toHaveBeenCalledWith('6000000001');
      expect(terminal).toHaveBeenCalledTimes(1);
      expect(domNodeToPlainText(container)).not.toContain('打开终端');
      inventory.mockResolvedValue([offline]);
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(container.querySelectorAll('.chat-remote-desktop-chip.is-offline')).toHaveLength(2));
      expect(container.querySelectorAll('[data-testid="chat-machine-terminal-btn"]')).toHaveLength(0);
      expect(inventory).toHaveBeenCalledTimes(2);
      inventory.mockResolvedValue([{ ...online, accessRole: 'viewer' }]);
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(container.querySelectorAll('.chat-remote-desktop-chip.is-online')).toHaveLength(2));
      expect(container.querySelectorAll('[data-testid="chat-machine-terminal-btn"]')).toHaveLength(0);
    } finally {
      unmount();
      inventory.mockRestore();
    }
  });

  it('renders [RemoteDesktop: <name> | id=<id>] tags in prose and codespans as clickable remote-desktop chips', () => {
    const onRemoteDesktopClick = vi.fn();
    const onPathClick = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text={[
          '连接到 [RemoteDesktop: Mac Studio | id=6000000001]，也可用 `[RemoteDesktop: Prod Win | id=srv_win_01]`。',
        ].join('\n\n')}
        serverId="srv-1"
        onPathClick={onPathClick}
        onRemoteDesktopClick={onRemoteDesktopClick}
      />,
    );

    const chips = Array.from(container.querySelectorAll('.chat-remote-desktop-chip'));
    expect(chips).toHaveLength(2);
    expect(chips[0]?.textContent).toContain('Mac Studio');
    expect(chips[1]?.textContent).toContain('Prod Win');
    expect(chips[0]?.textContent).not.toContain('[RemoteDesktop:');

    fireEvent.click(chips[0]!);
    fireEvent.click(chips[1]!);
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(1, '6000000001');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(2, 'srv_win_01');
    expect(onPathClick).not.toHaveBeenCalled();
  });

  it('renders ^^(<id>)-(<name>), ^^(<id>), balanced-paren ^^(<id>)-(<name>), and codespans as chips while keeping malformed ^^(...) literal', () => {
    const onRemoteDesktopClick = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text={[
          '连接到 ^^(9535523706)-(211)、^^(6000000002)、^^(5338050480)-(Host (win)) 与 `^^(9535523706)-(211)` 以及 `^^(6000000003)`。',
          '',
          '非法片段保持纯文本：^^(bad id) 和 ^^() 与 ^^。',
        ].join('\n')}
        serverId="srv-1"
        onRemoteDesktopClick={onRemoteDesktopClick}
      />,
    );

    const chips = Array.from(container.querySelectorAll('.chat-remote-desktop-chip'));
    expect(chips.map((c) => c.textContent?.trim())).toEqual([
      '211',
      '6000000002',
      'Host (win)',
      '211',
      '6000000003',
    ]);
    expect(container.textContent).toContain('^^(bad id)');
    expect(container.textContent).toContain('^^()');

    fireEvent.click(chips[0]!);
    fireEvent.click(chips[1]!);
    fireEvent.click(chips[2]!);
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(1, '9535523706');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(2, '6000000002');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(3, '5338050480');
  });

  it('keeps ^^(...) with pipes and [RemoteDesktop: ...] intact inside GFM tables', () => {
    const onRemoteDesktopClick = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text={[
          '| Host | Inline |',
          '| --- | --- |',
          '| ^^(9535523706)-(A | B) | `^^(5338050480)-(Host (win))` |',
        ].join('\n')}
        onRemoteDesktopClick={onRemoteDesktopClick}
      />,
    );
    const rdChips = Array.from(container.querySelectorAll('.chat-remote-desktop-chip'));
    expect(rdChips.map((el) => el.textContent?.trim())).toEqual(['A | B', 'Host (win)']);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(container.querySelectorAll('tbody td')).toHaveLength(2);
  });

  it('keeps single-chip rendering intact when display names contain Markdown punctuation or unmatched parens across prose, [RemoteDesktop: ...], and tables', () => {
    const onRemoteDesktopClick = vi.fn();
    const { container } = render(
      <ChatMarkdown
        text={[
          'See ^^(9535523706)-(Host *prod*) and [RemoteDesktop: Host _dev_ | id=5338050480] and ^^(6000000003)-(Host \uFF08west) and ^^(6000000004)-(Host `tag` ~~old~~ [a](b)) beside *normal*!',
          '',
          '| Host | Note |',
          '| --- | --- |',
          '| ^^(9535523706)-(Host *prod* | lab) | ok |',
        ].join('\n')}
        onRemoteDesktopClick={onRemoteDesktopClick}
      />,
    );

    const chips = Array.from(container.querySelectorAll('.chat-remote-desktop-chip'));
    expect(chips.map((el) => el.textContent?.trim())).toEqual([
      'Host *prod*',
      'Host _dev_',
      'Host \uFF08west',
      'Host `tag` ~~old~~ [a](b)',
      'Host *prod* | lab',
    ]);
    expect(chips[0]?.getAttribute('data-copy-text')).toBe('^^(9535523706)-(Host *prod*)');
    expect(chips[1]?.getAttribute('data-copy-text')).toBe('^^(5338050480)-(Host _dev_)');
    expect(chips[2]?.getAttribute('data-copy-text')).toBe('^^(6000000003)-(Host \uFF08west)');
    // Normal Markdown outside references still renders normally, without leaking split note fragments
    expect(Array.from(container.querySelectorAll('em')).map((el) => el.textContent)).toEqual(['normal']);

    fireEvent.click(chips[0]!);
    fireEvent.click(chips[1]!);
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(1, '9535523706');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(2, '5338050480');
  });

  it('keeps [RemoteDesktop: ...] and [CloudDoc: ...] intact inside GFM tables without splitting or dropping trailing columns or paragraphs', () => {
    const onRemoteDesktopClick = vi.fn();
    const onCloudDocClick = vi.fn();
    const text = [
      '| 节点 | API 昨日峰值 | 实际流量 | 95 计费 | 差异 | 实际 vs API 差值与原因 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| [RemoteDesktop: .201 | id=4366907558] | **3,365.7~3,391.2M / 633~733M** | 3,391.2M | 733M | ~10%~20% | 接口限流导致差值 |',
      '| `[RemoteDesktop: .244 | id=3235304103]` | [CloudDoc: 报告.xlsx | id=cdoc_123456] | 1,200M | 400M | 0% | 跨省调拨波动 |',
      '### 紧邻表后小节：汇总说明完整保留，不应被截断',
      '',
      '后续段落：汇总说明完整保留，不应被截断。',
    ].join('\n');

    const { container } = render(
      <ChatMarkdown
        text={text}
        onRemoteDesktopClick={onRemoteDesktopClick}
        onCloudDocClick={onCloudDocClick}
      />,
    );

    expect(container.querySelector('table')).not.toBeNull();
    const headerCells = Array.from(container.querySelectorAll('thead th'));
    expect(headerCells).toHaveLength(6);

    const rows = Array.from(container.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.querySelectorAll('td')).toHaveLength(6);
    }
    expect(rows[0]!.querySelectorAll('td')[5]!.textContent).toBe('接口限流导致差值');
    expect(rows[1]!.querySelectorAll('td')[5]!.textContent).toBe('跨省调拨波动');

    expect(container.querySelector('h3.chat-heading')?.textContent).toBe('紧邻表后小节：汇总说明完整保留，不应被截断');
    const paragraphs = Array.from(container.querySelectorAll('p'));
    expect(paragraphs.some((p) => p.textContent === '后续段落：汇总说明完整保留，不应被截断。')).toBe(true);

    expect(container.querySelectorAll('del')).toHaveLength(0);
    expect(rows[0]!.querySelectorAll('td')[1]!.textContent).toBe('3,365.7~3,391.2M / 633~733M');
    expect(rows[0]!.querySelectorAll('td')[4]!.textContent).toBe('~10%~20%');

    const rdChips = Array.from(container.querySelectorAll('.chat-remote-desktop-chip'));
    expect(rdChips).toHaveLength(2);
    expect(rdChips.map((el) => el.textContent)).toEqual(expect.arrayContaining(['.201', '.244']));
    const cloudChips = Array.from(container.querySelectorAll('.chat-cloud-doc-chip'));
    expect(cloudChips).toHaveLength(1);
    expect(cloudChips[0]!.textContent).toContain('报告.xlsx');

    fireEvent.click(rdChips[0]!);
    fireEvent.click(rdChips[1]!);
    fireEvent.click(cloudChips[0]!);
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(1, '4366907558');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(2, '3235304103');
    expect(onCloudDocClick).toHaveBeenCalledWith('cdoc_123456');
  });

  it('handles GFM table citation edge cases (headers, pre-escaped pipes, unclosed backticks, invalid double-pipes, bodyless tables)', () => {
    const onRemoteDesktopClick = vi.fn();
    const onCloudDocClick = vi.fn();
    const edgeTable = [
      '| [RemoteDesktop: 主控 | id=node_hdr] | [CloudDoc: 汇总.docx | id=cdoc_hdr1] | 说明 |',
      '| --- | --- | --- |',
      '| [CloudDoc: 报表.xlsx | id=cdoc_row1] | [RemoteDesktop: .202 \\| id=4366907559] | 同行双引用及已转义 |',
      '| `未闭合反引号 | [RemoteDesktop: .205 | id=4366907562] | 末列完整 |',
      '> 表一结束引用首字不丢失',
      '',
      '| [RemoteDesktop: 无表体 | id=node_nobody] | [CloudDoc: 仅表头.md | id=cdoc_nobody] |',
      '| --- | --- |',
      '### 无表体表格后标题完整',
    ].join('\n');

    const { container } = render(
      <ChatMarkdown
        text={edgeTable}
        onRemoteDesktopClick={onRemoteDesktopClick}
        onCloudDocClick={onCloudDocClick}
      />,
    );

    const tables = Array.from(container.querySelectorAll('table'));
    expect(tables).toHaveLength(2);

    expect(tables[0]!.querySelectorAll('thead th')).toHaveLength(3);
    const t0Rows = Array.from(tables[0]!.querySelectorAll('tbody tr'));
    expect(t0Rows).toHaveLength(2);
    expect(t0Rows[0]!.querySelectorAll('td')).toHaveLength(3);
    expect(t0Rows[1]!.querySelectorAll('td')).toHaveLength(3);
    expect(t0Rows[1]!.querySelectorAll('td')[2]!.textContent).toBe('末列完整');

    expect(tables[1]!.querySelectorAll('thead th')).toHaveLength(2);
    expect(tables[1]!.querySelectorAll('tbody tr')).toHaveLength(0);

    expect(container.querySelector('blockquote.chat-blockquote')?.textContent).toContain('表一结束引用首字不丢失');
    expect(container.querySelector('h3.chat-heading')?.textContent).toBe('无表体表格后标题完整');

    const rdChips = Array.from(container.querySelectorAll('.chat-remote-desktop-chip'));
    const cloudChips = Array.from(container.querySelectorAll('.chat-cloud-doc-chip'));
    expect(rdChips).toHaveLength(4);
    expect(cloudChips).toHaveLength(3);

    fireEvent.click(rdChips[0]!);
    fireEvent.click(rdChips[1]!);
    fireEvent.click(rdChips[2]!);
    fireEvent.click(rdChips[3]!);
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(1, 'node_hdr');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(2, '4366907559');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(3, '4366907562');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(4, 'node_nobody');

    // Invalid double-pipe tags (both RemoteDesktop and CloudDoc) must NOT be escaped across pipes
    const invalidDoublePipe = [
      '| 目标 | 状态 | 备注 |',
      '| --- | --- | --- |',
      '| [RemoteDesktop: a | b | id=1] | ok | tail |',
      '| [CloudDoc: doc | id=cdoc_1|extra] | ok | tail2 |',
      '| [CloudDoc: a | b | id=cdoc_2] | ok | tail3 |',
    ].join('\n');
    const invalidRendered = render(
      <ChatMarkdown
        text={invalidDoublePipe}
        onRemoteDesktopClick={onRemoteDesktopClick}
        onCloudDocClick={onCloudDocClick}
      />,
    );
    expect(invalidRendered.container.querySelectorAll('.chat-remote-desktop-chip')).toHaveLength(0);
    expect(invalidRendered.container.querySelectorAll('.chat-cloud-doc-chip')).toHaveLength(0);
    const invalidRows = Array.from(invalidRendered.container.querySelectorAll('tbody tr'));
    expect(invalidRows).toHaveLength(3);
    expect(Array.from(invalidRows[0]!.querySelectorAll('td')).map((td) => td.textContent)).toEqual(['[RemoteDesktop: a', 'b', 'id=1]']);
    expect(Array.from(invalidRows[1]!.querySelectorAll('td')).map((td) => td.textContent)).toEqual(['[CloudDoc: doc', 'id=cdoc_1', 'extra]']);
    expect(Array.from(invalidRows[2]!.querySelectorAll('td')).map((td) => td.textContent)).toEqual(['[CloudDoc: a', 'b', 'id=cdoc_2]']);

    // Multiline split across table rows must never be protected across line boundaries
    const crossLineInvalid = [
      '| 目标 | 状态 |',
      '| --- | --- |',
      '| [CloudDoc: | row1 |',
      '| doc.md | id=cdoc_ml] |',
    ].join('\n');
    const crossLineRendered = render(<ChatMarkdown text={crossLineInvalid} onCloudDocClick={onCloudDocClick} />);
    expect(crossLineRendered.container.querySelectorAll('.chat-cloud-doc-chip')).toHaveLength(0);
    const crossLineRows = Array.from(crossLineRendered.container.querySelectorAll('tbody tr'));
    expect(crossLineRows).toHaveLength(2);
    expect(crossLineRows[0]!.querySelectorAll('td')[0]!.textContent).toBe('[CloudDoc:');
    expect(crossLineRows[1]!.querySelectorAll('td')[0]!.textContent).toBe('doc.md');
  });

  it('does not parse single-tilde ranges as strikethrough while preserving double-tilde <del> in finalized and streaming text', () => {
    const text = '范围 **3,365.7~3,391.2M / 633~733M**，波动 ~10%~20%，保留 ~~已删除~~ 语义。';
    const { container } = render(<ChatMarkdown text={text} />);
    const dels = Array.from(container.querySelectorAll('del'));
    expect(dels.map((d) => d.textContent)).toEqual(['已删除']);
    expect(container.querySelector('strong')?.textContent).toBe('3,365.7~3,391.2M / 633~733M');
    expect(container.textContent).toContain('~10%~20%');

    const streamingRendered = render(<ChatMarkdown text="流式 ~1~2 ~~删除中" streaming={true} />);
    expect(Array.from(streamingRendered.container.querySelectorAll('del')).map((d) => d.textContent)).toEqual(['删除中']);
    expect(streamingRendered.container.textContent).toContain('~1~2');
  });

  it('renders reported domains as direct https links in plain text and codespans without download buttons', () => {
    const domains = [
      'speed.cloudflare.com',
      'speedtest.tele2.net',
      'proof.ovh.net',
      'api.ipify.org',
      'ip-api.com',
      'whois.pconline.com.cn',
      'slardar-Cd.feishu.cn',
      'store.steampowered.com',
      'uplb.115.com',
      'gateway.icloud.com',
      'p3-pc-sign.douyinpic.com',
      'weibo.com',
      'p1.img.cctvpic.com',
      'pcauto.com.cn',
    ];
    const plainText = [
      '测速与公网探测：speed.cloudflare.com、speedtest.tele2.net、proof.ovh.net、api.ipify.org、ip-api.com、whois.pconline.com.cn',
      '/opt/mimic/ 伪装白名单 Host：slardar-Cd.feishu.cn、store.steampowered.com、uplb.115.com、gateway.icloud.com、p3-pc-sign.douyinpic.com、weibo.com、p1.img.cctvpic.com、pcauto.com.cn',
    ].join('\n\n');

    const plainRendered = render(
      <ChatMarkdown text={plainText} onPathClick={() => {}} onDownload={() => {}} onUrlClick={() => {}} />,
    );
    expect(plainRendered.container.querySelectorAll('.chat-dl-btn')).toHaveLength(0);
    expect(plainRendered.container.querySelectorAll('.chat-path-link')).toHaveLength(0);
    const plainLinks = Array.from(plainRendered.container.querySelectorAll('.chat-external-link')) as HTMLAnchorElement[];
    expect(plainLinks.map((a) => ({ text: a.textContent, href: a.getAttribute('href') }))).toEqual(
      domains.map((d) => ({ text: d, href: `https://${d}` })),
    );

    const backtickText = domains.map((d) => `\`${d}\``).join('、') + ' `/opt/mimic/`';
    const backtickRendered = render(
      <ChatMarkdown text={backtickText} onPathClick={() => {}} onDownload={() => {}} onUrlClick={() => {}} />,
    );
    expect(backtickRendered.container.querySelectorAll('.chat-dl-btn')).toHaveLength(0);
    expect(backtickRendered.container.querySelectorAll('.chat-path-link')).toHaveLength(0);
    const backtickLinks = Array.from(backtickRendered.container.querySelectorAll('.chat-external-link')) as HTMLAnchorElement[];
    expect(backtickLinks.map((a) => ({ text: a.textContent, href: a.getAttribute('href') }))).toEqual(
      domains.map((d) => ({ text: d, href: `https://${d}` })),
    );
  });

  it('produces zero download buttons or web domain links for versions, IPs, emails, directories, and code expressions', () => {
    const nonEmailMarkdown = [
      '| 项目 | 版本 | 内核 |',
      '| --- | --- | --- |',
      '| 系统 / 内核 | CentOS 7.9 / 3.10.0-1160 | CentOS 7.9 定制 / 5.4.199-200（支持 BBR + 高吞吐 NFQUEUE） |',
      '',
      '目录 `/opt/mimic/` `/var/log/` 版本 v1.2.3 `v1.2.3` Node 24.16 IP 192.168.1.1 127.0.0.1:8080',
      '代码 console.log `console.log` process.env `process.env` foo.bar `foo.bar`',
    ].join('\n');

    const nonEmail = render(
      <ChatMarkdown text={nonEmailMarkdown} onPathClick={() => {}} onDownload={() => {}} onUrlClick={() => {}} />,
    );
    expect(nonEmail.container.querySelectorAll('.chat-dl-btn')).toHaveLength(0);
    expect(nonEmail.container.querySelectorAll('.chat-external-link')).toHaveLength(0);
    expect(nonEmail.container.querySelectorAll('.chat-path-link')).toHaveLength(0);

    const emailRendered = render(
      <ChatMarkdown
        text={'邮箱 user@example.com root@198.51.100.95 `user@example.com` `root@198.51.100.95`'}
        onPathClick={() => {}}
        onDownload={() => {}}
        onUrlClick={() => {}}
      />,
    );
    expect(emailRendered.container.querySelectorAll('.chat-dl-btn')).toHaveLength(0);
    expect(emailRendered.container.querySelectorAll('.chat-path-link')).toHaveLength(0);
    const nonMailtoLinks = Array.from(emailRendered.container.querySelectorAll('.chat-external-link'))
      .filter((a) => !(a.getAttribute('href') ?? '').startsWith('mailto:'));
    expect(nonMailtoLinks).toHaveLength(0);
  });

  it('preserves file links and download buttons for real file references without web-link hijacking', () => {
    const onDownload = vi.fn();
    const text = [
      '/home/dev/Desktop/拼团经济模型v1.0.docx',
      '查看 ./README.md、report.pdf、foo-bar.ts、src/app.tsx:42:7、结果.pdf、[报告](dist/报告.pdf)、`./dist/report.pdf`、run.sh、main.rs、script.py',
    ].join('\n\n');

    const { container } = render(
      <ChatMarkdown text={text} onPathClick={() => {}} onDownload={onDownload} onUrlClick={() => {}} />,
    );
    expect(container.querySelectorAll('.chat-external-link')).toHaveLength(0);
    const dlButtons = Array.from(container.querySelectorAll('.chat-dl-btn')) as HTMLButtonElement[];
    expect(dlButtons).toHaveLength(11);
    fireEvent.click(dlButtons[0]!);
    expect(onDownload.mock.calls.length).toBeGreaterThanOrEqual(1);
    for (const btn of dlButtons.slice(1)) fireEvent.click(btn);
    expect(onDownload.mock.calls.map(([p]) => p)).toEqual([
      '/home/dev/Desktop/拼团经济模型v1.0.docx',
      './README.md',
      'report.pdf',
      'foo-bar.ts',
      'src/app.tsx',
      '结果.pdf',
      'dist/报告.pdf',
      './dist/report.pdf',
      'run.sh',
      'main.rs',
      'script.py',
    ]);
  });

  it('preserves full POSIX/Windows paths with CJK punctuation, spaced backtick filenames, and same-paragraph domains while blocking domain.photography and UNC', () => {
    const onPathClick = vi.fn();
    const onDownload = vi.fn();
    const onUrlClick = vi.fn();
    const text = [
      '查看 /home/user/报告、总表.pdf、C:\\Users\\dev\\Downloads\\报告、总表.pdf、`quarterly report.pdf`',
      '访问 speed.cloudflare.com 和 whois.pconline.com.cn，忽略 domain.photography/report.pdf、example.com/report.pdf 与 \\\\host\\share\\report.pdf。',
    ].join('\n\n');

    const { container } = render(
      <ChatMarkdown
        text={text}
        onPathClick={onPathClick}
        onDownload={onDownload}
        onUrlClick={onUrlClick}
      />,
    );

    const pathLinks = Array.from(container.querySelectorAll('.chat-path-link')) as HTMLElement[];
    expect(pathLinks.map((n) => n.textContent)).toEqual([
      '/home/user/报告、总表.pdf',
      String.raw`C:\Users\dev\Downloads\报告、总表.pdf`,
      'quarterly report.pdf',
    ]);
    for (const link of pathLinks) fireEvent.click(link);
    expect(onPathClick.mock.calls.map(([p]) => p)).toEqual([
      '/home/user/报告、总表.pdf',
      String.raw`C:\Users\dev\Downloads\报告、总表.pdf`,
      'quarterly report.pdf',
    ]);

    const dlButtons = Array.from(container.querySelectorAll('.chat-dl-btn')) as HTMLButtonElement[];
    expect(dlButtons).toHaveLength(3);
    for (const btn of dlButtons) fireEvent.click(btn);
    expect(onDownload.mock.calls.map(([p]) => p)).toEqual([
      '/home/user/报告、总表.pdf',
      String.raw`C:\Users\dev\Downloads\报告、总表.pdf`,
      'quarterly report.pdf',
    ]);

    const extLinks = Array.from(container.querySelectorAll('.chat-external-link')) as HTMLAnchorElement[];
    expect(extLinks.map((a) => ({ text: a.textContent, href: a.getAttribute('href') }))).toEqual([
      { text: 'speed.cloudflare.com', href: 'https://speed.cloudflare.com' },
      { text: 'whois.pconline.com.cn', href: 'https://whois.pconline.com.cn' },
      { text: 'example.com/report.pdf', href: 'https://example.com/report.pdf' },
    ]);
    for (const link of extLinks) fireEvent.click(link);
    expect(onUrlClick.mock.calls.map(([u]) => u)).toEqual([
      'https://speed.cloudflare.com',
      'https://whois.pconline.com.cn',
      'https://example.com/report.pdf',
    ]);
  });

  it('preserves spaced explicit local paths with domain-named directories while direct-linking domains after directory prose', () => {
    const onPathClick = vi.fn();
    const onDownload = vi.fn();
    const onUrlClick = vi.fn();
    const text = [
      '/home/user/Copy of example.com/report.pdf',
      '`/home/user/Copy of example.com/report.pdf`',
      '/opt/mimic/ 伪装白名单 Host：slardar-Cd.feishu.cn、store.steampowered.com',
    ].join('\n\n');

    const { container } = render(
      <ChatMarkdown
        text={text}
        onPathClick={onPathClick}
        onDownload={onDownload}
        onUrlClick={onUrlClick}
      />,
    );

    const pathLinks = Array.from(container.querySelectorAll('.chat-path-link')) as HTMLElement[];
    expect(pathLinks.map((n) => n.textContent)).toEqual([
      '/home/user/Copy of example.com/report.pdf',
      '/home/user/Copy of example.com/report.pdf',
    ]);
    for (const link of pathLinks) fireEvent.click(link);
    expect(onPathClick.mock.calls.map(([p]) => p)).toEqual([
      '/home/user/Copy of example.com/report.pdf',
      '/home/user/Copy of example.com/report.pdf',
    ]);

    const dlButtons = Array.from(container.querySelectorAll('.chat-dl-btn')) as HTMLButtonElement[];
    expect(dlButtons).toHaveLength(2);
    for (const btn of dlButtons) fireEvent.click(btn);
    expect(onDownload.mock.calls.map(([p]) => p)).toEqual([
      '/home/user/Copy of example.com/report.pdf',
      '/home/user/Copy of example.com/report.pdf',
    ]);

    const extLinks = Array.from(container.querySelectorAll('.chat-external-link')) as HTMLAnchorElement[];
    expect(extLinks.map((a) => ({ text: a.textContent, href: a.getAttribute('href') }))).toEqual([
      { text: 'slardar-Cd.feishu.cn', href: 'https://slardar-Cd.feishu.cn' },
      { text: 'store.steampowered.com', href: 'https://store.steampowered.com' },
    ]);

    const curlRendered = render(
      <ChatMarkdown
        text="`/usr/bin/curl https://example.com/report.pdf`"
        onPathClick={vi.fn()}
        onDownload={vi.fn()}
        onUrlClick={onUrlClick}
      />,
    );
    expect(curlRendered.container.querySelectorAll('.chat-path-link')).toHaveLength(0);
    expect(curlRendered.container.querySelectorAll('.chat-dl-btn')).toHaveLength(0);
    const curlLinks = Array.from(curlRendered.container.querySelectorAll('.chat-external-link')) as HTMLAnchorElement[];
    expect(curlLinks.map((a) => ({ text: a.textContent, href: a.getAttribute('href') }))).toEqual([
      { text: 'https://example.com/report.pdf', href: 'https://example.com/report.pdf' },
    ]);
    fireEvent.click(curlLinks[0]!);
    expect(onUrlClick).toHaveBeenCalledWith('https://example.com/report.pdf');

    const cjkColonPath = render(
      <ChatMarkdown
        text="查看 `/home/user/报告：最终稿.pdf`"
        onPathClick={onPathClick}
        onDownload={onDownload}
      />,
    );
    const cjkColonLinks = Array.from(cjkColonPath.container.querySelectorAll('.chat-path-link'));
    const cjkColonDls = Array.from(cjkColonPath.container.querySelectorAll('.chat-dl-btn'));
    expect(cjkColonLinks.map((el) => el.textContent)).toEqual(['/home/user/报告：最终稿.pdf']);
    expect(cjkColonDls).toHaveLength(1);
    onPathClick.mockClear();
    onDownload.mockClear();
    fireEvent.click(cjkColonLinks[0]!);
    fireEvent.click(cjkColonDls[0]!);
    expect(onPathClick).toHaveBeenCalledWith('/home/user/报告：最终稿.pdf');
    expect(onDownload).toHaveBeenCalledWith('/home/user/报告：最终稿.pdf');

    onUrlClick.mockClear();
    const backtickMimicRendered = render(
      <ChatMarkdown
        text="`/opt/mimic/ 伪装白名单 Host：slardar-Cd.feishu.cn、store.steampowered.com`"
        onPathClick={vi.fn()}
        onDownload={vi.fn()}
        onUrlClick={onUrlClick}
      />,
    );
    expect(backtickMimicRendered.container.querySelectorAll('.chat-path-link')).toHaveLength(0);
    expect(backtickMimicRendered.container.querySelectorAll('.chat-dl-btn')).toHaveLength(0);
    const backtickMimicLinks = Array.from(backtickMimicRendered.container.querySelectorAll('.chat-external-link')) as HTMLAnchorElement[];
    expect(backtickMimicLinks.map((a) => ({ text: a.textContent, href: a.getAttribute('href') }))).toEqual([
      { text: 'slardar-Cd.feishu.cn', href: 'https://slardar-Cd.feishu.cn' },
      { text: 'store.steampowered.com', href: 'https://store.steampowered.com' },
    ]);

    const backtickHostPathRendered = render(
      <ChatMarkdown
        text="`Host：slardar-Cd.feishu.cn/report.pdf`"
        onPathClick={vi.fn()}
        onDownload={vi.fn()}
        onUrlClick={onUrlClick}
      />,
    );
    expect(backtickHostPathRendered.container.querySelectorAll('.chat-path-link')).toHaveLength(0);
    expect(backtickHostPathRendered.container.querySelectorAll('.chat-dl-btn')).toHaveLength(0);
    const backtickHostPathLinks = Array.from(backtickHostPathRendered.container.querySelectorAll('.chat-external-link')) as HTMLAnchorElement[];
    expect(backtickHostPathLinks.map((a) => ({ text: a.textContent, href: a.getAttribute('href') }))).toEqual([
      { text: 'slardar-Cd.feishu.cn/report.pdf', href: 'https://slardar-Cd.feishu.cn/report.pdf' },
    ]);

    const brainLocalPaths = render(
      <ChatMarkdown
        text={'/tmp/报告：最终版.pdf\n\n/opt/app/example.com/config.json'}
        onPathClick={onPathClick}
        onDownload={onDownload}
      />,
    );
    expect(
      Array.from(brainLocalPaths.container.querySelectorAll('.chat-path-link')).map((el) => el.textContent),
    ).toEqual(['/tmp/报告：最终版.pdf', '/opt/app/example.com/config.json']);
    expect(brainLocalPaths.container.querySelectorAll('.chat-dl-btn')).toHaveLength(2);
  });

  describe('streaming throttle timing', () => {
    afterEach(() => {
      cleanup();
      vi.useRealTimers();
    });

    it('commits streaming updates synchronously once the refresh window has elapsed', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const { container, rerender } = render(<ChatMarkdown text="**first**" streaming />);
      expect(container.textContent).toContain('first');

      vi.advanceTimersByTime(STREAMING_MARKDOWN_REFRESH_MS);
      rerender(<ChatMarkdown text="**first** **second**" streaming />);
      expect(container.textContent).toContain('second');
    });

    it('coalesces burst chunks inside the refresh interval and flushes the trailing chunk at the deadline', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const { container, rerender } = render(<ChatMarkdown text="start" streaming />);

      act(() => {
        vi.advanceTimersByTime(10);
      });
      rerender(<ChatMarkdown text="start **chunk1**" streaming />);
      expect(container.textContent).toContain('chunk1');

      act(() => {
        vi.advanceTimersByTime(20);
      });
      rerender(<ChatMarkdown text="start **chunk1** **chunk2**" streaming />);

      act(() => {
        vi.advanceTimersByTime(20);
      });
      rerender(<ChatMarkdown text="start **chunk1** **chunk2** **tail**" streaming />);
      expect(container.textContent).not.toContain('tail');

      act(() => {
        vi.advanceTimersByTime(STREAMING_MARKDOWN_REFRESH_MS - 41);
      });
      expect(container.textContent).not.toContain('tail');

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(container.textContent).toContain('tail');
    });

    it('cancels any pending throttle timer and commits immediately when streaming ends', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const { container, rerender } = render(<ChatMarkdown text="start" streaming />);
      rerender(<ChatMarkdown text="start **first**" streaming />);
      expect(container.textContent).toContain('first');

      act(() => {
        vi.advanceTimersByTime(20);
      });
      rerender(<ChatMarkdown text="start **first** **pending**" streaming />);
      expect(container.textContent).not.toContain('pending');

      rerender(<ChatMarkdown text="start **first** **final**" streaming={false} />);
      expect(container.textContent).toContain('final');
      expect(container.textContent).not.toContain('pending');

      act(() => {
        vi.advanceTimersByTime(STREAMING_MARKDOWN_REFRESH_MS * 2);
      });
      expect(container.textContent).toContain('final');
      expect(container.textContent).not.toContain('pending');
    });
  });

  describe('URI scheme allowlist (P1-5)', () => {
    it.each([
      ['javascript scheme', '[click me](javascript:alert(1))', 'click me'],
      ['leading whitespace javascript', '[ws](  javascript:alert(1))', 'ws'],
      ['newline entity obfuscation', '[nl](java&#x0a;script:alert(1))', 'nl'],
      ['tab entity obfuscation', '[tab](java&#x09;script:alert(1))', 'tab'],
      ['colon entity obfuscation', '[colon](javascript&#x3a;alert(1))', 'colon'],
      ['DATA html URI', '[data](DATA:text/html,<script>alert(1)</script>)', 'data'],
      ['vbscript URI', '[vbs](vbscript:msgbox(1))', 'vbs'],
      ['remote file URI', '[file](file://evil.example/etc/passwd)', 'file'],
      ['percent-encoded javascript', '[enc](%6A%61%76%61%73%63%72%69%70%74%3Aalert(1))', 'enc'],
    ])('renders unsafe %s as inert span even when onUrlClick is omitted', (_name, markdown, label) => {
      const { container } = render(<ChatMarkdown text={markdown} />);
      expect(container.querySelector('a')).toBeNull();
      expect(container.querySelector('span.chat-unsafe-link')?.textContent).toBe(label);
    });

    it('never renders an anchor for local file:/// URIs when path handler is omitted', () => {
      const { container } = render(<ChatMarkdown text="[passwd](file:///etc/passwd)" />);
      expect(container.querySelector('a')).toBeNull();
      expect(container.textContent).toContain('passwd');
    });

    it('blocks unsafe markdown image schemes while preserving http/https/mailto links and typed callbacks', () => {
      const onPathClick = vi.fn();
      const onCloudDocClick = vi.fn();
      const onOpenLocalWebPreview = vi.fn();

      const { container } = render(
        <ChatMarkdown
          text={[
            '[ext](https://example.com/ok?a=1)',
            '[plainhttp](http://example.com/plain)',
            '[mail](mailto:sec@im.codes)',
            '[localapp](http://127.0.0.1:8787/docs)',
            '[file](./README.md)',
            '![badimg](javascript:alert(1))',
            '![badhtml](data:text/html,<script>alert(1)</script>)',
            '[Doc](cdoc_abc123)',
          ].join(' ')}
          onPathClick={onPathClick}
          onCloudDocClick={onCloudDocClick}
          onOpenLocalWebPreview={onOpenLocalWebPreview}
        />,
      );

      const anchors = Array.from(container.querySelectorAll('a'));
      expect(anchors.map((a) => a.getAttribute('href'))).toEqual([
        'https://example.com/ok?a=1',
        'http://example.com/plain',
        'mailto:sec@im.codes',
        'http://127.0.0.1:8787/docs',
      ]);
      expect(container.querySelector('img')).toBeNull();
      expect(container.querySelectorAll('span.chat-unsafe-link')).toHaveLength(2);
      expect(container.querySelector('.chat-path-link')?.textContent).toBe('file');
      expect(container.querySelector('.chat-loopback-link')).not.toBeNull();
      expect(container.querySelector('.chat-cloud-doc-link')?.textContent).toContain('Doc');
    });

    it('preserves an ordinary protocol-relative Markdown link and image using normalized https:// while rejecting malformed refs and SVG data images', () => {
      const onUrlClick = vi.fn();
      const { container } = render(
        <ChatMarkdown
          text={[
            '[CDN Docs](//cdn.example.com/docs?v=1#top)',
            '![CDN Logo](//cdn.example.com/logo.png)',
            '![SVG](data:image/svg+xml;base64,PHN2Zz4=)',
            '[Bad Triple](///etc/passwd)',
            '[Bad Backslash](//\\\\evil.example/x)',
          ].join(' ')}
          onUrlClick={onUrlClick}
        />,
      );

      const anchors = Array.from(container.querySelectorAll('a'));
      expect(anchors.map((a) => a.getAttribute('href'))).toEqual(['https://cdn.example.com/docs?v=1#top']);
      fireEvent.click(anchors[0]!);
      expect(onUrlClick).toHaveBeenCalledWith('https://cdn.example.com/docs?v=1#top');

      const imgs = Array.from(container.querySelectorAll('img'));
      expect(imgs.map((img) => img.getAttribute('src'))).toEqual(['https://cdn.example.com/logo.png']);
      expect(container.querySelectorAll('span.chat-unsafe-link')).toHaveLength(3);
    });
  });

  it('renders Copy and Quick Quote buttons after RemoteDesktop chips, handles clicks, and omits chrome buttons when copying rendered DOM', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const onRemoteDesktopClick = vi.fn();
    const onRemoteDesktopQuote = vi.fn();
    const { container, rerender } = render(
      <ChatMarkdown
        text={[
          '查看 [RemoteDesktop: Mac Studio | id=6000000001] 与 `[RemoteDesktop: Prod Win | id=srv_win_01]` 以及 ./report.html',
          '```ts\nconst ok = true;\n```',
        ].join('\n\n')}
        onPathClick={vi.fn()}
        onDownload={vi.fn()}
        onHtmlPreview={vi.fn()}
        onRemoteDesktopClick={onRemoteDesktopClick}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );

    const copyBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-remote-desktop-copy-btn"]'));
    const quoteBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-remote-desktop-quote-btn"]'));
    expect(copyBtns).toHaveLength(2);
    expect(quoteBtns).toHaveLength(2);
    expect(copyBtns[0]?.getAttribute('data-copy-ignore')).toBe('true');
    expect(quoteBtns[0]?.getAttribute('data-copy-ignore')).toBe('true');

    await act(async () => {
      fireEvent.click(copyBtns[0]!);
    });
    expect(writeText).toHaveBeenCalledWith('^^(6000000001)-(Mac Studio)');
    await waitFor(() => expect(copyBtns[0]?.classList.contains('is-copied')).toBe(true));

    fireEvent.click(quoteBtns[1]!);
    expect(onRemoteDesktopQuote).toHaveBeenCalledWith('^^(srv_win_01)-(Prod Win)');
    expect(onRemoteDesktopClick).not.toHaveBeenCalled();

    // Plain DOM copy preserves citations and file path while stripping Copy/Quote/Download/Preview/CodeCopy glyphs
    expect(domNodeToPlainText(container)).toBe(
      '查看 ^^(6000000001)-(Mac Studio) 与 ^^(srv_win_01)-(Prod Win) 以及 ./report.html\n\nconst ok = true;',
    );

    // Fenced code blocks containing RemoteDesktop citations and downloadable/previewable file paths strip chrome buttons and preserve indentation & full citations
    rerender(
      <ChatMarkdown
        text={[
          '```sh',
          '  connect [RemoteDesktop: Mac Studio | id=6000000001]',
          '  ping ^^(5338050480)-(Host (win))',
          '    open ./report.html',
          '```',
        ].join('\n')}
        onPathClick={vi.fn()}
        onDownload={vi.fn()}
        onHtmlPreview={vi.fn()}
        onRemoteDesktopClick={onRemoteDesktopClick}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );
    expect(container.querySelector('pre code [data-testid="chat-remote-desktop-copy-btn"]')).not.toBeNull();
    expect(container.querySelector('pre code .chat-html-preview-btn')).not.toBeNull();
    expect(domNodeToPlainText(container)).toBe(
      'connect ^^(6000000001)-(Mac Studio)\n  ping ^^(5338050480)-(Host (win))\n    open ./report.html',
    );

    // Without onRemoteDesktopQuote (e.g. preview mode), quote button is omitted while copy button stays available even when chip click is disabled
    rerender(
      <ChatMarkdown
        text="查看 [RemoteDesktop: Mac Studio | id=6000000001]"
      />,
    );
    expect(container.querySelector('[data-testid="chat-remote-desktop-link"]')?.hasAttribute('disabled')).toBe(true);
    expect(container.querySelector('[data-testid="chat-remote-desktop-copy-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-remote-desktop-quote-btn"]')).toBeNull();
  });
});

describe('inline emStrong/del scan budget', () => {
  it('renders all bold spans in a dense 4.9k traffic comparison report with inline code, globs, <br>, and tokens', () => {
      const rows = Array.from({ length: 72 }, (_, idx) => {
        const i = idx + 1;
        return `- **项目 ${i}**：接口 \`macvlan4vr*\` / \`eth*\`、字段 \`snake_case_metric_${i}\` 与 [RemoteDesktop: node-${i} | id=node_${i}] 状态正常<br>**汇总 ${i}**：峰值 \`${100 + i}Mbps\`，波动 ~${i}ms`;
      });
      const md = `**总体结论**：全网链路稳定，以下为分项核对。\n\n${rows.join('\n')}`;
      expect(md.length).toBeGreaterThan(4500);
      expect(md.length).toBeLessThan(20_000);

      const { container } = render(<ChatMarkdown text={md} />);
      const strongs = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
      expect(strongs.length).toBe(145);
      expect(strongs[0]).toBe('总体结论');
      expect(strongs[strongs.length - 1]).toBe('汇总 72');
      expect(container.textContent).not.toContain('**');
    });

    it('renders all bold spans in a single dense <20k paragraph mixing snake_case, globs, codespans, <br>, and unparsed pipes', () => {
      const segments = Array.from({ length: 130 }, (_, idx) => {
        const i = idx + 1;
        return `**Metric_${i}** uses snake_case_key_${i}, eth* glob, macvlan4vr* link, \`code_${i}\`, | pipe_${i} |<br>and **Summary_${i}**`;
      });
      const singleParagraph = segments.join(' ');
      expect(singleParagraph.length).toBeGreaterThan(12_000);
      expect(singleParagraph.length).toBeLessThan(19_500);

      const { container } = render(<ChatMarkdown text={singleParagraph} />);
      const strongs = container.querySelectorAll('strong');
      expect(strongs.length).toBe(260);
      expect(container.textContent).not.toContain('**');
    });

    it('handles prevChar === "" at start of string for closed bold and unclosed leading delimiters', () => {
      const closed = render(<ChatMarkdown text="**lead** middle **tail**" />);
      expect(Array.from(closed.container.querySelectorAll('strong')).map((el) => el.textContent)).toEqual([
        'lead',
        'tail',
      ]);

      const unclosed = render(<ChatMarkdown text="*lead unclosed followed by **closed**" />);
      expect(Array.from(unclosed.container.querySelectorAll('strong')).map((el) => el.textContent)).toEqual([
        'closed',
      ]);
    });

    it('preserves paired ~~strikethrough~~ alongside single ~ ranges and stops adversarial backtracking cleanly', () => {
      const paired = render(<ChatMarkdown text="Range 1~5 and ~~removed~~ then **bold**" />);
      expect(paired.container.querySelector('del')?.textContent).toBe('removed');
      expect(paired.container.querySelector('strong')?.textContent).toBe('bold');
      expect(paired.container.textContent).toContain('1~5');

      const adversarialEm = '*a '.repeat(5000);
      const t0 = performance.now();
      const emRes = render(<ChatMarkdown text={adversarialEm} />);
      const emElapsed = performance.now() - t0;
      expect(emElapsed).toBeLessThan(250);
      expect(emRes.container.textContent).toContain('*a *a');

      const adversarialDel = '~~a '.repeat(5000);
      const t1 = performance.now();
      const delRes = render(<ChatMarkdown text={adversarialDel} />);
      const delElapsed = performance.now() - t1;
      expect(delElapsed).toBeLessThan(250);
      expect(delRes.container.querySelector('del')).toBeNull();
      expect(delRes.container.textContent).toContain('~~a ~~a');
    });

    it('renders dense bold spans reliably across streaming updates with cacheKey', () => {
      const fullLines = Array.from(
        { length: 60 },
        (_, idx) => `**条目 ${idx + 1}**：字段 foo_bar_${idx + 1}、\`code_${idx + 1}\`、**状态 ${idx + 1}**`,
      );
      const halfText = fullLines.slice(0, 30).join('\n\n');
      const fullText = fullLines.join('\n\n');

      const { container, rerender } = render(
        <ChatMarkdown text={halfText} streaming={true} cacheKey="dense-stream" />,
      );
      expect(container.querySelectorAll('strong').length).toBe(60);

      rerender(<ChatMarkdown text={fullText} streaming={false} cacheKey="dense-stream" />);
      expect(container.querySelectorAll('strong').length).toBe(120);
      expect(container.textContent).not.toContain('**');
    });

  it('renders bare <br>, <br/>, and <br /> as <br> elements while keeping attributed or other HTML as plain text', () => {
    const md = [
      '| 节点 | 带宽 |',
      '| --- | --- |',
      '| node-1 | peak `100M`<br>avg `50M`<br/>min `10M`<br />cap `120M` |',
      '',
      'Line one<BR />Line two <br onclick="alert(1)"> <img src=x onerror=alert(1)> <script>alert(1)</script>',
    ].join('\n');

    const { container } = render(<ChatMarkdown text={md} />);
    const tableCellBrs = container.querySelectorAll('td br');
    expect(tableCellBrs.length).toBe(3);
    expect(container.querySelectorAll('br').length).toBe(4);
    expect(container.textContent).not.toContain('<br>');
    expect(container.textContent).not.toContain('<br/>');
    expect(container.textContent).not.toContain('<br />');
    expect(container.textContent).toContain('<br onclick="alert(1)">');
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(container.textContent).toContain('<script>alert(1)</script>');
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });

  it('keeps tilde adjacent to backtick (~`3175M`) from inverting subsequent codespans', () => {
    const md = [
      '| 项目 | 值 | 备注 |',
      '| --- | --- | --- |',
      '| 峰值 | ~`3175M` | ~`4000M` 上限，波动 1~5ms |',
      '',
      'Summary: ~`3175M` vs ~~`delcode`~~ and ``~tilde`` and `a`~`b` plus `~3175M`',
    ].join('\n');

    const { container } = render(<ChatMarkdown text={md} />);
    const codes = Array.from(container.querySelectorAll('code')).map((el) => el.textContent);
    expect(codes).toEqual(['3175M', '4000M', '3175M', 'delcode', '~tilde', 'a', 'b', '~3175M']);
    expect(container.querySelector('del code')?.textContent).toBe('delcode');
    expect(container.textContent).toContain('~3175M');
    expect(container.textContent).toContain('1~5ms');
    expect(container.textContent).not.toContain('`');
  });

  it('renders inline LaTeX \\(...\\) and $...$ via KaTeX without losing backslashes', () => {
    const md = [
      'Max float is \\(3.4\\times10^{38}\\) in IEEE-754.',
      '',
      '公式为$x=1$的值，以及 **结果 $y=2$**。',
      '',
      '| Item | Formula |',
      '| --- | --- |',
      '| Energy | $E = mc^2$ |',
    ].join('\n');

    const { container } = render(<ChatMarkdown text={md} />);
    const katexEls = container.querySelectorAll('.chat-math-inline .katex');
    expect(katexEls.length).toBe(4);
    expect(container.querySelector('.katex-error')).toBeNull();
    const firstHtmlText = container.querySelector('.chat-math-inline .katex-html')?.textContent ?? '';
    expect(firstHtmlText).toContain('3.4');
    expect(firstHtmlText).toContain('38');
    expect(firstHtmlText).not.toContain('\\times');
    expect(container.querySelector('strong .chat-math-inline .katex')).toBeTruthy();
    expect(container.querySelector('td .chat-math-inline .katex')).toBeTruthy();
  });

  it('renders block LaTeX \\[...\\] and $$...$$ with display mode container', () => {
    const md = [
      'Inline intro before block:',
      '$$',
      '\\int_0^1 x^2 \\, dx = \\frac{1}{3}',
      '$$',
      '',
      '\\[',
      'a^2 + b^2 = c^2',
      '\\]',
      '',
      '$$E = mc^2$$',
    ].join('\n');

    const { container } = render(<ChatMarkdown text={md} />);
    const blockEls = container.querySelectorAll('.chat-math-block .katex-display');
    expect(blockEls.length).toBe(3);
    expect(container.textContent).toContain('Inline intro before block:');
  });

  it('does not treat currency values, escaped delimiters, or code spans/blocks as math', () => {
    const md = [
      'Price is $100 today, or between $5 and $10 (sum $5+$10).',
      '',
      'Discounted $100 and $x$ variable.',
      '',
      'Literal escaped \\\\(x\\\\) stays text.',
      '',
      'Escaped dollar \\$y\\$ stays text.',
      '',
      'Inline code `$x$` and `\\(y\\)` and `$$z$$` must remain code.',
      '',
      '```tex',
      '$a + b$',
      '\\(c + d\\)',
      '$$e + f$$',
      '\\[g + h\\]',
      '```',
    ].join('\n');

    const { container } = render(<ChatMarkdown text={md} />);
    // Only `$x$` on line 3 should render as math
    const katexEls = container.querySelectorAll('.katex');
    expect(katexEls.length).toBe(1);
    expect(container.textContent).toContain('$100');
    expect(container.textContent).toContain('$5 and $10');
    expect(container.textContent).toContain('$5+$10');
    expect(container.textContent).toContain('Literal escaped \\\\(x\\\\) stays text.');
    expect(container.textContent).toContain('Escaped dollar \\$y\\$ stays text.');
    const codes = Array.from(container.querySelectorAll('code')).map((el) => el.textContent);
    expect(codes).toContain('$x$');
    expect(codes).toContain('\\(y\\)');
    expect(codes).toContain('$$z$$');
    expect(container.querySelector('pre code')?.textContent).toContain('$$e + f$$');
  });

  it('handles streaming incomplete math, malformed LaTeX, and trust:false safely', () => {
    const md = [
      'Streaming partial: $\\frac{1}{',
      '',
      'Streaming block partial:',
      '$$\\sum_{i=1}^{n}',
      '',
      'Malformed closed: $$\\frac{1}{$$',
      '',
      'Unsafe link: $\\href{javascript:alert(1)}{click}$',
    ].join('\n');

    const { container } = render(<ChatMarkdown text={md} />);
    expect(container.textContent).toContain('Streaming partial:');
    expect(container.querySelector('.katex-error')).toBeTruthy();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it('prevents unclosed math or currency delimiters from crossing into subsequent codespans or fenced code blocks (including streaming)', () => {
    // 1) Currency followed by codespan containing $: must keep codespan intact and zero math
    const currencyAndCode = render(<ChatMarkdown text={'Price $5; literal `$x$`.'} />);
    expect(currencyAndCode.container.querySelectorAll('.katex').length).toBe(0);
    expect(Array.from(currencyAndCode.container.querySelectorAll('code')).map((el) => el.textContent)).toEqual(['$x$']);
    expect(currencyAndCode.container.textContent).toBe('Price $5; literal $x$.');

    // 2) Currency + codespan + valid math later on the same line
    const mixedLine = render(<ChatMarkdown text={'Price $5 and code `$x$` plus math $y$.'} />);
    expect(mixedLine.container.querySelectorAll('.katex').length).toBe(1);
    expect(Array.from(mixedLine.container.querySelectorAll('code')).map((el) => el.textContent)).toEqual(['$x$']);
    expect(mixedLine.container.textContent).toContain('Price $5 and code $x$ plus math ');

    // 3) Unclosed \(, \[, $$, and $ openers followed by codespans (single and double backticks)
    const unclosedInlineBeforeCode = [
      'Unclosed paren \\(x and `\\(a\\)`.',
      '',
      'Unclosed bracket \\[x and `\\[b\\]`.',
      '',
      'Unclosed display $$x and `$$c$$`.',
      '',
      'Unclosed single $x and `` `$d$` ``.',
    ].join('\n');
    const inlineRes = render(<ChatMarkdown text={unclosedInlineBeforeCode} />);
    expect(inlineRes.container.querySelectorAll('.katex').length).toBe(0);
    const inlineCodes = Array.from(inlineRes.container.querySelectorAll('code')).map((el) => el.textContent);
    expect(inlineCodes).toEqual(['\\(a\\)', '\\[b\\]', '$$c$$', '`$d$`']);

    // 4) Unclosed block display openers ($$ and \[) followed by fenced code blocks (with & without blank line)
    const unclosedBlockBeforeFence = [
      '$$\\frac{1}{',
      '',
      '```tex',
      '$$',
      'x',
      '$$',
      '```',
      '',
      '\\[\\frac{1}{',
      '```tex',
      '\\[',
      'y',
      '\\]',
      '```',
    ].join('\n');
    const blockRes = render(<ChatMarkdown text={unclosedBlockBeforeFence} />);
    expect(blockRes.container.querySelectorAll('.katex').length).toBe(0);
    const preCodes = Array.from(blockRes.container.querySelectorAll('pre code')).map((el) => el.textContent);
    expect(preCodes).toEqual(['$$\nx\n$$', '\\[\ny\n\\]']);

    // 5) streaming={true} with unclosed inline and display delimiters before code
    const streamingPartial = [
      'Streaming \\(x and `\\(a\\)`',
      '',
      '$$\\frac{1}{',
      '```tex',
      '$$b$$',
      '```',
    ].join('\n');
    const streamRes = render(<ChatMarkdown text={streamingPartial} streaming />);
    expect(streamRes.container.querySelectorAll('.katex').length).toBe(0);
    expect(streamRes.container.querySelector('p code')?.textContent).toBe('\\(a\\)');
    expect(streamRes.container.querySelector('pre code')?.textContent).toBe('$$b$$');
  });

  it('keeps valid multi-line inline math and double-backslash before closing delimiter working', () => {
    const md = [
      'Multi-line \\(a +',
      'b\\) end.',
      '',
      'Escaped newline inside paren: \\(a\\\\\\).',
      '',
      'Fenced block before real math:',
      '```tex',
      '$$',
      'ignored',
      '$$',
      '```',
      '',
      '$$',
      'kept',
      '$$',
    ].join('\n');
    const { container } = render(<ChatMarkdown text={md} />);
    expect(container.querySelectorAll('.chat-math-inline .katex').length).toBe(2);
    expect(container.querySelectorAll('.chat-math-block .katex-display').length).toBe(1);
    expect(container.querySelector('pre code')?.textContent).toContain('ignored');
  });

  it('renders inline $$(...) skill markers as .chat-skill-chip while preserving inline code, fenced code, escaped text, malformed markers, and LaTeX math', () => {
    const md = [
      'Use $$(remote-host-tools@skill://user_default/remote-host-tools) and $$(docx) beside $$x^2$$.',
      '',
      'Inline code `$$(remote-host-tools)` and escaped \\$$(docx) stay literal.',
      '',
      'Malformed $$(unclosed stays literal.',
      '',
      'Nested $$(foo(bar)) stays literal.',
      '',
      '```text',
      '$$(remote-host-tools@skill://user_default/remote-host-tools)',
      '```',
      '',
      '| Skill | Note |',
      '| --- | --- |',
      '| $$(wecomcli-doc@WeComTeam/wecom-cli) | ok |',
    ].join('\n');

    const { container } = render(<ChatMarkdown text={md} />);
    const chips = Array.from(container.querySelectorAll('.chat-skill-chip'));
    expect(chips.map((el) => el.textContent?.trim())).toEqual([
      'remote-host-tools',
      'docx',
      'wecomcli-doc',
    ]);
    expect(chips[0]?.getAttribute('data-skill-source')).toBe('skill://user_default/remote-host-tools');
    expect(chips[0]?.getAttribute('data-copy-text')).toBe('$$(remote-host-tools@skill://user_default/remote-host-tools)');
    expect(chips[1]?.getAttribute('data-skill-source')).toBeNull();
    expect(chips[2]?.getAttribute('data-skill-source')).toBe('WeComTeam/wecom-cli');

    // Inline code and fenced code must stay untouched as code
    expect(container.querySelector('p code.chat-inline-code')?.textContent).toBe('$$(remote-host-tools)');
    expect(container.querySelector('pre code')?.textContent).toContain('$$(remote-host-tools@skill://user_default/remote-host-tools)');
    expect(container.querySelectorAll('pre code .chat-skill-chip')).toHaveLength(0);
    expect(container.querySelectorAll('p code .chat-skill-chip')).toHaveLength(0);

    // Real LaTeX math beside skill markers still renders cleanly and is not swallowed by $$
    expect(container.querySelectorAll('.katex')).toHaveLength(1);
    expect(container.textContent).toContain('$$(unclosed');
    expect(container.textContent).toContain('$$(foo(bar))');
    expect(container.textContent).toContain('$$(docx)');
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
  });

  it('preserves closed LaTeX formulas starting with $$(...) across block and inline modes while rendering adjacent and consecutive skills', () => {
    const md = [
      // Block math whose body starts with a valid skill-name identifier inside (...)
      '$$(x)^2$$',
      '',
      // Multi-line block math starting with $$(x)
      '$$(x)',
      '+ y',
      '$$',
      '',
      // Inline closed math starting with $$(...), adjacent skill, and standalone math after skill
      'Inline $$(x)^2$$ and $$(x) + y$$ beside $$(remote-host-tools@skill://user_default/remote-host-tools) and $$(docx)$$(writer) and $$(review) plus $$z^2$$.',
      '',
      // Skill line immediately followed by a display math block with no blank line
      '$$(solo)',
      '$$',
      'a^2 + b^2',
      '$$',
      '',
      // Skill followed by a closed $$(...) formula in the same paragraph
      'Use $$(helper) to compute $$(y)^3$$.',
      '',
      // CJK / punctuation without whitespace before standalone or consecutive formulas, plus $$(x)^2$$ before CJK
      '$$(docx)计算$$x^2$$，$$(review)：$$a+b$$$$c+d$$，而$$(x)^2$$计算$$y^2$$和$$(z)^2$$，$$(alpha)$$w^2$$。',
    ].join('\n');

    const { container } = render(<ChatMarkdown text={md} />);

    // 3 block formulas: $$(x)^2$$, $$(x)+y$$, a^2+b^2; 10 inline formulas: $$(x)^2$$, $$(x)+y$$, $$z^2$$, $$(y)^3$$, $$x^2$$, $$a+b$$, $$c+d$$, $$(x)^2$$, $$y^2$$, $$(z)^2$$, $$w^2$$ => 11 inline + 3 block = 14 total
    expect(container.querySelectorAll('.chat-math-block .katex-display')).toHaveLength(3);
    expect(container.querySelectorAll('.chat-math-inline .katex')).toHaveLength(11);
    expect(container.querySelectorAll('.katex')).toHaveLength(14);

    // Every skill marker renders cleanly as a chip even adjacent to CJK/punctuation without spaces
    const chips = Array.from(container.querySelectorAll('.chat-skill-chip'));
    expect(chips.map((el) => el.textContent?.trim())).toEqual([
      'remote-host-tools',
      'docx',
      'writer',
      'review',
      'solo',
      'helper',
      'docx',
      'review',
      'alpha',
    ]);
  });

  it('disambiguates table-driven skill chips and inline/block formulas across Chinese, English, punctuation, adjacency, and padded math delimiters', () => {
    const cases: Array<{
      label: string;
      text: string;
      skills: string[];
      annotations: string[];
    }> = [
      {
        label: 'Chinese without spaces + inner-spaced formula',
        text: '$$(docx)计算$$ x^2 $$。',
        skills: ['docx'],
        annotations: ['x^2'],
      },
      {
        label: 'English prose + inner-spaced formula',
        text: 'Use $$(docx) for $$ x^2 $$ here.',
        skills: ['docx'],
        annotations: ['x^2'],
      },
      {
        label: 'Punctuation adjacent + consecutive inner-spaced formulas',
        text: '$$(review)：$$ a + b $$$$ c + d $$！',
        skills: ['review'],
        annotations: ['a + b', 'c + d'],
      },
      {
        label: 'Skill directly adjacent to inner-spaced formula',
        text: '$$(alpha)$$ x^2 $$',
        skills: ['alpha'],
        annotations: ['x^2'],
      },
      {
        label: 'Closed parenthesized formula with Chinese + inner-spaced second formula',
        text: '$$(x)^2$$计算$$ y^2 $$。',
        skills: [],
        annotations: ['(x)^2', 'y^2'],
      },
      {
        label: 'Closed parenthesized formula with unclosed trailing $$',
        text: '$$(x)^2$$ and $$unclosed',
        skills: [],
        annotations: ['(x)^2'],
      },
      {
        label: 'Standalone closed parenthesized block formula with spaces inside $$',
        text: '$$ (x)^2 $$',
        skills: [],
        annotations: ['(x)^2'],
      },
      {
        label: 'Skill + Chinese + unspaced consecutive formulas + skill',
        text: '$$(docx)计算$$x^2$$和$$(review)计算$$ y^2 $$。',
        skills: ['docx', 'review'],
        annotations: ['x^2', 'y^2'],
      },
    ];

    for (const tc of cases) {
      const { container } = render(<ChatMarkdown text={tc.text} />);
      const actualSkills = Array.from(container.querySelectorAll('.chat-skill-chip')).map((el) => el.textContent?.trim());
      const actualAnnotations = Array.from(container.querySelectorAll('.katex annotation')).map((el) => el.textContent?.trim());
      expect(actualSkills, tc.label).toEqual(tc.skills);
      expect(actualAnnotations, tc.label).toEqual(tc.annotations);
    }
  });

  it('renders alias chips and unified copy + quote actions for all 5 reference families in markdown, codespan, and tables', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const onCloudDocClick = vi.fn();
    const onRemoteDesktopClick = vi.fn();
    const onRemoteDesktopQuote = vi.fn();

    try {
      const md = [
        '[CloudDoc: plan.md | id=cdoc_abc123];;(prod_key)::(srv1)-(k1)$$(skill1@team/repo)[RemoteDesktop: Mac | id=6000000001]',
        '',
        'Backticks: `;;(bt_alias)` and `::(srv2)-(bt_srv)` and `$$(bt_skill)`',
        '',
        'Invalid: ;;() ;;(has space) ;;(a:b) ;;(a(b)) ;;(unclosed',
        '',
        '| Alias | Doc |',
        '| --- | --- |',
        '| ;;(win服务器) | [CloudDoc: spec.docx | id=cdoc_spec1] |',
      ].join('\n');

      const { container, rerender } = render(
        <ChatMarkdown
          text={md}
          onCloudDocClick={onCloudDocClick}
          onRemoteDesktopClick={onRemoteDesktopClick}
          onRemoteDesktopQuote={onRemoteDesktopQuote}
        />,
      );

      // Alias chips display name only and copy/quote `;;(name)`
      const aliasChips = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-alias-ref-chip"]'));
      expect(aliasChips.map((el) => el.getAttribute('data-alias-name'))).toEqual(['prod_key', 'bt_alias', 'win服务器']);
      expect(aliasChips[0]?.textContent?.trim()).toBe('prod_key');
      expect(aliasChips[0]?.getAttribute('data-copy-text')).toBe(';;(prod_key)');

      // Invalid aliases stay plain text
      expect(container.textContent).toContain(';;()');
      expect(container.textContent).toContain(';;(has space)');
      expect(container.textContent).toContain(';;(a:b)');
      expect(container.textContent).toContain(';;(a(b))');
      expect(container.textContent).toContain(';;(unclosed');

      // Backticked skill stays <code> per existing contract
      expect(Array.from(container.querySelectorAll('p code.chat-inline-code')).some((el) => el.textContent === '$$(bt_skill)')).toBe(true);

      // CloudDoc quote chip exposes canonical data-copy-text
      const cloudChip = container.querySelector<HTMLButtonElement>('[data-testid="chat-cloud-doc-link"]');
      expect(cloudChip?.getAttribute('data-copy-text')).toBe('[CloudDoc: plan.md | id=cdoc_abc123]');

      // Unified trailing copy + quote buttons exist on all 5 families
      const quoteExpectations: Array<[string, string]> = [
        ['chat-cloud-doc-quote-btn', '[CloudDoc: plan.md | id=cdoc_abc123]'],
        ['chat-alias-ref-quote-btn', ';;(prod_key)'],
        ['chat-server-ref-quote-btn', '::(srv1)-(k1)'],
        ['chat-skill-quote-btn', '$$(skill1@team/repo)'],
        ['chat-remote-desktop-quote-btn', '^^(6000000001)-(Mac)'],
      ];
      for (const [testId, expected] of quoteExpectations) {
        const btn = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
        expect(btn, testId).not.toBeNull();
        expect(btn?.getAttribute('data-copy-ignore')).toBe('true');
        fireEvent.click(btn!);
        expect(onRemoteDesktopQuote).toHaveBeenCalledWith(expected);
      }

      const copyExpectations: Array<[string, string]> = [
        ['chat-cloud-doc-copy-btn', '[CloudDoc: plan.md | id=cdoc_abc123]'],
        ['chat-alias-ref-copy-btn', ';;(prod_key)'],
        ['chat-server-ref-copy-btn', '::(srv1)-(k1)'],
        ['chat-skill-copy-btn', '$$(skill1@team/repo)'],
        ['chat-remote-desktop-copy-btn', '^^(6000000001)-(Mac)'],
      ];
      for (const [testId, expected] of copyExpectations) {
        const btn = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
        expect(btn, testId).not.toBeNull();
        expect(btn?.getAttribute('data-copy-ignore')).toBe('true');
        await act(async () => {
          fireEvent.click(btn!);
        });
        expect(writeText).toHaveBeenCalledWith(expected);
      }

      // Clicking alias chip itself also copies canonical marker
      await act(async () => {
        fireEvent.click(aliasChips[0]!);
      });
      expect(writeText).toHaveBeenCalledWith(';;(prod_key)');
      await waitFor(() => expect(aliasChips[0]?.classList.contains('is-copied')).toBe(true));

      // dom-to-text selection copy strips trailing chrome buttons and keeps canonical markers
      const copiedPlain = domNodeToPlainText(container);
      expect(copiedPlain).toContain('[CloudDoc: plan.md | id=cdoc_abc123] ;;(prod_key) ::(srv1)-(k1) $$(skill1@team/repo) ^^(6000000001)-(Mac)');
      expect(copiedPlain).toContain(';;(win服务器)\t[CloudDoc: spec.docx | id=cdoc_spec1]');

      // Without onRemoteDesktopQuote (preview/read-only), quote buttons are omitted while copy buttons stay
      rerender(
        <ChatMarkdown
          text="[CloudDoc: plan.md | id=cdoc_abc123] ;;(prod_key) ::(srv1)-(k1) $$(skill1) ^^(6000000001)-(Mac)"
        />,
      );
      for (const [testId] of quoteExpectations) {
        expect(container.querySelector(`[data-testid="${testId}"]`), testId).toBeNull();
      }
      for (const [testId] of copyExpectations) {
        expect(container.querySelector(`[data-testid="${testId}"]`), testId).not.toBeNull();
      }
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('keeps HTTP URLs and CloudDoc filenames containing ;;(alias) intact while still rendering standalone alias chips', () => {
    const url = 'https://example.com/a/;;(foo)/bar';
    const docCitation = formatCloudDocCitation('report;;(prod).xlsx', 'cdoc_1');
    const onRemoteDesktopQuote = vi.fn();

    // 1. Plain-text helper: URL containing ;;(foo) stays intact; standalone ;;(bar) still renders as alias chip.
    const plainNodes = splitTextWithCloudDocsAndUrls(`visit ${url} and ;;(bar)`, {
      onUrlClick: () => {},
      onRemoteDesktopQuote,
      renderPlainText: (chunk, offset) => [<span key={`t${offset}`}>{chunk}</span>],
    });
    const plainResult = render(<div>{plainNodes}</div>);
    const plainLink = plainResult.container.querySelector('a.chat-external-link');
    expect(plainLink?.textContent).toBe(url);
    expect(plainLink?.getAttribute('href')).toBe(url);
    const plainAliases = Array.from(plainResult.container.querySelectorAll('.chat-alias-ref-chip'));
    expect(plainAliases).toHaveLength(1);
    expect(plainAliases[0]?.getAttribute('data-copy-text')).toBe(';;(bar)');

    // 2. ChatMarkdown: URL and CloudDoc citation stay intact; standalone ;;(bar) and ;;(prod) render as alias chips.
    const { container } = render(
      <ChatMarkdown
        text={`visit ${url} and ;;(bar) plus ${docCitation} and ;;(prod)`}
        onUrlClick={() => {}}
        onCloudDocClick={() => {}}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );
    const mdLink = container.querySelector('a');
    expect(mdLink?.getAttribute('href')).toBe(url);
    expect(mdLink?.textContent).toBe(url);

    const cloudChips = Array.from(container.querySelectorAll('[data-testid="chat-cloud-doc-link"]'));
    expect(cloudChips).toHaveLength(1);
    expect(cloudChips[0]?.getAttribute('data-copy-text')).toBe(docCitation);
    expect(cloudChips[0]?.textContent).toContain('report;;(prod).xlsx');
    expect(container.querySelector('[data-testid="chat-cloud-doc-copy-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-cloud-doc-quote-btn"]')).not.toBeNull();

    const aliasChips = Array.from(container.querySelectorAll('.chat-alias-ref-chip'));
    expect(aliasChips.map((el) => el.getAttribute('data-copy-text'))).toEqual([';;(bar)', ';;(prod)']);

    // 3. GFM table cell with CloudDoc containing ;;(prod) stays intact alongside standalone alias
    const tableResult = render(
      <ChatMarkdown
        text={`| doc | alias |\n| --- | --- |\n| ${docCitation} | ;;(prod) |`}
        onCloudDocClick={() => {}}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );
    expect(tableResult.container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(tableResult.container.querySelector('[data-testid="chat-cloud-doc-link"]')?.getAttribute('data-copy-text')).toBe(docCitation);
    expect(tableResult.container.querySelectorAll('.chat-alias-ref-chip')).toHaveLength(1);

    // 4. Reverse overlap: alias containing bare domain `;;(example.com)` wins over bare domain match
    const domainAliasNodes = splitTextWithCloudDocsAndUrls(`visit ;;(example.com) and ${url} plus ;;(bar)`, {
      onUrlClick: () => {},
      onRemoteDesktopQuote,
      renderPlainText: (chunk, offset) => [<span key={`t${offset}`}>{chunk}</span>],
    });
    const domainAliasPlain = render(<div>{domainAliasNodes}</div>);
    expect(Array.from(domainAliasPlain.container.querySelectorAll('a.chat-external-link')).map((el) => el.getAttribute('href'))).toEqual([url]);
    expect(Array.from(domainAliasPlain.container.querySelectorAll('.chat-alias-ref-chip')).map((el) => el.getAttribute('data-copy-text'))).toEqual([
      ';;(example.com)',
      ';;(bar)',
    ]);

    const domainAliasMd = render(
      <ChatMarkdown
        text={`visit ;;(example.com) and ${url} plus ;;(bar)`}
        onUrlClick={() => {}}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );
    expect(Array.from(domainAliasMd.container.querySelectorAll('a')).map((el) => el.getAttribute('href'))).toEqual([url]);
    expect(Array.from(domainAliasMd.container.querySelectorAll('.chat-alias-ref-chip')).map((el) => el.getAttribute('data-copy-text'))).toEqual([
      ';;(example.com)',
      ';;(bar)',
    ]);

    // 5. Explicit Markdown links using bracketed citation text as label stay links (not chips)
    const explicitCloudLink = render(
      <ChatMarkdown
        text="[CloudDoc: plan.md | id=cdoc_1](https://example.com)"
        onCloudDocClick={() => {}}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );
    const explicitAnchor = explicitCloudLink.container.querySelector('a');
    expect(explicitAnchor?.getAttribute('href')).toBe('https://example.com');
    expect(explicitAnchor?.textContent).toBe('CloudDoc: plan.md | id=cdoc_1');
    expect(explicitCloudLink.container.querySelectorAll('[data-testid="chat-cloud-doc-link"]')).toHaveLength(0);

    const refCloudLink = render(
      <ChatMarkdown
        text={'[CloudDoc: plan.md | id=cdoc_1][r]\n\n[r]: https://example.com'}
        onCloudDocClick={() => {}}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );
    expect(refCloudLink.container.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
    expect(refCloudLink.container.querySelectorAll('[data-testid="chat-cloud-doc-link"]')).toHaveLength(0);

    const spacedCloudNotLink = render(
      <ChatMarkdown
        text="[CloudDoc: plan.md | id=cdoc_1] (https://example.com)"
        onCloudDocClick={() => {}}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );
    expect(spacedCloudNotLink.container.querySelectorAll('[data-testid="chat-cloud-doc-link"]')).toHaveLength(1);
    expect(spacedCloudNotLink.container.querySelector('a')?.getAttribute('href')).toBe('https://example.com');

    const outerLinkWrappingCloud = render(
      <ChatMarkdown
        text="[[CloudDoc: plan.md | id=cdoc_1]](https://example.com)"
        onCloudDocClick={() => {}}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );
    expect(outerLinkWrappingCloud.container.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
    expect(outerLinkWrappingCloud.container.querySelectorAll('[data-testid="chat-cloud-doc-link"]')).toHaveLength(0);

    const explicitRdLink = render(
      <ChatMarkdown
        text="[RemoteDesktop: Mac | id=6000000001](https://example.com)"
        onRemoteDesktopClick={() => {}}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );
    expect(explicitRdLink.container.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
    expect(explicitRdLink.container.querySelectorAll('.chat-remote-desktop-chip')).toHaveLength(0);

    // 6. Valid CloudDoc filename literally containing `[CloudDoc:` stays one intact chip
    const nestedPrefixDoc = formatCloudDocCitation('ref [CloudDoc: inner.md', 'cdoc_outer1');
    const nestedPrefixMd = render(
      <ChatMarkdown
        text={`打开 ${nestedPrefixDoc} 完成`}
        onCloudDocClick={() => {}}
        onRemoteDesktopQuote={onRemoteDesktopQuote}
      />,
    );
    const nestedChips = Array.from(nestedPrefixMd.container.querySelectorAll('[data-testid="chat-cloud-doc-link"]'));
    expect(nestedChips).toHaveLength(1);
    expect(nestedChips[0]?.getAttribute('data-copy-text')).toBe(nestedPrefixDoc);
    expect(nestedChips[0]?.textContent).toContain('ref [CloudDoc: inner.md');
  });
});
