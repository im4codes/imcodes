import { createContext } from 'preact';
import { findChatFileReferencesInText } from '@shared/chat-local-path.js';

/**
 * Tracks whether the enclosing chat timeline pane is currently visible.
 * Defaults to `true` so standalone previews and tests render normally.
 */
export const ChatVisibilityContext = createContext<boolean>(true);

const UNIQUE_UPLOAD_PATH_SEGMENTS = [
  '/.imcodes/uploads/',
  '/.imcodes/node/uploads/',
] as const;

const PATH_PRECEDING_CHAR_RE = /[A-Za-z0-9._\-/]/;
const PATH_TRAILING_CHAR_RE = /[A-Za-z0-9_\-/]/;
const PATH_TRAILING_EXT_CHAR_RE = /[A-Za-z0-9_]/;

function normalizePathSlashes(raw: string): string {
  return raw.replace(/\\/g, '/');
}

function hasExactNormalizedPathMatch(normalizedText: string, normalizedCandidate: string): boolean {
  if (!normalizedText || !normalizedCandidate) return false;
  let fromIndex = 0;
  while (fromIndex <= normalizedText.length - normalizedCandidate.length) {
    const idx = normalizedText.indexOf(normalizedCandidate, fromIndex);
    if (idx < 0) return false;
    const before = idx > 0 ? normalizedText[idx - 1]! : '';
    const afterIdx = idx + normalizedCandidate.length;
    const after = afterIdx < normalizedText.length ? normalizedText[afterIdx]! : '';
    const afterNext = afterIdx + 1 < normalizedText.length ? normalizedText[afterIdx + 1]! : '';
    const blockedBefore = before !== '' && PATH_PRECEDING_CHAR_RE.test(before);
    const blockedAfter = after !== '' && (
      PATH_TRAILING_CHAR_RE.test(after)
      || (after === '.' && afterNext !== '' && PATH_TRAILING_EXT_CHAR_RE.test(afterNext))
    );
    if (!blockedBefore && !blockedAfter) {
      return true;
    }
    fromIndex = idx + 1;
  }
  return false;
}

/**
 * Returns true for generated unique upload paths where multiple distinct files
 * commonly share generic basenames (e.g. `image.png`, `03.png`).
 */
export function isUniqueChatUploadPath(path: string): boolean {
  const normalized = normalizePathSlashes(path);
  return UNIQUE_UPLOAD_PATH_SEGMENTS.some((segment) => normalized.includes(segment));
}

/**
 * Parses a message's path candidates once and returns a matcher for subscribed
 * image preview paths. Unique upload paths require an exact full-path match
 * with proper path boundaries (preventing colliding basenames AND shared-prefix
 * matches like `image.png` matching `image.png.bak.png`), while ordinary
 * workspace paths keep bare-basename matching.
 */
export function createMessageImagePathMatcher(text: string): (candidate: string) => boolean {
  if (!text) return () => false;
  const normalizedText = normalizePathSlashes(text);
  const parsedPaths = new Set<string>();
  for (const ref of findChatFileReferencesInText(text)) {
    if (ref.path) parsedPaths.add(normalizePathSlashes(ref.path));
  }
  return (candidate: string): boolean => {
    if (!candidate) return false;
    if (isUniqueChatUploadPath(candidate)) {
      const normalizedCandidate = normalizePathSlashes(candidate);
      return parsedPaths.has(normalizedCandidate)
        || hasExactNormalizedPathMatch(normalizedText, normalizedCandidate);
    }
    const base = candidate.split(/[/\\]/).pop() || candidate;
    return text.includes(candidate) || (base.length >= 3 && text.includes(base));
  };
}

/**
 * Determines whether incoming message text matches a subscribed preview path
 * for automatic revalidation.
 */
export function shouldRevalidateImagePathForText(candidate: string, text: string): boolean {
  return createMessageImagePathMatcher(text)(candidate);
}
