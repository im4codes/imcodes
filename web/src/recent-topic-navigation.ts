import {
  RECENT_TOPIC_MCP_TOOLS,
  formatTopicMountQuote,
  type RecentTopicRecord,
} from '@shared/recent-topics.js';
import { requestDeliverableSourceJump } from './deliverable-navigation.js';
import { invalidateRecentTopics } from './recent-topics-store.js';

export interface RecentTopicJumpTarget {
  serverId: string;
  sessionName: string;
  eventId: string | null;
  eventTs: number | null;
  mountQuote: string;
  canLocate: boolean;
}

const RECENT_TOPIC_MUTATION_TOOLS = new Set<string>([
  RECENT_TOPIC_MCP_TOOLS.RECORD,
  RECENT_TOPIC_MCP_TOOLS.DELETE,
]);

const pendingTopicToolCalls = new Set<string>();

function normalizeEventId(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || null;
}

function normalizeEventTs(raw: number | null | undefined): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null;
}

export function resolveRecentTopicJumpTarget(
  topic: RecentTopicRecord,
  locale?: string,
): RecentTopicJumpTarget | null {
  const serverId = topic.serverId?.trim() || '';
  const sessionName = topic.sessionName?.trim() || topic.mainSessionName?.trim() || '';
  if (!serverId || !sessionName) return null;

  const endEventId = normalizeEventId(topic.endEventId);
  const startEventId = normalizeEventId(topic.startEventId);
  const endEventTs = normalizeEventTs(topic.endEventTs);
  const startEventTs = normalizeEventTs(topic.startEventTs);

  // Prefer the latest anchor of the topic (endEventId/ts), falling back to startEventId/ts.
  const eventId = endEventId ?? startEventId ?? null;
  const eventTs = endEventId
    ? (endEventTs ?? startEventTs ?? null)
    : (startEventId ? (startEventTs ?? endEventTs ?? null) : (endEventTs ?? startEventTs ?? null));

  return {
    serverId,
    sessionName,
    eventId,
    eventTs,
    mountQuote: formatTopicMountQuote(topic, locale),
    canLocate: Boolean(eventId || eventTs),
  };
}

/**
 * Trigger message-anchor positioning in ChatView via the existing source-jump
 * channel (scrollToBottom stays suppressed so the anchor is never overwritten).
 */
export function requestRecentTopicAnchorLocate(target: RecentTopicJumpTarget): void {
  if (!target.canLocate) return;
  requestDeliverableSourceJump({
    serverId: target.serverId,
    sessionName: target.sessionName,
    eventId: target.eventId,
    eventTs: target.eventTs,
  });
}

function matchesTopicToolName(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const name = raw.trim();
  if (!name) return false;
  if (RECENT_TOPIC_MUTATION_TOOLS.has(name)) return true;
  return name.endsWith(`__${RECENT_TOPIC_MCP_TOOLS.RECORD}`)
    || name.endsWith(`__${RECENT_TOPIC_MCP_TOOLS.DELETE}`)
    || name.endsWith(`_${RECENT_TOPIC_MCP_TOOLS.RECORD}`)
    || name.endsWith(`_${RECENT_TOPIC_MCP_TOOLS.DELETE}`);
}

/**
 * Lightweight listener hook for incoming timeline events: triggers an
 * out-of-band Recent Topics store refresh whenever `record_topic` or
 * `delete_topic` finishes, without storing timeline state in the store.
 */
export function notifyRecentTopicsIfToolEvent(event: {
  type?: unknown;
  payload?: Record<string, unknown> | null;
}): void {
  const payload = event?.payload;
  if (!payload) return;
  const callId = typeof payload.toolUseId === 'string'
    ? payload.toolUseId
    : (typeof payload.callId === 'string' ? payload.callId : (typeof payload.id === 'string' ? payload.id : ''));
  const toolName = payload.tool ?? payload.name ?? payload.toolName;

  if (event.type === 'tool.call') {
    if (callId && matchesTopicToolName(toolName)) {
      if (pendingTopicToolCalls.size > 64) pendingTopicToolCalls.clear();
      pendingTopicToolCalls.add(callId);
    }
    return;
  }

  if (event.type === 'tool.result') {
    const matchedCall = Boolean(callId && pendingTopicToolCalls.delete(callId));
    const matchedName = matchesTopicToolName(toolName);
    const isErr = payload.isError === true || Boolean(payload.error);
    const isPending = payload.pending === true || payload.streaming === true;
    if ((matchedCall || matchedName) && !isErr && !isPending) {
      invalidateRecentTopics();
    }
  }
}
