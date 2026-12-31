import { createContext } from 'preact';
import { extractChatFileReferences } from '@shared/chat-local-path.js';

/**
 * Tracks whether the enclosing chat timeline pane is currently visible.
 * Defaults to `true` so standalone previews and tests render normally.
 */
export const ChatVisibilityContext = createContext<boolean>(true);

const UNIQUE_UPLOAD_PATH_SEGMENTS = [
  '/.imcodes/uploads/',
  '/.imcodes/node/uploads/',
] as const;

function normalizePathSlashes(raw: string): string {
  return raw.replace(/\\/g, '/');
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
 * Parses a message's authoritative local file references once (Markdown links
 * including angle-bracket / percent-encoded spaces, inline backtick spans, and
 * Unicode bare/rooted paths with proper masking) and returns a matcher for
 * subscribed image preview paths. Unique upload paths require an exact
 * full-path match so colliding basenames, shared prefixes, CJK continuations
 * (`image.png副本.png`), and spaced link targets (`image.png copy.png`) never
 * spuriously match; ordinary workspace paths keep bare-basename matching.
 */
export function createMessageImagePathMatcher(text: string): (candidate: string) => boolean {
  if (!text) return () => false;
  const parsedPaths = new Set<string>();
  for (const ref of extractChatFileReferences(text)) {
    if (ref) parsedPaths.add(normalizePathSlashes(ref));
  }
  return (candidate: string): boolean => {
    if (!candidate) return false;
    if (isUniqueChatUploadPath(candidate)) {
      return parsedPaths.has(normalizePathSlashes(candidate));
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
