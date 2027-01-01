/**
 * Sanitize a project name into a tmux-safe session name slug.
 * Output is deterministic and restricted to lowercase letters, digits, and underscores.
 * Shared between daemon and web — import from shared/.
 */
function isAsciiLetterOrDigit(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isCombiningMark(ch: string): boolean {
  return /\p{M}/u.test(ch);
}

function appendSeparator(parts: string[]): void {
  if (parts.length === 0 || parts[parts.length - 1] === '_') return;
  parts.push('_');
}

export function sanitizeProjectName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'proj';

  const parts: string[] = [];
  for (const original of trimmed.normalize('NFKD')) {
    if (isCombiningMark(original)) continue;
    const ch = original.toLowerCase();
    const code = ch.codePointAt(0)!;
    if (isAsciiLetterOrDigit(code)) {
      parts.push(ch);
      continue;
    }
    if (/[_\-\s.]/u.test(ch)) {
      appendSeparator(parts);
      continue;
    }
    if (/\p{L}|\p{N}/u.test(ch)) {
      appendSeparator(parts);
      parts.push(`u${code.toString(16)}`);
      appendSeparator(parts);
      continue;
    }
    appendSeparator(parts);
  }

  const slug = parts.join('').replace(/^_+|_+$/g, '').replace(/_+/g, '_');
  return slug || 'proj';
}

export const DEFAULT_PROJECTS_DIR_PREFIX = '~/.imcodes/projects/';

/** Build the default working directory path `~/.imcodes/projects/<slug>` matching the brain session's project slug. */
export function buildDefaultProjectDir(rawProject: string): string {
  const trimmed = rawProject.trim();
  if (!trimmed) return DEFAULT_PROJECTS_DIR_PREFIX;
  return `${DEFAULT_PROJECTS_DIR_PREFIX}${sanitizeProjectName(trimmed)}`;
}

const ENCODED_UNICODE_TOKEN_RE = /^u([0-9a-f]{2,6})$/;
const RAW_MAIN_SESSION_NAME_RE = /^deck_(.+)_(brain|w\d+)$/;
const RAW_SUB_SESSION_NAME_RE = /^deck_sub_/;
const DISPLAY_CONTROL_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

function decodeUnicodeToken(token: string): string | null {
  const match = ENCODED_UNICODE_TOKEN_RE.exec(token);
  if (!match?.[1]) return null;
  const codePoint = Number.parseInt(match[1], 16);
  if (
    !Number.isInteger(codePoint)
    || codePoint <= 0x7f
    || codePoint > 0x10ffff
    || (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return null;
  }
  const ch = String.fromCodePoint(codePoint);
  return /\p{L}|\p{N}/u.test(ch) ? ch : null;
}

/**
 * Decode a tmux-safe slug produced by `sanitizeProjectName` back into readable text.
 * Only decodes `u<hex>` tokens representing non-ASCII letters or digits (`> 0x7f`),
 * joining consecutive decoded characters without underscores while leaving normal
 * ASCII slugs (`cd`, `my_app`, `u1_test`, `u20`, `ubuntu`, `user_2`) untouched.
 */
export function decodeSanitizedProjectSlug(slug: string): string {
  if (typeof slug !== 'string') return '';
  const trimmed = slug.trim();
  if (!trimmed) return '';
  const tokens = trimmed.split('_').filter((part) => part.length > 0);
  if (tokens.length === 0) return '';

  let result = '';
  let prevDecoded = false;
  let hasDecoded = false;

  for (const token of tokens) {
    const decoded = decodeUnicodeToken(token);
    if (decoded !== null) {
      hasDecoded = true;
      if (!result) {
        result = decoded;
      } else if (prevDecoded) {
        result += decoded;
      } else {
        result += ` ${decoded}`;
      }
      prevDecoded = true;
    } else {
      if (!result) {
        result = token;
      } else if (prevDecoded) {
        result += ` ${token}`;
      } else {
        result += `_${token}`;
      }
      prevDecoded = false;
    }
  }

  return hasDecoded ? result.trim() : trimmed;
}

function cleanDisplaySegmentValue(raw: string | null | undefined, maxChars = 128): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(DISPLAY_CONTROL_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return [...cleaned].slice(0, maxChars).join('');
}

/** Return the project slug from a raw `deck_<slug>_(brain|w<n>)` session name, or null. */
export function extractRawMainSessionProjectSlug(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || RAW_SUB_SESSION_NAME_RE.test(trimmed)) return null;
  const match = RAW_MAIN_SESSION_NAME_RE.exec(trimmed);
  return match?.[1] ?? null;
}

/** Return true when `raw` looks like an internal `deck_*` / `deck_sub_*` session identifier. */
export function isRawSessionNameToken(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return RAW_SUB_SESSION_NAME_RE.test(trimmed) || RAW_MAIN_SESSION_NAME_RE.test(trimmed);
}

/**
 * Format a clean human-readable display name for a session without leaking raw
 * `deck_*` / `deck_sub_*` identifiers or Unicode-escaped project slugs.
 * Priority: explicit readable `label` -> `subFallbackLabel` (for `deck_sub_*`) ->
 * decoded `projectName` -> decoded `deck_<slug>_(brain|w<n>)` -> non-raw fallback.
 */
export function formatReadableSessionDisplayName(input: {
  sessionName?: string | null;
  label?: string | null;
  projectName?: string | null;
  subFallbackLabel?: string;
  maxChars?: number;
}): string {
  const maxChars = input.maxChars ?? 128;
  const cleanSession = cleanDisplaySegmentValue(input.sessionName, maxChars);
  const cleanLabel = cleanDisplaySegmentValue(input.label, maxChars);
  const cleanSubFallback = cleanDisplaySegmentValue(input.subFallbackLabel, maxChars);

  if (cleanLabel && cleanLabel !== cleanSession && !isRawSessionNameToken(cleanLabel)) {
    return cleanLabel;
  }

  if (cleanSession && RAW_SUB_SESSION_NAME_RE.test(cleanSession)) {
    return cleanSubFallback;
  }

  const cleanProject = cleanDisplaySegmentValue(input.projectName, maxChars);
  if (cleanProject && cleanProject !== 'unknown-project' && !isRawSessionNameToken(cleanProject)) {
    const decodedProject = decodeSanitizedProjectSlug(cleanProject);
    return [...decodedProject].slice(0, maxChars).join('');
  }

  if (cleanSession) {
    const mainMatch = RAW_MAIN_SESSION_NAME_RE.exec(cleanSession);
    if (mainMatch?.[1]) {
      const decoded = decodeSanitizedProjectSlug(mainMatch[1]);
      return [...decoded].slice(0, maxChars).join('');
    }
  }

  if (cleanLabel) {
    if (RAW_SUB_SESSION_NAME_RE.test(cleanLabel)) {
      return cleanSubFallback;
    }
    const labelMainMatch = RAW_MAIN_SESSION_NAME_RE.exec(cleanLabel);
    if (labelMainMatch?.[1]) {
      const decoded = decodeSanitizedProjectSlug(labelMainMatch[1]);
      return [...decoded].slice(0, maxChars).join('');
    }
    return cleanLabel;
  }

  return cleanSession;
}
