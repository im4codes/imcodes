import { TASK_PAIR_STATUSES, type TaskPairStatus } from '@shared/task-pair.js';
import { normalizeTaskPairEventVerb } from './task-pair-event-action.js';
import type { TaskPairMergedEventEntry } from './task-pair-progression.js';

function isValidTaskPairStatus(value: unknown): value is TaskPairStatus {
  return typeof value === 'string' && (TASK_PAIR_STATUSES as readonly string[]).includes(value);
}

function readFiniteRound(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Resolve total rework count (`R<n>`) for a Task Pairs row or timeline card by
 * combining timeline `REWORK` events with round/delivery metadata.
 */
export function resolveTaskPairReworkCount(input: {
  eventsCount: number;
  status: string;
  auditRound: number;
  deliveryRound: number;
}): number {
  const eventsCount = Math.max(0, Number.isFinite(input.eventsCount) ? input.eventsCount : 0);
  const auditRound = Math.max(0, Number.isFinite(input.auditRound) ? input.auditRound : 0);
  const deliveryRound = Math.max(1, Number.isFinite(input.deliveryRound) ? input.deliveryRound : 1);
  const completedDeliveryRounds = Math.max(0, deliveryRound - 1);
  // Pre-audit / rework statuses in the current deliveryRound have not yet
  // opened or passed an audit for this deliveryRound, so only prior
  // deliveryRounds (deliveryRound - 1) count as completed clean audit passes.
  const preAuditOrRework = input.status === 'queued'
    || input.status === 'working'
    || input.status === 'awaiting_audit'
    || input.status === 'awaiting_brain_decision'
    || input.status === 'rework';
  const baselinePasses = preAuditOrRework ? completedDeliveryRounds : deliveryRound;
  const inferred = Math.max(input.status === 'rework' ? 1 : 0, auditRound - baselinePasses);
  return Math.max(eventsCount, inferred);
}

/**
 * Return true only when a `task_pair.event` `REWORK` timeline marker actually
 * took effect (an applied verdict or Brain reopen into `rework`), ignoring
 * rejected, held (`verdict_held`), or record-only markers while preserving
 * legacy test payloads that omit `effect` / `toStatus`.
 */
export function isAppliedReworkTimelineEvent(eventPayload: Record<string, unknown>): boolean {
  if (normalizeTaskPairEventVerb(eventPayload.verb) !== 'REWORK') return false;
  const judgement = typeof eventPayload.verdictJudgement === 'string'
    ? eventPayload.verdictJudgement.trim()
    : '';
  if (judgement === 'inconsistent' || judgement === 'missing_severity') return false;
  const toStatus = typeof eventPayload.toStatus === 'string'
    ? eventPayload.toStatus.trim()
    : '';
  if (toStatus && toStatus !== 'rework') return false;
  const effect = typeof eventPayload.effect === 'string'
    ? eventPayload.effect.trim().toLowerCase()
    : '';
  if (effect) {
    return effect === 'verdict' || effect === 'reopened';
  }
  return eventPayload.unusual !== true;
}

/**
 * Compute `R<n>` rework count across one or more merged timeline event entries
 * for a task-pair notification card, matching `TaskPairStatusPanel` semantics.
 */
export function resolveTaskPairMergedReworkCount(
  entries: readonly Pick<TaskPairMergedEventEntry, 'eventId' | 'payload'>[],
): number {
  let eventsCount = 0;
  let status = '';
  let auditRound = 0;
  let deliveryRound = 1;
  let foundStatus = false;
  let foundAuditRound = false;
  let foundDeliveryRound = false;
  const seenEventIds = new Set<string>();

  for (const entry of entries) {
    const id = typeof entry.eventId === 'string' ? entry.eventId.trim() : '';
    if (id) {
      if (seenEventIds.has(id)) continue;
      seenEventIds.add(id);
    }
    if (isAppliedReworkTimelineEvent(entry.payload)) {
      eventsCount += 1;
    }
  }

  for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
    const payload = entries[idx]!.payload;
    const isUnappliedRework = normalizeTaskPairEventVerb(payload.verb) === 'REWORK'
      && !isAppliedReworkTimelineEvent(payload);

    if (!foundStatus && isValidTaskPairStatus(payload.toStatus)) {
      if (!(isUnappliedRework && payload.toStatus === 'rework')) {
        status = payload.toStatus;
        foundStatus = true;
      }
    }
    if (!foundAuditRound) {
      const round = readFiniteRound(payload.round);
      if (round !== undefined) {
        auditRound = Math.max(0, round);
        foundAuditRound = true;
      }
    }
    if (!foundDeliveryRound) {
      const delivery = readFiniteRound(payload.deliveryRound);
      if (delivery !== undefined) {
        deliveryRound = Math.max(1, delivery);
        foundDeliveryRound = true;
      }
    }
    if (foundStatus && foundAuditRound && foundDeliveryRound) break;
  }

  return resolveTaskPairReworkCount({
    eventsCount,
    status,
    auditRound,
    deliveryRound,
  });
}
