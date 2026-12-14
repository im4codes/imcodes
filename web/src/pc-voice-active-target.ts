import {
  MSG_COMMAND_ACK,
  MSG_COMMAND_FAILED,
} from '@shared/ack-protocol.js';
import {
  GLOBAL_VOICE_RECENT_MESSAGES_MAX,
  GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS,
  GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS,
  truncateUnicodeSafe,
  type GlobalVoiceActiveSessionState,
  type GlobalVoiceActiveTarget,
  type GlobalVoiceRecentMessage,
  type GlobalVoiceSendResult,
} from '@shared/pc-voice-global.js';
import { isUserDeletedTimelineEvent } from '../../src/shared/timeline/merge.js';
import { projectAssistantTextForDisplay, type TimelineEvent } from '../../src/shared/timeline/types.js';
import { getPendingQuestionKey, type AskQuestionDisposition } from './ask-question-dismiss.js';
import { findPendingAsyncQuestions, findTrailingAskQuestion } from './find-pending-question.js';
import { sendSessionViaHttpOptionalScope, type SessionSendClient } from './session-send-transport.js';
import type { WsClient } from './ws-client.js';
import { requestActiveTimelineRefreshAfterUserAction } from './hooks/useTimeline.js';
import type { SubSession } from './hooks/useSubSessions.js';
import type { SessionInfo } from './types.js';

export function mapSessionStateToGlobalVoiceState(
  rawState: string | null | undefined,
  hasPendingQuestion: boolean,
): GlobalVoiceActiveSessionState {
  if (hasPendingQuestion && rawState !== 'stopped' && rawState !== 'error') return 'waiting';
  switch (rawState) {
    case 'error':
      return 'error';
    case 'stopped':
      return 'stopped';
    case 'running':
    case 'queued':
    case 'starting':
    case 'stopping':
      return 'running';
    default:
      return 'idle';
  }
}

function compactPreviewMessageText(rawText: string): string {
  const collapsed = rawText.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!collapsed) return '';
  return truncateUnicodeSafe(collapsed, GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS, '…');
}

function isInlineQuestionClosed(
  closedQuestions: ReadonlyMap<string, AskQuestionDisposition> | undefined,
  sessionName: string,
  toolUseId: string,
  eventId?: string,
): boolean {
  if (!closedQuestions) return false;
  const disp = closedQuestions.get(getPendingQuestionKey(sessionName, toolUseId, eventId));
  return disp === 'answered' || disp === 'inline_dismissed';
}

export function hasOpenInlineAskQuestion(params: {
  sessionName: string;
  events: readonly TimelineEvent[];
  closedQuestions?: ReadonlyMap<string, AskQuestionDisposition>;
}): boolean {
  const { sessionName, events, closedQuestions } = params;
  if (!sessionName || !Array.isArray(events) || events.length === 0) return false;

  const trailing = findTrailingAskQuestion(events);
  if (trailing && !isInlineQuestionClosed(closedQuestions, sessionName, trailing.toolUseId, trailing.eventId)) {
    return true;
  }

  const asyncQuestions = findPendingAsyncQuestions(events);
  for (const aq of asyncQuestions) {
    if (!isInlineQuestionClosed(closedQuestions, sessionName, aq.toolUseId, aq.eventId)) {
      return true;
    }
  }
  return false;
}

export function extractGlobalVoiceRecentMessages(
  events: readonly TimelineEvent[],
  maxCount = GLOBAL_VOICE_RECENT_MESSAGES_MAX,
): GlobalVoiceRecentMessage[] {
  if (!Array.isArray(events) || events.length === 0 || maxCount <= 0) return [];
  const collected: GlobalVoiceRecentMessage[] = [];
  for (let i = events.length - 1; i >= 0 && collected.length < maxCount; i -= 1) {
    const event = events[i];
    if (!event || event.hidden || isUserDeletedTimelineEvent(event)) continue;
    if (event.type === 'assistant.text') {
      const projected = projectAssistantTextForDisplay(event.payload?.text).text;
      const text = compactPreviewMessageText(projected);
      if (!text) continue;
      collected.push({
        role: 'assistant',
        text,
        ...(typeof event.ts === 'number' && Number.isFinite(event.ts) ? { ts: event.ts } : {}),
      });
      continue;
    }
    if (event.type === 'user.message') {
      if (event.payload?.automation === true) continue;
      const raw = typeof event.payload?.text === 'string' ? event.payload.text : '';
      const text = compactPreviewMessageText(raw);
      if (!text) continue;
      collected.push({
        role: 'user',
        text,
        ...(typeof event.ts === 'number' && Number.isFinite(event.ts) ? { ts: event.ts } : {}),
      });
    }
  }
  collected.reverse();
  return collected;
}

export interface ResolveGlobalVoiceActiveTargetParams {
  authenticated: boolean;
  selectedServerId: string | null;
  serverName: string | null;
  manualDashboard: boolean;
  activeSession: string | null;
  focusedSubId: string | null;
  openSubIds: ReadonlySet<string>;
  sessions: readonly SessionInfo[];
  subSessions: readonly SubSession[];
  pendingQuestions: ReadonlyArray<{ sessionName: string }>;
  closedQuestions?: ReadonlyMap<string, AskQuestionDisposition>;
  getTimelineEvents: (serverId: string, sessionName: string) => readonly TimelineEvent[];
}

export function resolveGlobalVoiceActiveTarget(
  params: ResolveGlobalVoiceActiveTargetParams,
): GlobalVoiceActiveTarget | null {
  const {
    authenticated,
    selectedServerId,
    serverName,
    manualDashboard,
    activeSession,
    focusedSubId,
    openSubIds,
    sessions,
    subSessions,
    pendingQuestions,
    closedQuestions,
    getTimelineEvents,
  } = params;
  if (!authenticated || !selectedServerId || manualDashboard) return null;
  const resolvedServerName = serverName?.trim() || selectedServerNameFallback(selectedServerId);

  if (focusedSubId && openSubIds.has(focusedSubId)) {
    const sub = subSessions.find((item) => item.id === focusedSubId);
    if (!sub) return null;
    const label = sub.label?.trim() || sub.type || sub.sessionName;
    const events = getTimelineEvents(selectedServerId, sub.sessionName);
    const hasPendingQuestion = pendingQuestions.some((q) => q.sessionName === sub.sessionName)
      || hasOpenInlineAskQuestion({ sessionName: sub.sessionName, events, closedQuestions });
    const state = mapSessionStateToGlobalVoiceState(sub.state, hasPendingQuestion);
    const recentMessages = extractGlobalVoiceRecentMessages(events);
    return {
      serverId: selectedServerId,
      serverName: resolvedServerName,
      sessionName: sub.sessionName,
      label,
      isSub: true,
      state,
      recentMessages,
    };
  }

  if (activeSession) {
    const main = sessions.find((item) => item.name === activeSession);
    if (!main) return null;
    const label = main.label?.trim() || main.project?.trim() || main.name;
    const events = getTimelineEvents(selectedServerId, main.name);
    const hasPendingQuestion = pendingQuestions.some((q) => q.sessionName === main.name)
      || hasOpenInlineAskQuestion({ sessionName: main.name, events, closedQuestions });
    const state = mapSessionStateToGlobalVoiceState(main.state, hasPendingQuestion);
    const recentMessages = extractGlobalVoiceRecentMessages(events);
    return {
      serverId: selectedServerId,
      serverName: resolvedServerName,
      sessionName: main.name,
      label,
      isSub: false,
      state,
      recentMessages,
    };
  }

  return null;
}

function selectedServerNameFallback(serverId: string): string {
  return serverId;
}

export type GlobalVoiceWsClient = SessionSendClient & Partial<Pick<WsClient, 'onMessage'>>;

export interface DispatchGlobalVoiceTextParams {
  ws: GlobalVoiceWsClient | null | undefined;
  serverId: string | null | undefined;
  liveTarget: GlobalVoiceActiveTarget | null;
  requestTarget?: GlobalVoiceActiveTarget | null;
  text: string;
  uiLocale?: string;
  ackTimeoutMs?: number;
  onSent?: () => void;
}

function waitForWsSendSettlement(params: {
  ws: GlobalVoiceWsClient;
  commandId: string;
  sessionName: string;
  sessionLabel: string;
  timeoutMs: number;
  sendFn: () => void;
}): Promise<GlobalVoiceSendResult> {
  const { ws, commandId, sessionName, sessionLabel, timeoutMs, sendFn } = params;
  if (typeof ws.onMessage !== 'function') {
    return Promise.resolve({ ok: false, sessionLabel, error: 'ack_unavailable' });
  }
  return new Promise<GlobalVoiceSendResult>((resolveOut) => {
    let settled = false;
    let unsub: (() => void) | null = null;
    const timer = setTimeout(() => {
      finish({ ok: false, sessionLabel, error: 'send_timeout' });
    }, Math.max(100, timeoutMs));

    const finish = (result: GlobalVoiceSendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        unsub?.();
      } catch {
        // Ignore unsubscribe failures.
      }
      resolveOut(result);
    };

    unsub = ws.onMessage!((rawMsg) => {
      const msg = rawMsg as unknown as Record<string, unknown>;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === MSG_COMMAND_ACK && msg.commandId === commandId) {
        const status = typeof msg.status === 'string' ? msg.status : '';
        if (status === 'error' || status === 'conflict') {
          const error = typeof msg.error === 'string' && msg.error ? msg.error : status;
          finish({ ok: false, sessionLabel, error });
          return;
        }
        finish({ ok: true, sessionLabel });
        return;
      }
      if (msg.type === MSG_COMMAND_FAILED && msg.commandId === commandId) {
        const reason = typeof msg.reason === 'string' && msg.reason ? msg.reason : 'send_failed';
        finish({ ok: false, sessionLabel, error: reason });
        return;
      }
      if (msg.type === 'timeline.event') {
        const ev = msg.event as { type?: unknown; payload?: Record<string, unknown> } | undefined;
        if (ev?.type === 'user.message' && ev.payload?.clientMessageId === commandId) {
          finish({ ok: true, sessionLabel });
          return;
        }
      }
      if (
        msg.type === 'session.event'
        && msg.event === 'disconnected'
        && (!msg.session || msg.session === sessionName)
      ) {
        finish({ ok: false, sessionLabel, error: 'disconnected' });
      }
    });

    try {
      sendFn();
    } catch (err) {
      finish({
        ok: false,
        sessionLabel,
        error: err instanceof Error ? err.message : String(err || 'ws_send_failed'),
      });
    }
  });
}

export async function dispatchGlobalVoiceTextToActiveSession(
  params: DispatchGlobalVoiceTextParams,
): Promise<GlobalVoiceSendResult> {
  const {
    ws,
    serverId,
    liveTarget,
    requestTarget,
    text,
    uiLocale,
    ackTimeoutMs = GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS,
    onSent,
  } = params;
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) {
    return { ok: false, error: 'empty_text' };
  }
  if (!liveTarget || !serverId || liveTarget.serverId !== serverId) {
    return { ok: false, error: 'no_active_session' };
  }
  if (
    requestTarget !== undefined
    && (
      !requestTarget
      || requestTarget.serverId !== liveTarget.serverId
      || requestTarget.sessionName !== liveTarget.sessionName
    )
  ) {
    return { ok: false, error: 'no_active_session' };
  }

  const commandId = globalThis.crypto?.randomUUID?.()
    ?? `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const payload: Record<string, unknown> = {
    sessionName: liveTarget.sessionName,
    text: trimmed,
    ...(uiLocale ? { uiLocale } : {}),
    commandId,
  };

  if (ws) {
    let wsSyncThrew = false;
    const wsResult = await waitForWsSendSettlement({
      ws,
      commandId,
      sessionName: liveTarget.sessionName,
      sessionLabel: liveTarget.label,
      timeoutMs: ackTimeoutMs,
      sendFn: () => {
        try {
          if (typeof ws.sendSessionCommandUrgent === 'function') {
            ws.sendSessionCommandUrgent('send', payload);
          } else {
            ws.sendSessionCommand('send', payload);
          }
        } catch (err) {
          wsSyncThrew = true;
          throw err;
        }
      },
    });
    if (!wsSyncThrew) {
      if (wsResult.ok) {
        (onSent ?? requestActiveTimelineRefreshAfterUserAction)();
      }
      return wsResult;
    }
    // Synchronous WS throw (e.g. socket closed/not connected) falls through to single HTTP fallback.
  }

  try {
    await sendSessionViaHttpOptionalScope(serverId, payload, ws?.getExplicitAccountUserId?.());
    (onSent ?? requestActiveTimelineRefreshAfterUserAction)();
    return { ok: true, sessionLabel: liveTarget.label };
  } catch (err) {
    return {
      ok: false,
      sessionLabel: liveTarget.label,
      error: err instanceof Error ? err.message : String(err || 'send_failed'),
    };
  }
}
