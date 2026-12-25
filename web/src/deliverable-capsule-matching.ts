import { DELIVERABLE_SOURCES, type DeliverableRecord } from '@shared/deliverables.js';
import { TASK_PAIR_AUTOMATION_KIND } from '@shared/task-pair.js';
import { parseTaskPairNotification } from '@shared/task-pair-notification.js';

export const MCP_EVENT_ANCHOR_TOLERANCE_MS = 1_500;

export interface LoadedTimelineRange {
  startTs: number;
  endTs: number;
  /** Optional monotonic access sequence for LRU eviction on finite fragments. */
  accessSeq?: number;
}

export function findCoveringTimelineRange(
  ts: number,
  ranges: readonly LoadedTimelineRange[],
): LoadedTimelineRange | null {
  for (const r of ranges) {
    if (ts >= r.startTs && ts <= r.endTs) return r;
  }
  return null;
}

export function isTimestampCoveredByRanges(
  ts: number,
  ranges: readonly LoadedTimelineRange[],
): boolean {
  return findCoveringTimelineRange(ts, ranges) !== null;
}

/**
 * Merge a newly loaded contiguous range into existing ranges WITHOUT ever
 * bridging across an unloaded gap. Keeps at most `maxFragments` finite ranges
 * by LRU access sequence (falling back to newest startTs when accessSeq is omitted)
 * plus any open-ended recent tail (`endTs === Infinity`).
 */
export function mergeLoadedTimelineRanges(
  existing: readonly LoadedTimelineRange[],
  added: LoadedTimelineRange,
  maxFragments = 16,
): LoadedTimelineRange[] {
  const combined = [...existing, added]
    .filter((r) => Number.isFinite(r.startTs) && (Number.isFinite(r.endTs) || r.endTs === Number.POSITIVE_INFINITY) && r.startTs <= r.endTs)
    .sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs);
  const merged: LoadedTimelineRange[] = [];
  for (const r of combined) {
    const prev = merged[merged.length - 1];
    if (prev && r.startTs <= prev.endTs) {
      prev.endTs = Math.max(prev.endTs, r.endTs);
      const nextSeq = Math.max(prev.accessSeq ?? -1, r.accessSeq ?? -1);
      if (nextSeq >= 0) prev.accessSeq = nextSeq;
    } else {
      merged.push({
        startTs: r.startTs,
        endTs: r.endTs,
        ...(r.accessSeq !== undefined ? { accessSeq: r.accessSeq } : {}),
      });
    }
  }
  const openTail = merged.filter((r) => r.endTs === Number.POSITIVE_INFINITY);
  let finite = merged.filter((r) => r.endTs !== Number.POSITIVE_INFINITY);
  if (finite.length > maxFragments) {
    const hasSeq = finite.some((r) => r.accessSeq !== undefined);
    if (hasSeq) {
      const keep = new Set(
        [...finite]
          .sort((a, b) => (b.accessSeq ?? -1) - (a.accessSeq ?? -1) || b.startTs - a.startTs)
          .slice(0, maxFragments),
      );
      finite = finite.filter((r) => keep.has(r));
    } else {
      finite = finite.slice(finite.length - maxFragments);
    }
  }
  return [...finite, ...openTail].sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs);
}

export function isDeliverableTurnBoundaryEvent(ev: {
  type: string;
  payload?: Record<string, unknown>;
}): boolean {
  return ev.type === 'user.message'
    && !(ev.payload?.automation === true && ev.payload?.automationKind === TASK_PAIR_AUTOMATION_KIND);
}

export function isQualifiedDeliverableReplyEvent(ev: {
  type: string;
  hidden?: boolean;
  payload?: Record<string, unknown>;
}): boolean {
  if (ev.hidden || ev.type !== 'assistant.text') return false;
  if (ev.payload?.taskPairNotification) return false;
  const text = typeof ev.payload?.text === 'string' ? ev.payload.text : '';
  if (parseTaskPairNotification(text)) return false;
  return text.trim().length > 0 || Boolean(ev.payload?.executionState);
}

export interface DeliverableTimelineAnchorItem {
  key: string;
  type: 'event' | 'assistant-block' | 'tool-group' | 'tool-activity' | 'supervision-status-run' | 'history-gap';
  eventId?: string;
  eventIds?: string[];
  eventType?: string;
  isTaskPairAutomation?: boolean;
  isTaskPairTimelineEvent?: boolean;
  isTaskPairNotification?: boolean;
  hasLinkedEvents?: boolean;
  ts?: number;
  lastTs?: number;
}

export interface DeliverableTimelineEventRef {
  eventId: string;
  type: string;
  ts: number;
  isTaskPairAutomation?: boolean;
}

export interface DeliverableAnchorResolution {
  itemKey: string;
  eventId?: string;
}

interface AssistantBlockAnchor {
  key: string;
  turnIndex: number;
  startTs: number;
  endTs: number;
  order: number;
  eventId?: string;
}

interface TurnBucket {
  index: number;
  startTs: number;
  assistantBlocks: AssistantBlockAnchor[];
}

function isRenderableCapsuleHost(item: DeliverableTimelineAnchorItem): boolean {
  if (item.type === 'assistant-block') {
    // Task-pair notification cards render as TaskPairEventChip rather than AI reply bubbles.
    return !item.isTaskPairNotification;
  }
  if (item.type === 'event') {
    if (item.isTaskPairTimelineEvent) return false;
    return true;
  }
  return false;
}

function isTurnBoundaryItem(item: DeliverableTimelineAnchorItem): boolean {
  if (item.type !== 'event') return false;
  return item.eventType === 'user.message' && !item.isTaskPairAutomation;
}

function isTurnBoundaryEvent(ev: DeliverableTimelineEventRef): boolean {
  return ev.type === 'user.message' && !ev.isTaskPairAutomation;
}

function buildTurnsAndIndices(
  items: readonly DeliverableTimelineAnchorItem[],
  fullEvents?: readonly DeliverableTimelineEventRef[],
) {
  const renderableEventIdToKey = new Map<string, string>();
  const assistantBlockByKey = new Map<string, AssistantBlockAnchor>();
  const eventIdToTurn = new Map<string, number>();
  const eventIdToOrder = new Map<string, number>();
  const turns: TurnBucket[] = [{ index: 0, startTs: 0, assistantBlocks: [] }];

  let currentTurn = turns[0]!;
  let order = 0;
  let earliestWindowTs = Number.POSITIVE_INFINITY;

  for (const item of items) {
    const itemOrder = order++;
    const startTs = typeof item.ts === 'number' && Number.isFinite(item.ts) ? item.ts : 0;
    const endTs = typeof item.lastTs === 'number' && Number.isFinite(item.lastTs) ? item.lastTs : startTs;
    if (startTs > 0 && startTs < earliestWindowTs) earliestWindowTs = startTs;

    if (isTurnBoundaryItem(item)) {
      if (currentTurn.assistantBlocks.length > 0 || currentTurn.startTs > 0 || turns.length > 0) {
        currentTurn = { index: turns.length, startTs, assistantBlocks: [] };
        turns.push(currentTurn);
      } else if (startTs > 0) {
        currentTurn.startTs = startTs;
      }
      if (item.eventId) {
        eventIdToTurn.set(item.eventId, currentTurn.index);
        eventIdToOrder.set(item.eventId, itemOrder);
      }
    }

    if (isRenderableCapsuleHost(item)) {
      if (item.eventId && !renderableEventIdToKey.has(item.eventId)) {
        renderableEventIdToKey.set(item.eventId, item.key);
      }
      if (item.eventIds) {
        for (const eid of item.eventIds) {
          if (eid && !renderableEventIdToKey.has(eid)) {
            renderableEventIdToKey.set(eid, item.key);
          }
        }
      }
      if (item.type === 'assistant-block') {
        const block: AssistantBlockAnchor = {
          key: item.key,
          turnIndex: currentTurn.index,
          startTs,
          endTs,
          order: itemOrder,
          eventId: item.eventIds?.[0] ?? item.eventId,
        };
        currentTurn.assistantBlocks.push(block);
        assistantBlockByKey.set(item.key, block);
      }
    }

    if (item.eventId && !eventIdToTurn.has(item.eventId)) {
      eventIdToTurn.set(item.eventId, currentTurn.index);
      eventIdToOrder.set(item.eventId, itemOrder);
    }
    if (item.eventIds) {
      for (const eid of item.eventIds) {
        if (eid && !eventIdToTurn.has(eid)) {
          eventIdToTurn.set(eid, currentTurn.index);
          eventIdToOrder.set(eid, itemOrder);
        }
      }
    }
  }

  // If fullEvents are provided, map each event strictly by its true turn
  // identity (incrementing on non-automation user.message boundaries). Events
  // whose turn has NO items in the current `items` window are marked
  // `outOfWindowEventIds` instead of ever being clamped onto `turns[0]`.
  const hiddenEventIdToTurn = new Map<string, number>();
  const hiddenEventIdToTs = new Map<string, number>();
  const outOfWindowEventIds = new Set<string>();
  if (fullEvents && fullEvents.length > 0) {
    const fullTurnOfEvent: Array<{ ev: DeliverableTimelineEventRef; fullTurn: number }> = [];
    const fullTurnToViewTurn = new Map<number, number>();
    let fullTurn = 0;
    for (const ev of fullEvents) {
      if (isTurnBoundaryEvent(ev)) fullTurn += 1;
      fullTurnOfEvent.push({ ev, fullTurn });
      const mappedViewTurn = eventIdToTurn.get(ev.eventId);
      if (mappedViewTurn !== undefined && !fullTurnToViewTurn.has(fullTurn)) {
        fullTurnToViewTurn.set(fullTurn, mappedViewTurn);
      }
    }
    for (const { ev, fullTurn: evTurn } of fullTurnOfEvent) {
      if (eventIdToTurn.has(ev.eventId)) continue;
      const mappedViewTurn = fullTurnToViewTurn.get(evTurn);
      if (mappedViewTurn !== undefined) {
        hiddenEventIdToTurn.set(ev.eventId, mappedViewTurn);
        if (Number.isFinite(ev.ts) && ev.ts > 0) {
          hiddenEventIdToTs.set(ev.eventId, ev.ts);
        }
      } else {
        outOfWindowEventIds.add(ev.eventId);
      }
    }
  }

  return {
    renderableEventIdToKey,
    assistantBlockByKey,
    eventIdToTurn,
    eventIdToOrder,
    hiddenEventIdToTurn,
    hiddenEventIdToTs,
    outOfWindowEventIds,
    earliestWindowTs: Number.isFinite(earliestWindowTs) ? earliestWindowTs : 0,
    turns,
  };
}

function pickAssistantBlockInTurn(
  turn: TurnBucket,
  targetOrder: number | undefined,
  anchorTs: number | undefined,
): { key: string; eventId?: string } | null {
  const blocks = turn.assistantBlocks;
  if (blocks.length === 0) return null;

  if (targetOrder !== undefined) {
    for (const b of blocks) {
      if (b.order >= targetOrder) return b;
    }
    return blocks[blocks.length - 1]!;
  }

  if (anchorTs !== undefined && anchorTs > 0) {
    // Prefer the earliest assistant block in this turn that finishes at or after anchorTs
    // (covers mid-turn record_deliverable recorded before the assistant reply completes).
    for (const b of blocks) {
      if (b.endTs >= anchorTs) return b;
    }
    // Otherwise fall back to the latest assistant block in the same turn whose startTs <= anchorTs.
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      if (blocks[i]!.startTs <= anchorTs) return blocks[i]!;
    }
    return blocks[blocks.length - 1]!;
  }

  return blocks[blocks.length - 1]!;
}

function findTurnForAnchorTs(turns: readonly TurnBucket[], anchorTs: number): TurnBucket | null {
  if (turns.length === 0) return null;
  let chosen = turns[0]!;
  for (let i = 1; i < turns.length; i += 1) {
    const turn = turns[i]!;
    if (turn.startTs > 0 && turn.startTs <= anchorTs) {
      chosen = turn;
    } else if (turn.startTs > anchorTs) {
      break;
    }
  }
  return chosen;
}

function pickFallbackBlockForTimestamp(
  turns: readonly TurnBucket[],
  anchorTs: number,
  toleranceMs = 0,
  allowSameTurnFallback = false,
  coveringRange?: LoadedTimelineRange | null,
): { key: string; eventId?: string } | null {
  if (turns.length === 0) return null;
  const turn = findTurnForAnchorTs(turns, anchorTs);
  if (!turn) return null;

  const inRange = (b: AssistantBlockAnchor) => (
    !coveringRange || (b.endTs >= coveringRange.startTs && b.startTs <= coveringRange.endTs)
  );

  if (turn.assistantBlocks.length > 0) {
    // Select the first non-task-pair assistant block in this turn that ends at or after
    // anchorTs - toleranceMs. New timestamp-only MCP records wait (return null) until a
    // qualified reply arrives instead of flashing onto an earlier completed message.
    const minEndTs = toleranceMs > 0 ? Math.max(0, anchorTs - toleranceMs) : anchorTs;
    for (const b of turn.assistantBlocks) {
      if (inRange(b) && b.endTs >= minEndTs) return b;
    }
    // Legacy dual-null MCP records (both sourceEventId and sourceEventTs missing from
    // pre-fix DB rows) keep their same-turn fallback so closed turns never lose capsules.
    if (allowSameTurnFallback) {
      for (let i = turn.assistantBlocks.length - 1; i >= 0; i -= 1) {
        const b = turn.assistantBlocks[i]!;
        if (inRange(b) && b.startTs <= anchorTs) {
          return b;
        }
      }
    }
  }

  return null;
}

function belongsToSession(
  record: DeliverableRecord,
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
): boolean {
  if (serverId && record.serverId && record.serverId !== serverId) return false;
  if (sessionName && record.sessionName && record.sessionName !== sessionName) return false;
  return true;
}

/**
 * Resolve a deliverable's inline/jump target against the full known timeline.
 * Manual bookmarks with an explicit `sourceEventId` only match that exact
 * renderable host (staying pending when scrolled out / unloaded).
 */
export interface DeliverableMatchOptions {
  hasOlderEvents?: boolean;
  coveredRanges?: readonly LoadedTimelineRange[];
}

export function resolveDeliverableAnchorTarget(
  record: DeliverableRecord,
  items: readonly DeliverableTimelineAnchorItem[],
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
  fullEvents?: readonly DeliverableTimelineEventRef[],
  options?: DeliverableMatchOptions,
): DeliverableAnchorResolution | null {
  if (!belongsToSession(record, serverId, sessionName) || items.length === 0) return null;
  const idx = buildTurnsAndIndices(items, fullEvents);
  return resolveSingleWithIndices(record, idx, options);
}

function resolveSingleWithIndices(
  record: DeliverableRecord,
  idx: ReturnType<typeof buildTurnsAndIndices>,
  options?: DeliverableMatchOptions,
): DeliverableAnchorResolution | null {
  const eid = record.sourceEventId?.trim();
  if (eid) {
    const exactKey = idx.renderableEventIdToKey.get(eid);
    if (exactKey) {
      // Historical MCP deliverables may have been bound to the prior completed reply
      // before the current turn's final reply was emitted. Redirect only when there
      // is a later non-task-pair assistant reply in the same turn active at record time;
      // otherwise keep the original block so old records never vanish.
      if (record.source === DELIVERABLE_SOURCES.MCP && Number.isFinite(record.createdAt) && record.createdAt > 0) {
        const block = idx.assistantBlockByKey.get(exactKey);
        if (block && block.endTs > 0 && record.createdAt - block.endTs > MCP_EVENT_ANCHOR_TOLERANCE_MS) {
          const turn = idx.turns[block.turnIndex];
          const minEndTs = record.createdAt - MCP_EVENT_ANCHOR_TOLERANCE_MS;
          if (turn) {
            for (const candidate of turn.assistantBlocks) {
              if (candidate.order > block.order && candidate.endTs >= minEndTs) {
                return { itemKey: candidate.key, eventId: candidate.eventId };
              }
            }
          }
        }
      }
      return { itemKey: exactKey, eventId: eid };
    }

    // Manual bookmarks with an explicit sourceEventId must remain pending when
    // the exact message is missing/unloaded instead of attaching to an unrelated turn.
    if (record.source === DELIVERABLE_SOURCES.MANUAL) {
      return null;
    }

    // If the source event belongs to a turn outside the visible window, never
    // attach or redirect to an unrelated visible reply.
    if (idx.outOfWindowEventIds.has(eid)) {
      return null;
    }

    // AI/MCP record referencing a hidden or grouped tool event: map strictly
    // within its owning turn. If the event ID is not present in the loaded
    // timeline yet, return null so callers fetch context by the original eventId
    // instead of highlighting an unrelated reply.
    const mappedTurnIdx = idx.eventIdToTurn.get(eid) ?? idx.hiddenEventIdToTurn.get(eid);
    if (mappedTurnIdx !== undefined) {
      const turn = idx.turns[mappedTurnIdx];
      if (turn) {
        const targetOrder = idx.eventIdToOrder.get(eid);
        const anchorTs = idx.hiddenEventIdToTs.get(eid)
          ?? (typeof record.sourceEventTs === 'number' && Number.isFinite(record.sourceEventTs) && record.sourceEventTs > 0
            ? record.sourceEventTs
            : undefined);
        const block = pickAssistantBlockInTurn(turn, targetOrder, anchorTs);
        if (block) return { itemKey: block.key, eventId: block.eventId };
      }
    }
    return null;
  }

  // Fallback for AI/MCP deliverables (and manual items) with no sourceEventId at all.
  const hasExplicitEventTs = typeof record.sourceEventTs === 'number'
    && Number.isFinite(record.sourceEventTs)
    && record.sourceEventTs > 0;
  const anchorTs = hasExplicitEventTs ? record.sourceEventTs! : record.createdAt;
  if (!Number.isFinite(anchorTs) || anchorTs <= 0) return null;
  // Never attach an older deliverable onto the first visible reply when the
  // deliverable predates the loaded/visible window.
  if (idx.earliestWindowTs > 0 && anchorTs < idx.earliestWindowTs && options?.hasOlderEvents !== false) {
    return null;
  }
  // When disjoint context fragments have been merged into the timeline, require the
  // anchor timestamp and its matched reply to sit inside the same proven contiguous range.
  let coveringRange: LoadedTimelineRange | null = null;
  if (options?.coveredRanges && options.coveredRanges.length > 0) {
    coveringRange = findCoveringTimelineRange(anchorTs, options.coveredRanges);
    if (!coveringRange) return null;
  }
  const toleranceMs = record.source === DELIVERABLE_SOURCES.MCP ? MCP_EVENT_ANCHOR_TOLERANCE_MS : 0;
  // Only legacy dual-null MCP records (neither sourceEventId nor sourceEventTs saved)
  // may fall back to an earlier reply in the same turn when no newer reply exists.
  const allowSameTurnFallback = record.source === DELIVERABLE_SOURCES.MCP && !hasExplicitEventTs;
  const block = pickFallbackBlockForTimestamp(idx.turns, anchorTs, toleranceMs, allowSameTurnFallback, coveringRange);
  return block ? { itemKey: block.key, eventId: block.eventId } : null;
}

/**
 * Match session deliverables to full known timeline items so each deliverable
 * renders inline at most ONCE and never attaches across turn boundaries.
 */
export function matchDeliverablesToTimelineItems(
  deliverables: readonly DeliverableRecord[],
  items: readonly DeliverableTimelineAnchorItem[],
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
  fullEvents?: readonly DeliverableTimelineEventRef[],
  options?: DeliverableMatchOptions,
): Map<string, DeliverableRecord[]> {
  const result = new Map<string, DeliverableRecord[]>();
  if (deliverables.length === 0 || items.length === 0) return result;

  const idx = buildTurnsAndIndices(items, fullEvents);
  const assigned = new Set<string>();
  const push = (key: string, record: DeliverableRecord) => {
    if (assigned.has(record.id)) return;
    assigned.add(record.id);
    const list = result.get(key);
    if (list) list.push(record);
    else result.set(key, [record]);
  };

  // Pass 1: exact sourceEventId match on renderable capsule hosts
  // (sharing resolveSingleWithIndices so historical MCP mis-bind redirection matches jump resolution).
  for (const record of deliverables) {
    if (!belongsToSession(record, serverId, sessionName)) continue;
    const eid = record.sourceEventId?.trim();
    if (!eid) continue;
    if (!idx.renderableEventIdToKey.has(eid)) continue;
    const resolved = resolveSingleWithIndices(record, idx, options);
    if (resolved) push(resolved.itemKey, record);
  }

  // Pass 2: turn-bounded fallback for AI/MCP deliverables (and manual items without sourceEventId).
  for (const record of deliverables) {
    if (assigned.has(record.id)) continue;
    if (!belongsToSession(record, serverId, sessionName)) continue;
    const eid = record.sourceEventId?.trim();
    if (record.source === DELIVERABLE_SOURCES.MANUAL && eid) continue;
    const resolved = resolveSingleWithIndices(record, idx, options);
    if (resolved) push(resolved.itemKey, record);
  }

  return result;
}
