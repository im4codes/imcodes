import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_TIMELINE_EVENTS,
  buildQuickCollabInboundText,
  buildQuickCollabOriginMirrorBanner,
  clampUtf8Chars,
  parseQuickCollabMirrorPayload,
  type QuickCollabAgentDto,
  type QuickCollabCandidatesResponse,
  type QuickCollabDeliverFrame,
  type QuickCollabDeliverPayload,
  type QuickCollabMirrorContext,
  type QuickCollabOutboundFrame,
} from '../../shared/quick-collab-agents.js';
import { createSendDispatchId, deterministicSendMessageId } from '../../shared/send-message-id.js';
import { getSession as defaultGetSession, type SessionRecord } from '../store/session-store.js';
import logger from '../util/logger.js';
import { loadDaemonCredential, type DaemonCredential } from './machine-mcp-deps.js';
import { resolveDaemonServerAuthHeaders } from './shared-machine-authority.js';
import type { ServerLink } from './server-link.js';
import { dispatchSessionMessage, type SessionDispatchMessageOptions } from './session-dispatch.js';
import { timelineEmitter } from './timeline-emitter.js';
import type { TimelineEvent } from './timeline-event.js';

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const MAX_SEEN_DELIVERIES = 2_000;

export interface QuickCollabDaemonDeps {
  getSession?: (name: string) => SessionRecord | null | undefined;
  dispatchMessage?: (
    target: SessionRecord,
    text: string,
    opts: SessionDispatchMessageOptions,
  ) => Promise<unknown> | unknown;
  emitTimeline?: (
    sessionId: string,
    type: typeof QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND | typeof QUICK_COLLAB_TIMELINE_EVENTS.REPLY,
    payload: Record<string, unknown>,
    meta?: { source: 'daemon'; confidence: 'high'; eventId?: string },
  ) => unknown;
  loadCredential?: () => Promise<DaemonCredential | null>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface PendingMirrorEntry extends QuickCollabMirrorContext {
  latestReplyText: string;
  enqueuedAt: number;
}

const pendingMirrorsBySession = new Map<string, PendingMirrorEntry[]>();
const seenDeliveries = new Map<string, number>();

function pruneSeen(now: number): void {
  for (const [id, exp] of seenDeliveries) {
    if (exp <= now) seenDeliveries.delete(id);
  }
  while (seenDeliveries.size > MAX_SEEN_DELIVERIES) {
    const oldest = seenDeliveries.keys().next().value;
    if (oldest === undefined) break;
    seenDeliveries.delete(oldest);
  }
}

function prunePendingMirrors(now: number): void {
  let total = 0;
  for (const [sessionKey, list] of pendingMirrorsBySession) {
    const kept = list.filter((e) => e.expiresAt > now);
    if (kept.length === 0) {
      pendingMirrorsBySession.delete(sessionKey);
    } else {
      pendingMirrorsBySession.set(sessionKey, kept);
      total += kept.length;
    }
  }
  while (total > QUICK_COLLAB_LIMITS.MAX_PENDING_MIRRORS) {
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [sessionKey, list] of pendingMirrorsBySession) {
      const head = list[0];
      if (head && head.enqueuedAt < oldestTs) {
        oldestTs = head.enqueuedAt;
        oldestKey = sessionKey;
      }
    }
    if (!oldestKey) break;
    const list = pendingMirrorsBySession.get(oldestKey);
    if (!list || list.length === 0) {
      pendingMirrorsBySession.delete(oldestKey);
      continue;
    }
    list.shift();
    total -= 1;
    if (list.length === 0) pendingMirrorsBySession.delete(oldestKey);
  }
}

export function __resetQuickCollabDaemonStateForTests(): void {
  pendingMirrorsBySession.clear();
  seenDeliveries.clear();
}

export function recordPendingQuickCollabMirror(
  sessionKey: string,
  context: QuickCollabMirrorContext,
  now = Date.now(),
): void {
  if (!sessionKey || context.hopCount !== 1) return;
  prunePendingMirrors(now);
  const existing = pendingMirrorsBySession.get(sessionKey) ?? [];
  if (existing.some((e) => e.messageId === context.messageId)) return;
  existing.push({
    ...context,
    hopCount: 1,
    latestReplyText: '',
    enqueuedAt: now,
  });
  pendingMirrorsBySession.set(sessionKey, existing);
}

export function getPendingQuickCollabMirrorCount(sessionKey?: string): number {
  if (sessionKey) return pendingMirrorsBySession.get(sessionKey)?.length ?? 0;
  let total = 0;
  for (const list of pendingMirrorsBySession.values()) total += list.length;
  return total;
}

async function postDaemonQuickCollabJson(
  path: string,
  body: Record<string, unknown>,
  deps?: QuickCollabDaemonDeps,
): Promise<boolean> {
  const loadCred = deps?.loadCredential ?? loadDaemonCredential;
  const cred = await loadCred();
  if (!cred?.serverUrl || !cred?.serverId || !cred?.token) return false;
  const fetchFn = deps?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_HTTP_TIMEOUT_MS);
  try {
    const headers = await resolveDaemonServerAuthHeaders(
      { serverId: cred.serverId, token: cred.token },
      { extraHeaders: { 'Content-Type': 'application/json' } },
    );
    const res = await fetchFn(`${cred.serverUrl.replace(/\/+$/, '')}${QUICK_COLLAB_API_PATH}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return res.ok;
  } catch (err) {
    logger.debug({ err, path }, 'Quick-collab daemon HTTP POST failed');
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function sendMirrorReplyAsync(
  entry: PendingMirrorEntry,
  replyText: string,
  deps?: QuickCollabDaemonDeps,
): Promise<boolean> {
  const trimmed = replyText.trim();
  if (!trimmed) return false;
  return postDaemonQuickCollabJson(
    '/mirror-reply',
    {
      messageId: entry.messageId,
      correlationId: entry.correlationId,
      originServerId: entry.originServerId,
      originSessionKey: entry.originSessionKey,
      fromServerId: entry.targetServerId,
      fromSessionKey: entry.targetSessionKey,
      replyText: clampUtf8Chars(trimmed, QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS),
      hopCount: 1,
    },
    deps,
  );
}

/**
 * Observe timeline events on target sessions to capture the final assistant
 * reply for an active 1-hop `quickCollabMirror` turn, then mirror it back
 * asynchronously (fire-and-forget) and clear the pending entry so unrelated
 * subsequent turns never leak replies back to the origin window.
 */
export function handleQuickCollabTimelineEvent(
  event: TimelineEvent,
  deps?: QuickCollabDaemonDeps,
): void {
  const list = pendingMirrorsBySession.get(event.sessionId);
  if (!list || list.length === 0) return;
  const now = (deps?.now ?? Date.now)();
  prunePendingMirrors(now);
  const activeList = pendingMirrorsBySession.get(event.sessionId);
  if (!activeList || activeList.length === 0) return;
  const head = activeList[0]!;

  if (event.type === 'assistant.text') {
    const payload = event.payload as Record<string, unknown> | undefined;
    if (!payload) return;
    if (payload.streaming === true || payload.automation === true || payload.memoryExcluded === true) return;
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (text) {
      head.latestReplyText = text;
    }
    return;
  }

  if (event.type === 'session.state') {
    const state = (event.payload as Record<string, unknown> | undefined)?.state;
    if (state === 'idle') {
      activeList.shift();
      if (activeList.length === 0) pendingMirrorsBySession.delete(event.sessionId);
      if (head.latestReplyText) {
        void sendMirrorReplyAsync(head, head.latestReplyText, deps);
      }
    } else if (state === 'error' || state === 'stopped') {
      activeList.shift();
      if (activeList.length === 0) pendingMirrorsBySession.delete(event.sessionId);
    }
  }
}

/**
 * Validate and deliver a quick-collab inbound frame to EITHER a main session
 * OR a `deck_sub_*` sub-session, without weakening legacy `collab.deliver`
 * eligibility rules.
 */
export async function deliverQuickCollabPayload(
  payload: QuickCollabDeliverPayload,
  deps?: QuickCollabDaemonDeps,
): Promise<'delivered' | 'deduplicated' | 'expired' | 'target_not_found' | 'failed'> {
  const now = (deps?.now ?? Date.now)();
  if (!payload || payload.hopCount !== 1 || !payload.messageId || !payload.targetSessionKey) {
    return 'failed';
  }
  if (payload.expiresAt <= now) {
    void postDaemonQuickCollabJson('/ack', { messageId: payload.messageId }, deps);
    return 'expired';
  }
  pruneSeen(now);
  if (seenDeliveries.has(payload.messageId)) {
    void postDaemonQuickCollabJson('/ack', { messageId: payload.messageId }, deps);
    return 'deduplicated';
  }
  const getSessionFn = deps?.getSession ?? defaultGetSession;
  const target = getSessionFn(payload.targetSessionKey);
  if (!target) {
    logger.warn(
      { messageId: payload.messageId, targetSessionKey: payload.targetSessionKey },
      'Quick-collab target session not found locally',
    );
    return 'target_not_found';
  }

  seenDeliveries.set(payload.messageId, payload.expiresAt);
  recordPendingQuickCollabMirror(
    target.name,
    {
      correlationId: payload.correlationId,
      messageId: payload.messageId,
      originServerId: payload.originServerId,
      originSessionKey: payload.originSessionKey,
      targetServerId: payload.targetServerId,
      targetSessionKey: payload.targetSessionKey,
      targetAlias: payload.targetAlias,
      hopCount: 1,
      expiresAt: Math.min(payload.expiresAt, now + QUICK_COLLAB_LIMITS.MIRROR_TTL_MS),
    },
    now,
  );

  const dispatchFn = deps?.dispatchMessage ?? dispatchSessionMessage;
  const inboundText = buildQuickCollabInboundText(payload);
  try {
    await dispatchFn(target, inboundText, {
      dispatchId: createSendDispatchId(),
      messageId: deterministicSendMessageId(`quick_collab:${payload.messageId}`),
      durableQueue: true,
      preserveExistingOnFull: true,
      messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
    });
  } catch (err) {
    seenDeliveries.delete(payload.messageId);
    const list = pendingMirrorsBySession.get(target.name);
    if (list) {
      const next = list.filter((e) => e.messageId !== payload.messageId);
      if (next.length === 0) pendingMirrorsBySession.delete(target.name);
      else pendingMirrorsBySession.set(target.name, next);
    }
    logger.warn({ err, messageId: payload.messageId }, 'Quick-collab dispatch into target session failed');
    return 'failed';
  }

  void postDaemonQuickCollabJson('/ack', { messageId: payload.messageId }, deps);
  return 'delivered';
}

export async function handleQuickCollabDeliverFrame(
  msg: unknown,
  _serverLink: ServerLink | null,
  deps?: QuickCollabDaemonDeps,
): Promise<void> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  const frame = msg as Partial<QuickCollabDeliverFrame>;
  if (!frame?.message) return;
  await deliverQuickCollabPayload(frame.message, deps);
}

/**
 * Append a display-only outbound group echo card to the host session timeline.
 * NEVER dispatches to the host AI.
 */
export function handleQuickCollabOutboundFrame(
  msg: unknown,
  deps?: QuickCollabDaemonDeps,
): boolean {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  const frame = msg as Partial<QuickCollabOutboundFrame>;
  const payload = frame?.payload;
  if (!payload?.originSessionKey || !payload.correlationId || !Array.isArray(payload.targets)) {
    return false;
  }
  const emitFn = deps?.emitTimeline ?? timelineEmitter.emit.bind(timelineEmitter);
  emitFn(
    payload.originSessionKey,
    QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND,
    {
      correlationId: payload.correlationId,
      originServerId: payload.originServerId,
      originSessionKey: payload.originSessionKey,
      displayText: payload.displayText,
      body: payload.body,
      targets: payload.targets,
      createdAt: payload.createdAt,
      displayOnly: true,
      memoryExcluded: true,
    },
    {
      source: 'daemon',
      confidence: 'high',
      eventId: `quick-collab-out:${payload.correlationId}`,
    },
  );
  return true;
}

/**
 * Append a display-only 1-hop mirrored reply card to the origin session timeline.
 * Strictly NEVER calls `dispatchSessionMessage` or wakes the origin AI (zero ping-pong loop).
 */
export function handleQuickCollabMirrorReplyFrame(
  msg: unknown,
  deps?: QuickCollabDaemonDeps,
): boolean {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  const parsed = parseQuickCollabMirrorPayload((msg as Record<string, unknown>).payload);
  if (!parsed) return false;
  const emitFn = deps?.emitTimeline ?? timelineEmitter.emit.bind(timelineEmitter);
  emitFn(
    parsed.originSessionKey,
    QUICK_COLLAB_TIMELINE_EVENTS.REPLY,
    {
      ...parsed,
      banner: buildQuickCollabOriginMirrorBanner(parsed),
      displayOnly: true,
      memoryExcluded: true,
    },
    {
      source: 'daemon',
      confidence: 'high',
      eventId: `quick-collab-reply:${parsed.messageId}`,
    },
  );
  return true;
}

/** Drain offline-queued quick-collab deliveries for this daemon on reconnect (non-blocking). */
export async function drainPendingQuickCollabMessages(deps?: QuickCollabDaemonDeps): Promise<number> {
  const loadCred = deps?.loadCredential ?? loadDaemonCredential;
  const cred = await loadCred();
  if (!cred?.serverUrl || !cred?.serverId || !cred?.token) return 0;
  const fetchFn = deps?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_HTTP_TIMEOUT_MS);
  let messages: QuickCollabDeliverPayload[] = [];
  try {
    const headers = await resolveDaemonServerAuthHeaders({
      serverId: cred.serverId,
      token: cred.token,
    });
    const res = await fetchFn(`${cred.serverUrl.replace(/\/+$/, '')}${QUICK_COLLAB_API_PATH}/pending`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!res.ok) return 0;
    const json = (await res.json()) as { messages?: QuickCollabDeliverPayload[] };
    messages = Array.isArray(json.messages) ? json.messages : [];
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
  let delivered = 0;
  for (const m of messages) {
    const outcome = await deliverQuickCollabPayload(m, deps);
    if (outcome === 'delivered') delivered += 1;
  }
  return delivered;
}

export class QuickCollabClientError extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  constructor(code: string, message: string, httpStatus?: number) {
    super(message);
    this.name = 'QuickCollabClientError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

async function callQuickCollabMcpApi<T>(
  path: string,
  body: Record<string, unknown>,
  deps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null },
): Promise<T> {
  const loadCred = deps?.loadCredential ?? loadDaemonCredential;
  const cred = await loadCred();
  if (!cred?.serverUrl || !cred?.serverId || !cred?.token) {
    throw new QuickCollabClientError('quick_collab_not_connected', 'Daemon is not bound to a server');
  }
  const fetchFn = deps?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_HTTP_TIMEOUT_MS);
  try {
    const headers = await resolveDaemonServerAuthHeaders(
      {
        serverId: cred.serverId,
        token: cred.token,
        ...(deps?.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: deps.sharedMachineAuthority } : {}),
      },
      { extraHeaders: { 'Content-Type': 'application/json' } },
    );
    const res = await fetchFn(`${cred.serverUrl.replace(/\/+$/, '')}${QUICK_COLLAB_API_PATH}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const code = typeof json.error === 'string' ? json.error : 'quick_collab_request_failed';
      const msg = typeof json.message === 'string' ? json.message : code;
      throw new QuickCollabClientError(code, msg, res.status);
    }
    return json as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function quickCollabMcpList(
  params: { hostSessionKey: string; includeCandidates?: boolean },
  deps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null },
): Promise<{ agents: QuickCollabAgentDto[]; candidates?: QuickCollabCandidatesResponse }> {
  return callQuickCollabMcpApi('/mcp/list', params, deps);
}

export async function quickCollabMcpAdd(
  params: {
    hostSessionKey: string;
    targetSessionKey: string;
    targetServerId?: string;
    customAlias?: string;
  },
  deps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null },
): Promise<{ agent: QuickCollabAgentDto; duplicated?: boolean; count: number }> {
  return callQuickCollabMcpApi('/mcp/add', params, deps);
}

export async function quickCollabMcpRemove(
  params: {
    hostSessionKey: string;
    agentId?: string;
    targetServerId?: string;
    targetSessionKey?: string;
    alias?: string;
  },
  deps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null },
): Promise<{ ok: true; id: string; removedAlias?: string; count: number }> {
  return callQuickCollabMcpApi('/mcp/remove', params, deps);
}
