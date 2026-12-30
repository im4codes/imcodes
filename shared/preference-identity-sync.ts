/**
 * Pure, runtime-neutral preference <-> project-identity sync, deduplication,
 * and same-topic merge helpers. Zero IO and zero Node built-ins (safe for
 * daemon, server, and web bundles).
 *
 * NOTE: `save_preference` is strictly PROJECT-scoped (`SESSION_IDENTITY_SCOPES.PROJECT`).
 * Global cross-project preferences/rules belong in user identity via
 * `session_identity_set(identityScope="user", append=true)`.
 */
import { SESSION_IDENTITY_PROJECT_MAX_CHARS } from './session-identity.js';
import type { PreferenceProviderContextRecord } from './preference-ingest.js';

export const PROJECT_PREFERENCES_BLOCK_START = '<!-- IMCODES_PROJECT_PREFERENCES_START -->' as const;
export const PROJECT_PREFERENCES_BLOCK_END = '<!-- IMCODES_PROJECT_PREFERENCES_END -->' as const;
export const PROJECT_PREFERENCES_BLOCK_HEADING = '## Project Preferences (Auto-Synced)' as const;
export const PROJECT_PREFERENCES_BLOCK_MAX_CHARS = 24_000;
export const IDENTITY_PREFERENCE_SYNTHETIC_ID_PREFIX = 'identity-pref:' as const;

export interface ParsedProjectPreferencesBlock {
  hasBlock: boolean;
  items: string[];
  /** Content outside the marker block (prefix + suffix concatenated cleanly). */
  manualContent: string;
  /** Exact slice before PROJECT_PREFERENCES_BLOCK_START when hasBlock is true; else full content. */
  prefix: string;
  /** Exact slice after PROJECT_PREFERENCES_BLOCK_END when hasBlock is true; else ''. */
  suffix: string;
  blockStartIndex: number;
  blockEndIndex: number;
}

export type PreferenceMergeAction =
  | 'added'
  | 'unchanged'
  | 'updated'
  | 'merged'
  | 'covered_by_identity';

export interface PreferenceMergeResult {
  items: string[];
  action: PreferenceMergeAction;
  deduplicated: boolean;
  replacedText?: string;
}

export interface UpsertProjectPreferencesBlockResult {
  content: string;
  changed: boolean;
  keptItems: string[];
  droppedCount: number;
  skippedBudget: boolean;
}

const FULLWIDTH_PUNCT_MAP: Record<string, string> = {
  '\uFF1A': ':',
  '\uFF0C': ',',
  '\u3002': '.',
  '\uFF01': '!',
  '\uFF1F': '?',
  '\uFF1B': ';',
  '\uFF08': '(',
  '\uFF09': ')',
  '\u300C': '"',
  '\u300D': '"',
  '\u300E': '"',
  '\u300F': '"',
  '\u3010': '[',
  '\u3011': ']',
};

const GENERIC_TOPIC_WORDS = new Set([
  'note',
  'notes',
  'tip',
  'tips',
  'pref',
  'preference',
  'preferences',
  'rule',
  'rules',
  'important',
  'todo',
  'warning',
  'info',
  'http',
  'https',
  'ftp',
  'file',
  'mailto',
  '注意',
  '提示',
  '备注',
  '说明',
  '规则',
  '偏好',
  '重要',
]);

const NEGATION_PATTERN = /(?:^|[\s,.;:!?()[\]"])(?:not|never|no|don't|dont|avoid|forbid|without|stop)\b|禁止|严禁|不要|不能|切勿|勿|别|不许|无需|不用/iu;

function stripLeadingListMarker(line: string): string {
  return line
    .trim()
    .replace(/^[-*+]\s+/u, '')
    .replace(/^\d+[.)、]\s+/u, '')
    .replace(/^@pref:\s*/iu, '')
    .trim();
}

function normalizePunctuation(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    out += FULLWIDTH_PUNCT_MAP[ch] ?? ch;
  }
  return out;
}

/** Deterministic runtime-neutral 64-bit hex digest (dual FNV-1a) for synthetic IDs. */
function stableHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function normalizePreferenceItemText(raw: string): string {
  const normalized = raw.normalize('NFC').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  const lines = normalized.split('\n');
  lines[0] = stripLeadingListMarker(lines[0] ?? '');
  return lines.join('\n').trim();
}

export function normalizePreferenceTextForCompare(raw: string): string {
  return normalizePunctuation(normalizePreferenceItemText(raw))
    .replace(/\s+/gu, ' ')
    .replace(/\s*([:,;!?])\s*/gu, '$1')
    .trim()
    .replace(/[.,;!?]+$/gu, '')
    .trim()
    .toLowerCase();
}

export function syntheticIdentityPreferenceId(projectKey: string, text: string): string {
  const normProject = (projectKey ?? '').trim().toLowerCase();
  const normText = normalizePreferenceTextForCompare(text) || text.trim();
  return `${IDENTITY_PREFERENCE_SYNTHETIC_ID_PREFIX}${stableHashHex(`${normProject}\u0000${normText}`)}`;
}

export function isSyntheticIdentityPreferenceId(id: string): boolean {
  return typeof id === 'string' && id.startsWith(IDENTITY_PREFERENCE_SYNTHETIC_ID_PREFIX);
}

/**
 * Extract an explicit semantic topic/key prefix for upsert-in-place merging.
 * Deliberately conservative: returns `null` for plain sentences, URLs, or
 * generic words so unrelated preferences are never merged by accident.
 */
export function extractPreferenceTopicKey(raw: string): string | null {
  const item = normalizePreferenceItemText(raw);
  if (!item) return null;
  const firstLine = item.split('\n')[0]?.trim() ?? '';
  if (!firstLine) return null;

  let candidate: string | null = null;
  let value = '';

  const boldMatch = firstLine.match(/^\*\*([^*\n]{2,36})\*\*\s*[:：]\s*(.+)$/u);
  if (boldMatch) {
    candidate = boldMatch[1]!.trim();
    value = boldMatch[2]!.trim();
  }

  if (!candidate) {
    const bracketMatch = firstLine.match(/^[「『【\[]([^」』】\]\n]{2,36})[」』】\]]\s*(?:[:：\-—]\s*)?(.+)$/u);
    if (bracketMatch) {
      candidate = bracketMatch[1]!.trim();
      value = bracketMatch[2]!.trim();
    }
  }

  if (!candidate) {
    const colonMatch = firstLine.match(/^([^\n:：/]{2,36}?)\s*[:：]\s*(.+)$/u);
    if (colonMatch) {
      const left = colonMatch[1]!.trim();
      const right = colonMatch[2]!.trim();
      if (!/^\/\//.test(right)) {
        candidate = left;
        value = right;
      }
    }
  }

  if (!candidate || !value) return null;
  const normalizedKey = normalizePunctuation(candidate)
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
  if (normalizedKey.length < 2 || normalizedKey.length > 36) return null;
  if (/^\d+$/.test(normalizedKey)) return null;
  if (GENERIC_TOPIC_WORDS.has(normalizedKey)) return null;
  return normalizedKey;
}

function isTokenizedCharSimMatch(a: string, b: string): boolean {
  if (a.length < 40 || b.length < 40) return false;
  if (NEGATION_PATTERN.test(a) !== NEGATION_PATTERN.test(b)) return false;
  const grams = (s: string): Set<string> => {
    const compact = s.replace(/\s+/g, '');
    const set = new Set<string>();
    for (let i = 0; i <= compact.length - 3; i++) {
      set.add(compact.slice(i, i + 3));
    }
    return set;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return false;
  let intersect = 0;
  for (const g of ga) {
    if (gb.has(g)) intersect += 1;
  }
  const union = ga.size + gb.size - intersect;
  return union > 0 && intersect / union >= 0.88;
}

function findMarkerOutsideCodeFences(content: string, marker: string, fromIndex = 0): number {
  let pos = fromIndex;
  let inFence = false;
  while (pos <= content.length) {
    const nextNl = content.indexOf('\n', pos);
    const lineEnd = nextNl === -1 ? content.length : nextNl;
    const line = content.slice(pos, lineEnd);
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
    } else if (!inFence) {
      const idx = line.indexOf(marker);
      if (idx !== -1) return pos + idx;
    }
    if (nextNl === -1) break;
    pos = nextNl + 1;
  }
  return -1;
}

function parseBlockItems(blockBody: string): string[] {
  const lines = blockBody.replace(/\r\n?/g, '\n').split('\n');
  const items: string[] = [];
  let current: string[] | null = null;
  const flush = () => {
    if (!current) return;
    const joined = current.join('\n').trim();
    if (joined) items.push(joined);
    current = null;
  };
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    if (trimmed === PROJECT_PREFERENCES_BLOCK_HEADING) {
      flush();
      continue;
    }
    if (/^[-*+]\s+/.test(rawLine)) {
      flush();
      current = [rawLine.replace(/^[-*+]\s+/, '').trim()];
    } else if (current && /^\s{2,}/.test(rawLine)) {
      current.push(rawLine.slice(2));
    } else {
      flush();
      current = [trimmed];
    }
  }
  flush();
  return items;
}

function formatBlockItem(item: string): string {
  const normalized = normalizePreferenceItemText(item);
  if (!normalized) return '';
  const lines = normalized.split('\n');
  if (lines.length === 1) return `- ${lines[0]}`;
  return [`- ${lines[0]}`, ...lines.slice(1).map((line) => `  ${line}`)].join('\n');
}

function renderBlock(items: readonly string[]): string {
  const body = items.map(formatBlockItem).filter(Boolean).join('\n');
  return [
    PROJECT_PREFERENCES_BLOCK_START,
    PROJECT_PREFERENCES_BLOCK_HEADING,
    body,
    PROJECT_PREFERENCES_BLOCK_END,
  ].join('\n');
}

function joinOutsideContent(prefix: string, suffix: string): string {
  if (!prefix) return suffix.replace(/^\r?\n+/, '');
  if (!suffix) return prefix.replace(/\r?\n+$/, '');
  const left = prefix.replace(/[ \t]*$/, '');
  const right = suffix.replace(/^[ \t]*/, '');
  if (/^\r?\n/.test(right) && /\r?\n$/.test(left)) {
    return `${left}${right.replace(/^\r?\n+/, '\n')}`;
  }
  return `${left}${right}`;
}

export function extractProjectPreferencesBlock(content: string | null | undefined): ParsedProjectPreferencesBlock {
  const raw = typeof content === 'string' ? content : '';
  const startIdx = findMarkerOutsideCodeFences(raw, PROJECT_PREFERENCES_BLOCK_START, 0);
  if (startIdx === -1) {
    return {
      hasBlock: false,
      items: [],
      manualContent: raw,
      prefix: raw,
      suffix: '',
      blockStartIndex: -1,
      blockEndIndex: -1,
    };
  }
  const afterStart = startIdx + PROJECT_PREFERENCES_BLOCK_START.length;
  const endIdx = findMarkerOutsideCodeFences(raw, PROJECT_PREFERENCES_BLOCK_END, afterStart);
  if (endIdx === -1) {
    return {
      hasBlock: false,
      items: [],
      manualContent: raw,
      prefix: raw,
      suffix: '',
      blockStartIndex: -1,
      blockEndIndex: -1,
    };
  }
  const prefix = raw.slice(0, startIdx);
  const suffix = raw.slice(endIdx + PROJECT_PREFERENCES_BLOCK_END.length);
  const body = raw.slice(afterStart, endIdx);
  return {
    hasBlock: true,
    items: parseBlockItems(body),
    manualContent: joinOutsideContent(prefix, suffix),
    prefix,
    suffix,
    blockStartIndex: startIdx,
    blockEndIndex: endIdx + PROJECT_PREFERENCES_BLOCK_END.length,
  };
}

export function isPreferenceCoveredByText(candidate: string, existingText: string): boolean {
  const candidateNorm = normalizePreferenceTextForCompare(candidate);
  if (!candidateNorm || !existingText.trim()) return false;
  const lines = existingText.replace(/\r\n?/g, '\n').split('\n');
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;
    if (trimmed.startsWith('<!--') && trimmed.endsWith('-->')) continue;
    const lineNorm = normalizePreferenceTextForCompare(trimmed);
    if (lineNorm && lineNorm === candidateNorm) return true;
  }
  return false;
}

export function mergePreferenceIntoList(
  existingItems: readonly string[],
  incomingText: string,
  options?: { manualContent?: string },
): PreferenceMergeResult {
  const incoming = normalizePreferenceItemText(incomingText);
  if (!incoming) {
    return { items: [...existingItems], action: 'unchanged', deduplicated: true };
  }
  if (options?.manualContent && isPreferenceCoveredByText(incoming, options.manualContent)) {
    return { items: [...existingItems], action: 'covered_by_identity', deduplicated: true };
  }

  const nextItems = existingItems.map(normalizePreferenceItemText).filter(Boolean);
  const incomingNorm = normalizePreferenceTextForCompare(incoming);

  const exactIdx = nextItems.findIndex((item) => normalizePreferenceTextForCompare(item) === incomingNorm);
  if (exactIdx !== -1) {
    if (nextItems[exactIdx] === incoming) {
      return { items: nextItems, action: 'unchanged', deduplicated: true };
    }
    const replacedText = nextItems[exactIdx];
    nextItems[exactIdx] = incoming;
    return { items: nextItems, action: 'updated', deduplicated: true, replacedText };
  }

  const incomingTopic = extractPreferenceTopicKey(incoming);
  if (incomingTopic) {
    const topicIdx = nextItems.findIndex((item) => extractPreferenceTopicKey(item) === incomingTopic);
    if (topicIdx !== -1) {
      const replacedText = nextItems[topicIdx];
      nextItems[topicIdx] = incoming;
      return { items: nextItems, action: 'merged', deduplicated: true, replacedText };
    }
  }

  const simIdx = nextItems.findIndex((item) => isTokenizedCharSimMatch(normalizePreferenceTextForCompare(item), incomingNorm));
  if (simIdx !== -1) {
    const replacedText = nextItems[simIdx];
    nextItems[simIdx] = incoming;
    return { items: nextItems, action: 'merged', deduplicated: true, replacedText };
  }

  nextItems.push(incoming);
  return { items: nextItems, action: 'added', deduplicated: false };
}

export function consolidatePreferenceList(
  rawItems: readonly string[],
  options?: { manualContent?: string },
): string[] {
  let items: string[] = [];
  for (const raw of rawItems) {
    items = mergePreferenceIntoList(items, raw, options).items;
  }
  return items;
}

export function upsertProjectPreferencesBlock(
  existingIdentityContent: string | null | undefined,
  items: readonly string[],
  options?: { maxBlockChars?: number; maxTotalChars?: number },
): UpsertProjectPreferencesBlockResult {
  const existing = typeof existingIdentityContent === 'string' ? existingIdentityContent : '';
  const parsed = extractProjectPreferencesBlock(existing);
  const cleaned = items.map(normalizePreferenceItemText).filter(Boolean);

  if (cleaned.length === 0) {
    if (!parsed.hasBlock) {
      return { content: existing, changed: false, keptItems: [], droppedCount: 0, skippedBudget: false };
    }
    const nextContent = parsed.manualContent;
    return {
      content: nextContent,
      changed: nextContent !== existing,
      keptItems: [],
      droppedCount: 0,
      skippedBudget: false,
    };
  }

  const maxTotalChars = options?.maxTotalChars ?? SESSION_IDENTITY_PROJECT_MAX_CHARS;
  const maxBlockChars = Math.min(options?.maxBlockChars ?? PROJECT_PREFERENCES_BLOCK_MAX_CHARS, maxTotalChars);

  const splice = (block: string): string => {
    if (parsed.hasBlock) {
      return `${parsed.prefix}${block}${parsed.suffix}`;
    }
    if (!existing.trim()) return block;
    const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    return `${existing}${sep}${block}`;
  };

  let kept = [...cleaned];
  let droppedCount = 0;
  let block = renderBlock(kept);
  let nextContent = splice(block);

  while (kept.length > 0 && (block.length > maxBlockChars || nextContent.length > maxTotalChars)) {
    kept = kept.slice(1);
    droppedCount += 1;
    if (kept.length === 0) {
      return {
        content: existing,
        changed: false,
        keptItems: [],
        droppedCount,
        skippedBudget: true,
      };
    }
    block = renderBlock(kept);
    nextContent = splice(block);
  }

  return {
    content: nextContent,
    changed: nextContent !== existing,
    keptItems: kept,
    droppedCount,
    skippedBudget: false,
  };
}

export function updatePreferenceInList(
  existingItems: readonly string[],
  matchPredicate: (item: string, index: number) => boolean,
  nextText: string,
): { items: string[]; updated: boolean; replacedText?: string } {
  const normalizedNext = normalizePreferenceItemText(nextText);
  if (!normalizedNext) return { items: [...existingItems], updated: false };
  const idx = existingItems.findIndex(matchPredicate);
  if (idx === -1) return { items: [...existingItems], updated: false };
  const replacedText = existingItems[idx];
  const nextItems = [...existingItems];
  nextItems[idx] = normalizedNext;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (let i = nextItems.length - 1; i >= 0; i--) {
    const key = normalizePreferenceTextForCompare(nextItems[i]!);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.unshift(nextItems[i]!);
  }
  return { items: deduped, updated: true, replacedText };
}

export function removePreferenceFromList(
  existingItems: readonly string[],
  matchPredicate: (item: string, index: number) => boolean,
): { items: string[]; removed: boolean; removedText?: string } {
  const idx = existingItems.findIndex(matchPredicate);
  if (idx === -1) return { items: [...existingItems], removed: false };
  const removedText = existingItems[idx];
  const nextItems = existingItems.filter((_item, i) => i !== idx);
  return { items: nextItems, removed: true, removedText };
}

export function filterPreferencesAlreadyInIdentity(
  records: readonly PreferenceProviderContextRecord[],
  projectIdentityContent: string | null | undefined,
): PreferenceProviderContextRecord[] {
  if (!projectIdentityContent || !projectIdentityContent.trim()) return [...records];
  const parsed = extractProjectPreferencesBlock(projectIdentityContent);
  const blockKeys = new Set(parsed.items.map(normalizePreferenceTextForCompare).filter(Boolean));
  return records.filter((record) => {
    const norm = normalizePreferenceTextForCompare(record.text);
    if (!norm) return false;
    if (blockKeys.has(norm)) return false;
    if (isPreferenceCoveredByText(record.text, parsed.manualContent)) return false;
    return true;
  });
}
