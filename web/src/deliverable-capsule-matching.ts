import type { DeliverableRecord } from '@shared/deliverables.js';

export interface DeliverableTimelineAnchorItem {
  key: string;
  type: 'event' | 'assistant-block' | 'tool-group' | 'tool-activity' | 'supervision-status-run' | 'history-gap';
  eventId?: string;
  eventIds?: string[];
  ts?: number;
  lastTs?: number;
}

const ASSISTANT_ANCHOR_GRACE_MS = 5_000;

/**
 * Match session deliverables to visible timeline items so each deliverable
 * renders inline at most ONCE:
 * 1. Exact `sourceEventId` match against a rendered item's `eventId` or `eventIds`.
 * 2. Fallback for AI turn-time `record_deliverable` calls whose `sourceEventId`
 *    is empty or points to a hidden `tool.call`: anchor onto the corresponding
 *    `assistant-block` reply (`lastTs >= anchorTs - 5000`, else latest preceding
 *    `assistant-block` with `ts <= anchorTs`).
 */
export function matchDeliverablesToTimelineItems(
  deliverables: readonly DeliverableRecord[],
  items: readonly DeliverableTimelineAnchorItem[],
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
): Map<string, DeliverableRecord[]> {
  const result = new Map<string, DeliverableRecord[]>();
  if (deliverables.length === 0 || items.length === 0) return result;

  const eventIdToKey = new Map<string, string>();
  const assistantBlocks: Array<{ key: string; startTs: number; endTs: number }> = [];

  for (const item of items) {
    if (item.eventId) eventIdToKey.set(item.eventId, item.key);
    if (item.eventIds) {
      for (const eid of item.eventIds) {
        if (eid && !eventIdToKey.has(eid)) eventIdToKey.set(eid, item.key);
      }
    }
    if (item.type === 'assistant-block') {
      const startTs = typeof item.ts === 'number' && Number.isFinite(item.ts) ? item.ts : 0;
      const endTs = typeof item.lastTs === 'number' && Number.isFinite(item.lastTs) ? item.lastTs : startTs;
      assistantBlocks.push({ key: item.key, startTs, endTs });
    }
  }

  const assigned = new Set<string>();
  const push = (key: string, record: DeliverableRecord) => {
    if (assigned.has(record.id)) return;
    assigned.add(record.id);
    const list = result.get(key);
    if (list) list.push(record);
    else result.set(key, [record]);
  };

  // Pass 1: exact sourceEventId match.
  for (const record of deliverables) {
    if (serverId && record.serverId && record.serverId !== serverId) continue;
    if (sessionName && record.sessionName && record.sessionName !== sessionName) continue;
    const eid = record.sourceEventId?.trim();
    if (!eid) continue;
    const matchedKey = eventIdToKey.get(eid);
    if (matchedKey) push(matchedKey, record);
  }

  // Pass 2: fallback anchoring onto assistant-block replies for AI-recorded deliverables
  // whose sourceEventId is absent or points to a hidden tool.call event.
  if (assistantBlocks.length > 0) {
    const sortedBlocks = [...assistantBlocks].sort((a, b) => a.endTs - b.endTs || a.startTs - b.startTs);
    for (const record of deliverables) {
      if (assigned.has(record.id)) continue;
      if (serverId && record.serverId && record.serverId !== serverId) continue;
      if (sessionName && record.sessionName && record.sessionName !== sessionName) continue;
      const anchorTs = typeof record.sourceEventTs === 'number' && Number.isFinite(record.sourceEventTs) && record.sourceEventTs > 0
        ? record.sourceEventTs
        : record.createdAt;
      let target = sortedBlocks.find((block) => block.endTs >= anchorTs - ASSISTANT_ANCHOR_GRACE_MS);
      if (!target) {
        for (let i = sortedBlocks.length - 1; i >= 0; i -= 1) {
          if (sortedBlocks[i]!.startTs <= anchorTs) {
            target = sortedBlocks[i];
            break;
          }
        }
      }
      if (target) push(target.key, record);
    }
  }

  return result;
}
