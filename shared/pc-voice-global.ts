import {
  EXTERNAL_MCP_EXTENSIONS_TAG,
  STARTUP_EXTERNAL_MCP_EXTENSIONS_HEADER,
} from './external-mcp-hint.js';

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
  relayOrigin?: string;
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
  relayOrigin?: string | null;
  accountUserId?: string | null;
  serverId: string;
  serverName: string;
  sessionName: string;
  label: string;
  isSub: boolean;
  state: GlobalVoiceActiveSessionState;
  recentMessages: GlobalVoiceRecentMessage[];
}

export interface PcAppDesktopStatusPayload extends GlobalVoiceActiveTarget {
  statusTarget?: GlobalVoiceActiveTarget | null;
  activeTasks?: PcAppActiveTaskSummary[];
  taskCounts?: PcAppTaskCounts;
}

export interface PcAppDesktopStatusOnlyPayload {
  statusTarget?: GlobalVoiceActiveTarget | null;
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
const PREVIEW_URL_RE = /(?:https?|file):\/\/[^\s<>'"`\u3000-\u303F\uFF01-\uFFEF]+/gi;
const PREVIEW_ENTITY_BADGE_RE = /\[(?:CloudDoc|RemoteDesktop):\s*([^\]|]+?)\s*\|\s*id=[^\]]+\]/gi;
const PREVIEW_LEADING_ROLE_PREFIX_RE = /^(?:(?:you|user|ai|assistant|tú|ии|вы)|你|あなた|나)\s*[:：]\s*/i;
const PREVIEW_BARE_REL_SEG_CHAR_RE = /^[\p{L}\p{N}._~-]$/u;
const PREVIEW_PATH_HARD_STOP_RE = /[\r\n<>'"`,;!?\u3000-\u303F\uFF01-\uFFEF]/;
const PREVIEW_WIN_STOP_RE = /[\r\n"'`<>,;!?\u3000-\u303F\uFF01-\uFFEF]/;
const PREVIEW_EXT_END_RE = new RegExp(`\\.(?:${PREVIEW_FILE_EXTS})$`, 'i');
const PREVIEW_SINGLE_FILENAME_RE = new RegExp(
  `^(?![a-z][a-z0-9+.-]*:\\/\\/)[^/\\\\\\r\\n<>]+\\.(?:${PREVIEW_FILE_EXTS})(?:#[^\\s\\r\\n]*)?$`,
  'i',
);
const PREVIEW_SYSTEM_ROOT_RE = new RegExp(`^\\/(?:${PREVIEW_SYSTEM_ROOTS})(?:\\/|$)`);
const PREVIEW_ROOT_EXT_FILE_RE = new RegExp(
  `^\\/(?:[^/\\r\\n<>]+\\/)*[^/\\r\\n<>]+\\.(?:${PREVIEW_FILE_EXTS})(?:#[^\\s\\r\\n]*)?$`,
  'i',
);
const PREVIEW_REL_EXT_PATH_FULL_RE = new RegExp(
  `^(?:[\\p{L}\\p{N}._~-]+\\/)+[\\p{L}\\p{N}._~-]+\\.(?:${PREVIEW_FILE_EXTS})(?:#[A-Za-z0-9._~-]+)?$`,
  'iu',
);
const PREVIEW_MD_REL_EXT_DEST_RE = new RegExp(
  `^(?![a-z][a-z0-9+.-]*:\\/\\/)(?:[^/\\\\\\r\\n<>]+\\/)+[^/\\\\\\r\\n<>]+\\.(?:${PREVIEW_FILE_EXTS})(?:#[^\\s\\r\\n]*)?$`,
  'i',
);
const PREVIEW_CJK_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF]/;
const PREVIEW_PATH_CONNECTOR_WORD_RE =
  /^(?:and|or|then|with|from|into|onto|for|to|of|in|on|at|by|after|before|via|vs|和|与|或|及|并|并且|以及|或者|然后|将|把|被|给|在|从|到|向|对|于|由|让|使|用|按|照|为|中|里|内|外|上|下|前|后|的|了|是|有|无|不|没|看|见|读|写|删|删除|查看|下载|上传|生成|输出|保存|打开|关闭|完成|失败|继续|恢复|发布|推送)$/i;
const PREVIEW_ONLY_PUNCT_RE = /^[,.:;!?()[\]{}<>\-_/\\|`~*#"'“”‘’，。、；：！？（）【】《》「」『』]+$/;

function isPurePathOrUrlToken(value: string): boolean {
  const s = value
    .trim()
    .replace(/^[`'"]+|[`'"]+$/g, '')
    .replace(/^(?:\*\*|__|~~)+|(?:\*\*|__|~~)+$/g, '')
    .replace(/^[`'"]+|[`'"]+$/g, '')
    .trim();
  if (!s) return true;
  if (/^(?:https?|file):\/\//i.test(s)) return true;
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(s)) return true;
  if (/^(?:~\/|\.{1,2}\/)/.test(s)) return true;
  if (PREVIEW_SYSTEM_ROOT_RE.test(s)) return true;
  if (PREVIEW_ROOT_EXT_FILE_RE.test(s)) return true;
  if (/^\/(?:[^\s/]+\/)+[^\s/]+$/.test(s)) return true;
  if (PREVIEW_REL_EXT_PATH_FULL_RE.test(s)) return true;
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

function stripQuotedPathsLinear(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '`' || ch === '"' || ch === '\'') {
      if (ch === '`' && text[i + 1] === '`' && text[i + 2] === '`') {
        out += ch;
        i += 1;
        continue;
      }
      const closeIdx = text.indexOf(ch, i + 1);
      const newlineIdx = text.indexOf('\n', i + 1);
      if (closeIdx !== -1 && (newlineIdx === -1 || newlineIdx > closeIdx)) {
        const inner = text.slice(i + 1, closeIdx).trim();
        if (inner && isPurePathOrUrlToken(inner)) {
          out += ' ';
          i = closeIdx + 1;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

type PathLookaheadMatch =
  | { kind: 'sep'; nextPos: number; lastSepPos: number }
  | { kind: 'ext'; nextPos: number }
  | null;

function lookaheadPathContinuation(
  text: string,
  spacePos: number,
  curSeg: string,
  isSep: (ch: string) => boolean,
  isDisallowedSep: (ch: string) => boolean,
  isHardStop: (ch: string) => boolean,
): PathLookaheadMatch {
  const cleanCurSeg = curSeg.replace(/\.+$/, '');
  if (!cleanCurSeg || PREVIEW_EXT_END_RE.test(cleanCurSeg)) {
    return null;
  }
  let la = spacePos;
  while (la < text.length && (text[la] === ' ' || text[la] === '\t')) la += 1;
  if (la >= text.length) return null;

  const curHasCjk = PREVIEW_CJK_CHAR_RE.test(cleanCurSeg);
  let wStart = la;
  let wordsChecked = 0;
  let laParen = 0;
  let laBracket = 0;

  while (wStart < text.length && wordsChecked < 4) {
    let wEnd = wStart;
    while (wEnd < text.length) {
      const ch = text[wEnd]!;
      if (ch === ' ' || ch === '\t' || isHardStop(ch)) break;
      if (isDisallowedSep(ch)) return null;
      if (ch === '(') {
        laParen += 1;
        wEnd += 1;
        continue;
      }
      if (ch === ')') {
        if (laParen === 0) break;
        laParen -= 1;
        wEnd += 1;
        continue;
      }
      if (ch === '[') {
        laBracket += 1;
        wEnd += 1;
        continue;
      }
      if (ch === ']') {
        if (laBracket === 0) break;
        laBracket -= 1;
        wEnd += 1;
        continue;
      }
      if (isSep(ch)) {
        if (laParen === 0 && laBracket === 0) {
          const segBeforeSep = text.slice(wStart, wEnd).replace(/\.+$/, '');
          if (!segBeforeSep || PREVIEW_PATH_CONNECTOR_WORD_RE.test(segBeforeSep)) {
            return null;
          }
          if (PREVIEW_CJK_CHAR_RE.test(segBeforeSep) && !curHasCjk && wordsChecked > 0) {
            return null;
          }
          return { kind: 'sep', nextPos: wEnd + 1, lastSepPos: wEnd };
        }
        return null;
      }
      wEnd += 1;
    }

    if (wEnd === wStart) break;
    const rawWord = text.slice(wStart, wEnd);
    const cleanWord = rawWord.replace(/\.+$/, '');
    if (laParen === 0 && laBracket === 0 && cleanWord && PREVIEW_EXT_END_RE.test(cleanWord)) {
      return { kind: 'ext', nextPos: wStart + cleanWord.length };
    }
    if (laParen === 0 && laBracket === 0) {
      if (PREVIEW_PATH_CONNECTOR_WORD_RE.test(cleanWord)) return null;
      if (PREVIEW_CJK_CHAR_RE.test(cleanWord) && !curHasCjk) return null;
    }

    wordsChecked += 1;
    if (wEnd >= text.length || (text[wEnd] !== ' ' && text[wEnd] !== '\t')) {
      break;
    }
    let ws = wEnd;
    while (ws < text.length && (text[ws] === ' ' || text[ws] === '\t')) ws += 1;
    wStart = ws;
  }

  return null;
}

function scanBalancedPathWithLookahead(
  text: string,
  startPos: number,
  initialSepPos: number,
  isSep: (ch: string) => boolean,
  isDisallowedSep: (ch: string) => boolean,
  isHardStop: (ch: string) => boolean,
): number {
  let pos = startPos;
  let lastSepPos = initialSepPos;
  const openParens: number[] = [];
  const openBrackets: number[] = [];

  while (pos < text.length) {
    const ch = text[pos]!;
    if (isHardStop(ch)) break;
    if (ch === '(') {
      openParens.push(pos);
      pos += 1;
      continue;
    }
    if (ch === ')') {
      if (openParens.length === 0) break;
      openParens.pop();
      pos += 1;
      continue;
    }
    if (ch === '[') {
      openBrackets.push(pos);
      pos += 1;
      continue;
    }
    if (ch === ']') {
      if (openBrackets.length === 0) break;
      openBrackets.pop();
      pos += 1;
      continue;
    }
    if (isSep(ch) || isDisallowedSep(ch)) {
      if (openParens.length > 0 || openBrackets.length > 0) break;
      lastSepPos = pos;
      pos += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (openParens.length > 0 || openBrackets.length > 0) break;
      const curSeg = text.slice(lastSepPos + 1, pos);
      const match = lookaheadPathContinuation(text, pos, curSeg, isSep, isDisallowedSep, isHardStop);
      if (!match) break;
      if (match.kind === 'sep') {
        lastSepPos = match.lastSepPos;
      }
      pos = match.nextPos;
      continue;
    }
    pos += 1;
  }

  if (openParens.length > 0) {
    pos = Math.min(pos, openParens[0]!);
  }
  if (openBrackets.length > 0) {
    pos = Math.min(pos, openBrackets[0]!);
  }
  while (pos > startPos && text[pos - 1] === '.') {
    pos -= 1;
  }
  return pos;
}

function stripWindowsPathsLinear(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const prevOk = i === 0 || !/[A-Za-z0-9_.-]/.test(text[i - 1]!);
    let pos = -1;
    let driveSep = '\\';
    if (prevOk) {
      const ch0 = text[i]!;
      const ch1 = text[i + 1] ?? '';
      const ch2 = text[i + 2] ?? '';
      if (/[A-Za-z]/.test(ch0) && ch1 === ':' && (ch2 === '\\' || ch2 === '/')) {
        pos = i + 3;
        driveSep = ch2;
      } else if (ch0 === '\\' && ch1 === '\\' && ch2 && !/[\s\\/]/.test(ch2) && !PREVIEW_WIN_STOP_RE.test(ch2)) {
        let h = i + 2;
        while (h < text.length && !/[\s\\/]/.test(text[h]!) && !PREVIEW_WIN_STOP_RE.test(text[h]!)) {
          h += 1;
        }
        if (h > i + 2 && (text[h] === '\\' || text[h] === '/')) {
          pos = h + 1;
          driveSep = text[h]!;
        }
      }
    }
    if (pos === -1) {
      out += text[i]!;
      i += 1;
      continue;
    }
    const endPos = scanBalancedPathWithLookahead(
      text,
      pos,
      pos - 1,
      (ch) => ch === driveSep,
      (ch) => (ch === '\\' || ch === '/') && ch !== driveSep,
      (ch) => PREVIEW_WIN_STOP_RE.test(ch),
    );
    out += ' ';
    i = Math.max(pos, endPos);
  }
  return out;
}

function stripUnixPathsLinear(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const prevChar = i > 0 ? text[i - 1]! : '';
    const ch = text[i]!;
    const prevAsciiOk = i === 0 || !/[A-Za-z0-9_./~-]/.test(prevChar);
    const prevUnicodeOk = i === 0 || !/^[\p{L}\p{N}_./~-]$/u.test(prevChar);
    let kind: 'tilde' | 'rel' | 'abs' | null = null;
    if (prevAsciiOk) {
      if (ch === '~' && text[i + 1] === '/') {
        kind = 'tilde';
      } else if (
        (ch === '.' && text[i + 1] === '/')
        || (ch === '.' && text[i + 1] === '.' && text[i + 2] === '/')
      ) {
        kind = 'rel';
      } else if (ch === '/') {
        kind = 'abs';
      } else if (
        (/[A-Za-z0-9._~-]/.test(ch) || (prevUnicodeOk && PREVIEW_BARE_REL_SEG_CHAR_RE.test(ch)))
      ) {
        let p = i;
        let hasSlash = false;
        while (p < text.length) {
          const cur = text[p]!;
          if (cur === '/') {
            hasSlash = true;
            p += 1;
            continue;
          }
          if (PREVIEW_BARE_REL_SEG_CHAR_RE.test(cur) || (cur === '#' && hasSlash)) {
            p += 1;
            continue;
          }
          break;
        }
        if (hasSlash) {
          const candidate = text.slice(i, p).replace(/\.+$/, '');
          if (PREVIEW_REL_EXT_PATH_FULL_RE.test(candidate)) {
            out += ' ';
            i += candidate.length;
            continue;
          }
        }
      }
    }
    if (!kind) {
      out += text[i]!;
      i += 1;
      continue;
    }

    const prefixEnd = i + (kind === 'tilde' ? 2 : kind === 'abs' ? 1 : text[i + 1] === '.' ? 3 : 2);
    const endPos = scanBalancedPathWithLookahead(
      text,
      prefixEnd,
      prefixEnd - 1,
      (ch) => ch === '/',
      () => false,
      (ch) => PREVIEW_PATH_HARD_STOP_RE.test(ch),
    );
    const token = text.slice(i, Math.max(prefixEnd, endPos));
    const isValidPath = kind === 'tilde'
      || kind === 'rel'
      || PREVIEW_SYSTEM_ROOT_RE.test(token)
      || /^\/(?:[^/\r\n]+\/)+[^/\r\n]+/.test(token)
      || PREVIEW_ROOT_EXT_FILE_RE.test(token);

    if (!isValidPath) {
      out += text[i]!;
      i += 1;
      continue;
    }

    out += ' ';
    i += token.length;
  }
  return out;
}

function stripInlineUrlsAndPaths(text: string): string {
  let out = stripQuotedPathsLinear(text);
  out = out.replace(PREVIEW_URL_RE, (match) => {
    const trimmed = match.replace(/[.,;:!?)\]]+$/, '');
    return ` ${match.slice(trimmed.length)}`;
  });
  out = stripWindowsPathsLinear(out);
  out = stripUnixPathsLinear(out);
  return out;
}

function unwrapMarkdownLinksWithGuards(text: string): { text: string; keptLabels: string[] } {
  const keptLabels: string[] = [];
  const pushGuard = (rawLabel: string): string => {
    const cleanLabel = rawLabel.trim();
    if (!cleanLabel || isPurePathOrUrlToken(cleanLabel)) return ' ';
    const stripped = stripInlineUrlsAndPaths(cleanLabel).replace(/\s+/g, ' ').trim();
    if (!stripped || PREVIEW_ONLY_PUNCT_RE.test(stripped)) return ' ';
    const idx = keptLabels.length;
    keptLabels.push(stripped);
    return ` \uE000L${idx}\uE001 `;
  };

  let next = text.replace(PREVIEW_ENTITY_BADGE_RE, (_m, name: string) => pushGuard(name));
  let out = '';
  let i = 0;
  let cachedCloseBracket = -2;
  let cachedNewline = -2;
  while (i < next.length) {
    const isImage = next[i] === '!' && next[i + 1] === '[';
    const labelOpen = isImage ? i + 1 : (next[i] === '[' ? i : -1);
    if (labelOpen !== -1) {
      if (cachedCloseBracket !== -1 && cachedCloseBracket <= labelOpen) {
        cachedCloseBracket = next.indexOf(']', labelOpen + 1);
      }
      const labelClose = cachedCloseBracket;
      if (labelClose !== -1) {
        if (cachedNewline !== -1 && cachedNewline <= labelOpen) {
          cachedNewline = next.indexOf('\n', labelOpen + 1);
        }
        const newlineBeforeClose = cachedNewline;
        if (
          (newlineBeforeClose === -1 || newlineBeforeClose > labelClose)
          && next[labelClose + 1] === '('
        ) {
        let depth = 1;
        let destEnd = labelClose + 2;
        while (destEnd < next.length && depth > 0) {
          const ch = next.charCodeAt(destEnd);
          if (ch === 10) break;
          if (ch === 40) depth += 1;
          else if (ch === 41) depth -= 1;
          destEnd += 1;
        }
        if (depth === 0) {
          const label = next.slice(labelOpen + 1, labelClose).trim();
          const destRaw = next.slice(labelClose + 2, destEnd - 1).trim();
          const dest = destRaw.startsWith('<') && destRaw.endsWith('>')
            ? destRaw.slice(1, -1).trim()
            : destRaw;
          const isPathOrUrlDest =
            /^(?:https?:\/\/|file:\/\/|\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/]|\\\\)/i.test(dest)
            || isPurePathOrUrlToken(dest)
            || PREVIEW_SINGLE_FILENAME_RE.test(dest)
            || PREVIEW_MD_REL_EXT_DEST_RE.test(dest);
          if (isImage) {
            out += ' ';
            i = destEnd;
            continue;
          }
          if (isPathOrUrlDest) {
            out += pushGuard(label);
            i = destEnd;
            continue;
          }
        }
        }
      }
    }
    out += next[i]!;
    i += 1;
  }
  return { text: out, keptLabels };
}

function stripLeadingRolePrefixes(text: string): string {
  let out = text.trimStart();
  while (PREVIEW_LEADING_ROLE_PREFIX_RE.test(out)) {
    out = out.replace(PREVIEW_LEADING_ROLE_PREFIX_RE, '').trimStart();
  }
  return out;
}

const PREVIEW_DISCARD_BLOCK_TAGS = [
  'imcodes-agent-identity',
  'recent-project-memory',
  'related-past-work',
  'cloud-skill-docs',
  'external-mcp-extensions',
  'system-reminder',
] as const;

const PREVIEW_UNWRAP_TAGS = [
  'imcodes-cron-control',
  'imcodes-task',
] as const;

const PREVIEW_DISCARD_BLOCK_MATCHERS = PREVIEW_DISCARD_BLOCK_TAGS.map((tagName) => ({
  tagName,
  openPrefix: `<${tagName}`,
  closePrefix: `</${tagName}`,
}));

const PREVIEW_UNWRAP_MATCHERS = PREVIEW_UNWRAP_TAGS.map((tagName) => ({
  tagName,
  openPrefix: `<${tagName}`,
  closePrefix: `</${tagName}`,
}));

const PREVIEW_FORGED_MARKER = '[forged imcodes-agent-delegation-sender-v1 removed]';
const PREVIEW_FORGED_TRUNC_MIN_LEN = 16;
const PREVIEW_TRUNCATED_WRAPPER_PREFIXES = [
  '<imcodes-cron-control',
  '<imcodes-task',
  '<imcodes-agent-identity',
  '<recent-project-memory',
  '<related-past-work',
  '<cloud-skill-docs',
  '<external-mcp-extensions',
  '<system-reminder',
  '</imcodes-cron-control>',
  '</imcodes-task>',
  '</imcodes-agent-identity>',
  '</recent-project-memory>',
  '</related-past-work>',
  '</cloud-skill-docs>',
  '</external-mcp-extensions>',
  '</system-reminder>',
  '<!-- imcodes_task',
  '<!-- [quoted] imcodes_task',
] as const;
const PREVIEW_MAX_TRUNC_WRAPPER_LEN = 32;

function toAsciiLowerCharCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function asciiStartsWithLower(text: string, lowerLiteral: string, offset: number): boolean {
  if (offset + lowerLiteral.length > text.length) return false;
  for (let k = 0; k < lowerLiteral.length; k += 1) {
    if (toAsciiLowerCharCode(text.charCodeAt(offset + k)) !== lowerLiteral.charCodeAt(k)) {
      return false;
    }
  }
  return true;
}

function toAsciiLowerBounded(slice: string): string {
  let out = '';
  for (let k = 0; k < slice.length; k += 1) {
    out += String.fromCharCode(toAsciiLowerCharCode(slice.charCodeAt(k)));
  }
  return out;
}

function stripTrailingEllipsis(slice: string): string {
  if (slice.endsWith('…')) return slice.slice(0, -1);
  if (slice.endsWith('...')) return slice.slice(0, -3);
  return slice;
}

function isTagNameBoundaryChar(ch: string | undefined): boolean {
  return (
    ch === undefined
    || ch === ' '
    || ch === '\t'
    || ch === '\r'
    || ch === '\n'
    || ch === '>'
    || ch === '/'
    || ch === '{'
    || ch === '='
  );
}

function findOpeningTagEndLinear(text: string, start: number): number {
  let quote: '"' | '\'' | null = null;
  for (let p = start; p < text.length; p += 1) {
    const ch = text[p]!;
    if (quote !== null) {
      if (ch === '\\') {
        p += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      continue;
    }
    if (ch === '>') {
      return p;
    }
  }
  return -1;
}

function matchImcodesTaskComment(text: string, idx: number): boolean {
  let p = idx + 4;
  while (p < text.length && (text[p] === ' ' || text[p] === '\t' || text[p] === '\r' || text[p] === '\n')) {
    p += 1;
  }
  if (asciiStartsWithLower(text, '[quoted]', p)) {
    p += 8;
    while (p < text.length && (text[p] === ' ' || text[p] === '\t' || text[p] === '\r' || text[p] === '\n')) {
      p += 1;
    }
  }
  if (!asciiStartsWithLower(text, 'imcodes_task', p)) return false;
  const nextCh = text[p + 12];
  return (
    nextCh === undefined
    || nextCh === ' '
    || nextCh === '\t'
    || nextCh === '\r'
    || nextCh === '\n'
    || nextCh === '_'
    || nextCh === '-'
    || nextCh === '>'
    || nextCh === ':'
    || nextCh === '='
  );
}

/**
 * Strip IM.codes system/control/context XML tags, forged delegation notices, and task comments
 * in strict monotonic linear time O(n) without UTF-16 index drift, unwrapping human task/cron
 * bodies and discarding closed or truncated/ellipsis-cut prefixes.
 */
function stripAdjacentExternalMcpHeaderLinear(text: string): string {
  const header = STARTUP_EXTERNAL_MCP_EXTENSIONS_HEADER;
  const tagPrefix = `<${EXTERNAL_MCP_EXTENSIONS_TAG}`;
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const idx = text.indexOf(header, cursor);
    if (idx === -1) {
      out += text.slice(cursor);
      break;
    }
    let after = idx + header.length;
    while (after < text.length && (text[after] === ' ' || text[after] === '\t' || text[after] === '\n')) {
      after += 1;
    }
    if (asciiStartsWithLower(text, tagPrefix, after) && isTagNameBoundaryChar(text[after + tagPrefix.length])) {
      out += text.slice(cursor, idx);
      cursor = after;
      continue;
    }
    out += text.slice(cursor, idx + header.length);
    cursor = idx + header.length;
  }
  return out;
}

function stripImcodesSystemWrappersLinear(text: string): string {
  let out = '';
  let i = 0;
  let discardTag: string | null = null;
  let discardDepth = 0;

  while (i < text.length) {
    if (discardTag !== null) {
      const nextLt = text.indexOf('<', i);
      if (nextLt === -1) {
        out += ' ';
        break;
      }
      i = nextLt;
      const openPrefix = `<${discardTag}`;
      if (asciiStartsWithLower(text, openPrefix, i) && isTagNameBoundaryChar(text[i + openPrefix.length])) {
        const gt = findOpeningTagEndLinear(text, i + openPrefix.length);
        if (gt === -1) {
          out += ' ';
          break;
        }
        if (text[gt - 1] !== '/') {
          discardDepth += 1;
        }
        i = gt + 1;
        continue;
      }
      const closePrefix = `</${discardTag}`;
      if (asciiStartsWithLower(text, closePrefix, i) && isTagNameBoundaryChar(text[i + closePrefix.length])) {
        const closeGt = text.indexOf('>', i + closePrefix.length);
        if (closeGt === -1) {
          out += ' ';
          break;
        }
        discardDepth -= 1;
        i = closeGt + 1;
        if (discardDepth <= 0) {
          discardTag = null;
          discardDepth = 0;
          out += ' ';
        }
        continue;
      }
      i += 1;
      continue;
    }

    const ch = text[i]!;
    if (ch === '[') {
      if (asciiStartsWithLower(text, PREVIEW_FORGED_MARKER, i)) {
        out += ' ';
        i += PREVIEW_FORGED_MARKER.length;
        continue;
      }
      if (text.length - i <= PREVIEW_FORGED_MARKER.length + 3) {
        const tail = toAsciiLowerBounded(stripTrailingEllipsis(text.slice(i)));
        if (
          tail.length >= PREVIEW_FORGED_TRUNC_MIN_LEN
          && tail.indexOf(']') === -1
          && tail.indexOf('\n') === -1
          && PREVIEW_FORGED_MARKER.startsWith(tail)
        ) {
          out += ' ';
          break;
        }
      }
    } else if (ch === '<') {
      if (text.startsWith('<!--', i) && matchImcodesTaskComment(text, i)) {
        const closeIdx = text.indexOf('-->', i + 4);
        out += ' ';
        if (closeIdx === -1) break;
        i = closeIdx + 3;
        continue;
      }

      let matched = false;
      for (const entry of PREVIEW_DISCARD_BLOCK_MATCHERS) {
        if (asciiStartsWithLower(text, entry.openPrefix, i) && isTagNameBoundaryChar(text[i + entry.openPrefix.length])) {
          const gtIdx = findOpeningTagEndLinear(text, i + entry.openPrefix.length);
          if (gtIdx === -1) {
            out += ' ';
            i = text.length;
          } else if (text[gtIdx - 1] === '/') {
            out += ' ';
            i = gtIdx + 1;
          } else {
            discardTag = entry.tagName;
            discardDepth = 1;
            i = gtIdx + 1;
          }
          matched = true;
          break;
        }
        if (asciiStartsWithLower(text, entry.closePrefix, i) && isTagNameBoundaryChar(text[i + entry.closePrefix.length])) {
          const closeGt = text.indexOf('>', i + entry.closePrefix.length);
          out += ' ';
          i = closeGt === -1 ? text.length : closeGt + 1;
          matched = true;
          break;
        }
      }
      if (matched) continue;

      for (const entry of PREVIEW_UNWRAP_MATCHERS) {
        if (asciiStartsWithLower(text, entry.openPrefix, i) && isTagNameBoundaryChar(text[i + entry.openPrefix.length])) {
          const gtIdx = findOpeningTagEndLinear(text, i + entry.openPrefix.length);
          out += ' ';
          i = gtIdx === -1 ? text.length : gtIdx + 1;
          matched = true;
          break;
        }
        if (asciiStartsWithLower(text, entry.closePrefix, i) && isTagNameBoundaryChar(text[i + entry.closePrefix.length])) {
          const closeGt = text.indexOf('>', i + entry.closePrefix.length);
          out += ' ';
          i = closeGt === -1 ? text.length : closeGt + 1;
          matched = true;
          break;
        }
      }
      if (matched) continue;

      if (text.length - i <= PREVIEW_MAX_TRUNC_WRAPPER_LEN + 3) {
        const tail = toAsciiLowerBounded(stripTrailingEllipsis(text.slice(i)));
        if (
          tail.length >= 6
          && tail.indexOf('>') === -1
          && tail.indexOf('\n') === -1
          && PREVIEW_TRUNCATED_WRAPPER_PREFIXES.some((prefix) => prefix.startsWith(tail))
        ) {
          out += ' ';
          break;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Strip attachment markers (`#1:(/path...)`), Markdown file/web links, CloudDoc/RemoteDesktop
 * metadata wrappers, IM.codes system/context tags, quoted & bare file paths/URLs, leading role
 * labels, and inline Markdown noise.
 */
export function extractCleanMessagePreviewText(
  rawText: string,
  maxChars = GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS,
): string {
  if (typeof rawText !== 'string') return '';
  let text = stripLoneSurrogates(rawText)
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uE000\uE001]/g, ' ');
  if (!text.trim()) return '';

  text = stripLeadingRolePrefixes(text);
  text = stripAdjacentExternalMcpHeaderLinear(text);
  text = stripImcodesSystemWrappersLinear(text);
  text = stripLeadingRolePrefixes(text);
  text = stripAttachmentMarkersLinear(text);
  const unwrapped = unwrapMarkdownLinksWithGuards(text);
  text = unwrapped.text;
  text = stripQuotedPathsLinear(text);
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

  text = stripWindowsPathsLinear(text);
  text = stripUnixPathsLinear(text);

  if (unwrapped.keptLabels.length > 0) {
    text = text.replace(/\uE000L(\d+)\uE001/g, (_m, rawIdx: string) => {
      const idx = Number(rawIdx);
      return unwrapped.keptLabels[idx] ?? '';
    });
  }

  text = text
    .replace(/`+/g, '')
    .replace(/\*\*|__|~~/g, '');

  text = stripLeadingRolePrefixes(text);
  text = text
    .replace(/\(\s*\)|\[\s*\]|\{\s*\}|（\s*）|【\s*】|「\s*」|『\s*』|《\s*》|"\s*"|'\s*'|“\s*”|‘\s*’/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([，。、；：！？）】》」』])/g, '$1')
    .replace(/([：；，。（【《「『])\s+/g, '$1')
    .trim();

  if (!text || PREVIEW_ONLY_PUNCT_RE.test(text)) {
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

export type GlobalVoiceEnginePreference =
  | { mode: 'local' }
  | { mode: 'remote'; providerId: string };

export type GlobalVoiceDictationCommand =
  | { action: 'start'; sessionId: string; locale?: string }
  | { action: 'stop'; sessionId: string; abort?: boolean };

export interface GlobalVoiceDictationAck {
  sessionId: string;
  action: 'start' | 'stop';
  ok: boolean;
  error?: string;
  fallbackLocal?: boolean;
}

export type GlobalVoiceDictationEvent =
  | { type: 'loading'; variant?: string }
  | { type: 'ready' }
  | { type: 'start' }
  | { type: 'level'; value: number }
  | { type: 'result'; text: string; isFinal: boolean }
  | { type: 'error'; code: string; message?: string }
  | { type: 'end' };

export interface GlobalVoiceDictationEventEnvelope {
  sessionId: string;
  event: GlobalVoiceDictationEvent;
}

/** Validate and normalize a renderer-supplied voice engine preference; defaults safely to local. */
export function normalizeGlobalVoiceEnginePreference(raw: unknown): GlobalVoiceEnginePreference {
  if (!raw || typeof raw !== 'object') return { mode: 'local' };
  const rec = raw as Record<string, unknown>;
  if (rec.mode === 'remote' && typeof rec.providerId === 'string') {
    const providerId = rec.providerId.trim();
    if (providerId.length > 0 && providerId.length <= 256) {
      return { mode: 'remote', providerId };
    }
  }
  return { mode: 'local' };
}

export const GLOBAL_VOICE_IPC_CHANNELS = Object.freeze({
  setActiveTarget: 'imcodes:pc-voice:set-active-target',
  sendToActive: 'imcodes:pc-voice:send-to-active',
  ackSendToActive: 'imcodes:pc-voice:ack-send-to-active',
  setEnginePreference: 'imcodes:pc-voice:set-engine-preference',
  globalDictationCommand: 'imcodes:pc-voice:global-dictation-command',
  globalDictationEvent: 'imcodes:pc-voice:global-dictation-event',
  ackGlobalDictation: 'imcodes:pc-voice:ack-global-dictation',
} as const);
