import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * Regex matching a standalone CSS `@import` statement outside comments:
 *   @import './path.css';
 *   @import "./path.css";
 *   @import url('./path.css');
 *   @import url("./path.css");
 *   @import url(./path.css);
 */
const IMPORT_LINE_RE = /^@import\s+(?:url\(\s*(?:'([^']+)'|"([^"]+)"|([^)'"\s]+))\s*\)|'([^']+)'|"([^"]+)")([^;]*);/;
const CHARSET_RE = /^@charset\s+(?:'[^']*'|"[^"]*")\s*;/;

function stripBom(css: string): string {
  return css.charCodeAt(0) === 0xfeff ? css.slice(1) : css;
}

function isRelativeSpec(spec: string): boolean {
  return !/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(spec);
}

function resolveImportStatement(
  stmt: string,
  absFile: string,
  stack: string[],
  isRoot: boolean,
): string | null {
  const match = IMPORT_LINE_RE.exec(stmt);
  if (!match) return null;

  const spec = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? '').trim();
  const tail = (match[6] ?? '').trim();
  if (!spec || !isRelativeSpec(spec)) return stmt;

  const targetPath = resolve(dirname(absFile), spec);
  if (tail.length > 0) {
    throw new Error(
      `Unsupported conditional @import (${tail}) in ${absFile} -> ${targetPath}`,
    );
  }
  return expandStylesheet(targetPath, stack, isRoot);
}

function expandStylesheet(absFile: string, stack: string[], isRoot: boolean): string {
  if (stack.includes(absFile)) {
    throw new Error(
      `Circular CSS @import detected: ${[...stack, absFile].join(' -> ')}`,
    );
  }

  const raw = stripBom(readFileSync(absFile, 'utf8'));
  const nextStack = [...stack, absFile];

  let out = '';
  let i = 0;
  let inComment = false;
  let quote: "'" | '"' | null = null;
  let braceDepth = 0;
  // True at top-level statement boundaries (start of file, after top-level `;` or
  // `}`, skipping whitespace and comments) so same-line forms like
  // `/* theme */ @import "./a.css";`, `@charset "UTF-8"; @import "./a.css";`,
  // and `@import "./a.css"; @import "./b.css";` are all recognized.
  let atStatementStart = true;

  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += next;
        i += 2;
        inComment = false;
        continue;
      }
      i += 1;
      continue;
    }

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        out += next!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      out += '/*';
      i += 2;
      inComment = true;
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      out += ch;
      i += 1;
      continue;
    }

    if (braceDepth === 0 && atStatementStart && ch === '@') {
      const semi = raw.indexOf(';', i);
      if (semi !== -1) {
        const candidate = raw.slice(i, semi + 1);
        if (CHARSET_RE.test(candidate)) {
          if (isRoot && out.length === 0) {
            out += candidate;
          }
          i = semi + 1;
          atStatementStart = true;
          continue;
        }
        const expanded = resolveImportStatement(candidate, absFile, nextStack, false);
        if (expanded !== null) {
          out += expanded;
          i = semi + 1;
          if (expanded.endsWith('\n') && raw[i] === '\n') {
            i += 1;
          }
          atStatementStart = true;
          continue;
        }
      }
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      atStatementStart = false;
      i += 1;
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      out += ch;
      atStatementStart = false;
      i += 1;
      continue;
    }

    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      out += ch;
      atStatementStart = braceDepth === 0;
      i += 1;
      continue;
    }

    if (braceDepth === 0 && ch === ';') {
      out += ch;
      atStatementStart = true;
      i += 1;
      continue;
    }

    out += ch;
    atStatementStart = false;
    i += 1;
  }

  return out;
}

/**
 * Reads a CSS file and recursively inlines relative `@import` statements in exact
 * cascade order, matching Vite's flattened production stylesheet bundle.
 */
export function readStylesheetWithImports(entryPath: string): string {
  return expandStylesheet(resolve(entryPath), [], true);
}
