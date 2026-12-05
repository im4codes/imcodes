/**
 * Lightweight PostgreSQL SQL lexer and top-level statement splitter.
 * Tokenizes SQL according to PostgreSQL lexical rules: unquoted identifiers (including
 * valid non-ASCII UTF-8 letters/digits) with ASCII-only keyword folding, double-quoted
 * case-preserving identifiers, string/dollar literals, numbers, and punctuation while
 * stripping `--` and nested block comments so both runtime transaction-boundary checks
 * and static DDL lint operate on exact lexical structure without regex bypasses.
 */

export type SqlToken =
  | { kind: 'word'; raw: string; upper: string }
  | { kind: 'quoted'; raw: string; value: string | null }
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

export function foldAsciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export function foldAsciiUpper(s: string): string {
  return s.replace(/[a-z]/g, (c) => c.toUpperCase());
}

function isPgIdentStartCodePoint(cp: number | undefined): boolean {
  if (cp === undefined) return false;
  return (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || cp === 95 || cp >= 0x80;
}

function isPgIdentContCodePoint(cp: number | undefined): boolean {
  if (cp === undefined) return false;
  return isPgIdentStartCodePoint(cp) || (cp >= 48 && cp <= 57) || cp === 36;
}

function prevCodePointAt(sql: string, pos: number): number | undefined {
  if (pos <= 0) return undefined;
  const code = sql.charCodeAt(pos - 1);
  if (code >= 0xdc00 && code <= 0xdfff && pos >= 2) {
    const hi = sql.charCodeAt(pos - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) {
      return sql.codePointAt(pos - 2);
    }
  }
  return code;
}

function matchDollarTag(sql: string, pos: number): string | null {
  if (sql[pos] !== '$') return null;
  // Identifiers like `a$tag$b` or `项目$tag$b` can contain `$`; a dollar-quoted tag cannot follow an ident char.
  if (pos > 0 && isPgIdentContCodePoint(prevCodePointAt(sql, pos))) return null;
  const end = sql.indexOf('$', pos + 1);
  if (end < 0) return null;
  const body = sql.slice(pos + 1, end);
  if (body.length > 0) {
    const firstCp = body.codePointAt(0);
    if (!isPgIdentStartCodePoint(firstCp)) return null;
    for (let k = firstCp! > 0xffff ? 2 : 1; k < body.length; ) {
      const cp = body.codePointAt(k)!;
      if (cp === 36 || !isPgIdentContCodePoint(cp)) return null;
      k += cp > 0xffff ? 2 : 1;
    }
  }
  return sql.slice(pos, end + 1);
}

/**
 * If `pos` starts a `--` line comment or nested `/* ... *\/` block comment,
 * return `{ endPos, unclosed }`; otherwise return `null`.
 * Per PostgreSQL lexical rules, `--` comments end at either `\r` or `\n`.
 */
function skipSqlComment(sql: string, pos: number): { endPos: number; unclosed: boolean } | null {
  if (sql[pos] === '-' && sql[pos + 1] === '-') {
    let k = pos + 2;
    while (k < sql.length && sql[k] !== '\n' && sql[k] !== '\r') k += 1;
    return { endPos: k, unclosed: false };
  }
  if (sql[pos] === '/' && sql[pos + 1] === '*') {
    let depth = 1;
    let k = pos + 2;
    while (k < sql.length && depth > 0) {
      if (sql[k] === '/' && sql[k + 1] === '*') {
        depth += 1;
        k += 2;
      } else if (sql[k] === '*' && sql[k + 1] === '/') {
        depth -= 1;
        k += 2;
      } else {
        k += 1;
      }
    }
    return { endPos: k, unclosed: depth > 0 };
  }
  return null;
}

function skipSqlTrivia(sql: string, pos: number): { pos: number; unclosedComment: boolean } {
  let k = pos;
  let unclosedComment = false;
  while (k < sql.length) {
    if (/\s/.test(sql[k])) {
      k += 1;
      continue;
    }
    const comment = skipSqlComment(sql, k);
    if (comment) {
      if (comment.unclosed) unclosedComment = true;
      k = comment.endPos;
      continue;
    }
    break;
  }
  return { pos: k, unclosedComment };
}

function isValidPgUescapeChar(esc: string): boolean {
  return esc.length === 1 && !/^[0-9a-fA-F+\s'"]$/.test(esc);
}

function decodeCEscapeChar(sql: string, backslashPos: number): { value: string | null; nextPos: number } {
  const escChar = sql[backslashPos + 1];
  if (escChar === undefined) return { value: null, nextPos: backslashPos + 1 };
  if (escChar === 'n') return { value: '\n', nextPos: backslashPos + 2 };
  if (escChar === 'r') return { value: '\r', nextPos: backslashPos + 2 };
  if (escChar === 't') return { value: '\t', nextPos: backslashPos + 2 };
  if (escChar === 'b') return { value: '\b', nextPos: backslashPos + 2 };
  if (escChar === 'f') return { value: '\f', nextPos: backslashPos + 2 };
  if (escChar === 'x') {
    const m = /^[0-9a-fA-F]{1,2}/.exec(sql.slice(backslashPos + 2, backslashPos + 4));
    if (m) return { value: String.fromCharCode(Number.parseInt(m[0], 16)), nextPos: backslashPos + 2 + m[0].length };
    return { value: null, nextPos: backslashPos + 2 };
  }
  if (escChar === 'u') {
    const hex = sql.slice(backslashPos + 2, backslashPos + 6);
    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
      const cp = Number.parseInt(hex, 16);
      return { value: cp >= 0xd800 && cp <= 0xdfff ? null : String.fromCodePoint(cp), nextPos: backslashPos + 6 };
    }
    return { value: null, nextPos: backslashPos + 2 };
  }
  if (escChar === 'U') {
    const hex = sql.slice(backslashPos + 2, backslashPos + 10);
    if (/^[0-9a-fA-F]{8}$/.test(hex)) {
      const cp = Number.parseInt(hex, 16);
      return {
        value: cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? null : String.fromCodePoint(cp),
        nextPos: backslashPos + 10,
      };
    }
    return { value: null, nextPos: backslashPos + 2 };
  }
  if (escChar >= '0' && escChar <= '7') {
    const m = /^[0-7]{1,3}/.exec(sql.slice(backslashPos + 1, backslashPos + 4))!;
    return { value: String.fromCharCode(Number.parseInt(m[0], 8) & 0xff), nextPos: backslashPos + 1 + m[0].length };
  }
  return { value: escChar, nextPos: backslashPos + 2 };
}

/**
 * Shared PostgreSQL single-quoted string literal scanner supporting `'...'`, `E'...'`,
 * and (for top-level string literals) `U&'...' [UESCAPE '...']`.
 */
function scanSingleQuotedStringLiteral(
  sql: string,
  pos: number,
  options?: { allowUescapeStr?: boolean },
): { endPos: number; value: string | null; terminated: boolean; lexicalError: string | null } | null {
  const ch = sql[pos];
  const next = sql[pos + 1];
  const hasPrevIdent = pos > 0 && isPgIdentContCodePoint(prevCodePointAt(sql, pos));
  const isBare = ch === "'";
  const isEscaped = (ch === 'e' || ch === 'E') && next === "'" && !hasPrevIdent;
  const isUnicodeStr =
    Boolean(options?.allowUescapeStr)
    && (ch === 'u' || ch === 'U')
    && next === '&'
    && sql[pos + 2] === "'"
    && !hasPrevIdent;
  if (!isBare && !isEscaped && !isUnicodeStr) return null;

  let k = pos + (isUnicodeStr ? 3 : isEscaped ? 2 : 1);
  let out = '';
  let valid = true;
  let terminated = false;
  let lexicalError: string | null = null;
  while (k < sql.length) {
    if (isEscaped && sql[k] === '\\') {
      const dec = decodeCEscapeChar(sql, k);
      if (dec.value === null) {
        valid = false;
        lexicalError ??= 'Invalid escape sequence in E\'...\' string literal';
      } else {
        out += dec.value;
      }
      k = dec.nextPos;
      continue;
    }
    if (sql[k] === "'") {
      if (sql[k + 1] === "'") {
        out += "'";
        k += 2;
        continue;
      }
      k += 1;
      terminated = true;
      break;
    }
    out += sql[k];
    k += 1;
  }
  if (!terminated) {
    lexicalError = 'Unclosed single-quoted SQL string literal';
  }
  if (isUnicodeStr) {
    const uescape = scanUescapeClause(sql, k);
    if (uescape) {
      k = uescape.endPos;
      if (uescape.lexicalError) {
        valid = false;
        lexicalError ??= uescape.lexicalError;
      } else if (valid && uescape.escapeChar) {
        const decoded = decodePgUnicodeEscapes(out, uescape.escapeChar);
        if (decoded === null) {
          valid = false;
          lexicalError ??= 'Invalid or indeterminate Unicode escape in U&\'...\' string literal';
        } else {
          out = decoded;
        }
      } else {
        valid = false;
        lexicalError ??= 'Invalid UESCAPE delimiter on U&\'...\' string literal';
      }
    } else if (valid) {
      const decoded = decodePgUnicodeEscapes(out, '\\');
      if (decoded === null) {
        valid = false;
        lexicalError ??= 'Invalid or indeterminate Unicode escape in U&\'...\' string literal';
      } else {
        out = decoded;
      }
    }
  }
  return { endPos: k, value: terminated && valid ? out : null, terminated, lexicalError };
}

function scanUescapeClause(
  sql: string,
  pos: number,
): { escapeChar: string | null; endPos: number; lexicalError: string | null } | null {
  const preTrivia = skipSqlTrivia(sql, pos);
  if (!/^UESCAPE(?![A-Za-z0-9_$\u0080-\uFFFF])/i.test(sql.slice(preTrivia.pos))) {
    return null;
  }
  const postTrivia = skipSqlTrivia(sql, preTrivia.pos + 7);
  const strLit = scanSingleQuotedStringLiteral(sql, postTrivia.pos);
  if (!strLit) {
    return {
      escapeChar: null,
      endPos: postTrivia.pos,
      lexicalError: 'Invalid UESCAPE clause: expected a single-quoted escape delimiter',
    };
  }
  const esc = strLit.value;
  let lexicalError: string | null = null;
  if (preTrivia.unclosedComment || postTrivia.unclosedComment) {
    lexicalError = 'Unclosed block comment inside UESCAPE clause';
  } else if (strLit.lexicalError) {
    lexicalError = strLit.lexicalError;
  } else if (esc === null || !isValidPgUescapeChar(esc)) {
    lexicalError = 'Invalid UESCAPE delimiter: must be a single non-hex, non-+, non-quote, non-whitespace character';
  }
  return {
    escapeChar: lexicalError === null && esc !== null && isValidPgUescapeChar(esc) ? esc : null,
    endPos: strLit.endPos,
    lexicalError,
  };
}

function decodePgUnicodeEscapes(rawBody: string, escapeChar: string): string | null {
  if (!escapeChar || escapeChar.length !== 1) return null;
  let out = '';
  for (let idx = 0; idx < rawBody.length; ) {
    const c = rawBody[idx];
    if (c !== escapeChar) {
      out += c;
      idx += 1;
      continue;
    }
    if (rawBody[idx + 1] === escapeChar) {
      out += escapeChar;
      idx += 2;
      continue;
    }
    if (rawBody[idx + 1] === '+') {
      const hex = rawBody.slice(idx + 2, idx + 8);
      if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
      const cp = Number.parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
      out += String.fromCodePoint(cp);
      idx += 8;
      continue;
    }
    const hex4 = rawBody.slice(idx + 1, idx + 5);
    if (!/^[0-9a-fA-F]{4}$/.test(hex4)) return null;
    const code = Number.parseInt(hex4, 16);
    if (code >= 0xd800 && code <= 0xdbff) {
      // Surrogate pair (\D8XX\DCXX)
      if (rawBody[idx + 5] === escapeChar && /^[0-9a-fA-F]{4}$/.test(rawBody.slice(idx + 6, idx + 10))) {
        const low = Number.parseInt(rawBody.slice(idx + 6, idx + 10), 16);
        if (low >= 0xdc00 && low <= 0xdfff) {
          out += String.fromCharCode(code, low);
          idx += 10;
          continue;
        }
      }
      return null;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return null;
    out += String.fromCodePoint(code);
    idx += 5;
  }
  return out;
}

function isSqlRoutineHeader(tokens: SqlToken[]): boolean {
  if (wordAt(tokens, 0) !== 'CREATE') return false;
  const w1 = wordAt(tokens, 1);
  if (w1 === 'FUNCTION' || w1 === 'PROCEDURE') return true;
  return w1 === 'OR' && wordAt(tokens, 2) === 'REPLACE' && (wordAt(tokens, 3) === 'FUNCTION' || wordAt(tokens, 3) === 'PROCEDURE');
}

export interface SqlLexResult {
  statements: SqlStatement[];
  lexicalIssues: string[];
}

/**
 * Split a SQL script into non-empty top-level statements separated by `;` outside
 * comments, strings, quoted identifiers, dollar-quoted blocks, and SQL-standard
 * `CREATE [OR REPLACE] FUNCTION|PROCEDURE ... BEGIN ATOMIC ... END` routine bodies,
 * returning both statements and any fail-closed lexical defects (unclosed comments/literals,
 * invalid UESCAPE or indeterminate Unicode escapes).
 */
export function lexSqlStatements(sql: string): SqlLexResult {
  const statements: SqlStatement[] = [];
  const lexicalIssues: string[] = [];
  let rawStart = 0;
  let strippedBuf = '';
  let tokens: SqlToken[] = [];
  let atomicDepth = 0;
  let headerParenDepth = 0;
  let atInnerStmtStart = false;
  let innerStartedWithBegin = false;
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
    headerParenDepth = 0;
    atInnerStmtStart = false;
    innerStartedWithBegin = false;
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Comments (`-- ...` and nested `/* ... */`)
    const comment = skipSqlComment(sql, i);
    if (comment) {
      if (comment.unclosed) {
        lexicalIssues.push('Unclosed /* ... */ block comment');
      }
      strippedBuf += ' ';
      i = comment.endPos;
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
          lexicalIssues.push(`Unclosed dollar-quoted string ${tag}`);
          i = sql.length;
        }
        strippedBuf += ' $$ ';
        tokens.push({ kind: 'dollar' });
        if (atomicDepth > 0) {
          atInnerStmtStart = false;
          innerStartedWithBegin = false;
        }
        continue;
      }
    }

    // Single-quoted string literal ('...', E'...', U&'...' [UESCAPE '...'])
    const strLit = scanSingleQuotedStringLiteral(sql, i, { allowUescapeStr: true });
    if (strLit) {
      if (strLit.lexicalError) {
        lexicalIssues.push(strLit.lexicalError);
      }
      i = strLit.endPos;
      strippedBuf += " '' ";
      tokens.push({ kind: 'string' });
      if (atomicDepth > 0) {
        atInnerStmtStart = false;
        innerStartedWithBegin = false;
      }
      continue;
    }

    // Double-quoted identifier ("..." or U&"..." [UESCAPE '...'])
    if (
      ch === '"'
      || ((ch === 'u' || ch === 'U') && next === '&' && sql[i + 2] === '"' && (i === 0 || !isPgIdentContCodePoint(prevCodePointAt(sql, i))))
    ) {
      const start = i;
      const isUnicodeIdent = (ch === 'u' || ch === 'U') && next === '&';
      i += isUnicodeIdent ? 3 : 1;
      let rawBody = '';
      let closedQuote = false;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            rawBody += '"';
            i += 2;
            continue;
          }
          i += 1;
          closedQuote = true;
          break;
        }
        rawBody += sql[i];
        i += 1;
      }
      if (!closedQuote) {
        lexicalIssues.push('Unclosed double-quoted identifier');
      }
      let resolvedValue: string | null = closedQuote ? rawBody : null;
      if (isUnicodeIdent) {
        const uescape = scanUescapeClause(sql, i);
        if (uescape) {
          i = uescape.endPos;
          if (uescape.lexicalError) {
            lexicalIssues.push(uescape.lexicalError);
            resolvedValue = null;
          } else if (closedQuote && uescape.escapeChar) {
            resolvedValue = decodePgUnicodeEscapes(rawBody, uescape.escapeChar);
            if (resolvedValue === null) {
              lexicalIssues.push('Invalid or indeterminate Unicode escape in U&"..." identifier');
            }
          } else {
            resolvedValue = null;
          }
        } else if (closedQuote) {
          resolvedValue = decodePgUnicodeEscapes(rawBody, '\\');
          if (resolvedValue === null) {
            lexicalIssues.push('Invalid or indeterminate Unicode escape in U&"..." identifier');
          }
        }
      }
      const rawIdent = sql.slice(start, i);
      strippedBuf += rawIdent;
      tokens.push({ kind: 'quoted', raw: rawIdent, value: resolvedValue });
      if (atomicDepth > 0) {
        atInnerStmtStart = false;
        innerStartedWithBegin = false;
      }
      continue;
    }

    // Numeric literal
    if (ch >= '0' && ch <= '9' && (i === 0 || !isPgIdentContCodePoint(prevCodePointAt(sql, i)))) {
      const start = i;
      i += 1;
      while (i < sql.length && /[0-9._eE+-]/.test(sql[i])) {
        if ((sql[i] === '+' || sql[i] === '-') && sql[i - 1] !== 'e' && sql[i - 1] !== 'E') break;
        i += 1;
      }
      const rawNum = sql.slice(start, i);
      strippedBuf += rawNum;
      tokens.push({ kind: 'number', raw: rawNum });
      if (atomicDepth > 0) {
        atInnerStmtStart = false;
        innerStartedWithBegin = false;
      }
      continue;
    }

    // Unquoted identifier or SQL keyword (PostgreSQL UTF-8 identifier boundaries, ASCII-only case folding)
    const cp = sql.codePointAt(i)!;
    if (isPgIdentStartCodePoint(cp)) {
      const start = i;
      i += cp > 0xffff ? 2 : 1;
      while (i < sql.length) {
        const contCp = sql.codePointAt(i)!;
        if (!isPgIdentContCodePoint(contCp)) break;
        i += contCp > 0xffff ? 2 : 1;
      }
      const rawWord = sql.slice(start, i);
      const upper = foldAsciiUpper(rawWord);
      const prevTok = tokens[tokens.length - 1];
      strippedBuf += rawWord;
      tokens.push({ kind: 'word', raw: rawWord, upper });

      // Track SQL-standard `CREATE [OR REPLACE] FUNCTION|PROCEDURE ... BEGIN ATOMIC ... END;`
      // strictly at inner statement boundaries (never triggered by expressions like `AS begin` or `CASE ... END`).
      if (atomicDepth === 0) {
        if (
          headerParenDepth === 0
          && isSqlRoutineHeader(tokens)
          && prevTok?.kind === 'word'
          && prevTok.upper === 'BEGIN'
          && upper === 'ATOMIC'
        ) {
          atomicDepth = 1;
          atInnerStmtStart = true;
          innerStartedWithBegin = false;
        }
      } else if (atInnerStmtStart) {
        if (upper === 'END') {
          atomicDepth -= 1;
          atInnerStmtStart = false;
          innerStartedWithBegin = false;
        } else if (upper === 'BEGIN') {
          atInnerStmtStart = false;
          innerStartedWithBegin = true;
        } else {
          atInnerStmtStart = false;
          innerStartedWithBegin = false;
        }
      } else if (innerStartedWithBegin && upper === 'ATOMIC') {
        atomicDepth += 1;
        atInnerStmtStart = true;
        innerStartedWithBegin = false;
      } else {
        innerStartedWithBegin = false;
      }
      continue;
    }

    // Top-level statement terminator (inside `BEGIN ATOMIC ... END`, marks inner statement boundary only)
    if (ch === ';') {
      if (atomicDepth > 0) {
        strippedBuf += ';';
        tokens.push({ kind: 'punct', raw: ';' });
        atInnerStmtStart = true;
        innerStartedWithBegin = false;
      } else {
        flush(i);
      }
      i += 1;
      continue;
    }

    if (ch === '(') headerParenDepth += 1;
    else if (ch === ')' && headerParenDepth > 0) headerParenDepth -= 1;

    if (atomicDepth > 0) {
      atInnerStmtStart = false;
      innerStartedWithBegin = false;
    }

    strippedBuf += ch;
    tokens.push({ kind: 'punct', raw: ch });
    i += 1;
  }

  if (rawStart < sql.length) {
    flush(sql.length);
  }

  return { statements, lexicalIssues };
}

/**
 * Split a SQL script into non-empty top-level statements separated by `;` outside
 * comments, strings, quoted identifiers, dollar-quoted blocks, and SQL-standard
 * `CREATE [OR REPLACE] FUNCTION|PROCEDURE ... BEGIN ATOMIC ... END` routine bodies.
 */
export function splitSqlStatements(sql: string): SqlStatement[] {
  return lexSqlStatements(sql).statements;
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
 * and routine-body `END` inside `$$...$$` or `CREATE [OR REPLACE] FUNCTION|PROCEDURE ... BEGIN ATOMIC ... END`.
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
