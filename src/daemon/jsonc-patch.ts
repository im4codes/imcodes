/**
 * Minimal zero-dependency JSONC helpers for reading and minimally patching
 * Qwen Code `settings.json` without stripping user comments or formatting.
 */

export function stripJsoncCommentsAndTrailingCommas(input: string): string {
  // Pass 1: strip // line comments and /* block comments */ outside strings.
  let noComments = '';
  let i = 0;
  const len = input.length;
  let inString = false;
  let escaped = false;

  while (i < len) {
    const ch = input[i]!;
    const next = i + 1 < len ? input[i + 1] : '';
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && input[i] !== '\n' && input[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(input[i] === '*' && input[i + 1] === '/')) {
        if (input[i] === '\n' || input[i] === '\r') noComments += input[i];
        i += 1;
      }
      if (i + 1 >= len) {
        throw new SyntaxError('Unterminated block comment in JSONC');
      }
      i += 2;
      continue;
    }
    noComments += ch;
    i += 1;
  }

  // Pass 2: remove trailing commas before `}` or `]` outside strings.
  let out = '';
  i = 0;
  inString = false;
  escaped = false;
  const nLen = noComments.length;
  while (i < nLen) {
    const ch = noComments[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < nLen && /\s/.test(noComments[j]!)) j += 1;
      if (j < nLen && (noComments[j] === '}' || noComments[j] === ']')) {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function parseJsonc(input: string): unknown {
  return JSON.parse(stripJsoncCommentsAndTrailingCommas(input));
}

interface ValueSpan {
  start: number;
  end: number;
}

function skipWsAndComments(text: string, start: number): number {
  let i = start;
  const len = text.length;
  while (i < len) {
    const ch = text[i]!;
    const next = i + 1 < len ? text[i + 1] : '';
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    break;
  }
  return i;
}

function readJsonStringEnd(text: string, start: number): number {
  let i = start + 1;
  const len = text.length;
  let escaped = false;
  while (i < len) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === '"') return i + 1;
    i += 1;
  }
  return -1;
}

function readJsonValueEnd(text: string, start: number): number {
  const ch = text[start];
  if (ch === '"') return readJsonStringEnd(text, start);
  if (ch === '{' || ch === '[') {
    const close = ch === '{' ? '}' : ']';
    let depth = 1;
    let i = start + 1;
    const len = text.length;
    while (i < len && depth > 0) {
      i = skipWsAndComments(text, i);
      if (i >= len) return -1;
      const cur = text[i]!;
      if (cur === '"') {
        const end = readJsonStringEnd(text, i);
        if (end < 0) return -1;
        i = end;
        continue;
      }
      if (cur === '{' || cur === '[') depth += 1;
      else if (cur === '}' || cur === ']') depth -= 1;
      i += 1;
      if (depth === 0 && cur === close) return i;
    }
    return -1;
  }
  let i = start;
  while (i < text.length && !/[\s,}\]/]/.test(text[i]!)) i += 1;
  return i;
}

function findObjectPropertySpans(text: string, objStart: number): Map<string, ValueSpan> | null {
  if (text[objStart] !== '{') return null;
  const spans = new Map<string, ValueSpan>();
  let i = objStart + 1;
  const len = text.length;
  while (i < len) {
    i = skipWsAndComments(text, i);
    if (i >= len) return null;
    if (text[i] === '}') return spans;
    if (text[i] !== '"') return null;
    const keyEnd = readJsonStringEnd(text, i);
    if (keyEnd < 0) return null;
    let key: string;
    try {
      key = JSON.parse(text.slice(i, keyEnd)) as string;
    } catch {
      return null;
    }
    i = skipWsAndComments(text, keyEnd);
    if (text[i] !== ':') return null;
    i = skipWsAndComments(text, i + 1);
    const valEnd = readJsonValueEnd(text, i);
    if (valEnd < 0) return null;
    spans.set(key, { start: i, end: valEnd });
    i = skipWsAndComments(text, valEnd);
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    if (text[i] === '}') return spans;
    return null;
  }
  return null;
}

/**
 * Replace only `command` and `args` value spans inside `mcpServers[serverName]`
 * while preserving all surrounding comments, whitespace, and user fields.
 * Returns `null` if either key span cannot be located cleanly.
 */
export function patchJsoncMcpServerLaunch(
  raw: string,
  serverName: string,
  command: string,
  args: readonly string[],
): string | null {
  const rootStart = skipWsAndComments(raw, 0);
  const rootProps = findObjectPropertySpans(raw, rootStart);
  const mcpSpan = rootProps?.get('mcpServers');
  if (!mcpSpan) return null;
  const mcpProps = findObjectPropertySpans(raw, mcpSpan.start);
  const serverSpan = mcpProps?.get(serverName);
  if (!serverSpan) return null;
  const serverProps = findObjectPropertySpans(raw, serverSpan.start);
  const commandSpan = serverProps?.get('command');
  const argsSpan = serverProps?.get('args');
  if (!commandSpan || !argsSpan) return null;

  const edits = [
    { start: commandSpan.start, end: commandSpan.end, text: JSON.stringify(command) },
    { start: argsSpan.start, end: argsSpan.end, text: JSON.stringify(args) },
  ].sort((a, b) => b.start - a.start);

  let patched = raw;
  for (const edit of edits) {
    patched = patched.slice(0, edit.start) + edit.text + patched.slice(edit.end);
  }
  // Sanity-verify the patched output still parses as valid JSONC.
  parseJsonc(patched);
  return patched;
}
