/**
 * Replace template placeholders with literal strings.
 *
 * Uses `split(pattern).join(value)` for string patterns (ES2020-compatible,
 * non-overlapping) and a replacer callback `() => value` for RegExp patterns
 * so `$` sequences inside substituted code or values (`$'`, `$&`, `` $` ``,
 * `$1`, etc.) never expand as RegExp replacement patterns.
 */
export function replaceLiteralPlaceholders(
  template: string,
  replacements: ReadonlyArray<readonly [string | RegExp, string]>,
): string {
  let result = template;
  for (const [pattern, value] of replacements) {
    if (typeof pattern === 'string') {
      result = pattern.length === 0 ? result : result.split(pattern).join(value);
    } else {
      result = result.replace(pattern, () => value);
    }
  }
  return result;
}
