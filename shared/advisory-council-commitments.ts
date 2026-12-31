/**
 * Pure detector and bounded state helpers for verbal deferred commitments made
 * by a main session (e.g., "later / once X finishes I'll do Y").
 *
 * Zero I/O, zero LLM calls, zero polling. Persisted inside the existing
 * `AdvisoryDriftWatchdogState` JSON blob so no DB migration is required.
 */

export const ADVISORY_COMMITMENT_DEFAULTS = Object.freeze({
  maxPendingCommitments: 3,
  maxCommitmentSnippetChars: 180,
  commitmentIdleDelayMs: 15 * 60 * 1000,
  commitmentTopicShiftTurns: 4,
  commitmentTtlMs: 24 * 60 * 60 * 1000,
} as const);

export interface AdvisoryPendingCommitment {
  id: string;
  snippet: string;
  capturedAt: number;
  eventSeq: number;
  turnsElapsed: number;
}

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g;
const BLOCKQUOTE_LINE_RE = /^\s*>.*$/gm;

const ZH_TIME_PROMISE_RE =
  /(?:过段时间|过一阵子?|过一?会儿?|一会儿?后|稍后|晚点|晚些时候|待会儿?|等会儿?|等会|回头|随后|后续|接下来|下次)\s*[^，,。！？；\n]{0,24}(?:我再|我就|我会|我们再|我们就|再去|就去|去|再|来|记得|继续|立刻|马上|补|修|合入|合并|推送|发|做|处理|检查|清理|更新|同步|部署|重跑|通知|告诉|确认|跟进|验收|写|改)/g;

const ZH_CONDITIONAL_PROMISE_RE =
  /(?:等|等到|待)\s*[^，,。！？；\n]{1,36}(?:之后|以后|完了?|完成|结束|跑完|绿了|好了|恢复|上线|解封|解除|通知|通过|就绪|发布|部署|重启|编译|构建)(?:后|之后|以后)?[，,\s]{0,2}[^，,。！？；\n]{0,20}(?:我再|我就|我会|我们再|我们就|记得|继续|立刻|马上|补|修|合入|合并|推送|发|做|处理|检查|清理|更新|同步|部署|重跑|通知|告诉|确认|跟进|验收|写|改)/g;

const ZH_REMINDER_PROMISE_RE =
  /(?:我|我们|这边)(?:得|要|会)?记得\s*(?:过一?会儿?|稍后|晚点|等[^，,。！？；\n]{1,30}|之后|以后)\s*[^。！？；\n]{1,40}/g;

const ZH_USER_DIRECTED_ONLY_RE =
  /(?:^|[，,\s])(?:你|您|请)(?:可以|先|再|稍后|过一?会儿?|晚点|记得|自行|直接)/;
const ZH_FIRST_PERSON_RE = /(?:我|我们|这边)/;
const ZH_PAST_REPORT_BEFORE_RE =
  /(?:刚才|之前|昨天|上次|以前|早先|早前|曾经|原本|本来)\s*(?:说过|提到过?|承诺过?|答应过?|计划过?|打算过?|以为|原定)/;
const ZH_NEW_PROMISE_PIVOT_RE = /(?:现在|不过|但是|这次|另外|顺便|接下来)/;
const ZH_COMPLETED_AFTER_RE =
  /^[^，,。！？；\n]{0,16}(?:[，,\s]{0,2}(?:已经|已|现已|现在已经|刚刚|刚才)[^，,。！？；\n]{0,12}(?:完成|搞定|处理完|修好|修复|合入|合并|推送|发完|部署|上线|跑完|执行完|做完|补上|补完|清理完|验证完|好了|结束|取消|不用|不需要)|[，,\s]{0,2}(?:已经|已)[^，,。！？；\n]{0,10}了)/;
const ZH_COMPLETED_ANY_RE =
  /(?:已经|已|现已|现在已经|刚刚|刚才)[^，,。！？；\n]{0,12}(?:完成|搞定|处理完|修好|修复|合入|合并|推送|发完|部署|上线|跑完|执行完|做完|补上|补完|清理完|验证完|好了|结束|取消|不用|不需要)|(?:已经|已)[^，,。！？；\n]{0,10}了/;

const EN_CONDITIONAL_PROMISE_RE =
  /\b(?:once|after|when|as soon as)\b[^.!?\n]{1,75}\b(?:finish(?:es|ed)?|complet(?:e|es|ed)|pass(?:es|ed)?|land(?:s|ed)?|merg(?:e|es|ed)|is ready|are ready|comes? back|recovers?|turns? green|succeeds?|builds?|deploys?|unfreez(?:e|es)|replies?|responds?|approves?)\b[^.!?\n]{0,30}\b(?:i'll|i will|we'll|we will|i'm going to|i am going to|we're going to|will follow up|will handle|will fix|will merge|will push|will check|will run|will clean|will update|will notify|will revisit|remember to|make sure to)\b/gi;

const EN_TIME_PROMISE_RE =
  /\b(?:later|in a bit|in a moment|shortly|afterward|afterwards|soon|next up|next)\b[^.!?\n]{0,30}\b(?:i'll|i will|we'll|we will|i'm going to|i am going to|we're going to)\s+(?:follow up|handle|fix|merge|push|check|run|clean|update|sync|deploy|rerun|re-run|notify|tell|verify|revisit|do|add|write|finish|close|review|apply|send|post|investigate)\b/gi;

const EN_TRAILING_DEFERRED_RE =
  /\b(?:i'll|i will|we'll|we will|i'm going to|i am going to|we're going to)\b[^.!?\n]{1,65}\b(?:later|in a bit|shortly|in a moment|once\s+[^.!?\n]+|after\s+[^.!?\n]+\s+(?:finishes|completes|passes|lands|is ready|recovers|succeeds))\b/gi;

const EN_SELF_REMINDER_RE =
  /\b(?:i|we)\s+(?:need to remember to|must remember to|should remember to|will remember to|will follow up on)\b[^.!?\n]{1,60}/gi;

const EN_PAST_REPORT_BEFORE_RE =
  /\b(?:yesterday|earlier|previously|before|last time)\b[^.!?\n]{0,20}\b(?:i|we)\s+(?:said|mentioned|promised|planned|thought)\b/i;
const EN_NEW_PROMISE_PIVOT_RE = /\b(?:now|but|however|this time|next|also)\b/i;
const EN_COMPLETED_AFTER_RE =
  /\b(?:already\s+(?:done|completed?|finished?|merged?|pushed?|deployed?|fixed?|handled?|shipped?|resolved?)|(?:it's|it is|that's|that is)\s+(?:now\s+)?(?:done|complete|completed|finished|merged|pushed|deployed)|no longer needed|cancell?ed)\b/i;

function truncateCharsSafe(value: string, maxChars: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (maxChars <= 0 || !collapsed) return '';
  const chars = [...collapsed];
  if (chars.length <= maxChars) return collapsed;
  if (maxChars === 1) return chars[0] ?? '';
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

function stripNonProseForCommitmentScan(text: string): string {
  return text
    .replace(FENCED_CODE_BLOCK_RE, ' ')
    .replace(BLOCKQUOTE_LINE_RE, ' ');
}

function normalizeForDedup(snippet: string): string {
  return snippet
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function isRetrospectiveOrCompletedMatch(
  clause: string,
  matchStart: number,
  matchEnd: number,
  lang: 'zh' | 'en',
): boolean {
  const before = clause.slice(0, matchStart);
  const after = clause.slice(matchEnd);
  if (lang === 'zh') {
    const pastMatch = ZH_PAST_REPORT_BEFORE_RE.exec(before);
    if (pastMatch) {
      const between = before.slice(pastMatch.index + pastMatch[0].length);
      if (!ZH_NEW_PROMISE_PIVOT_RE.test(between) && !ZH_COMPLETED_ANY_RE.test(between)) {
        return true;
      }
    }
    if (ZH_COMPLETED_AFTER_RE.test(after)) {
      return true;
    }
    return false;
  }
  const enPastMatch = EN_PAST_REPORT_BEFORE_RE.exec(before);
  if (enPastMatch) {
    const between = before.slice(enPastMatch.index + enPastMatch[0].length);
    if (!EN_NEW_PROMISE_PIVOT_RE.test(between) && !EN_COMPLETED_AFTER_RE.test(between)) {
      return true;
    }
  }
  return EN_COMPLETED_AFTER_RE.test(after);
}

function hasActivePatternMatch(
  clause: string,
  patterns: readonly RegExp[],
  lang: 'zh' | 'en',
): boolean {
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    for (const match of clause.matchAll(pattern)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (!isRetrospectiveOrCompletedMatch(clause, start, end, lang)) {
        return true;
      }
    }
  }
  return false;
}

function isChineseDeferredClause(clause: string): boolean {
  if (ZH_USER_DIRECTED_ONLY_RE.test(clause) && !ZH_FIRST_PERSON_RE.test(clause)) {
    return false;
  }
  return hasActivePatternMatch(
    clause,
    [ZH_CONDITIONAL_PROMISE_RE, ZH_TIME_PROMISE_RE, ZH_REMINDER_PROMISE_RE],
    'zh',
  );
}

function isEnglishDeferredClause(clause: string): boolean {
  return hasActivePatternMatch(
    clause,
    [EN_CONDITIONAL_PROMISE_RE, EN_TIME_PROMISE_RE, EN_TRAILING_DEFERRED_RE, EN_SELF_REMINDER_RE],
    'en',
  );
}

/**
 * Scan assistant prose for a verbal deferred follow-up commitment.
 * Ignores fenced code blocks and blockquoted lines; returns null when absent.
 */
export function extractDeferredCommitmentSnippet(
  text: string | null | undefined,
  maxChars = ADVISORY_COMMITMENT_DEFAULTS.maxCommitmentSnippetChars,
): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const cleaned = stripNonProseForCommitmentScan(text);
  if (!cleaned.trim()) return null;

  const clauses = cleaned
    .split(/\n+|[。！？；;]+|(?<=[.!?])\s+/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part.length >= 4);

  for (const clause of clauses) {
    if (isChineseDeferredClause(clause) || isEnglishDeferredClause(clause)) {
      const snippet = truncateCharsSafe(clause, maxChars);
      if (snippet) return snippet;
    }
  }
  return null;
}

export function normalizePendingCommitments(
  raw: unknown,
  opts?: { maxCount?: number; maxChars?: number },
): AdvisoryPendingCommitment[] {
  if (!Array.isArray(raw)) return [];
  const maxCount = Math.max(0, opts?.maxCount ?? ADVISORY_COMMITMENT_DEFAULTS.maxPendingCommitments);
  const maxChars = Math.max(1, opts?.maxChars ?? ADVISORY_COMMITMENT_DEFAULTS.maxCommitmentSnippetChars);
  const out: AdvisoryPendingCommitment[] = [];
  const seenIds = new Set<string>();

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const snippet = typeof obj.snippet === 'string' ? truncateCharsSafe(obj.snippet, maxChars) : '';
    if (!id || !snippet || seenIds.has(id)) continue;
    const capturedAt = typeof obj.capturedAt === 'number' && Number.isFinite(obj.capturedAt) && obj.capturedAt >= 0
      ? Math.floor(obj.capturedAt)
      : 0;
    const eventSeq = typeof obj.eventSeq === 'number' && Number.isFinite(obj.eventSeq) && obj.eventSeq >= 0
      ? Math.floor(obj.eventSeq)
      : 0;
    const turnsElapsed = typeof obj.turnsElapsed === 'number' && Number.isFinite(obj.turnsElapsed) && obj.turnsElapsed >= 0
      ? Math.floor(obj.turnsElapsed)
      : 0;
    seenIds.add(id);
    out.push({ id, snippet, capturedAt, eventSeq, turnsElapsed });
  }

  return maxCount === 0 ? [] : out.slice(-maxCount);
}

export function prunePendingCommitments(
  items: readonly AdvisoryPendingCommitment[] | undefined,
  opts: { now: number; ttlMs?: number; auditedEventSeq?: number },
): AdvisoryPendingCommitment[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const ttlMs = Math.max(0, opts.ttlMs ?? ADVISORY_COMMITMENT_DEFAULTS.commitmentTtlMs);
  return items.filter((item) => {
    if (opts.auditedEventSeq !== undefined && item.eventSeq <= opts.auditedEventSeq) {
      return false;
    }
    if (item.capturedAt > 0 && opts.now - item.capturedAt > ttlMs) {
      return false;
    }
    return true;
  });
}

function isSimilarCommitment(a: string, b: string): boolean {
  const na = normalizeForDedup(a);
  const nb = normalizeForDedup(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  return shorter.length >= 12 && longer.includes(shorter);
}

export function appendPendingCommitment(
  existing: readonly AdvisoryPendingCommitment[] | undefined,
  candidate: { id: string; snippet: string; capturedAt: number; eventSeq: number },
  opts?: { maxCount?: number; maxChars?: number; ttlMs?: number; now?: number },
): AdvisoryPendingCommitment[] {
  const maxCount = Math.max(1, opts?.maxCount ?? ADVISORY_COMMITMENT_DEFAULTS.maxPendingCommitments);
  const maxChars = Math.max(1, opts?.maxChars ?? ADVISORY_COMMITMENT_DEFAULTS.maxCommitmentSnippetChars);
  const ttlMs = Math.max(0, opts?.ttlMs ?? ADVISORY_COMMITMENT_DEFAULTS.commitmentTtlMs);
  const now = opts?.now ?? candidate.capturedAt;

  const snippet = truncateCharsSafe(candidate.snippet, maxChars);
  if (!snippet) {
    return prunePendingCommitments(existing, { now, ttlMs }).slice(-maxCount);
  }

  const alive = prunePendingCommitments(existing, { now, ttlMs });
  let reusedId: string | null = null;
  const remaining: AdvisoryPendingCommitment[] = [];
  for (const item of alive) {
    if (item.id === candidate.id || isSimilarCommitment(item.snippet, snippet)) {
      reusedId = reusedId ?? item.id;
      continue;
    }
    remaining.push(item);
  }

  const entry: AdvisoryPendingCommitment = {
    id: reusedId ?? candidate.id,
    snippet,
    capturedAt: Math.max(0, Math.floor(candidate.capturedAt)),
    eventSeq: Math.max(0, Math.floor(candidate.eventSeq)),
    turnsElapsed: 0,
  };

  return [...remaining, entry].slice(-maxCount);
}

export function formatPendingCommitmentsForDigest(
  items: readonly AdvisoryPendingCommitment[] | undefined,
  now: number,
): string {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items
    .map((item, idx) => {
      const ageMin = item.capturedAt > 0 ? Math.max(0, Math.floor((now - item.capturedAt) / 60_000)) : 0;
      return `${idx + 1}. [seq=${item.eventSeq}, age=${ageMin}m, turnsSince=${item.turnsElapsed}] ${item.snippet}`;
    })
    .join('\n');
}
