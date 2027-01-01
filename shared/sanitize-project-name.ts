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
const RAW_SUB_SESSION_ID_RE = /^deck_sub_([A-Za-z0-9_-]+)$/;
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

function normalizeDisplayValue(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(DISPLAY_CONTROL_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
}

function truncateDisplayValue(value: string, maxChars: number): string {
  if (!value) return '';
  return [...value].slice(0, maxChars).join('');
}

function isPureEncodedUnicodeSlug(raw: string): boolean {
  const tokens = raw.split('_');
  if (tokens.length < 2) return false;
  return tokens.every((token) => decodeUnicodeToken(token) !== null);
}

/** Return the opaque sub-session ID from `deck_sub_<id>`, or null. */
export function extractRawSubSessionId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = RAW_SUB_SESSION_ID_RE.exec(trimmed);
  return match?.[1] ?? null;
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

function maybeDecodeBareSlug(raw: string, sessionMainSlug: string | null): string | null {
  if (!raw) return null;
  if (sessionMainSlug && raw === sessionMainSlug) {
    return decodeSanitizedProjectSlug(raw);
  }
  if (isPureEncodedUnicodeSlug(raw)) {
    return decodeSanitizedProjectSlug(raw);
  }
  return null;
}

function formatCompositeAliasIfRaw(input: {
  label: string;
  sessionName: string;
  sessionMainSlug: string | null;
  sessionSubId: string | null;
  projectName: string;
  subFallbackLabel: string;
  serverId: string;
  truncatedAliasMinChars: number;
}): string | null {
  if (!input.label.includes(':')) return null;
  const parts = input.label.split(':').map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;

  const decodedProject = input.projectName && input.projectName !== 'unknown-project' && !isRawSessionNameToken(input.projectName)
    ? decodeSanitizedProjectSlug(input.projectName)
    : '';
  const detectedSubIds = new Set<string>();
  if (input.sessionSubId) detectedSubIds.add(input.sessionSubId);
  for (const part of parts) {
    const id = extractRawSubSessionId(part);
    if (id) detectedSubIds.add(id);
  }
  const isAliasAtTruncationLimit = input.truncatedAliasMinChars > 0
    && [...input.label].length >= input.truncatedAliasMinChars;

  let modified = false;
  let sawSubSegment = false;
  const outParts: string[] = [];

  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (input.serverId && i === 0 && seg === input.serverId) {
      modified = true;
      continue;
    }
    if (RAW_SUB_SESSION_NAME_RE.test(seg)) {
      modified = true;
      sawSubSegment = true;
      if (decodedProject) {
        outParts.push(decodedProject);
      }
      continue;
    }
    const mainSlug = extractRawMainSessionProjectSlug(seg);
    if (mainSlug) {
      modified = true;
      outParts.push(decodedProject || decodeSanitizedProjectSlug(mainSlug));
      continue;
    }
    if (
      seg.startsWith('deck_')
      && input.sessionName
      && isRawSessionNameToken(input.sessionName)
      && input.sessionName.startsWith(seg)
    ) {
      modified = true;
      if (RAW_SUB_SESSION_NAME_RE.test(input.sessionName)) {
        sawSubSegment = true;
        if (decodedProject) outParts.push(decodedProject);
      } else if (input.sessionMainSlug) {
        outParts.push(decodedProject || decodeSanitizedProjectSlug(input.sessionMainSlug));
      }
      continue;
    }
    // Truncated auto-generated alias (no canonical sessionKey available): recover from
    // project context when present, otherwise omit the truncated raw `deck_*` tail.
    if (
      i === parts.length - 1
      && isAliasAtTruncationLimit
      && /^deck_[a-z0-9_]+$/.test(seg)
    ) {
      modified = true;
      if (decodedProject) {
        outParts.push(decodedProject);
      } else if (input.sessionMainSlug) {
        outParts.push(decodeSanitizedProjectSlug(input.sessionMainSlug));
      }
      continue;
    }
    if (detectedSubIds.has(seg)) {
      modified = true;
      sawSubSegment = true;
      continue;
    }
    const bareDecoded = maybeDecodeBareSlug(seg, input.sessionMainSlug);
    if (bareDecoded && bareDecoded !== seg) {
      modified = true;
      outParts.push(bareDecoded);
      continue;
    }
    outParts.push(seg);
  }

  if (!modified) return null;
  if (sawSubSegment) {
    const hasDistinctReadableSub = outParts.some((seg, idx) => (
      idx > 0
      && !detectedSubIds.has(seg)
      && seg.toLowerCase() !== decodedProject.toLowerCase()
    ));
    if (!hasDistinctReadableSub && input.subFallbackLabel) {
      const alreadyHasFallback = outParts.some((seg) => seg.toLowerCase() === input.subFallbackLabel.toLowerCase());
      if (!alreadyHasFallback) outParts.push(input.subFallbackLabel);
    }
  }
  const deduped = outParts.filter((seg, idx) => (
    idx === 0 || seg.toLowerCase() !== outParts[idx - 1]!.toLowerCase()
  ));
  return deduped.join(':') || input.subFallbackLabel || '';
}

/**
 * Format a clean human-readable display name for a session without leaking raw
 * `deck_*` / `deck_sub_*` identifiers, legacy bare encoded slugs, composite
 * `server:session[:sub]` auto-aliases, or over-length truncated keys.
 * All pattern matching runs on full untruncated values; truncation applies only to the result.
 */
export function formatReadableSessionDisplayName(input: {
  sessionName?: string | null;
  label?: string | null;
  projectName?: string | null;
  subFallbackLabel?: string;
  serverId?: string | null;
  /** When positive, trailing `deck_[a-z0-9_]+` segments in aliases at/above this length are treated as truncated raw keys. */
  truncatedAliasMinChars?: number;
  maxChars?: number;
}): string {
  const maxChars = input.maxChars ?? 128;
  const fullSession = normalizeDisplayValue(input.sessionName);
  const fullLabel = normalizeDisplayValue(input.label);
  const fullProject = normalizeDisplayValue(input.projectName);
  const fullSubFallback = normalizeDisplayValue(input.subFallbackLabel);
  const fullServerId = normalizeDisplayValue(input.serverId);
  const truncatedAliasMinChars = input.truncatedAliasMinChars ?? 0;

  const sessionMainSlug = extractRawMainSessionProjectSlug(fullSession);
  const sessionSubId = extractRawSubSessionId(fullSession);

  if (fullLabel && fullLabel !== fullSession) {
    const compositeFormatted = formatCompositeAliasIfRaw({
      label: fullLabel,
      sessionName: fullSession,
      sessionMainSlug,
      sessionSubId,
      projectName: fullProject,
      subFallbackLabel: fullSubFallback,
      serverId: fullServerId,
      truncatedAliasMinChars,
    });
    if (compositeFormatted !== null) {
      return truncateDisplayValue(compositeFormatted, maxChars);
    }

    if (!isRawSessionNameToken(fullLabel)) {
      if (sessionSubId && fullLabel === sessionSubId) {
        return truncateDisplayValue(fullSubFallback, maxChars);
      }
      if (
        truncatedAliasMinChars > 0
        && [...fullLabel].length >= truncatedAliasMinChars
        && /^deck_[a-z0-9_]+$/.test(fullLabel)
      ) {
        if (fullProject && fullProject !== 'unknown-project' && !isRawSessionNameToken(fullProject)) {
          return truncateDisplayValue(decodeSanitizedProjectSlug(fullProject), maxChars);
        }
        if (sessionMainSlug) {
          return truncateDisplayValue(decodeSanitizedProjectSlug(sessionMainSlug), maxChars);
        }
        return truncateDisplayValue(fullSubFallback, maxChars);
      }
      const decodedBare = maybeDecodeBareSlug(fullLabel, sessionMainSlug);
      if (decodedBare) {
        return truncateDisplayValue(decodedBare, maxChars);
      }
      return truncateDisplayValue(fullLabel, maxChars);
    }
  }

  if (fullLabel && fullLabel.includes(':')) {
    const compositeFormatted = formatCompositeAliasIfRaw({
      label: fullLabel,
      sessionName: fullSession,
      sessionMainSlug,
      sessionSubId,
      projectName: fullProject,
      subFallbackLabel: fullSubFallback,
      serverId: fullServerId,
      truncatedAliasMinChars,
    });
    if (compositeFormatted !== null) {
      return truncateDisplayValue(compositeFormatted, maxChars);
    }
  }

  if (fullSession && RAW_SUB_SESSION_NAME_RE.test(fullSession)) {
    return truncateDisplayValue(fullSubFallback, maxChars);
  }

  if (fullProject && fullProject !== 'unknown-project' && !isRawSessionNameToken(fullProject)) {
    const decodedProject = decodeSanitizedProjectSlug(fullProject);
    return truncateDisplayValue(decodedProject, maxChars);
  }

  if (sessionMainSlug) {
    return truncateDisplayValue(decodeSanitizedProjectSlug(sessionMainSlug), maxChars);
  }

  if (fullLabel) {
    if (RAW_SUB_SESSION_NAME_RE.test(fullLabel)) {
      return truncateDisplayValue(fullSubFallback, maxChars);
    }
    const labelMainSlug = extractRawMainSessionProjectSlug(fullLabel);
    if (labelMainSlug) {
      return truncateDisplayValue(decodeSanitizedProjectSlug(labelMainSlug), maxChars);
    }
    const decodedBare = maybeDecodeBareSlug(fullLabel, null);
    if (decodedBare) {
      return truncateDisplayValue(decodedBare, maxChars);
    }
    return truncateDisplayValue(fullLabel, maxChars);
  }

  return truncateDisplayValue(fullSession, maxChars);
}
