import { TASK_PAIR_STATUSES, type TaskPairStatus } from '@shared/task-pair.js';
import { normalizeTaskPairEventVerb } from './task-pair-event-action.js';
import type { TaskPairMergedEventEntry } from './task-pair-progression.js';

const ATTEMPT_RESET_VERBS = new Set([
  'QUEUE',
  'DISPATCH',
  'STARTED',
  'WORKING',
  'READY_FOR_AUDIT',
  'PASS',
  'DONE',
  'NEXT_ROUND',
  'CANCEL',
  'BLOCKED',
  'NEEDS_INPUT',
]);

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

function isTextNotificationPayload(payload: Record<string, unknown>): boolean {
  return typeof payload.rawText === 'string' && payload.rawText.trim().length > 0;
}

function isEligibleTextReworkEvent(payload: Record<string, unknown>): boolean {
  if (!isTextNotificationPayload(payload)) return false;
  if (normalizeTaskPairEventVerb(payload.verb) !== 'REWORK') return false;
  if (payload.unusual === true) return false;
  const judgement = typeof payload.verdictJudgement === 'string'
    ? payload.verdictJudgement.trim()
    : '';
  if (judgement === 'inconsistent' || judgement === 'missing_severity') return false;
  const toStatus = typeof payload.toStatus === 'string'
    ? payload.toStatus.trim()
    : '';
  if (toStatus && toStatus !== 'rework') return false;
  const effect = typeof payload.effect === 'string'
    ? payload.effect.trim().toLowerCase()
    : '';
  return !effect || effect === 'recorded' || effect === 'verdict' || effect === 'reopened';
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
 * for a task-pair notification card, matching `TaskPairStatusPanel` semantics
 * while supporting legacy text-parsed notifications when no structured verdict
 * exists for the same round/attempt.
 */
export function resolveTaskPairMergedReworkCount(
  entries: readonly Pick<TaskPairMergedEventEntry, 'eventId' | 'payload'>[],
): number {
  const uniqueEntries: Pick<TaskPairMergedEventEntry, 'eventId' | 'payload'>[] = [];
  const seenEventIds = new Set<string>();
  for (const entry of entries) {
    const id = typeof entry.eventId === 'string' ? entry.eventId.trim() : '';
    if (id) {
      if (seenEventIds.has(id)) continue;
      seenEventIds.add(id);
    }
    uniqueEntries.push(entry);
  }

  let attempt = 0;
  const entryMeta = uniqueEntries.map((entry) => {
    const payload = entry.payload;
    const rawDelivery = readFiniteRound(payload.deliveryRound);
    const explicitDeliveryRound = rawDelivery !== undefined ? Math.max(1, rawDelivery) : undefined;
    const verb = normalizeTaskPairEventVerb(payload.verb) ?? '';
    if (verb !== 'REWORK' && ATTEMPT_RESET_VERBS.has(verb)) {
      attempt += 1;
    }
    const round = readFiniteRound(payload.round);
    return {
      payload,
      verb,
      isText: isTextNotificationPayload(payload),
      explicitDeliveryRound,
      round: round !== undefined ? Math.max(0, round) : undefined,
      attempt,
    };
  });

  // When a structured REWORK event (applied OR held/rejected) exists for the same
  // audit round (or same attempt when round is omitted), it is authoritative over
  // parser-emitted text echoes (`effect: 'recorded'`) even if the text echo omits
  // `deliveryRound` at the start of a truncated deliveryRound > 1 timeline window.
  const structuredReworks = entryMeta.filter((m) => !m.isText && m.verb === 'REWORK');
  const isSupersededTextRework = (m: (typeof entryMeta)[number]): boolean => {
    if (!m.isText || m.verb !== 'REWORK') return false;
    return structuredReworks.some((s) => {
      if (
        m.explicitDeliveryRound !== undefined
        && s.explicitDeliveryRound !== undefined
        && m.explicitDeliveryRound !== s.explicitDeliveryRound
      ) {
        return false;
      }
      if (m.round !== undefined && s.round !== undefined) return m.round === s.round;
      return s.attempt === m.attempt;
    });
  };

  let eventsCount = 0;
  for (const m of entryMeta) {
    if (m.isText) {
      if (isEligibleTextReworkEvent(m.payload) && !isSupersededTextRework(m)) {
        eventsCount += 1;
      }
    } else if (isAppliedReworkTimelineEvent(m.payload)) {
      eventsCount += 1;
    }
  }

  let status = '';
  let auditRound = 0;
  let deliveryRound = 1;
  let foundStatus = false;
  let foundAuditRound = false;
  let foundDeliveryRound = false;

  for (let idx = entryMeta.length - 1; idx >= 0; idx -= 1) {
    const m = entryMeta[idx]!;
    const payload = m.payload;
    const isSupersededOrUnappliedRework = m.verb === 'REWORK' && (
      isSupersededTextRework(m)
      || (!m.isText && !isAppliedReworkTimelineEvent(payload))
      || (m.isText && !isEligibleTextReworkEvent(payload))
    );

    if (!foundStatus && isValidTaskPairStatus(payload.toStatus)) {
      if (!(isSupersededOrUnappliedRework && payload.toStatus === 'rework')) {
        status = payload.toStatus;
        foundStatus = true;
      }
    }
    if (!foundAuditRound && m.round !== undefined && !isSupersededTextRework(m)) {
      auditRound = m.round;
      foundAuditRound = true;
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
