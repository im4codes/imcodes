import { useEffect, useState } from 'preact/hooks';
import type { GlobalTaskAuditSummary, GlobalTaskSummaryRow } from '@shared/global-task-mode.js';
import type { parseTaskPairAuditDetails } from '@shared/task-pair-notification.js';
import {
  buildTaskSummaryFingerprint,
  getCachedNativeProTaskSummary,
  isNativeProTaskSummarySupported,
  isNativeProUnlocked,
  isNativeProUnlockedCached,
  prewarmNativeProTaskSummary,
  registerNativeProTaskSummaryResetHook,
  subscribeNativeProTaskSummaryCache,
  type NativeProPrewarmOptions,
  type NativeProPrewarmOutcome,
  type NativeProTaskSummaryArgs,
} from './pro-extension.js';

const MAX_SUPPRESSED_REPLAY_KEYS = 512;
const MAX_SNAPSHOT_PREWARM_BURST = 3;
const MAX_CHIP_PREWARM_PER_BATCH = 2;
const MAX_CHIP_PREWARM_PER_WINDOW = 3;
const CHIP_PREWARM_WINDOW_MS = 15_000;
const CHIP_PREWARM_COALESCE_MS = 80;

const suppressedReplayChipKeys = new Set<string>();
const recentChipPrewarmTimestamps: number[] = [];
let taskModeSurfaceMountedCount = 0;

export function setTaskModeSurfaceActive(active: boolean): () => void {
  if (!active) return () => {};
  taskModeSurfaceMountedCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    taskModeSurfaceMountedCount = Math.max(0, taskModeSurfaceMountedCount - 1);
  };
}

export function isTaskModeSurfaceActive(): boolean {
  return taskModeSurfaceMountedCount > 0;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function isUrgentTaskPrewarmRow(row: { status?: string; flags?: readonly string[] }): boolean {
  return Boolean(
    row.status === 'rework'
    || row.status === 'awaiting_brain_decision'
    || row.status === 'blocked'
    || row.status === 'needs_input'
    || row.flags?.includes('blocked')
    || row.flags?.includes('needs_input'),
  );
}

interface ChipPrewarmCandidate {
  id: number;
  key: string;
  args: NativeProTaskSummaryArgs;
  score: number;
  timestamp: number;
  shouldStart?: () => boolean;
}

const activeChipWaitersById = new Map<number, { cancel: () => void }>();

let nextChipCandidateId = 1;
let pendingChipCandidates: ChipPrewarmCandidate[] = [];
let chipFlushTimer: ReturnType<typeof setTimeout> | null = null;

registerNativeProTaskSummaryResetHook(() => {
  suppressedReplayChipKeys.clear();
  recentChipPrewarmTimestamps.length = 0;
  taskModeSurfaceMountedCount = 0;
  pendingChipCandidates = [];
  if (chipFlushTimer !== null) {
    clearTimeout(chipFlushTimer);
    chipFlushTimer = null;
  }
});

function rememberSuppressedReplayKey(key: string): void {
  if (suppressedReplayChipKeys.has(key)) return;
  if (suppressedReplayChipKeys.size >= MAX_SUPPRESSED_REPLAY_KEYS) {
    const oldest = suppressedReplayChipKeys.values().next().value;
    if (oldest !== undefined) suppressedReplayChipKeys.delete(oldest);
  }
  suppressedReplayChipKeys.add(key);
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

export function buildTaskProLivePrewarmArgs(input: {
  taskId: string;
  title: string;
  liveSummary?: string | null;
  lastAudit?: GlobalTaskAuditSummary | null;
  status?: string;
  round?: number;
  locale?: string;
}): NativeProTaskSummaryArgs | null {
  const raw = typeof input.liveSummary === 'string' ? input.liveSummary.trim() : '';
  if (!raw) return null;
  if (input.lastAudit?.summary && raw === input.lastAudit.summary.trim()) return null;
  return {
    taskId: input.taskId,
    title: input.title,
    rawText: input.liveSummary!,
    ...(input.status ? { status: input.status } : {}),
    ...(typeof input.round === 'number' ? { round: input.round } : {}),
    ...(input.locale ? { locale: input.locale } : {}),
  };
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
  const liveArgs = buildTaskProLivePrewarmArgs(input);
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
  options?: {
    isSnapshot?: boolean;
    maxItems?: number;
    onRowSettled?: (taskId: string, outcome: NativeProPrewarmOutcome) => void;
  } & NativeProPrewarmOptions,
): void {
  if (
    isDocumentHidden()
    || options?.signal?.aborted
    || (options?.shouldStart && !options.shouldStart())
    || !isNativeProTaskSummarySupported()
    || isNativeProUnlockedCached() === false
  ) {
    return;
  }
  const maxItems = options?.maxItems ?? MAX_SNAPSHOT_PREWARM_BURST;
  const prioritized = rows
    .filter((row) => !(options?.isSnapshot && row.isTerminal))
    .map((row) => ({
      row,
      score: taskPriorityScore(row.status, row.flags),
      updatedAt: Number.isFinite(row.updatedAt) ? Number(row.updatedAt) : 0,
    }))
    .sort((a, b) => (b.score - a.score) || (b.updatedAt - a.updatedAt));

  const batchSeen = new Set<string>();
  const basePrewarmOpts: NativeProPrewarmOptions = {
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.shouldStart ? { shouldStart: options.shouldStart } : {}),
  };
  let triggered = 0;
  for (const { row } of prioritized) {
    const candidates = collectTaskPrewarmArgs({ ...row, locale });
    const pendingArgs: NativeProTaskSummaryArgs[] = [];
    for (const args of candidates) {
      if (getCachedNativeProTaskSummary(args) !== null) continue;
      const key = buildTaskSummaryFingerprint(args);
      if (batchSeen.has(key)) continue;
      batchSeen.add(key);
      if (triggered >= maxItems) continue;
      pendingArgs.push(args);
      triggered += 1;
    }
    if (pendingArgs.length === 0) {
      if (candidates.length === 0 || candidates.every((args) => getCachedNativeProTaskSummary(args) !== null)) {
        options?.onRowSettled?.(row.taskId, 'cached');
      }
      continue;
    }
    let remaining = pendingArgs.length;
    let anyAborted = false;
    let anyFailed = false;
    const onArgSettled = options?.onRowSettled
      ? (outcome: NativeProPrewarmOutcome) => {
          if (outcome === 'aborted') anyAborted = true;
          else if (outcome === 'failed') anyFailed = true;
          remaining -= 1;
          if (remaining === 0) {
            options.onRowSettled?.(row.taskId, anyAborted ? 'aborted' : anyFailed ? 'failed' : 'summarized');
          }
        }
      : undefined;
    for (const args of pendingArgs) {
      prewarmNativeProTaskSummary(args, onArgSettled ? { ...basePrewarmOpts, onSettled: onArgSettled } : basePrewarmOpts);
    }
  }
}

export function triggerGlobalTaskRowsPrewarmIfUnlocked(
  rows: ReadonlyArray<Pick<GlobalTaskSummaryRow, 'taskId' | 'title' | 'lastAudit' | 'liveSummary' | 'status' | 'flags' | 'round' | 'updatedAt' | 'isTerminal'>>,
  options?: { isSnapshot?: boolean; maxItems?: number },
): void {
  if (rows.length === 0 || isDocumentHidden() || !isNativeProTaskSummarySupported() || isNativeProUnlockedCached() === false) return;
  const surfaceActive = isTaskModeSurfaceActive();
  // Never fire speculative snapshot prewarm batches when Task Mode is closed.
  if (options?.isSnapshot && !surfaceActive) return;
  const targetRows = surfaceActive ? rows : rows.filter(isUrgentTaskPrewarmRow);
  if (targetRows.length === 0) return;
  const locale = resolveTaskProSummaryLocale();
  const hasUrgent = targetRows.some(isUrgentTaskPrewarmRow);
  void isNativeProUnlocked().then((unlocked) => {
    if (!unlocked || isNativeProUnlockedCached() !== true || isDocumentHidden()) return;
    if (options?.isSnapshot && !isTaskModeSurfaceActive()) return;
    prewarmGlobalTaskRows(targetRows, locale, {
      ...options,
      shouldStart: () => (
        !isDocumentHidden()
        && (options?.isSnapshot
          ? isTaskModeSurfaceActive()
          : (isTaskModeSurfaceActive() || hasUrgent))
      ),
    });
  }).catch(() => {});
}

export function scheduleTaskEventChipPrewarm(
  args: NativeProTaskSummaryArgs | null,
  meta: {
    isRework: boolean;
    isAttention: boolean;
    isNonTerminal: boolean;
    timestamp?: number;
    shouldStart?: () => boolean;
  },
): () => void {
  if (!args || isDocumentHidden() || !isNativeProTaskSummarySupported() || isNativeProUnlockedCached() === false) {
    return () => {};
  }
  if (!meta.isRework && !meta.isAttention && !meta.isNonTerminal) return () => {};
  if (meta.shouldStart && !meta.shouldStart()) return () => {};
  if (getCachedNativeProTaskSummary(args) !== null) return () => {};
  const key = buildTaskSummaryFingerprint(args);
  if (suppressedReplayChipKeys.has(key)) return () => {};
  const score = meta.isRework ? 4 : meta.isAttention ? 3 : meta.isNonTerminal ? 2 : 1;
  const id = nextChipCandidateId++;
  pendingChipCandidates.push({
    id,
    key,
    args,
    score,
    timestamp: typeof meta.timestamp === 'number' && Number.isFinite(meta.timestamp) ? meta.timestamp : 0,
    shouldStart: meta.shouldStart,
  });
  if (chipFlushTimer === null) {
    chipFlushTimer = setTimeout(() => {
      chipFlushTimer = null;
      const rawBatch = pendingChipCandidates.splice(0, pendingChipCandidates.length);
      if (rawBatch.length === 0 || isDocumentHidden() || !isNativeProTaskSummarySupported() || isNativeProUnlockedCached() !== true) return;

      const deduped = new Map<string, {
        key: string;
        args: NativeProTaskSummaryArgs;
        score: number;
        timestamp: number;
        ids: number[];
        checks: Array<(() => boolean) | undefined>;
      }>();
      for (const item of rawBatch) {
        if (item.shouldStart && !item.shouldStart()) continue;
        const existing = deduped.get(item.key);
        if (existing) {
          existing.score = Math.max(existing.score, item.score);
          existing.timestamp = Math.max(existing.timestamp, item.timestamp);
          existing.ids.push(item.id);
          existing.checks.push(item.shouldStart);
        } else {
          deduped.set(item.key, {
            key: item.key,
            args: item.args,
            score: item.score,
            timestamp: item.timestamp,
            ids: [item.id],
            checks: [item.shouldStart],
          });
        }
      }
      const batch = Array.from(deduped.values());
      if (batch.length === 0) return;

      const nowTs = Date.now();
      while (recentChipPrewarmTimestamps.length > 0 && nowTs - recentChipPrewarmTimestamps[0]! >= CHIP_PREWARM_WINDOW_MS) {
        recentChipPrewarmTimestamps.shift();
      }
      const remainingWindowQuota = Math.max(0, MAX_CHIP_PREWARM_PER_WINDOW - recentChipPrewarmTimestamps.length);
      const maxBatch = Math.min(MAX_CHIP_PREWARM_PER_BATCH, remainingWindowQuota);
      if (maxBatch === 0) return;
      batch.sort((a, b) => (b.score - a.score) || (b.timestamp - a.timestamp));
      const isBulkReplay = batch.length > MAX_CHIP_PREWARM_PER_BATCH;
      const limit = Math.min(batch.length, maxBatch);
      for (let i = 0; i < batch.length; i += 1) {
        const item = batch[i]!;
        if (i < limit) {
          recentChipPrewarmTimestamps.push(nowTs);
          const checks = item.checks;
          const activeIds = new Set(item.ids);
          const controller = new AbortController();
          for (const itemId of item.ids) {
            activeChipWaitersById.set(itemId, {
              cancel: () => {
                activeIds.delete(itemId);
                activeChipWaitersById.delete(itemId);
                if (activeIds.size === 0) controller.abort();
              },
            });
          }
          prewarmNativeProTaskSummary(item.args, {
            signal: controller.signal,
            shouldStart: () => !controller.signal.aborted && !isDocumentHidden() && checks.some((fn) => (fn ? fn() : true)),
            onSettled: () => {
              for (const itemId of item.ids) activeChipWaitersById.delete(itemId);
            },
          });
        } else if (isBulkReplay && item.score <= 2) {
          rememberSuppressedReplayKey(item.key);
        }
      }
    }, CHIP_PREWARM_COALESCE_MS);
  }
  return () => {
    activeChipWaitersById.get(id)?.cancel();
    const idx = pendingChipCandidates.findIndex((item) => item.id === id);
    if (idx >= 0) pendingChipCandidates.splice(idx, 1);
    if (pendingChipCandidates.length === 0 && chipFlushTimer !== null) {
      clearTimeout(chipFlushTimer);
      chipFlushTimer = null;
    }
  };
}
