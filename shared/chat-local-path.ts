/** Shared parsing contract for file references rendered in chat. */
import { AGENT_SKILL_REFERENCE_MARKER, splitTextByAgentSkillReferences } from './agent-skill-references.js';
import { SERVER_MARKER_PREFIX, splitTextByServerReferences } from './server-reference.js';

export interface ChatFileReferenceMatch {
  raw: string;
  path: string;
  start: number;
  end: number;
}

const TRAILING_REFERENCE_PUNCTUATION_RE = /[.,;!?，。；！？、'"“”‘’]+$/u;
const SOURCE_LINE_SUFFIX_RE = /:\d+(?::\d+)?$/;

/** Unambiguous web TLDs excluded from file-extension collisions (`md`, `py`, `rs`, `sh`, `ts`, `js`, etc.). */
export const CHAT_WEB_TLDS = [
  'com', 'net', 'org', 'gov', 'edu', 'mil', 'int',
  'cn', 'uk', 'jp', 'hk', 'tw', 'eu', 'de', 'fr', 'ru', 'kr', 'sg', 'au', 'ca', 'br', 'nl', 'se', 'ch',
  'info', 'biz', 'xyz', 'top', 'site', 'online', 'store', 'cloud', 'work', 'tech', 'app', 'dev',
  'me', 'co', 'tv', 'gg', 'to', 'im', 'pro', 'vip', 'club', 'live', 'ink', 'asia', 'icu', 'fun',
  'host', 'space', 'website', 'press', 'news', 'media', 'agency', 'digital', 'network', 'systems',
  'solutions', 'services', 'center', 'world', 'today', 'zone', 'link', 'click', 'page', 'run',
  'chat', 'bot', 'codes', 'tools', 'team', 'studio', 'design', 'shop', 'bank', 'finance', 'io', 'ai',
] as const;

const CHAT_WEB_TLD_SET = new Set<string>(CHAT_WEB_TLDS);
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Known file extensions allowed for slash-less bare filename auto-detection in chat. */
export const KNOWN_BARE_FILE_EXTENSIONS = new Set<string>([
  // Docs / office / text
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'tsv', 'txt', 'md', 'markdown',
  'rtf', 'odt', 'ods', 'odp', 'epub', 'pages', 'numbers', 'key',
  // Images / video / audio
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'apng', 'avif', 'heic', 'tif', 'tiff', 'psd',
  'mp4', 'mov', 'mkv', 'avi', 'webm', 'mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'm4v',
  // Archives / installers
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'dmg', 'pkg', 'deb', 'rpm', 'apk', 'ipa',
  'exe', 'msi', 'whl', 'jar', 'war', 'iso',
  // Source / config / data
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'jsonl', 'yaml', 'yml',
  'toml', 'xml', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'sql', 'py', 'rb', 'go', 'rs',
  'java', 'kt', 'kts', 'swift', 'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'cs', 'php', 'sh', 'bash',
  'zsh', 'fish', 'ps1', 'bat', 'cmd', 'lua', 'vue', 'svelte', 'astro', 'proto', 'graphql', 'gql',
  'tf', 'hcl', 'lock', 'diff', 'patch', 'ini', 'cfg', 'conf', 'properties', 'pem', 'crt', 'cer',
  'csr', 'p12', 'pfx', 'wasm', 'bin', 'dat', 'db', 'sqlite', 'sqlite3', 'parquet', 'ipynb', 'tex',
  'bib', 'srt', 'vtt', 'ics', 'vcf', 'har', 'pcap', 'pcapng', 'eml', 'msg', 'log', 'env',
]);

const BARE_CODE_FALSE_POSITIVES = new Set(['console.log', 'process.env', 'os.env']);

export function hasExplicitLocalPathPrefix(value: string): boolean {
  return /^(?:\/|\.\.?[/\\]|~[/\\]|[a-z]:[/\\]|file:\/\/)/i.test(value);
}

function isValidBracketedIpv6Host(inner: string): boolean {
  if (!inner.includes(':') || !/^[0-9a-f:.]+$/i.test(inner)) return false;
  try {
    const parsed = new URL(`http://[${inner}]`);
    return parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']');
  } catch {
    return false;
  }
}

function parseDomainAuthority(value: string): { tld: string; hasPath: boolean; isRemoteHostTarget: boolean } | null {
  const trimmed = value.trim();
  if (!trimmed || /[\s\\]/.test(trimmed)) return null;
  if (hasExplicitLocalPathPrefix(trimmed) || /^(?:https?:\/\/|mailto:)/i.test(trimmed) || trimmed.startsWith('.')) {
    return null;
  }
  const pathBoundary = trimmed.search(/[/?#]/);
  const hasPath = pathBoundary >= 0 && trimmed[pathBoundary] === '/';
  const authority = pathBoundary < 0 ? trimmed : trimmed.slice(0, pathBoundary);
  if (!authority || authority.includes('@')) return null;

  if (authority.startsWith('[')) {
    const ipv6Match = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(authority);
    if (!ipv6Match || !isValidBracketedIpv6Host(ipv6Match[1])) return null;
    if (ipv6Match[2] !== undefined) {
      const port = Number(ipv6Match[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
    }
    return pathBoundary >= 0 || ipv6Match[2] !== undefined
      ? { tld: '', hasPath, isRemoteHostTarget: true }
      : null;
  }

  const portMatch = /^([^:]+):(\d{1,5})$/.exec(authority);
  let host = authority;
  if (portMatch) {
    const port = Number(portMatch[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
    host = portMatch[1];
  } else if (authority.includes(':')) {
    return null;
  }
  if (IPV4_HOST_RE.test(host) || (host.toLowerCase() === 'localhost' && portMatch !== null)) {
    return pathBoundary >= 0 || portMatch !== null ? { tld: '', hasPath, isRemoteHostTarget: true } : null;
  }
  const labels = host.split('.');
  if (labels.length < 2) return null;
  if (!labels.every((label) => DNS_LABEL_RE.test(label))) return null;
  return { tld: labels[labels.length - 1].toLowerCase(), hasPath, isRemoteHostTarget: false };
}

/** True when `value` is a bare DNS web domain in `CHAT_WEB_TLDS`, used for direct linkification. */
export function isBareWebDomain(value: string): boolean {
  const parsed = parseDomainAuthority(value);
  return !!parsed && !parsed.isRemoteHostTarget && CHAT_WEB_TLD_SET.has(parsed.tld);
}

/** True when `value` looks like a bare web domain, IP/localhost host target, or `domain.tld/...` remote path (not an explicit local path). */
export function isLikelyDomainPath(value: string): boolean {
  const parsed = parseDomainAuthority(value);
  if (!parsed) return false;
  if (parsed.isRemoteHostTarget || CHAT_WEB_TLD_SET.has(parsed.tld)) return true;
  return parsed.hasPath && /^[a-z]{2,}$/i.test(parsed.tld);
}

const CLOSING_WRAPPER_OPEN_FOR_CLOSE = new Map<string, string>([
  [')', '('], [']', '['], ['}', '{'], ['）', '（'], ['】', '【'], ['》', '《'], ['」', '「'], ['』', '『'],
]);
const CLOSING_WRAPPER_CLOSE_CHARS = new Set(CLOSING_WRAPPER_OPEN_FOR_CLOSE.keys());
const CLOSING_WRAPPER_OPEN_CHARS = new Set(CLOSING_WRAPPER_OPEN_FOR_CLOSE.values());

function stripUnmatchedClosingWrappers(value: string): string {
  if (!value || !CLOSING_WRAPPER_CLOSE_CHARS.has(value[value.length - 1])) return value;
  const balance = new Map<string, number>();
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (CLOSING_WRAPPER_OPEN_CHARS.has(ch)) {
      balance.set(ch, (balance.get(ch) ?? 0) + 1);
    } else {
      const open = CLOSING_WRAPPER_OPEN_FOR_CLOSE.get(ch);
      if (open) balance.set(open, (balance.get(open) ?? 0) - 1);
    }
  }
  let end = value.length;
  while (end > 0) {
    const close = value[end - 1];
    const open = CLOSING_WRAPPER_OPEN_FOR_CLOSE.get(close);
    if (!open) break;
    const diff = balance.get(open) ?? 0;
    if (diff >= 0) break;
    balance.set(open, diff + 1);
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/** Decode a Markdown/file URL destination exactly once at the filesystem boundary. */
export function decodeMarkdownLocalPath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function localPathFromFileUrl(value: string): string | null {
  if (!/^file:\/\//i.test(value)) return value;
  const rest = value.slice('file://'.length);
  const slash = rest.indexOf('/');
  const host = slash < 0 ? rest : rest.slice(0, slash);
  if (host && host.toLowerCase() !== 'localhost') return null;
  let pathname = slash < 0 ? '' : rest.slice(slash);
  pathname = decodeMarkdownLocalPath(pathname);
  // file:///C:/x is the canonical Windows URL spelling.
  if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
  return pathname || null;
}

function decodeHtmlControlAndColonEntities(input: string): string {
  return input
    .replace(/&#(\d+);?/g, (_, d: string) => {
      const code = Number(d);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => {
      const code = Number.parseInt(h, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&(?:Tab|NewLine|colon);/gi, (m: string) => {
      const lower = m.toLowerCase();
      if (lower === '&tab;') return '\t';
      if (lower === '&newline;') return '\n';
      return ':';
    });
}

/** Canonicalize a visible reference without resolving it against a filesystem. */
export function normalizeChatFileReference(input: string): string | null {
  let value = input.trim().replace(/^`+|`+$/g, '').trim();
  if (!value) return null;
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  value = value.replace(/^path\s*:\s*/i, '');
  value = value.replace(TRAILING_REFERENCE_PUNCTUATION_RE, '');
  value = stripUnmatchedClosingWrappers(value);
  value = value.replace(SOURCE_LINE_SUFFIX_RE, '');
  const fromFileUrl = localPathFromFileUrl(value);
  if (fromFileUrl === null) return null;
  value = decodeMarkdownLocalPath(fromFileUrl);
  if (!value) return null;
  // Protocol-relative URLs and UNC shares must never become automatic local
  // file actions: the latter could otherwise trigger a zero-click SMB read.
  if (/^(?:\/\/|\\\\)/.test(value)) return null;
  if (isLikelyDomainPath(value)) return null;
  if (/^https?:\/\//i.test(value) || /^mailto:/i.test(value)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[/\\]/i.test(value)) return null;
  // Also reject entity/control-char obfuscated URI schemes (e.g. `java&#x0a;script:...`,
  // `javascript&#x3a;...`, `java&Tab;script:...`) so they fall through to URL/XSS checks
  // rather than being treated as local file paths.
  const decodedSchemeCheck = decodeHtmlControlAndColonEntities(value).replace(/[\u0000-\u0020\u007F]+/g, '');
  if (/^[a-z][a-z0-9+.-]*:/i.test(decodedSchemeCheck) && !/^[a-z]:[/\\]/i.test(value)) return null;
  return value;
}

/**
 * Return a stable spelling for a local chat path after it has been resolved
 * against a session workdir.  Chat messages commonly mix `./.hidden/file`,
 * `.hidden/file`, and redundant separators; treating those spellings as
 * different preview targets lets the floating FileBrowser issue overlapping
 * reads for the same file.  Keep the original separator family (Windows
 * callers still receive Windows paths) while folding only lexical `.`/`..`
 * segments and duplicate separators.
 */
export function canonicalizeChatFilePath(input: string): string | null {
  const normalized = normalizeChatFileReference(input);
  if (!normalized) return null;
  // Preserve the established spelling for ordinary paths (notably `./file`),
  // while giving dotfile/dot-directory references one stable lexical form.
  // This keeps existing preview/cache keys compatible and only changes the
  // hidden-path family that needs deduplication.
  if (!normalized.split(/[/\\]+/u).some((part) => part.startsWith('.') && part !== '.' && part !== '..')) {
    return normalized;
  }
  const windows = /^[A-Za-z]:[/\\]/.test(normalized) || normalized.includes('\\');
  const separator = windows ? '\\' : '/';
  const isDrive = /^[A-Za-z]:[/\\]/.test(normalized);
  const isRooted = normalized.startsWith('/') || isDrive || normalized.startsWith('~/');
  const prefix = isDrive
    ? `${normalized.slice(0, 2)}${separator}`
    : normalized.startsWith('/')
      ? separator
      : normalized.startsWith('~/')
        ? `~${separator}`
        : '';
  const body = isDrive
    ? normalized.slice(2)
    : normalized.startsWith('/')
      ? normalized.slice(1)
      : normalized.startsWith('~/')
        ? normalized.slice(2)
        : normalized;
  const parts: string[] = [];
  for (const part of body.split(/[/\\]+/u)) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!isRooted) parts.push(part);
      continue;
    }
    parts.push(part);
  }
  const joined = parts.join(separator);
  if (prefix) return `${prefix}${joined}` || prefix;
  return joined || (isRooted ? prefix : normalized);
}

export interface ChatFileReferenceValidationOptions {
  /** Allow spaces inside slash-less bare filenames (safe only for pre-delimited spans such as backtick codespans). */
  allowSpaces?: boolean;
}

export function chatPathHasFileExtension(path: string): boolean {
  const normalized = normalizeChatFileReference(path);
  if (!normalized || isLikelyDomainPath(normalized)) return false;
  const basename = normalized.split(/[/\\]/).pop() ?? '';
  const match = /\.([a-z0-9]{1,10})$/i.exec(basename);
  return !!match && /[a-z]/i.test(match[1]);
}

/**
 * Resolve the parent directory of a POSIX, Windows drive, or UNC path.
 * Preserves filesystem roots (`/`, `C:\`, `\\server\share`) instead of
 * truncating a root-level file path back to itself.
 */
export function resolveLocalParentDir(rawPath: string, fallback = '~'): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return fallback;

  const isUnc = /^\\\\[^\\]+\\[^\\]+/u.test(trimmed);
  if (isUnc) {
    const cleaned = trimmed.replace(/[\\/]+$/u, '');
    const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(?:\\(.*))?$/u.exec(cleaned);
    if (!uncMatch) return fallback;
    const shareRoot = uncMatch[1]!;
    const rest = uncMatch[2] ?? '';
    const lastSep = Math.max(rest.lastIndexOf('\\'), rest.lastIndexOf('/'));
    if (lastSep <= 0) return shareRoot;
    return `${shareRoot}\\${rest.slice(0, lastSep)}`;
  }

  const driveMatch = /^([a-zA-Z]:)([\\/]?)(.*)$/u.exec(trimmed);
  if (driveMatch) {
    const drive = driveMatch[1]!;
    const sep = driveMatch[2] === '/' ? '/' : '\\';
    const root = driveMatch[2] ? `${drive}${sep}` : drive;
    const rest = (driveMatch[3] ?? '').replace(/[\\/]+$/u, '');
    if (!rest) return root;
    const lastSep = Math.max(rest.lastIndexOf('\\'), rest.lastIndexOf('/'));
    if (lastSep < 0) return root;
    const parent = rest.slice(0, lastSep);
    return parent ? `${root}${parent}` : root;
  }

  if (trimmed.startsWith('/')) {
    const cleaned = trimmed.replace(/\/+$/u, '');
    if (!cleaned) return '/';
    const lastSlash = cleaned.lastIndexOf('/');
    if (lastSlash <= 0) return '/';
    return cleaned.slice(0, lastSlash);
  }

  const cleaned = trimmed.replace(/[\\/]+$/u, '');
  const lastSep = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  if (lastSep < 0) return fallback;
  if (lastSep === 0) return cleaned[0]!;
  return cleaned.slice(0, lastSep);
}

/** Strict check for slash-less bare filenames (known extension, no domains/code globals; spaces allowed only when explicitly delimited). */
export function isKnownBareFilename(
  value: string,
  options: ChatFileReferenceValidationOptions = {},
): boolean {
  const normalized = normalizeChatFileReference(value);
  if (!normalized || /[/\\]/.test(normalized)) return false;
  const hasSpaces = /\s/.test(normalized);
  if (hasSpaces) {
    if (!options.allowSpaces || /[\r\n=;<>{}|]/.test(normalized)) return false;
    const lastToken = normalized.split(/\s+/).pop() ?? '';
    if (BARE_CODE_FALSE_POSITIVES.has(lastToken.toLowerCase())) return false;
  }
  if (isLikelyDomainPath(normalized)) return false;
  if (BARE_CODE_FALSE_POSITIVES.has(normalized.toLowerCase())) return false;
  const match = /\.([a-z0-9]{1,10})$/i.exec(normalized);
  if (!match || !/[a-z]/i.test(match[1])) return false;
  const stem = normalized.slice(0, normalized.length - match[0].length).trim();
  if (!stem) return false;
  return KNOWN_BARE_FILE_EXTENSIONS.has(match[1].toLowerCase());
}

/** True when a chat reference points to an explicit path with extension or a known bare filename. */
export function isValidChatFileReference(
  value: string,
  options: ChatFileReferenceValidationOptions = {},
): boolean {
  const normalized = normalizeChatFileReference(value);
  if (!normalized || isLikelyDomainPath(normalized)) return false;
  if (!/[/\\]/.test(normalized)) return isKnownBareFilename(normalized, options);
  return chatPathHasFileExtension(normalized);
}

export function isLocalChatPath(path: string): boolean {
  return normalizeChatFileReference(path) !== null;
}

/** Recover a Markdown destination from its exact source spelling. */
export function rawMarkdownDestination(raw: string): string | null {
  const labelStart = raw.startsWith('![') ? 1 : raw.startsWith('[') ? 0 : -1;
  if (labelStart < 0) return null;
  let bracketDepth = 1;
  let labelEnd = -1;
  for (let i = labelStart + 1; i < raw.length; i += 1) {
    if (raw[i] === '\\') { i += 1; continue; }
    if (raw[i] === '[') bracketDepth += 1;
    if (raw[i] === ']' && --bracketDepth === 0) { labelEnd = i; break; }
  }
  if (labelEnd < 0 || raw[labelEnd + 1] !== '(') return null;

  let cursor = labelEnd + 2;
  while (cursor < raw.length && /[ \t]/.test(raw[cursor])) cursor += 1;
  if (raw[cursor] === '<') {
    const start = cursor + 1;
    for (let i = start; i < raw.length; i += 1) if (raw[i] === '>') return raw.slice(start, i);
    return null;
  }

  const start = cursor;
  let parenDepth = 0;
  for (; cursor < raw.length; cursor += 1) {
    const char = raw[cursor];
    if (char === '\\') { cursor += 1; continue; }
    if (char === '(' || char === '（') { parenDepth += 1; continue; }
    if (char === ')' || char === '）') {
      if (parenDepth === 0) return raw.slice(start, cursor);
      parenDepth -= 1;
      continue;
    }
    if (parenDepth === 0 && /[ \t\n\r]/.test(char)) return raw.slice(start, cursor);
  }
  return null;
}

export function markdownLocalPath(raw: string, href: string): string | null {
  const rawPath = rawMarkdownDestination(raw);
  // Never fall back to marked's lossy href when source spelling is available.
  if (rawPath !== null) return normalizeChatFileReference(rawPath);
  return normalizeChatFileReference(href);
}

export function isAbsoluteLocalChatFilePath(destination: string): boolean {
  const normalized = normalizeChatFileReference(destination);
  if (!normalized) return false;
  const absolute = normalized.startsWith('/')
    || normalized.startsWith('~/')
    || /^[A-Za-z]:[/\\]/.test(normalized);
  return absolute && chatPathHasFileExtension(normalized);
}

interface MarkdownLinkMatch {
  destinationStart: number;
  end: number;
  value: string;
}

interface MatchingDelimiters {
  closeBracketByOpen: Map<number, number>;
  closeParenByOpen: Map<number, number>;
  hasNonAngleLinkParen: boolean;
}

interface MonotonicCharState {
  pos: number;
  dead: boolean;
}

function findNextCharMonotonic(text: string, needle: string, from: number, state: MonotonicCharState): number {
  if (state.dead) return -1;
  if (state.pos >= from) return state.pos;
  const idx = text.indexOf(needle, from);
  if (idx < 0) {
    state.dead = true;
    return -1;
  }
  state.pos = idx;
  return idx;
}

function findNextLineEndMonotonic(
  text: string,
  from: number,
  lfState: MonotonicCharState,
  crState: MonotonicCharState,
): number {
  const lf = findNextCharMonotonic(text, '\n', from, lfState);
  const cr = findNextCharMonotonic(text, '\r', from, crState);
  if (lf < 0) return cr < 0 ? text.length : cr;
  if (cr < 0) return lf;
  return Math.min(lf, cr);
}

function buildLineParenMap(source: string): {
  closeParenByOpen: Map<number, number>;
  hasNonAngleLinkParen: boolean;
} {
  const closeParenByOpen = new Map<number, number>();
  let hasNonAngleLinkParen = false;
  if (!source.includes('](') || (!source.includes(')') && !source.includes('）'))) {
    return { closeParenByOpen, hasNonAngleLinkParen };
  }
  const parenStack: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === '\n' || char === '\r') {
      parenStack.length = 0;
      continue;
    }
    if (char === '\\') {
      if (parenStack.length > 0) i += 1;
      continue;
    }
    if (char === '(' || char === '（') {
      if (parenStack.length > 0 || (i > 0 && source[i - 1] === ']')) {
        parenStack.push(i);
      }
    } else if ((char === ')' || char === '）') && parenStack.length > 0) {
      const openIdx = parenStack.pop()!;
      if (openIdx > 0 && source[openIdx - 1] === ']') {
        closeParenByOpen.set(openIdx, i);
        if (source[openIdx + 1] !== '<') {
          hasNonAngleLinkParen = true;
        }
      }
    }
  }
  return { closeParenByOpen, hasNonAngleLinkParen };
}

function buildMatchingDelimiters(source: string): MatchingDelimiters {
  const closeBracketByOpen = new Map<number, number>();
  const bracketStack: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === '\\') {
      if (bracketStack.length > 0) i += 1;
      continue;
    }
    if (char === '[') {
      bracketStack.push(i);
    } else if (char === ']' && bracketStack.length > 0) {
      const openIdx = bracketStack.pop()!;
      if (source[i + 1] === '(') {
        closeBracketByOpen.set(openIdx, i);
      }
    }
  }
  const { closeParenByOpen, hasNonAngleLinkParen } = buildLineParenMap(source);
  return { closeBracketByOpen, closeParenByOpen, hasNonAngleLinkParen };
}

function matchUnwrappedLocalMarkdownLink(
  source: string,
  start: number,
  delimiters: MatchingDelimiters,
): MarkdownLinkMatch | null {
  const labelStart = source[start] === '!' ? start + 1 : start;
  if (source[labelStart] !== '[') return null;
  const labelEnd = delimiters.closeBracketByOpen.get(labelStart) ?? -1;
  if (labelEnd < 0 || source[labelEnd + 1] !== '(' || source[labelEnd + 2] === '<') return null;

  const destinationStart = labelEnd + 2;
  const destinationEnd = delimiters.closeParenByOpen.get(labelEnd + 1) ?? -1;
  if (destinationEnd < 0) return null;
  const destination = source.slice(destinationStart, destinationEnd);
  const normalized = normalizeChatFileReference(destination);
  if (!/[ \t]/.test(destination) || !normalized || !chatPathHasFileExtension(normalized)) return null;
  return { destinationStart, end: destinationEnd + 1, value: `${source.slice(start, destinationStart)}<${destination}>)` };
}

const LIST_ITEM_MARKER_TOKEN_RE = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/;

type FenceContainerFrame =
  | { kind: 'quote' }
  | { kind: 'list'; contentIndent: number };

interface LineCursor {
  text: string;
  offset: number;
  col: number;
  virtualSpaces: number;
}

function peekIndent(cursor: LineCursor): { cols: number; offset: number; virtualSpaces: number } {
  let cols = cursor.virtualSpaces;
  let offset = cursor.offset;
  let col = cursor.col;
  while (offset < cursor.text.length) {
    const ch = cursor.text[offset];
    if (ch === ' ') {
      cols += 1;
      col += 1;
      offset += 1;
    } else if (ch === '\t') {
      const step = 4 - (col % 4);
      cols += step;
      col += step;
      offset += 1;
    } else {
      break;
    }
  }
  return { cols, offset, virtualSpaces: 0 };
}

function consumeVisualCols(cursor: LineCursor, count: number): boolean {
  let remaining = count;
  while (remaining > 0) {
    if (cursor.virtualSpaces > 0) {
      const take = Math.min(remaining, cursor.virtualSpaces);
      cursor.virtualSpaces -= take;
      cursor.col += take;
      remaining -= take;
      continue;
    }
    const ch = cursor.text[cursor.offset];
    if (ch === ' ') {
      cursor.offset += 1;
      cursor.col += 1;
      remaining -= 1;
    } else if (ch === '\t') {
      const step = 4 - (cursor.col % 4);
      cursor.offset += 1;
      if (step <= remaining) {
        cursor.col += step;
        remaining -= step;
      } else {
        cursor.col += remaining;
        cursor.virtualSpaces = step - remaining;
        remaining = 0;
      }
    } else {
      return false;
    }
  }
  return true;
}

function isRestBlank(cursor: LineCursor): boolean {
  return cursor.offset >= cursor.text.length || /^[ \t]*$/.test(cursor.text.slice(cursor.offset));
}

function matchExistingContainers(
  rawLine: string,
  stack: readonly FenceContainerFrame[],
): { matchedDepth: number; cursor: LineCursor } {
  const cursor: LineCursor = { text: rawLine, offset: 0, col: 0, virtualSpaces: 0 };
  let matchedDepth = 0;
  for (const frame of stack) {
    if (frame.kind === 'quote') {
      const indent = peekIndent(cursor);
      if (indent.cols > 3 || rawLine[indent.offset] !== '>') break;
      cursor.offset = indent.offset + 1;
      cursor.col = cursor.col + indent.cols + 1;
      cursor.virtualSpaces = 0;
      // Optional single space or 1 column of a tab after `>`.
      if (rawLine[cursor.offset] === ' ' || rawLine[cursor.offset] === '\t') {
        consumeVisualCols(cursor, 1);
      }
      matchedDepth += 1;
      continue;
    }
    // List item continuation: blank lines keep the list open.
    if (isRestBlank(cursor)) {
      matchedDepth += 1;
      continue;
    }
    const indent = peekIndent(cursor);
    if (indent.cols < frame.contentIndent) break;
    consumeVisualCols(cursor, frame.contentIndent);
    matchedDepth += 1;
  }
  return { matchedDepth, cursor };
}

function tryConsumeListMarker(cursor: LineCursor): { contentIndent: number } | null {
  const indent = peekIndent(cursor);
  if (indent.cols > 3) return null;
  const markerMatch = LIST_ITEM_MARKER_TOKEN_RE.exec(cursor.text.slice(indent.offset));
  if (!markerMatch) return null;
  const markerText = markerMatch[0];
  const markerCols = indent.cols + markerText.length;
  cursor.offset = indent.offset + markerText.length;
  cursor.col += indent.cols + markerText.length;
  cursor.virtualSpaces = 0;

  if (isRestBlank(cursor)) {
    return { contentIndent: markerCols + 1 };
  }
  const postIndent = peekIndent(cursor);
  // CommonMark §5.2: if 1..4 columns separate marker from content, the whole
  // gap defines contentIndent; if >=5 columns, only 1 column belongs to the
  // marker and the rest indents the inner block.
  const sepCols = postIndent.cols >= 1 && postIndent.cols <= 4 ? postIndent.cols : 1;
  consumeVisualCols(cursor, sepCols);
  return { contentIndent: markerCols + sepCols };
}

/**
 * Collect `[start, end)` ranges for CommonMark fenced code blocks across
 * arbitrary nesting of blockquotes (`>`) and ordered/unordered list items
 * (`1.`, `1)`, `-`, `+`, `*`). Enforces:
 * - Inner container fences close at `lineStart` when container depth drops,
 *   and the dedented line is re-parsed in the remaining parent container (so a
 *   top-level fence immediately after a list item fence opens a new block).
 * - Opening fence: 0-3 spaces relative to its enclosing container + >=3
 *   backticks or tildes; backtick info strings must not contain backticks.
 * - Closing fence: same char, length >= opening length, ONLY optional trailing
 *   spaces/tabs (pseudo-closing lines with trailing text do NOT close).
 */
export function findMarkdownFencedCodeBlockRanges(source: string): Array<[number, number]> {
  if (!source || (!source.includes('`') && !source.includes('~'))) return [];
  const ranges: Array<[number, number]> = [];
  const stack: FenceContainerFrame[] = [];
  let fence: { char: '`' | '~'; length: number; start: number; stackDepth: number } | null = null;
  let lineStart = 0;

  while (lineStart < source.length) {
    let lineEnd = source.indexOf('\n', lineStart);
    const nextLineStart = lineEnd < 0 ? source.length : lineEnd + 1;
    if (lineEnd < 0) lineEnd = source.length;
    const rawLineEnd = lineEnd > lineStart && source[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
    const rawLine = source.slice(lineStart, rawLineEnd);

    // 1. Match existing open container stack.
    const { matchedDepth, cursor } = matchExistingContainers(rawLine, stack);

    // 2. If an open fence lost an enclosing container, close it at `lineStart`
    //    and re-parse the dedented line in the remaining parent container.
    if (fence && matchedDepth < fence.stackDepth) {
      ranges.push([fence.start, lineStart]);
      fence = null;
    }

    // 3. Still inside the exact container holding an open fence: only check for a valid closing fence.
    if (fence) {
      const indent = peekIndent(cursor);
      const ch = rawLine[indent.offset];
      if (indent.cols <= 3 && ch === fence.char) {
        let runEnd = indent.offset + 1;
        while (runEnd < rawLine.length && rawLine[runEnd] === ch) runEnd += 1;
        if (runEnd - indent.offset >= fence.length && /^[ \t]*$/.test(rawLine.slice(runEnd))) {
          ranges.push([fence.start, rawLineEnd]);
          fence = null;
        }
      }
      lineStart = nextLineStart;
      continue;
    }

    // 4. Outside any fence: drop unmatched containers, then open nested containers / fence.
    stack.length = matchedDepth;
    while (!isRestBlank(cursor)) {
      const indent = peekIndent(cursor);
      if (indent.cols > 3) break;

      if (rawLine[indent.offset] === '>') {
        cursor.offset = indent.offset + 1;
        cursor.col += indent.cols + 1;
        cursor.virtualSpaces = 0;
        if (rawLine[cursor.offset] === ' ' || rawLine[cursor.offset] === '\t') {
          consumeVisualCols(cursor, 1);
        }
        stack.push({ kind: 'quote' });
        continue;
      }

      const listMarker = tryConsumeListMarker(cursor);
      if (listMarker) {
        stack.push({ kind: 'list', contentIndent: listMarker.contentIndent });
        continue;
      }

      const ch = rawLine[indent.offset];
      if (ch === '`' || ch === '~') {
        let runEnd = indent.offset + 1;
        while (runEnd < rawLine.length && rawLine[runEnd] === ch) runEnd += 1;
        const runLen = runEnd - indent.offset;
        const rest = rawLine.slice(runEnd);
        if (runLen >= 3 && (ch === '~' || !rest.includes('`'))) {
          fence = {
            char: ch,
            length: runLen,
            start: lineStart,
            stackDepth: stack.length,
          };
        }
      }
      break;
    }

    lineStart = nextLineStart;
  }

  if (fence) {
    ranges.push([fence.start, source.length]);
  }
  return ranges;
}

function scanOutsideMarkdownCode(
  source: string,
  onCandidate: (start: number) => number,
): void {
  if (!source.includes('`') && !source.includes('~')) {
    let pos = source.indexOf('[', 0);
    while (pos >= 0) {
      const candidateStart = pos > 0 && source[pos - 1] === '!' ? pos - 1 : pos;
      const nextCursor = onCandidate(candidateStart);
      pos = source.indexOf('[', nextCursor > pos ? nextCursor : pos + 1);
    }
    return;
  }
  const fencedRanges = findMarkdownFencedCodeBlockRanges(source);
  let fenceIdx = 0;
  let cursor = 0;
  let inlineCodeLen = 0;
  while (cursor < source.length) {
    while (fenceIdx < fencedRanges.length && fencedRanges[fenceIdx]![1] <= cursor) {
      fenceIdx += 1;
    }
    if (fenceIdx < fencedRanges.length && cursor >= fencedRanges[fenceIdx]![0] && cursor < fencedRanges[fenceIdx]![1]) {
      cursor = fencedRanges[fenceIdx]![1];
      inlineCodeLen = 0;
      continue;
    }
    const char = source[cursor];
    if (char === '`') {
      let runEnd = cursor + 1;
      while (runEnd < source.length && source[runEnd] === '`') runEnd += 1;
      const runLength = runEnd - cursor;
      if (inlineCodeLen > 0) {
        if (runLength === inlineCodeLen) inlineCodeLen = 0;
      } else {
        inlineCodeLen = runLength;
      }
      cursor = runEnd;
      continue;
    }
    if (inlineCodeLen === 0 && (char === '[' || (char === '!' && source[cursor + 1] === '['))) {
      const nextCursor = onCandidate(cursor);
      if (nextCursor > cursor) {
        cursor = nextCursor;
        continue;
      }
    }
    cursor += 1;
  }
}

function normalizeLocalMarkdownDestinationsInternal(source: string): {
  normalized: string;
  delimiters: MatchingDelimiters | null;
} {
  if (!source.includes('](') || (!source.includes(')') && !source.includes('）'))) {
    return { normalized: source, delimiters: null };
  }
  const delimiters = buildMatchingDelimiters(source);
  if (!delimiters.hasNonAngleLinkParen) {
    return { normalized: source, delimiters };
  }
  const parts: string[] = [];
  let lastCopy = 0;
  scanOutsideMarkdownCode(source, (start) => {
    const match = matchUnwrappedLocalMarkdownLink(source, start, delimiters);
    if (!match) return -1;
    if (start > lastCopy) parts.push(source.slice(lastCopy, start));
    parts.push(match.value);
    lastCopy = match.end;
    return match.end;
  });
  if (parts.length === 0) return { normalized: source, delimiters };
  if (lastCopy < source.length) parts.push(source.slice(lastCopy));
  return { normalized: parts.join(''), delimiters };
}

/** CommonMark requires destinations containing spaces to use `<...>`. */
export function normalizeLocalMarkdownDestinations(source: string): string {
  return normalizeLocalMarkdownDestinationsInternal(source).normalized;
}

function extractMarkdownLocalFileDestinationsInternal(source: string): {
  paths: string[];
  normalized: string;
  delimiters: MatchingDelimiters | null;
} {
  if (!source.includes('](') || (!source.includes(')') && !source.includes('）'))) {
    return { paths: [], normalized: source, delimiters: null };
  }
  const { normalized, delimiters: initialDelimiters } = normalizeLocalMarkdownDestinationsInternal(source);
  const delimiters = normalized === source && initialDelimiters ? initialDelimiters : buildMatchingDelimiters(normalized);
  const paths = new Set<string>();
  const angleState: MonotonicCharState = { pos: -1, dead: false };
  const angleParenState: MonotonicCharState = { pos: -1, dead: false };
  const lfState: MonotonicCharState = { pos: -1, dead: false };
  const crState: MonotonicCharState = { pos: -1, dead: false };
  scanOutsideMarkdownCode(normalized, (start) => {
    const labelStart = normalized[start] === '!' ? start + 1 : start;
    if (normalized[labelStart] !== '[') return -1;
    const labelEnd = delimiters.closeBracketByOpen.get(labelStart) ?? -1;
    if (labelEnd < 0 || normalized[labelEnd + 1] !== '(') return -1;
    const destinationStart = labelEnd + 2;
    let end = -1;
    if (normalized[destinationStart] === '<') {
      const lineEnd = findNextLineEndMonotonic(normalized, destinationStart, lfState, crState);
      const angleEnd = findNextCharMonotonic(normalized, '>', destinationStart + 1, angleState);
      if (angleEnd >= 0 && angleEnd < lineEnd) {
        const parenEnd = findNextCharMonotonic(normalized, ')', angleEnd + 1, angleParenState);
        if (parenEnd >= 0 && parenEnd < lineEnd) end = parenEnd;
      }
    } else {
      end = delimiters.closeParenByOpen.get(labelEnd + 1) ?? -1;
    }
    if (end < 0) return -1;
    const raw = normalized.slice(start, end + 1);
    const path = rawMarkdownDestination(raw);
    const canonical = path === null ? null : normalizeChatFileReference(path);
    if (canonical && chatPathHasFileExtension(canonical)) paths.add(canonical);
    return end + 1;
  });
  return { paths: [...paths], normalized, delimiters };
}

/** Exact local file destinations published through Markdown links/images. */
export function extractMarkdownLocalFileDestinations(source: string): string[] {
  return extractMarkdownLocalFileDestinationsInternal(source).paths;
}

function findMarkdownLinkDestinationSpan(
  source: string,
  destinationStart: number,
  linkEnd: number,
): { start: number; end: number; raw: string } | null {
  let innerStart = destinationStart;
  while (innerStart < linkEnd && /[ \t]/.test(source[innerStart]!)) innerStart += 1;
  if (innerStart >= linkEnd) return null;
  if (source[innerStart] === '<') {
    const closeAngle = source.indexOf('>', innerStart + 1);
    if (closeAngle > innerStart && closeAngle < linkEnd) {
      return { start: innerStart, end: closeAngle + 1, raw: source.slice(innerStart + 1, closeAngle) };
    }
    return null;
  }
  let cursor = innerStart;
  let parenDepth = 0;
  for (; cursor < linkEnd; cursor += 1) {
    const char = source[cursor];
    if (char === '\\') { cursor += 1; continue; }
    if (char === '(' || char === '（') { parenDepth += 1; continue; }
    if (char === ')' || char === '）') {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      continue;
    }
    if (parenDepth === 0 && /[ \t\n\r]/.test(char!)) break;
  }
  if (cursor <= innerStart) return null;
  return { start: innerStart, end: cursor, raw: source.slice(innerStart, cursor) };
}

/**
 * Rewrite inline Markdown link/image destination spans outside code spans and fenced
 * code blocks, reusing the shared delimiter and normalization rules so link titles,
 * inline code, fenced code blocks, and non-matching links remain untouched.
 */
export function rewriteMarkdownLocalFileDestinations(
  source: string,
  rewrite: (normalizedPath: string, rawDestination: string) => string | null | undefined,
): string {
  if (!source || !source.includes('](') || (!source.includes(')') && !source.includes('）'))) {
    return source;
  }
  const delimiters = buildMatchingDelimiters(source);
  const replacements: Array<{ start: number; end: number; value: string }> = [];
  const angleState: MonotonicCharState = { pos: -1, dead: false };
  const angleParenState: MonotonicCharState = { pos: -1, dead: false };
  const lfState: MonotonicCharState = { pos: -1, dead: false };
  const crState: MonotonicCharState = { pos: -1, dead: false };

  scanOutsideMarkdownCode(source, (start) => {
    // Reuse the reader's unwrapped spaced-path rule FIRST so a full destination like
    // `/tmp/report.png draft.png` is always resolved as one span before lookup and can
    // never be partially rewritten via a shorter prefix `/tmp/report.png`.
    const unwrappedMatch = matchUnwrappedLocalMarkdownLink(source, start, delimiters);
    let end = -1;
    let span: { start: number; end: number; raw: string } | null = null;
    if (unwrappedMatch) {
      end = unwrappedMatch.end - 1;
      span = {
        start: unwrappedMatch.destinationStart,
        end,
        raw: source.slice(unwrappedMatch.destinationStart, end),
      };
    } else {
      const labelStart = source[start] === '!' ? start + 1 : start;
      if (source[labelStart] !== '[') return -1;
      const labelEnd = delimiters.closeBracketByOpen.get(labelStart) ?? -1;
      if (labelEnd < 0 || source[labelEnd + 1] !== '(') return -1;
      const destinationStart = labelEnd + 2;
      if (source[destinationStart] === '<') {
        const lineEnd = findNextLineEndMonotonic(source, destinationStart, lfState, crState);
        const angleEnd = findNextCharMonotonic(source, '>', destinationStart + 1, angleState);
        if (angleEnd >= 0 && angleEnd < lineEnd) {
          const parenEnd = findNextCharMonotonic(source, ')', angleEnd + 1, angleParenState);
          if (parenEnd >= 0 && parenEnd < lineEnd) end = parenEnd;
        }
      } else {
        end = delimiters.closeParenByOpen.get(labelEnd + 1) ?? -1;
      }
      if (end < 0) return -1;
      span = findMarkdownLinkDestinationSpan(source, destinationStart, end);
    }
    if (!span) return end + 1;
    const canonical = normalizeChatFileReference(span.raw);
    const nextValue = canonical ? rewrite(canonical, span.raw) : null;
    if (nextValue) {
      replacements.push({ start: span.start, end: span.end, value: nextValue });
    }
    return end + 1;
  });

  if (replacements.length === 0) return source;
  let out = '';
  let last = 0;
  for (const rep of replacements) {
    out += source.slice(last, rep.start) + rep.value;
    last = rep.end;
  }
  return out + source.slice(last);
}

export interface MarkdownLocalFileLinkSpan {
  start: number;
  end: number;
  destStart: number;
  destEnd: number;
  rawDestination: string;
  normalizedPath: string;
}

/**
 * Locate inline Markdown link/image spans outside inline code and fenced code
 * blocks whose destinations resolve to local file paths, reusing the exact
 * delimiter and spaced-path rules of `rewriteMarkdownLocalFileDestinations`.
 */
export function findMarkdownLocalFileLinkSpans(
  source: string,
): MarkdownLocalFileLinkSpan[] {
  if (!source || !source.includes('](') || (!source.includes(')') && !source.includes('）'))) {
    return [];
  }
  const delimiters = buildMatchingDelimiters(source);
  const spans: MarkdownLocalFileLinkSpan[] = [];
  const angleState: MonotonicCharState = { pos: -1, dead: false };
  const angleParenState: MonotonicCharState = { pos: -1, dead: false };
  const lfState: MonotonicCharState = { pos: -1, dead: false };
  const crState: MonotonicCharState = { pos: -1, dead: false };

  scanOutsideMarkdownCode(source, (start) => {
    const unwrappedMatch = matchUnwrappedLocalMarkdownLink(source, start, delimiters);
    let end = -1;
    let span: { start: number; end: number; raw: string } | null = null;
    if (unwrappedMatch) {
      end = unwrappedMatch.end - 1;
      span = {
        start: unwrappedMatch.destinationStart,
        end,
        raw: source.slice(unwrappedMatch.destinationStart, end),
      };
    } else {
      const labelStart = source[start] === '!' ? start + 1 : start;
      if (source[labelStart] !== '[') return -1;
      const labelEnd = delimiters.closeBracketByOpen.get(labelStart) ?? -1;
      if (labelEnd < 0 || source[labelEnd + 1] !== '(') return -1;
      const destinationStart = labelEnd + 2;
      if (source[destinationStart] === '<') {
        const lineEnd = findNextLineEndMonotonic(source, destinationStart, lfState, crState);
        const angleEnd = findNextCharMonotonic(source, '>', destinationStart + 1, angleState);
        if (angleEnd >= 0 && angleEnd < lineEnd) {
          const parenEnd = findNextCharMonotonic(source, ')', angleEnd + 1, angleParenState);
          if (parenEnd >= 0 && parenEnd < lineEnd) end = parenEnd;
        }
      } else {
        end = delimiters.closeParenByOpen.get(labelEnd + 1) ?? -1;
      }
      if (end < 0) return -1;
      span = findMarkdownLinkDestinationSpan(source, destinationStart, end);
    }
    if (!span) return end + 1;
    const canonical = normalizeChatFileReference(span.raw);
    if (canonical) {
      spans.push({
        start,
        end: end + 1,
        destStart: span.start,
        destEnd: span.end,
        rawDestination: span.raw,
        normalizedPath: canonical,
      });
    }
    return end + 1;
  });

  return spans;
}

const FILE_REFERENCE_BOUNDARY = '(?=$|[\\s`,;!?，。；！？、\'"”’）】》」』\\0]|\\.(?:\\s|$))';
const ROOTED_LEFT_BOUNDARY = '(?<![\\w\\p{L}\\p{N}.:/\\\\~\\-])';
export const ROOTED_FILE_REFERENCE_RE = new RegExp(`${ROOTED_LEFT_BOUNDARY}(?:file:\\/\\/(?:localhost)?\\/|[A-Za-z]:[/\\\\]|~[/\\\\]|\\.{1,2}[/\\\\]|\\/)(?!\\s)[^\`\\r\\n\\0<>"|]{0,512}?\\.[\\p{L}\\p{N}]{1,10}(?::\\d+(?::\\d+)?)?${FILE_REFERENCE_BOUNDARY}`, 'giu');
const INNER_EXPLICIT_PATH_START_RE = /[\s（(【\[「『）)】\]」』》'"”’：，。；！？、,;=＝](file:\/\/(?:localhost)?\/|[A-Za-z]:[/\\]|~[/\\]|\.{1,2}[/\\]|\/(?!\s))/giu;

/**
 * Find the earliest offset strictly inside `raw` where a separate explicit local path begins
 * after a whitespace/punctuation boundary (e.g. `/stop /tmp/a.txt` or `/30预付 7,142） /var/log/app.log`).
 * Never triggers on ordinary spaces inside directory/file names (e.g. `/home/user/My Docs/report.pdf`).
 */
function findInnerExplicitPathStart(raw: string): number {
  if (!raw || raw.length < 3) return -1;
  INNER_EXPLICIT_PATH_START_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INNER_EXPLICIT_PATH_START_RE.exec(raw)) !== null) {
    const innerStart = match.index + 1;
    if (innerStart > 0 && innerStart < raw.length) {
      return innerStart;
    }
  }
  return -1;
}
const RELATIVE_FILE_REFERENCE_RE = new RegExp(`(?<![:/\\\\\\w\\p{L}.$~()（）-])(?:[\\w\\p{L}.$~()（）-]+[/\\\\])+[\\w\\p{L}.$~()（）-]+\\.[\\p{L}\\p{N}]{1,10}(?::\\d+(?::\\d+)?)?${FILE_REFERENCE_BOUNDARY}`, 'gu');
const BARE_FILE_REFERENCE_RE = new RegExp(`(?<![:/\\\\\\w\\p{L}.$~()（）-])[\\w\\p{L}.$~()（）-]+\\.[\\p{L}\\p{N}]{1,10}(?::\\d+(?::\\d+)?)?${FILE_REFERENCE_BOUNDARY}`, 'gu');
const NON_LOCAL_REFERENCE_RE = new RegExp(
  [
    // Explicit remote URLs (`mailto:`, non-local `file://server/...`, or any non-`file` scheme URL `proto://...`).
    String.raw`(?<explicit>(?<![A-Za-z0-9+.-])(?:mailto:|file:\/\/(?!(?:localhost)?\/)|(?!file:\/\/)[a-z][a-z0-9+.-]{1,23}:\/\/)[^\s\x60<>"'|：，。；！？、'"”’）】》」』]+)`,
    // Token-leading UNC shares (`\\host\share\...`) and protocol-relative (`//host/share/...`).
    String.raw`(?<share>(?<![^\s\x60'"(\[{（【《「『：，。；！？、=])(?:\\\\[^\s\\/\x60<>"'|]+\\|\/\/[^\s\\/\x60<>"'|]+\/)[^\s\x60<>"'|：，。；！？、'"”’）】》」』]+)`,
    // Email addresses (`user@domain.tld[/...]`).
    String.raw`(?<email>[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,24}(?:[/?#][^\s\x60<>"'|：，。；！？、'"”’）】》」』]*)?)`,
    // IPv4 host with explicit port/path (`192.168.1.1:8080/report.pdf` or `192.168.1.1/a`).
    String.raw`(?<ipv4>(?<![\d.:/\\~@#A-Za-z0-9_-])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?[/?#][^\s\x60<>"'|：，。；！？、'"”’）】》」』]*)`,
    // Bracketed IPv6 host with target (`[::1]:8080/report.pdf`, `[2001:db8::1]/report.pdf`, `[::ffff:192.0.2.1]:8080/report.pdf`).
    String.raw`(?<ipv6>(?<![:/\\~@#A-Za-z0-9_-])\[[0-9a-f:.]*:[0-9a-f:.]*\](?::\d{1,5})?[/?#][^\s\x60<>"'|：，。；！？、'"”’）】》」』]*)`,
    // `localhost:port` with optional path (`localhost:8080/report.pdf`).
    String.raw`(?<localhost>(?<![:/\\~@.#A-Za-z0-9_-])localhost:\d{1,5}(?:[/?#][^\s\x60<>"'|：，。；！？、'"”’）】》」』]*)?)`,
    // Bare web domains & unknown-TLD `domain.tld/path` remote spans (not preceded by a local path prefix or identifier).
    String.raw`(?<domain>(?<![:/\\~@.#A-Za-z0-9_-])(?:[a-z0-9-]{1,63}\.)+[a-z]{2,24}(?::\d{1,5})?(?:[/?#][^\s\x60<>"'|：，。；！？、'"”’）】》」』]*)?)`,
  ].join('|'),
  'giu',
);

const HARD_NON_LOCAL_GROUPS = new Set(['explicit', 'share', 'email', 'ipv4', 'ipv6', 'localhost']);

/**
 * Find non-overlapping character ranges `[start, end)` for remote URLs, UNC/protocol-relative shares,
 * emails, IP/localhost host targets, and domain paths so neither `findChatFileReferencesInText` nor `ChatView`
 * can re-match inner `/path` or `file.ext` substrings.
 */
export function findNonLocalReferenceRanges(text: string): Array<[number, number]> {
  const hasSkillMarker = text.includes(AGENT_SKILL_REFERENCE_MARKER);
  const hasServerMarker = text.includes(SERVER_MARKER_PREFIX);
  if (!hasSkillMarker && !hasServerMarker && !text.includes('://') && !text.includes('\\\\') && !text.includes('//') && !text.includes('@') && !text.includes('.') && !text.includes(':')) {
    return [];
  }
  NON_LOCAL_REFERENCE_RE.lastIndex = 0;
  const ranges: Array<[number, number]> = [];
  let match: RegExpExecArray | null;
  while ((match = NON_LOCAL_REFERENCE_RE.exec(text)) !== null) {
    const raw = match[0];
    const trimmed = stripUnmatchedClosingWrappers(raw.replace(TRAILING_REFERENCE_PUNCTUATION_RE, ''));
    if (!trimmed) continue;
    const needsAuthorityCheck = Boolean(match.groups?.domain || match.groups?.ipv6)
      && !match.groups?.explicit
      && !match.groups?.share
      && !match.groups?.email
      && !match.groups?.ipv4
      && !match.groups?.localhost;
    if (needsAuthorityCheck && !isLikelyDomainPath(trimmed)) continue;
    const start = match.index;
    const end = start + trimmed.length;
    if (ranges.length > 0 && start < ranges[ranges.length - 1][1]) continue;
    ranges.push([start, end]);
  }
  if (hasSkillMarker || hasServerMarker) {
    if (hasSkillMarker) {
      for (const seg of splitTextByAgentSkillReferences(text)) {
        if (seg.type === 'skill') ranges.push([seg.start, seg.end]);
      }
    }
    if (hasServerMarker) {
      for (const seg of splitTextByServerReferences(text)) {
        if (seg.type === 'server_ref') ranges.push([seg.start, seg.end]);
      }
    }
    if (ranges.length > 1) {
      ranges.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
      const merged: Array<[number, number]> = [ranges[0]!];
      for (let i = 1; i < ranges.length; i += 1) {
        const current = ranges[i]!;
        const prev = merged[merged.length - 1]!;
        if (current[0] <= prev[1]) {
          prev[1] = Math.max(prev[1], current[1]);
        } else {
          merged.push(current);
        }
      }
      return merged;
    }
  }
  return ranges;
}

function containsHardNonLocalReference(text: string): boolean {
  if (!text.includes('://') && !text.includes('\\\\') && !text.includes('//') && !text.includes('@') && !text.includes(':') && !text.includes('[')) {
    return false;
  }
  NON_LOCAL_REFERENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NON_LOCAL_REFERENCE_RE.exec(text)) !== null) {
    if (!match.groups) continue;
    for (const name of HARD_NON_LOCAL_GROUPS) {
      if (!match.groups[name]) continue;
      if (name === 'ipv6') {
        const trimmed = stripUnmatchedClosingWrappers(match[0].replace(TRAILING_REFERENCE_PUNCTUATION_RE, ''));
        if (!isLikelyDomainPath(trimmed)) continue;
      }
      return true;
    }
  }
  return false;
}

/**
 * Validate a pre-delimited candidate (backtick codespan or whole standalone line) consistently across
 * Markdown rendering, plain-text standalone detection, and daemon read-grant extraction.
 * Explicit remote URLs/UNC/IP/localhost references inside the candidate prevent local takeover.
 */
export function resolveDelimitedChatFileReference(
  rawInput: string,
  options: ChatFileReferenceValidationOptions = {},
): string | null {
  const trimmed = rawInput.trim().replace(/^`+|`+$/g, '').trim();
  if (!trimmed || /[\r\n`]/.test(trimmed)) return null;
  if (containsHardNonLocalReference(trimmed)) return null;
  if ((/[/\\]\s/.test(trimmed) || !hasExplicitLocalPathPrefix(trimmed)) && findNonLocalReferenceRanges(trimmed).length > 0) {
    return null;
  }
  const normalized = normalizeChatFileReference(trimmed);
  if (!normalized || !isValidChatFileReference(normalized, options)) return null;
  const basename = normalized.split(/[/\\]/).pop() ?? '';
  const lastBasenameToken = basename.split(/[\s：]+/).pop() ?? '';
  if (lastBasenameToken && isLikelyDomainPath(lastBasenameToken)) return null;
  return normalized;
}

/**
 * Match a complete standalone explicit local file path (`/...`, `./...`, `~/...`, `C:\...`, `file:///...`)
 * containing spaces or domain-like directory names (e.g. `/home/user/Copy of example.com/report.pdf`)
 * without accepting `/opt/mimic/ see domain.com` directory-prose lines or embedded remote URLs.
 */
function tryMatchStandaloneExplicitLocalPath(text: string): ChatFileReferenceMatch | null {
  if (!text || !hasExplicitLocalPathPrefix(text) || /[<>"|]/.test(text)) return null;
  if (/[/\\]\s/.test(text) || text.includes('：')) return null;
  if (findInnerExplicitPathStart(text) >= 0) return null;
  const path = resolveDelimitedChatFileReference(text);
  if (!path) return null;
  ROOTED_FILE_REFERENCE_RE.lastIndex = 0;
  const match = ROOTED_FILE_REFERENCE_RE.exec(text);
  if (!match || match.index !== 0 || match[0].length !== text.length) return null;
  return { raw: match[0], path, start: 0, end: match[0].length };
}

function maskNonLocalReferences(text: string, ranges: Array<[number, number]>): string {
  if (ranges.length === 0) return text;
  const out: string[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) out.push(text.slice(cursor, start));
    // `\0` is excluded from every path regex so multi-segment path regexes cannot span across a masked remote reference.
    out.push('\0'.repeat(end - start));
    cursor = end;
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  return out.join('');
}

export function findChatFileReferencesInText(text: string): ChatFileReferenceMatch[] {
  if (!text || !text.includes('.')) return [];
  const leading = text.search(/\S/);
  if (leading >= 0) {
    const trailingEnd = text.trimEnd().length;
    const standalone = tryMatchStandaloneExplicitLocalPath(text.slice(leading, trailingEnd));
    if (standalone) {
      return [{
        raw: standalone.raw,
        path: standalone.path,
        start: leading,
        end: trailingEnd,
      }];
    }
  }
  const nonLocalRanges = findNonLocalReferenceRanges(text);
  const scanText = maskNonLocalReferences(text, nonLocalRanges);
  const matches: ChatFileReferenceMatch[] = [];
  const occupied: Array<[number, number]> = [...nonLocalRanges];
  const collect = (regexp: RegExp) => {
    regexp.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regexp.exec(scanText)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (occupied.some(([left, right]) => start < right && end > left)) continue;
      const raw = text.slice(start, end);
      if (regexp === ROOTED_FILE_REFERENCE_RE) {
        // When a slash-led date/command precedes a separate explicit path on the same line
        // (e.g. ` /stop /tmp/a.txt` or ` /30预付 7,142） /var/log/app.log`), jump to the inner
        // explicit path instead of merging both into one broken reference.
        const innerOffset = findInnerExplicitPathStart(raw);
        if (innerOffset > 0) {
          regexp.lastIndex = start + innerOffset;
          continue;
        }
      }
      if (regexp === RELATIVE_FILE_REFERENCE_RE && /^[（(【\[「『][\\/]/.test(raw)) {
        // Let `ROOTED_FILE_REFERENCE_RE` capture `（/home/k1/app/a.ts）` without the wrapper.
        continue;
      }
      const path = normalizeChatFileReference(raw);
      if (!path) continue;
      if (regexp === BARE_FILE_REFERENCE_RE ? !isKnownBareFilename(path) : !chatPathHasFileExtension(path)) {
        // Keep exec positioned past `end` (never rewind to `start + 1`, which splits surrogate pairs under `/gu`).
        continue;
      }
      if (/\s/.test(path)) {
        const lastToken = path.split(/\s+/).pop() ?? '';
        if (isBareWebDomain(lastToken)) continue;
      }
      matches.push({ raw, path, start, end });
      occupied.push([start, end]);
    }
  };
  collect(RELATIVE_FILE_REFERENCE_RE);
  collect(ROOTED_FILE_REFERENCE_RE);
  collect(BARE_FILE_REFERENCE_RE);
  return matches.sort((left, right) => left.start - right.start);
}

function maskMarkdownLinks(source: string, precomputedCloseParenByOpen?: Map<number, number>): string {
  if (!source.includes('](') || (!source.includes(')') && !source.includes('）'))) return source;
  const closeParenByOpen = precomputedCloseParenByOpen ?? buildLineParenMap(source).closeParenByOpen;
  const out: string[] = [];
  let cursor = 0;
  let openStart = -1;
  const angleState: MonotonicCharState = { pos: -1, dead: false };
  const parenState: MonotonicCharState = { pos: -1, dead: false };
  const lfState: MonotonicCharState = { pos: -1, dead: false };
  const crState: MonotonicCharState = { pos: -1, dead: false };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\n' || ch === '\r') {
      openStart = -1;
      continue;
    }
    if (ch === '[') {
      if (openStart < 0) openStart = i > 0 && source[i - 1] === '!' ? i - 1 : i;
      continue;
    }
    if (ch === ']') {
      if (openStart >= 0 && source[i + 1] === '(') {
        const destStart = i + 2;
        const lineEnd = findNextLineEndMonotonic(source, destStart, lfState, crState);
        let end = -1;
        if (source[destStart] === '<') {
          const angleEnd = findNextCharMonotonic(source, '>', destStart + 1, angleState);
          if (angleEnd >= 0 && angleEnd < lineEnd && source[angleEnd + 1] === ')') {
            end = angleEnd + 2;
          }
        }
        if (end < 0) {
          const balancedClose = closeParenByOpen.get(i + 1);
          if (balancedClose !== undefined && balancedClose < lineEnd) {
            end = balancedClose + 1;
          } else {
            const closeParen = findNextCharMonotonic(source, ')', destStart, parenState);
            if (closeParen >= 0 && closeParen < lineEnd) {
              end = closeParen + 1;
            }
          }
        }
        if (end > openStart) {
          if (openStart > cursor) out.push(source.slice(cursor, openStart));
          out.push(' '.repeat(end - openStart));
          cursor = end;
          i = end - 1;
        }
      }
      openStart = -1;
    }
  }
  if (cursor === 0) return source;
  if (cursor < source.length) out.push(source.slice(cursor));
  return out.join('');
}

/**
 * Extract pre-delimited inline backtick file references outside fenced code blocks
 * and mask those inline backtick spans in `maskedSource` so `findChatFileReferencesInText`
 * never re-matches inner substrings like `report.pdf` from `` `quarterly report.pdf` ``.
 */
function processInlineBacktickFileReferences(source: string): {
  refs: Array<{ path: string; start: number }>;
  maskedSource: string;
} {
  if (!source.includes('`')) return { refs: [], maskedSource: source };
  const refs: Array<{ path: string; start: number }> = [];
  const maskedParts: string[] = [];
  let copyFrom = 0;
  let cursor = 0;
  let fence: { char: '`' | '~'; length: number } | null = null;
  while (cursor < source.length) {
    const lineStart = cursor === 0 || source[cursor - 1] === '\n' || source[cursor - 1] === '\r';
    const char = source[cursor];
    if (lineStart && (char === '`' || char === '~')) {
      let runEnd = cursor + 1;
      while (source[runEnd] === char) runEnd += 1;
      const runLen = runEnd - cursor;
      if (fence) {
        if (fence.char === char && runLen >= fence.length) fence = null;
        cursor = runEnd;
        continue;
      }
      if (runLen >= 3) {
        fence = { char, length: runLen };
        cursor = runEnd;
        continue;
      }
    }
    if (!fence && char === '`') {
      let openEnd = cursor + 1;
      while (source[openEnd] === '`') openEnd += 1;
      const runLen = openEnd - cursor;
      if (runLen < 3) {
        let search = openEnd;
        while (search < source.length) {
          const ch = source[search];
          if (ch === '\n' || ch === '\r') break;
          if (ch === '`') {
            let closeEnd = search + 1;
            while (source[closeEnd] === '`') closeEnd += 1;
            if (closeEnd - search === runLen) {
              const rawCode = source.slice(openEnd, search);
              const candidate = resolveDelimitedChatFileReference(rawCode, { allowSpaces: true });
              if (candidate) {
                refs.push({ path: candidate, start: cursor });
              }
              if (cursor > copyFrom) maskedParts.push(source.slice(copyFrom, cursor));
              maskedParts.push(' '.repeat(closeEnd - cursor));
              copyFrom = closeEnd;
              cursor = closeEnd - 1;
              break;
            }
            search = closeEnd;
            continue;
          }
          search += 1;
        }
      } else {
        cursor = openEnd - 1;
      }
    }
    cursor += 1;
  }
  if (copyFrom === 0) return { refs, maskedSource: source };
  if (copyFrom < source.length) maskedParts.push(source.slice(copyFrom));
  return { refs, maskedSource: maskedParts.join('') };
}

/** All explicit AI-authored file references accepted by the chat renderer. */
export function extractChatFileReferences(source: string): string[] {
  const { paths: localPaths, normalized, delimiters } = extractMarkdownLocalFileDestinationsInternal(source);
  const paths = new Set(localPaths);
  // Do not let a display label from a remote/rejected Markdown link become a
  // separate read grant. Local destinations were extracted authoritatively
  // above; mask every link/image before scanning legacy plain-text forms.
  const legacySource = maskMarkdownLinks(normalized, delimiters?.closeParenByOpen);
  const { refs: inlineCodeRefs, maskedSource } = processInlineBacktickFileReferences(legacySource);
  const orderedRefs = [
    ...findChatFileReferencesInText(maskedSource).map((match) => ({ path: match.path, start: match.start })),
    ...inlineCodeRefs,
  ].sort((left, right) => left.start - right.start);
  for (const ref of orderedRefs) paths.add(ref.path);
  // Complete lines preserve spaces in unwrapped old-format paths/code blocks.
  for (const line of maskedSource.split(/\r?\n/)) {
    const stripped = line.replace(/^\s*```[^\s]*\s*$/, '').trim();
    const whole = findChatFileReferencesInText(stripped);
    if (whole.length === 1 && whole[0].start === 0 && whole[0].end === stripped.length) {
      paths.add(whole[0].path);
    }
  }
  return [...paths];
}
