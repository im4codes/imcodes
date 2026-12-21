/**
 * Inline `:` (and fullwidth `：`) server-reference trigger for the composer,
 * mirroring the alias `;` trigger and machine `^` trigger.
 * A lone `:` (`\u003A`) or `：` (`\uFF1A`) at start-of-line or after whitespace
 * opens the searchable server picker; the captured query filters servers by
 * name, remark, or serverId. Strictly rejects double/mixed colons (`::`, `：：`,
 * `:：`, `：:`), already-inserted `::(<id>)-(<name>)` markers, URLs, times,
 * key:value pairs, and mid-prose colons (`注意：`, `请帮我查一下：`).
 */

export const SERVER_TRIGGER_QUERY_MAX = 64;

const QUERY_CLASS = '[^\\s:\\uFF1A()]';
const SERVER_INLINE_TRIGGER_RE = new RegExp(
  `(?:^|\\s)[:\\uFF1A](${QUERY_CLASS}{0,${SERVER_TRIGGER_QUERY_MAX}})$`,
  'u',
);
const SERVER_INLINE_STRIP_RE = new RegExp(
  `(^|\\s)[:\\uFF1A]${QUERY_CLASS}{0,${SERVER_TRIGGER_QUERY_MAX}}$`,
  'u',
);

/**
 * Return the query after a trailing inline `:` or fullwidth `：` trigger
 * (possibly empty), or null when the text does not end in a valid trigger.
 */
export function matchInlineServerTrigger(text: string): string | null {
  return SERVER_INLINE_TRIGGER_RE.exec(text)?.[1] ?? null;
}

/**
 * Strip a trailing inline `:query` or `：query` fragment while preserving the
 * leading whitespace boundary (if any).
 */
export function stripInlineServerTrigger(text: string): string {
  return text.replace(SERVER_INLINE_STRIP_RE, (_m, lead: string) => lead);
}
