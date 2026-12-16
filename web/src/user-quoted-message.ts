import { findTaggedAttachmentCloseParen } from './tagged-attachment.js';
import { AGENT_SKILL_REFERENCE_MARKER, splitTextByAgentSkillReferences } from '@shared/agent-skill-references.js';

export interface SplitLeadingUserQuotesResult {
  /** Leading quoted blocks with outer `> ` markers stripped, or empty when not split. */
  quotes: string[];
  /** Actual message body (retaining any leading `#N:(path)` attachment tags for bubble media hoisting). */
  body: string;
  /** Actual reply body without re-attached leading `#N:(path)` tags (for compact pinned preview). */
  replyBody: string;
}

const QUOTE_LINE_RE = /^>(?:\s?(.*))?$/;
const LEADING_TAG_START_RE = /^#(\d+):\(/;

/**
 * Consume consecutive leading `#N:(path)` attachment tags using balanced-paren
 * scanning so paths containing `(...)` are handled consistently with ChatView.
 */
function consumeLeadingAttachmentTags(text: string): { tags: string[]; restStart: number } {
  const tags: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) {
      pos += 1;
    }
    const match = LEADING_TAG_START_RE.exec(text.slice(pos));
    if (!match) break;

    const tagStart = pos;
    const innerStart = tagStart + match[0].length;
    const closeIdx = findTaggedAttachmentCloseParen(text, innerStart);
    if (closeIdx < 0) break;

    const inner = text.slice(innerStart, closeIdx);
    if (!inner.trim()) break;

    tags.push(text.slice(tagStart, closeIdx + 1));
    pos = closeIdx + 1;
  }

  if (tags.length === 0) {
    return { tags, restStart: 0 };
  }
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '\n')) {
    pos += 1;
  }
  return { tags, restStart: pos };
}

/**
 * Split one or more leading Markdown blockquote blocks (`> ...`) from the user's
 * actual reply body.
 *
 * Returns `{ quotes: [], body: text, replyBody: text }` whenever there is no
 * leading quote block, when the quote is empty, or when there is no non-empty
 * body following the quote (quote-only messages stay directly visible instead
 * of collapsing to nothing).
 */
export function splitLeadingUserQuotes(text: string): SplitLeadingUserQuotesResult {
  if (!text || !text.trim()) {
    return { quotes: [], body: text, replyBody: text };
  }

  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const { tags: leadingTags, restStart } = consumeLeadingAttachmentTags(normalized);
  const rest = normalized.slice(restStart);
  if (!rest.startsWith('>')) {
    return { quotes: [], body: text, replyBody: text };
  }

  const lines = rest.split('\n');
  const quotes: string[] = [];
  let currentBlock: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const match = QUOTE_LINE_RE.exec(line);
    if (match) {
      currentBlock.push(match[1] ?? '');
      i += 1;
      continue;
    }
    if (line.trim().length === 0 && currentBlock.length > 0) {
      let nextNonBlank = i + 1;
      while (nextNonBlank < lines.length && lines[nextNonBlank]!.trim().length === 0) {
        nextNonBlank += 1;
      }
      if (nextNonBlank < lines.length && QUOTE_LINE_RE.test(lines[nextNonBlank]!)) {
        const blockText = currentBlock.join('\n');
        if (blockText.trim().length > 0) {
          quotes.push(blockText);
        }
        currentBlock = [];
        i = nextNonBlank;
        continue;
      }
      i = nextNonBlank;
      break;
    }
    break;
  }

  if (currentBlock.length > 0) {
    const blockText = currentBlock.join('\n');
    if (blockText.trim().length > 0) {
      quotes.push(blockText);
    }
  }

  const rawBody = lines.slice(i).join('\n');
  if (quotes.length === 0 || rawBody.trim().length === 0) {
    return { quotes: [], body: text, replyBody: text };
  }

  const body = leadingTags.length > 0 ? `${leadingTags.join(' ')} ${rawBody}` : rawBody;
  return { quotes, body, replyBody: rawBody };
}

/** Return the first meaningful single-line preview across parsed quote blocks. */
export function extractQuoteSummaryLine(quotes: readonly string[]): string {
  for (const quote of quotes) {
    for (const rawLine of quote.split('\n')) {
      const cleaned = rawLine.replace(/^(?:>\s*)+/, '').replace(/\s+/g, ' ').trim();
      if (!cleaned) continue;
      if (!cleaned.includes(AGENT_SKILL_REFERENCE_MARKER)) return cleaned;
      return splitTextByAgentSkillReferences(cleaned)
        .map((seg) => (seg.type === 'skill' && seg.name ? seg.name : seg.value))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
    }
  }
  return '';
}
