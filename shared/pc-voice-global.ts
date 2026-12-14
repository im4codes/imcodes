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

export interface PcAppTaskCounts {
  all: number;
  attention: number;
  working: number;
  audit: number;
  done: number;
}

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
  taskCounts?: PcAppTaskCounts;
}

export interface PcAppDesktopStatusOnlyPayload {
  activeTasks: PcAppActiveTaskSummary[];
  taskCounts?: PcAppTaskCounts;
}

export type PcAppActiveTargetIpcPayload =
  | PcAppDesktopStatusPayload
  | PcAppDesktopStatusOnlyPayload
  | null;

export function classifyPcAppTaskBucket(task: {
  isTerminal?: boolean;
  needsAttention?: boolean;
  status?: string;
  stage?: string;
}): 'attention' | 'audit' | 'working' | 'done' {
  if (task.isTerminal) return 'done';
  const status = (task.status ?? '').trim().toLowerCase();
  const stage = (task.stage ?? '').trim().toLowerCase();
  if (
    task.needsAttention
    || status === 'awaiting_brain_decision'
    || status === 'blocked'
    || stage === 'awaiting_brain_decision'
    || stage === 'blocked'
  ) {
    return 'attention';
  }
  if (
    status === 'in_audit'
    || status === 'awaiting_audit'
    || status === 'passed'
    || stage === 'in_audit'
    || stage === 'passed'
  ) {
    return 'audit';
  }
  return 'working';
}

const PREVIEW_SYSTEM_ROOTS =
  'home|Users|tmp|var|opt|etc|usr|mnt|srv|root|Applications|Library|System|private|Volumes|proc|dev|run|bin|sbin|lib';
const PREVIEW_FILE_EXTS =
  'ts|tsx|js|jsx|mjs|cjs|css|scss|less|html|htm|json|md|txt|log|yml|yaml|toml|ini|conf|cfg|env|rs|py|go|sh|bash|zsh|swift|kt|java|c|cpp|h|hpp|cs|rb|php|sql|sqlite|db|lock|png|jpg|jpeg|gif|webp|svg|pdf|doc|docx|xls|xlsx|ppt|pptx|csv|zip|tar|gz|dmg|exe|msi|asar|node';
const PREVIEW_URL_RE = /\b(?:https?|file):\/\/[^\s)\]>'"`]+/gi;
const PREVIEW_WINDOWS_PATH_RE =
  /(^|[\s(["'`:=<>])(?:[A-Za-z]:[\\/]|\\\\[^\s\\]+[\\/])[^\s"'`)\],;!?<>]+/g;
const PREVIEW_UNIX_ROOT_OR_REL_PATH_RE = new RegExp(
  `(^|[\\s(["'\`:=<>])(?:~\\/|\\.{1,2}\\/|\\/(?:${PREVIEW_SYSTEM_ROOTS})(?:\\/[^\\s"'\`)\\],;!?<>]*|$))`,
  'g',
);
const PREVIEW_DEEP_UNIX_PATH_RE = /(^|[\s(["'`:=<>])\/(?:[A-Za-z0-9._~-]+\/){2,}[A-Za-z0-9._~-]+/g;
const PREVIEW_EXT_SEGMENT_PATH_RE = new RegExp(
  `(^|[\\s(["'\`:=<>])(?:\\/?[A-Za-z0-9._~-]+\\/)+[A-Za-z0-9._~-]+\\.(?:${PREVIEW_FILE_EXTS})(?=[\\s)\\]"'\`,.:;!?<>]|$)`,
  'gi',
);
const PREVIEW_ENTITY_BADGE_RE = /\[(?:CloudDoc|RemoteDesktop):\s*([^\]|]+?)\s*\|\s*id=[^\]]+\]/gi;

function isPurePathOrUrlToken(value: string): boolean {
  const s = value.trim().replace(/^[`'"]+|[`'"]+$/g, '');
  if (!s) return true;
  if (/^(?:https?|file):\/\//i.test(s)) return true;
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(s)) return true;
  if (/^(?:~\/|\.{1,2}\/)/.test(s)) return true;
  if (new RegExp(`^\\/(?:${PREVIEW_SYSTEM_ROOTS})(?:\\/|$)`).test(s)) return true;
  if (/^\/(?:[A-Za-z0-9._~-]+\/){2,}[A-Za-z0-9._~-]+$/.test(s)) return true;
  if (new RegExp(`^(?:\\/?[A-Za-z0-9._~-]+\\/)+[A-Za-z0-9._~-]+\\.(?:${PREVIEW_FILE_EXTS})$`, 'i').test(s)) {
    return true;
  }
  return false;
}

function stripAttachmentMarkersLinear(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 35 /* # */) {
      let j = i + 1;
      while (j < text.length && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57) {
        j += 1;
      }
      if (j > i + 1 && j + 1 < text.length && text.charCodeAt(j) === 58 /* : */ && text.charCodeAt(j + 1) === 40 /* ( */) {
        let depth = 1;
        let k = j + 2;
        while (k < text.length && depth > 0) {
          const ch = text.charCodeAt(k);
          if (ch === 10 /* \n */) break;
          if (ch === 40) depth += 1;
          else if (ch === 41) depth -= 1;
          k += 1;
        }
        if (depth === 0) {
          out += ' ';
          i = k;
          continue;
        }
      }
    }
    out += text[i]!;
    i += 1;
  }
  return out;
}

function unwrapMarkdownLinksLinear(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const isImage = text[i] === '!' && text[i + 1] === '[';
    const labelOpen = isImage ? i + 1 : (text[i] === '[' ? i : -1);
    if (labelOpen !== -1) {
      const labelClose = text.indexOf(']', labelOpen + 1);
      const newlineBeforeClose = labelClose !== -1 ? text.indexOf('\n', labelOpen + 1) : -1;
      if (
        labelClose !== -1
        && (newlineBeforeClose === -1 || newlineBeforeClose > labelClose)
        && text[labelClose + 1] === '('
      ) {
        let depth = 1;
        let destEnd = labelClose + 2;
        while (destEnd < text.length && depth > 0) {
          const ch = text.charCodeAt(destEnd);
          if (ch === 10) break;
          if (ch === 40) depth += 1;
          else if (ch === 41) depth -= 1;
          destEnd += 1;
        }
        if (depth === 0) {
          const label = text.slice(labelOpen + 1, labelClose).trim();
          const destRaw = text.slice(labelClose + 2, destEnd - 1).trim();
          const dest = destRaw.startsWith('<') && destRaw.endsWith('>')
            ? destRaw.slice(1, -1).trim()
            : destRaw;
          const isPathOrUrlDest =
            /^(?:https?:\/\/|file:\/\/|\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/]|\\\\)/i.test(dest);
          if (isImage) {
            out += ' ';
            i = destEnd;
            continue;
          }
          if (isPathOrUrlDest) {
            out += isPurePathOrUrlToken(label) ? ' ' : ` ${label} `;
            i = destEnd;
            continue;
          }
        }
      }
    }
    out += text[i]!;
    i += 1;
  }
  return out;
}

/**
 * Strip attachment markers (`#1:(/path...)`), Markdown file/web links, CloudDoc/RemoteDesktop
 * metadata wrappers, bare file paths/URLs, and inline Markdown noise for desktop preview labels.
 */
export function extractCleanMessagePreviewText(
  rawText: string,
  maxChars = GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS,
): string {
  if (typeof rawText !== 'string') return '';
  let text = stripLoneSurrogates(rawText)
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
  if (!text.trim()) return '';

  text = stripAttachmentMarkersLinear(text);
  text = text.replace(PREVIEW_ENTITY_BADGE_RE, (_m, name: string) => (
    isPurePathOrUrlToken(name) ? ' ' : ` ${name.trim()} `
  ));
  text = unwrapMarkdownLinksLinear(text);
  text = text.replace(PREVIEW_URL_RE, ' ');

  text = text
    .split('\n')
    .map((line) => {
      const trimmed = line.trimStart();
      if (/^```/.test(trimmed)) return '';
      return trimmed
        .replace(/^(?:>+\s*)+/, '')
        .replace(/^#{1,6}\s+/, '');
    })
    .join('\n');

  text = text
    .replace(/`+/g, '')
    .replace(/\*\*|__|~~/g, '');

  text = text
    .replace(PREVIEW_WINDOWS_PATH_RE, '$1 ')
    .replace(PREVIEW_UNIX_ROOT_OR_REL_PATH_RE, '$1 ')
    .replace(PREVIEW_DEEP_UNIX_PATH_RE, '$1 ')
    .replace(PREVIEW_EXT_SEGMENT_PATH_RE, '$1 ');

  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed || /^[,.:;!?()[\]{}<>\-_/\\|`~*#]+$/.test(collapsed)) {
    return '';
  }
  return truncateUnicodeSafe(collapsed, maxChars, '…');
}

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
