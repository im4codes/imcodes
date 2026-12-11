import { describe, it, expect } from 'vitest';
import { domNodeToPlainText, readChatClipboardText, selectionToPlainText } from '../src/util/dom-to-text.js';

/**
 * dom-to-text walks a DOM tree and returns plain text that preserves
 * paragraph/list/code-block boundaries. These tests pin down the contract
 * that ChatView depends on for copying assistant messages with their
 * structure intact.
 */

function makeEl(html: string): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = html;
  return wrapper;
}

describe('domNodeToPlainText', () => {
  it('separates consecutive paragraphs with a blank line', () => {
    const el = makeEl('<p>foo</p><p>bar</p>');
    expect(domNodeToPlainText(el)).toBe('foo\n\nbar');
  });

  it('expands <br> into newlines', () => {
    const el = makeEl('<p>line one<br>line two</p>');
    expect(domNodeToPlainText(el)).toBe('line one\nline two');
  });

  it('preserves embedded \\n in text nodes (white-space: pre-wrap content)', () => {
    // marked emits paragraph text with raw \n when `breaks: true` would
    // otherwise wrap them in <br>; the chat view relies on the visible
    // newlines coming through copy verbatim.
    const p = document.createElement('p');
    p.appendChild(document.createTextNode('hello\nworld'));
    expect(domNodeToPlainText(p)).toBe('hello\nworld');
  });

  it('renders unordered lists with "- " bullets', () => {
    const el = makeEl('<ul><li>a</li><li>b</li></ul>');
    expect(domNodeToPlainText(el)).toBe('- a\n- b');
  });

  it('renders ordered lists with "N. " markers', () => {
    const el = makeEl('<ol><li>a</li><li>b</li><li>c</li></ol>');
    expect(domNodeToPlainText(el)).toBe('1. a\n2. b\n3. c');
  });

  it('preserves <pre> content verbatim (no whitespace collapsing)', () => {
    const el = makeEl('<pre><code>line 1\n  indented\nline 3</code></pre>');
    expect(domNodeToPlainText(el)).toBe('line 1\n  indented\nline 3');
  });

  it('prefixes every blockquote line with "> "', () => {
    const el = makeEl('<blockquote><p>quoted</p><p>twice</p></blockquote>');
    expect(domNodeToPlainText(el)).toBe('> quoted\n>\n> twice');
  });

  it('separates table cells with TAB and rows with newline', () => {
    const el = makeEl(
      '<table><thead><tr><th>a</th><th>b</th></tr></thead>' +
      '<tbody><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></tbody></table>',
    );
    expect(domNodeToPlainText(el)).toBe('a\tb\n1\t2\n3\t4');
  });

  it('omits chat-bubble-time, copy buttons, and download buttons', () => {
    const el = makeEl(
      '<div class="chat-event chat-assistant">' +
        '<p>hello</p>' +
        '<button class="chat-code-copy-btn">copy</button>' +
        '<button class="chat-dl-btn">⬇</button>' +
        '<div class="chat-bubble-time">12:34</div>' +
      '</div>',
    );
    expect(domNodeToPlainText(el)).toBe('hello');
  });

  it('handles headings as block-level boundaries', () => {
    const el = makeEl('<h1>Title</h1><p>body</p>');
    expect(domNodeToPlainText(el)).toBe('Title\n\nbody');
  });

  it('collapses runs of blank lines to at most one', () => {
    const el = makeEl('<p>a</p><p></p><p></p><p>b</p>');
    expect(domNodeToPlainText(el)).toBe('a\n\nb');
  });

  it('keeps inline link text adjacent to surrounding text (no extra newlines)', () => {
    const el = makeEl('<p>see <a href="#">this link</a> please</p>');
    expect(domNodeToPlainText(el)).toBe('see this link please');
  });

  it('extracts a full assistant chat-event including timestamp (timestamp dropped)', () => {
    // Mirrors what ChatView's right-click context menu hands to
    // `extractChatEventText` — a `.chat-event.chat-assistant` element with
    // a `.chat-rich-text` body and a trailing `.chat-bubble-time`.
    const el = makeEl(
      '<div class="chat-event chat-assistant">' +
        '<div class="chat-rich-text">' +
          '<p><span>First paragraph.</span></p>' +
          '<p><span>Second paragraph.</span></p>' +
        '</div>' +
        '<div class="chat-bubble-time">12:34</div>' +
      '</div>',
    );
    expect(domNodeToPlainText(el)).toBe('First paragraph.\n\nSecond paragraph.');
  });

  it('extracts a full user chat-event including the bubble wrapper', () => {
    const el = makeEl(
      '<div class="chat-event chat-user">' +
        '<div class="chat-bubble-content"><span>hello\nworld</span></div>' +
        '<div class="chat-bubble-time">12:34</div>' +
      '</div>',
    );
    expect(domNodeToPlainText(el)).toBe('hello\nworld');
  });

  it('omits inline local image preview chrome while preserving the path text', () => {
    const el = makeEl(
      '<div class="chat-event chat-assistant">' +
        '<div class="chat-rich-text">' +
          '<p><span class="chat-path-actions"><span class="chat-path-link">./shots/result.png</span></span>' +
          '<span class="chat-local-image-preview"><img alt="result.png" src="data:image/png;base64,aW1n"></span></p>' +
        '</div>' +
      '</div>',
    );
    expect(domNodeToPlainText(el)).toBe('./shots/result.png');
  });

  it('copies annotated references, preview captions and image URLs without duplicate chrome or embedded data', () => {
    const el = makeEl(
      '<span data-copy-text="@/repo/file.txt"><button>📎 file.txt</button><button>⬇</button></span>' +
      '<span data-copy-text="#2:(/repo/next.txt)">next.txt</span>' +
      '<span class="chat-local-image-preview">' +
        '<span class="chat-local-image-preview-error-label">Image unavailable</span>' +
        '<span class="chat-local-image-preview-caption"><span data-copy-text="#3:(/repo/pic.png)">pic.png</span></span>' +
      '</span>' +
      '<p>See <img src="https://example.test/image.png" alt="Remote screenshot">.' +
        '<img src="data:image/png;base64,aW1n"></p>',
    );
    expect(domNodeToPlainText(el)).toBe(
      '@/repo/file.txt #2:(/repo/next.txt)\n#3:(/repo/pic.png)\n\nSee Remote screenshot (https://example.test/image.png).',
    );
  });

  it('keeps partial prose and the full reference when the selection ends inside a badge', () => {
    const el = makeEl('<p>Before <span data-copy-text="#1:(/repo/report.pdf)">report.pdf</span> after</p>');
    document.body.appendChild(el);
    const range = document.createRange();
    range.setStart(el.firstElementChild!.firstChild!, 3);
    range.setEnd(el.querySelector('[data-copy-text]')!.firstChild!, 3);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      expect(selectionToPlainText(selection)).toBe('ore #1:(/repo/report.pdf)');
    } finally {
      selection.removeAllRanges();
      el.remove();
    }
  });

  it('omits loopback-link action buttons while preserving the URL', () => {
    const el = makeEl(
      '<div class="chat-event chat-assistant">' +
        '<p>Local: <span class="chat-loopback-link">http://127.0.0.1:8787/' +
          '<span class="chat-loopback-actions">' +
            '<button>Open through IM.codes proxy</button>' +
            '<button>Open directly on LAN</button>' +
          '</span>' +
        '</span></p>' +
      '</div>',
    );
    expect(domNodeToPlainText(el)).toBe('Local: http://127.0.0.1:8787/');
  });

  it('round-trips a marked-style multi-paragraph assistant message', () => {
    // Shape mirrors what ChatMarkdown renders for:
    //   First paragraph.
    //
    //   Second paragraph with `code` and **bold**.
    //
    //   - bullet one
    //   - bullet two
    //
    //   ```
    //   block
    //   content
    //   ```
    const el = makeEl(
      '<div class="chat-rich-text">' +
        '<p>First paragraph.</p>' +
        '<p>Second paragraph with <code class="chat-inline-code">code</code> and <strong>bold</strong>.</p>' +
        '<ul class="chat-list"><li>bullet one</li><li>bullet two</li></ul>' +
        '<div class="chat-code-block">' +
          '<div class="chat-code-header"><div class="chat-code-titlebar">' +
            '<span class="chat-code-lang">text</span>' +
            '<button class="chat-code-copy-btn">copy</button>' +
          '</div></div>' +
          '<pre><code>block\ncontent</code></pre>' +
        '</div>' +
      '</div>',
    );
    expect(domNodeToPlainText(el)).toBe(
      'First paragraph.\n\n' +
      'Second paragraph with code and bold.\n\n' +
      '- bullet one\n' +
      '- bullet two\n\n' +
      'block\ncontent',
    );
  });

  it('preserves RemoteDesktop citation text while excluding copy, quote, download, preview, TTS, fold, retry, and data-copy-ignore buttons across domNodeToPlainText, selectionToPlainText, and readChatClipboardText', () => {
    const html =
      '<div class="chat-event chat-assistant">' +
        '<div class="chat-rich-text">' +
          '<p>Node: <span class="chat-remote-desktop-actions-wrap">' +
            '<button class="chat-remote-desktop-chip" data-copy-text="^^(6000000001)-(Mac Studio)">Mac Studio</button>' +
            '<span class="chat-remote-desktop-actions" data-copy-ignore="true">' +
              '<button class="chat-remote-desktop-action-btn is-copy" data-copy-ignore="true">Copy</button>' +
              '<button class="chat-remote-desktop-action-btn is-quote" data-copy-ignore="true">Quote</button>' +
            '</span>' +
          '</span> and <span class="chat-path-actions">' +
            '<span class="chat-path-link" data-copy-text="./report.html">./report.html</span>' +
            '<button class="chat-dl-btn" data-copy-ignore="true">⬇</button>' +
            '<button class="chat-dl-btn chat-html-preview-btn" data-copy-ignore="true">👁</button>' +
          '</span></p>' +
        '</div>' +
        '<button class="chat-tts-btn" data-copy-ignore="true">Speak</button>' +
        '<button class="chat-tool-fold-btn" data-copy-ignore="true">+2 more</button>' +
        '<button class="chat-tool-fold-collapse" data-copy-ignore="true">▴ Collapse</button>' +
        '<button class="chat-tool-activity chat-tool-activity-collapse-footer" data-copy-ignore="true"><span class="chat-tool-activity-collapse-label">Collapse</span><span class="chat-tool-activity-collapse-chevron">⌃</span></button>' +
        '<button class="chat-tool-block-toggle" data-copy-ignore="true">▾</button>' +
        '<button class="chat-user-message-fold-toggle" data-copy-ignore="true">Show more</button>' +
        '<button class="chat-user-retry-btn" data-copy-ignore="true">Retry</button>' +
        '<button class="chat-supervision-prompt-toggle" data-copy-ignore="true">Details</button>' +
        '<button class="chat-supervision-status-run-toggle" data-copy-ignore="true">Expand</button>' +
        '<button class="chat-cron-run-toggle" data-copy-ignore="true">Show details</button>' +
        '<button class="chat-memory-context-collapse-bottom" data-copy-ignore="true">Collapse</button>' +
        '<button class="chat-snapshot-toggle" data-copy-ignore="true">[+] Terminal snapshot</button>' +
        '<button class="expandable-task-objective-toggle" data-copy-ignore="true">Expand</button>' +
        '<button class="task-pair-split-btn" data-copy-ignore="true">◫</button>' +
        '<details><summary data-copy-ignore="true">Findings</summary><p>Audit note</p></details>' +
        '<span data-copy-ignore="true">Custom Chrome Glyph</span>' +
      '</div>';

    const el = makeEl(html);
    expect(domNodeToPlainText(el)).toBe('Node: ^^(6000000001)-(Mac Studio) and ./report.html\n\nAudit note');
    expect(readChatClipboardText(html, 'fallback')).toBe('Node: ^^(6000000001)-(Mac Studio) and ./report.html\n\nAudit note');

    document.body.appendChild(el);
    const selection = window.getSelection()!;
    try {
      // Partial selection ending inside the RemoteDesktop chip label resolves to full citation without copy/quote chrome
      const range = document.createRange();
      const firstText = el.querySelector('p')!.firstChild!;
      const chipLabel = el.querySelector('.chat-remote-desktop-chip')!.firstChild!;
      range.setStart(firstText, 0);
      range.setEnd(chipLabel, 3);
      selection.removeAllRanges();
      selection.addRange(range);
      expect(selectionToPlainText(selection)).toBe('Node: ^^(6000000001)-(Mac Studio)');

      // Selection strictly inside copy button or download button yields empty text
      const copyBtn = el.querySelector('.chat-remote-desktop-action-btn.is-copy')!;
      const btnRange = document.createRange();
      btnRange.selectNodeContents(copyBtn);
      selection.removeAllRanges();
      selection.addRange(btnRange);
      expect(selectionToPlainText(selection)).toBe('');

      const dlBtn = el.querySelector('.chat-html-preview-btn')!;
      const dlRange = document.createRange();
      dlRange.selectNodeContents(dlBtn);
      selection.removeAllRanges();
      selection.addRange(dlRange);
      expect(selectionToPlainText(selection)).toBe('');
    } finally {
      selection.removeAllRanges();
      el.remove();
    }
  });

  it('strips ignored action buttons and expands data-copy-text inside <pre><code> while preserving indentation and newlines', () => {
    const el = makeEl(
      '<div class="chat-code-block">' +
        '<div class="chat-code-header"><div class="chat-code-titlebar"><button class="chat-code-copy-btn" data-copy-ignore="true">Copy</button></div></div>' +
        '<pre><code>  echo <span class="chat-remote-desktop-actions-wrap">' +
          '<button class="chat-remote-desktop-chip" data-copy-text="^^(6000000001)-(Mac Studio)">Mac Studio</button>' +
          '<span class="chat-remote-desktop-actions" data-copy-ignore="true">' +
            '<button class="chat-remote-desktop-action-btn is-copy" data-copy-ignore="true">Copy</button>' +
            '<button class="chat-remote-desktop-action-btn is-quote" data-copy-ignore="true">Quote</button>' +
          '</span>' +
        '</span>\n    cat <span class="chat-path-actions">' +
          '<span class="chat-path-link" data-copy-text="./report.html">./report.html</span>' +
          '<button class="chat-dl-btn" data-copy-ignore="true">⬇</button>' +
          '<button class="chat-dl-btn chat-html-preview-btn" data-copy-ignore="true">👁</button>' +
        '</span></code></pre>' +
      '</div>',
    );
    expect(domNodeToPlainText(el)).toBe('echo ^^(6000000001)-(Mac Studio)\n    cat ./report.html');
  });

  it('does not leak unselected citations across action-button and chip boundaries in selectionToPlainText', () => {
    const el = makeEl(
      '<p>before <span class="chat-remote-desktop-actions-wrap">' +
        '<button class="chat-remote-desktop-chip" data-copy-text="^^(1)-(Alpha)">Alpha</button>' +
        '<span class="chat-remote-desktop-actions" data-copy-ignore="true">' +
          '<button class="chat-remote-desktop-action-btn is-copy" data-copy-ignore="true">Copy</button>' +
          '<button class="chat-remote-desktop-action-btn is-quote" data-copy-ignore="true">Quote</button>' +
        '</span>' +
      '</span> mid <span class="chat-remote-desktop-actions-wrap">' +
        '<button class="chat-remote-desktop-chip" data-copy-text="^^(2)-(Beta)">Beta</button>' +
        '<span class="chat-remote-desktop-actions" data-copy-ignore="true">' +
          '<button class="chat-remote-desktop-action-btn is-copy" data-copy-ignore="true">Copy</button>' +
          '<button class="chat-remote-desktop-action-btn is-quote" data-copy-ignore="true">Quote</button>' +
        '</span>' +
      '</span> and <span class="chat-path-actions">' +
        '<span class="chat-path-link" data-copy-text="./report.html">./report.html</span>' +
        '<button class="chat-dl-btn" data-copy-ignore="true">⬇</button>' +
        '<button class="chat-dl-btn chat-html-preview-btn" data-copy-ignore="true">👁</button>' +
      '</span> after</p>' +
      '<p>wrap <span data-copy-text="OUTER_SYNTH"><span class="inner">inner</span><button data-copy-ignore="true">Copy</button></span> tail</p>',
    );
    document.body.appendChild(el);
    const selection = window.getSelection()!;
    try {
      const chips = el.querySelectorAll('.chat-remote-desktop-chip');
      const copyBtns = el.querySelectorAll('.chat-remote-desktop-action-btn.is-copy');
      const quoteBtns = el.querySelectorAll('.chat-remote-desktop-action-btn.is-quote');
      const p1Nodes = el.querySelectorAll('p')[0]!.childNodes;
      const beforeText = p1Nodes[0]!;
      const afterText = p1Nodes[p1Nodes.length - 1]!;

      // 1. Inside action Copy -> trailing text excludes unselected Alpha citation
      const r1 = document.createRange();
      r1.setStart(copyBtns[1]!.firstChild!, 1);
      r1.setEnd(afterText, afterText.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(r1);
      expect(selectionToPlainText(selection)).toBe('and ./report.html after');

      // 2. Leading text -> inside Alpha Copy crosses Alpha chip, excludes Copy
      const r2 = document.createRange();
      r2.setStart(beforeText, 0);
      r2.setEnd(copyBtns[0]!.firstChild!, 2);
      selection.removeAllRanges();
      selection.addRange(r2);
      expect(selectionToPlainText(selection)).toBe('before ^^(1)-(Alpha)');

      // 3. Multi-citation: Alpha Copy -> Beta Quote includes Beta only, excludes Alpha and buttons
      const r3 = document.createRange();
      r3.setStart(copyBtns[0]!.firstChild!, 1);
      r3.setEnd(quoteBtns[1]!.firstChild!, 2);
      selection.removeAllRanges();
      selection.addRange(r3);
      expect(selectionToPlainText(selection)).toBe('mid ^^(2)-(Beta)');

      // 4. Both endpoints inside actions (Alpha Copy -> Alpha Quote) yields empty
      const r4 = document.createRange();
      r4.setStart(copyBtns[0]!.firstChild!, 1);
      r4.setEnd(quoteBtns[0]!.firstChild!, 2);
      selection.removeAllRanges();
      selection.addRange(r4);
      expect(selectionToPlainText(selection)).toBe('');

      // 5. Path preview button -> ' after' excludes ./report.html
      const previewBtn = el.querySelector('.chat-html-preview-btn')!;
      const r5 = document.createRange();
      r5.setStart(previewBtn.firstChild!, 0);
      r5.setEnd(afterText, afterText.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(r5);
      expect(selectionToPlainText(selection)).toBe('after');

      // 6. Zero-length boundaries on chip text do not invent unselected chip
      const alphaText = chips[0]!.firstChild!;
      const r6 = document.createRange();
      r6.setStart(beforeText, 0);
      r6.setEnd(alphaText, 0);
      selection.removeAllRanges();
      selection.addRange(r6);
      expect(selectionToPlainText(selection)).toBe('before');

      const betaText = chips[1]!.firstChild!;
      const midText = el.querySelectorAll('p')[0]!.childNodes[4]!;
      const r7 = document.createRange();
      r7.setStart(betaText, betaText.textContent!.length);
      r7.setEnd(midText, midText.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(r7);
      expect(selectionToPlainText(selection)).toBe('and');

      // 7. Even with data-copy-text on a synthetic outer wrapper, partial clone containing only ignored button does not emit OUTER_SYNTH
      const p2 = el.querySelectorAll('p')[1]!;
      const syntheticBtn = p2.querySelector('button[data-copy-ignore="true"]')!;
      const tailText = p2.lastChild!;
      const r8 = document.createRange();
      r8.setStart(syntheticBtn.firstChild!, 1);
      r8.setEnd(tailText, tailText.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(r8);
      expect(selectionToPlainText(selection)).toBe('tail');
    } finally {
      selection.removeAllRanges();
      el.remove();
    }
  });

  it('preserves balanced-parenthesis ^^(<id>)-(<name>) citations from chat selection and DOM plain text', () => {
    const html =
      '<div class="chat-event chat-assistant"><div class="chat-rich-text"><p>Check '
      + '<span class="chat-remote-desktop-actions-wrap">'
      + '<button class="chat-remote-desktop-chip" data-copy-text="^^(5338050480)-(Host (win))">Host (win)</button>'
      + '<span class="chat-remote-desktop-actions" data-copy-ignore="true">'
      + '<button class="chat-remote-desktop-action-btn is-copy" data-copy-ignore="true">Copy</button>'
      + '</span></span> now.</p></div></div>';
    expect(readChatClipboardText(html, 'fallback')).toBe('Check ^^(5338050480)-(Host (win)) now.');
  });

  it('never falls back to unfiltered plainText when sanitized chat HTML consists only of ignored controls', () => {
    const ignoredOnlyHtml =
      '<div class="chat-event">' +
        '<button class="chat-tool-fold-collapse" data-copy-ignore="true">Collapse</button>' +
      '</div>';
    expect(readChatClipboardText(ignoredOnlyHtml, 'Collapse')).toBe('');
    expect(readChatClipboardText('<p>Plain non-chat paragraph</p>', 'Plain non-chat paragraph')).toBeNull();
  });

  it('preserves multi-text-node compact path badge references when selection intersects remaining content nodes, while excluding truly unselected zero-length badge edges', () => {
    const el = makeEl(
      '<p>before <span class="chat-path-actions chat-path-actions-badge">' +
        '<span class="chat-path-badge-content" data-copy-text="#1:(/repo/report.html)">' +
          '<span class="chat-path-badge-index">#1</span>' +
          '<span class="chat-path-link">report.html</span>' +
        '</span>' +
        '<button class="chat-dl-btn" data-copy-ignore="true">⬇</button>' +
        '<button class="chat-dl-btn chat-html-preview-btn" data-copy-ignore="true">👁</button>' +
      '</span> after</p>',
    );
    document.body.appendChild(el);
    const selection = window.getSelection()!;
    try {
      const p = el.querySelector('p')!;
      const beforeText = p.firstChild!;
      const afterText = p.lastChild!;
      const indexText = el.querySelector('.chat-path-badge-index')!.firstChild!;
      const pathText = el.querySelector('.chat-path-link')!.firstChild!;

      // End of first text node (#1) -> trailing text still selects report.html
      const r1 = document.createRange();
      r1.setStart(indexText, indexText.textContent!.length);
      r1.setEnd(afterText, afterText.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(r1);
      expect(selectionToPlainText(selection)).toBe('#1:(/repo/report.html) after');

      // Leading text -> start (offset 0) of second text node (report.html) still selects #1
      const r2 = document.createRange();
      r2.setStart(beforeText, 0);
      r2.setEnd(pathText, 0);
      selection.removeAllRanges();
      selection.addRange(r2);
      expect(selectionToPlainText(selection)).toBe('before #1:(/repo/report.html)');

      // True trailing edge (end of report.html -> ' after') does not select the badge
      const r3 = document.createRange();
      r3.setStart(pathText, pathText.textContent!.length);
      r3.setEnd(afterText, afterText.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(r3);
      expect(selectionToPlainText(selection)).toBe('after');

      // True leading edge ('before ' -> offset 0 of #1) does not select the badge
      const r4 = document.createRange();
      r4.setStart(beforeText, 0);
      r4.setEnd(indexText, 0);
      selection.removeAllRanges();
      selection.addRange(r4);
      expect(selectionToPlainText(selection)).toBe('before');

      // Mid-path -> trailing text selects full badge reference + trailing text
      const r5 = document.createRange();
      r5.setStart(pathText, 3);
      r5.setEnd(afterText, afterText.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(r5);
      expect(selectionToPlainText(selection)).toBe('#1:(/repo/report.html) after');

      // Download/preview action -> trailing text still excludes unselected badge
      const dlBtn = el.querySelector('.chat-dl-btn')!;
      const r6 = document.createRange();
      r6.setStart(dlBtn.firstChild!, 0);
      r6.setEnd(afterText, afterText.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(r6);
      expect(selectionToPlainText(selection)).toBe('after');
    } finally {
      selection.removeAllRanges();
      el.remove();
    }
  });

  it('ignores .chat-path-badge-icon inside icon-prefixed compact badges and copies exact spaced #N:(path) references', () => {
    const el = makeEl(
      '<p>before <span class="chat-path-actions chat-path-actions-badge">' +
        '<span class="chat-path-badge-content" data-copy-text="#1:(/home/k/.imcodes/uploads/abc/ScreenRecording_12-12-2026 04-32-07_1.mp4)">' +
          '<span class="chat-path-badge-icon" data-copy-ignore="true" aria-hidden="true"><svg width="15" height="15"></svg></span>' +
          '<span class="chat-path-badge-index">#1</span>' +
          '<span class="chat-path-link">ScreenRecording_12-12-2026 04-32-07_1.mp4</span>' +
        '</span>' +
        '<button class="chat-dl-btn" data-copy-ignore="true">⬇</button>' +
      '</span> after</p>',
    );
    document.body.appendChild(el);
    const selection = window.getSelection()!;
    try {
      expect(domNodeToPlainText(el)).toBe(
        'before #1:(/home/k/.imcodes/uploads/abc/ScreenRecording_12-12-2026 04-32-07_1.mp4) after',
      );
      const r = document.createRange();
      r.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(r);
      expect(selectionToPlainText(selection)).toBe(
        'before #1:(/home/k/.imcodes/uploads/abc/ScreenRecording_12-12-2026 04-32-07_1.mp4) after',
      );
    } finally {
      selection.removeAllRanges();
      el.remove();
    }
  });
});
