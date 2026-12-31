import {
  chatPathHasFileExtension,
  findNonLocalReferenceRanges,
  hasExplicitLocalPathPrefix,
  isKnownBareFilename,
  isLikelyDomainPath,
  isLocalChatPath,
} from '../../../shared/chat-local-path.js';
import { findTaggedAttachmentCloseParen } from '../tagged-attachment.js';

/**
 * Plain-text local path matching helpers extracted from `ChatView.tsx`.
 *
 * Enforces strict left-boundary checks and structural validation so dates,
 * numeric ratios, CJK slash phrases, and bare slash commands (e.g. `12/29`,
 * `12/30`, `已剔12/30预付`, `2026/12/30`, `今天/明天`, ` /stop`, `HTTP/2`, `Yes/No`)
 * stay plain text while genuine local file/directory paths remain clickable.
 */

// Disallow matching immediately after identifier, digit, Unicode letter, dot, colon,
// slash, backslash, tilde, or hyphen while still allowing start-of-string, whitespace,
// quotes, brackets/parens, `=`, `,`, `;`, and CJK punctuation (e.g. `文件：/tmp/a.txt`, `（/home/k1/app）`).
export const PLAIN_TEXT_PATH_REGEX = new RegExp(
  `(?<![\\w\\p{L}\\p{N}.:\\/\\\\~\\-])(` +
    [
      String.raw`\\\\[\w.$ -]+\\[\w.$ \\-]+`,
      String.raw`[A-Za-z]:\\(?:[\w.$ -]+\\)*[\w.$ -]+`,
      String.raw`\.{1,2}\/[\w\p{L}.\-~/]+`,
      String.raw`\/[\w\p{L}.\-~][\w\p{L}.\-~/]*`,
      String.raw`[a-zA-Z_~][\w\p{L}.\-~]*(?:\/[\w\p{L}.\-~]+)+`,
    ].join('|') +
  `)`,
  'gu',
);

export interface TaggedAttachmentSpan {
  tagStart: number;
  tagEnd: number;
  badgePrefix: string;
  path: string;
}

export interface PlainTextPathMatch {
  path: string;
  start: number;
  end: number;
}

const HISTORICAL_TAGGED_RELATIVE_PATH_RE = /^[a-zA-Z_~][\w\p{L}.\-~]*(?:\/[\w\p{L}.\-~]+)+$/u;
const ALL_CAPS_ACRONYM_SLASH_RE = /^[A-Z0-9]{1,8}(?:\/[A-Z0-9]{1,8})+$/;
const ALL_DIGITS_RE = /^\d+$/;
const DATE_OR_NUMERIC_TAIL_RE = /^\d+(?:\.\d*|\p{Script=Han}+)?$/u;
const EXPLICIT_TRAILING_DIR_SEGMENT_RE = /^[a-zA-Z._][a-zA-Z0-9._-]*$/;

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

// Recognized top-level POSIX / macOS root directories allowed as single-segment `/dir` chips.
const KNOWN_POSIX_ROOT_DIRS = new Set([
  'tmp',
  'etc',
  'var',
  'opt',
  'usr',
  'bin',
  'sbin',
  'home',
  'root',
  'Users',
  'Applications',
  'Library',
  'System',
  'Volumes',
  'mnt',
  'srv',
  'proc',
  'sys',
  'dev',
  'run',
  'boot',
  'lib',
  'lib64',
  'private',
]);

// Common English slash-separated prose alternatives without a file extension or local prefix.
const COMMON_PROSE_SLASH_PAIRS = new Set([
  'yes/no',
  'on/off',
  'true/false',
  'and/or',
  'in/out',
  'up/down',
  'left/right',
  'min/max',
  'pass/fail',
  'read/write',
  'start/stop',
  'open/close',
  'show/hide',
  'get/set',
  'push/pull',
  'allow/deny',
  'enable/disable',
  'public/private',
  'light/dark',
  'dark/light',
  'online/offline',
  'input/output',
  'client/server',
  'key/value',
  'auto/manual',
  'local/remote',
  'sync/async',
  'if/else',
  'try/catch',
  'request/response',
  'parent/child',
  'source/target',
  'ios/android',
  'win/mac',
  'macos/windows',
  'linux/macos',
  'day/night',
  'month/year',
  'buy/sell',
  'pros/cons',
  'first/last',
  'before/after',
  'high/low',
  'old/new',
  'all/none',
]);

export function isTaggedLocalAttachmentPath(raw: string): boolean {
  if (!raw || raw !== raw.trim()) return false;
  if (/[\r\n\t\0]/.test(raw)) return false;
  if (/^(?:\/\/|\\\\)/.test(raw)) return false;
  if (/^(?:https?:\/\/|mailto:|javascript:|vbscript:|data:|blob:)/i.test(raw)) return false;
  if (/^file:\/\//i.test(raw)) return isLocalChatPath(raw);
  if (!raw.includes('/') && !raw.includes('\\')) {
    return isKnownBareFilename(raw, { allowSpaces: true });
  }
  const firstToken = raw.split(/\s+/)[0] ?? '';
  if (isLikelyDomainPath(raw) || isLikelyDomainPath(firstToken)) return false;
  if (!isLocalChatPath(raw)) return false;
  if (hasExplicitLocalPathPrefix(raw) || chatPathHasFileExtension(raw)) return true;
  return HISTORICAL_TAGGED_RELATIVE_PATH_RE.test(raw) && !ALL_CAPS_ACRONYM_SLASH_RE.test(raw);
}

/**
 * Scan `#N:(path)` attachment tags explicitly with parenthesis balancing so paths
 * containing spaces, parentheses (e.g. `Report (Final).pdf`), or special chars
 * do not split mid-filename and expose raw directory paths.
 */
export function extractTaggedAttachmentSpans(
  text: string,
  nonLocalRanges: ReadonlyArray<readonly [number, number]>,
): TaggedAttachmentSpan[] {
  const spans: TaggedAttachmentSpan[] = [];
  const tagStartRe = /#(\d+):\(/g;
  let match: RegExpExecArray | null;
  while ((match = tagStartRe.exec(text)) !== null) {
    const tagStart = match.index;
    const innerStart = tagStart + match[0].length;
    const closeIdx = findTaggedAttachmentCloseParen(text, innerStart);
    if (closeIdx < 0) {
      tagStartRe.lastIndex = tagStart + 1;
      continue;
    }
    const tagEnd = closeIdx + 1;
    const rawInner = text.slice(innerStart, closeIdx);
    if (
      nonLocalRanges.some(([left, right]) => left <= tagStart && tagStart < right)
      || !isTaggedLocalAttachmentPath(rawInner)
    ) {
      tagStartRe.lastIndex = tagStart + 1;
      continue;
    }
    spans.push({
      tagStart,
      tagEnd,
      badgePrefix: `#${match[1]}`,
      path: rawInner,
    });
    tagStartRe.lastIndex = tagEnd;
  }
  return spans;
}

export function isCompactBadgePath(path: string, isTaggedAttachment: boolean): boolean {
  return isTaggedAttachment || path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:\\/.test(path);
}

/**
 * Validate a regex-matched plain-text path candidate so dates, numeric ratios,
 * bare slash commands, and common prose slash pairs never render as folder capsules.
 */
export function isValidPlainTextPathCandidate(path: string): boolean {
  if (!path || path.length < 3) return false;
  if (isLikelyDomainPath(path) || /^(?:\/\/|\\\\)/.test(path)) return false;

  // Explicit Windows drive paths (`C:\...`).
  if (/^[A-Za-z]:\\/.test(path)) {
    return true;
  }

  // Explicit dot-relative or home-relative paths (`./...`, `../...`, `~/...`).
  if (path.startsWith('./') || path.startsWith('../') || path.startsWith('~/')) {
    return true;
  }

  // POSIX rooted paths (`/...`).
  if (path.startsWith('/')) {
    const hasTrailingSlash = path.endsWith('/');
    const trimmed = stripTrailingSlashes(path);
    const segments = trimmed.slice(1).split('/').filter(Boolean);
    if (segments.length === 0) return false;

    // Reject all-numeric paths/dates (`/29`, `/30`, `/2026`, `/12/30`, `/2026/12/30`).
    if (segments.every((seg) => ALL_DIGITS_RE.test(seg))) return false;

    if (segments.length === 1) {
      const seg = segments[0]!;
      if (KNOWN_POSIX_ROOT_DIRS.has(seg)) return true;
      if (chatPathHasFileExtension(trimmed)) return true;
      // Only allow an unknown single-segment rooted path when explicitly terminated by `/`
      // and shaped like an ASCII directory token (never `/30/`, `/30预付/`, or `/stop`).
      return hasTrailingSlash && EXPLICIT_TRAILING_DIR_SEGMENT_RE.test(seg);
    }

    // Reject multi-segment numeric dates/ratios carrying decimals, trailing periods,
    // or CJK suffixes (e.g. `/12/30.00`, `/12/30.`, `/12/30预付`, `/2026/12/30日`),
    // while keeping genuine directory/file paths like `/var/log/2026` or `/tmp/30.txt`.
    if (
      !chatPathHasFileExtension(trimmed)
      && segments.slice(0, -1).every((seg) => ALL_DIGITS_RE.test(seg))
      && DATE_OR_NUMERIC_TAIL_RE.test(segments[segments.length - 1]!)
    ) {
      return false;
    }

    return true;
  }

  // Unprefixed relative multi-segment paths (`src/main.ts`, `docs/file.md`, `ppt/dir/报告.pptx`).
  if (chatPathHasFileExtension(path)) {
    return true;
  }

  const trimmed = stripTrailingSlashes(path);
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.length < 2) return false;
  if (segments.every((seg) => ALL_DIGITS_RE.test(seg))) return false;
  // Reject prose-dot slash artifacts like `foo./bar` (while keeping `./`, `../`, and `foo.bar/baz`).
  if (segments.some((seg) => seg.endsWith('.') && seg !== '.' && seg !== '..')) return false;
  if (ALL_CAPS_ACRONYM_SLASH_RE.test(trimmed)) return false;

  if (segments.length === 2) {
    // Reject `v1.2/30`, `chapter/3`, `page/1`, etc. when there is no file extension.
    if (ALL_DIGITS_RE.test(segments[1]!)) return false;
    if (COMMON_PROSE_SLASH_PAIRS.has(trimmed.toLowerCase())) return false;
  }

  return true;
}

/**
 * Find validated plain-text local path matches in `chunkText`, excluding any range
 * overlapping `nonLocalRanges`.
 */
export function findPlainTextPathMatches(
  chunkText: string,
  nonLocalRanges: ReadonlyArray<readonly [number, number]> = findNonLocalReferenceRanges(chunkText),
): PlainTextPathMatch[] {
  if (!chunkText.includes('/') && !chunkText.includes('\\')) return [];
  const matches: PlainTextPathMatch[] = [];
  PLAIN_TEXT_PATH_REGEX.lastIndex = 0;
  let pm: RegExpExecArray | null;
  while ((pm = PLAIN_TEXT_PATH_REGEX.exec(chunkText)) !== null) {
    const path = pm[1];
    const start = pm.index;
    const end = start + pm[0].length;
    if (nonLocalRanges.some(([left, right]) => start < right && end > left)) continue;
    if (!isValidPlainTextPathCandidate(path)) continue;
    matches.push({ path, start, end });
  }
  return matches;
}
