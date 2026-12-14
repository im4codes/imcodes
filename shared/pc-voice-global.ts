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
const PREVIEW_STOP_CHARS = '\\s<>\'"`,;!?\\)\\]\\u3000-\\u303F\\uFF01-\\uFFEF';
const PREVIEW_PATH_CHAR = `[^${PREVIEW_STOP_CHARS}]`;
const PREVIEW_PATH_SEG = `[^/${PREVIEW_STOP_CHARS}]`;
const PREVIEW_PATH_END = `(?=[\\s<>'"\`,.;!?\\)\\]\\u3000-\\u303F\\uFF01-\\uFFEF]|$)`;
const PREVIEW_URL_RE = /(?:https?|file):\/\/[^\s<>'"`\u3000-\u303F\uFF01-\uFFEF]+/gi;
const PREVIEW_UNIX_TILDE_OR_DOT_RE = new RegExp(
  `(^|[^A-Za-z0-9_./~-])(?:~\\/|\\.{1,2}\\/)${PREVIEW_PATH_CHAR}*`,
  'g',
);
const PREVIEW_UNIX_SYSTEM_ROOT_RE = new RegExp(
  `(^|[^A-Za-z0-9_./~-])\\/(?:${PREVIEW_SYSTEM_ROOTS})(?:\\/${PREVIEW_PATH_CHAR}*|${PREVIEW_PATH_END})`,
  'g',
);
const PREVIEW_UNIX_MULTI_SEG_RE = new RegExp(
  `(^|[^A-Za-z0-9_./~-])\\/(?:${PREVIEW_PATH_SEG}+\\/)+${PREVIEW_PATH_SEG}+`,
  'g',
);
const PREVIEW_UNIX_ROOT_EXT_RE = new RegExp(
  `(^|[^A-Za-z0-9_./~-])\\/${PREVIEW_PATH_SEG}+\\.(?:${PREVIEW_FILE_EXTS})${PREVIEW_PATH_END}`,
  'gi',
);
const PREVIEW_REL_EXT_PATH_RE = new RegExp(
  `(^|[^A-Za-z0-9_./~-])(?:[A-Za-z0-9._~-]+\\/)+[A-Za-z0-9._~-]+\\.(?:${PREVIEW_FILE_EXTS})${PREVIEW_PATH_END}`,
  'gi',
);
const PREVIEW_ENTITY_BADGE_RE = /\[(?:CloudDoc|RemoteDesktop):\s*([^\]|]+?)\s*\|\s*id=[^\]]+\]/gi;
const PREVIEW_LEADING_ROLE_PREFIX_RE = /^(?:(?:you|user|ai|assistant|tú|ии|вы)|你|あなた|나)\s*[:：]\s*/i;
const PREVIEW_WIN_STOP_RE = /[\r\n"'`<>,;!?\u3000-\u303F\uFF01-\uFFEF]/;
const PREVIEW_WIN_EXT_END_RE = new RegExp(`\\.(?:${PREVIEW_FILE_EXTS})$`, 'i');

function isPurePathOrUrlToken(value: string): boolean {
  const s = value.trim().replace(/^[`'"]+|[`'"]+$/g, '');
  if (!s) return true;
  if (/^(?:https?|file):\/\//i.test(s)) return true;
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(s)) return true;
  if (/^(?:~\/|\.{1,2}\/)/.test(s)) return true;
  if (new RegExp(`^\\/(?:${PREVIEW_SYSTEM_ROOTS})(?:\\/|$)`).test(s)) return true;
  if (/^\/(?:[^\s/]+\/)+[^\s/]+$/.test(s)) return true;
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
        // Truncated attachment tag (e.g. `#1:(/home/k1/...` without closing `)`)
        const rest = text.slice(j + 2, k);
        if (/^(?:\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/]|\\\\|file:\/\/|https?:\/\/)/i.test(rest) || /[\\/]/.test(rest)) {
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

function stripWindowsPathsLinear(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const prevOk = i === 0 || !/[A-Za-z0-9_.-]/.test(text[i - 1]!);
    let pos = -1;
    if (prevOk) {
      const ch0 = text[i]!;
      const ch1 = text[i + 1] ?? '';
      const ch2 = text[i + 2] ?? '';
      if (/[A-Za-z]/.test(ch0) && ch1 === ':' && (ch2 === '\\' || ch2 === '/')) {
        pos = i + 3;
      } else if (ch0 === '\\' && ch1 === '\\' && ch2 && !/[\s\\/]/.test(ch2) && !PREVIEW_WIN_STOP_RE.test(ch2)) {
        let h = i + 2;
        while (h < text.length && !/[\s\\/]/.test(text[h]!) && !PREVIEW_WIN_STOP_RE.test(text[h]!)) {
          h += 1;
        }
        if (h > i + 2 && (text[h] === '\\' || text[h] === '/')) {
          pos = h + 1;
        }
      }
    }
    if (pos === -1) {
      out += text[i]!;
      i += 1;
      continue;
    }
    while (pos < text.length) {
      const ch = text[pos]!;
      if (PREVIEW_WIN_STOP_RE.test(ch)) break;
      if (ch === ' ' || ch === '\t') {
        // Look ahead to see if this space is inside a Windows folder/file name (followed by `\` or `.ext`)
        let la = pos;
        while (la < text.length && (text[la] === ' ' || text[la] === '\t')) la += 1;
        let segStart = la;
        let foundContinuation = false;
        let nextEnd = pos;
        let wordsChecked = 0;
        while (segStart < text.length && wordsChecked < 6) {
          let segEnd = segStart;
          while (
            segEnd < text.length
            && text[segEnd] !== ' '
            && text[segEnd] !== '\t'
            && !PREVIEW_WIN_STOP_RE.test(text[segEnd]!)
          ) {
            if (text[segEnd] === '\\' || text[segEnd] === '/') {
              foundContinuation = true;
              nextEnd = segEnd + 1;
              break;
            }
            segEnd += 1;
          }
          if (foundContinuation) break;
          const word = text.slice(segStart, segEnd);
          if (!word) break;
          const cleanWord = word.replace(/[.)\]]+$/, '');
          if (PREVIEW_WIN_EXT_END_RE.test(cleanWord)) {
            foundContinuation = true;
            nextEnd = segEnd;
            break;
          }
          wordsChecked += 1;
          if (segEnd >= text.length || PREVIEW_WIN_STOP_RE.test(text[segEnd]!)) break;
          let ws = segEnd;
          while (ws < text.length && (text[ws] === ' ' || text[ws] === '\t')) ws += 1;
          segStart = ws;
        }
        if (!foundContinuation) break;
        pos = nextEnd;
        continue;
      }
      pos += 1;
    }
    // Trim trailing `.` or `)` if it was sentence punctuation at token end
    while (pos > i + 3 && /[.)\]]/.test(text[pos - 1]!) && !PREVIEW_WIN_EXT_END_RE.test(text.slice(i, pos))) {
      pos -= 1;
    }
    out += ' ';
    i = pos;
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
            /^(?:https?:\/\/|file:\/\/|\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/]|\\\\)/i.test(dest)
            || isPurePathOrUrlToken(dest);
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

function stripLeadingRolePrefixes(text: string): string {
  let out = text.trimStart();
  while (PREVIEW_LEADING_ROLE_PREFIX_RE.test(out)) {
    out = out.replace(PREVIEW_LEADING_ROLE_PREFIX_RE, '').trimStart();
  }
  return out;
}

/**
 * Strip attachment markers (`#1:(/path...)`), Markdown file/web links, CloudDoc/RemoteDesktop
 * metadata wrappers, bare file paths/URLs, leading role labels, and inline Markdown noise.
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

  text = stripLeadingRolePrefixes(text);
  text = stripAttachmentMarkersLinear(text);
  text = text.replace(PREVIEW_ENTITY_BADGE_RE, (_m, name: string) => (
    isPurePathOrUrlToken(name) ? ' ' : ` ${name.trim()} `
  ));
  text = unwrapMarkdownLinksLinear(text);
  text = text.replace(PREVIEW_URL_RE, (match) => {
    const trimmed = match.replace(/[.,;:!?)\]]+$/, '');
    return ` ${match.slice(trimmed.length)}`;
  });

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

  text = stripWindowsPathsLinear(text);
  text = text
    .replace(PREVIEW_UNIX_TILDE_OR_DOT_RE, '$1 ')
    .replace(PREVIEW_UNIX_SYSTEM_ROOT_RE, '$1 ')
    .replace(PREVIEW_UNIX_MULTI_SEG_RE, '$1 ')
    .replace(PREVIEW_UNIX_ROOT_EXT_RE, '$1 ')
    .replace(PREVIEW_REL_EXT_PATH_RE, '$1 ');

  text = stripLeadingRolePrefixes(text);
  text = text
    .replace(/\(\s*\)|\[\s*\]|（\s*）/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([，。、；：！？）】》」』])/g, '$1')
    .replace(/([：；，。（【《「『])\s+/g, '$1')
    .trim();

  if (!text || /^[,.:;!?()[\]{}<>\-_/\\|`~*#，。、；：！？（）【】《》「」『』]+$/.test(text)) {
    return '';
  }
  return truncateUnicodeSafe(text, maxChars, '…');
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
