export const HIDDEN_PROMPT_DIRECTIVES_START = '<!-- IMCODES_HIDDEN_DIRECTIVES -->' as const;
export const HIDDEN_PROMPT_DIRECTIVES_END = '<!-- /IMCODES_HIDDEN_DIRECTIVES -->' as const;

/**
 * Append AI-only instructions inside canonical hidden-directive markers so the
 * full text reaches the provider while display renderers strip the block.
 */
export function wrapHiddenPromptDirectives(visibleText: string, hiddenDirectives: string): string {
  const hidden = hiddenDirectives.trim();
  if (!hidden) return visibleText;
  const visible = visibleText.trimEnd();
  const block = `${HIDDEN_PROMPT_DIRECTIVES_START}\n${hidden}\n${HIDDEN_PROMPT_DIRECTIVES_END}`;
  return visible ? `${visible}\n\n${block}` : block;
}

interface HiddenSpan {
  start: number;
  end: number;
}

function matchFenceLine(text: string, lineStart: number): { char: '`' | '~'; length: number; lineEnd: number } | null {
  let cursor = lineStart;
  let indent = 0;
  while (indent < 3 && text[cursor] === ' ') {
    cursor += 1;
    indent += 1;
  }
  const ch = text[cursor];
  if (ch !== '`' && ch !== '~') return null;
  let length = 0;
  while (text[cursor + length] === ch) length += 1;
  if (length < 3) return null;
  const nl = text.indexOf('\n', cursor + length);
  const lineEnd = nl === -1 ? text.length : nl;
  // CommonMark: backtick code fence info strings cannot contain backticks;
  // e.g. line-start ```` ```example``` ```` is an inline code span, not a fence.
  if (ch === '`' && text.slice(cursor + length, lineEnd).includes('`')) {
    return null;
  }
  return { char: ch, length, lineEnd };
}

function findMatchingInlineBackticks(text: string, openEnd: number, runLength: number): number {
  let cursor = openEnd;
  while (cursor < text.length) {
    const ch = text[cursor];
    // Inline code spans never cross blank-line paragraph breaks, so a stray
    // backtick in a user's custom answer cannot swallow a later hidden block.
    if (ch === '\n') {
      let next = cursor + 1;
      if (text[next] === '\r') next += 1;
      if (text[next] === '\n') return -1;
      cursor += 1;
      continue;
    }
    if (ch === '`') {
      let len = 1;
      while (text[cursor + len] === '`') len += 1;
      if (len === runLength) return cursor + len;
      cursor += len;
      continue;
    }
    cursor += 1;
  }
  return -1;
}

/**
 * Locate matched `START ... END` directive spans outside fenced code blocks and
 * properly closed inline backtick code spans. Unclosed opening markers are left
 * untouched: when a newer `START` appears before `END`, the earlier unclosed
 * `START` stays literal user text and only the newer `START ... END` is paired.
 */
function findHiddenDirectiveSpans(text: string): HiddenSpan[] {
  const spans: HiddenSpan[] = [];
  let fence: { char: '`' | '~'; length: number } | null = null;
  let atLineStart = true;
  let openStart = -1;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (atLineStart && (char === '`' || char === '~' || char === ' ')) {
      const candidate = matchFenceLine(text, index);
      if (candidate) {
        if (!fence) {
          fence = { char: candidate.char, length: candidate.length };
          index = candidate.lineEnd;
          atLineStart = true;
          continue;
        }
        const leadingSpaces = text.slice(index, candidate.lineEnd).match(/^ */)?.[0].length ?? 0;
        const afterFence = text.slice(index + leadingSpaces + candidate.length, candidate.lineEnd);
        if (candidate.char === fence.char && candidate.length >= fence.length && /^[ \t\r]*$/.test(afterFence)) {
          fence = null;
          index = candidate.lineEnd;
          atLineStart = true;
          continue;
        }
      }
    }

    if (char === '\n') {
      atLineStart = true;
      continue;
    }
    atLineStart = false;

    if (fence) continue;

    if (char === '`') {
      let runLength = 1;
      while (text[index + runLength] === '`') runLength += 1;
      const closeEnd = findMatchingInlineBackticks(text, index + runLength, runLength);
      if (closeEnd !== -1) {
        index = closeEnd - 1;
        continue;
      }
      index += runLength - 1;
      continue;
    }

    if (char !== '<') continue;

    if (text.startsWith(HIDDEN_PROMPT_DIRECTIVES_START, index)) {
      // If a previous START was never closed, preserve it as literal text and
      // pair only the newest START with an upcoming END.
      openStart = index;
      index += HIDDEN_PROMPT_DIRECTIVES_START.length - 1;
      continue;
    }

    if (openStart !== -1 && text.startsWith(HIDDEN_PROMPT_DIRECTIVES_END, index)) {
      spans.push({
        start: openStart,
        end: index + HIDDEN_PROMPT_DIRECTIVES_END.length,
      });
      openStart = -1;
      index += HIDDEN_PROMPT_DIRECTIVES_END.length - 1;
    }
  }

  return spans;
}

/**
 * Remove matched hidden-directive blocks outside fenced/inline code spans while
 * cleaning up blank lines left behind at each removed boundary.
 */
export function stripHiddenPromptDirectives(text: string): string {
  if (!text || !text.includes(HIDDEN_PROMPT_DIRECTIVES_START) || !text.includes(HIDDEN_PROMPT_DIRECTIVES_END)) {
    return text;
  }
  const spans = findHiddenDirectiveSpans(text);
  if (spans.length === 0) return text;

  let out = '';
  let cursor = 0;
  for (const span of spans) {
    const before = text.slice(cursor, span.start);
    out += before;
    cursor = span.end;

    const afterRemaining = text.slice(cursor);
    const hasNonWsBefore = /\S/.test(out);
    const hasNonWsAfter = /\S/.test(afterRemaining);

    if (!hasNonWsBefore && !hasNonWsAfter) {
      out = '';
      cursor = text.length;
      break;
    }
    if (!hasNonWsAfter) {
      out = out.replace(/[ \t\r\n]+$/, '');
      continue;
    }
    if (!hasNonWsBefore) {
      out = '';
      const leadingWs = afterRemaining.match(/^[ \t\r\n]+/);
      if (leadingWs) cursor += leadingWs[0].length;
      continue;
    }

    // Both sides have content: collapse extra blank lines strictly at the seam.
    const trailingMatch = out.match(/[ \t]*\r?\n(?:[ \t]*\r?\n)*$/);
    const leadingMatch = afterRemaining.match(/^[ \t]*\r?\n(?:[ \t]*\r?\n)*/);
    if (trailingMatch && leadingMatch) {
      out = out.slice(0, -trailingMatch[0].length) + '\n\n';
      cursor += leadingMatch[0].length;
    } else if (trailingMatch && trailingMatch[0].length > 2) {
      out = out.slice(0, -trailingMatch[0].length) + '\n\n';
    }
  }
  out += text.slice(cursor);
  return out;
}
