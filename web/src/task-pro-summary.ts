import { useEffect, useState } from 'preact/hooks';
import type { GlobalTaskAuditSummary, GlobalTaskSummaryRow } from '@shared/global-task-mode.js';
import type { parseTaskPairAuditDetails } from '@shared/task-pair-notification.js';
import {
  buildTaskSummaryFingerprint,
  getCachedNativeProTaskSummary,
  isNativeProTaskSummarySupported,
  isNativeProUnlocked,
  prewarmNativeProTaskSummary,
  registerNativeProTaskSummaryResetHook,
  subscribeNativeProTaskSummaryCache,
  type NativeProTaskSummaryArgs,
} from './pro-extension.js';

const MAX_PREWARM_SEEN_KEYS = 512;
const MAX_SNAPSHOT_PREWARM_BURST = 3;
const MAX_CHIP_PREWARM_PER_BATCH = 2;

const seenPrewarmFingerprints = new Set<string>();

interface ChipPrewarmCandidate {
  key: string;
  args: NativeProTaskSummaryArgs;
  score: number;
  timestamp: number;
}

let pendingChipCandidates: ChipPrewarmCandidate[] = [];
let chipFlushScheduled = false;

registerNativeProTaskSummaryResetHook(() => {
  seenPrewarmFingerprints.clear();
  pendingChipCandidates = [];
  chipFlushScheduled = false;
});

function rememberPrewarmFingerprint(key: string): boolean {
  if (seenPrewarmFingerprints.has(key)) return false;
  if (seenPrewarmFingerprints.size >= MAX_PREWARM_SEEN_KEYS) {
    const oldest = seenPrewarmFingerprints.values().next().value;
    if (oldest !== undefined) seenPrewarmFingerprints.delete(oldest);
  }
  seenPrewarmFingerprints.add(key);
  return true;
}

function prewarmOnceByFingerprint(args: NativeProTaskSummaryArgs | null): void {
  if (!args) return;
  const key = buildTaskSummaryFingerprint(args);
  if (!rememberPrewarmFingerprint(key)) return;
  prewarmNativeProTaskSummary(args);
}

export function resolveTaskProSummaryLocale(language?: string, resolvedLanguage?: string): string {
  return resolvedLanguage || language || (typeof document !== 'undefined' ? document.documentElement?.lang : '') || 'en';
}

export function buildTaskProAuditArgs(input: {
  taskId: string;
  title: string;
  lastAudit?: GlobalTaskAuditSummary | null;
  status?: string;
  round?: number;
  locale?: string;
}): NativeProTaskSummaryArgs | null {
  const raw = input.lastAudit?.summary?.trim();
  if (!raw) return null;
  const round = input.lastAudit?.round ?? input.round;
  return {
    taskId: input.taskId,
    title: input.title,
    rawText: input.lastAudit!.summary!,
    ...(input.status ? { status: input.status } : {}),
    ...(typeof round === 'number' ? { round } : {}),
    ...(input.locale ? { locale: input.locale } : {}),
  };
}

export function shouldShowTaskProLiveSummary(input: {
  liveSummary?: string | null;
  lastAudit?: GlobalTaskAuditSummary | null;
  status?: string;
  flags?: readonly string[];
}): boolean {
  const raw = typeof input.liveSummary === 'string' ? input.liveSummary.trim() : '';
  if (!raw) return false;
  if (!input.lastAudit) return true;
  const auditSummary = (input.lastAudit.summary ?? '').trim();
  if (!auditSummary && input.status === 'rework') return true;
  const attention = Boolean(
    input.flags?.includes('blocked')
    || input.flags?.includes('needs_input')
    || input.status === 'awaiting_brain_decision'
    || input.status === 'blocked'
    || input.status === 'needs_input',
  );
  return attention && raw !== auditSummary;
}

export function buildTaskProLiveArgs(input: {
  taskId: string;
  title: string;
  liveSummary?: string | null;
  lastAudit?: GlobalTaskAuditSummary | null;
  status?: string;
  flags?: readonly string[];
  round?: number;
  locale?: string;
}): NativeProTaskSummaryArgs | null {
  if (!shouldShowTaskProLiveSummary(input)) return null;
  return {
    taskId: input.taskId,
    title: input.title,
    rawText: input.liveSummary!,
    ...(input.status ? { status: input.status } : {}),
    ...(typeof input.round === 'number' ? { round: input.round } : {}),
    ...(input.locale ? { locale: input.locale } : {}),
  };
}

export function buildTaskProEventChipArgs(input: {
  taskId: string;
  title: string;
  status?: string;
  verb?: string;
  round?: number;
  locale?: string;
  auditDetails?: ReturnType<typeof parseTaskPairAuditDetails>;
  overviewNoticeText?: string;
  rawPreviewNotice?: string;
}): NativeProTaskSummaryArgs | null {
  if (!input.taskId || input.taskId === '—') return null;
  const isRework = input.status === 'rework' || input.verb === 'REWORK';
  const isVerdict = isRework || input.verb === 'PASS';
  const isAttention = input.verb === 'BLOCKED'
    || input.verb === 'NEEDS_INPUT'
    || input.status === 'awaiting_brain_decision'
    || input.status === 'blocked'
    || input.status === 'needs_input';
  const isActive = input.status === 'working' || input.status === 'in_audit' || input.status === 'passed';
  if (!isRework && !isVerdict && !isAttention && !isActive) return null;

  const findings = input.auditDetails?.findings ?? [];
  const findingsText = findings
    .map((f) => [f.severity, f.summary, f.location].filter(Boolean).join(': '))
    .filter(Boolean)
    .join(' ; ');

  let rawText = '';
  if (isRework && findingsText) {
    rawText = input.auditDetails?.summary
      ? `${findingsText} (${input.auditDetails.summary})`
      : findingsText;
  } else if (isVerdict) {
    rawText = input.auditDetails?.summary?.trim()
      || findingsText
      || input.auditDetails?.reason?.trim()
      || input.overviewNoticeText?.trim()
      || input.rawPreviewNotice?.trim()
      || '';
  } else {
    rawText = input.auditDetails?.reason?.trim()
      || input.auditDetails?.summary?.trim()
      || input.overviewNoticeText?.trim()
      || input.rawPreviewNotice?.trim()
      || '';
  }

  if (!rawText) return null;
  return {
    taskId: input.taskId,
    title: input.title,
    rawText,
    ...(input.status ? { status: input.status } : {}),
    ...(typeof input.round === 'number' ? { round: input.round } : {}),
    ...(input.locale ? { locale: input.locale } : {}),
  };
}

export function useTaskProSummaryCacheRevision(enabled: boolean): number {
  const [rev, setRev] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    return subscribeNativeProTaskSummaryCache(() => setRev((n) => n + 1));
  }, [enabled]);
  return rev;
}

export function useTaskProSummaryText(args: NativeProTaskSummaryArgs | null, enabled: boolean): string | null {
  const rev = useTaskProSummaryCacheRevision(enabled && Boolean(args));
  void rev;
  if (!enabled || !args) return null;
  return getCachedNativeProTaskSummary(args);
}

function taskPriorityScore(status?: string, flags?: readonly string[]): number {
  if (status === 'rework') return 4;
  if (
    flags?.includes('blocked')
    || flags?.includes('needs_input')
    || status === 'awaiting_brain_decision'
    || status === 'blocked'
    || status === 'needs_input'
  ) {
    return 3;
  }
  if (status === 'working' || status === 'in_audit' || status === 'awaiting_audit' || status === 'passed') {
    return 2;
  }
  return 1;
}

export function collectTaskPrewarmArgs(input: {
  taskId: string;
  title: string;
  lastAudit?: GlobalTaskAuditSummary | null;
  liveSummary?: string | null;
  status?: string;
  flags?: readonly string[];
  round?: number;
  locale?: string;
}): NativeProTaskSummaryArgs[] {
  const out: NativeProTaskSummaryArgs[] = [];
  const auditArgs = buildTaskProAuditArgs(input);
  if (auditArgs) out.push(auditArgs);
  const liveArgs = buildTaskProLiveArgs(input);
  if (liveArgs) out.push(liveArgs);
  return out;
}

export function prewarmGlobalTaskRows(
  rows: ReadonlyArray<{
    taskId: string;
    title: string;
    lastAudit?: GlobalTaskAuditSummary | null;
    liveSummary?: string | null;
    status?: string;
    flags?: readonly string[];
    round?: number;
    updatedAt?: number;
    isTerminal?: boolean;
  }>,
  locale: string,
  options?: { isSnapshot?: boolean; maxItems?: number },
): void {
  if (!isNativeProTaskSummarySupported()) return;
  const maxItems = options?.maxItems ?? MAX_SNAPSHOT_PREWARM_BURST;
  const prioritized = rows
    .filter((row) => !(options?.isSnapshot && row.isTerminal))
    .map((row) => ({
      row,
      score: taskPriorityScore(row.status, row.flags),
      updatedAt: Number.isFinite(row.updatedAt) ? Number(row.updatedAt) : 0,
    }))
    .sort((a, b) => (b.score - a.score) || (b.updatedAt - a.updatedAt));

  let triggered = 0;
  for (const { row } of prioritized) {
    const candidates = collectTaskPrewarmArgs({ ...row, locale });
    for (const args of candidates) {
      if (getCachedNativeProTaskSummary(args) !== null) continue;
      const key = buildTaskSummaryFingerprint(args);
      if (seenPrewarmFingerprints.has(key)) continue;
      if (triggered >= maxItems) {
        if (options?.isSnapshot && row.isTerminal) rememberPrewarmFingerprint(key);
        continue;
      }
      prewarmOnceByFingerprint(args);
      triggered += 1;
    }
  }
}

export function triggerGlobalTaskRowsPrewarmIfUnlocked(
  rows: ReadonlyArray<Pick<GlobalTaskSummaryRow, 'taskId' | 'title' | 'lastAudit' | 'liveSummary' | 'status' | 'flags' | 'round' | 'updatedAt' | 'isTerminal'>>,
  options?: { isSnapshot?: boolean; maxItems?: number },
): void {
  if (rows.length === 0 || !isNativeProTaskSummarySupported()) return;
  const locale = resolveTaskProSummaryLocale();
  void isNativeProUnlocked().then((unlocked) => {
    if (!unlocked) return;
    prewarmGlobalTaskRows(rows, locale, options);
  }).catch(() => {});
}

export function scheduleTaskEventChipPrewarm(
  args: NativeProTaskSummaryArgs | null,
  meta: { isRework: boolean; isAttention: boolean; isNonTerminal: boolean; timestamp?: number },
): void {
  if (!args || !isNativeProTaskSummarySupported()) return;
  if (getCachedNativeProTaskSummary(args) !== null) return;
  const key = buildTaskSummaryFingerprint(args);
  if (seenPrewarmFingerprints.has(key)) return;
  const score = meta.isRework ? 4 : meta.isAttention ? 3 : meta.isNonTerminal ? 2 : 1;
  if (!pendingChipCandidates.some((item) => item.key === key)) {
    pendingChipCandidates.push({
      key,
      args,
      score,
      timestamp: typeof meta.timestamp === 'number' && Number.isFinite(meta.timestamp) ? meta.timestamp : 0,
    });
  }
  if (chipFlushScheduled) return;
  chipFlushScheduled = true;
  queueMicrotask(() => {
    chipFlushScheduled = false;
    const batch = pendingChipCandidates.splice(0, pendingChipCandidates.length);
    if (batch.length === 0 || !isNativeProTaskSummarySupported()) return;
    batch.sort((a, b) => (b.score - a.score) || (b.timestamp - a.timestamp));
    const isBulkReplay = batch.length > MAX_CHIP_PREWARM_PER_BATCH;
    const limit = isBulkReplay ? MAX_CHIP_PREWARM_PER_BATCH : batch.length;
    for (let i = 0; i < batch.length; i += 1) {
      const item = batch[i]!;
      if (i < limit) {
        prewarmOnceByFingerprint(item.args);
      } else if (isBulkReplay && item.score <= 2) {
        rememberPrewarmFingerprint(item.key);
      }
    }
  });
}
