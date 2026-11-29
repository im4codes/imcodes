/**
 * Lightweight PostgreSQL SQL lexer and top-level statement splitter.
 * Strips `--` line comments, nested `/* ... *\/` block comments, single-quoted strings
 * (including `E'...'` escapes), and `$tag$...$tag$` dollar-quoted blocks so neither
 * multi-statement non-tx execution nor static DDL lint gets confused by comments/strings.
 */

export interface SqlStatement {
  /** Original SQL slice of the statement (comments kept for execution diagnostics). */
  raw: string;
  /** SQL with comments and string/dollar-quoted literals replaced by spaces (preserving structure). */
  stripped: string;
}

function matchDollarTag(sql: string, pos: number): string | null {
  if (sql[pos] !== '$') return null;
  const end = sql.indexOf('$', pos + 1);
  if (end < 0) return null;
  const body = sql.slice(pos + 1, end);
  if (body.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(body)) return null;
  return sql.slice(pos, end + 1);
}

/**
 * Split a SQL script into non-empty top-level statements separated by `;` outside
 * comments, strings, quoted identifiers, and dollar-quoted blocks.
 */
export function splitSqlStatements(sql: string): SqlStatement[] {
  const statements: SqlStatement[] = [];
  let rawStart = 0;
  let strippedBuf = '';
  let i = 0;

  const flush = (rawEnd: number) => {
    const raw = sql.slice(rawStart, rawEnd).trim();
    const stripped = strippedBuf.trim();
    if (stripped.length > 0) {
      statements.push({ raw, stripped });
    }
    rawStart = rawEnd + 1;
    strippedBuf = '';
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Single-line comment
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      strippedBuf += ' ';
      continue;
    }

    // Block comment (supports PostgreSQL nesting)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      strippedBuf += ' ';
      continue;
    }

    // Dollar-quoted string ($tag$...$tag$)
    if (ch === '$') {
      const tag = matchDollarTag(sql, i);
      if (tag) {
        const closeIdx = sql.indexOf(tag, i + tag.length);
        if (closeIdx >= 0) {
          i = closeIdx + tag.length;
        } else {
          i = sql.length;
        }
        strippedBuf += ' $$ ';
        continue;
      }
    }

    // Single-quoted string literal ('...' or E'...')
    if (ch === "'" || ((ch === 'e' || ch === 'E') && next === "'")) {
      const isEscaped = ch !== "'";
      i += isEscaped ? 2 : 1;
      while (i < sql.length) {
        if (isEscaped && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      strippedBuf += " '' ";
      continue;
    }

    // Double-quoted identifier ("...")
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      strippedBuf += sql.slice(start, i);
      continue;
    }

    // Top-level statement terminator
    if (ch === ';') {
      flush(i);
      i += 1;
      continue;
    }

    strippedBuf += ch;
    i += 1;
  }

  if (rawStart < sql.length) {
    flush(sql.length);
  }

  return statements;
}
