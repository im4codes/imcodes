import { DELIVERABLE_SOURCES, type DeliverableRecord } from '@shared/deliverables.js';

export interface DeliverableTimelineAnchorItem {
  key: string;
  type: 'event' | 'assistant-block' | 'tool-group' | 'tool-activity' | 'supervision-status-run' | 'history-gap';
  eventId?: string;
  eventIds?: string[];
  eventType?: string;
  isTaskPairAutomation?: boolean;
  isTaskPairTimelineEvent?: boolean;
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

interface TurnBucket {
  index: number;
  startTs: number;
  assistantBlocks: Array<{ key: string; startTs: number; endTs: number; order: number; eventId?: string }>;
}

function isRenderableCapsuleHost(item: DeliverableTimelineAnchorItem): boolean {
  if (item.type === 'assistant-block') return true;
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
  const eventIdToTurn = new Map<string, number>();
  const eventIdToOrder = new Map<string, number>();
  const turns: TurnBucket[] = [{ index: 0, startTs: 0, assistantBlocks: [] }];

  let currentTurn = turns[0]!;
  let order = 0;

  for (const item of items) {
    const itemOrder = order++;
    const startTs = typeof item.ts === 'number' && Number.isFinite(item.ts) ? item.ts : 0;
    const endTs = typeof item.lastTs === 'number' && Number.isFinite(item.lastTs) ? item.lastTs : startTs;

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
        currentTurn.assistantBlocks.push({
          key: item.key,
          startTs,
          endTs,
          order: itemOrder,
          eventId: item.eventIds?.[0] ?? item.eventId,
        });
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

  // If fullEvents are provided, also track events that were filtered out of
  // `items` (for example hidden `tool.call` / `tool.result` rows in simple mode).
  const hiddenEventIdToTurn = new Map<string, number>();
  const hiddenEventIdToTs = new Map<string, number>();
  if (fullEvents && fullEvents.length > 0) {
    let evTurnIdx = 0;
    let seenNonInitialBoundary = false;
    for (const ev of fullEvents) {
      if (isTurnBoundaryEvent(ev)) {
        const mappedTurn = eventIdToTurn.get(ev.eventId);
        if (mappedTurn !== undefined) {
          evTurnIdx = mappedTurn;
          seenNonInitialBoundary = true;
        } else if (seenNonInitialBoundary || evTurnIdx + 1 < turns.length) {
          evTurnIdx = Math.min(evTurnIdx + 1, turns.length - 1);
          seenNonInitialBoundary = true;
        }
        continue;
      }
      const knownTurn = eventIdToTurn.get(ev.eventId);
      if (knownTurn !== undefined) {
        evTurnIdx = knownTurn;
      } else {
        hiddenEventIdToTurn.set(ev.eventId, evTurnIdx);
        if (Number.isFinite(ev.ts) && ev.ts > 0) {
          hiddenEventIdToTs.set(ev.eventId, ev.ts);
        }
      }
    }
  }

  return {
    renderableEventIdToKey,
    eventIdToTurn,
    eventIdToOrder,
    hiddenEventIdToTurn,
    hiddenEventIdToTs,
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
): { key: string; eventId?: string } | null {
  if (turns.length === 0) return null;
  const turn = findTurnForAnchorTs(turns, anchorTs);
  if (!turn) return null;

  if (turn.assistantBlocks.length > 0) {
    // First look for an assistant block within this turn that ends at or after anchorTs
    // (never steal a prior turn that already ended before anchorTs!).
    for (const b of turn.assistantBlocks) {
      if (b.endTs >= anchorTs) return b;
    }
    // If no later block exists in this turn: only attach to a preceding block in this
    // same turn if it is the last known turn OR the next turn hasn't started yet.
    const nextTurn = turns[turn.index + 1];
    if (!nextTurn || nextTurn.startTs > anchorTs) {
      for (let i = turn.assistantBlocks.length - 1; i >= 0; i -= 1) {
        if (turn.assistantBlocks[i]!.startTs <= anchorTs) {
          return turn.assistantBlocks[i]!;
        }
      }
    }
  }

  // If the current turn has no user.message separator and anchorTs lies strictly
  // between prior-turn.endTs (8000) and current-turn.startTs (12000), a block in
  // the same turn with endTs >= anchorTs already matched above. Wait: if there was
  // a user.message separator before anchorTs and the new turn has no assistant reply
  // yet, return null so we do NOT attach the new turn's deliverable to the previous turn.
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
export function resolveDeliverableAnchorTarget(
  record: DeliverableRecord,
  items: readonly DeliverableTimelineAnchorItem[],
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
  fullEvents?: readonly DeliverableTimelineEventRef[],
): DeliverableAnchorResolution | null {
  if (!belongsToSession(record, serverId, sessionName) || items.length === 0) return null;
  const idx = buildTurnsAndIndices(items, fullEvents);
  return resolveSingleWithIndices(record, idx);
}

function resolveSingleWithIndices(
  record: DeliverableRecord,
  idx: ReturnType<typeof buildTurnsAndIndices>,
): DeliverableAnchorResolution | null {
  const eid = record.sourceEventId?.trim();
  if (eid) {
    const exactKey = idx.renderableEventIdToKey.get(eid);
    if (exactKey) return { itemKey: exactKey, eventId: eid };

    // Manual bookmarks with an explicit sourceEventId must remain pending when
    // the exact message is missing/unloaded instead of attaching to an unrelated turn.
    if (record.source === DELIVERABLE_SOURCES.MANUAL) {
      return null;
    }

    // AI/MCP record referencing a hidden or grouped tool event: map within its owning turn.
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
      return null;
    }
  }

  // Fallback for AI deliverables with absent/unknown sourceEventId.
  if (record.source === DELIVERABLE_SOURCES.MANUAL && eid) return null;
  const anchorTs = typeof record.sourceEventTs === 'number' && Number.isFinite(record.sourceEventTs) && record.sourceEventTs > 0
    ? record.sourceEventTs
    : record.createdAt;
  if (!Number.isFinite(anchorTs) || anchorTs <= 0) return null;
  const block = pickFallbackBlockForTimestamp(idx.turns, anchorTs);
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

  // Pass 1: exact sourceEventId match on renderable capsule hosts.
  for (const record of deliverables) {
    if (!belongsToSession(record, serverId, sessionName)) continue;
    const eid = record.sourceEventId?.trim();
    if (!eid) continue;
    const matchedKey = idx.renderableEventIdToKey.get(eid);
    if (matchedKey) push(matchedKey, record);
  }

  // Pass 2: turn-bounded fallback for AI/MCP deliverables (and manual items without sourceEventId).
  for (const record of deliverables) {
    if (assigned.has(record.id)) continue;
    if (!belongsToSession(record, serverId, sessionName)) continue;
    const eid = record.sourceEventId?.trim();
    if (record.source === DELIVERABLE_SOURCES.MANUAL && eid) continue;
    const resolved = resolveSingleWithIndices(record, idx);
    if (resolved) push(resolved.itemKey, record);
  }

  return result;
}
