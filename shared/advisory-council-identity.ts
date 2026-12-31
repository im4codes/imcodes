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

const FORGED_MARKER_RE = /<!--\s*(IMCODES_(?:COUNCIL_SHARED|ADVISOR_INDIVIDUAL)_IDENTITY_(?:START|END))\s*-->/giu;

function normalizeText(raw: string): string {
  return raw.normalize('NFC').replace(/\r\n?/gu, '\n');
}

function neutralizeMarkers(text: string): string {
  return text.replace(FORGED_MARKER_RE, '[$1]');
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
  const cleaned = neutralizeMarkers(normalizeText(raw)).trim();
  if (!cleaned) {
    return { ok: true, value: undefined };
  }
  if ([...cleaned].length > maxChars) {
    return { ok: false, message: `${fieldLabel} exceeds ${maxChars} chars` };
  }
  return { ok: true, value: cleaned };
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
 * Find the first complete standalone START..END block with no intervening START lines so
 * an orphan unclosed START marker never captures downstream user text.
 */
function findMarkedBlockRange(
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
      const inner = openInnerStart <= lineStart ? text.slice(openInnerStart, Math.max(openInnerStart, lineStart - 1)) : '';
      return {
        start: openStartOffset,
        end: lineEnd,
        inner: inner.trim(),
      };
    }
    offset = lineEnd + 1;
  }
  return null;
}

function removeAllMarkedBlocks(
  raw: string,
  startMarker: string,
  endMarker: string,
): string {
  let current = raw;
  while (true) {
    const match = findMarkedBlockRange(current, startMarker, endMarker);
    if (!match) break;
    const before = current.slice(0, match.start).replace(/\s+$/u, '');
    const after = current.slice(match.end).replace(/^\s+/u, '');
    current = before && after ? `${before}\n\n${after}` : `${before}${after}`;
  }
  return current.trim();
}

function wrapBlock(startMarker: string, content: string, endMarker: string): string {
  return `${startMarker}\n${content}\n${endMarker}`;
}

/** Remove ONLY the Council Shared Identity marked block, preserving individual identity verbatim. */
export function stripCouncilSharedIdentityBlock(content: string | null | undefined): string {
  if (typeof content !== 'string') return '';
  const normalized = normalizeText(content);
  return removeAllMarkedBlocks(
    normalized,
    IMCODES_COUNCIL_SHARED_IDENTITY_START,
    IMCODES_COUNCIL_SHARED_IDENTITY_END,
  );
}

/** Extract the Council Shared Identity inner text, or empty string when absent. */
export function extractCouncilSharedIdentity(content: string | null | undefined): string {
  if (typeof content !== 'string') return '';
  const normalized = normalizeText(content);
  const match = findMarkedBlockRange(
    normalized,
    IMCODES_COUNCIL_SHARED_IDENTITY_START,
    IMCODES_COUNCIL_SHARED_IDENTITY_END,
  );
  return match ? match.inner : '';
}

/**
 * Extract the clean individual identity with both the Council Shared Identity block and
 * Advisor Individual Identity wrapper markers removed.
 */
export function extractAdvisorIndividualIdentity(content: string | null | undefined): string {
  const withoutShared = stripCouncilSharedIdentityBlock(content);
  if (!withoutShared) return '';
  const match = findMarkedBlockRange(
    withoutShared,
    IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START,
    IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END,
  );
  if (!match) return withoutShared;
  const before = withoutShared.slice(0, match.start).replace(/\s+$/u, '');
  const after = withoutShared.slice(match.end).replace(/^\s+/u, '');
  const parts = [before, match.inner, after].filter(Boolean);
  return parts.join('\n\n').trim();
}

/**
 * Idempotently compose an advisor's `session`-scoped identity from an optional Council
 * Shared Identity block followed by the advisor's individual identity.
 *
 * - When `individualIdentity` is explicitly supplied, it is wrapped inside
 *   `IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START..END`.
 * - When `individualIdentity` is omitted, any non-shared content in `existingContent`
 *   (including an already-wrapped block or an adopted sub-session's verbatim custom
 *   identity) is preserved intact without adding wrapper noise.
 * - Forged marker sequences inside user-supplied text are neutralized so boundaries
 *   cannot be spoofed or corrupted.
 */
export function composeAdvisorSessionIdentity(params: {
  sharedIdentity?: string | null;
  individualIdentity?: string | null;
  existingContent?: string | null;
}): string {
  const sharedClean = typeof params.sharedIdentity === 'string'
    ? neutralizeMarkers(normalizeText(params.sharedIdentity)).trim()
    : '';

  let individualSection = '';
  if (typeof params.individualIdentity === 'string') {
    const cleanInd = neutralizeMarkers(normalizeText(params.individualIdentity)).trim();
    if (cleanInd) {
      individualSection = wrapBlock(
        IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START,
        cleanInd,
        IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END,
      );
    }
  } else if (typeof params.existingContent === 'string') {
    const stripped = stripCouncilSharedIdentityBlock(params.existingContent);
    if (stripped) {
      // Preserve an existing genuine individual block verbatim while neutralizing
      // any forged markers outside/inside unwrapped content.
      const existingBlock = findMarkedBlockRange(
        stripped,
        IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START,
        IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END,
      );
      if (existingBlock) {
        const before = neutralizeMarkers(stripped.slice(0, existingBlock.start)).trim();
        const inner = neutralizeMarkers(existingBlock.inner).trim();
        const after = neutralizeMarkers(stripped.slice(existingBlock.end)).trim();
        const wrapped = inner
          ? wrapBlock(IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START, inner, IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END)
          : '';
        individualSection = [before, wrapped, after].filter(Boolean).join('\n\n').trim();
      } else {
        individualSection = neutralizeMarkers(stripped).trim();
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
  return sections.join('\n\n');
}
