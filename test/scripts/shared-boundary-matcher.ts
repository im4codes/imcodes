import { basename } from 'node:path';

const LEAD_BOUNDARY = '(?<![A-Za-z0-9_.-])';
const TAIL_BOUNDARY = '(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compile a boundary-aware matcher that detects references to a `shared/*` file
 * in non-JS text files (Rust, shell, YAML, JSON, C/ObjC, PowerShell, etc.)
 * without false-matching prefix-sharing sibling files (e.g. matching
 * `shared/live-control.ts` against `shared/live-control-p2p-protocol.json`).
 */
export function compileSharedFileTextMatcher(candidate: string): (text: string) => boolean {
  const base = basename(candidate);
  const isTs = candidate.endsWith('.ts');
  const stem = isTs ? basename(candidate, '.ts') : base;
  const exactBaseRe = new RegExp(`${LEAD_BOUNDARY}${escapeRegExp(base)}${TAIL_BOUNDARY}`);

  let stemSpecRe: RegExp | null = null;
  if (isTs) {
    const relDir = candidate.slice(0, candidate.length - base.length);
    const dirPattern = relDir
      .split('/')
      .filter((segment) => segment.length > 0)
      .map(escapeRegExp)
      .join('[\\\\/]');
    const prefixPattern = dirPattern ? `${dirPattern}[\\\\/]` : '';
    stemSpecRe = new RegExp(
      `${LEAD_BOUNDARY}${prefixPattern}${escapeRegExp(stem)}(?:\\.(?:ts|mts|cts|js|mjs|cjs))?${TAIL_BOUNDARY}`,
    );
  }

  return (text: string): boolean => {
    if (!text.includes(stem)) return false;
    if (exactBaseRe.test(text)) return true;
    return stemSpecRe !== null && stemSpecRe.test(text);
  };
}
