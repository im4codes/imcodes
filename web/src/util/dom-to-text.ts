/**
 * dom-to-text — convert a DOM node tree to formatted plain text that mirrors
 * what the user sees on screen.
 *
 * Why this exists: the chat view renders assistant messages as marked-tokenized
 * Preact components (paragraphs, lists, code blocks, etc.). Native APIs are
 * lossy when the user wants to copy that content out:
 *
 *   - `Element.textContent` concatenates every descendant text node with no
 *     separator, so `<p>foo</p><p>bar</p>` becomes "foobar" — paragraph and
 *     list boundaries are gone.
 *   - `Selection.toString()` is implementation-defined; browsers disagree on
 *     whether block elements introduce newlines, and on iOS the result is
 *     often the same flattened text as `textContent`.
 *
 * This helper walks the DOM and emits explicit newlines for block-level
 * elements (`<p>`, `<li>`, `<h1-6>`, `<blockquote>`, `<tr>`, …), expands `<br>`,
 * preserves `<pre>` content verbatim, prefixes list items, and indents
 * blockquotes. The output is then normalised to collapse runs of blank lines.
 *
 * Used by ChatView for both the long-press context menu (over a whole event)
 * and the desktop selection menu (over a `Range.cloneContents()` fragment).
 */

import { CHAT_IMAGE_PATH_ATTR } from '../chat-image-gallery.js';

/** Class names whose subtree should be omitted from the output. UI chrome
 *  that the user is not trying to copy (timestamps, copy buttons, download
 *  arrows, …). Lives here rather than as parameter so that every call site
 *  agrees on what counts as "noise". */
const IGNORED_CLASSES: ReadonlySet<string> = new Set([
  'chat-bubble-time',
  'chat-code-copy-btn',
  'chat-dl-btn',
  'chat-html-preview-btn',
  'chat-attachment-dl-btn',
  'chat-tts-btn',
  'chat-tool-fold-btn',
  'chat-tool-fold-collapse',
  'chat-tool-activity-collapse-footer',
  'chat-tool-block-toggle',
  'chat-tool-detail-summary',
  'chat-supervision-prompt-toggle',
  'chat-supervision-status-run-toggle',
  'chat-cron-run-toggle',
  'chat-memory-context-collapse-bottom',
  'chat-memory-context-caret',
  'chat-snapshot-toggle',
  'expandable-task-objective-toggle',
  'task-pair-split-btn',
  'task-pair-card-chevron',
  'task-pair-card-payload-label',
  'chat-code-lang',
  'chat-code-titlebar',
  'chat-code-header',
  'chat-user-status',
  'chat-user-status-pending',
  'chat-user-status-failed',
  'chat-user-status-icon',
  'chat-user-retry-btn',
  'chat-user-message-fold-toggle',
  'chat-user-quote-toggle',
  'chat-loopback-actions',
  'chat-remote-desktop-actions',
  'chat-remote-desktop-action-btn',
  'chat-sel-menu',
]);

const COPY_TEXT_ATTR = 'data-copy-text';
const COPY_IGNORE_ATTR = 'data-copy-ignore';
const COPY_REFERENCE = `[${COPY_TEXT_ATTR}]`;
const COPY_IGNORE_SELECTOR = `[${COPY_IGNORE_ATTR}="true"]`;
const LOCAL_IMAGE_PREVIEW = '.chat-local-image-preview';
const SELECTION_BOUNDARY = [
  COPY_REFERENCE,
  COPY_IGNORE_SELECTOR,
  LOCAL_IMAGE_PREVIEW,
  ...Array.from(IGNORED_CLASSES, (cls) => `.${cls}`),
].join(', ');

/** Tag names that introduce a vertical boundary (newline before + after).
 *  `<pre>`, `<li>`, `<ul>`, `<ol>`, `<blockquote>`, `<table>`, `<tr>` are
 *  handled separately because they need extra structure (verbatim text,
 *  bullets, cell separators, etc.). */
const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'SECTION', 'ARTICLE', 'HEADER', 'FOOTER',
  'NAV', 'ASIDE', 'FIGURE', 'FIGCAPTION',
  'DL', 'DT', 'DD',
]);

interface WalkContext {
  /** Active list type, if we are inside an `<ul>` or `<ol>`. */
  listType?: 'ul' | 'ol';
  /** 1-based index of the current `<li>` inside its parent list. */
  listIndex?: number;
}

function hasIgnoredClass(el: Element): boolean {
  if (el.getAttribute(COPY_IGNORE_ATTR) === 'true') return true;
  for (const cls of IGNORED_CLASSES) {
    if (el.classList.contains(cls)) return true;
  }
  return false;
}

/** Prefix every line of `text` with "> " for blockquote rendering. Empty
 *  lines get a bare "> " so the quote block reads as one continuous unit
 *  when pasted into other markdown-aware tools. */
function indentBlockquote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.length ? `> ${line}` : '>'))
    .join('\n');
}

type CopyPart = string | { reference: string };

function joinCopyParts(parts: CopyPart[]): string {
  let text = '';
  let afterReference = false;
  for (const part of parts) {
    if (part === '') continue;
    const isReference = typeof part !== 'string';
    if (afterReference && isReference) text += ' ';
    text += isReference ? part.reference : part;
    afterReference = isReference;
  }
  return text;
}

export function formatCopyReference(path: string, label?: string): string {
  return label && label !== path ? `${label} (${path})` : path;
}

function hasCopyableSubtreeContent(node: Node): boolean {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    return (node.textContent ?? '').trim().length > 0;
  }
  if (node.nodeType === 11 /* DOCUMENT_FRAGMENT_NODE */) {
    for (const child of Array.from(node.childNodes)) {
      if (hasCopyableSubtreeContent(child)) return true;
    }
    return false;
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) return false;
  const el = node as Element;
  if (hasIgnoredClass(el)) return false;
  const tag = el.tagName;
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return false;
  if (tag === 'IMG') {
    const source = (el.getAttribute(CHAT_IMAGE_PATH_ATTR) || el.getAttribute('src'))?.trim();
    const alt = el.getAttribute('alt')?.trim();
    return Boolean((source && !/^(?:data|blob|javascript|vbscript):/i.test(source)) || alt);
  }
  for (const child of Array.from(el.childNodes)) {
    if (hasCopyableSubtreeContent(child)) return true;
  }
  return false;
}

function walkPre(node: Node, out: CopyPart[]): void {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    out.push(node.textContent ?? '');
    return;
  }
  if (node.nodeType === 11 /* DOCUMENT_FRAGMENT_NODE */) {
    for (const child of Array.from(node.childNodes)) walkPre(child, out);
    return;
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
  const el = node as Element;
  if (hasIgnoredClass(el)) return;
  const tag = el.tagName;
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return;
  const copyText = el.getAttribute(COPY_TEXT_ATTR)?.trim();
  if (copyText && hasCopyableSubtreeContent(el)) {
    out.push({ reference: copyText });
    return;
  }
  if (tag === 'BR') {
    out.push('\n');
    return;
  }
  for (const child of Array.from(el.childNodes)) walkPre(child, out);
}

function walk(node: Node, out: CopyPart[], ctx: WalkContext): void {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    out.push(node.textContent ?? '');
    return;
  }
  if (node.nodeType === 11 /* DOCUMENT_FRAGMENT_NODE */) {
    for (const child of Array.from(node.childNodes)) walk(child, out, ctx);
    return;
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
  const el = node as Element;
  if (hasIgnoredClass(el)) return;

  const tag = el.tagName;
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return;
  const copyText = el.getAttribute(COPY_TEXT_ATTR)?.trim();
  if (copyText && hasCopyableSubtreeContent(el)) {
    if (BLOCK_TAGS.has(tag)) out.push('\n');
    out.push({ reference: copyText });
    if (BLOCK_TAGS.has(tag)) out.push('\n');
    return;
  }

  if (el.matches(LOCAL_IMAGE_PREVIEW)) {
    const caption = el.querySelector(':scope > .chat-local-image-preview-caption');
    // Uncaptioned previews are rendered next to a path badge that already
    // supplies the reference. Hoisted previews keep their badge in the caption.
    if (caption) {
      out.push('\n');
      walk(caption, out, ctx);
      out.push('\n');
    }
    return;
  }

  if (tag === 'BR') { out.push('\n'); return; }
  if (tag === 'HR') { out.push('\n---\n'); return; }
  if (tag === 'IMG') {
    const source = (el.getAttribute(CHAT_IMAGE_PATH_ATTR) || el.getAttribute('src'))?.trim();
    const alt = el.getAttribute('alt')?.trim();
    if (source && !/^(?:data|blob|javascript|vbscript):/i.test(source)) {
      out.push({ reference: formatCopyReference(source, alt) });
    } else if (alt) {
      out.push(alt);
    }
    return;
  }

  if (tag === 'PRE') {
    // Preserve preformatted whitespace and newlines verbatim while still
    // stripping ignored action buttons and expanding citation references.
    const child = el.firstElementChild;
    const source = child && child.tagName === 'CODE' && el.children.length === 1 ? child : el;
    out.push('\n');
    walkPre(source, out);
    out.push('\n');
    return;
  }

  if (tag === 'BLOCKQUOTE') {
    const sub: CopyPart[] = [];
    for (const child of Array.from(el.childNodes)) walk(child, sub, ctx);
    const text = joinCopyParts(sub).replace(/^\n+|\n+$/g, '');
    out.push('\n');
    out.push(indentBlockquote(text));
    out.push('\n');
    return;
  }

  if (tag === 'UL' || tag === 'OL') {
    const listType = tag === 'OL' ? 'ol' : 'ul';
    out.push('\n');
    let idx = 1;
    for (const child of Array.from(el.childNodes)) {
      if ((child as Element).nodeType === 1 && (child as Element).tagName === 'LI') {
        walk(child, out, { listType, listIndex: idx });
        idx += 1;
      } else {
        walk(child, out, ctx);
      }
    }
    out.push('\n');
    return;
  }

  if (tag === 'LI') {
    const prefix = ctx.listType === 'ol' ? `${ctx.listIndex ?? 1}. ` : '- ';
    out.push(prefix);
    // Children of <li> inherit no list context — nested lists set their own.
    for (const child of Array.from(el.childNodes)) walk(child, out, {});
    out.push('\n');
    return;
  }

  if (tag === 'TABLE') {
    out.push('\n');
    for (const child of Array.from(el.childNodes)) walk(child, out, ctx);
    out.push('\n');
    return;
  }

  if (tag === 'TR') {
    const cells: string[] = [];
    for (const cell of Array.from(el.children)) {
      if (cell.tagName === 'TD' || cell.tagName === 'TH') {
        const cellOut: CopyPart[] = [];
        for (const child of Array.from(cell.childNodes)) walk(child, cellOut, ctx);
        cells.push(joinCopyParts(cellOut).replace(/\s+/g, ' ').trim());
      }
    }
    out.push(cells.join('\t'));
    out.push('\n');
    return;
  }

  if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
    for (const child of Array.from(el.childNodes)) walk(child, out, ctx);
    return;
  }

  const isBlock = BLOCK_TAGS.has(tag);
  if (isBlock) out.push('\n');
  for (const child of Array.from(el.childNodes)) walk(child, out, ctx);
  if (isBlock) out.push('\n');
}

// Module-level regex literals so we don't recompile on every call. The
// walker output is generally short (one chat bubble), but `normalize` is
// in the gesture-response path and the cost is trivial to avoid.
const RE_CRLF = /\r\n/g;
const RE_TRAILING_WS = /[ \t]+\n/g;
const RE_BLANK_RUN = /\n{3,}/g;
const RE_EDGE_WS = /^\s+|\s+$/g;

/** Collapse trailing whitespace on each line, fold runs of blank lines to
 *  at most one blank line, and trim leading/trailing whitespace overall. */
function normalize(text: string): string {
  return text
    .replace(RE_CRLF, '\n')
    .replace(RE_TRAILING_WS, '\n')
    .replace(RE_BLANK_RUN, '\n\n')
    .replace(RE_EDGE_WS, '');
}

/**
 * Walk a DOM node (or DocumentFragment from `Range.cloneContents()`) and
 * return a plain-text rendering that preserves block-level newlines, list
 * bullets, blockquote indentation, and `<pre>` content.
 */
export function domNodeToPlainText(node: Node): string {
  const out: CopyPart[] = [];
  walk(node, out, {});
  return normalize(joinCopyParts(out));
}

function selectionIntersectsCopyableContent(originalRange: Range, el: Element): boolean {
  const elRange = el.ownerDocument.createRange();
  elRange.selectNodeContents(el);
  const clipped = originalRange.cloneRange();
  if (clipped.compareBoundaryPoints(Range.START_TO_START, elRange) < 0) {
    clipped.setStart(elRange.startContainer, elRange.startOffset);
  }
  if (clipped.compareBoundaryPoints(Range.END_TO_END, elRange) > 0) {
    clipped.setEnd(elRange.endContainer, elRange.endOffset);
  }
  if (clipped.collapsed) return false;
  return hasCopyableSubtreeContent(clipped.cloneContents());
}

/**
 * Convert the active selection into plain text using the same rules as
 * `domNodeToPlainText`. Returns an empty string if the selection is empty
 * or collapsed.
 */
export function selectionToPlainText(sel: Selection | null): string {
  if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
  const originalRange = sel.getRangeAt(0);
  const range = originalRange.cloneRange();
  // cloneContents omits ancestors of the boundary text nodes, including a
  // reference whose label alone was selected and chrome whose class hides it.
  const boundary = (node: Node) => (
    node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement
  )?.closest(SELECTION_BOUNDARY);
  const start = boundary(originalRange.startContainer);
  const end = boundary(originalRange.endContainer);
  if (start && end && start === end && !hasIgnoredClass(start) && !selectionIntersectsCopyableContent(originalRange, start)) {
    return '';
  }
  if (start?.parentNode) {
    if (!hasIgnoredClass(start) && !selectionIntersectsCopyableContent(originalRange, start)) {
      if (!start.contains(originalRange.endContainer)) {
        range.setStartAfter(start);
      }
    } else {
      range.setStartBefore(start);
    }
  }
  if (end?.parentNode) {
    if (!hasIgnoredClass(end) && !selectionIntersectsCopyableContent(originalRange, end)) {
      if (!end.contains(originalRange.startContainer)) {
        range.setEndBefore(end);
      }
    } else {
      range.setEndAfter(end);
    }
  }
  return domNodeToPlainText(range.cloneContents());
}

/** Recover chat text from a browser-provided HTML fragment during mixed file paste. */
export function readChatClipboardText(html: string, plainText: string): string | null {
  if (!plainText.trim() || (!html.includes(COPY_TEXT_ATTR) && !html.includes('chat-event'))) return null;
  const template = document.createElement('template');
  template.innerHTML = html;
  if (!template.content.querySelector(`${COPY_REFERENCE}, .chat-event`)) return null;
  return domNodeToPlainText(template.content);
}
