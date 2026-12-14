/**
 * Scan forward from `innerStart` (immediately after `#N:(`) to locate the
 * matching closing `)` using balanced parenthesis depth, stopping at line breaks.
 * Returns the index of `)` or `-1` if unbalanced / interrupted by a newline.
 */
export function findTaggedAttachmentCloseParen(text: string, innerStart: number): number {
  let parenDepth = 1;
  for (let i = innerStart; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\r' || ch === '\n') return -1;
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) return i;
    }
  }
  return -1;
}
