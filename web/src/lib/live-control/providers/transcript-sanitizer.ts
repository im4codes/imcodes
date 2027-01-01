/**
 * Linear-time sanitizer for leaked raw tool-call XML fragments in streaming and
 * finalized assistant transcripts. Preserves natural speech, CJK punctuation,
 * brackets, math comparisons, non-tool tags, and standalone commit SHAs.
 */

type ToolTagName = 'function' | 'tool_call' | 'param';

type ParsedTag =
  | { kind: 'open'; tagName: ToolTagName; end: number }
  | { kind: 'self_close'; tagName: ToolTagName; end: number }
  | { kind: 'close'; tagName: ToolTagName; end: number }
  | { kind: 'partial_open' }
  | { kind: 'partial_open_bare' }
  | { kind: 'partial_close' };

const TOOL_TAG_NAMES: readonly ToolTagName[] = ['function', 'tool_call', 'param'];
const LITERAL_ORPHAN_VALUES = new Set(['true', 'false', 'null', 'undefined']);

function isToolTagName(name: string): name is ToolTagName {
  return name === 'function' || name === 'tool_call' || name === 'param';
}

function isPrefixOfToolTag(prefix: string): boolean {
  if (!prefix) return true;
  return TOOL_TAG_NAMES.some((tag) => tag.startsWith(prefix));
}

function isAsciiLetterOrUnderscore(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHexChar(code: number): boolean {
  return isAsciiDigit(code) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isAsciiWordChar(code: number): boolean {
  return isAsciiLetterOrUnderscore(code) || isAsciiDigit(code);
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function isPrintableAsciiNonAngle(code: number): boolean {
  return code >= 0x21 && code <= 0x7e && code !== 0x3c && code !== 0x3e;
}

function isToolTagAttrBoundary(code: number): boolean {
  return isWhitespaceCode(code) || code === 61 || code === 47; // whitespace, '=', '/'
}

function isWhitespaceOnly(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (!isWhitespaceCode(text.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * Parse a `<function>`, `<tool_call>`, or `<param>` tag (or prefix thereof)
 * starting strictly at `pos` where `text[pos] === '<'`. Zero regex backtracking.
 */
function parseToolTagAt(text: string, pos: number): ParsedTag | null {
  const len = text.length;
  let i = pos + 1;
  const isClose = i < len && text.charCodeAt(i) === 47; // '/'
  if (isClose) i += 1;

  if (i >= len) {
    return isClose ? { kind: 'partial_close' } : { kind: 'partial_open_bare' };
  }

  const nameStart = i;
  while (i < len && isAsciiLetterOrUnderscore(text.charCodeAt(i))) {
    i += 1;
  }
  const lowerName = text.slice(nameStart, i).toLowerCase();
  if (!lowerName) return null;

  const gt = text.indexOf('>', i);
  if (isClose) {
    if (gt === -1) {
      if (isToolTagName(lowerName) && isWhitespaceOnly(text, i, len)) {
        return { kind: 'partial_close' };
      }
      if (i === len && isPrefixOfToolTag(lowerName)) {
        return { kind: 'partial_close' };
      }
      return null;
    }
    if (!isToolTagName(lowerName) || !isWhitespaceOnly(text, i, gt)) {
      return null;
    }
    return { kind: 'close', tagName: lowerName, end: gt + 1 };
  }

  if (gt === -1) {
    if (i === len && isPrefixOfToolTag(lowerName)) {
      return { kind: 'partial_open' };
    }
    if (isToolTagName(lowerName) && i < len && isToolTagAttrBoundary(text.charCodeAt(i))) {
      return { kind: 'partial_open' };
    }
    return null;
  }

  if (!isToolTagName(lowerName)) return null;
  if (i < gt && !isToolTagAttrBoundary(text.charCodeAt(i))) return null;

  let trimEnd = gt;
  while (trimEnd > i && isWhitespaceCode(text.charCodeAt(trimEnd - 1))) {
    trimEnd -= 1;
  }
  const isSelfClose = trimEnd > i && text.charCodeAt(trimEnd - 1) === 47; // '/'
  return {
    kind: isSelfClose ? 'self_close' : 'open',
    tagName: lowerName,
    end: gt + 1,
  };
}

function isLeakedOrphanValue(token: string): boolean {
  if (!token) return false;
  const lower = token.toLowerCase();
  if (LITERAL_ORPHAN_VALUES.has(lower)) return true;

  const first = token[0]!;
  const last = token[token.length - 1]!;
  const isWrapped =
    (first === '"' && last === '"' && token.length >= 2)
    || (first === '\'' && last === '\'' && token.length >= 2)
    || (first === '{' && last === '}' && token.length >= 2)
    || (first === '[' && last === ']' && token.length >= 2);
  if (isWrapped) return true;

  // Preserve natural prose ending in sentence punctuation (e.g. "Done.</function>").
  if (last === '.' || last === '!' || last === '?' || last === ',' || last === ';' || last === ':') {
    return false;
  }

  let allHex = true;
  let hasDigit = false;
  let hasStruct = false;
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (isAsciiDigit(code)) {
      hasDigit = true;
    } else if (!isHexChar(code)) {
      allHex = false;
    }
    if (code === 95 || code === 61 || code === 47 || code === 92) { // '_', '=', '/', '\'
      hasStruct = true;
    }
  }
  if (hasDigit || hasStruct) return true;
  if (allHex && token.length >= 8) return true;
  return false;
}

/**
 * Strip an immediately adjacent leaked ASCII scalar/ID/JSON value right before
 * an orphan closing tool tag in O(token length), preserving prose and punctuation.
 */
function stripTrailingOrphanValue(text: string): string {
  if (!text) return '';
  let start = text.length;
  while (start > 0 && isPrintableAsciiNonAngle(text.charCodeAt(start - 1))) {
    start -= 1;
  }
  if (start === text.length) return text;
  const token = text.slice(start);
  if (!isLeakedOrphanValue(token)) return text;
  return text.slice(0, start);
}

/**
 * Identify a trailing standalone value prefix that may continue into a leaked
 * tool parameter value across deltas (digit-bearing hex/numeric IDs from the
 * first digit, >=8-char pure hex tokens, or exact literal scalars like `true`),
 * while keeping ordinary English/CJK prose immediate.
 */
function findTrailingSuspiciousIdStart(text: string): number {
  const end = text.length;
  if (end === 0) return -1;

  let start = end;
  let hasDigit = false;
  while (start > 0) {
    const code = text.charCodeAt(start - 1);
    if (!isAsciiWordChar(code)) break;
    if (isAsciiDigit(code)) hasDigit = true;
    start -= 1;
  }
  const len = end - start;
  if (len === 0) return -1;

  const token = text.slice(start);
  if (LITERAL_ORPHAN_VALUES.has(token.toLowerCase())) {
    return start;
  }

  let allHex = true;
  for (let i = 0; i < token.length; i += 1) {
    if (!isHexChar(token.charCodeAt(i))) {
      allHex = false;
      break;
    }
  }
  if (!allHex) return -1;
  if (hasDigit || len >= 8) {
    return start;
  }
  return -1;
}

function findCloseTagIndex(text: string, tagName: ToolTagName, fromPos: number): { start: number; end: number } | null {
  let pos = text.indexOf('<', fromPos);
  while (pos !== -1) {
    const tag = parseToolTagAt(text, pos);
    if (tag && tag.kind === 'close' && tag.tagName === tagName) {
      return { start: pos, end: tag.end };
    }
    pos = text.indexOf('<', pos + 1);
  }
  return null;
}

function findPartialCloseTagStart(text: string, tagName: ToolTagName): number {
  let pos = text.lastIndexOf('<');
  while (pos !== -1) {
    const tag = parseToolTagAt(text, pos);
    if (tag && tag.kind === 'partial_close') {
      const rest = text.slice(pos + 2).toLowerCase();
      if (!rest || tagName.startsWith(rest) || (rest.startsWith(tagName) && isWhitespaceOnly(rest, tagName.length, rest.length))) {
        return pos;
      }
    } else if (tag && tag.kind === 'partial_open_bare') {
      return pos;
    }
    if (pos === 0) break;
    pos = text.lastIndexOf('<', pos - 1);
  }
  return -1;
}

function finalizeStrippedText(out: string, trimEdges: boolean): string {
  if (out.trim().length === 0) return '';
  const collapsed = out.replace(/[ \t]{2,}/g, ' ');
  return trimEdges ? collapsed.trim() : collapsed;
}

/**
 * Strip complete, self-closing, orphaned, unclosed, and truncated tool-call XML
 * fragments from a complete or finalized assistant transcript string in O(n).
 */
export function sanitizeAssistantTranscriptText(raw: string): string {
  if (!raw || !raw.includes('<')) return raw;
  let pos = 0;
  let emitStart = 0;
  let out = '';
  let didStrip = false;
  let lastRemoved = false;
  let activeTag: ToolTagName | null = null;

  const flushLiteral = (end: number): void => {
    if (end > emitStart) {
      out += raw.slice(emitStart, end);
      lastRemoved = false;
    }
  };

  while (pos < raw.length) {
    const lt = raw.indexOf('<', pos);
    if (lt === -1) break;

    if (activeTag !== null) {
      const close = findCloseTagIndex(raw, activeTag, lt);
      if (!close) {
        emitStart = raw.length;
        pos = raw.length;
        didStrip = true;
        break;
      }
      activeTag = null;
      pos = close.end;
      emitStart = close.end;
      lastRemoved = true;
      didStrip = true;
      continue;
    }

    const tag = parseToolTagAt(raw, lt);
    if (!tag || tag.kind === 'partial_open_bare') {
      pos = lt + 1;
      continue;
    }

    if (tag.kind === 'open') {
      flushLiteral(lt);
      activeTag = tag.tagName;
      pos = tag.end;
      emitStart = tag.end;
      lastRemoved = true;
      didStrip = true;
      continue;
    }

    if (tag.kind === 'self_close') {
      flushLiteral(lt);
      pos = tag.end;
      emitStart = tag.end;
      lastRemoved = true;
      didStrip = true;
      continue;
    }

    if (tag.kind === 'close' || tag.kind === 'partial_close') {
      if (lt > emitStart) {
        out += stripTrailingOrphanValue(raw.slice(emitStart, lt));
      } else if (!lastRemoved) {
        out = stripTrailingOrphanValue(out);
      }
      const nextPos = tag.kind === 'close' ? tag.end : raw.length;
      pos = nextPos;
      emitStart = nextPos;
      lastRemoved = true;
      didStrip = true;
      continue;
    }

    // partial_open at end of finalized text
    flushLiteral(lt);
    pos = raw.length;
    emitStart = raw.length;
    lastRemoved = true;
    didStrip = true;
    break;
  }

  if (activeTag === null && emitStart < raw.length) {
    flushLiteral(raw.length);
  }

  return didStrip ? finalizeStrippedText(out, true) : raw;
}

/**
 * Stateful streaming sanitizer that buffers cross-delta split tool tags and
 * trailing suspicious hex/ID prefixes so malformed tool-call XML never flashes
 * in live captions while normal prose streams without delay.
 */
export class AssistantTranscriptStreamSanitizer {
  private activeTag: ToolTagName | null = null;
  private lastRemoved = false;
  private pending = '';

  pushDelta(delta: string): string {
    if (!delta) return '';
    const buf = this.pending + delta;
    this.pending = '';

    let pos = 0;
    let emitStart = 0;
    let out = '';
    let didStrip = false;
    let heldTail = false;

    const flushLiteral = (end: number): void => {
      if (end > emitStart) {
        out += buf.slice(emitStart, end);
        this.lastRemoved = false;
      }
    };

    while (pos < buf.length) {
      if (this.activeTag !== null) {
        const close = findCloseTagIndex(buf, this.activeTag, pos);
        if (close) {
          this.activeTag = null;
          pos = close.end;
          emitStart = close.end;
          this.lastRemoved = true;
          didStrip = true;
          continue;
        }
        const partialIdx = findPartialCloseTagStart(buf.slice(pos), this.activeTag);
        this.pending = partialIdx >= 0 ? buf.slice(pos + partialIdx) : '';
        emitStart = buf.length;
        this.lastRemoved = true;
        didStrip = true;
        heldTail = true;
        break;
      }

      const lt = buf.indexOf('<', pos);
      if (lt === -1) break;

      const tag = parseToolTagAt(buf, lt);
      if (!tag) {
        pos = lt + 1;
        continue;
      }

      if (tag.kind === 'open') {
        flushLiteral(lt);
        this.activeTag = tag.tagName;
        pos = tag.end;
        emitStart = tag.end;
        this.lastRemoved = true;
        didStrip = true;
        continue;
      }

      if (tag.kind === 'self_close') {
        flushLiteral(lt);
        pos = tag.end;
        emitStart = tag.end;
        this.lastRemoved = true;
        didStrip = true;
        continue;
      }

      if (tag.kind === 'close') {
        if (lt > emitStart) {
          out += stripTrailingOrphanValue(buf.slice(emitStart, lt));
        } else if (!this.lastRemoved) {
          out = stripTrailingOrphanValue(out);
        }
        pos = tag.end;
        emitStart = tag.end;
        this.lastRemoved = true;
        didStrip = true;
        continue;
      }

      // partial_open, partial_open_bare, or partial_close at end of chunk.
      let holdStart = lt;
      if (tag.kind === 'partial_close' || tag.kind === 'partial_open_bare') {
        const prefix = buf.slice(emitStart, lt);
        const idStart = findTrailingSuspiciousIdStart(prefix);
        if (idStart >= 0) {
          holdStart = emitStart + idStart;
        }
      }
      flushLiteral(holdStart);
      this.pending = buf.slice(holdStart);
      emitStart = buf.length;
      heldTail = true;
      break;
    }

    if (!heldTail && this.activeTag === null && emitStart < buf.length) {
      const tail = buf.slice(emitStart);
      const idStart = findTrailingSuspiciousIdStart(tail);
      if (idStart >= 0) {
        flushLiteral(emitStart + idStart);
        this.pending = tail.slice(idStart);
      } else {
        flushLiteral(buf.length);
      }
    }

    return didStrip ? finalizeStrippedText(out, false) : out;
  }

  finish(fullText?: string): string {
    if (typeof fullText === 'string' && fullText.length > 0) {
      this.reset();
      return sanitizeAssistantTranscriptText(fullText);
    }
    const wasInTag = this.activeTag !== null;
    const leftover = this.pending;
    this.reset();
    if (wasInTag || !leftover) return '';
    return sanitizeAssistantTranscriptText(leftover);
  }

  reset(): void {
    this.activeTag = null;
    this.lastRemoved = false;
    this.pending = '';
  }
}
