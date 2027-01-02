import {
  IMCODES_COLLAB_TOPOLOGY_END,
  IMCODES_COLLAB_TOPOLOGY_START,
  SESSION_IDENTITY_SCOPES,
  normalizeSessionIdentityContent,
  sessionIdentityContentLength,
  sessionIdentityMaxChars,
  type SessionIdentityScope,
} from './session-identity.js';
import {
  PROJECT_PREFERENCES_BLOCK_END,
  PROJECT_PREFERENCES_BLOCK_START,
} from './preference-identity-sync.js';

/**
 * Anti-replacement guard, lossless `addRules` merge, and managed-block
 * integrity verification for `user` and `project` Agent identity profiles.
 */

export const SESSION_IDENTITY_GUARD_ERROR = Object.freeze({
  DESTRUCTIVE_REPLACEMENT_BLOCKED: 'destructive_replacement_blocked',
  CLEAR_FORBIDDEN_FOR_MCP: 'clear_forbidden_for_mcp',
  CLEAR_CONFIRMATION_REQUIRED: 'clear_confirmation_required',
  REFLECTION_REQUIRED: 'reflection_required',
  BASE_HASH_REQUIRED: 'base_hash_required',
  MANAGED_BLOCK_REMOVED: 'managed_block_removed',
  CLOUD_SYNC_UNAVAILABLE: 'cloud_sync_unavailable',
  ADD_RULES_INVALID: 'add_rules_invalid',
  CONTENT_TOO_LARGE: 'identity_content_too_large',
  REVISION_CONFLICT: 'revision_conflict',
  CHANGE_SUMMARY_REQUIRED: 'change_summary_required',
} as const);

export interface SessionIdentityReflectionInput {
  changeReason?: string;
  keptSummary?: string;
  removedSummary?: string;
}

export interface SessionIdentityClearReviewInput {
  clearReason?: string;
  previousContentReview?: string;
}

const FILLER_PHRASES: ReadonlySet<string> = new Set([
  'update', 'updated', 'edit', 'edited', 'modify', 'modified', 'change', 'changed',
  'fix', 'fixed', 'cleanup', 'clean', 'tidy', 'sync', 'rewrite', 'replace', 'overwrite',
  'compress', 'compact', 'clear', 'cleared', 'delete', 'deleted', 'remove', 'removed',
  'reset', 'wipe', 'empty', 'test', 'ok', 'yes', 'na', 'n/a', 'tbd', 'todo', 'misc',
  'other', 'same', 'default', 'auto', 'done', 'good', 'fine', 'idk', 'unknown',
  '修改', '更新', '改动', '变更', '调整', '整理', '优化', '精简', '压缩', '重写', '替换', '覆盖',
  '清空', '删除', '清除', '重置', '测试', '好', '行', '默认', '自动', '其他', '略', '无所谓',
]);

const NONE_ALLOWED_VALUES: ReadonlySet<string> = new Set([
  'none', 'nothing', 'no', 'n/a', '无', '没有', '未删', '未删除', '无删除',
]);

function isSubstantiveReflectionText(value: string | undefined, opts: { allowNone?: boolean; minUnits?: number } = {}): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.replace(/\s+/gu, ' ').trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (opts.allowNone && NONE_ALLOWED_VALUES.has(lower)) return true;
  if (FILLER_PHRASES.has(lower)) return false;
  // Strip punctuation/symbols to measure meaningful content length (CJK counts 2 per char for parity).
  const stripped = lower.replace(/[\p{P}\p{S}\s]+/gu, '');
  if (!stripped || FILLER_PHRASES.has(stripped)) return false;
  let weight = 0;
  for (const ch of stripped) {
    weight += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch) ? 2 : 1;
  }
  return weight >= (opts.minUnits ?? 8);
}

/**
 * Validate mandatory self-check reflection fields for non-lossless or compress-mode
 * MCP updates to `user`, `project`, and `session` identities.
 */
export function validateSessionIdentityReflection(
  input: SessionIdentityReflectionInput,
): { ok: true; formattedSummary: string } | { ok: false; code: SessionIdentityGuardErrorCode; message: string } {
  const missing: string[] = [];
  if (!isSubstantiveReflectionText(input.changeReason)) {
    missing.push('changeReason (why this change is needed; no filler words like "update"/"修改")');
  }
  if (!isSubstantiveReflectionText(input.keptSummary)) {
    missing.push('keptSummary (what existing rules were kept, merged, or condensed)');
  }
  if (!isSubstantiveReflectionText(input.removedSummary, { allowNone: true })) {
    missing.push('removedSummary (what was removed and why it is safe, or "none" if nothing was dropped)');
  }
  if (missing.length > 0) {
    return {
      ok: false,
      code: SESSION_IDENTITY_GUARD_ERROR.REFLECTION_REQUIRED,
      message: `Non-lossless identity update requires substantive self-check fields: ${missing.join('; ')}. Review the existing rules, include these fields, and retry (or use addRules for lossless additions with zero extra fields).`,
    };
  }
  const formatted = [
    `Reason: ${input.changeReason!.trim()}`,
    `Kept: ${input.keptSummary!.trim()}`,
    `Removed: ${input.removedSummary!.trim()}`,
  ].join(' | ').slice(0, SESSION_IDENTITY_CHANGE_SUMMARY_MAX_CHARS);
  return { ok: true, formattedSummary: formatted };
}

/**
 * Validate mandatory confirmation & review fields for MCP `session_identity_clear`
 * on non-empty `user`, synced `project`, and `session` profiles.
 */
export function validateSessionIdentityClearReview(
  input: SessionIdentityClearReviewInput,
): { ok: true; formattedSummary: string } | { ok: false; code: SessionIdentityGuardErrorCode; message: string } {
  const missing: string[] = [];
  if (!isSubstantiveReflectionText(input.clearReason)) {
    missing.push('clearReason (why clearing is necessary instead of condensing; no filler like "clear"/"清空")');
  }
  if (!isSubstantiveReflectionText(input.previousContentReview)) {
    missing.push('previousContentReview (key points of the existing identity about to be cleared)');
  }
  if (missing.length > 0) {
    return {
      ok: false,
      code: SESSION_IDENTITY_GUARD_ERROR.CLEAR_CONFIRMATION_REQUIRED,
      message: `Clearing a non-empty identity via MCP requires exact expectedContentHash plus substantive review fields: ${missing.join('; ')}. Full prior content is snapshotted to 15-version history for rollback.`,
    };
  }
  const formatted = [
    `Clear reason: ${input.clearReason!.trim()}`,
    `Reviewed: ${input.previousContentReview!.trim()}`,
  ].join(' | ').slice(0, SESSION_IDENTITY_CHANGE_SUMMARY_MAX_CHARS);
  return { ok: true, formattedSummary: formatted };
}

export type SessionIdentityGuardErrorCode =
  typeof SESSION_IDENTITY_GUARD_ERROR[keyof typeof SESSION_IDENTITY_GUARD_ERROR];

export const SESSION_IDENTITY_SET_MODES = Object.freeze({
  MERGE: 'merge',
  COMPRESS: 'compress',
} as const);

export type SessionIdentitySetMode =
  typeof SESSION_IDENTITY_SET_MODES[keyof typeof SESSION_IDENTITY_SET_MODES];

export const SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS = Object.freeze({
  COLLAB_TOPOLOGY: 'collab_topology',
  PROJECT_PREFERENCES: 'project_preferences',
} as const);

export type SessionIdentityInternalManagedBlock =
  typeof SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS[keyof typeof SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS];

export const SESSION_IDENTITY_HISTORY_MAX_ENTRIES = 15;
export const SESSION_IDENTITY_ADD_RULES_MAX_ITEMS = 50;
export const SESSION_IDENTITY_CHANGE_SUMMARY_MAX_CHARS = 500;

/**
 * Scopes protected by the anti-replacement guard, MCP clear restriction,
 * `baseContentHash` requirement, and 15-version history. Only `pair` stays
 * exempt as a scratchpad whiteboard.
 */
export function isGuardedIdentityScope(scope: SessionIdentityScope): boolean {
  return (
    scope === SESSION_IDENTITY_SCOPES.USER
    || scope === SESSION_IDENTITY_SCOPES.PROJECT
    || scope === SESSION_IDENTITY_SCOPES.SESSION
  );
}

export const SESSION_IDENTITY_GUARD_THRESHOLDS = Object.freeze({
  STRICT_TRUNCATION_RATIO: 0.85,
  MERGE_MIN_ANCHOR_RECALL: 0.5,
  COMPRESS_MIN_UNIT_COVERAGE: 0.7,
  COMPRESS_MIN_SECTION_COVERAGE: 0.7,
  COMPRESS_MIN_ANCHOR_RECALL: 0.35,
  COMPRESS_HIGH_COV_THRESHOLD: 0.85,
  COMPRESS_HIGH_COV_MIN_ANCHOR_RECALL: 0.3,
  COMPRESS_SHORT_3_MIN_UNIT_COVERAGE: 0.67,
  COMPRESS_SHORT_MIN_ANCHOR_RECALL: 0.5,
} as const);

const MANAGED_BLOCK_PAIRS: Readonly<Record<SessionIdentityInternalManagedBlock, { start: string; end: string }>> = Object.freeze({
  [SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.COLLAB_TOPOLOGY]: {
    start: IMCODES_COLLAB_TOPOLOGY_START,
    end: IMCODES_COLLAB_TOPOLOGY_END,
  },
  [SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.PROJECT_PREFERENCES]: {
    start: PROJECT_PREFERENCES_BLOCK_START,
    end: PROJECT_PREFERENCES_BLOCK_END,
  },
});

const FORGED_MARKER_PATTERNS: readonly RegExp[] = [
  /<!--\s*IMCODES_/iu,
  /<\s*\/?\s*imcodes-protected-cloud-doc\b/iu,
];

const BOILERPLATE_STOPWORDS: ReadonlySet<string> = new Set([
  // Common Chinese rule boilerplate tokens.
  '禁止', '严禁', '必须', '不要', '不得', '不能', '应该', '应当', '需要', '允许',
  '统一', '默认', '自动', '规则', '要求', '注意', '始终', '一直', '以及', '或者',
  '并且', '但是', '如果', '否则', '可以', '相关', '所有', '任何', '每次', '当前',
  '使用', '采用', '保持', '确保', '避免', '进行', '处理', '支持', '时候', '情况',
  '问题', '操作', '内容', '方式', '执行', '开始', '结束', '继续', '直接', '先查',
  // Common English rule boilerplate tokens.
  'must', 'never', 'always', 'should', 'avoid', 'do', 'not', 'dont', 'rule', 'rules',
  'please', 'all', 'any', 'and', 'or', 'the', 'is', 'are', 'be', 'to', 'of', 'in',
  'on', 'for', 'with', 'by', 'at', 'from', 'as', 'if', 'when', 'then', 'that', 'this',
  'it', 'use', 'keep', 'ensure', 'only', 'no', 'yes', 'default', 'auto', 'automatically',
  'require', 'required', 'forbidden', 'prohibited', 'allow', 'allowed', 'cannot', 'shall',
  'will', 'would', 'could', 'may', 'might', 'via', 'per', 'etc', 'also', 'before', 'after',
  'chapter', 'section', 'part', 'topic', 'item', 'note', 'notes', 'policy', 'policies',
  'guideline', 'guidelines', 'detail', 'details', 'overview', 'summary',
]);

const UNICODE_WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}_./:-]*/gu;
const CJK_SCRIPT_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const HEADING_LINE_RE = /^#{1,6}\s+\S/u;
const LIST_ITEM_RE = /^\s*(?:[-*+•]|\d+[.)])\s+/u;
const SECONDARY_SENTENCE_SPLIT_RE = /[；;。]+/u;
const LONG_SINGLE_LINE_CHARS = 60;
const MAX_MISSING_PREVIEWS = 5;
const MISSING_PREVIEW_MAX_CHARS = 30;

function normalizeLineEndings(value: string): string {
  return value.normalize('NFC').replace(/\r\n?/gu, '\n');
}

function findCompleteManagedBlockSpan(
  text: string,
  startMarker: string,
  endMarker: string,
): { start: number; end: number; raw: string } | null {
  const lines = text.split('\n');
  let offset = 0;
  let openStart = -1;
  for (const line of lines) {
    const lineStart = offset;
    const lineEnd = lineStart + line.length;
    const trimmed = line.trim();
    if (trimmed === startMarker) {
      openStart = lineStart;
    } else if (trimmed === endMarker && openStart >= 0) {
      return { start: openStart, end: lineEnd, raw: text.slice(openStart, lineEnd) };
    }
    offset = lineEnd + 1;
  }
  return null;
}

export function stripSessionIdentityManagedBlock(
  text: string,
  kind: SessionIdentityInternalManagedBlock,
): string {
  const { start, end } = MANAGED_BLOCK_PAIRS[kind];
  let current = normalizeLineEndings(text);
  while (true) {
    const span = findCompleteManagedBlockSpan(current, start, end);
    if (!span) break;
    const before = current.slice(0, span.start).replace(/\s+$/u, '');
    const after = current.slice(span.end).replace(/^\s+/u, '');
    current = before && after ? `${before}\n\n${after}` : `${before}${after}`;
  }
  return current.trim();
}

export function isSessionIdentityOnlyManagedBlock(
  text: string,
  kind: SessionIdentityInternalManagedBlock,
): boolean {
  return stripSessionIdentityManagedBlock(text, kind).length === 0;
}

function stripManagedBlock(
  text: string,
  kind: SessionIdentityInternalManagedBlock,
): string {
  return stripSessionIdentityManagedBlock(text, kind);
}

function stripAllManagedBlocks(text: string): string {
  const afterTopology = stripManagedBlock(text, SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.COLLAB_TOPOLOGY);
  return stripManagedBlock(afterTopology, SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.PROJECT_PREFERENCES);
}

function extractTrailingManagedBlocksSplit(text: string): { body: string; trailingBlocks: string } {
  const normalized = normalizeLineEndings(text);
  const spans: Array<{ start: number; end: number }> = [];
  for (const pair of Object.values(MANAGED_BLOCK_PAIRS)) {
    const span = findCompleteManagedBlockSpan(normalized, pair.start, pair.end);
    if (span) spans.push({ start: span.start, end: span.end });
  }
  if (spans.length === 0) {
    return { body: normalized.trim(), trailingBlocks: '' };
  }
  spans.sort((a, b) => a.start - b.start);
  const firstStart = spans[0]!.start;
  const afterLast = normalized.slice(spans[spans.length - 1]!.end).trim();
  // Only treat blocks as trailing when no non-managed user text follows them.
  if (afterLast.length > 0) {
    return { body: normalized.trim(), trailingBlocks: '' };
  }
  const body = normalized.slice(0, firstStart).replace(/\s+$/u, '');
  const trailingBlocks = normalized.slice(firstStart).trim();
  return { body, trailingBlocks };
}

function containsForgedMarker(text: string): boolean {
  return FORGED_MARKER_PATTERNS.some((re) => re.test(text));
}

function normalizeRuleLine(value: string): string {
  return normalizeSessionIdentityContent(value).replace(/\r\n?/gu, '\n');
}

export type ApplyAddRulesResult =
  | {
      ok: true;
      changed: boolean;
      content: string;
      addedCount: number;
      skippedCount: number;
    }
  | {
      ok: false;
      code: SessionIdentityGuardErrorCode;
      message: string;
    };

/**
 * Deterministically and losslessly append unique rules before trailing managed
 * blocks without evicting any existing rule or exceeding the scope budget.
 */
export function applySessionIdentityAddRules(
  existingContent: string | null | undefined,
  rules: unknown,
  scope: SessionIdentityScope,
): ApplyAddRulesResult {
  if (!Array.isArray(rules) || rules.length === 0) {
    return {
      ok: false,
      code: SESSION_IDENTITY_GUARD_ERROR.ADD_RULES_INVALID,
      message: 'addRules must be a non-empty array of strings.',
    };
  }
  if (rules.length > SESSION_IDENTITY_ADD_RULES_MAX_ITEMS) {
    return {
      ok: false,
      code: SESSION_IDENTITY_GUARD_ERROR.ADD_RULES_INVALID,
      message: `addRules accepts at most ${SESSION_IDENTITY_ADD_RULES_MAX_ITEMS} items per call.`,
    };
  }

  const existingOrig = typeof existingContent === 'string' ? existingContent.normalize('NFC') : '';
  const existingRaw = normalizeLineEndings(existingOrig);
  const eol = existingOrig.includes('\r\n') ? '\r\n' : '\n';
  const existingLines = new Set(
    existingRaw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.normalize('NFC')),
  );

  const normalizedIncoming: string[] = [];
  let skippedCount = 0;
  for (const rawRule of rules) {
    if (typeof rawRule !== 'string') {
      return {
        ok: false,
        code: SESSION_IDENTITY_GUARD_ERROR.ADD_RULES_INVALID,
        message: 'Every entry in addRules must be a string.',
      };
    }
    if (rawRule.includes('\0')) {
      return {
        ok: false,
        code: SESSION_IDENTITY_GUARD_ERROR.ADD_RULES_INVALID,
        message: 'addRules entries must not contain null bytes.',
      };
    }
    const clean = normalizeRuleLine(rawRule);
    if (!clean) {
      return {
        ok: false,
        code: SESSION_IDENTITY_GUARD_ERROR.ADD_RULES_INVALID,
        message: 'addRules entries must not be empty or whitespace-only.',
      };
    }
    if (containsForgedMarker(clean)) {
      return {
        ok: false,
        code: SESSION_IDENTITY_GUARD_ERROR.ADD_RULES_INVALID,
        message: 'addRules entries must not contain reserved IM.codes managed-block or protected-doc markers.',
      };
    }
    const dedupKey = clean.normalize('NFC');
    // For multi-line rules, compare against full existing text too; for single lines, match trimmed lines.
    const alreadyExists = clean.includes('\n')
      ? existingRaw.includes(dedupKey)
      : existingLines.has(dedupKey);
    if (alreadyExists) {
      skippedCount += 1;
      continue;
    }
    existingLines.add(dedupKey);
    normalizedIncoming.push(clean);
  }

  if (normalizedIncoming.length === 0) {
    return {
      ok: true,
      changed: false,
      content: normalizeSessionIdentityContent(existingOrig),
      addedCount: 0,
      skippedCount,
    };
  }

  // Locate trailing managed-block split in the normalized view, then map back to the
  // original text so existing line endings (e.g. CRLF) remain intact verbatim.
  const { body: normBody, trailingBlocks: normTrailing } = extractTrailingManagedBlocksSplit(existingRaw);
  const appended = normalizedIncoming.map((rule) => rule.replace(/\n/gu, eol)).join(eol);
  let nextContent: string;
  if (!normTrailing) {
    const origBody = existingOrig.replace(/\s+$/u, '');
    nextContent = normalizeSessionIdentityContent(origBody ? `${origBody}${eol}${appended}` : appended);
  } else {
    const firstMarkerStart = existingOrig.indexOf(
      normTrailing.split('\n')[0]!,
    );
    if (firstMarkerStart >= 0) {
      const origBody = existingOrig.slice(0, firstMarkerStart).replace(/\s+$/u, '');
      const origTrailing = existingOrig.slice(firstMarkerStart).trim();
      const nextBody = origBody ? `${origBody}${eol}${appended}` : appended;
      nextContent = normalizeSessionIdentityContent(`${nextBody}${eol}${eol}${origTrailing}`);
    } else {
      const nextBody = normBody ? `${normBody}${eol}${appended}` : appended;
      nextContent = normalizeSessionIdentityContent(`${nextBody}${eol}${eol}${normTrailing}`);
    }
  }

  const limit = sessionIdentityMaxChars(scope);
  if (sessionIdentityContentLength(nextContent) > limit) {
    return {
      ok: false,
      code: SESSION_IDENTITY_GUARD_ERROR.CONTENT_TOO_LARGE,
      message: `Adding ${normalizedIncoming.length} rule(s) would exceed the ${limit.toLocaleString('en-US')}-code-point limit for ${scope} identity. No existing rules were evicted.`,
    };
  }

  return {
    ok: true,
    changed: true,
    content: nextContent,
    addedCount: normalizedIncoming.length,
    skippedCount,
  };
}

/** Extract substantive (non-boilerplate) Unicode word, CJK 2-gram, and identifier anchors. */
function extractSubstantiveAnchors(text: string): Set<string> {
  const anchors = new Set<string>();
  const normalized = text.normalize('NFC').toLowerCase();

  for (const match of normalized.matchAll(UNICODE_WORD_RE)) {
    const token = match[0];
    if (!token) continue;
    // Split mixed CJK sequences into 2-grams while retaining short pure Latin/digit identifiers.
    let hasCjk = false;
    for (const ch of token) {
      if (CJK_SCRIPT_CHAR_RE.test(ch)) {
        hasCjk = true;
        break;
      }
    }
    if (!hasCjk) {
      if (BOILERPLATE_STOPWORDS.has(token)) continue;
      if (token.length >= 2 || /\d/u.test(token)) {
        anchors.add(token);
      }
      continue;
    }

    // Extract contiguous non-CJK subtokens (e.g. "API", "24x7", "v2") alongside CJK bigrams.
    const chars = Array.from(token);
    let nonCjkRun = '';
    const flushRun = () => {
      if (nonCjkRun && !BOILERPLATE_STOPWORDS.has(nonCjkRun) && (nonCjkRun.length >= 2 || /\d/u.test(nonCjkRun))) {
        anchors.add(nonCjkRun);
      }
      nonCjkRun = '';
    };
    const cjkChars: string[] = [];
    for (const ch of chars) {
      if (CJK_SCRIPT_CHAR_RE.test(ch)) {
        flushRun();
        cjkChars.push(ch);
      } else {
        if (cjkChars.length > 0) {
          addCjkBigrams(cjkChars, anchors);
          cjkChars.length = 0;
        }
        nonCjkRun += ch;
      }
    }
    flushRun();
    if (cjkChars.length > 0) {
      addCjkBigrams(cjkChars, anchors);
    }
  }

  return anchors;
}

function addCjkBigrams(chars: string[], target: Set<string>): void {
  if (chars.length === 1) {
    const single = chars[0]!;
    if (!BOILERPLATE_STOPWORDS.has(single)) target.add(single);
    return;
  }
  for (let i = 0; i < chars.length - 1; i += 1) {
    const bigram = chars[i]! + chars[i + 1]!;
    if (BOILERPLATE_STOPWORDS.has(bigram)) continue;
    target.add(bigram);
  }
}

interface DecomposedSection {
  title: string;
  text: string;
  anchors: Set<string>;
}

function decomposeHeadingSections(strippedText: string): DecomposedSection[] {
  const lines = strippedText.split('\n');
  const sections: DecomposedSection[] = [];
  let currentTitle = '';
  let currentLines: string[] = [];
  let sawHeading = false;

  const flush = () => {
    const text = currentLines.join('\n').trim();
    if (!text) return;
    sections.push({
      title: currentTitle || text.slice(0, MISSING_PREVIEW_MAX_CHARS),
      text,
      anchors: extractSubstantiveAnchors(text),
    });
  };

  for (const line of lines) {
    if (HEADING_LINE_RE.test(line)) {
      sawHeading = true;
      flush();
      currentTitle = line.replace(/^#+\s*/u, '').trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  flush();
  return sawHeading ? sections : [];
}

function decomposeAtomicUnits(strippedText: string): string[] {
  const rawLines = strippedText.split('\n');
  const units: string[] = [];
  const seen = new Set<string>();

  const pushUnit = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    units.push(trimmed);
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!.trim();
    if (!line) continue;
    // Bind a Markdown heading together with its immediate non-heading lead line when present.
    if (HEADING_LINE_RE.test(line)) {
      const nextLine = i + 1 < rawLines.length ? rawLines[i + 1]!.trim() : '';
      if (nextLine && !HEADING_LINE_RE.test(nextLine) && !LIST_ITEM_RE.test(nextLine)) {
        pushUnit(`${line}\n${nextLine}`);
        i += 1;
        continue;
      }
      pushUnit(line);
      continue;
    }
    if (line.length > LONG_SINGLE_LINE_CHARS && SECONDARY_SENTENCE_SPLIT_RE.test(line)) {
      const clauses = line.split(SECONDARY_SENTENCE_SPLIT_RE).map((c) => c.trim()).filter(Boolean);
      if (clauses.length >= 2) {
        for (const clause of clauses) pushUnit(clause);
        continue;
      }
    }
    pushUnit(line);
  }
  return units;
}

function previewText(value: string): string {
  const singleLine = value.replace(/\s+/gu, ' ').trim();
  const codePoints = Array.from(singleLine);
  if (codePoints.length <= MISSING_PREVIEW_MAX_CHARS) return singleLine;
  return `${codePoints.slice(0, MISSING_PREVIEW_MAX_CHARS).join('')}…`;
}

function matchesUnitByAnchors(unitText: string, nextStripped: string, nextAnchors: Set<string>): boolean {
  if (nextStripped.includes(unitText)) return true;
  const unitAnchors = extractSubstantiveAnchors(unitText);
  if (unitAnchors.size === 0) {
    return nextStripped.includes(unitText);
  }
  let hits = 0;
  for (const anchor of unitAnchors) {
    if (nextAnchors.has(anchor)) hits += 1;
  }
  if (unitAnchors.size === 1) return hits === 1;
  if (unitAnchors.size === 2) return hits === 2;
  if (unitAnchors.size === 3) return hits >= 2;
  return hits >= 2 && hits / unitAnchors.size >= 0.3;
}

export interface SessionIdentityGuardOptions {
  source?: 'web' | 'mcp';
  mode?: SessionIdentitySetMode;
  changeSummary?: string;
  changeReason?: string;
  keptSummary?: string;
  removedSummary?: string;
  requireReflection?: boolean;
  currentContentHash?: string | null;
  internalManagedBlock?: SessionIdentityInternalManagedBlock;
}

export interface SessionIdentityGuardMetrics {
  unitCount: number;
  sectionCount: number;
  unitCoverage: number;
  sectionCoverage: number;
  anchorRecall: number;
  isLosslessAddOrExactDedup: boolean;
  isStrictTruncation: boolean;
}

export type SessionIdentityGuardResult =
  | {
      ok: true;
      metrics: SessionIdentityGuardMetrics;
      formattedChangeSummary?: string;
    }
  | {
      ok: false;
      code: SessionIdentityGuardErrorCode;
      message: string;
      missingUnitPreviews: string[];
      metrics: SessionIdentityGuardMetrics;
    };

const EMPTY_METRICS: SessionIdentityGuardMetrics = Object.freeze({
  unitCount: 0,
  sectionCount: 0,
  unitCoverage: 1,
  sectionCoverage: 1,
  anchorRecall: 1,
  isLosslessAddOrExactDedup: true,
  isStrictTruncation: false,
});

function formatRetryGuidance(args: {
  reason: string;
  mode: SessionIdentitySetMode;
  missingPreviews: string[];
  currentContentHash?: string | null;
  metrics: SessionIdentityGuardMetrics;
}): string {
  const lines = [args.reason];
  if (args.missingPreviews.length > 0) {
    lines.push(`Missing existing items (${args.missingPreviews.length} shown): ${args.missingPreviews.map((p) => `"${p}"`).join(', ')}.`);
  }
  if (args.currentContentHash) {
    lines.push(`Current contentHash: ${args.currentContentHash}.`);
  }
  if (args.mode === SESSION_IDENTITY_SET_MODES.MERGE) {
    lines.push(
      'Merge back the missing existing rules (or use addRules for lossless additions), or retry with mode="compress" and a clear changeSummary (single-write loss must stay <= 30%).',
    );
  } else {
    lines.push(
      `Measured coverage: units=${(args.metrics.unitCoverage * 100).toFixed(0)}%, sections=${(args.metrics.sectionCoverage * 100).toFixed(0)}%, anchorRecall=${(args.metrics.anchorRecall * 100).toFixed(0)}%. Merge back the missing core rules and re-compress gently (keep single-write loss <= 30%, or condense incrementally across steps rather than replacing the profile).`,
    );
  }
  return lines.join(' ');
}

/**
 * Deterministic anti-replacement gate protecting `user` and `project` profiles
 * against accidental MCP overwrites, truncation, boilerplate false-matches,
 * chapter drops, and managed-block stripping.
 */
export function checkSessionIdentityGuard(
  existingContent: string | null | undefined,
  nextContent: string | null | undefined,
  scope: SessionIdentityScope,
  options: SessionIdentityGuardOptions = {},
): SessionIdentityGuardResult {
  const source = options.source ?? 'mcp';
  if (source !== 'mcp' || !isGuardedIdentityScope(scope)) {
    return { ok: true, metrics: EMPTY_METRICS };
  }

  const existingNorm = typeof existingContent === 'string' ? normalizeLineEndings(existingContent).trim() : '';
  if (!existingNorm) {
    return { ok: true, metrics: EMPTY_METRICS };
  }
  const nextNorm = typeof nextContent === 'string' ? normalizeLineEndings(nextContent).trim() : '';
  const mode: SessionIdentitySetMode = options.mode === SESSION_IDENTITY_SET_MODES.COMPRESS
    ? SESSION_IDENTITY_SET_MODES.COMPRESS
    : SESSION_IDENTITY_SET_MODES.MERGE;

  // Trusted internal managed-block writers may edit ONLY their single bounded block.
  if (options.internalManagedBlock) {
    const existingOutside = stripManagedBlock(existingNorm, options.internalManagedBlock);
    const nextOutside = stripManagedBlock(nextNorm, options.internalManagedBlock);
    if (existingOutside === nextOutside) {
      return { ok: true, metrics: EMPTY_METRICS };
    }
    return {
      ok: false,
      code: SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED,
      message: `Internal ${options.internalManagedBlock} writer attempted to modify content outside its managed block.`,
      missingUnitPreviews: [],
      metrics: { ...EMPTY_METRICS, unitCoverage: 0, sectionCoverage: 0, anchorRecall: 0, isLosslessAddOrExactDedup: false },
    };
  }

  // Regular MCP writes must preserve every existing complete managed block intact.
  for (const [kind, pair] of Object.entries(MANAGED_BLOCK_PAIRS)) {
    const existingBlock = findCompleteManagedBlockSpan(existingNorm, pair.start, pair.end);
    if (!existingBlock) continue;
    const nextBlock = findCompleteManagedBlockSpan(nextNorm, pair.start, pair.end);
    if (!nextBlock || nextBlock.raw.trim() !== existingBlock.raw.trim()) {
      const reason = `Managed block "${kind}" (${pair.start}..${pair.end}) must be preserved intact during MCP writes.`;
      return {
        ok: false,
        code: SESSION_IDENTITY_GUARD_ERROR.MANAGED_BLOCK_REMOVED,
        message: formatRetryGuidance({
          reason,
          mode,
          missingPreviews: [pair.start],
          currentContentHash: options.currentContentHash,
          metrics: EMPTY_METRICS,
        }),
        missingUnitPreviews: [pair.start],
        metrics: { ...EMPTY_METRICS, isLosslessAddOrExactDedup: false },
      };
    }
  }

  const existingStripped = stripAllManagedBlocks(existingNorm);
  if (!existingStripped) {
    return { ok: true, metrics: EMPTY_METRICS };
  }
  const nextStripped = stripAllManagedBlocks(nextNorm);

  const units = decomposeAtomicUnits(existingStripped);
  const sections = decomposeHeadingSections(existingStripped);
  const existingAnchors = extractSubstantiveAnchors(existingStripped);
  const nextAnchors = extractSubstantiveAnchors(nextStripped);

  const isStrictTruncation = Boolean(
    nextStripped.length < existingStripped.length * SESSION_IDENTITY_GUARD_THRESHOLDS.STRICT_TRUNCATION_RATIO
    && (existingStripped.startsWith(nextStripped) || existingStripped.endsWith(nextStripped)),
  );

  const nextUnitsSet = new Set(decomposeAtomicUnits(nextStripped));
  const nextLinesSet = new Set(
    nextStripped
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const verbatimMissingUnits: string[] = [];
  const semanticMissingUnits: string[] = [];
  for (const unit of units) {
    // Require exact standalone unit/line equality so modifying an existing rule
    // (or wrapping it with extra constraints inside the same unit) cannot bypass review.
    if (nextUnitsSet.has(unit) || nextLinesSet.has(unit)) continue;
    verbatimMissingUnits.push(unit);
    if (!matchesUnitByAnchors(unit, nextStripped, nextAnchors)) {
      semanticMissingUnits.push(unit);
    }
  }

  const isLosslessAddOrExactDedup = units.length > 0 && verbatimMissingUnits.length === 0;
  const unitCoverage = units.length === 0
    ? ((nextLinesSet.has(existingStripped.trim()) || nextStripped === existingStripped) ? 1 : 0)
    : (units.length - semanticMissingUnits.length) / units.length;

  const missingSections: string[] = [];
  if (sections.length >= 2) {
    for (const section of sections) {
      if (!matchesUnitByAnchors(section.title, nextStripped, nextAnchors)) {
        // Also allow matching via the section's body anchors when heading wording was condensed.
        if (section.anchors.size === 0) {
          if (!nextStripped.includes(section.text)) missingSections.push(section.title);
          continue;
        }
        let hits = 0;
        for (const anchor of section.anchors) {
          if (nextAnchors.has(anchor)) hits += 1;
        }
        const requiredHits = section.anchors.size === 1
          ? 1
          : Math.max(2, Math.ceil(section.anchors.size * 0.4));
        if (hits < requiredHits) missingSections.push(section.title);
      }
    }
  }
  const sectionCoverage = sections.length < 2
    ? 1
    : (sections.length - missingSections.length) / sections.length;

  let anchorRecall: number;
  if (existingAnchors.size === 0) {
    anchorRecall = isLosslessAddOrExactDedup ? 1 : 0;
  } else {
    let matchedAnchors = 0;
    for (const anchor of existingAnchors) {
      if (nextAnchors.has(anchor)) matchedAnchors += 1;
    }
    anchorRecall = matchedAnchors / existingAnchors.size;
  }

  const metrics: SessionIdentityGuardMetrics = {
    unitCount: units.length,
    sectionCount: sections.length,
    unitCoverage,
    sectionCoverage,
    anchorRecall,
    isLosslessAddOrExactDedup,
    isStrictTruncation,
  };

  // L1: lossless addition or exact deduplication always passes (unless explicit compress mode needs reflection).
  if (isLosslessAddOrExactDedup && mode !== SESSION_IDENTITY_SET_MODES.COMPRESS) {
    return { ok: true, metrics };
  }

  // Non-lossless or explicit compress writes require substantive self-check reflection fields
  // (changeReason + keptSummary + removedSummary; legacy changeSummary accepted as fallback only when reflection omitted? No — enforce when reflection fields are checked at MCP boundary & guard!).
  const hasReflectionFields = (
    options.requireReflection === true
    || options.changeReason !== undefined
    || options.keptSummary !== undefined
    || options.removedSummary !== undefined
  );
  const reflectionCheck = hasReflectionFields
    ? validateSessionIdentityReflection({
        changeReason: options.changeReason,
        keptSummary: options.keptSummary,
        removedSummary: options.removedSummary,
      })
    : null;
  if (reflectionCheck && !reflectionCheck.ok) {
    return {
      ok: false,
      code: reflectionCheck.code,
      message: reflectionCheck.message,
      missingUnitPreviews: [],
      metrics,
    };
  }
  const formattedChangeSummary = reflectionCheck?.ok
    ? reflectionCheck.formattedSummary
    : (typeof options.changeSummary === 'string' && options.changeSummary.trim()
      ? options.changeSummary.trim().slice(0, SESSION_IDENTITY_CHANGE_SUMMARY_MAX_CHARS)
      : undefined);
  if (isLosslessAddOrExactDedup && mode === SESSION_IDENTITY_SET_MODES.COMPRESS) {
    return { ok: true, metrics, ...(formattedChangeSummary ? { formattedChangeSummary } : {}) };
  }

  const missingPreviews = [
    ...missingSections.map((title) => previewText(`# ${title}`)),
    ...(semanticMissingUnits.length > 0 ? semanticMissingUnits : verbatimMissingUnits).map(previewText),
  ].filter((value, idx, arr) => arr.indexOf(value) === idx).slice(0, MAX_MISSING_PREVIEWS);

  if (isStrictTruncation) {
    return {
      ok: false,
      code: SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED,
      message: formatRetryGuidance({
        reason: 'Write looks like a truncated prefix or suffix of the existing identity profile.',
        mode,
        missingPreviews,
        currentContentHash: options.currentContentHash,
        metrics,
      }),
      missingUnitPreviews: missingPreviews,
      metrics,
    };
  }

  // L2: default merge mode forbids silently dropping any existing unit or section.
  if (mode === SESSION_IDENTITY_SET_MODES.MERGE) {
    if (
      unitCoverage === 1
      && sectionCoverage === 1
      && anchorRecall >= SESSION_IDENTITY_GUARD_THRESHOLDS.MERGE_MIN_ANCHOR_RECALL
    ) {
      return { ok: true, metrics, ...(formattedChangeSummary ? { formattedChangeSummary } : {}) };
    }
    return {
      ok: false,
      code: SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED,
      message: formatRetryGuidance({
        reason: `Blocked overwrite of ${scope} identity in merge mode because existing rules or sections would be dropped.`,
        mode,
        missingPreviews,
        currentContentHash: options.currentContentHash,
        metrics,
      }),
      missingUnitPreviews: missingPreviews,
      metrics,
    };
  }

  // L3: explicit compress mode requires a non-empty summary (or reflection) and caps single-write loss at <= 30%.
  const summary = formattedChangeSummary ?? '';
  if (!summary) {
    return {
      ok: false,
      code: SESSION_IDENTITY_GUARD_ERROR.CHANGE_SUMMARY_REQUIRED,
      message: formatRetryGuidance({
        reason: 'mode="compress" requires a non-empty changeSummary explaining what was merged or condensed.',
        mode,
        missingPreviews,
        currentContentHash: options.currentContentHash,
        metrics,
      }),
      missingUnitPreviews: missingPreviews,
      metrics,
    };
  }

  let passesCompress: boolean;
  if (units.length <= 2) {
    passesCompress = unitCoverage === 1
      && anchorRecall >= SESSION_IDENTITY_GUARD_THRESHOLDS.COMPRESS_SHORT_MIN_ANCHOR_RECALL;
  } else if (units.length === 3) {
    passesCompress = unitCoverage >= SESSION_IDENTITY_GUARD_THRESHOLDS.COMPRESS_SHORT_3_MIN_UNIT_COVERAGE
      && anchorRecall >= SESSION_IDENTITY_GUARD_THRESHOLDS.COMPRESS_SHORT_MIN_ANCHOR_RECALL;
  } else {
    const highCoverage = unitCoverage >= SESSION_IDENTITY_GUARD_THRESHOLDS.COMPRESS_HIGH_COV_THRESHOLD
      && sectionCoverage >= SESSION_IDENTITY_GUARD_THRESHOLDS.COMPRESS_HIGH_COV_THRESHOLD;
    const minAnchor = highCoverage
      ? SESSION_IDENTITY_GUARD_THRESHOLDS.COMPRESS_HIGH_COV_MIN_ANCHOR_RECALL
      : SESSION_IDENTITY_GUARD_THRESHOLDS.COMPRESS_MIN_ANCHOR_RECALL;
    passesCompress = unitCoverage >= SESSION_IDENTITY_GUARD_THRESHOLDS.COMPRESS_MIN_UNIT_COVERAGE
      && sectionCoverage >= SESSION_IDENTITY_GUARD_THRESHOLDS.COMPRESS_MIN_SECTION_COVERAGE
      && anchorRecall >= minAnchor;
  }

  if (passesCompress) {
    return { ok: true, metrics, ...(formattedChangeSummary ? { formattedChangeSummary } : {}) };
  }

  return {
    ok: false,
    code: SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED,
    message: formatRetryGuidance({
      reason: `Blocked aggressive compression of ${scope} identity (single-write loss exceeded 30% limit).`,
      mode,
      missingPreviews,
      currentContentHash: options.currentContentHash,
      metrics,
    }),
    missingUnitPreviews: missingPreviews,
    metrics,
  };
}
