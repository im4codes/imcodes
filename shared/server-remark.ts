import { CONTROL_BIDI_RE, nfc } from './machine-reference.js';

/** Hard limit on optional server / controlled-node remark (Unicode codepoints). */
export const SERVER_REMARK_MAX_CHARS = 20;

/** Canonical error code when remark validation fails. */
export const SERVER_REMARK_ERROR = 'invalid_remark' as const;

export type ServerRemarkError = typeof SERVER_REMARK_ERROR;

export type ServerRemarkNormalizationResult =
  | { ok: true; remark: string | null }
  | { ok: false; error: ServerRemarkError };

/** Count Unicode codepoints (not UTF-16 code units). */
export function countRemarkCodepoints(value: string): number {
  return [...value].length;
}

/**
 * Normalize an optional server or controlled-node remark subtitle.
 *
 * - `null`, `""`, or whitespace-only clears the remark (`{ ok: true, remark: null }`).
 * - Normalizes to NFC, collapses CR/LF/tabs and repeated ASCII spaces into single spaces,
 *   and trims outer whitespace so single-line rendering never embeds line breaks.
 * - Rejects remaining control/bidi characters or strings exceeding `SERVER_REMARK_MAX_CHARS`
 *   Unicode codepoints.
 */
export function normalizeServerRemarkInput(raw: unknown): ServerRemarkNormalizationResult {
  if (raw === null) return { ok: true, remark: null };
  if (typeof raw !== 'string') return { ok: false, error: SERVER_REMARK_ERROR };

  const singleLine = nfc(raw).replace(/[\r\n\t]+/g, ' ');
  if (CONTROL_BIDI_RE.test(singleLine)) {
    return { ok: false, error: SERVER_REMARK_ERROR };
  }
  const normalized = singleLine.replace(/ {2,}/g, ' ').trim();
  if (!normalized) return { ok: true, remark: null };
  if (countRemarkCodepoints(normalized) > SERVER_REMARK_MAX_CHARS) {
    return { ok: false, error: SERVER_REMARK_ERROR };
  }
  return { ok: true, remark: normalized };
}

/**
 * Defensive read-path normalizer for server/web DTOs so corrupted or stale strings
 * never inject line breaks or bidi/control chars into single-line UI surfaces.
 */
export function sanitizeServerRemarkForRead(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const result = normalizeServerRemarkInput(raw);
  return result.ok ? result.remark : null;
}
