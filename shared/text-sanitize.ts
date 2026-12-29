/**
 * Non-whitespace C0, DEL, and C1 control characters (preserving `\t`, `\n`, `\r`).
 * Antigravity strips these bytes from `USER_INPUT` rows in `transcript_full.jsonl`,
 * and stray bytes such as `\u0011` (DC1) can also persist inside stored memory summaries.
 */
export const NON_WHITESPACE_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g;

export function stripNonWhitespaceControlChars(text: string): string {
  return text ? text.replace(NON_WHITESPACE_CONTROL_CHARS_RE, '') : text;
}
