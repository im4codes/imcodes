import {
  deriveSupervisionTaskTitleFromBrief,
} from './supervision-task-identity.js';
import {
  isTaskPairAggregateId,
  scanTaskPairMarkers,
  TASK_PAIR_AGGREGATE_NOTICE_ID,
  TASK_PAIR_NOTICE_VERB,
  TASK_PAIR_STATUSES,
  TASK_PAIR_VERBS,
  type TaskPairStatus,
  type TaskPairVerb,
  type TaskPairAuditDetails,
  type TaskPairAuditFinding,
} from './task-pair.js';

/**
 * The daemon sends a few task-pair lifecycle notices as ordinary assistant
 * text (for example `[IM.codes task tsk_demo "Readable title"]`).  Keep the
 * grammar deliberately strict: the header must be the first non-empty line,
 * so prose and fenced examples never become task cards.
 */
const AGGREGATE_HEADER_RE = /^\s*\[IM\.codes task pairs\]\s*/u;
const HEADER_RE = /^\s*\[IM\.codes task\s+([A-Za-z0-9._:-]{1,96})(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]\s*/u;
const STATUS_RE = /\bstatus\s*(?::|=)\s*([a-z_]+)|\bstatus\s+([a-z_]+)/iu;
const ROUND_RE = /\bround\s*(?::|=)\s*(\d+)|\bround\s+(\d+)/iu;
const EXECUTOR_RE = /\bexecutor\s*(?::|=)\s*([^,\s.]+)|\bexecutor\s+([^,\s.]+)/iu;
const AUDITOR_RE = /\bauditor\s*(?::|=)\s*([^,\s.]+)|\bauditor\s+([^,\s.]+)/iu;
const EXECUTOR_MODEL_RE = /\b(?:executor(?:model|_model)|executor\s+model)\s*(?::|=)?\s*([^,\s.]+)/iu;
const AUDITOR_MODEL_RE = /\b(?:auditor(?:model|_model)|auditor\s+model)\s*(?::|=)?\s*([^,\s.]+)/iu;
const EXECUTOR_THINKING_RE = /\b(?:executor(?:thinking|_thinking|effort)|executor\s+(?:thinking|effort))\s*(?::|=)?\s*([A-Za-z0-9_-]{1,40})/iu;
const AUDITOR_THINKING_RE = /\b(?:auditor(?:thinking|_thinking|effort)|auditor\s+(?:thinking|effort))\s*(?::|=)?\s*([A-Za-z0-9_-]{1,40})/iu;
const WHY_RE = /^Why:\s*(.+)$/imu;
const CANCEL_REASON_RE = /\b(?:reason|cause|note)\s*(?::|=)\s*(?:"([^"]*)"|'([^']*)'|(.+?))(?=\s+\b(?:executor|auditor|status|round)\b|$)/imu;
const QUEUE_DISPATCH_RE = /\bdispatched\s+from\s+the\s+queue\b/iu;
const AUDIT_VERB_RE = /^\s*Audited\s+pair\s+(done|passed|pass|rework|ready(?:_for_audit)?|blocked|needs(?:_input|\s+your\s+decision)|cancel(?:led|ed)?)/iu;
const AUDIT_SUMMARY_RE = /^\s*Audited\s+pair\b/iu;
const AUDIT_LIFECYCLE_RE = /\b(?:done|pass(?:ed)?|rework|ready(?:_for_audit)?|blocked|needs(?:_input|\s+your\s+decision)|cancel(?:led|ed)?)\b/iu;
const AUDIT_FIELD_RE = /\b(?:executor|auditor|verdict|status|worktree|p[0-4]\s*=)\b/iu;
const TASK_ID_RE = /\b(tsk_[A-Za-z0-9._:-]{1,96})\b/iu;
const QUOTED_TITLE_RE = /\btsk_[A-Za-z0-9._:-]{1,96}\s+"((?:[^"\\]|\\.)*)"/iu;

function unescapeQuotedTitle(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const title = value.replace(/\\([\\"])/gu, '$1').trim();
  return title || undefined;
}

function knownStatus(value: string | undefined): TaskPairStatus | undefined {
  const normalized = value?.toLowerCase();
  return normalized && (TASK_PAIR_STATUSES as readonly string[]).includes(normalized)
    ? normalized as TaskPairStatus
    : undefined;
}

/**
 * A bare lifecycle word that opens the notice's lead line and is followed by nothing,
 * a `status` field or a `key=value` attribute (`DISPATCH executor=x`,
 * `QUEUE status queued`). Prose that merely starts with such a word
 * (`DONE without a PASS is not complete`) is not a lifecycle statement.
 */
const LEADING_VERB_RE = /^[ \t]*(?:[-*][ \t]*)?(PASS(?:ED)?|REWORK|QUEUED?|READY(?:_FOR_AUDIT)?|STARTED|WORKING|BLOCKED|NEEDS_INPUT|CANCEL(?:LED|ED)?|DONE|DISPATCH)\b(?=[ \t]*(?:$|status\b|[A-Za-z_]+=))/iu;

const LEADING_VERBS: Record<string, TaskPairVerb> = {
  PASS: 'PASS', PASSED: 'PASS', REWORK: 'REWORK', QUEUE: 'QUEUE', QUEUED: 'QUEUE',
  READY: 'READY_FOR_AUDIT', READY_FOR_AUDIT: 'READY_FOR_AUDIT', STARTED: 'STARTED', WORKING: 'WORKING',
  BLOCKED: 'BLOCKED', NEEDS_INPUT: 'NEEDS_INPUT', CANCEL: 'CANCEL', CANCELLED: 'CANCEL', CANCELED: 'CANCEL',
  DONE: 'DONE', DISPATCH: 'DISPATCH',
};

/**
 * The lifecycle verb a text notice states, or undefined. Only explicit
 * statements count: the daemon's `Audited pair <verb>` summary, a structured
 * `status` field, the queue-dispatch phrase, or a leading bare verb. Words
 * elsewhere in the body never count: the dispatched brief and every reminder
 * quote the whole PASS/REWORK/DONE contract, and guessing from that showed an
 * unaudited, still-running pair as "passed".
 */
function inferVerb(text: string, status: TaskPairStatus | undefined): TaskPairVerb | undefined {
  // A daemon PASS notice for a completed pair contains both lifecycle words
  // ("Audited pair done") and the auditor's verdict ("PASS"). The lifecycle
  // stage is authoritative; otherwise DONE would be downgraded to PASS.
  const auditVerb = text.match(AUDIT_VERB_RE)?.[1]?.toLowerCase();
  if (auditVerb === 'done') return 'DONE';
  if (auditVerb === 'passed' || auditVerb === 'pass') return 'PASS';
  if (auditVerb === 'rework') return 'REWORK';
  if (auditVerb?.startsWith('ready')) return 'READY_FOR_AUDIT';
  if (auditVerb === 'blocked' || auditVerb?.startsWith('needs')) return 'NEEDS_INPUT';
  if (auditVerb?.startsWith('cancel')) return 'CANCEL';

  // A structured status is stronger than incidental words in the body.
  if (status === 'done') return 'DONE';
  if (status === 'passed') return 'PASS';
  if (status === 'rework') return 'REWORK';
  if (status === 'in_audit') return 'READY_FOR_AUDIT';
  if (status === 'cancelled') return 'CANCEL';
  if (status === 'queued') return 'QUEUE';
  if (status === 'awaiting_brain_decision') return 'NEEDS_INPUT';

  if (QUEUE_DISPATCH_RE.test(text)) return 'DISPATCH';
  if (status === 'working') return 'WORKING';
  const leading = text.match(LEADING_VERB_RE)?.[1]?.toUpperCase();
  return leading ? LEADING_VERBS[leading] : undefined;
}

function inferStatus(verb: TaskPairVerb, status: TaskPairStatus | undefined): TaskPairStatus | undefined {
  if (status) return status;
  switch (verb) {
    case 'DISPATCH': return 'working';
    case 'PASS': return 'passed';
    case 'REWORK': return 'rework';
    case 'QUEUE': return 'queued';
    case 'READY_FOR_AUDIT': return 'in_audit';
    case 'STARTED':
    case 'WORKING': return 'working';
    case 'BLOCKED':
    case 'NEEDS_INPUT': return 'awaiting_brain_decision';
    case 'DONE': return 'done';
    case 'CANCEL': return 'cancelled';
    default: return undefined;
  }
}

const DETAIL_FIELD_RE = /^\s*(?:[-*•]\s*)?(?:\*\*|__)?(?<label>invariant|violat(?:es|ed|ion)|violation\s+of\s+invariant|invariant\s+violated|违反不变量|不变量|location|位置|file(?:\s*\/\s*function)?|function|文件(?:路径|位置)?|evidence(?:\s*\/\s*repro(?:duction)?)?|证据|repro(?:duction)?|复现|proposal|recommendation|auditor\s+proposal|suggest(?:ed)?\s+(?:solution|fix)|solution|fix|建议(?:方案)?|修复(?:建议|方案)?|建议|trade[- ]?offs?|权衡|validation(?:\s+summary)?|验证(?:摘要)?|tests?|suite|next step|next steps|下一步|reason|why|原因|返工原因|未通过原因|主要问题|审计意见|返工意见|审查意见)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?(?<value>.*)$/iu;
const FINDING_RE = /^\s*(?:(?:\d+[.)、]\s*)|(?:[-*•]\s*)|(?:#{1,6}\s*)|(?:第[0-9一二三四五六七八九十]+[条项个]?\s*))*(?:\*\*|__)?(?:.*?(?:REWORK|PASS|finding|发现|问题|audit|审计|第[0-9一二三四五六七八九十]+轮.*?)\s*[:：]\s*)?(?:\*\*|__)?(?:finding\s*)?(?:(?:\[|【)\s*(P[0-4])(?:(?:\s*[-#.]\s*|\s+#?)\d{1,3})?\s*(?:\]|】)|(?:\(|（)\s*(P[0-4])(?:(?:\s*[-#.]\s*|\s+#?)\d{1,3})?\s*(?:\)|）))(?:\*\*|__)?\s*[:：\-—]?\s*(.*)$/iu;
const BARE_FINDING_RE = /^\s*(?:(?:\d+[.)、]\s*)|(?:[-*•]\s*)|(?:#{1,6}\s*))?(?:\*\*|__)?\b(P[0-4])(?:(?:\s*[-#.]\s*|\s+#?)\d{1,3})?(?:\*\*|__)?\s*[:：\-—]\s*(.*)$/iu;
const FINDING_WORD_RE = /^\s*(?:[-*•]\s*)?(?:finding|发现|问题|主要问题)\s*[:：]?\s*(.*)$/iu;
const SUMMARY_RE = /^\s*(?:[-*•]\s*)?(?:\*\*|__)?(?:summary|audit summary|摘要|审计摘要|总体评价|评估|结论)(?:\*\*|__)?\s*[:：]\s*(.*)$/iu;
const METADATA_LINE_RE = /^\s*(?:\[IM\.codes task\b|<!--|\s*Audited\s+pair\b|\b(?:status|round|executor|auditor|verdict|blocking)\s*[:=])/iu;

export const AUDIT_NON_FINDING_SECTION_RE = /^(?:verification|validation|checks?|tests?|test\s+results?|evidence\s+summary|acceptance|conclusion|result|summary|next\s+steps?|验证(?:结果|摘要|情况)?|检查(?:项|结果)?|测试(?:结果|通过)?|结论|总结|下一步)$/iu;
export const AUDIT_FINDING_SECTION_RE = /^(?:findings?|issues?|problems?|defects?|bugs?|rework\s+items?|audit\s+findings?|blocking\s+findings?|review\s+findings?|发现(?:的问题)?|问题(?:清单|列表)?|缺陷|审计发现|返工(?:项|原因))$/iu;

export function classifyAuditSectionLine(line: string):
  | { kind: 'non_finding'; key: string; isHeading: boolean; section: 'validation' | 'nextStep' | 'summary' | null }
  | { kind: 'finding'; key: string; isHeading: boolean }
  | { kind: 'other_heading'; key: string }
  | { kind: 'rule' }
  | undefined {
  if (/^[-*_]{3,}$/u.test(line)) return { kind: 'rule' };
  const headingMatch = line.match(/^#{1,6}\s+(.+)$/u);
  const rawContent = headingMatch ? headingMatch[1] : line;
  const stripped = rawContent
    .replace(/\*\*([^\n]*?)\*\*/gu, '$1')
    .replace(/^__|__$/gu, '')
    .replace(/[ \t]+/gu, ' ')
    .trim();
  if (!stripped) return undefined;
  const withoutColon = stripped.replace(/[:：]+$/u, '').trim();
  const isStandaloneHeader = Boolean(headingMatch)
    || /[:：]$/u.test(stripped)
    || /^(?:verification|validation|checks?|tests?|test\s+results?|evidence\s+summary|acceptance|conclusion|next\s+steps?|findings?|issues?|problems?|defects?|bugs?|audit\s+findings?|blocking\s+findings?|review\s+findings?|验证(?:结果|摘要|情况)?|检查(?:项|结果)?|测试(?:结果|通过)?|下一步|发现(?:的问题)?|问题(?:清单|列表)?|缺陷|审计发现)$/iu.test(withoutColon);
  if (isStandaloneHeader) {
    if (AUDIT_FINDING_SECTION_RE.test(withoutColon)) {
      return { kind: 'finding', key: stripped, isHeading: Boolean(headingMatch) };
    }
    if (AUDIT_NON_FINDING_SECTION_RE.test(withoutColon)) {
      if (!headingMatch && /^(?:summary|audit summary|摘要|审计摘要|总体评价|评估|结论)$/iu.test(withoutColon)) {
        return undefined;
      }
      const section = /next\s*step|下一步/iu.test(withoutColon)
        ? 'nextStep'
        : /verification|validation|check|test|evidence|验证|检查|测试/iu.test(withoutColon)
          ? 'validation'
          : /summary|conclusion|结论|总结/iu.test(withoutColon)
            ? 'summary'
            : null;
      return { kind: 'non_finding', key: stripped, isHeading: Boolean(headingMatch), section };
    }
  }
  if (headingMatch) {
    return { kind: 'other_heading', key: stripped };
  }
  return undefined;
}

function cleanDetailText(value: unknown, max = 2000): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\*\*/gu, '').replace(/__/gu, '').replace(/\s+/gu, ' ').trim();
  return text ? text.slice(0, max) : undefined;
}

function setFindingField(finding: TaskPairAuditFinding, label: string, value: string): void {
  const key = label.toLowerCase().replace(/[：:]/gu, '').trim();
  const field = key.includes('invariant') || key.includes('violat') || key.includes('不变量') ? 'invariant'
    : key.includes('location') || key === 'file' || key === 'function' || key.includes('位置') || key.includes('文件') ? 'location'
      : key.includes('evidence') || key.includes('repro') || key.includes('证据') || key.includes('复现') ? 'evidence'
          : key.includes('proposal') || key.includes('recommend') || key.includes('solution') || key === 'fix' || key.includes('建议') || key.includes('修复') ? 'proposal'
          : key.includes('trade') || key.includes('权衡') ? 'tradeoffs' : undefined;
  if (!field) return;
  const normalized = cleanDetailText(value);
  if (!normalized) return;
  finding[field] = finding[field] ? `${finding[field]} ${normalized}`.slice(0, 2000) : normalized;
}

/** Parse the explicitly labelled portions of an auditor notice. Unlabelled
 * prose is retained as noticeText but is never guessed to be a finding. */
export function parseTaskPairAuditDetails(text: unknown): TaskPairAuditDetails | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  const findings: TaskPairAuditFinding[] = [];
  let current: TaskPairAuditFinding | undefined;
  let currentField: keyof TaskPairAuditFinding | undefined;
  let inNonFindingSection = false;
  let indentedNonFindingParentSpaces: number | null = null;
  let topLevelSection: 'validation' | 'nextStep' | null = null;
  let summary: string | undefined;
  const validation: string[] = [];
  const nextSteps: string[] = [];
  const reasons: string[] = [];
  const unlabelledProse: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      currentField = undefined;
      indentedNonFindingParentSpaces = null;
      if (!inNonFindingSection) topLevelSection = null;
      continue;
    }
    const leadingSpaces = rawLine.match(/^([ \t]*)/u)?.[1].replace(/\t/gu, '  ').length ?? 0;
    if (indentedNonFindingParentSpaces !== null && leadingSpaces <= indentedNonFindingParentSpaces) {
      indentedNonFindingParentSpaces = null;
      if (!inNonFindingSection) topLevelSection = null;
    }
    const suppressFindings = inNonFindingSection || indentedNonFindingParentSpaces !== null;
    const summaryMatch = line.match(SUMMARY_RE);
    if (summaryMatch) {
      summary = cleanDetailText(summaryMatch[1]);
      current = undefined;
      currentField = undefined;
      inNonFindingSection = false;
      indentedNonFindingParentSpaces = null;
      topLevelSection = null;
      continue;
    }
    const sectionInfo = classifyAuditSectionLine(line);
    if (sectionInfo) {
      if (sectionInfo.kind === 'finding') {
        inNonFindingSection = false;
        indentedNonFindingParentSpaces = null;
        topLevelSection = null;
        current = undefined;
        currentField = undefined;
        continue;
      }
      if (sectionInfo.kind === 'non_finding') {
        inNonFindingSection = true;
        indentedNonFindingParentSpaces = null;
        topLevelSection = sectionInfo.section === 'validation'
          ? 'validation'
          : sectionInfo.section === 'nextStep'
            ? 'nextStep'
            : null;
        current = undefined;
        currentField = undefined;
        continue;
      }
      if (sectionInfo.kind === 'rule' || suppressFindings) {
        current = undefined;
        currentField = undefined;
        if (sectionInfo.kind === 'other_heading') {
          const headingText = cleanDetailText(sectionInfo.key);
          if (headingText) {
            if (topLevelSection === 'validation') validation.push(headingText);
            else if (topLevelSection === 'nextStep') nextSteps.push(headingText);
            else unlabelledProse.push(headingText);
          }
        }
        continue;
      }
    }
    if (!suppressFindings) {
      const findingMatch = line.match(FINDING_RE);
      const bareMatch = findingMatch ? null : line.match(BARE_FINDING_RE);
      const findingWord = (findingMatch || bareMatch) ? null : line.match(FINDING_WORD_RE);
      if (findingMatch || bareMatch || findingWord) {
        const severity = (findingMatch ? (findingMatch[1] ?? findingMatch[2]) : bareMatch?.[1])?.toUpperCase();
        const rawSummary = findingMatch ? findingMatch[3] : (bareMatch?.[2] ?? findingWord?.[1]);
        current = { ...(severity ? { severity } : {}) };
        const initial = cleanDetailText(rawSummary);
        if (initial) current.summary = initial;
        findings.push(current);
        currentField = 'summary';
        topLevelSection = null;
        continue;
      }
    }
    const labelled = line.match(DETAIL_FIELD_RE);
    if (labelled) {
      const label = labelled.groups?.label ?? '';
      const value = labelled.groups?.value ?? '';
      if (current && /invariant|violat|不变量/iu.test(label)) { setFindingField(current, 'invariant', value); currentField = 'invariant'; continue; }
      if (current && /location|位置|file|function|文件/iu.test(label)) { setFindingField(current, 'location', value); currentField = 'location'; continue; }
      if (current && /evidence|repro|证据|复现/iu.test(label)) { setFindingField(current, 'evidence', value); currentField = 'evidence'; continue; }
      if (current && /proposal|recommend|solution|fix|建议|修复/iu.test(label)) { setFindingField(current, 'proposal', value); currentField = 'proposal'; continue; }
      if (current && /trade|权衡/iu.test(label)) { setFindingField(current, 'tradeoffs', value); currentField = 'tradeoffs'; continue; }
      if (/validation|验证|tests?|suite/iu.test(label)) {
        current = undefined;
        currentField = undefined;
        if (value.trim()) {
          validation.push(value);
          indentedNonFindingParentSpaces = leadingSpaces;
          topLevelSection = 'validation';
        } else {
          inNonFindingSection = true;
          indentedNonFindingParentSpaces = null;
          topLevelSection = 'validation';
        }
      } else if (/next step|下一步/iu.test(label)) {
        current = undefined;
        currentField = undefined;
        if (value.trim()) {
          nextSteps.push(value);
          indentedNonFindingParentSpaces = leadingSpaces;
          topLevelSection = 'nextStep';
        } else {
          inNonFindingSection = true;
          indentedNonFindingParentSpaces = null;
          topLevelSection = 'nextStep';
        }
      } else if (/reason|why|原因|返工原因|未通过原因|主要问题|审计意见|返工意见|审查意见/iu.test(label)) {
        current = undefined;
        currentField = undefined;
        indentedNonFindingParentSpaces = null;
        topLevelSection = null;
        if (value.trim()) reasons.push(value);
      }
      continue;
    }
    if (sectionInfo?.kind === 'other_heading') {
      current = undefined;
      currentField = undefined;
      const headingText = cleanDetailText(sectionInfo.key);
      if (headingText) unlabelledProse.push(headingText);
      continue;
    }
    if (current && currentField && currentField !== 'severity') {
      const continuation = cleanDetailText(line);
      if (continuation) {
        current[currentField] = `${current[currentField] ?? ''} ${continuation}`.trim().slice(0, 2000);
      }
      continue;
    }
    if (!METADATA_LINE_RE.test(line) && !line.startsWith('```')) {
      const prose = cleanDetailText(line);
      if (prose) {
        if (topLevelSection === 'validation') validation.push(prose);
        else if (topLevelSection === 'nextStep') nextSteps.push(prose);
        else unlabelledProse.push(prose);
      }
    }
  }
  if (!summary && unlabelledProse.length > 0) {
    summary = cleanDetailText(unlabelledProse.join(' '), 3000);
  }
  const result: TaskPairAuditDetails = {
    ...(findings.length ? { findings: findings.slice(0, 20) } : {}),
    ...(summary ? { summary } : {}),
    ...(validation.length ? { validation: cleanDetailText(validation.join(' '), 3000) } : {}),
    ...(reasons.length ? { reason: cleanDetailText(reasons.join(' '), 2000) } : {}),
    ...(nextSteps.length ? { nextStep: cleanDetailText(nextSteps.join(' '), 2000) } : {}),
  };
  return Object.keys(result).length ? result : undefined;
}

/** Accept structured fields from newer projections and legacy aliases. */
export function normalizeTaskPairAuditDetails(input: unknown): TaskPairAuditDetails | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  const source = record.auditDetails && typeof record.auditDetails === 'object'
    ? record.auditDetails as Record<string, unknown> : record;
  const rawFindings = source.findings ?? source.auditFindings;
  const findings = Array.isArray(rawFindings) ? rawFindings.slice(0, 20).flatMap((item): TaskPairAuditFinding[] => {
    if (typeof item === 'string') return [{ summary: cleanDetailText(item) }];
    if (!item || typeof item !== 'object') return [];
    const value = item as Record<string, unknown>;
    const finding: TaskPairAuditFinding = {};
    for (const field of ['severity', 'summary', 'invariant', 'location', 'evidence', 'proposal', 'tradeoffs'] as const) {
      const text = cleanDetailText(value[field]);
      if (text) finding[field] = text;
    }
    return Object.keys(finding).length ? [finding] : [];
  }) : [];
  const details: TaskPairAuditDetails = {
    ...(findings.length ? { findings } : {}),
    ...(['summary', 'validation', 'reason', 'nextStep'].reduce((out, field) => {
      const value = cleanDetailText(
        source[field]
          ?? source[`${field}Summary`]
          ?? record[`${field}Summary`]
          ?? (field === 'reason' ? record.blockedNote ?? record.noticeReason : undefined),
      );
      if (value) (out as Record<string, string>)[field] = value;
      return out;
    }, {} as Partial<TaskPairAuditDetails>)),
  };
  return Object.keys(details).length ? details : undefined;
}

export interface ParsedTaskPairNotification {
  taskId: string;
  title?: string;
  payload: Record<string, unknown>;
  rawText: string;
}

/**
 * Stable UI correlation key for one task lifecycle.  Event ids differ between
 * structured timeline delivery, assistant text, and replay; task id plus the
 * resulting lifecycle status is the shared identity across those sources.
 * Missing ids deliberately return undefined so unrelated notices are never
 * merged merely because their titles happen to match.
 */
export function taskPairNotificationKey(payload: Record<string, unknown>): string | undefined {
  const taskId = typeof payload.taskId === 'string' ? payload.taskId.trim() : '';
  if (!taskId || payload.aggregate === true || isTaskPairAggregateId(taskId)) return undefined;
  const rawStatus = typeof payload.toStatus === 'string' ? payload.toStatus.trim().toLowerCase() : '';
  const rawVerb = typeof payload.verb === 'string' ? payload.verb.trim().toUpperCase() : '';
  // Neutral notices and scheduling projections (PAUSE/RESUME) state no lifecycle
  // transition, so they must never overwrite or hide behind lifecycle events
  // such as READY_FOR_AUDIT or REWORK that share the same toStatus.
  if (rawVerb === TASK_PAIR_NOTICE_VERB && !rawStatus) return undefined;
  if (rawVerb === 'PAUSE' || rawVerb === 'RESUME') return undefined;
  // Structured events normally carry toStatus while assistant notices often
  // only carry a verb. Normalize both forms to the same lifecycle identity so
  // cross-source delivery (for example DISPATCH + working) collapses safely.
  const statusByVerb: Record<string, string> = {
    DISPATCH: 'working',
    QUEUE: 'queued',
    STARTED: 'working',
    WORKING: 'working',
    READY_FOR_AUDIT: 'in_audit',
    PASS: 'passed',
    REWORK: 'rework',
    DONE: 'done',
    BLOCKED: 'awaiting_brain_decision',
    NEEDS_INPUT: 'awaiting_brain_decision',
    CANCEL: 'cancelled',
  };
  const statusAliases: Record<string, string> = {
    started: 'working',
    working: 'working',
    queued: 'queued',
    in_audit: 'in_audit',
    awaiting_audit: 'awaiting_audit',
    awaiting_brain_decision: 'awaiting_brain_decision',
    passed: 'passed',
    pass: 'passed',
    rework: 'rework',
    done: 'done',
    cancelled: 'cancelled',
    canceled: 'cancelled',
  };
  const lifecycle = statusAliases[rawStatus]
    ?? statusByVerb[rawVerb]
    ?? (rawStatus || rawVerb.toLowerCase() || 'unknown');
  return `${taskId}\u0000${lifecycle}`;
}

/** Parse one daemon-authored task notice into the payload consumed by the card. */
export function parseTaskPairNotification(text: unknown): ParsedTaskPairNotification | undefined {
  if (typeof text !== 'string') return undefined;
  // Multi-pair Brain digests (`[IM.codes task pairs] ...`) and synthetic
  // aggregate headers must be recognized BEFORE single-pair HEADER_RE so the
  // literal word "pairs" is never captured as a single-pair taskId and bullet
  // items never leak a single pair's executor/auditor/status onto the digest.
  const aggregateMatch = text.match(AGGREGATE_HEADER_RE);
  if (aggregateMatch) {
    const body = text.slice(aggregateMatch[0].length).trim();
    if (!body || body.startsWith('```')) return undefined;
    const payload: Record<string, unknown> = {
      taskId: TASK_PAIR_AGGREGATE_NOTICE_ID,
      aggregate: true,
      writer: 'daemon',
      role: 'daemon',
      source: 'daemon',
      effect: 'recorded',
      verb: TASK_PAIR_NOTICE_VERB,
      noticeText: body,
      rawText: text,
      unusual: false,
    };
    return { taskId: TASK_PAIR_AGGREGATE_NOTICE_ID, payload, rawText: text };
  }
  // Fenced examples and inline mentions are intentionally rejected.  The
  // header must occupy the first non-empty line and the body must be non-empty.
  const match = text.match(HEADER_RE);
  if (match && isTaskPairAggregateId(match[1])) {
    const body = text.slice(match[0].length).trim();
    if (!body || body.startsWith('```')) return undefined;
    const taskId = match[1].toLowerCase() === 'pairs' ? TASK_PAIR_AGGREGATE_NOTICE_ID : match[1];
    const payload: Record<string, unknown> = {
      taskId,
      aggregate: true,
      writer: 'daemon',
      role: 'daemon',
      source: 'daemon',
      effect: 'recorded',
      verb: TASK_PAIR_NOTICE_VERB,
      noticeText: body,
      rawText: text,
      unusual: false,
    };
    return { taskId, payload, rawText: text };
  }
  const auditSummary = !match
    && AUDIT_SUMMARY_RE.test(text)
    && TASK_ID_RE.test(text)
    && AUDIT_LIFECYCLE_RE.test(text)
    && AUDIT_FIELD_RE.test(text);
  const markerScan = match || auditSummary ? undefined : scanTaskPairMarkers(text);
  const marker = markerScan?.markers.find((candidate) => candidate.knownVerb === 'DISPATCH'
    || candidate.knownVerb === 'QUEUE'
    || candidate.knownVerb === 'PASS'
    || candidate.knownVerb === 'REWORK'
    || candidate.knownVerb === 'READY_FOR_AUDIT'
    || candidate.knownVerb === 'STARTED'
    || candidate.knownVerb === 'WORKING'
    || candidate.knownVerb === 'BLOCKED'
    || candidate.knownVerb === 'NEEDS_INPUT'
    || candidate.knownVerb === 'DONE'
    || candidate.knownVerb === 'CANCEL');
  if (!match && !auditSummary && !marker) return undefined;
  const body = match
    ? text.slice(match[0].length).trim()
    : text.trim();
  if (!body || body.startsWith('```')) return undefined;
  if (!marker && !/(?:\bstatus\b|\b(?:executor|auditor)\b|\bround\b|\b(?:Audited\s+pair|PASS(?:ED)?|REWORK|QUEUED|QUEUE|READY(?:_FOR_AUDIT)?|STARTED|WORKING|BLOCKED|NEEDS_INPUT|NEEDS YOUR DECISION|CANCEL(?:LED|ED)?|DONE)\b|^Why:)/imu.test(body)) {
    return undefined;
  }
  const bareTaskId = auditSummary ? body.match(TASK_ID_RE)?.[1] : undefined;
  const taskId = match?.[1] ?? marker?.taskId ?? bareTaskId;
  if (!taskId) return undefined;
  const summaryTitle = auditSummary ? body.match(QUOTED_TITLE_RE)?.[1] : undefined;
  const title = unescapeQuotedTitle(match?.[2])
    ?? unescapeQuotedTitle(summaryTitle)
    ?? unescapeQuotedTitle(marker?.attrs.title)
    ?? deriveSupervisionTaskTitleFromBrief(marker?.brief);
  // Only the notice's lead line may state a lifecycle. The rest of the body is
  // free text (the dispatched brief is Brain's or the user's own words, verbatim:
  // a bullet list of markers, a `status done` line...) and is never read for one.
  const lead = body.split('\n', 1)[0]!;
  const status = knownStatus(lead.match(STATUS_RE)?.[1] ?? lead.match(STATUS_RE)?.[2])
    ?? knownStatus(marker?.attrs.status);
  const stated = marker?.knownVerb ?? inferVerb(lead, status);
  // No explicit lifecycle statement: a neutral notice that carries no status
  // (an explicit `status` field, e.g. awaiting_audit, is still shown).
  const verb: TaskPairVerb | typeof TASK_PAIR_NOTICE_VERB = stated ?? TASK_PAIR_NOTICE_VERB;
  const effectiveStatus = stated
    ? inferStatus(stated, status ?? (QUEUE_DISPATCH_RE.test(lead) ? 'working' : undefined))
    : status;
  const cancellationReason = effectiveStatus === 'cancelled'
    ? (body.match(WHY_RE)?.[1]?.trim() ?? (() => {
      const match = body.match(CANCEL_REASON_RE);
      return match?.[1]?.trim() ?? match?.[2]?.trim() ?? match?.[3]?.trim();
    })())
    : undefined;
  const auditDetails = parseTaskPairAuditDetails(body);
  const payload: Record<string, unknown> = {
    taskId,
    ...(title ? { title } : {}),
    writer: 'daemon',
    role: 'daemon',
    source: 'daemon',
    effect: 'recorded',
    verb,
    ...(effectiveStatus ? { toStatus: effectiveStatus } : {}),
    ...((body.match(ROUND_RE)?.[1] ?? body.match(ROUND_RE)?.[2]) ? { round: Number(body.match(ROUND_RE)![1] ?? body.match(ROUND_RE)![2]) } : {}),
    ...((body.match(EXECUTOR_RE)?.[1] ?? body.match(EXECUTOR_RE)?.[2]) && (body.match(EXECUTOR_RE)![1] ?? body.match(EXECUTOR_RE)![2]) !== '-' ? { executor: body.match(EXECUTOR_RE)![1] ?? body.match(EXECUTOR_RE)![2] } : {}),
    ...((body.match(AUDITOR_RE)?.[1] ?? body.match(AUDITOR_RE)?.[2]) && (body.match(AUDITOR_RE)![1] ?? body.match(AUDITOR_RE)![2]) !== '-' ? { auditor: body.match(AUDITOR_RE)![1] ?? body.match(AUDITOR_RE)![2] } : {}),
    ...((body.match(EXECUTOR_MODEL_RE)?.[1] ?? marker?.attrs.executormodel) ? { executorModel: body.match(EXECUTOR_MODEL_RE)?.[1] ?? marker?.attrs.executormodel } : {}),
    ...((body.match(AUDITOR_MODEL_RE)?.[1] ?? marker?.attrs.auditormodel) ? { auditorModel: body.match(AUDITOR_MODEL_RE)?.[1] ?? marker?.attrs.auditormodel } : {}),
    ...((body.match(EXECUTOR_THINKING_RE)?.[1] ?? marker?.attrs.executorthinking) ? { executorThinking: body.match(EXECUTOR_THINKING_RE)?.[1] ?? marker?.attrs.executorthinking } : {}),
    ...((body.match(AUDITOR_THINKING_RE)?.[1] ?? marker?.attrs.auditorthinking) ? { auditorThinking: body.match(AUDITOR_THINKING_RE)?.[1] ?? marker?.attrs.auditorthinking } : {}),
    ...(body.match(WHY_RE)?.[1] ? { noticeReason: body.match(WHY_RE)![1].trim() } : {}),
    ...(auditDetails ? { auditDetails } : {}),
    ...(effectiveStatus === 'cancelled' ? {
      cancelActor: 'daemon', cancelSource: 'daemon',
      ...(cancellationReason ? { cancelReason: cancellationReason.slice(0, 500) } : {}),
    } : {}),
    noticeText: body,
    rawText: text,
    unusual: false,
  };
  // Keep unknown statuses as an ordinary notice with a safe card fallback;
  // known verbs are still constrained to the shared protocol vocabulary.
  if (verb !== TASK_PAIR_NOTICE_VERB && !TASK_PAIR_VERBS.includes(verb)) return undefined;
  return { taskId, ...(title ? { title } : {}), payload, rawText: text };
}
