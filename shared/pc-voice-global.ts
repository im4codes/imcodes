/**
 * Shared types and protocol constants for the PC App external global voice
 * floating overlay, active-session status/context preview, and double-Tab send.
 */

export const GLOBAL_VOICE_TAB_DOUBLE_TAP_MS = 300;
export const GLOBAL_VOICE_RECENT_MESSAGES_MAX = 5;
export const GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS = 360;
export const GLOBAL_VOICE_OVERLAY_MAX_HEIGHT = 580;
export const GLOBAL_VOICE_OVERLAY_FALLBACK_MAX_HEIGHT = 480;
export const GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS = 10_000;

export const PC_APP_STATUS_ACTIVE_TASKS_MAX = 200;
export const PC_APP_STATUS_TITLE_MAX_CHARS = 80;
export const PC_APP_STATUS_LABEL_MAX_CHARS = 48;
export const PC_APP_STATUS_SERVER_NAME_MAX_CHARS = 36;

export const PC_APP_ACTIVE_TASK_STAGES = [
  'blocked',
  'awaiting_brain_decision',
  'rework',
  'in_audit',
  'working',
  'passed',
  'queued',
] as const;

export type PcAppActiveTaskStage = (typeof PC_APP_ACTIVE_TASK_STAGES)[number];

export interface PcAppActiveTaskSummary {
  serverId: string;
  serverName: string;
  brainLabel: string;
  title: string;
  status: string;
  stage: PcAppActiveTaskStage;
  round: number;
  reworkCount: number;
  agentLabel?: string;
  checklistImplemented: number;
  checklistAudited: number;
  checklistTotal: number;
  needsAttention: boolean;
  priority: number;
  updatedAt: number;
}

/**
 * Strip unpaired UTF-16 surrogates so IPC JSON serialization never emits
 * malformed `\ud83d` escapes rejected by strict parsers (e.g. Swift JSONSerialization).
 */
export function stripLoneSurrogates(text: string): string {
  let out = '';
  let lastClean = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += text.slice(lastClean, i);
      lastClean = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(lastClean, i);
      lastClean = i + 1;
    }
  }
  return lastClean === 0 ? text : `${out}${text.slice(lastClean)}`;
}

/**
 * Slice a string to at most `maxCodeUnits` UTF-16 code units without splitting
 * a surrogate pair or leaving dangling lone surrogates.
 */
export function sliceUnicodeSafe(text: string, maxCodeUnits: number): string {
  const clean = stripLoneSurrogates(text);
  if (maxCodeUnits <= 0) return '';
  if (clean.length <= maxCodeUnits) return clean;
  let end = maxCodeUnits;
  const prev = clean.charCodeAt(end - 1);
  const next = clean.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return clean.slice(0, end);
}

type GraphemeSegmenterLike = { segment(input: string): Iterable<{ segment: string }> };
type IntlSegmenterCtor = new (locale: string, options: { granularity: 'grapheme' }) => GraphemeSegmenterLike;
const intlSegmenterCtor: IntlSegmenterCtor | undefined =
  typeof Intl !== 'undefined' ? (Intl as { Segmenter?: IntlSegmenterCtor }).Segmenter : undefined;
const sharedGraphemeSegmenter: GraphemeSegmenterLike | null =
  typeof intlSegmenterCtor === 'function'
    ? new intlSegmenterCtor('en', { granularity: 'grapheme' })
    : null;

/**
 * Split sanitized text into grapheme clusters so Emoji ZWJ sequences,
 * skin-tone modifiers, flags, keycaps, combining marks, and surrogate pairs stay intact.
 */
export function segmentGraphemes(text: string): string[] {
  const clean = stripLoneSurrogates(text);
  if (!clean) return [];
  if (sharedGraphemeSegmenter) {
    const out: string[] = [];
    for (const part of sharedGraphemeSegmenter.segment(clean)) {
      if (part.segment) out.push(part.segment);
    }
    return out;
  }
  return Array.from(clean);
}

/**
 * Truncate text to fit within `maxCodeUnits` at a complete grapheme cluster boundary,
 * preserving Emoji ZWJ/flag/combining sequences and appending `ellipsis` within budget.
 */
export function truncateUnicodeSafe(text: string, maxCodeUnits: number, ellipsis = ''): string {
  const clean = stripLoneSurrogates(text);
  if (maxCodeUnits <= 0) return '';
  if (clean.length <= maxCodeUnits) return clean;
  const suffix = stripLoneSurrogates(ellipsis);
  if (suffix.length >= maxCodeUnits) {
    return sliceUnicodeSafe(suffix, maxCodeUnits);
  }
  const budget = maxCodeUnits - suffix.length;
  let prefix = '';
  for (const g of segmentGraphemes(clean)) {
    if (prefix.length + g.length > budget) break;
    prefix += g;
  }
  return `${prefix.trimEnd()}${suffix}`;
}

export const GLOBAL_VOICE_ACTIVE_SESSION_STATES = [
  'running',
  'idle',
  'waiting',
  'error',
  'stopped',
] as const;

export type GlobalVoiceActiveSessionState = (typeof GLOBAL_VOICE_ACTIVE_SESSION_STATES)[number];

export interface GlobalVoiceRecentMessage {
  role: 'user' | 'assistant';
  text: string;
  ts?: number;
}

export interface GlobalVoiceActiveTarget {
  serverId: string;
  serverName: string;
  sessionName: string;
  label: string;
  isSub: boolean;
  state: GlobalVoiceActiveSessionState;
  recentMessages: GlobalVoiceRecentMessage[];
}

export interface PcAppDesktopStatusPayload extends GlobalVoiceActiveTarget {
  activeTasks?: PcAppActiveTaskSummary[];
}

export interface PcAppDesktopStatusOnlyPayload {
  activeTasks: PcAppActiveTaskSummary[];
}

export type PcAppActiveTargetIpcPayload =
  | PcAppDesktopStatusPayload
  | PcAppDesktopStatusOnlyPayload
  | null;

export interface GlobalVoiceSendRequest {
  requestId: string;
  text: string;
  target: GlobalVoiceActiveTarget | null;
}

export interface GlobalVoiceSendResult {
  ok: boolean;
  sessionLabel?: string;
  error?: string;
}

export const GLOBAL_VOICE_IPC_CHANNELS = Object.freeze({
  setActiveTarget: 'imcodes:pc-voice:set-active-target',
  sendToActive: 'imcodes:pc-voice:send-to-active',
  ackSendToActive: 'imcodes:pc-voice:ack-send-to-active',
} as const);
