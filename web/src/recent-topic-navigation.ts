import {
  RECENT_TOPIC_MCP_TOOLS,
  formatTopicMountQuote,
  type RecentTopicRecord,
} from '@shared/recent-topics.js';
import { requestDeliverableSourceJump, type DeliverableSourceJumpRequest } from './deliverable-navigation.js';
import { invalidateRecentTopics } from './recent-topics-store.js';
import {
  isLowSignalTopicAnchorId,
  normalizeLocateEventId,
  normalizeLocateEventTs,
} from './timeline/locate-anchor.js';

export interface RecentTopicJumpTarget {
  serverId: string;
  sessionName: string;
  eventId: string | null;
  eventTs: number | null;
  fallbackEventId: string | null;
  fallbackEventTs: number | null;
  allowTimestampFallback: true;
  mountQuote: string;
  canLocate: boolean;
}

const RECENT_TOPIC_MUTATION_TOOLS = new Set<string>([
  RECENT_TOPIC_MCP_TOOLS.RECORD,
  RECENT_TOPIC_MCP_TOOLS.DELETE,
]);

const pendingTopicToolCalls = new Set<string>();
const notifiedResultEventIds = new Set<string>();

export function resolveRecentTopicJumpTarget(
  topic: RecentTopicRecord,
  locale?: string,
): RecentTopicJumpTarget | null {
  const serverId = topic.serverId?.trim() || '';
  const sessionName = topic.sessionName?.trim() || topic.mainSessionName?.trim() || '';
  if (!serverId || !sessionName) return null;

  const startAnchor = {
    eventId: normalizeLocateEventId(topic.startEventId),
    eventTs: normalizeLocateEventTs(topic.startEventTs),
  };
  const endAnchor = {
    eventId: normalizeLocateEventId(topic.endEventId),
    eventTs: normalizeLocateEventTs(topic.endEventTs),
  };
  const hasStart = Boolean(startAnchor.eventId || startAnchor.eventTs !== null);
  const hasEnd = Boolean(endAnchor.eventId || endAnchor.eventTs !== null);

  // Keep eventId and eventTs strictly paired from the SAME anchor.
  // Prefer the topic's opening message (start); only promote end to primary when
  // start is missing or holds a low-signal legacy/timestamp-only anchor while end
  // carries a clean readable eventId.
  const startIsLowSignalOrMissingId = !startAnchor.eventId || isLowSignalTopicAnchorId(startAnchor.eventId);
  const endIsCleanId = Boolean(endAnchor.eventId && !isLowSignalTopicAnchorId(endAnchor.eventId));
  const preferEndPrimary = !hasStart || (hasEnd && startIsLowSignalOrMissingId && endIsCleanId);

  const primary = preferEndPrimary ? endAnchor : startAnchor;
  const secondary = preferEndPrimary ? startAnchor : endAnchor;
  const hasDistinctSecondary = Boolean(
    (secondary.eventId || secondary.eventTs !== null)
    && (secondary.eventId !== primary.eventId || secondary.eventTs !== primary.eventTs),
  );

  return {
    serverId,
    sessionName,
    eventId: primary.eventId,
    eventTs: primary.eventTs,
    fallbackEventId: hasDistinctSecondary ? secondary.eventId : null,
    fallbackEventTs: hasDistinctSecondary ? secondary.eventTs : null,
    allowTimestampFallback: true,
    mountQuote: formatTopicMountQuote(topic, locale),
    canLocate: Boolean(
      primary.eventId
      || primary.eventTs !== null
      || (hasDistinctSecondary && (secondary.eventId || secondary.eventTs !== null)),
    ),
  };
}

/**
 * Resolve the user's actual foreground chat target across desktop focused
 * sub-session windows, mobile fullscreen sub-sessions, and main sessions.
 */
export function resolveActiveTopicSession(params: {
  isMobile: boolean;
  selectedServerId: string | null;
  activeSession: string | null;
  focusedSubId: string | null;
  openSubIds: ReadonlySet<string>;
  visibleOpenWindowIds: ReadonlySet<string>;
  showTaskMode: boolean;
  subSessions: ReadonlyArray<{ id: string; sessionName: string; serverId?: string | null }>;
}): { serverId: string | null; sessionName: string | null } {
  if (params.showTaskMode) {
    return { serverId: params.selectedServerId, sessionName: params.activeSession };
  }
  const candidateSubId = params.isMobile
    ? (params.openSubIds.size > 0 ? [...params.openSubIds][params.openSubIds.size - 1]! : null)
    : (params.focusedSubId && params.visibleOpenWindowIds.has(params.focusedSubId) ? params.focusedSubId : null);
  if (candidateSubId) {
    const sub = params.subSessions.find((s) => s.id === candidateSubId);
    if (sub?.sessionName) {
      return {
        serverId: sub.serverId ?? params.selectedServerId,
        sessionName: sub.sessionName,
      };
    }
  }
  return { serverId: params.selectedServerId, sessionName: params.activeSession };
}

/**
 * Trigger ChatView-only message-anchor positioning without causing the App-level
 * deliverable source-jump listener to perform a duplicate/capsule-stripping navigation.
 */
export function requestRecentTopicAnchorLocate(target: RecentTopicJumpTarget): DeliverableSourceJumpRequest | null {
  if (!target.canLocate) return null;
  return requestDeliverableSourceJump({
    serverId: target.serverId,
    sessionName: target.sessionName,
    eventId: target.eventId,
    eventTs: target.eventTs,
    ...(target.fallbackEventId ? { fallbackEventId: target.fallbackEventId } : {}),
    ...(target.fallbackEventTs !== null ? { fallbackEventTs: target.fallbackEventTs } : {}),
    allowTimestampFallback: true,
    chatLocateOnly: true,
  });
}

function readToolCallId(payload: Record<string, unknown>): string {
  for (const key of ['toolCallId', 'toolUseId', 'callId', 'id'] as const) {
    const raw = payload[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return '';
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

export function resetRecentTopicToolTrackerForTests(): void {
  pendingTopicToolCalls.clear();
  notifiedResultEventIds.clear();
}

/**
 * Lightweight listener hook for incoming timeline events: tracks standard
 * relay `toolCallId` (and legacy `toolUseId`/`callId`/`id`) per session and
 * invalidates the Recent Topics store once per completed `record_topic` or
 * `delete_topic` result.
 */
export function notifyRecentTopicsIfToolEvent(
  event: {
    eventId?: unknown;
    sessionId?: unknown;
    type?: unknown;
    payload?: Record<string, unknown> | null;
  },
  sessionKey?: string | null,
): void {
  const payload = event?.payload;
  if (!payload) return;
  const scope = (typeof sessionKey === 'string' && sessionKey.trim())
    || (typeof event.sessionId === 'string' && event.sessionId.trim())
    || 'default';
  const callId = readToolCallId(payload);
  const scopedCallKey = callId ? `${scope}\u0000${callId}` : '';
  const toolName = payload.tool ?? payload.name ?? payload.toolName;

  if (event.type === 'tool.call') {
    if (scopedCallKey && matchesTopicToolName(toolName)) {
      if (pendingTopicToolCalls.size > 128) pendingTopicToolCalls.clear();
      pendingTopicToolCalls.add(scopedCallKey);
    }
    return;
  }

  if (event.type === 'tool.result') {
    const matchedCall = Boolean(scopedCallKey && pendingTopicToolCalls.has(scopedCallKey));
    const matchedName = matchesTopicToolName(toolName);
    const isErr = payload.isError === true || Boolean(payload.error);
    const isPending = payload.pending === true || payload.streaming === true;
    if (isPending) return;
    if (scopedCallKey) pendingTopicToolCalls.delete(scopedCallKey);
    if (!matchedCall && !matchedName) return;
    if (isErr) return;

    const eventId = typeof event.eventId === 'string' && event.eventId.trim() ? `${scope}\u0000${event.eventId.trim()}` : '';
    if (eventId) {
      if (notifiedResultEventIds.has(eventId)) return;
      if (notifiedResultEventIds.size > 256) notifiedResultEventIds.clear();
      notifiedResultEventIds.add(eventId);
    }
    invalidateRecentTopics();
  }
}
