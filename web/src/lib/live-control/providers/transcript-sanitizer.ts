/**
 * Sanitizes leaked raw tool-call XML fragments from streaming and finalized
 * assistant transcripts without altering natural speech, CJK punctuation,
 * brackets, math comparisons, or standalone commit SHAs in prose.
 */

type ToolTagName = 'function' | 'tool_call' | 'param';

const COMPLETE_FUNCTION_BLOCK_RE = /<function\b[^>]*>[\s\S]*?<\/function\s*>/gi;
const COMPLETE_TOOL_CALL_BLOCK_RE = /<tool_call\b[^>]*>[\s\S]*?<\/tool_call\s*>/gi;
const COMPLETE_PARAM_BLOCK_RE = /<param\b[^>]*>[\s\S]*?<\/param\s*>/gi;
const SELF_CLOSING_TOOL_TAG_RE = /<(?:function|tool_call|param)(?:\b|=)[^>]*\/>/gi;
// Printable ASCII excluding `<` (0x3c) and `>` (0x3e) so CJK prose/punctuation
// and unrelated angle-bracketed text immediately preceding an orphan closing tag stay intact.
const ORPHAN_CLOSE_TAG_RE = /[\x21-\x3b\x3d\x3f-\x7e]*<\/(?:function|tool_call|param)\s*>/gi;
const TRAILING_ORPHAN_VALUE_RE = /[\x21-\x3b\x3d\x3f-\x7e]+$/;
const UNCLOSED_TOOL_BLOCK_RE = /<(?:function|tool_call|param)(?:\b|=)[^>]*>[\s\S]*$/i;
const TRAILING_PARTIAL_TOOL_OPEN_RE = /<(?:function|tool_call|param)(?:\b|=)[^>]*$/i;
const TRAILING_PARTIAL_TAG_NAME_RE = /<\/?(?:f(?:u(?:n(?:c(?:t(?:i(?:o(?:n\s*)?)?)?)?)?)?)?|t(?:o(?:o(?:l(?:_(?:c(?:a(?:l(?:l\s*)?)?)?)?)?)?)?)?|p(?:a(?:r(?:a(?:m\s*)?)?)?)?)$/i;
const TRAILING_TAG_PREFIX_RE = /<\/?$/;
const TRAILING_STANDALONE_HEX_RE = /(?:^|[^A-Za-z0-9_])([0-9a-f]{8,})$/i;
const OPEN_OR_CLOSE_TOOL_TAG_RE = /<(\/?)(function|tool_call|param)\b[^>]*>/i;

const CLOSE_TAG_BY_NAME: Record<ToolTagName, RegExp> = {
  function: /<\/function\s*>/i,
  tool_call: /<\/tool_call\s*>/i,
  param: /<\/param\s*>/i,
};

function findPartialToolTagStart(text: string): number {
  const openMatch = TRAILING_PARTIAL_TOOL_OPEN_RE.exec(text);
  if (openMatch) return openMatch.index;
  const nameMatch = TRAILING_PARTIAL_TAG_NAME_RE.exec(text);
  if (nameMatch) return nameMatch.index;
  const bareMatch = TRAILING_TAG_PREFIX_RE.exec(text);
  if (bareMatch) return bareMatch.index;
  return -1;
}

function findTrailingStandaloneHexStart(text: string): number {
  const match = TRAILING_STANDALONE_HEX_RE.exec(text);
  if (!match || !match[1]) return -1;
  return text.length - match[1].length;
}

function findPartialCloseTagStart(text: string, tagName: ToolTagName): number {
  const target = `</${tagName}`;
  const lower = text.toLowerCase();
  const maxCheck = Math.min(text.length, target.length + 16);
  const startOffset = text.length - maxCheck;
  for (let i = startOffset; i < text.length; i += 1) {
    const tail = lower.slice(i);
    if (tail === '<' || tail === '</') return i;
    if (target.startsWith(tail)) return i;
    if (tail.startsWith(target) && /^\s*$/.test(tail.slice(target.length))) return i;
  }
  return -1;
}

/**
 * Strip complete, orphaned, self-closing, and trailing incomplete tool-call XML
 * fragments from a complete or finalized assistant transcript string.
 */
export function sanitizeAssistantTranscriptText(raw: string): string {
  if (!raw) return '';
  let didStrip = false;
  const replace = (input: string, re: RegExp): string => input.replace(re, () => {
    didStrip = true;
    return '';
  });

  let out = replace(raw, COMPLETE_FUNCTION_BLOCK_RE);
  out = replace(out, COMPLETE_TOOL_CALL_BLOCK_RE);
  out = replace(out, COMPLETE_PARAM_BLOCK_RE);
  out = replace(out, SELF_CLOSING_TOOL_TAG_RE);
  out = replace(out, ORPHAN_CLOSE_TAG_RE);
  out = replace(out, UNCLOSED_TOOL_BLOCK_RE);
  out = replace(out, TRAILING_PARTIAL_TOOL_OPEN_RE);
  out = replace(out, TRAILING_PARTIAL_TAG_NAME_RE);

  if (didStrip) {
    out = out.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '');
  }
  return out;
}

/**
 * Stateful streaming sanitizer that buffers cross-delta split tool tags and
 * trailing standalone hex/ID tokens (for 1 delta) so malformed tool-call XML
 * never flashes in live captions while normal prose streams without delay.
 */
export class AssistantTranscriptStreamSanitizer {
  private activeTag: ToolTagName | null = null;
  private pending = '';

  pushDelta(delta: string): string {
    if (!delta) return '';
    let buf = this.pending + delta;
    this.pending = '';
    let out = '';
    let didStrip = false;

    while (buf.length > 0) {
      if (this.activeTag !== null) {
        const closeRe = CLOSE_TAG_BY_NAME[this.activeTag];
        const closeMatch = closeRe.exec(buf);
        if (closeMatch) {
          buf = buf.slice(closeMatch.index + closeMatch[0].length);
          this.activeTag = null;
          didStrip = true;
          continue;
        }
        const partialIdx = findPartialCloseTagStart(buf, this.activeTag);
        this.pending = partialIdx >= 0 ? buf.slice(partialIdx) : '';
        didStrip = true;
        break;
      }

      const tagMatch = OPEN_OR_CLOSE_TOOL_TAG_RE.exec(buf);
      if (tagMatch) {
        const isClose = tagMatch[1] === '/';
        const tagName = tagMatch[2]!.toLowerCase() as ToolTagName;
        const fullTag = tagMatch[0];
        const before = buf.slice(0, tagMatch.index);
        const after = buf.slice(tagMatch.index + fullTag.length);
        didStrip = true;

        if (isClose) {
          out += before.replace(TRAILING_ORPHAN_VALUE_RE, '');
        } else {
          out += before;
          if (!fullTag.endsWith('/>')) {
            this.activeTag = tagName;
          }
        }
        buf = after;
        continue;
      }

      const partialIdx = findPartialToolTagStart(buf);
      if (partialIdx >= 0) {
        const partial = buf.slice(partialIdx);
        let holdStart = partialIdx;
        // Keep an immediately preceding hex/ID token buffered alongside a potential closing tag
        // so splits like "7b4586da72c6a7" + "</pa" + "ram>" are swallowed completely.
        if (partial.startsWith('</') || partial === '<') {
          const hexStart = findTrailingStandaloneHexStart(buf.slice(0, partialIdx));
          if (hexStart >= 0) {
            holdStart = hexStart;
          }
        }
        out += buf.slice(0, holdStart);
        this.pending = buf.slice(holdStart);
        break;
      }

      const hexStart = findTrailingStandaloneHexStart(buf);
      if (hexStart >= 0) {
        out += buf.slice(0, hexStart);
        this.pending = buf.slice(hexStart);
        break;
      }

      out += buf;
      buf = '';
    }

    if (didStrip) {
      out = out.replace(/[ \t]{2,}/g, ' ');
      if (out.trim().length === 0) return '';
    }
    return out;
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
    this.pending = '';
  }
}
