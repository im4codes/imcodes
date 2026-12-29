import {
  ROOTED_FILE_REFERENCE_RE,
  chatPathHasFileExtension,
  findMarkdownLocalFileLinkSpans,
  findNonLocalReferenceRanges,
  normalizeChatFileReference,
  resolveDelimitedChatFileReference,
} from '../../shared/chat-local-path.js';

export type ImplicitAttachmentRefKind = 'markdown' | 'backtick' | 'bare';

export interface ImplicitAttachmentRefSpan {
  kind: ImplicitAttachmentRefKind;
  /** Full span to replace when swapping a deferred file to a placeholder. */
  start: number;
  end: number;
  /** Span to replace when rewriting to a transferred remotePath (destination or inner path). */
  pathStart: number;
  pathEnd: number;
  /** Raw text captured inside the path span (e.g. Markdown destination without angle brackets). */
  rawPath: string;
  /** Normalized local path (decoded from `file://` if needed). */
  normalizedPath: string;
}

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const EXPLICIT_ROOTED_PREFIX_RE = /^(?:\/(?!\/)|~[\\/]|[A-Za-z]:[\\/]|file:\/\/(?:localhost)?\/)/i;
const TRAILING_PUNCT_RE = /[.,;!?，。；！？、'"“”‘’]+$/u;
const CLOSING_TO_OPEN = new Map<string, string>([
  [')', '('], [']', '['], ['}', '{'], ['）', '（'], ['】', '【'], ['》', '《'], ['」', '「'], ['』', '『'],
]);

/** True only for rooted local paths (`/abs`, `~/`, `C:\`, `file:///...`), never relative paths or UNC/protocol-relative URLs. */
export function isRootedImplicitLocalPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return false;
  }
  return EXPLICIT_ROOTED_PREFIX_RE.test(trimmed) || WINDOWS_DRIVE_PREFIX_RE.test(trimmed);
}

/** Collect `[start, end)` ranges of fenced code blocks (`` ``` `` or `~~~`, length >= 3). */
function findFencedCodeBlockRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let cursor = 0;
  let fence: { char: '`' | '~'; length: number; start: number } | null = null;
  while (cursor < source.length) {
    const lineStart = cursor === 0 || source[cursor - 1] === '\n' || source[cursor - 1] === '\r';
    if (lineStart) {
      let lineCursor = cursor;
      while (lineCursor < source.length && (source[lineCursor] === ' ' || source[lineCursor] === '\t') && lineCursor - cursor < 3) {
        lineCursor += 1;
      }
      const ch = source[lineCursor];
      if (ch === '`' || ch === '~') {
        let runEnd = lineCursor + 1;
        while (runEnd < source.length && source[runEnd] === ch) runEnd += 1;
        const runLen = runEnd - lineCursor;
        if (fence) {
          if (fence.char === ch && runLen >= fence.length) {
            let lineEnd = runEnd;
            while (lineEnd < source.length && source[lineEnd] !== '\n' && source[lineEnd] !== '\r') lineEnd += 1;
            ranges.push([fence.start, lineEnd]);
            fence = null;
            cursor = lineEnd;
            continue;
          }
        } else if (runLen >= 3) {
          fence = { char: ch, length: runLen, start: cursor };
          cursor = runEnd;
          continue;
        }
      }
    }
    cursor += 1;
  }
  if (fence) {
    ranges.push([fence.start, source.length]);
  }
  return ranges;
}

function overlapsAny(start: number, end: number, ranges: ReadonlyArray<[number, number]>): boolean {
  return ranges.some(([left, right]) => start < right && end > left);
}

function maskRanges(source: string, ranges: ReadonlyArray<[number, number]>): string {
  if (ranges.length === 0) return source;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: string[] = [];
  let cursor = 0;
  for (const [start, end] of sorted) {
    const s = Math.max(start, cursor);
    if (s >= end) continue;
    if (s > cursor) out.push(source.slice(cursor, s));
    out.push('\0'.repeat(end - s));
    cursor = end;
  }
  if (cursor < source.length) out.push(source.slice(cursor));
  return out.join('');
}

function trimTrailingUnmatchedWrappersAndPunct(raw: string): string {
  let trimmed = raw.replace(TRAILING_PUNCT_RE, '');
  while (trimmed.length > 0) {
    const last = trimmed[trimmed.length - 1]!;
    const open = CLOSING_TO_OPEN.get(last);
    if (!open) break;
    let balance = 0;
    for (let i = 0; i < trimmed.length; i += 1) {
      if (trimmed[i] === open) balance += 1;
      else if (trimmed[i] === last) balance -= 1;
    }
    if (balance >= 0) break;
    trimmed = trimmed.slice(0, -1).replace(TRAILING_PUNCT_RE, '');
  }
  return trimmed;
}

/**
 * Scan inline backtick spans outside fenced code blocks and excluded ranges for
 * standalone rooted local paths (e.g. `` `/abs/file.pdf` ``).
 * Code examples like `` `[a.png](/abs/a.png)` `` or `` `relative/path.ts` `` are skipped.
 */
function findInlineBacktickLocalPaths(
  source: string,
  fencedRanges: ReadonlyArray<[number, number]>,
  excludedRanges: ReadonlyArray<[number, number]>,
): { refs: ImplicitAttachmentRefSpan[]; allBacktickRanges: Array<[number, number]> } {
  const refs: ImplicitAttachmentRefSpan[] = [];
  const allBacktickRanges: Array<[number, number]> = [];
  if (!source.includes('`')) return { refs, allBacktickRanges };

  let cursor = 0;
  while (cursor < source.length) {
    if (source[cursor] !== '`') {
      cursor += 1;
      continue;
    }
    const containingFence = fencedRanges.find(([start, end]) => cursor >= start && cursor < end);
    if (containingFence) {
      cursor = containingFence[1];
      continue;
    }
    let openEnd = cursor + 1;
    while (openEnd < source.length && source[openEnd] === '`') openEnd += 1;
    const runLen = openEnd - cursor;
    if (runLen >= 3) {
      cursor = openEnd;
      continue;
    }
    let search = openEnd;
    let matchedClose = -1;
    while (search < source.length) {
      const ch = source[search];
      if (ch === '\n' || ch === '\r') break;
      if (ch === '`') {
        let closeEnd = search + 1;
        while (closeEnd < source.length && source[closeEnd] === '`') closeEnd += 1;
        if (closeEnd - search === runLen) {
          matchedClose = closeEnd;
          allBacktickRanges.push([cursor, closeEnd]);
          if (!overlapsAny(cursor, closeEnd, excludedRanges)) {
            const innerRaw = source.slice(openEnd, search);
            const leadingWs = innerRaw.search(/\S/);
            if (leadingWs >= 0) {
              const trailingTrimmed = innerRaw.trimEnd();
              const pathStart = openEnd + leadingWs;
              const pathEnd = openEnd + trailingTrimmed.length;
              const candidateText = source.slice(pathStart, pathEnd);
              if (isRootedImplicitLocalPath(candidateText)) {
                const resolved = resolveDelimitedChatFileReference(candidateText, { allowSpaces: true });
                if (resolved && isRootedImplicitLocalPath(resolved) && chatPathHasFileExtension(resolved)) {
                  refs.push({
                    kind: 'backtick',
                    start: cursor,
                    end: closeEnd,
                    pathStart,
                    pathEnd,
                    rawPath: candidateText,
                    normalizedPath: resolved,
                  });
                }
              }
            }
          }
          cursor = closeEnd;
          break;
        }
        search = closeEnd;
        continue;
      }
      search += 1;
    }
    if (matchedClose < 0) {
      cursor = openEnd;
    }
  }
  return { refs, allBacktickRanges };
}

/**
 * Scan cross-machine message text for implicit local file references outside
 * fenced code blocks, URLs, and already-parsed `#N:(...)` spans:
 * 1. Markdown local file links/images (`[label](/abs/path)`, `![alt](<...>)`)
 * 2. Inline backtick rooted paths (`` `/abs/path.png` ``)
 * 3. Bare rooted paths (`/abs/path.png`, `~/path.pdf`, `C:\path.zip`, `file:///...`)
 */
export function scanImplicitLocalAttachmentReferences(
  source: string,
  excludedRanges: ReadonlyArray<[number, number]> = [],
): ImplicitAttachmentRefSpan[] {
  if (!source || (!source.includes('/') && !source.includes('\\'))) {
    return [];
  }

  const fencedRanges = findFencedCodeBlockRanges(source);
  const occupied: Array<[number, number]> = [...fencedRanges, ...excludedRanges];
  const results: ImplicitAttachmentRefSpan[] = [];

  // 1. Markdown local links / images (already skips code spans and fenced blocks).
  const mdSpans = findMarkdownLocalFileLinkSpans(source);
  for (const span of mdSpans) {
    if (overlapsAny(span.start, span.end, occupied)) continue;
    occupied.push([span.start, span.end]);
    if (!isRootedImplicitLocalPath(span.rawDestination) && !isRootedImplicitLocalPath(span.normalizedPath)) {
      continue;
    }
    if (!chatPathHasFileExtension(span.normalizedPath)) continue;
    results.push({
      kind: 'markdown',
      start: span.start,
      end: span.end,
      pathStart: span.destStart,
      pathEnd: span.destEnd,
      rawPath: span.rawDestination,
      normalizedPath: span.normalizedPath,
    });
  }

  // 2. Inline backtick rooted paths (and record ALL backtick ranges so bare scan never enters inline code).
  const { refs: backtickRefs, allBacktickRanges } = findInlineBacktickLocalPaths(source, fencedRanges, occupied);
  for (const ref of backtickRefs) {
    results.push(ref);
  }
  occupied.push(...allBacktickRanges);

  // 3. Bare rooted paths outside fenced blocks, Markdown links, inline code, `#N:(...)`, and URLs/non-local refs.
  const nonLocalRanges = findNonLocalReferenceRanges(source);
  const masked = maskRanges(source, [...occupied, ...nonLocalRanges]);
  ROOTED_FILE_REFERENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ROOTED_FILE_REFERENCE_RE.exec(masked)) !== null) {
    const start = match.index;
    const rawTrimmed = trimTrailingUnmatchedWrappersAndPunct(source.slice(start, start + match[0].length));
    if (!rawTrimmed) continue;
    // Reject tail slices of relative paths such as `sub/dir.ts`, `./a.png`, or `../b.log`.
    if (rawTrimmed.startsWith('/') && start > 0 && /[\w\p{L}\p{N}.~-]/u.test(source[start - 1]!)) {
      continue;
    }
    const end = start + rawTrimmed.length;
    if (overlapsAny(start, end, occupied)) continue;
    if (!isRootedImplicitLocalPath(rawTrimmed)) continue;
    const normalized = normalizeChatFileReference(rawTrimmed);
    if (!normalized || !isRootedImplicitLocalPath(normalized) || !chatPathHasFileExtension(normalized)) {
      continue;
    }
    occupied.push([start, end]);
    results.push({
      kind: 'bare',
      start,
      end,
      pathStart: start,
      pathEnd: end,
      rawPath: rawTrimmed,
      normalizedPath: normalized,
    });
  }

  return results.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Fast pre-check before touching credentials or filesystem stats. */
export function hasPotentialImplicitLocalAttachmentRefs(
  source: string,
  excludedRanges: ReadonlyArray<[number, number]> = [],
): boolean {
  if (!source || (!source.includes('/') && !source.includes('\\'))) {
    return false;
  }
  return scanImplicitLocalAttachmentReferences(source, excludedRanges).length > 0;
}

export interface TextSpanReplacement {
  start: number;
  end: number;
  value: string;
}

/** Apply non-overlapping `[start, end)` replacements in a single pass. */
export function applyNonOverlappingReplacements(
  source: string,
  replacements: readonly TextSpanReplacement[],
): string {
  if (replacements.length === 0) return source;
  const sorted = [...replacements].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = '';
  let cursor = 0;
  for (const rep of sorted) {
    if (rep.start < cursor || rep.end < rep.start) continue;
    out += source.slice(cursor, rep.start) + rep.value;
    cursor = rep.end;
  }
  return out + source.slice(cursor);
}
