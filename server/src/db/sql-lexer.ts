/**
 * Lightweight PostgreSQL SQL lexer and top-level statement splitter.
 * Tokenizes SQL into words, double-quoted identifiers, string/dollar literals,
 * numbers, and punctuation while stripping `--` and nested block comments so
 * both runtime transaction-boundary checks and static DDL lint operate on exact
 * PostgreSQL lexical structure without regex bypasses.
 */

export type SqlToken =
  | { kind: 'word'; raw: string; upper: string }
  | { kind: 'quoted'; raw: string; value: string }
  | { kind: 'string' }
  | { kind: 'dollar' }
  | { kind: 'number'; raw: string }
  | { kind: 'punct'; raw: string };

export interface SqlStatement {
  /** Original SQL slice of the statement (comments kept for execution diagnostics). */
  raw: string;
  /** SQL with comments and string/dollar-quoted literals replaced by spaces (preserving structure). */
  stripped: string;
  /** Lexical tokens belonging to this top-level statement (excluding trailing semicolon). */
  tokens: SqlToken[];
}

function matchDollarTag(sql: string, pos: number): string | null {
  if (sql[pos] !== '$') return null;
  // Identifiers like `a$tag$b` can contain `$`; a dollar-quoted string tag cannot follow an identifier char.
  if (pos > 0 && /[A-Za-z0-9_$]/.test(sql[pos - 1])) return null;
  const end = sql.indexOf('$', pos + 1);
  if (end < 0) return null;
  const body = sql.slice(pos + 1, end);
  if (body.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(body)) return null;
  return sql.slice(pos, end + 1);
}

/**
 * Split a SQL script into non-empty top-level statements separated by `;` outside
 * comments, strings, quoted identifiers, dollar-quoted blocks, and SQL-standard
 * `CREATE ... BEGIN ATOMIC ... END` routine bodies.
 */
export function splitSqlStatements(sql: string): SqlStatement[] {
  const statements: SqlStatement[] = [];
  let rawStart = 0;
  let strippedBuf = '';
  let tokens: SqlToken[] = [];
  let atomicDepth = 0;
  let i = 0;

  const flush = (rawEnd: number) => {
    const raw = sql.slice(rawStart, rawEnd).trim();
    const stripped = strippedBuf.trim();
    if (tokens.length > 0 || stripped.length > 0) {
      statements.push({ raw, stripped, tokens });
    }
    rawStart = rawEnd + 1;
    strippedBuf = '';
    tokens = [];
    atomicDepth = 0;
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

    // Whitespace
    if (/\s/.test(ch)) {
      strippedBuf += ch;
      i += 1;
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
        tokens.push({ kind: 'dollar' });
        continue;
      }
    }

    // Single-quoted string literal ('...' or E'...')
    if (ch === "'" || ((ch === 'e' || ch === 'E') && next === "'" && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1])))) {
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
      tokens.push({ kind: 'string' });
      continue;
    }

    // Double-quoted identifier ("...") — preserves exact case after unescaping `""`
    if (ch === '"') {
      const start = i;
      i += 1;
      let value = '';
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        value += sql[i];
        i += 1;
      }
      const rawIdent = sql.slice(start, i);
      strippedBuf += rawIdent;
      tokens.push({ kind: 'quoted', raw: rawIdent, value });
      continue;
    }

    // Numeric literal
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))) {
      const start = i;
      i += 1;
      while (i < sql.length && /[0-9._eE+-]/.test(sql[i])) {
        if ((sql[i] === '+' || sql[i] === '-') && sql[i - 1] !== 'e' && sql[i - 1] !== 'E') break;
        i += 1;
      }
      const rawNum = sql.slice(start, i);
      strippedBuf += rawNum;
      tokens.push({ kind: 'number', raw: rawNum });
      continue;
    }

    // Unquoted identifier or SQL keyword
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i += 1;
      const rawWord = sql.slice(start, i);
      const upper = rawWord.toUpperCase();
      const prevTok = tokens[tokens.length - 1];
      strippedBuf += rawWord;
      tokens.push({ kind: 'word', raw: rawWord, upper });

      // Keep SQL-standard `CREATE ... BEGIN ATOMIC ... END;` intact as one routine DDL statement.
      const firstTok = tokens[0];
      if (firstTok?.kind === 'word' && firstTok.upper === 'CREATE') {
        if (atomicDepth === 0 && prevTok?.kind === 'word' && prevTok.upper === 'BEGIN' && upper === 'ATOMIC') {
          atomicDepth = 1;
        } else if (atomicDepth > 0) {
          if (upper === 'BEGIN' || upper === 'CASE') {
            atomicDepth += 1;
          } else if (upper === 'END') {
            atomicDepth -= 1;
          }
        }
      }
      continue;
    }

    // Top-level statement terminator (ignored inside `BEGIN ATOMIC ... END`)
    if (ch === ';') {
      if (atomicDepth > 0) {
        strippedBuf += ';';
        tokens.push({ kind: 'punct', raw: ';' });
      } else {
        flush(i);
      }
      i += 1;
      continue;
    }

    strippedBuf += ch;
    tokens.push({ kind: 'punct', raw: ch });
    i += 1;
  }

  if (rawStart < sql.length) {
    flush(sql.length);
  }

  return statements;
}

function wordAt(tokens: SqlToken[], idx: number): string | null {
  const tok = tokens[idx];
  return tok?.kind === 'word' ? tok.upper : null;
}

function isCommitEndAbortOrRollbackStatement(tokens: SqlToken[]): boolean {
  const first = wordAt(tokens, 0);
  if (!first) return false;

  if (first === 'BEGIN') {
    return wordAt(tokens, 1) !== 'ATOMIC';
  }

  if (first === 'START' && wordAt(tokens, 1) === 'TRANSACTION') {
    return true;
  }

  if (first === 'PREPARE' && wordAt(tokens, 1) === 'TRANSACTION') {
    return true;
  }

  if (first === 'COMMIT' || first === 'END' || first === 'ABORT' || first === 'ROLLBACK') {
    let pos = 1;
    if (wordAt(tokens, pos) === 'PREPARED') {
      return first === 'COMMIT' || first === 'ROLLBACK';
    }
    if (wordAt(tokens, pos) === 'WORK' || wordAt(tokens, pos) === 'TRANSACTION') {
      pos += 1;
    }
    if (first === 'ROLLBACK' && wordAt(tokens, pos) === 'TO') {
      // Savepoint rollback (`ROLLBACK [WORK|TRANSACTION] TO [SAVEPOINT] name`) stays inside tx.
      return false;
    }
    if (pos === tokens.length) return true;
    if (wordAt(tokens, pos) === 'AND') {
      if (wordAt(tokens, pos + 1) === 'CHAIN' && pos + 2 === tokens.length) return true;
      if (wordAt(tokens, pos + 1) === 'NO' && wordAt(tokens, pos + 2) === 'CHAIN' && pos + 3 === tokens.length) {
        return true;
      }
      // Catch any `AND ...` modifier on top-level COMMIT/END/ABORT/ROLLBACK.
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Return normalized top-level transaction-control statements (`BEGIN`, `COMMIT`,
 * `END`, `ABORT`, `ROLLBACK`, `START TRANSACTION`, `PREPARE TRANSACTION` including
 * `WORK`/`TRANSACTION` and `AND [NO] CHAIN`) while preserving `ROLLBACK TO SAVEPOINT`
 * and routine-body `END` inside `$$...$$` or `BEGIN ATOMIC ... END`.
 */
export function findTopLevelTransactionControlStatements(sql: string): string[] {
  const found: string[] = [];
  for (const stmt of splitSqlStatements(sql)) {
    if (isCommitEndAbortOrRollbackStatement(stmt.tokens)) {
      found.push(stmt.stripped.replace(/\s+/g, ' ').trim());
    }
  }
  return found;
}
