/**
 * Replace template placeholders with literal strings.
 *
 * Uses a replacer callback `() => value` so `$` sequences inside substituted code
 * or values (`$'`, `$&`, `` $` ``, `$1`, etc.) never expand as RegExp replacement
 * patterns.
 */
export function replaceLiteralPlaceholders(
  template: string,
  replacements: ReadonlyArray<readonly [string | RegExp, string]>,
): string {
  let result = template;
  for (const [pattern, value] of replacements) {
    result = typeof pattern === 'string'
      ? result.replaceAll(pattern, () => value)
      : result.replace(pattern, () => value);
  }
  return result;
}
