/**
 * Detect low-value failure, missing-content and placeholder text that should not become memory.
 *
 * This is intentionally conservative. We only match summaries / turns that are
 * clearly just noise (for example
 * `[API Error: Connection error. (cause: fetch failed)]`), not normal prose
 * discussing those failures.
 */

import { isTransientRequestFailure } from './request-failure.js';

const API_ERROR_PREFIX_RE = /^\[?api error:/i;

function normalizeLine(line: string): string {
  return line.trim()
    .replace(/^>\s*/, '')
    .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^`[^`]+`:\s*/, '')
    .replace(/^\*\*(?:user|assistant):\*\*\s*/i, '')
    .trim();
}

// Limit these to complete placeholder items; "none is a valid enum value"
// or instructions about handling an elided event are real information.
function normalizePlaceholder(text: string): string {
  return normalizeLine(text).replace(/^[\s*_`(（]+|[\s*_`)）.。!！?？;；:：]+$/g, '').trim();
}

export function isEmptyMemoryPlaceholder(text: string): boolean {
  const value = normalizePlaceholder(text);
  return /^[\s\p{P}+=~]*$/u.test(value)
    || /^(?:无|暂无|没有)(?:任何|新(?:的)?)?(?:决策|决定|约束|偏好|内容|事项|更新|行动项)?$/u.test(value)
    || /^(?:none(?: new| verbatim| (?:was )?provided(?: in this turn)?)?|n\/a|not applicable|nothing actionable|no (?:new )?(?:decisions?|constraints?|preferences?|updates?|action items?)(?:\s*(?:[,/]| and | or )\s*(?:decisions?|constraints?|preferences?))*)$/i.test(value);
}

/** References emitted by the tool compressor in place of the entire body. */
export function isElidedOnlyMemoryText(text: string): boolean {
  const refs = /\[event:[^\s\]]+\s+(?:[—–-]\s+)?(?:\d+KB\s+)?elided(?:, retrievable via chat_get_event)?\]/g;
  return text.replace(refs, '').trim() === '';
}

const TRANSIENT_PAIR_DIRECTIVES = [
  /^(?:本轮|当前轮)?\s*(?:仅|只)\s*[A-Z]\d+(?:\s*[,、]\s*[A-Z]\d+)*\s*(?:需|需要|待)返修$/i,
  /^(?:保持(?:当前\s*HEAD\s*)?冻结|不提前改代码|等待(?:审计结论|审计通过|复审|READY_FOR_AUDIT)|不重跑全套(?:测试)?|尚未合入|未合入)$/i,
  /^(?:only [A-Z]\d+ (?:needs?|requires?) rework|round \d+ (?:rework|audit) (?:pending|in progress))$/i,
  /^(?:(?:keep|leave) (?:the )?(?:current )?(?:audit )?HEAD frozen(?: until (?:the )?audit (?:result|verdict|PASS))?|(?:do not|don't) (?:alter|change|modify) (?:the )?(?:current )?audit HEAD|(?:do not|don't) re-?run (?:the )?full (?:test )?suite|wait(?:ing)? for (?:READY_FOR_AUDIT|(?:the )?audit (?:result|verdict|PASS)|re-?audit)|not yet integrated)$/i,
];

export function isTransientPairDirective(text: string): boolean {
  return normalizePlaceholder(text).split(/\s+\/\s+|[;；]/u).every((part) =>
    TRANSIENT_PAIR_DIRECTIVES.some((pattern) => pattern.test(normalizePlaceholder(part))),
  );
}

// Match complete missing-content boilerplate clauses, not keywords anywhere
// in a line. A real technical statement next to a stub keeps the summary.
const ELIDED_STUB_CLAUSES = [
  /^(?:(?:(?:本轮|本次|此次)(?:事件|新增事件)?|当前)\s*)?(?:仅|只)(?:提供|包含|有|收到)\s*(?:(?:[一二两三四五六七八九十]+|\d+)[条个])?\s*(?:被省略的(?:时间线)?(?:事件|记录|引用)|(?:被省略的)?时间线引用)$/u,
  /^(?:(?:本轮|本次)?(?:新增)?(?:(?:[一二两三四五六七八九十]+|\d+)[条个])?(?:新增)?(?:用户|助手|时间线)?(?:事件|消息|记录)(?:的)?(?:内容|正文)?)(?:均)?(?:已)?(?:被)?省略$/u,
  /^(?:(?:因此|所以|故)\s*)?(?:无法|不能|尚无法)(?:确定|判断|确认|总结|了解)(?:具体|用户的)?(?:请求|进展|事项|问题|任务|内容|结果|变更)(?:(?:或|和|及|与|、|\/)(?:具体)?(?:请求|进展|事项|问题|任务|内容|结果|变更))*$/u,
  /^(?:需|需要|请)提供(?:完整的?)?(?:事件|消息|时间线)(?:的)?(?:正文|内容)(?:后)?(?:才|方)能总结$/u,
  /^(?:(?:(?:this|the) (?:turn|batch|input|event|message)|(?:i|we)) (?:contains?|includes?|received|have|has|are) )?only (?:(?:two|three|one|\d+) )?elided (?:timeline )?(?:records?|references?|entries|events?|messages?)(?: (?:were|was|are) (?:provided|supplied))?$/i,
  /^(?:the )?(?:provided )?(?:events|inputs|timeline records|timeline entries) (?:are|contain) only elided (?:timeline )?(?:records|references|entries|events)$/i,
  /^(?:no (?:specific|concrete) (?:request|task|progress|outcome)(?: or (?:progress|outcome|request))? can be (?:determined|identified))$/i,
  /^(?:no (?:substantive|actual) (?:event|message|timeline)?\s*content (?:was|is) provided|(?:there is )?no (?:event|message) body)$/i,
  /^(?:(?:therefore|so) )?(?:(?:i|we) )?(?:cannot|can't|unable to) (?:determine|identify|summarize) (?:the )?(?:specific |actual )?(?:request|progress|task|issue|content|outcome)(?: (?:or|and) (?:the )?(?:specific )?(?:request|progress|task|issue|content|outcome))*$/i,
  /^(?:please )?(?:provide|need) (?:the )?(?:actual |full )?(?:event|message) (?:body|content) (?:to summarize|before (?:a )?summary (?:can be|is) (?:written|generated))$/i,
];

function isElidedStubLine(text: string): boolean {
  const clauses = normalizeLine(text).split(/[。！？.!?;；，,]+/u).map((part) => part.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every((clause) => ELIDED_STUB_CLAUSES.some((pattern) => pattern.test(clause)));
}

function isPureRequestFailureText(text: string): boolean {
  const normalized = normalizeLine(text)
    .replace(/^\(+|\)+$/g, '')
    .trim();
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  if (lower.startsWith('fixed ') || lower.startsWith('fix ') || lower.startsWith('avoid ') || lower.startsWith('handle ')) {
    return false;
  }
  return API_ERROR_PREFIX_RE.test(normalized) && isTransientRequestFailure(normalized);
}

function isMetaSummaryLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^##\s+/i.test(trimmed)) return true;
  if (/^---\s*updated\s*---$/i.test(trimmed)) return true;
  if (/^>\s*⚠️\s*\*\*structured summary unavailable\*\*/i.test(trimmed)) return true;
  return false;
}

export function isMemoryNoiseTurn(text: string | null | undefined): boolean {
  if (!text || typeof text !== 'string') return false;
  return isPureRequestFailureText(text.trim());
}

const DURABLE_LABEL_RE = /^(?:\*\*)?((?:key )?decisions?|constraints?|preferences?)(?:\*\*)?\s*[:：](?:\*\*)?\s*/i;

export function parseDurableMemoryItem(text: string): {
  kind?: 'decisions' | 'constraints' | 'preferences';
  value: string;
} {
  const normalized = normalizeLine(text);
  const match = DURABLE_LABEL_RE.exec(normalized);
  if (!match) return { value: normalized };
  const label = match[1].toLowerCase();
  const kind = label.startsWith('constraint') ? 'constraints' : label.startsWith('preference') ? 'preferences' : 'decisions';
  return { kind, value: normalized.slice(match[0].length) };
}
const DURABLE_HEADING_RE = /^##\s+(?:key decisions|decisions|constraints|preferences)\s*$/i;
const SUMMARY_HEADING_RE = /^##\s+(?:problem|user problem|done|resolution|key decisions|decisions|constraints|preferences|user-pinned notes|next\/risks|active state|conversation|learned facts|state snapshot|critical context|active task)\s*$/i;

export function isMemoryNoiseSummary(summary: string | null | undefined): boolean {
  if (typeof summary !== 'string') return false;
  const trimmed = summary.trim();
  if (!trimmed || isPureRequestFailureText(trimmed)) return true;

  let durableSection = false;
  const lines = trimmed.split('\n').map((line) => line.trim());
  const onlyNoise = lines.every((line) => {
    if (/^##\s+/.test(line)) {
      durableSection = DURABLE_HEADING_RE.test(line);
      return SUMMARY_HEADING_RE.test(line);
    }
    if (isMetaSummaryLine(line)) return true;
    const { kind, value } = parseDurableMemoryItem(line);
    if (isEmptyMemoryPlaceholder(value) || isElidedOnlyMemoryText(value) || isElidedStubLine(value)) return true;
    const items = value.split(/\s*[;；]\s*/);
    if (items.every(isEmptyMemoryPlaceholder)) return true;
    // Generated durable summaries use labeled semicolon-separated lists.
    // Don't treat temporary progress in Problem/Done as durable noise.
    return (durableSection || kind) && items.every((item) =>
      isEmptyMemoryPlaceholder(item) || isTransientPairDirective(item),
    );
  });
  if (onlyNoise) return true;

  // Preserve the existing API failure-turn filter.
  const meaningfulLines = lines.filter((line) => !isMetaSummaryLine(line));
  const assistantLines = meaningfulLines.filter((line) =>
    /^\*\*assistant:\*\*/i.test(line) || /^-\s*`assistant\.(?:text|turn)`:/i.test(line),
  );
  return assistantLines.length > 0 && assistantLines.every((line) => isPureRequestFailureText(line));
}
