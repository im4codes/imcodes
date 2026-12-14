/** Fixed external HTTPS scheme prefix for add-server inputs. */
export const HTTPS_SERVER_URL_PREFIX = 'https://';

const LEADING_HTTP_SCHEME_PREFIX_RE = /^\s*((?:https?:\/\/\s*)+)/i;
const FORBIDDEN_SERVER_URL_SCHEME_RE =
  /^(?:javascript|data|vbscript|file|ftp|ftps|smb|ssh|mailto|tel|blob|about|chrome|chrome-extension|view-source|ws|wss):/i;

function isValidNormalizedServerHostname(hostname: string): boolean {
  if (!hostname) return false;
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.length > 2;
  }
  const withoutTrailingDot = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  if (!withoutTrailingDot) return false;
  return withoutTrailingDot.split('.').every((label) => label.length > 0);
}

/**
 * Strip any leading `http://` or `https://` scheme prefixes (including repeated,
 * mixed-case, or whitespace-separated prefixes) so host-only inputs never keep
 * duplicate or `http://` scheme prefixes.
 *
 * Non-HTTP(S) schemes (e.g. `ftp://`, `javascript:`, `file:///`) and scheme
 * substrings in query params (e.g. `foo.com/?next=https://bar.com`) are preserved
 * intact so validation can reject unsupported schemes without altering valid query text.
 */
export function stripServerUrlSchemePrefix(raw: string): string {
  const value = String(raw ?? '');
  const match = value.match(LEADING_HTTP_SCHEME_PREFIX_RE);
  if (!match) return value;
  return value.slice(match[0].length);
}

/**
 * Merge pasted clipboard text into a host-only server input while stripping any
 * leading `http://` or `https://` prefixes.
 */
export function mergePastedHostInput(
  currentValue: string,
  pastedText: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): { value: string; caretPosition: number } {
  const cleanPaste = pastedText.trim();
  if (!cleanPaste) {
    const cleaned = stripServerUrlSchemePrefix(currentValue);
    return { value: cleaned, caretPosition: cleaned.length };
  }

  const currentStripped = stripServerUrlSchemePrefix(currentValue);
  const start = typeof selectionStart === 'number' ? selectionStart : currentValue.length;
  const end = typeof selectionEnd === 'number' ? selectionEnd : currentValue.length;
  const replaceWhole = !currentStripped.trim();
  const mergedRaw = replaceWhole
    ? cleanPaste
    : `${currentValue.slice(0, start)}${cleanPaste}${currentValue.slice(end)}`;
  const next = stripServerUrlSchemePrefix(mergedRaw);
  const strippedCount = mergedRaw.length - next.length;
  const caretBase = replaceWhole ? cleanPaste.length : start + cleanPaste.length;
  const caretPosition = Math.max(0, Math.min(next.length, caretBase - strippedCount));
  return { value: next, caretPosition };
}

/**
 * Normalize a host-only (or pasted URL) add-server input strictly into an `https://`
 * origin, stripping any leading `http://` / `https://` prefixes and rejecting all
 * non-HTTP(S) schemes, embedded credentials, and invalid hosts.
 */
export function buildHttpsServerUrlFromHostInput(raw: string): string | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;

  const stripped = stripServerUrlSchemePrefix(trimmed).trim();
  if (!stripped) return null;
  if (stripped.startsWith('/') || stripped.startsWith('\\')) return null;

  if (FORBIDDEN_SERVER_URL_SCHEME_RE.test(stripped) || /^[a-z][a-z0-9+.-]*:\/\//i.test(stripped)) {
    return null;
  }

  const authorityPart = stripped.split(/[/?#]/, 1)[0] ?? '';
  if (/^[a-z][a-z0-9+.-]*:(?!\d+$)/i.test(authorityPart)) {
    return null;
  }
  if (authorityPart.includes('@')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(`${HTTPS_SERVER_URL_PREFIX}${stripped}`);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const hostname = parsed.hostname.toLowerCase();
  if (!isValidNormalizedServerHostname(hostname)) return null;

  return parsed.origin;
}
