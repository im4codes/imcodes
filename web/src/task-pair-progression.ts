import {
  TASK_PAIR_NOTICE_VERB,
  TASK_PAIR_STATUSES,
  TASK_PAIR_TERMINAL_STATUSES,
  type TaskPairEventPayload,
  type TaskPairStatus,
} from '@shared/task-pair.js';
import { taskPairWaitKind, type TaskPairScheduling } from '@shared/task-pair-suspension.js';
import { normalizeTaskPairEventVerb } from './task-pair-event-action.js';

export interface TaskPairMergedEventEntry {
  eventId: string;
  payload: Record<string, unknown>;
  ts?: number;
}

export interface TaskPairProgressionStep {
  key: string;
  label: string;
  badgeClass: string;
  status?: TaskPairStatus;
  isRework: boolean;
  isPassed: boolean;
  isPaused: boolean;
  p0Count?: number;
  p0Delta?: number;
}

export type TaskPairProgressionTrailEntry =
  | { key: string; kind: 'step'; step: TaskPairProgressionStep }
  | { key: string; kind: 'ellipsis' };

export interface TaskPairProgressionModel {
  rawCount: number;
  hasRework: boolean;
  trail: TaskPairProgressionTrailEntry[];
  latest: TaskPairProgressionStep;
}

type TranslateFn = (key: string, opts?: Record<string, unknown>) => string;

const SKIPPABLE_REWORK_INTERMEDIATE_STATUSES = new Set<TaskPairStatus>([
  'queued',
  'working',
  'in_audit',
  'awaiting_audit',
]);

const MAX_DISPLAYED_REWORK_ROUNDS = 3;
const HEADER_PREFIX_RE = /^\s*\[IM\.codes task\b[^\]]*\]\s*/u;
const ANCHORED_VERDICT_LINE_RE = /^\s*Auditor\s+\S+\s+verdict:\s*(PASS|REWORK)\b(.*)$/iu;
const NOTICE_LEAD_P0_RE = /(?:^|[\s,(;])p0\s*(?::|=)\s*(\d+)\b/iu;
const NOTICE_LEAD_BLOCKING_RE = /(?:^|[\s,(;])blocking\s*(?::|=)\s*(P[0-4](?:\s*,\s*P[0-4])*)/iu;

function isTaskPairStatus(value: unknown): value is TaskPairStatus {
  return typeof value === 'string' && (TASK_PAIR_STATUSES as readonly string[]).includes(value);
}

function finiteNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

function extractNoticeVerdictSegments(
  itemPayload: Record<string, unknown>,
  isRework: boolean,
  isPassed: boolean,
): string[] {
  const rawNotice = typeof itemPayload.noticeText === 'string'
    ? itemPayload.noticeText
    : typeof itemPayload.rawText === 'string'
      ? itemPayload.rawText.replace(HEADER_PREFIX_RE, '')
      : '';
  if (!rawNotice) return [];
  const lines = rawNotice.split(/\r?\n/u, 2);
  const leadLine = lines[0] ?? '';
  const segments = [leadLine];
  if ((isRework || isPassed) && lines[1]) {
    const verdictMatch = lines[1].match(ANCHORED_VERDICT_LINE_RE);
    const expectedVerb = isRework ? 'REWORK' : 'PASS';
    if (verdictMatch && verdictMatch[1]!.toUpperCase() === expectedVerb && verdictMatch[2]) {
      segments.push(verdictMatch[2]);
    }
  }
  return segments;
}

function resolveStatusDisplay(t: TranslateFn, itemPayload: Record<string, unknown>) {
  const itemEvent = itemPayload as Partial<TaskPairEventPayload>;
  const itemVerb = normalizeTaskPairEventVerb(itemEvent.verb);
  const status = isTaskPairStatus(itemEvent.toStatus) ? itemEvent.toStatus : undefined;
  const isTerminal = status ? TASK_PAIR_TERMINAL_STATUSES.includes(status) : false;
  const waitKind = taskPairWaitKind({
    scheduling: itemEvent.scheduling as TaskPairScheduling | undefined,
    status,
  });
  const isPaused = itemVerb === 'PAUSE'
    || (!isTerminal && (waitKind === 'paused' || (itemVerb !== 'QUEUE' && waitKind === 'waiting_dependencies')));
  const isResume = itemVerb === 'RESUME' && !isPaused;
  const label = isPaused
    ? t('taskPair.status.paused')
    : status
      ? t(`taskPair.status.${status}`)
      : itemVerb === TASK_PAIR_NOTICE_VERB
        ? t('taskPair.card_notice_status')
        : t('taskPair.card_unknown_status');
  const badgeClass = isPaused ? 'paused' : (status ?? 'unknown');
  return { status, label, badgeClass, itemVerb, itemEvent, isPaused, isResume };
}

function extractBlockingIncludesP0(
  itemEvent: Partial<TaskPairEventPayload>,
  verdictSegments: readonly string[],
): boolean {
  if (Array.isArray(itemEvent.blocking) && itemEvent.blocking.length > 0) {
    return itemEvent.blocking.includes('P0');
  }
  for (const segment of verdictSegments) {
    const match = segment.match(NOTICE_LEAD_BLOCKING_RE);
    if (match) {
      const levels = match[1]!
        .split(',')
        .map((level) => level.trim().toUpperCase())
        .filter(Boolean);
      if (levels.length > 0) return levels.includes('P0');
    }
  }
  return true;
}

function extractExplicitVerdictP0(
  itemEvent: Partial<TaskPairEventPayload>,
  verdictSegments: readonly string[],
  isRework: boolean,
  isPassed: boolean,
): number | undefined {
  if (!isRework && !isPassed) return undefined;

  const counts = itemEvent.severityCounts as Record<string, unknown> | undefined;
  if (counts && typeof counts === 'object') {
    const fromUpper = finiteNonNegativeInt(counts.P0);
    if (fromUpper !== undefined) return fromUpper;
    const fromLower = finiteNonNegativeInt(counts.p0);
    if (fromLower !== undefined) return fromLower;
  }

  const lastAudit = itemEvent.lastAudit;
  if (lastAudit && typeof lastAudit === 'object') {
    const expectedVerb = isRework ? 'REWORK' : 'PASS';
    if (lastAudit.verb === expectedVerb) {
      const fromSummary = finiteNonNegativeInt(lastAudit.counts?.p0);
      if (fromSummary !== undefined) return fromSummary;
    }
  }

  for (const segment of verdictSegments) {
    const match = segment.match(NOTICE_LEAD_P0_RE);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
    }
  }

  return undefined;
}

interface RawProgressionStep {
  label: string;
  badgeClass: string;
  status?: TaskPairStatus;
  isRework: boolean;
  isPassed: boolean;
  isPaused: boolean;
  isResume: boolean;
  explicitP0?: number;
  round?: number;
  deliveryRound?: number;
  isNextRoundReset: boolean;
  verdictHeld: boolean;
  blockingIncludesP0: boolean;
  p0Count?: number;
  p0Delta?: number;
}

function isSameReworkRound(prev: RawProgressionStep, curr: RawProgressionStep): boolean {
  if (prev.round !== undefined && curr.round !== undefined && prev.round !== curr.round) {
    return false;
  }
  if (prev.explicitP0 !== undefined && curr.explicitP0 !== undefined && prev.explicitP0 !== curr.explicitP0) {
    return false;
  }
  return true;
}

/**
 * Build the collapsed header status progression for a TaskPairEventChip.
 *
 * Non-rework tasks preserve `[first] -> ... -> [prev] -> [latest]` when steps > 3.
 * When any rework round is present, intermediate noise (`queued`, `working`,
 * `in_audit`, `awaiting_audit`, and non-verdict `RESUME` echoes) is omitted with
 * `...`, key verdict/pause/terminal transitions are preserved (capping rework
 * rounds to 3), and P0 counts plus round-over-round deltas are attached to
 * verdict steps when available.
 */
export function buildTaskPairProgression(
  mergedList: readonly TaskPairMergedEventEntry[],
  t: TranslateFn,
): TaskPairProgressionModel {
  const rawSteps: RawProgressionStep[] = [];

  for (const entry of mergedList) {
    const {
      status,
      label,
      badgeClass,
      itemVerb,
      itemEvent,
      isPaused,
      isResume,
    } = resolveStatusDisplay(t, entry.payload);
    // Scheduling projections (PAUSE / RESUME) keep the prior lifecycle toStatus
    // and inherit lastVerdict counts; never treat them as new audit verdicts.
    const isRework = !isPaused && !isResume && (status === 'rework' || (!status && itemVerb === 'REWORK'));
    const isPassed = !isPaused && !isResume && (status === 'passed' || (!status && itemVerb === 'PASS'));
    const verdictSegments = extractNoticeVerdictSegments(entry.payload, isRework, isPassed);
    const explicitP0 = extractExplicitVerdictP0(itemEvent, verdictSegments, isRework, isPassed);
    const round = typeof itemEvent.round === 'number' && Number.isFinite(itemEvent.round)
      ? Math.trunc(itemEvent.round)
      : undefined;
    const deliveryRound = typeof itemEvent.deliveryRound === 'number' && Number.isFinite(itemEvent.deliveryRound)
      ? Math.trunc(itemEvent.deliveryRound)
      : undefined;
    const isNextRoundReset = itemVerb === 'NEXT_ROUND';
    const verdictHeld = itemEvent.verdictJudgement === 'inconsistent' || itemEvent.verdictJudgement === 'missing_severity';
    const blockingIncludesP0 = extractBlockingIncludesP0(itemEvent, verdictSegments);

    const candidate: RawProgressionStep = {
      label,
      badgeClass,
      status,
      isRework,
      isPassed,
      isPaused,
      isResume,
      explicitP0,
      round,
      deliveryRound,
      isNextRoundReset,
      verdictHeld,
      blockingIncludesP0,
    };

    const prev = rawSteps[rawSteps.length - 1];
    if (prev && prev.badgeClass === candidate.badgeClass && prev.label === candidate.label) {
      if (prev.isRework && candidate.isRework) {
        if (isSameReworkRound(prev, candidate)) {
          if (candidate.explicitP0 !== undefined) prev.explicitP0 = candidate.explicitP0;
          if (prev.round === undefined && candidate.round !== undefined) prev.round = candidate.round;
          if (candidate.isNextRoundReset) prev.isNextRoundReset = true;
          continue;
        }
      } else if (prev.isPaused === candidate.isPaused && prev.isResume === candidate.isResume) {
        if (candidate.explicitP0 !== undefined) prev.explicitP0 = candidate.explicitP0;
        if (candidate.isNextRoundReset) prev.isNextRoundReset = true;
        continue;
      }
    }

    rawSteps.push(candidate);
  }

  let hasSeenRework = false;
  let prevVerdictP0: number | undefined;
  let prevDeliveryRound: number | undefined;

  for (const step of rawSteps) {
    if (
      step.isNextRoundReset
      || (step.deliveryRound !== undefined && prevDeliveryRound !== undefined && step.deliveryRound !== prevDeliveryRound)
    ) {
      prevVerdictP0 = undefined;
    }
    if (step.deliveryRound !== undefined) {
      prevDeliveryRound = step.deliveryRound;
    }

    if (step.isRework) {
      hasSeenRework = true;
      step.p0Count = step.explicitP0;
      if (step.p0Count !== undefined && prevVerdictP0 !== undefined) {
        step.p0Delta = step.p0Count - prevVerdictP0;
      }
      prevVerdictP0 = step.p0Count;
    } else if (step.isPassed && hasSeenRework) {
      let resolvedP0 = step.explicitP0;
      if (resolvedP0 === undefined && prevVerdictP0 !== undefined && !step.verdictHeld && step.blockingIncludesP0) {
        resolvedP0 = 0;
      }
      step.p0Count = resolvedP0;
      if (step.p0Count !== undefined && prevVerdictP0 !== undefined) {
        step.p0Delta = step.p0Count - prevVerdictP0;
      }
      prevVerdictP0 = step.p0Count;
    }
  }

  const toPublicStep = (step: RawProgressionStep, key: string): TaskPairProgressionStep => ({
    key,
    label: step.label,
    badgeClass: step.badgeClass,
    status: step.status,
    isRework: step.isRework,
    isPassed: step.isPassed,
    isPaused: step.isPaused,
    p0Count: step.p0Count,
    p0Delta: step.p0Delta,
  });

  const rawCount = rawSteps.length;
  const hasRework = hasSeenRework;
  const latestRaw = rawSteps[rawCount - 1]!;

  if (!hasRework) {
    const latest = toPublicStep(latestRaw, `step-${rawCount - 1}`);
    const trail: TaskPairProgressionTrailEntry[] = rawCount > 3
      ? [
          { key: 'step-first', kind: 'step', step: toPublicStep(rawSteps[0]!, 'step-first') },
          { key: 'step-ellipsis', kind: 'ellipsis' },
          { key: 'step-prev', kind: 'step', step: toPublicStep(rawSteps[rawCount - 2]!, 'step-prev') },
        ]
      : rawSteps.slice(0, -1).map((step, index) => ({
          key: `step-${index}`,
          kind: 'step',
          step: toPublicStep(step, `step-${index}`),
        }));
    return { rawCount, hasRework: false, trail, latest };
  }

  const lastIndex = rawCount - 1;
  const keyIndices: number[] = [];
  for (let idx = 0; idx < rawCount; idx += 1) {
    const step = rawSteps[idx]!;
    const isLatest = idx === lastIndex;
    const isKeyStatus = step.isPaused
      || (!step.isResume && step.status !== undefined && !SKIPPABLE_REWORK_INTERMEDIATE_STATUSES.has(step.status));
    if (isLatest || isKeyStatus) {
      keyIndices.push(idx);
    }
  }

  const hadLeadingSkipped = keyIndices.length > 0 && keyIndices[0]! > 0;
  const reworkKeyPositions = keyIndices
    .map((rawIdx, keyPos) => (rawSteps[rawIdx]!.isRework ? keyPos : -1))
    .filter((pos) => pos >= 0);

  const selectedEntries: TaskPairProgressionTrailEntry[] = [];
  if (hadLeadingSkipped) {
    selectedEntries.push({ key: 'ellipsis-leading', kind: 'ellipsis' });
  }

  if (reworkKeyPositions.length > MAX_DISPLAYED_REWORK_ROUNDS) {
    const firstReworkPos = reworkKeyPositions[0]!;
    const prevReworkPos = reworkKeyPositions[reworkKeyPositions.length - 2]!;
    for (let pos = 0; pos <= firstReworkPos; pos += 1) {
      const rawIdx = keyIndices[pos]!;
      selectedEntries.push({
        key: `step-${rawIdx}`,
        kind: 'step',
        step: toPublicStep(rawSteps[rawIdx]!, `step-${rawIdx}`),
      });
    }
    selectedEntries.push({ key: 'ellipsis-rework', kind: 'ellipsis' });
    for (let pos = prevReworkPos; pos < keyIndices.length; pos += 1) {
      const rawIdx = keyIndices[pos]!;
      selectedEntries.push({
        key: `step-${rawIdx}`,
        kind: 'step',
        step: toPublicStep(rawSteps[rawIdx]!, `step-${rawIdx}`),
      });
    }
  } else {
    for (const rawIdx of keyIndices) {
      selectedEntries.push({
        key: `step-${rawIdx}`,
        kind: 'step',
        step: toPublicStep(rawSteps[rawIdx]!, `step-${rawIdx}`),
      });
    }
  }

  const lastSelected = selectedEntries[selectedEntries.length - 1];
  const latest = lastSelected && lastSelected.kind === 'step'
    ? lastSelected.step
    : toPublicStep(latestRaw, `step-${lastIndex}`);
  const trail = lastSelected && lastSelected.kind === 'step'
    ? selectedEntries.slice(0, -1)
    : selectedEntries;

  return { rawCount, hasRework: true, trail, latest };
}
