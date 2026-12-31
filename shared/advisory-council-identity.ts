/**
 * Two-layer identity composition for Advisory Council advisors:
 *   1. Council Shared Identity (`IMCODES_COUNCIL_SHARED_IDENTITY` block) shared across all seats.
 *   2. Advisor Individual Identity (`IMCODES_ADVISOR_INDIVIDUAL_IDENTITY` block or verbatim
 *      custom text preserved for adopted sub-sessions).
 *
 * Inheritance order (later overrides conflicts):
 *   User -> Org/Project -> Council Shared Identity -> Advisor Individual Identity
 */

export const ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS = 4_000 as const;
export const ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS = 2_000 as const;

export const IMCODES_COUNCIL_SHARED_IDENTITY_START = '<!-- IMCODES_COUNCIL_SHARED_IDENTITY_START -->' as const;
export const IMCODES_COUNCIL_SHARED_IDENTITY_END = '<!-- IMCODES_COUNCIL_SHARED_IDENTITY_END -->' as const;
export const IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START = '<!-- IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START -->' as const;
export const IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END = '<!-- IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END -->' as const;

const ESCAPE_MARKER_RE = /<!--(\\*)(?=\s*IMCODES_(?:COUNCIL_SHARED|ADVISOR_INDIVIDUAL)_IDENTITY_(?:START|END)\s*-->)/giu;
const UNESCAPE_MARKER_RE = /<!--(\\*)(?:\\)(?=\s*IMCODES_(?:COUNCIL_SHARED|ADVISOR_INDIVIDUAL)_IDENTITY_(?:START|END)\s*-->)/giu;

function normalizeText(raw: string): string {
  return raw.normalize('NFC').replace(/\r\n?/gu, '\n');
}

/**
 * Reversible escape for literal Council identity markers inside user-supplied text.
 * Preserves exact original content across `unescapeCouncilIdentityMarkers(escapeCouncilIdentityMarkers(x)) === x`.
 */
export function escapeCouncilIdentityMarkers(text: string): string {
  return text.replace(ESCAPE_MARKER_RE, '<!--$1\\');
}

/** Reverse one layer of `escapeCouncilIdentityMarkers`. */
export function unescapeCouncilIdentityMarkers(text: string): string {
  return text.replace(UNESCAPE_MARKER_RE, '<!--$1');
}

export function containsRawCouncilIdentityMarker(text: string | null | undefined): boolean {
  if (typeof text !== 'string' || !text) return false;
  return /<!--\s*IMCODES_(?:COUNCIL_SHARED|ADVISOR_INDIVIDUAL)_IDENTITY_(?:START|END)\s*-->/iu.test(text);
}

function sanitizeBoundedIdentity(
  raw: unknown,
  fieldLabel: string,
  maxChars: number,
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'string') {
    return { ok: false, message: `${fieldLabel} must be a string` };
  }
  if (raw.includes('\0')) {
    return { ok: false, message: `${fieldLabel} contains invalid null byte` };
  }
  const normalized = normalizeText(raw).trim();
  if (!normalized) {
    return { ok: true, value: undefined };
  }
  if ([...normalized].length > maxChars) {
    return { ok: false, message: `${fieldLabel} exceeds ${maxChars} chars` };
  }
  return { ok: true, value: normalized };
}

export function sanitizeCouncilSharedIdentity(
  raw: unknown,
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  return sanitizeBoundedIdentity(raw, 'sharedIdentity', ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS);
}

export function sanitizeAdvisorIndividualIdentity(
  raw: unknown,
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  return sanitizeBoundedIdentity(raw, 'roleGuidance', ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS);
}

interface MarkedBlockRange {
  start: number;
  end: number;
  inner: string;
}

/**
 * Match a managed START..END block ONLY when the START line appears at offset 0.
 * Never scans into downstream user text to avoid deleting pasted marker pairs.
 * Operates on exact string offsets without normalizing line endings in the remainder.
 */
function findLeadingMarkedBlockRange(
  text: string,
  startMarker: string,
  endMarker: string,
): MarkedBlockRange | null {
  let pos = 0;
  const len = text.length;
  const firstNl = text.indexOf('\n');
  const firstLineEnd = firstNl >= 0 ? firstNl : len;
  const firstLine = text.slice(0, firstLineEnd).replace(/\r$/u, '');
  if (firstLine.trim() !== startMarker) {
    return null;
  }
  const openInnerStart = firstNl >= 0 ? firstNl + 1 : len;
  pos = openInnerStart;
  while (pos <= len) {
    const nextNl = text.indexOf('\n', pos);
    const lineEnd = nextNl >= 0 ? nextNl : len;
    const line = text.slice(pos, lineEnd).replace(/\r$/u, '');
    if (line.trim() === endMarker) {
      const innerEnd = pos > openInnerStart ? pos - 1 : openInnerStart;
      const inner = text.slice(openInnerStart, innerEnd).replace(/\r$/u, '').trim();
      return { start: 0, end: nextNl >= 0 ? nextNl + 1 : len, inner };
    }
    if (nextNl < 0) break;
    pos = nextNl + 1;
  }
  return null;
}

/**
 * Match the first complete standalone START..END block with no intervening START lines.
 * Used only inside already-managed content for the individual wrapper block.
 */
function findFirstStandaloneBlock(
  text: string,
  startMarker: string,
  endMarker: string,
): MarkedBlockRange | null {
  const lines = text.split('\n');
  let offset = 0;
  let openStartOffset = -1;
  let openInnerStart = -1;
  for (const line of lines) {
    const lineStart = offset;
    const lineEnd = lineStart + line.length;
    const trimmed = line.trim();
    if (trimmed === startMarker) {
      openStartOffset = lineStart;
      openInnerStart = lineEnd + 1;
    } else if (trimmed === endMarker && openStartOffset >= 0) {
      const inner = openInnerStart <= lineStart
        ? text.slice(openInnerStart, Math.max(openInnerStart, lineStart - 1))
        : '';
      return { start: openStartOffset, end: lineEnd, inner: inner.trim() };
    }
    offset = lineEnd + 1;
  }
  return null;
}

function wrapBlock(startMarker: string, content: string, endMarker: string): string {
  return `${startMarker}\n${content}\n${endMarker}`;
}

/**
 * Strip ONLY a leading managed Council Shared Identity block at offset 0.
 * Never deletes paired markers occurring inside user-authored text.
 * Preserves original line endings (including CRLF) inside the user body.
 * When `isManaged` is explicitly `false`, returns the original content untouched.
 * When `unescapeBody` is true (e.g. on detach after managed adoption), reverses
 * one layer of `escapeCouncilIdentityMarkers` so original text is restored byte-for-byte.
 */
export function stripCouncilSharedIdentityBlock(
  content: string | null | undefined,
  opts?: { unescapeBody?: boolean; isManaged?: boolean },
): string {
  if (typeof content !== 'string') return '';
  if (opts?.isManaged === false) return content;
  const match = findLeadingMarkedBlockRange(
    content,
    IMCODES_COUNCIL_SHARED_IDENTITY_START,
    IMCODES_COUNCIL_SHARED_IDENTITY_END,
  );
  if (!match) {
    // Fallback only if there was leading whitespace before a managed block.
    const leadingTrimmed = content.trimStart();
    if (leadingTrimmed !== content) {
      const trimmedMatch = findLeadingMarkedBlockRange(
        leadingTrimmed,
        IMCODES_COUNCIL_SHARED_IDENTITY_START,
        IMCODES_COUNCIL_SHARED_IDENTITY_END,
      );
      if (trimmedMatch) {
        const remainder = leadingTrimmed.slice(trimmedMatch.end).replace(/^(?:\r?\n)+/u, '');
        return opts?.unescapeBody ? unescapeCouncilIdentityMarkers(remainder) : remainder;
      }
    }
    return content;
  }
  const remainder = content.slice(match.end).replace(/^(?:\r?\n)+/u, '');
  return opts?.unescapeBody ? unescapeCouncilIdentityMarkers(remainder) : remainder;
}

/** Extract the leading Council Shared Identity text (unescaped), or empty string when absent. */
export function extractCouncilSharedIdentity(
  content: string | null | undefined,
  opts?: { isManaged?: boolean },
): string {
  if (typeof content !== 'string') return '';
  if (opts?.isManaged === false) return '';
  const match = findLeadingMarkedBlockRange(
    content.trimStart(),
    IMCODES_COUNCIL_SHARED_IDENTITY_START,
    IMCODES_COUNCIL_SHARED_IDENTITY_END,
  );
  return match ? unescapeCouncilIdentityMarkers(match.inner) : '';
}

/** True when `content` begins with a complete managed Council Shared Identity block. */
export function hasManagedCouncilSharedIdentityBlock(content: string | null | undefined): boolean {
  if (typeof content !== 'string') return false;
  const normalized = normalizeText(content).trimStart();
  return findLeadingMarkedBlockRange(
    normalized,
    IMCODES_COUNCIL_SHARED_IDENTITY_START,
    IMCODES_COUNCIL_SHARED_IDENTITY_END,
  ) !== null;
}

/** True when the individual (non-shared) section is wrapped in the managed Advisor Individual block. */
export function hasManagedAdvisorIndividualBlock(content: string | null | undefined): boolean {
  const withoutShared = stripCouncilSharedIdentityBlock(content);
  if (!withoutShared) return false;
  return findFirstStandaloneBlock(
    withoutShared,
    IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START,
    IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END,
  ) !== null;
}

/**
 * Extract the clean individual identity with any leading managed Council Shared block
 * and Advisor Individual wrapper removed (unescaped).
 */
export function extractAdvisorIndividualIdentity(
  content: string | null | undefined,
  opts?: { unescape?: boolean; isManaged?: boolean },
): string {
  const withoutShared = stripCouncilSharedIdentityBlock(content, { isManaged: opts?.isManaged });
  if (!withoutShared) return '';
  const shouldUnescape = opts?.unescape !== false;
  if (opts?.isManaged === false) {
    return withoutShared;
  }
  const match = findFirstStandaloneBlock(
    withoutShared,
    IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START,
    IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END,
  );
  if (!match) {
    return shouldUnescape ? unescapeCouncilIdentityMarkers(withoutShared) : withoutShared;
  }
  const before = withoutShared.slice(0, match.start).replace(/\s+$/u, '');
  const after = withoutShared.slice(match.end).replace(/^\s+/u, '');
  const parts = [before, match.inner, after].filter(Boolean);
  const joined = parts.join('\n\n').trim();
  return shouldUnescape ? unescapeCouncilIdentityMarkers(joined) : joined;
}

/**
 * Idempotently compose an advisor's `session`-scoped identity from an optional Council
 * Shared Identity block followed by the advisor's individual identity.
 *
 * - `existingIsManaged = false` (first-time adopt of raw custom session text): NEVER
 *   strips any marker block from `existingContent`. Escapes literal markers reversibly
 *   when wrapping with a managed shared block so detach restores the exact original text.
 * - `existingIsManaged = true` (default): strips ONLY a leading managed shared block
 *   at offset 0 and preserves the remaining individual section verbatim.
 * - When `individualIdentity` is explicitly supplied, it is escaped and wrapped inside
 *   `IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START..END`.
 */
export function composeAdvisorSessionIdentity(params: {
  sharedIdentity?: string | null;
  individualIdentity?: string | null;
  existingContent?: string | null;
  existingIsManaged?: boolean;
}): { content: string; escapedExisting: boolean } | string;
export function composeAdvisorSessionIdentity(params: {
  sharedIdentity?: string | null;
  individualIdentity?: string | null;
  existingContent?: string | null;
  existingIsManaged?: boolean;
}): string {
  return composeAdvisorSessionIdentityDetailed(params).content;
}

export function composeAdvisorSessionIdentityDetailed(params: {
  sharedIdentity?: string | null;
  individualIdentity?: string | null;
  existingContent?: string | null;
  existingIsManaged?: boolean;
  /** Independent ownership flag for the non-shared individual section; defaults to `existingIsManaged`. */
  existingIndividualIsManaged?: boolean;
  /** True when `existingContent`'s user body was already escaped once on a prior injection. */
  existingBodyAlreadyEscaped?: boolean;
  unescapeBodyWhenUnwrapped?: boolean;
}): { content: string; escapedExisting: boolean } {
  const sharedClean = typeof params.sharedIdentity === 'string'
    ? escapeCouncilIdentityMarkers(normalizeText(params.sharedIdentity).trim())
    : '';
  const sharedIsManaged = params.existingIsManaged !== false;
  const individualIsManaged = params.existingIndividualIsManaged ?? sharedIsManaged;
  const bodyAlreadyEscaped = params.existingBodyAlreadyEscaped === true;

  let individualSection = '';
  let escapedExisting = false;

  if (typeof params.individualIdentity === 'string') {
    const cleanInd = escapeCouncilIdentityMarkers(normalizeText(params.individualIdentity).trim());
    if (cleanInd) {
      individualSection = wrapBlock(
        IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START,
        cleanInd,
        IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END,
      );
    }
  } else if (typeof params.existingContent === 'string') {
    // Strip a leading shared block ONLY when the system actually owns it.
    const body = sharedIsManaged
      ? stripCouncilSharedIdentityBlock(params.existingContent, { isManaged: true })
      : params.existingContent;
    if (body.trim()) {
      if (individualIsManaged) {
        // System-generated individual wrapper: preserve verbatim (never backslash-escape its markers!).
        individualSection = body;
      } else if (sharedClean) {
        if (bodyAlreadyEscaped) {
          // Already escaped once on prior injection: keep verbatim (never double-escape).
          individualSection = body;
        } else {
          // Raw unmanaged custom text being wrapped with a shared block: escape literal markers reversibly.
          const escaped = escapeCouncilIdentityMarkers(body);
          escapedExisting = escaped !== body;
          individualSection = escaped;
        }
      } else if (params.unescapeBodyWhenUnwrapped && sharedIsManaged) {
        // Unwrapping a previously escaped adopted body back to raw text.
        individualSection = unescapeCouncilIdentityMarkers(body);
      } else {
        // No shared block injected: leave raw unmanaged text byte-for-byte untouched.
        individualSection = body;
      }
    }
  }

  const sections: string[] = [];
  if (sharedClean) {
    sections.push(wrapBlock(
      IMCODES_COUNCIL_SHARED_IDENTITY_START,
      sharedClean,
      IMCODES_COUNCIL_SHARED_IDENTITY_END,
    ));
  }
  if (individualSection) {
    sections.push(individualSection);
  }
  return { content: sections.join('\n\n'), escapedExisting };
}
