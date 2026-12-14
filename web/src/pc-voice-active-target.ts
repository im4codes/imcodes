import {
  GLOBAL_VOICE_RECENT_MESSAGES_MAX,
  GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS,
  type GlobalVoiceActiveSessionState,
  type GlobalVoiceActiveTarget,
  type GlobalVoiceRecentMessage,
  type GlobalVoiceSendResult,
} from '@shared/pc-voice-global.js';
import { isUserDeletedTimelineEvent } from '../../src/shared/timeline/merge.js';
import { projectAssistantTextForDisplay, type TimelineEvent } from '../../src/shared/timeline/types.js';
import { sendSessionViaHttpOptionalScope, type SessionSendClient } from './session-send-transport.js';
import { requestActiveTimelineRefreshAfterUserAction } from './hooks/useTimeline.js';
import type { SubSession } from './hooks/useSubSessions.js';
import type { SessionInfo } from './types.js';

export function mapSessionStateToGlobalVoiceState(
  rawState: string | null | undefined,
  hasPendingQuestion: boolean,
): GlobalVoiceActiveSessionState {
  if (hasPendingQuestion) return 'waiting';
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
  if (collapsed.length <= GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS - 1).trimEnd()}…`;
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
    getTimelineEvents,
  } = params;
  if (!authenticated || !selectedServerId || manualDashboard) return null;
  const resolvedServerName = serverName?.trim() || selectedServerNameFallback(selectedServerId);

  if (focusedSubId && openSubIds.has(focusedSubId)) {
    const sub = subSessions.find((item) => item.id === focusedSubId);
    if (!sub) return null;
    const label = sub.label?.trim() || sub.type || sub.sessionName;
    const hasPendingQuestion = pendingQuestions.some((q) => q.sessionName === sub.sessionName);
    const state = mapSessionStateToGlobalVoiceState(sub.state, hasPendingQuestion);
    const recentMessages = extractGlobalVoiceRecentMessages(getTimelineEvents(selectedServerId, sub.sessionName));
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
    const hasPendingQuestion = pendingQuestions.some((q) => q.sessionName === main.name);
    const state = mapSessionStateToGlobalVoiceState(main.state, hasPendingQuestion);
    const recentMessages = extractGlobalVoiceRecentMessages(getTimelineEvents(selectedServerId, main.name));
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

export interface DispatchGlobalVoiceTextParams {
  ws: SessionSendClient | null | undefined;
  serverId: string | null | undefined;
  liveTarget: GlobalVoiceActiveTarget | null;
  text: string;
  uiLocale?: string;
  onSent?: () => void;
}

export async function dispatchGlobalVoiceTextToActiveSession(
  params: DispatchGlobalVoiceTextParams,
): Promise<GlobalVoiceSendResult> {
  const { ws, serverId, liveTarget, text, uiLocale, onSent } = params;
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) {
    return { ok: false, error: 'empty_text' };
  }
  if (!liveTarget || !serverId || liveTarget.serverId !== serverId) {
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
    try {
      if (typeof ws.sendSessionCommandUrgent === 'function') {
        ws.sendSessionCommandUrgent('send', payload);
      } else {
        ws.sendSessionCommand('send', payload);
      }
      (onSent ?? requestActiveTimelineRefreshAfterUserAction)();
      return { ok: true, sessionLabel: liveTarget.label };
    } catch {
      // Fall through to HTTP fallback below so delivery result is awaited accurately.
    }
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
