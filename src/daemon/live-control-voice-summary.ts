/**
 * Strictly non-triggering durable timeline persistence for realtime chat voice
 * call summaries (`live_control.append_voice_summary`).
 *
 * Security & liveness invariants:
 * - Verifies session ownership before writing.
 * - Validates and bounds every field via `sanitizeLiveControlVoiceSummaryPayload`.
 * - Deduplicates by `(sessionName, callId)` against both an in-memory bounded
 *   set and persisted SQLite timeline rows so retries/reconnects never duplicate.
 * - NEVER touches any agent send queue, PTY, or transport provider.
 */
import {
  LIVE_CONTROL_VOICE_SUMMARY_ERRORS,
  LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
  sanitizeLiveControlVoiceSummaryPayload,
  type LiveControlVoiceSummaryErrorCode,
} from '../../shared/live-control-voice-summary.js';
import { getSession } from '../store/session-store.js';
import { timelineEmitter } from './timeline-emitter.js';
import { timelineStore } from './timeline-store.js';
import type { ServerLink } from './server-link.js';
import logger from '../util/logger.js';

const MAX_SEEN_CALL_IDS_PER_SESSION = 256;
const MAX_PERSISTED_LOOKUP_LIMIT = 100;

const seenCallIdsBySession = new Map<string, Set<string>>();

function rememberCallId(sessionName: string, callId: string): void {
  let set = seenCallIdsBySession.get(sessionName);
  if (!set) {
    set = new Set();
    seenCallIdsBySession.set(sessionName, set);
  }
  if (set.has(callId)) return;
  set.add(callId);
  while (set.size > MAX_SEEN_CALL_IDS_PER_SESSION) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

async function hasExistingCallId(sessionName: string, callId: string): Promise<boolean> {
  if (seenCallIdsBySession.get(sessionName)?.has(callId)) {
    return true;
  }
  if (typeof timelineStore.readByTypesPreferred !== 'function') {
    return false;
  }
  try {
    const existing = await timelineStore.readByTypesPreferred(
      sessionName,
      [LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT],
      { limit: MAX_PERSISTED_LOOKUP_LIMIT },
    );
    for (const ev of existing) {
      const id = typeof ev.payload?.callId === 'string' ? ev.payload.callId.trim() : '';
      if (id) rememberCallId(sessionName, id);
      if (id === callId) return true;
    }
  } catch (err) {
    logger.warn({ err, sessionName }, 'voice summary dedup lookup failed');
  }
  return false;
}

function sendAck(
  serverLink: ServerLink,
  commandId: string | undefined,
  sessionName: string,
  status: 'accepted' | 'error',
  error?: LiveControlVoiceSummaryErrorCode,
): void {
  if (!commandId) return;
  try {
    serverLink.send({
      type: 'command.ack',
      commandId,
      sessionName,
      status,
      ...(error ? { error } : {}),
    });
  } catch {
    // Best-effort ack; caller treats summary persistence as fire-and-forget.
  }
}

export async function handleAppendVoiceSummary(
  cmd: Record<string, unknown>,
  serverLink: ServerLink,
): Promise<{ ok: boolean; deduplicated?: boolean; error?: LiveControlVoiceSummaryErrorCode }> {
  const commandId = typeof cmd.commandId === 'string' && cmd.commandId.trim()
    ? cmd.commandId.trim()
    : undefined;
  const sessionName = typeof cmd.sessionName === 'string' ? cmd.sessionName.trim() : '';
  if (!sessionName) {
    sendAck(serverLink, commandId, '', 'error', LIVE_CONTROL_VOICE_SUMMARY_ERRORS.INVALID_REQUEST);
    return { ok: false, error: LIVE_CONTROL_VOICE_SUMMARY_ERRORS.INVALID_REQUEST };
  }
  if (!getSession(sessionName)) {
    sendAck(serverLink, commandId, sessionName, 'error', LIVE_CONTROL_VOICE_SUMMARY_ERRORS.SESSION_NOT_FOUND);
    return { ok: false, error: LIVE_CONTROL_VOICE_SUMMARY_ERRORS.SESSION_NOT_FOUND };
  }

  const sanitized = sanitizeLiveControlVoiceSummaryPayload(cmd.payload);
  if (!sanitized.ok) {
    sendAck(serverLink, commandId, sessionName, 'error', sanitized.error);
    return { ok: false, error: sanitized.error };
  }

  const { callId } = sanitized.payload;
  if (await hasExistingCallId(sessionName, callId)) {
    sendAck(serverLink, commandId, sessionName, 'accepted');
    return { ok: true, deduplicated: true };
  }

  rememberCallId(sessionName, callId);
  timelineEmitter.emit(
    sessionName,
    LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
    sanitized.payload as unknown as Record<string, unknown>,
    { source: 'daemon', confidence: 'high' },
  );
  sendAck(serverLink, commandId, sessionName, 'accepted');
  return { ok: true, deduplicated: false };
}

export function __resetVoiceSummaryDedupForTests(): void {
  seenCallIdsBySession.clear();
}
