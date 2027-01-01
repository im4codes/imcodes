import type { ContextNamespace, ProcessedContextProjection } from '../../shared/context-types.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import { SESSION_HISTORY_TOOL_EVENT_TYPES, SESSION_TEXT_HISTORY_DEFAULT_LIMIT, SESSION_TEXT_HISTORY_MAX_CHARS, SESSION_TEXT_HISTORY_MAX_LIMIT, type SessionTextMessage } from '../../shared/session-history.js';
import { QUICK_COLLAB_TIMELINE_EVENTS } from '../../shared/quick-collab-agents.js';
import {
  LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
  formatVoiceSummaryForHistory,
} from '../../shared/live-control-voice-summary.js';
import { redactSensitiveText } from '../../shared/redact-secrets.js';
import { isSensitiveKey, isSensitiveValue, REDACTED, scrubSensitiveQueryParams } from '../../shared/logging/redact.js';
import { timelineStore } from './timeline-store.js';
import { withProjectionBusyRetry } from './timeline-projection-retry.js';
import type { SessionRecord } from '../store/session-store.js';
import type { TimelineTextTailOptions } from './timeline-projection-types.js';

/** The same canonical text-only reader serves MCP and cross-provider handoffs. */
export async function readSessionTextMessages(
  sessionName: string,
  limit = SESSION_TEXT_HISTORY_DEFAULT_LIMIT,
  through?: TimelineTextTailOptions['through'],
  redact = true,
  options?: { excludeDaemonNotices?: boolean },
): Promise<SessionTextMessage[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > SESSION_TEXT_HISTORY_MAX_LIMIT) throw new Error(`limit must be 1..${SESSION_TEXT_HISTORY_MAX_LIMIT}`);
  const includeQuickCollab = !options?.excludeDaemonNotices
    && !through
    && typeof timelineStore.readByTypesPreferred === 'function';
  const events = await withProjectionBusyRetry(() =>
    timelineStore.readCompletedTextTail(sessionName, limit, { visibleOnly: true, ...(through ? { through } : {}) }),
  );
  const quickCollabEvents = includeQuickCollab
    ? await timelineStore.readByTypesPreferred(
        sessionName,
        [
          QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND,
          QUICK_COLLAB_TIMELINE_EVENTS.REPLY,
          LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
        ],
        { limit },
      ).catch(() => [])
    : [];
  const baseItems = events
    .filter((event) => event.type === 'user.message' || (event.type === 'assistant.text' && event.payload.streaming !== true))
    .filter((event) => event.hidden !== true && event.payload.hidden !== true)
    .filter((event) => !options?.excludeDaemonNotices || !(event.type === 'assistant.text' && typeof event.payload.noticeCode === 'string'))
    .map((event) => {
      const raw = event.payload.text ?? event.payload.content ?? event.payload.message;
      const text = typeof raw === 'string' ? raw : '';
      return { eventId: event.eventId, role: event.type === 'user.message' ? 'user' as const : 'assistant' as const, text, ts: event.ts };
    });
  const qcItems = quickCollabEvents
    .filter((event) => event.hidden !== true && event.payload.hidden !== true)
    .map((event) => {
      if (event.type === LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT) {
        return {
          eventId: event.eventId,
          role: 'assistant' as const,
          text: formatVoiceSummaryForHistory(event.payload),
          ts: event.ts,
        };
      }
      const p = event.payload as Record<string, unknown>;
      if (event.type === QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND) {
        const displayText = typeof p.displayText === 'string' ? p.displayText.trim() : '';
        const body = typeof p.body === 'string' ? p.body.trim() : '';
        const content = displayText || body;
        return {
          eventId: event.eventId,
          role: 'user' as const,
          text: content ? `[Quick-Collab Outbound] ${content}` : '',
          ts: event.ts,
        };
      }
      const replyText = typeof p.replyText === 'string' ? p.replyText.trim() : '';
      const from = typeof p.banner === 'string' && p.banner.trim()
        ? p.banner.trim()
        : (typeof p.fromAlias === 'string' && p.fromAlias.trim() ? p.fromAlias.trim() : 'agent');
      return {
        eventId: event.eventId,
        role: 'assistant' as const,
        text: replyText ? `[Quick-Collab Reply from ${from}]: ${replyText}` : '',
        ts: event.ts,
      };
    });
  const merged = [...baseItems, ...qcItems]
    .filter((item) => item.text.trim().length > 0)
    .sort((a, b) => a.ts - b.ts || a.eventId.localeCompare(b.eventId))
    .slice(-limit);
  const budget = Math.floor(SESSION_TEXT_HISTORY_MAX_CHARS / Math.max(1, merged.length));
  return merged.map((item) => {
    const text = redact ? redactSensitiveText(item.text) : item.text;
    return {
      eventId: item.eventId,
      role: item.role,
      text: text.slice(0, budget),
      ts: item.ts,
      truncated: text.length > budget,
    };
  });
}

/** Reuse the processed-summary store's indexed namespace+session filter. */
export async function readSessionSummaries(sessionName: string, namespace: ContextNamespace, limit = SESSION_TEXT_HISTORY_DEFAULT_LIMIT, redact = true) {
  if (!Number.isInteger(limit) || limit < 1 || limit > SESSION_TEXT_HISTORY_MAX_LIMIT) throw new Error(`limit must be 1..${SESSION_TEXT_HISTORY_MAX_LIMIT}`);
  const groups = await Promise.all(['recent_summary', 'master_summary'].map((kind) =>
    getContextStoreClient().run<ProcessedContextProjection[]>('listProcessedProjections', [namespace, kind, { sessionName, excludeArchived: true, limit }])));
  const rows = groups.flat().filter((row) => row.content?.sessionName === sessionName && row.status !== 'archived' && row.status !== 'archived_dedup')
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).slice(0, limit);
  const budget = Math.floor(SESSION_TEXT_HISTORY_MAX_CHARS / Math.max(1, rows.length));
  return rows.map((row) => {
    const summary = redact ? redactSensitiveText(row.summary) : row.summary;
    return { id: row.id, summary: summary.slice(0, budget), updatedAt: row.updatedAt, truncated: summary.length > budget,
      sourceLookup: { kind: 'projection' as const, projectionId: row.id } };
  });
}

/** Resolve only exact persisted IDs on this daemon; never labels or filesystem paths.
 * A canonical name wins over backend IDs, which may collide across providers.
 */
export function resolveHistorySession(sessions: readonly SessionRecord[], id: string): SessionRecord[] {
  const named = sessions.find((session) => session.name === id);
  if (named) return [named];
  return sessions.filter((session) => [session.sessionInstanceId, session.providerSessionId,
    session.providerResumeId, session.ccSessionId, session.codexSessionId,
    session.geminiSessionId, session.opencodeSessionId].includes(id));
}

const EXTRA_TOOL_SENSITIVE_KEY_RE = /^(?:token|secret|apiKey|privateKey|secretKey|refreshToken|authToken|idToken|sessionToken|clientSecret|webhookSecret|x-api-key|x-auth-token)$/i;

function isSensitiveToolFieldKey(key: string): boolean {
  return isSensitiveKey(key) || EXTRA_TOOL_SENSITIVE_KEY_RE.test(key);
}

function sanitizeToolString(value: string, seen: WeakSet<object>): string {
  if (isSensitiveValue(value)) return REDACTED;
  const trimmed = value.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object') {
        return JSON.stringify(sanitizeToolPayloadValue(parsed, seen));
      }
    } catch {
      // Not valid JSON; treat as plain string below.
    }
  }
  return scrubSensitiveQueryParams(redactSensitiveText(value));
}

function sanitizeToolPayloadValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return sanitizeToolString(value, seen);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeToolPayloadValue(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveToolFieldKey(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = sanitizeToolPayloadValue(entry, seen);
    }
  }
  return out;
}

/** Bounded raw tool call/result payloads; IDs survive even when the payload is truncated. */
export async function readSessionToolEvents(
  sessionName: string,
  limit = SESSION_TEXT_HISTORY_DEFAULT_LIMIT,
  redact = false,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > SESSION_TEXT_HISTORY_MAX_LIMIT) throw new Error(`limit must be 1..${SESSION_TEXT_HISTORY_MAX_LIMIT}`);
  const events = (await withProjectionBusyRetry(() =>
    timelineStore.readByTypesPreferred(sessionName, [...SESSION_HISTORY_TOOL_EVENT_TYPES], { limit }),
  ))
    .filter((event) => (SESSION_HISTORY_TOOL_EVENT_TYPES as readonly string[]).includes(event.type)
      && event.hidden !== true && event.payload.hidden !== true);
  const budget = Math.floor(SESSION_TEXT_HISTORY_MAX_CHARS / Math.max(1, events.length));
  return events.map((event) => {
    const rawPayload = redact
      ? JSON.stringify(sanitizeToolPayloadValue(event.payload))
      : JSON.stringify(event.payload);
    const payload = redact ? redactSensitiveText(rawPayload) : rawPayload;
    return { eventId: event.eventId, type: event.type, ts: event.ts,
      toolCallId: typeof event.payload.toolCallId === 'string' ? event.payload.toolCallId : null,
      payload: payload.slice(0, budget), truncated: payload.length > budget };
  });
}

/** Parent links, not project names/labels, define the conversation boundary. */
export function canReadSessionHistory(callerName: string, targetName: string, sessions: readonly SessionRecord[]): boolean {
  const byName = new Map(sessions.map((session) => [session.name, session]));
  if (!byName.has(callerName) || !byName.has(targetName)) return false;
  if (callerName === targetName) return true;
  const root = (name: string): string | null => {
    const seen = new Set<string>();
    let current = byName.get(name);
    while (current) {
      if (seen.has(current.name)) return null;
      seen.add(current.name);
      if (!current.parentSession) return current.name;
      current = byName.get(current.parentSession);
    }
    return null;
  };
  const callerRoot = root(callerName);
  return callerRoot !== null && callerRoot === root(targetName);
}
