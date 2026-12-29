/**
 * Human-readable origin formatting for Work Reports and Work Plans.
 * Never exposes raw `deck_*` or `deck_sub_*` session identifiers in the UI.
 */

const DECK_PREFIX = 'deck_';
const DECK_SUB_PREFIX = 'deck_sub_';
// Matches variable-length lowercase/uppercase hex code points emitted by `shared/sanitize-project-name.ts`
// (e.g. `u3b1`, `u5bf9`, `u20bb7`). Only decodes non-ASCII scalar values (>= 0x80) to avoid altering ASCII tokens.
const UNICODE_TOKEN_RE = /^u([0-9a-fA-F]{2,6})$/;
const ROLE_SUFFIX_RE = /_(?:brain|main|w\d+|worker\d*)$/i;

function decodeCodePointHex(hex: string): string | null {
  const code = Number.parseInt(hex, 16);
  if (!Number.isFinite(code) || code < 0x80 || code > 0x10ffff) return null;
  if (code >= 0xd800 && code <= 0xdfff) return null;
  return String.fromCodePoint(code);
}

function decodeEncodedSegment(segment: string): { text: string; isUnicode: boolean } {
  const m = UNICODE_TOKEN_RE.exec(segment);
  if (m) {
    const ch = decodeCodePointHex(m[1]!);
    if (ch !== null) {
      return { text: ch, isUnicode: true };
    }
  }
  return { text: segment, isUnicode: false };
}

/**
 * Decodes a `deck_<encoded>[_<role>]` session key into a readable name.
 * Returns `''` for `deck_sub_*` keys (since sub-session IDs are opaque).
 */
export function decodeDeckSessionName(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith(DECK_SUB_PREFIX)) return '';
  if (!trimmed.startsWith(DECK_PREFIX)) return trimmed;

  const withoutPrefix = trimmed.slice(DECK_PREFIX.length);
  const withoutRole = withoutPrefix.replace(ROLE_SUFFIX_RE, '');
  if (!withoutRole) return '';

  // Also decode literal \uXXXX escapes if present.
  const normalized = withoutRole.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => {
    const code = Number.parseInt(hex, 16);
    if (!Number.isFinite(code) || code < 0x20 || code === 0x7f) return '';
    if (code >= 0xd800 && code <= 0xdfff) return '';
    return String.fromCodePoint(code);
  });

  const parts = normalized.split('_').filter(Boolean);
  if (parts.length === 0) return '';

  let out = '';
  let prevWasUnicode = false;
  for (const part of parts) {
    const decoded = decodeEncodedSegment(part);
    if (!out) {
      out = decoded.text;
    } else if (decoded.isUnicode && prevWasUnicode) {
      out += decoded.text;
    } else if (decoded.isUnicode || prevWasUnicode) {
      out += ` ${decoded.text}`;
    } else {
      out += `_${decoded.text}`;
    }
    prevWasUnicode = decoded.isUnicode;
  }

  return out.trim();
}

export function isRawDeckSessionKey(raw: string | null | undefined): boolean {
  const trimmed = (raw ?? '').trim();
  return trimmed.startsWith(DECK_PREFIX);
}

function sanitizeReadablePart(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith(DECK_SUB_PREFIX)) return '';
  if (trimmed.startsWith(DECK_PREFIX)) return decodeDeckSessionName(trimmed);
  return trimmed;
}

export interface WorkReportOriginInput {
  serverName?: string | null;
  projectName?: string | null;
  sessionLabel?: string | null;
  sessionName?: string | null;
}

/**
 * Produces a concise human-readable origin label:
 * `<readableSessionOrProject> · <serverName>`, omitting empty segments and
 * deduplicating identical parts (case-insensitive).
 * Never returns raw `deck_*` or `deck_sub_*` identifiers.
 */
export function formatWorkReportOriginLabel(input: WorkReportOriginInput): string {
  const primary = sanitizeReadablePart(input.sessionLabel)
    || sanitizeReadablePart(input.projectName)
    || decodeDeckSessionName(input.sessionName);
  const server = (input.serverName ?? '').trim();

  const parts: string[] = [];
  const seen = new Set<string>();
  for (const part of [primary, server]) {
    if (!part) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(part);
  }
  return parts.join(' · ');
}

/**
 * Formats a concise readable session label for reply prompts / dispatch targets,
 * avoiding raw `deck_*` or `deck_sub_*` identifiers.
 */
export function formatWorkReportReadableSession(
  input: Pick<WorkReportOriginInput, 'sessionLabel' | 'projectName' | 'sessionName'>,
): string {
  return sanitizeReadablePart(input.sessionLabel)
    || sanitizeReadablePart(input.projectName)
    || decodeDeckSessionName(input.sessionName);
}

/**
 * Formats a source filter dropdown option label (`<label> (<count>)`).
 * Returns `''` if the raw key is blank or an opaque `deck_sub_*` identifier.
 */
export function formatWorkReportSourceFilterOption(rawValue: string | null | undefined, count: number): string {
  const label = sanitizeReadablePart(rawValue);
  if (!label) return '';
  return `${label} (${count})`;
}
