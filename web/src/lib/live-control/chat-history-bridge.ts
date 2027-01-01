/**
 * Chat history extraction, sanitization, and on-demand pagination helpers for
 * realtime chat voice/video conversations.
 *
 * Security & privacy invariants:
 * - Reads strictly from the bound session's scoped cache key (never crosses
 *   owned, companion, or external-relay boundaries).
 * - Strips internal `<imcodes-*>` system blocks, task/supervision markers,
 *   inline data URLs / base64 payloads, and tool noise.
 * - Caps initial seed (~10 turns / 3,200 chars), rolling reconnect context
 *   (~1,600 chars), and distilled voice-discussion context (~600 chars).
 */
import type { TimelineEvent } from '../../ws-client.js';
import { getCachedTimelineEvents, scopeRelayServerId } from '../../hooks/useTimeline.js';
import {
  LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
  formatVoiceSummaryForHistory,
} from '@shared/live-control-voice-summary.js';
import { stripTaskPairMarkersForDisplay } from '@shared/task-pair.js';
import { stripSupervisionExecutionMarkersForDisplay } from '@shared/supervision-config.js';
import type { LiveControlTranscriptEntry } from './fleet-registry.js';
import type { BrainTargetScope } from './brain-bridge.js';

export const CHAT_HISTORY_INITIAL_MAX_TURNS = 10;
export const CHAT_HISTORY_INITIAL_MAX_CHARS = 3_200;
export const CHAT_HISTORY_ROLLING_MAX_CHARS = 1_600;
export const VOICE_DISCUSSION_CONTEXT_MAX_CHARS = 600;

export interface CleanChatTurn {
  role: 'user' | 'assistant' | 'summary';
  text: string;
  ts: number;
}

const IMCODES_BLOCK_RE = /<imcodes-[a-z0-9_-]+(?:\s[^>]*)?>[\s\S]*?<\/imcodes-[a-z0-9_-]+>/gi;
const IMCODES_SELF_CLOSING_RE = /<imcodes-[a-z0-9_-]+(?:\s[^>]*)?\/>/gi;
const CONTEXT_SUMMARY_BLOCK_RE = /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi;
const DATA_URL_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{32,}/gi;
const LONG_BASE64_RE = /[A-Za-z0-9+/]{160,}={0,2}/g;
const HTML_COMMENT_MARKER_RE = /<!--\s*IMCODES_TASK[\s\S]*?-->/gi;

export function sanitizeChatTextForRealtime(raw: string): string {
  if (!raw) return '';
  let text = raw
    .replace(IMCODES_BLOCK_RE, ' ')
    .replace(IMCODES_SELF_CLOSING_RE, ' ')
    .replace(CONTEXT_SUMMARY_BLOCK_RE, ' ')
    .replace(HTML_COMMENT_MARKER_RE, ' ')
    .replace(DATA_URL_RE, '[inline-media]')
    .replace(LONG_BASE64_RE, '[encoded-data]');
  text = stripTaskPairMarkersForDisplay(stripSupervisionExecutionMarkersForDisplay(text));
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export function extractCleanChatTurns(
  events: readonly TimelineEvent[],
  opts?: { limit?: number; beforeTs?: number },
): CleanChatTurn[] {
  const limit = Math.max(1, Math.min(40, opts?.limit ?? CHAT_HISTORY_INITIAL_MAX_TURNS));
  const beforeTs = typeof opts?.beforeTs === 'number' && Number.isFinite(opts.beforeTs)
    ? opts.beforeTs
    : null;
  const turns: CleanChatTurn[] = [];
  for (const ev of events) {
    if (!ev || ev.hidden === true) continue;
    const payload = ev.payload as Record<string, unknown> | undefined;
    if (!payload || payload.hidden === true) continue;
    if (beforeTs !== null && ev.ts >= beforeTs) continue;

    if (ev.type === 'user.message') {
      const raw = typeof payload.text === 'string'
        ? payload.text
        : (typeof payload.content === 'string' ? payload.content : '');
      const text = sanitizeChatTextForRealtime(raw);
      if (text) turns.push({ role: 'user', text, ts: ev.ts });
      continue;
    }

    if (ev.type === 'assistant.text' && payload.streaming !== true && payload.pending !== true) {
      const raw = typeof payload.text === 'string'
        ? payload.text
        : (typeof payload.content === 'string' ? payload.content : '');
      const text = sanitizeChatTextForRealtime(raw);
      if (text) turns.push({ role: 'assistant', text, ts: ev.ts });
      continue;
    }

    if (ev.type === LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT) {
      const text = sanitizeChatTextForRealtime(formatVoiceSummaryForHistory(payload));
      if (text) turns.push({ role: 'summary', text, ts: ev.ts });
    }
  }
  turns.sort((a, b) => a.ts - b.ts);
  return turns.slice(-limit);
}

export function dedupeTimelineEvents(events: readonly TimelineEvent[]): TimelineEvent[] {
  const seen = new Set<string>();
  const out: TimelineEvent[] = [];
  for (const ev of events) {
    if (!ev) continue;
    const key = ev.eventId ? `id:${ev.eventId}` : `ts:${ev.ts}:${ev.type}:${ev.seq ?? 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ev);
  }
  return out;
}

export function fitHistoryTurnsToBudget(
  turns: readonly CleanChatTurn[],
  maxChars = CHAT_HISTORY_INITIAL_MAX_CHARS,
): CleanChatTurn[] {
  return fitTurnsToCharBudget(turns, maxChars);
}

/**
 * Resolve timeline cache events matching the exact bound target scope using
 * `useTimeline`'s canonical `scopeRelayServerId` helper (never hand-roll keys).
 */
export function getScopedTimelineEventsForChat(
  scope: BrainTargetScope | null | undefined,
  sessionName: string,
): TimelineEvent[] {
  if (!scope || !sessionName) return [];
  const scopedServerId = scopeRelayServerId(scope.serverId, scope.externalRelayOrigin);
  return getCachedTimelineEvents(scopedServerId, sessionName);
}

function fitTurnsToCharBudget(turns: readonly CleanChatTurn[], maxChars: number): CleanChatTurn[] {
  const result: CleanChatTurn[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    const prefix = turn.role === 'user' ? 'User: ' : (turn.role === 'summary' ? 'PriorVoice: ' : 'Assistant: ');
    const remaining = maxChars - used;
    if (remaining <= 24) break;
    const bodyBudget = Math.max(24, remaining - prefix.length - 1);
    const trimmed = turn.text.length > bodyBudget
      ? `${turn.text.slice(0, bodyBudget - 1).trimEnd()}…`
      : turn.text;
    const entry = { ...turn, text: trimmed };
    result.unshift(entry);
    used += prefix.length + trimmed.length + 1;
  }
  return result;
}

export function buildChatHistorySeedSummary(
  events: readonly TimelineEvent[],
  sessionLabel: string,
  opts?: { maxTurns?: number; maxChars?: number },
): string {
  const maxTurns = opts?.maxTurns ?? CHAT_HISTORY_INITIAL_MAX_TURNS;
  const maxChars = opts?.maxChars ?? CHAT_HISTORY_INITIAL_MAX_CHARS;
  const clean = extractCleanChatTurns(events, { limit: maxTurns });
  if (clean.length === 0) return '';
  const fitted = fitTurnsToCharBudget(clean, maxChars - 80);
  const lines = fitted.map((turn) => {
    const prefix = turn.role === 'user' ? 'User' : (turn.role === 'summary' ? 'PriorVoice' : 'Assistant');
    return `${prefix}: ${turn.text}`;
  });
  return `Recent chat history for "${sessionLabel}":\n${lines.join('\n')}`;
}

export function buildChatSystemPrompt(sessionLabel: string, sessionName: string): string {
  return [
    `You are in a realtime voice/video conversation attached to the IM.codes chat session "${sessionLabel}" (${sessionName}).`,
    'Default to natural, concise spoken replies. Answer direct questions directly without dispatching tasks unnecessarily.',
    'The user may turn on their camera or share their local screen at any time; describe or reason about what you see accurately.',
    'Use get_session_history when you need earlier conversation turns from this chat session.',
    'When the user asks for substantive coding, debugging, editing, research, or multi-step work, call dispatch_to_brain (it defaults to this bound chat session) and keep speaking briefly while the task runs.',
    'Never invent session names or claim a task finished before the completion notification arrives.',
    'Do not attempt raw mouse clicking or coordinate actions during a chat conversation.',
    'Stop speaking immediately when interrupted.',
  ].join(' ');
}

/**
 * Distill recent voice discussion turns into a concise, deduplicated context
 * block attached to `dispatch_to_brain` instructions.
 */
export function buildVoiceDiscussionContext(
  transcript: readonly LiveControlTranscriptEntry[],
  instruction: string,
  maxChars = VOICE_DISCUSSION_CONTEXT_MAX_CHARS,
): string {
  const normInstruction = instruction.trim().toLowerCase();
  const seen = new Set<string>();
  const lines: string[] = [];
  let used = 0;

  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const item = transcript[i];
    if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue;
    const text = sanitizeChatTextForRealtime(item.text);
    if (!text) continue;
    const key = `${item.role}:${text.toLowerCase()}`;
    if (seen.has(key)) continue;
    if (item.role === 'user' && normInstruction && text.toLowerCase() === normInstruction) continue;
    seen.add(key);

    const prefix = item.role === 'user' ? 'User' : 'VoiceAI';
    const remaining = maxChars - used;
    if (remaining <= 20) break;
    const maxLineBody = Math.min(200, Math.max(16, remaining - prefix.length - 3));
    const clipped = text.length > maxLineBody
      ? `${text.slice(0, maxLineBody - 1).trimEnd()}…`
      : text;
    const line = `${prefix}: ${clipped}`;
    lines.unshift(line);
    used += line.length + 1;
    if (lines.length >= 6) break;
  }

  return lines.join('\n');
}
