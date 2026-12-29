#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { UI_LOCALES } from '../shared/ui-locale.ts';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');

export const SUPPORTED_GUIDE_LOCALES = UI_LOCALES;
export const DEFAULT_GUIDE_SOURCE_DIR = join(repoRoot, 'landing', 'guide');
export const DEFAULT_GUIDE_OUT_DIR = join(repoRoot, 'dist', 'guide');

const VOID_TAGS = new Set(['br', 'hr', 'img', 'meta', 'link', 'input', 'source', 'area', 'base', 'col', 'embed', 'param', 'track', 'wbr']);
const SKIP_SUBTREE_TAGS = new Set(['script', 'style', 'button', 'svg', 'noscript']);

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rarr: '→',
  larr: '←',
  uarr: '↑',
  darr: '↓',
  harr: '↔',
  middot: '·',
  bull: '•',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  plusmn: '±',
  le: '≤',
  ge: '≥',
  ne: '≠',
  check: '✓',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  sect: '§',
  para: '¶',
  deg: '°',
};

export function decodeHtmlEntities(input) {
  return String(input).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    const lower = entity.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)
      ? NAMED_ENTITIES[lower]
      : full;
  });
}

function parseAttributes(attrText) {
  const attrs = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    const key = m[1].toLowerCase();
    const raw = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeHtmlEntities(raw);
  }
  return attrs;
}

function hasClass(node, className) {
  const cls = node?.attrs?.class;
  if (!cls) return false;
  return cls.split(/\s+/).includes(className);
}

/**
 * Tiny zero-dependency HTML DOM parser sufficient for structured guide sections.
 * Handles raw-text elements (`pre`, `script`, `style`), void tags, and nested
 * lists/tables/callouts deterministically.
 */
function parseHtmlFragment(html) {
  const root = { type: 'root', children: [] };
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>/g;
  let lastIndex = 0;
  let m;

  while ((m = tokenRe.exec(html)) !== null) {
    if (m.index > lastIndex) {
      const text = html.slice(lastIndex, m.index);
      stack[stack.length - 1].children.push({ type: 'text', value: text });
    }
    lastIndex = tokenRe.lastIndex;

    if (m[0].startsWith('<!--')) continue;

    if (m[1]) {
      const closeTag = m[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === closeTag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const tag = m[2].toLowerCase();
    const attrs = parseAttributes(m[3] || '');
    const selfClosing = Boolean(m[4]) || VOID_TAGS.has(tag);
    const node = { type: 'element', tag, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (lastIndex < html.length) {
    stack[stack.length - 1].children.push({ type: 'text', value: html.slice(lastIndex) });
  }
  return root;
}

function shouldSkipNode(node) {
  if (node.type !== 'element') return false;
  if (SKIP_SUBTREE_TAGS.has(node.tag)) return true;
  if (node.tag === 'nav' && hasClass(node, 'chapter-pager')) return true;
  if (node.tag === 'div' && hasClass(node, 'code-head')) return true;
  if (node.tag === 'a' && hasClass(node, 'heading-anchor')) return true;
  return false;
}

function collectRawText(node) {
  if (node.type === 'text') return decodeHtmlEntities(node.value);
  if (node.type !== 'element' || shouldSkipNode(node)) return '';
  if (node.tag === 'br') return '\n';
  return node.children.map(collectRawText).join('');
}

function wrapInlineCode(text) {
  const cleaned = text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const maxRun = (cleaned.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(maxRun + 1);
  const pad = cleaned.startsWith('`') || cleaned.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${cleaned}${pad}${fence}`;
}

function collapseInlineWhitespace(text) {
  return text.replace(/[ \t\r\n]+/g, ' ');
}

function renderInlineChildren(children, opts = {}) {
  const raw = children.map((child) => renderInlineNode(child, opts)).join('');
  return collapseInlineWhitespace(raw);
}

function renderInlineNode(node, opts = {}) {
  if (node.type === 'text') {
    const decoded = decodeHtmlEntities(node.value);
    return opts.escapePipe ? decoded.replace(/\|/g, '\\|') : decoded;
  }
  if (shouldSkipNode(node)) return '';

  switch (node.tag) {
    case 'br':
      return opts.inTable ? ' / ' : '  \n';
    case 'code': {
      const text = collectRawText(node);
      const wrapped = wrapInlineCode(text);
      return opts.escapePipe ? wrapped.replace(/\|/g, '\\|') : wrapped;
    }
    case 'strong':
    case 'b': {
      const inner = renderInlineChildren(node.children, opts).trim();
      return inner ? `**${inner}**` : '';
    }
    case 'em':
    case 'i': {
      const inner = renderInlineChildren(node.children, opts).trim();
      return inner ? `*${inner}*` : '';
    }
    case 'a': {
      const inner = renderInlineChildren(node.children, opts).trim();
      const href = (node.attrs.href || '').trim();
      if (!href || href.startsWith('#')) return inner;
      if (!inner || inner === href) return href;
      const safeHref = opts.escapePipe ? href.replace(/\|/g, '\\|') : href;
      return `[${inner}](${safeHref})`;
    }
    case 'img':
      return '';
    default:
      return renderInlineChildren(node.children, opts);
  }
}

function findDescendant(node, tag) {
  if (!node || node.type !== 'element') return null;
  if (node.tag === tag) return node;
  for (const child of node.children) {
    const found = findDescendant(child, tag);
    if (found) return found;
  }
  return null;
}

function extractFenceLang(preNode) {
  const codeNode = findDescendant(preNode, 'code');
  const cls = codeNode?.attrs?.class || preNode?.attrs?.class || '';
  const m = cls.match(/\b(?:lang|language)-([a-zA-Z0-9_+-]+)\b/);
  return m ? m[1].toLowerCase() : '';
}

function renderCodeBlock(preNode) {
  const codeNode = findDescendant(preNode, 'code') ?? preNode;
  const lang = extractFenceLang(preNode);
  const raw = collectRawText(codeNode).replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const maxTicks = (raw.match(/`{3,}/g) || []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = '`'.repeat(maxTicks + 1);
  return `${fence}${lang}\n${raw}\n${fence}`;
}

function renderList(listNode, depth = 0) {
  const ordered = listNode.tag === 'ol';
  const items = listNode.children.filter((child) => child.type === 'element' && child.tag === 'li');
  const lines = [];
  const indent = '  '.repeat(depth);

  items.forEach((li, index) => {
    const prefix = ordered ? `${index + 1}. ` : '- ';
    const inlineParts = [];
    const nestedBlocks = [];

    for (const child of li.children) {
      if (child.type === 'element' && (child.tag === 'ul' || child.tag === 'ol')) {
        nestedBlocks.push(renderList(child, depth + 1));
      } else if (child.type === 'element' && (child.tag === 'pre' || (child.tag === 'div' && hasClass(child, 'code-block')))) {
        const pre = child.tag === 'pre' ? child : findDescendant(child, 'pre');
        if (pre) nestedBlocks.push(indentBlock(renderCodeBlock(pre), `${indent}  `));
      } else if (child.type === 'element' && child.tag === 'p') {
        const text = renderInlineChildren(child.children).trim();
        if (text) inlineParts.push(text);
      } else {
        inlineParts.push(renderInlineNode(child));
      }
    }

    const headText = collapseInlineWhitespace(inlineParts.join('')).trim();
    if (headText) {
      lines.push(`${indent}${prefix}${headText}`);
    } else if (nestedBlocks.length > 0) {
      lines.push(`${indent}${prefix}`.trimEnd());
    }
    for (const nested of nestedBlocks) {
      if (nested) lines.push(nested);
    }
  });

  return lines.join('\n');
}

function indentBlock(text, prefix) {
  return text.split('\n').map((line) => (line ? `${prefix}${line}` : prefix.trimEnd())).join('\n');
}

function collectTableRows(tableNode) {
  const rows = [];
  const visit = (node) => {
    if (node.type !== 'element') return;
    if (node.tag === 'tr') {
      rows.push(node);
      return;
    }
    if (node.tag === 'thead' || node.tag === 'tbody' || node.tag === 'tfoot' || node.tag === 'table') {
      for (const child of node.children) visit(child);
    }
  };
  visit(tableNode);
  return rows;
}

function renderTable(tableNode) {
  const rowNodes = collectTableRows(tableNode);
  if (rowNodes.length === 0) return '';
  const matrix = rowNodes.map((tr) =>
    tr.children
      .filter((child) => child.type === 'element' && (child.tag === 'th' || child.tag === 'td'))
      .map((cell) => renderInlineChildren(cell.children, { inTable: true, escapePipe: true }).trim()),
  ).filter((row) => row.length > 0);
  if (matrix.length === 0) return '';

  const colCount = Math.max(...matrix.map((row) => row.length));
  const padRow = (row) => {
    const out = row.slice();
    while (out.length < colCount) out.push('');
    return `| ${out.join(' | ')} |`;
  };
  const header = padRow(matrix[0]);
  const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
  const body = matrix.slice(1).map(padRow);
  return [header, sep, ...body].join('\n');
}

function renderBlocks(nodes, meta) {
  const blocks = [];
  let inlineBuffer = [];

  const flushInline = () => {
    if (inlineBuffer.length === 0) return;
    const text = collapseInlineWhitespace(inlineBuffer.map((n) => renderInlineNode(n)).join('')).trim();
    inlineBuffer = [];
    if (text) blocks.push(text);
  };

  for (const node of nodes) {
    if (shouldSkipNode(node)) continue;
    if (node.type === 'text') {
      if (node.value.trim()) inlineBuffer.push(node);
      continue;
    }
    if (node.type !== 'element') continue;

    switch (node.tag) {
      case 'h2': {
        flushInline();
        const title = collapseInlineWhitespace(renderInlineChildren(node.children)).trim();
        if (title) {
          if (!meta.title) meta.title = title;
          blocks.push(`## ${title}`);
        }
        break;
      }
      case 'h3': {
        flushInline();
        const heading = collapseInlineWhitespace(renderInlineChildren(node.children)).trim();
        if (heading) {
          meta.headings.push(heading);
          blocks.push(`### ${heading}`);
        }
        break;
      }
      case 'h4': {
        flushInline();
        const heading = collapseInlineWhitespace(renderInlineChildren(node.children)).trim();
        if (heading) blocks.push(`#### ${heading}`);
        break;
      }
      case 'p': {
        flushInline();
        const text = renderInlineChildren(node.children).trim();
        if (text) blocks.push(text);
        break;
      }
      case 'hr':
        flushInline();
        blocks.push('---');
        break;
      case 'ul':
      case 'ol': {
        flushInline();
        const rendered = renderList(node, 0);
        if (rendered) blocks.push(rendered);
        break;
      }
      case 'pre': {
        flushInline();
        blocks.push(renderCodeBlock(node));
        break;
      }
      case 'table': {
        flushInline();
        const rendered = renderTable(node);
        if (rendered) blocks.push(rendered);
        break;
      }
      case 'figure': {
        flushInline();
        const captionNode = findDescendant(node, 'figcaption');
        const imgNode = findDescendant(node, 'img');
        const caption = captionNode
          ? collapseInlineWhitespace(renderInlineChildren(captionNode.children)).trim()
          : (imgNode?.attrs?.alt || '').trim();
        if (caption) blocks.push(`*${caption}*`);
        break;
      }
      case 'div': {
        flushInline();
        if (hasClass(node, 'code-block')) {
          const pre = findDescendant(node, 'pre');
          if (pre) blocks.push(renderCodeBlock(pre));
        } else if (hasClass(node, 'callout')) {
          const innerBlocks = renderBlocks(node.children, { title: '', headings: [] });
          if (innerBlocks.length > 0) {
            const quoted = innerBlocks.join('\n\n')
              .split('\n')
              .map((line) => (line ? `> ${line}` : '>'))
              .join('\n');
            blocks.push(quoted);
          }
        } else {
          blocks.push(...renderBlocks(node.children, meta));
        }
        break;
      }
      case 'section':
      case 'article':
      case 'main':
      case 'blockquote': {
        flushInline();
        const inner = renderBlocks(node.children, meta);
        if (node.tag === 'blockquote' && inner.length > 0) {
          blocks.push(inner.join('\n\n').split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n'));
        } else {
          blocks.push(...inner);
        }
        break;
      }
      default:
        inlineBuffer.push(node);
        break;
    }
  }

  flushInline();
  return blocks;
}

function extractDocumentTitle(html, fallbackLocale) {
  const m = html.match(/<title>([\s\S]*?)<\/title>/i);
  return m ? collapseInlineWhitespace(decodeHtmlEntities(m[1])).trim() : `IM.codes User Guide (${fallbackLocale})`;
}

function extractDocumentVersion(html) {
  const metaMatch = html.match(/<meta\s+name="description"\s+content="([^"]*)"/i);
  const desc = metaMatch ? decodeHtmlEntities(metaMatch[1]) : '';
  const vm = desc.match(/\b(v\d+\.\d+(?:\.\d+)?)\b/i) ?? html.match(/\b(v\d+\.\d+(?:\.\d+)?)\b/i);
  return vm ? vm[1] : 'v1.0';
}

export function extractChaptersFromGuideHtml(html, locale) {
  const docTitle = extractDocumentTitle(html, locale);
  const version = extractDocumentVersion(html);
  const sectionRe = /<section\b[^>]*\bid="(ch(\d+)-sec)"[^>]*>([\s\S]*?)<\/section>/gi;
  const chapters = [];
  let match;

  while ((match = sectionRe.exec(html)) !== null) {
    const id = match[1];
    const number = Number.parseInt(match[2], 10);
    const innerHtml = match[3];
    const slug = `ch${String(number).padStart(2, '0')}`;
    const dom = parseHtmlFragment(innerHtml);
    const meta = { title: '', headings: [] };
    const blocks = renderBlocks(dom.children, meta);
    const markdown = `${blocks.join('\n\n').trim()}\n`;

    chapters.push({
      number,
      id,
      slug,
      title: meta.title || `Chapter ${number}`,
      headings: meta.headings,
      markdown,
    });
  }

  chapters.sort((a, b) => a.number - b.number);
  return { title: docTitle, version, chapters };
}

export function buildGuideDocs({
  sourceDir = DEFAULT_GUIDE_SOURCE_DIR,
  outDir = DEFAULT_GUIDE_OUT_DIR,
  locales = SUPPORTED_GUIDE_LOCALES,
} = {}) {
  if (!existsSync(sourceDir)) {
    return { skipped: true, reason: `guide source directory missing: ${sourceDir}`, locales: [] };
  }

  const extractedByLocale = {};
  let expectedIds = null;

  for (const locale of locales) {
    const htmlPath = join(sourceDir, `${locale}.html`);
    if (!existsSync(htmlPath)) {
      throw new Error(`Missing guide HTML for locale "${locale}": ${htmlPath}`);
    }
    const html = readFileSync(htmlPath, 'utf8');
    if (!html.trim()) {
      throw new Error(`Guide HTML is empty for locale "${locale}": ${htmlPath}`);
    }
    const extracted = extractChaptersFromGuideHtml(html, locale);
    if (extracted.chapters.length === 0) {
      throw new Error(`No <section id="chN-sec"> chapters found in ${htmlPath}`);
    }
    const ids = extracted.chapters.map((ch) => ch.id);
    if (expectedIds === null) {
      expectedIds = ids;
    } else if (ids.length !== expectedIds.length || ids.some((id, idx) => id !== expectedIds[idx])) {
      throw new Error(
        `Chapter ID mismatch for locale "${locale}": expected [${expectedIds.join(', ')}], got [${ids.join(', ')}]`,
      );
    }
    for (const ch of extracted.chapters) {
      if (!ch.markdown.trim()) {
        throw new Error(`Extracted chapter ${locale}/${ch.slug} is empty`);
      }
    }
    extractedByLocale[locale] = extracted;
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const indexLocales = {};
  let overallVersion = 'v1.0';
  for (const locale of locales) {
    const extracted = extractedByLocale[locale];
    if (locale === 'en' || overallVersion === 'v1.0') overallVersion = extracted.version;
    const localeDir = join(outDir, locale);
    mkdirSync(localeDir, { recursive: true });
    const chapterEntries = [];
    for (const ch of extracted.chapters) {
      const file = `${locale}/${ch.slug}.md`;
      const absPath = join(outDir, locale, `${ch.slug}.md`);
      writeFileSync(absPath, ch.markdown, 'utf8');
      chapterEntries.push({
        number: ch.number,
        id: ch.id,
        slug: ch.slug,
        title: ch.title,
        file,
        headings: ch.headings,
        byteSize: Buffer.byteLength(ch.markdown, 'utf8'),
      });
    }
    indexLocales[locale] = {
      title: extracted.title,
      version: extracted.version,
      chapters: chapterEntries,
    };
  }

  const indexDoc = {
    version: overallVersion,
    generatedFrom: 'landing/guide',
    locales: indexLocales,
  };
  writeFileSync(join(outDir, 'index.json'), `${JSON.stringify(indexDoc, null, 2)}\n`, 'utf8');

  return {
    skipped: false,
    outDir,
    version: overallVersion,
    locales: [...locales],
    chapterCount: expectedIds?.length ?? 0,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const result = buildGuideDocs();
  if (result.skipped) {
    console.warn(`Skipping guide docs build: ${result.reason}`);
  } else {
    console.log(
      `Built offline guide docs (${result.version}): ${result.locales.length} locales × ${result.chapterCount} chapters -> ${result.outDir}`,
    );
  }
}
