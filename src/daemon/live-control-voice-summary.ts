/**
 * Strictly non-triggering durable timeline persistence for realtime chat voice
 * call summaries (`live_control.append_voice_summary`).
 *
 * Security, atomicity & liveness invariants:
 * - Verifies session ownership before writing.
 * - Validates and bounds every field via `sanitizeLiveControlVoiceSummaryPayload`.
 * - Uses a deterministic `eventId` derived from `(sessionName, callId)`.
 * - Serializes concurrent requests for the same `(sessionName, callId)` with an
 *   in-flight promise lock so two concurrent commands can never both emit.
 * - Checks exact persisted SQLite rows via `timelineStore.hasEventIdPreferred`
 *   (no 100-row tail cap) and fails closed on lookup errors instead of treating
 *   failures as non-existent.
 * - NEVER touches any agent send queue, PTY, or transport provider.
 */
import { createHash } from 'node:crypto';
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

const seenCallIdsBySession = new Map<string, Set<string>>();
const inFlightByKey = new Map<string, Promise<{ ok: boolean; deduplicated?: boolean; error?: LiveControlVoiceSummaryErrorCode }>>();

export function deriveVoiceSummaryEventId(sessionName: string, callId: string): string {
  const hash = createHash('sha256')
    .update(`${sessionName}\0${callId}`)
    .digest('hex')
    .slice(0, 24);
  return `lcvs_${hash}`;
}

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

async function checkPersistedEventId(sessionName: string, eventId: string): Promise<boolean> {
  if (typeof timelineStore.hasEventIdPreferred === 'function') {
    return timelineStore.hasEventIdPreferred(sessionName, eventId);
  }
  throw new Error('timeline_store_lookup_unavailable');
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
  const lockKey = `${sessionName}\0${callId}`;
  const existingFlight = inFlightByKey.get(lockKey);
  if (existingFlight) {
    const firstResult = await existingFlight;
    if (firstResult.ok) {
      sendAck(serverLink, commandId, sessionName, 'accepted');
      return { ok: true, deduplicated: true };
    }
    sendAck(serverLink, commandId, sessionName, 'error', firstResult.error);
    return firstResult;
  }

  const work = (async (): Promise<{ ok: boolean; deduplicated?: boolean; error?: LiveControlVoiceSummaryErrorCode }> => {
    if (seenCallIdsBySession.get(sessionName)?.has(callId)) {
      return { ok: true, deduplicated: true };
    }
    const eventId = deriveVoiceSummaryEventId(sessionName, callId);
    let alreadyExists: boolean;
    try {
      alreadyExists = await checkPersistedEventId(sessionName, eventId);
    } catch (err) {
      // Fail closed: never risk duplicating a durable card when lookup fails.
      logger.warn({ err, sessionName, callId }, 'voice summary exact dedup lookup failed');
      return { ok: false, error: LIVE_CONTROL_VOICE_SUMMARY_ERRORS.INVALID_REQUEST };
    }
    if (alreadyExists) {
      rememberCallId(sessionName, callId);
      return { ok: true, deduplicated: true };
    }

    rememberCallId(sessionName, callId);
    timelineEmitter.emit(
      sessionName,
      LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
      sanitized.payload as unknown as Record<string, unknown>,
      { source: 'daemon', confidence: 'high', eventId },
    );
    return { ok: true, deduplicated: false };
  })();

  inFlightByKey.set(lockKey, work);
  try {
    const result = await work;
    sendAck(serverLink, commandId, sessionName, result.ok ? 'accepted' : 'error', result.error);
    return result;
  } finally {
    if (inFlightByKey.get(lockKey) === work) {
      inFlightByKey.delete(lockKey);
    }
  }
}

export function __resetVoiceSummaryDedupForTests(): void {
  seenCallIdsBySession.clear();
  inFlightByKey.clear();
}
