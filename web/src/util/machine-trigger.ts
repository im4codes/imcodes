/**
 * Inline `^` (and Chinese IME Shift+6 ellipsis `……`) machine-reference trigger
 * for the composer, mirroring the alias `;` trigger (`matchInlineAliasTrigger`).
 * A lone `^` or `……` (`\u2026\u2026`) at start-of-line or after whitespace
 * opens the machine picker; the captured query filters it. Independent of `;`
 * (alias) and `@` (mention).
 */
import { MACHINE_REF_NAME_MAX } from '@shared/machine-reference.js';

// Name class mirrors MACHINE_NAME_PATTERN; the length bound is built from the
// shared constant so the cap stays single-source (a regex quantifier cannot
// interpolate a constant literal, so the pattern is composed at module load).
const NAME_CLASS = '[\\p{L}\\p{N}._-]';
// Boundary before `^` or fullwidth `＾` (\uFF3E): start, whitespace, CJK, or fullwidth
// punctuation excluding `＾` itself (so `＾＾` / `^＾` / `＾^` never match).
const CARET_BOUNDARY_PREFIX = String.raw`(?:^|[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFF3D\uFF3F-\uFFEF])`;
// Trigger prefix: `^` or `＾` after CARET_BOUNDARY_PREFIX, OR Chinese IME Shift+6 ellipsis
// `……` (\u2026\u2026) strictly at start-or-after-whitespace (never mid-prose like `等等……`).
const MACHINE_INLINE_TRIGGER_RE = new RegExp(
  `(?:${CARET_BOUNDARY_PREFIX}[\\^\uFF3E]|(?:^|\\s)\u2026\u2026)(${NAME_CLASS}{0,${MACHINE_REF_NAME_MAX}})$`,
  'u',
);
// Same shape, for stripping the trailing trigger + query fragment on insert.
const MACHINE_INLINE_STRIP_RE = new RegExp(
  `(?:(${CARET_BOUNDARY_PREFIX})[\\^\uFF3E]|(^|\\s)\u2026\u2026)${NAME_CLASS}{0,${MACHINE_REF_NAME_MAX}}$`,
  'u',
);
// Single-token query fragment valid for inline `^` paste filtering (no whitespace,
// no converted `^^(...)` markers, no embedded `^` / `＾` / `……` triggers).
const MACHINE_INLINE_QUERY_PASTE_RE = new RegExp(`^${NAME_CLASS}{1,${MACHINE_REF_NAME_MAX}}$`, 'u');

/**
 * Return true when a trimmed pasted string is a valid single-token machine
 * query fragment for filtering an already-open inline `^` picker.
 */
export function isInlineMachineQueryPaste(trimmedText: string): boolean {
  return MACHINE_INLINE_QUERY_PASTE_RE.test(trimmedText);
}

/**
 * Return the query after a trailing inline `^`, fullwidth `＾`, or `……` trigger
 * (possibly empty), or null. Word-boundary checks prevent false triggers on mid-word
 * ASCII carets (`foo^bar`, `a^`), prose ellipses (`等等……`), single backspaced ellipsis
 * (`…`), `^^(...)` / `＾＾` markers, and repeated ellipses (`…………` / `………`).
 */
export function matchInlineMachineTrigger(text: string): string | null {
  return MACHINE_INLINE_TRIGGER_RE.exec(text)?.[1] ?? null;
}

/** Strip a trailing inline `^query`, `＾query`, or `……query` fragment, keeping the boundary prefix. */
export function stripInlineMachineTrigger(text: string): string {
  return text.replace(MACHINE_INLINE_STRIP_RE, (_m, caretLead?: string, ellipsisLead?: string) => caretLead ?? ellipsisLead ?? '');
}
