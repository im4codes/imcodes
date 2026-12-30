import { createContext } from 'preact';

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
 * Determines whether incoming message text matches a subscribed preview path
 * for automatic revalidation. Unique upload paths require an exact full-path
 * match so colliding generic basenames never storm older uploads.
 */
export function shouldRevalidateImagePathForText(candidate: string, text: string): boolean {
  if (!text || !candidate) return false;
  if (isUniqueChatUploadPath(candidate)) {
    const normalizedCandidate = normalizePathSlashes(candidate);
    const normalizedText = normalizePathSlashes(text);
    return normalizedText.includes(normalizedCandidate);
  }
  const base = candidate.split(/[/\\]/).pop() || candidate;
  return text.includes(candidate) || (base.length >= 3 && text.includes(base));
}
