import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  normalizeGlobalVoiceActiveTarget,
  sliceUnicodeSafe,
  stripLoneSurrogates,
  type GlobalVoiceActiveSessionState,
  type GlobalVoiceActiveTarget,
} from './global-voice.js';
import { normalizePcAppLocale, tPcApp, type PcAppLocale } from './i18n.js';

/** Matches shared/pc-voice-global.ts constants without breaking pc-app's rootDir. */
export const PC_APP_STATUS_ACTIVE_TASKS_MAX = 200;
export const PC_APP_STATUS_TITLE_MAX_CHARS = 80;
export const PC_APP_STATUS_LABEL_MAX_CHARS = 48;
export const PC_APP_STATUS_SERVER_NAME_MAX_CHARS = 36;
export const PC_APP_STATUS_MESSAGE_MAX_CHARS = 180;
export const PC_APP_STATUS_TICKER_DEFAULT_COLS = 26;
export const PC_APP_STATUS_TICKER_INTERVAL_MS = 280;
export const PC_APP_STATUS_TICKER_ITEM_TITLE_MAX_COLS = 20;
export const PC_APP_STATUS_MENU_TITLE_MAX_COLS = 40;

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

const VALID_ACTIVE_TASK_STAGES = new Set<PcAppActiveTaskStage>(PC_APP_ACTIVE_TASK_STAGES);
const TERMINAL_TASK_STATUSES = new Set(['done', 'cancelled']);
const RAW_TASK_ID_TOKEN_RE = /\btsk_[A-Za-z0-9_-]+\b/gu;
const EMOJI_OR_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const REGIONAL_INDICATOR_RE = /[\u{1F1E6}-\u{1F1FF}]/u;
const EMOJI_SEQUENCE_MARKER_RE = /[\u20E3\u200D\uFE0F]/u;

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

export interface PcAppTaskCounts {
  all: number;
  attention: number;
  working: number;
  audit: number;
  done: number;
}

export interface PcAppDesktopStatusSnapshot {
  target: GlobalVoiceActiveTarget | null;
  activeTasks: PcAppActiveTaskSummary[];
  taskCounts?: PcAppTaskCounts;
}

export type PcAppStatusDotKind =
  | 'blocked'
  | 'decision'
  | 'rework'
  | 'audit'
  | 'running'
  | 'passed'
  | 'queued'
  | 'waiting'
  | 'error'
  | 'idle';

export interface PcAppFormattedTaskItem {
  label: string;
  task: PcAppActiveTaskSummary;
}

export interface PcAppFormattedStatus {
  mode: 'tasks' | 'message' | 'idle';
  modeKey: string;
  allowScroll: boolean;
  tickerText: string;
  compactCountsText: string;
  tooltipText: string;
  badgeText: string;
  dotKind: PcAppStatusDotKind;
  taskCounts: PcAppTaskCounts;
  taskItems: PcAppFormattedTaskItem[];
  recentItems: Array<{ text: string; role: 'user' | 'assistant' }>;
}

export interface PcAppStatusTickerPosition {
  x: number;
  y: number;
}

export interface PcAppStatusTickerPersistedState {
  enabled: boolean;
  winPosition?: PcAppStatusTickerPosition;
}

export interface PcAppWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Sanitize arbitrary display strings into single-line, grapheme-safe text with
 * bounded code units so oversized replies or Emoji ZWJ/combining strings never get cleaved.
 */
export function sanitizeTickerText(raw: unknown, maxCodeUnits = PC_APP_STATUS_MESSAGE_MAX_CHARS): string {
  if (typeof raw !== 'string') return '';
  const collapsed = stripLoneSurrogates(raw)
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  if (!Number.isFinite(maxCodeUnits) || collapsed.length <= maxCodeUnits) return collapsed;
  if (maxCodeUnits <= 0) return '';
  if (maxCodeUnits <= 1) {
    let out = '';
    for (const g of segmentGraphemes(collapsed)) {
      if (out.length + g.length > maxCodeUnits) break;
      out += g;
    }
    return out;
  }
  const budget = maxCodeUnits - 1;
  let prefix = '';
  for (const g of segmentGraphemes(collapsed)) {
    if (prefix.length + g.length > budget) break;
    prefix += g;
  }
  const trimmedPrefix = prefix.trimEnd();
  if (!trimmedPrefix) {
    // Even if first grapheme exceeds budget, never split mid-grapheme; return ellipsis or sliceUnsafe fallback.
    return budget >= 0 ? '…' : sliceUnicodeSafe(collapsed, maxCodeUnits);
  }
  return `${trimmedPrefix}…`;
}

export function stripRawTaskIdTokens(raw: string): string {
  return raw.replace(RAW_TASK_ID_TOKEN_RE, '').replace(/\s+/g, ' ').trim();
}

export function sanitizeTaskField(raw: unknown, maxCodeUnits: number): string {
  if (typeof raw !== 'string') return '';
  return sanitizeTickerText(raw.replace(RAW_TASK_ID_TOKEN_RE, ''), maxCodeUnits);
}

export function parseTrustedNavigationActionUrl(rawUrl: string, expectedOrigin: string): URL | null {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === expectedOrigin ? parsed : null;
  } catch {
    return null;
  }
}

function defaultPriorityForStage(stage: PcAppActiveTaskStage): number {
  switch (stage) {
    case 'blocked':
      return 1;
    case 'awaiting_brain_decision':
      return 2;
    case 'rework':
      return 3;
    case 'in_audit':
      return 4;
    case 'working':
      return 5;
    case 'passed':
      return 6;
    case 'queued':
    default:
      return 7;
  }
}

function inferStageFromStatus(status: string, needsAttention: boolean): PcAppActiveTaskStage {
  switch (status) {
    case 'blocked':
    case 'needs_input':
      return 'blocked';
    case 'awaiting_brain_decision':
      return 'awaiting_brain_decision';
    case 'rework':
      return 'rework';
    case 'in_audit':
    case 'awaiting_audit':
      return 'in_audit';
    case 'passed':
      return 'passed';
    case 'queued':
    case 'paused':
      return 'queued';
    default:
      return needsAttention ? 'awaiting_brain_decision' : 'working';
  }
}

export function buildPcAppStatusIconUrl(iconPath?: string | null): string {
  if (iconPath && existsSync(iconPath)) {
    try {
      const ext = path.extname(iconPath).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.ico' ? 'image/x-icon' : '';
      if (mime) {
        return `data:${mime};base64,${readFileSync(iconPath).toString('base64')}`;
      }
    } catch {
      // Fallback to inline SVG icon below.
    }
  }
  return (
    'data:image/svg+xml;utf8,'
    + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1e293b"/><circle cx="11" cy="15" r="2.5" fill="#22d3ee"/><circle cx="21" cy="15" r="2.5" fill="#22d3ee"/><rect x="10" y="21" width="12" height="2" rx="1" fill="#94a3b8"/></svg>',
    )
  );
}

/**
 * Validate and normalize `activeTasks` forwarded over IPC from the renderer,
 * rejecting terminal entries and scrubbing any raw `tsk_...` tokens.
 */
export function normalizePcAppActiveTasks(rawPayload: unknown): PcAppActiveTaskSummary[] {
  if (!rawPayload || typeof rawPayload !== 'object') return [];
  const rawList = (rawPayload as { activeTasks?: unknown }).activeTasks;
  if (!Array.isArray(rawList) || rawList.length === 0) return [];

  const out: PcAppActiveTaskSummary[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.isTerminal === true) continue;
    const status = sanitizeTickerText(rec.status, 40).toLowerCase() || 'working';
    if (TERMINAL_TASK_STATUSES.has(status)) continue;

    const rawRelayOrigin = sanitizeTickerText(rec.relayOrigin, 256);
    const serverId = sanitizeTickerText(rec.serverId, 160);
    const serverName = sanitizeTaskField(rec.serverName, PC_APP_STATUS_SERVER_NAME_MAX_CHARS) || serverId;
    const brainLabel = sanitizeTaskField(rec.brainLabel, PC_APP_STATUS_LABEL_MAX_CHARS) || 'Brain';
    const title = sanitizeTaskField(rec.title, PC_APP_STATUS_TITLE_MAX_CHARS) || brainLabel;
    if (!serverName || !title) continue;

    const needsAttention = rec.needsAttention === true;
    const rawStage = typeof rec.stage === 'string' ? rec.stage.trim() : '';
    const stage: PcAppActiveTaskStage = VALID_ACTIVE_TASK_STAGES.has(rawStage as PcAppActiveTaskStage)
      ? (rawStage as PcAppActiveTaskStage)
      : inferStageFromStatus(status, needsAttention);

    const total = Math.max(0, Math.floor(Number(rec.checklistTotal ?? 0) || 0));
    const implemented = Math.min(total, Math.max(0, Math.floor(Number(rec.checklistImplemented ?? 0) || 0)));
    const audited = Math.min(total, Math.max(0, Math.floor(Number(rec.checklistAudited ?? 0) || 0)));
    const round = Math.max(0, Math.floor(Number(rec.round ?? 0) || 0));
    const reworkCount = Math.max(0, Math.floor(Number(rec.reworkCount ?? 0) || 0));
    const agentLabel = sanitizeTaskField(rec.agentLabel, PC_APP_STATUS_LABEL_MAX_CHARS);
    const rawPriority = Number(rec.priority);
    const priority = Number.isFinite(rawPriority) && rawPriority >= 1
      ? Math.floor(rawPriority)
      : defaultPriorityForStage(stage);
    const rawUpdatedAt = Number(rec.updatedAt);
    const updatedAt = Number.isFinite(rawUpdatedAt) && rawUpdatedAt >= 0 ? rawUpdatedAt : 0;

    out.push({
      ...(rawRelayOrigin ? { relayOrigin: rawRelayOrigin } : {}),
      serverId: serverId || serverName,
      serverName,
      brainLabel,
      title,
      status,
      stage,
      round,
      reworkCount,
      ...(agentLabel ? { agentLabel } : {}),
      checklistImplemented: implemented,
      checklistAudited: audited,
      checklistTotal: total,
      needsAttention,
      priority,
      updatedAt,
    });
  }

  return out
    .sort((a, b) =>
      (a.priority - b.priority)
      || (b.updatedAt - a.updatedAt)
      || a.serverName.localeCompare(b.serverName)
      || a.title.localeCompare(b.title));
}

/** Matches shared/pc-voice-global.ts classifyPcAppTaskBucket without breaking pc-app's rootDir. */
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

function sanitizeNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === 'boolean' || raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

/**
 * Normalize `taskCounts` from a trusted Web payload, falling back to counting
 * `activeTasks` (with `done = 0`) when older Web bundles omit `taskCounts`.
 */
export function normalizePcAppTaskCounts(
  rawPayload: unknown,
  fallbackActiveTasks?: readonly PcAppActiveTaskSummary[],
): PcAppTaskCounts {
  if (rawPayload && typeof rawPayload === 'object') {
    const rawCounts = (rawPayload as { taskCounts?: unknown }).taskCounts;
    if (rawCounts && typeof rawCounts === 'object') {
      const rec = rawCounts as Record<string, unknown>;
      const attention = sanitizeNonNegativeInt(rec.attention);
      const working = sanitizeNonNegativeInt(rec.working);
      const audit = sanitizeNonNegativeInt(rec.audit);
      const done = sanitizeNonNegativeInt(rec.done);
      const allRaw = sanitizeNonNegativeInt(rec.all);
      if (attention !== null && working !== null && audit !== null && done !== null) {
        const sum = attention + working + audit + done;
        return {
          all: allRaw !== null ? Math.max(allRaw, sum) : sum,
          attention,
          working,
          audit,
          done,
        };
      }
    }
  }
  const tasks = fallbackActiveTasks ?? normalizePcAppActiveTasks(rawPayload);
  let attention = 0;
  let working = 0;
  let audit = 0;
  for (const task of tasks) {
    const bucket = classifyPcAppTaskBucket({
      isTerminal: false,
      needsAttention: task.needsAttention,
      status: task.status,
      stage: task.stage,
    });
    if (bucket === 'attention') attention += 1;
    else if (bucket === 'audit') audit += 1;
    else working += 1;
  }
  return {
    all: attention + working + audit,
    attention,
    working,
    audit,
    done: 0,
  };
}

function truncateUnicodeSafe(text: string, maxCodeUnits: number, ellipsis = ''): string {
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
  '<system-reminder',
  '</imcodes-cron-control>',
  '</imcodes-task>',
  '</imcodes-agent-identity>',
  '</recent-project-memory>',
  '</related-past-work>',
  '</cloud-skill-docs>',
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

/** Matches shared/pc-voice-global.ts stripImcodesSystemWrappersLinear without breaking pc-app's rootDir. */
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

/** Matches shared/pc-voice-global.ts extractCleanMessagePreviewText without breaking pc-app's rootDir. */
export function extractCleanMessagePreviewText(
  rawText: string,
  maxChars = PC_APP_STATUS_MESSAGE_MAX_CHARS,
): string {
  if (typeof rawText !== 'string') return '';
  let text = stripLoneSurrogates(rawText)
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uE000\uE001]/g, ' ');
  if (!text.trim()) return '';

  text = stripLeadingRolePrefixes(text);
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

const graphemeSegmenter: { segment(input: string): Iterable<{ segment: string }> } | null =
  typeof Intl !== 'undefined' && typeof (Intl as { Segmenter?: unknown }).Segmenter === 'function'
    ? new Intl.Segmenter('en', { granularity: 'grapheme' })
    : null;

/**
 * Split sanitized text into grapheme clusters so Emoji ZWJ sequences,
 * combining marks, and UTF-16 surrogate pairs are never cleaved.
 */
export function segmentGraphemes(text: string): string[] {
  const clean = stripLoneSurrogates(text);
  if (!clean) return [];
  if (graphemeSegmenter) {
    const out: string[] = [];
    for (const part of graphemeSegmenter.segment(clean)) {
      if (part.segment) out.push(part.segment);
    }
    return out;
  }
  return Array.from(clean);
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f)
    || cp === 0x2329
    || cp === 0x232a
    || (cp >= 0x2e80 && cp <= 0x303e)
    || (cp >= 0x3040 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7af)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

export function graphemeDisplayWidth(grapheme: string): number {
  if (!grapheme) return 0;
  if (
    EMOJI_OR_PICTOGRAPHIC_RE.test(grapheme)
    || REGIONAL_INDICATOR_RE.test(grapheme)
    || EMOJI_SEQUENCE_MARKER_RE.test(grapheme)
  ) {
    return 2;
  }
  const cp = grapheme.codePointAt(0) ?? 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

export function measureDisplayWidth(text: string): number {
  let cols = 0;
  for (const g of segmentGraphemes(text)) {
    cols += graphemeDisplayWidth(g);
  }
  return cols;
}

/**
 * Truncate `text` to at most `maxCols` display columns on whole grapheme boundaries,
 * appending `ellipsis` when truncated.
 */
export function truncateByDisplayColumns(
  text: string,
  maxCols: number,
  ellipsis = '…',
): string {
  if (maxCols <= 0 || !text) return '';
  if (measureDisplayWidth(text) <= maxCols) return text;
  const ellipsisCols = measureDisplayWidth(ellipsis);
  const budget = Math.max(1, maxCols - ellipsisCols);
  let out = '';
  let usedCols = 0;
  for (const g of segmentGraphemes(text)) {
    const w = graphemeDisplayWidth(g);
    if (usedCols + w > budget) break;
    out += g;
    usedCols += w;
  }
  const trimmed = out.trimEnd();
  return trimmed ? `${trimmed}${ellipsis}` : sliceByDisplayColumns(text, 0, maxCols);
}

/**
 * Slice `text` starting at display column `startCol` for at most `maxCols` display
 * columns without ever splitting a multi-byte character, combining sequence, or Emoji.
 */
export function sliceByDisplayColumns(text: string, startCol: number, maxCols: number): string {
  if (maxCols <= 0 || !text) return '';
  const clusters = segmentGraphemes(text);
  let col = 0;
  let out = '';
  let usedCols = 0;
  const targetStart = Math.max(0, startCol);

  for (const g of clusters) {
    const w = graphemeDisplayWidth(g);
    const endCol = col + w;
    if (col < targetStart) {
      col = endCol;
      continue;
    }
    if (usedCols + w > maxCols) {
      break;
    }
    out += g;
    usedCols += w;
    col = endCol;
  }
  return out;
}

export function formatTaskStageText(task: PcAppActiveTaskSummary, locale: PcAppLocale): string {
  const base = (() => {
    switch (task.stage) {
      case 'blocked':
        return tPcApp(locale, 'statusTicker.stage.blocked');
      case 'awaiting_brain_decision':
        return tPcApp(locale, 'statusTicker.stage.awaiting_brain_decision');
      case 'rework':
        return tPcApp(locale, 'statusTicker.stage.rework');
      case 'in_audit':
        return tPcApp(locale, 'statusTicker.stage.in_audit');
      case 'passed':
        return tPcApp(locale, 'statusTicker.stage.passed');
      case 'queued':
        return tPcApp(locale, 'statusTicker.stage.queued');
      case 'working':
      default:
        return tPcApp(locale, 'statusTicker.stage.working');
    }
  })();

  if (task.stage === 'rework') {
    const roundNum = task.round > 0 ? task.round : task.reworkCount;
    if (roundNum > 0) return `${base} R${roundNum}`;
  }
  return base;
}

export function formatTaskChecklistProgress(task: PcAppActiveTaskSummary): string {
  if (task.checklistTotal <= 0) return '';
  const useAudit = task.stage === 'in_audit' || (task.stage === 'passed' && task.checklistAudited > 0);
  const done = useAudit ? task.checklistAudited : task.checklistImplemented;
  return `${Math.min(task.checklistTotal, Math.max(0, done))}/${task.checklistTotal}`;
}

export function dotKindForTaskStage(stage: PcAppActiveTaskStage): PcAppStatusDotKind {
  switch (stage) {
    case 'blocked':
      return 'blocked';
    case 'awaiting_brain_decision':
      return 'decision';
    case 'rework':
      return 'rework';
    case 'in_audit':
      return 'audit';
    case 'passed':
      return 'passed';
    case 'queued':
      return 'queued';
    case 'working':
    default:
      return 'running';
  }
}

export function formatSessionStateLabel(state: GlobalVoiceActiveSessionState, locale: PcAppLocale): string {
  switch (state) {
    case 'running':
      return tPcApp(locale, 'statusTicker.sessionState.running');
    case 'waiting':
      return tPcApp(locale, 'statusTicker.sessionState.waiting');
    case 'error':
      return tPcApp(locale, 'statusTicker.sessionState.error');
    case 'stopped':
      return tPcApp(locale, 'statusTicker.sessionState.stopped');
    case 'idle':
    default:
      return tPcApp(locale, 'statusTicker.sessionState.idle');
  }
}

export function dotKindForSessionState(state: GlobalVoiceActiveSessionState): PcAppStatusDotKind {
  switch (state) {
    case 'running':
      return 'running';
    case 'waiting':
      return 'waiting';
    case 'error':
      return 'error';
    case 'stopped':
    case 'idle':
    default:
      return 'idle';
  }
}

export function isSubSessionStatusTarget(
  target: GlobalVoiceActiveTarget | null | undefined,
): boolean {
  return Boolean(target && (target.isSub === true || target.sessionName.startsWith('deck_sub_')));
}

export function filterMainSessionStatusTarget(
  target: GlobalVoiceActiveTarget | null | undefined,
): GlobalVoiceActiveTarget | null {
  if (!target || isSubSessionStatusTarget(target)) return null;
  return target;
}

export function resolvePcAppDesktopStatusTarget(
  rawPayload: unknown,
  normalizedVoiceTarget: GlobalVoiceActiveTarget | null,
): GlobalVoiceActiveTarget | null {
  if (rawPayload && typeof rawPayload === 'object' && 'statusTarget' in rawPayload) {
    const rawStatus = (rawPayload as Record<string, unknown>).statusTarget;
    if (rawStatus == null) return null;
    return filterMainSessionStatusTarget(normalizeGlobalVoiceActiveTarget(rawStatus));
  }
  // Version-skew fallback for older web bundles without `statusTarget`:
  // only pass through if the legacy payload target is itself a main session.
  return filterMainSessionStatusTarget(normalizedVoiceTarget);
}

/**
 * Format global cross-machine active tasks (primary mode) or fall back to the active
 * session's latest message summary when and only when active task count is 0.
 */
export function formatPcAppStatusSnapshot(
  snapshot: PcAppDesktopStatusSnapshot,
  localeInput?: string,
  options?: { messageMaxChars?: number },
): PcAppFormattedStatus {
  const locale = normalizePcAppLocale(localeInput);
  const messageMaxChars = typeof options?.messageMaxChars === 'number'
    && Number.isFinite(options.messageMaxChars)
    && options.messageMaxChars > 0
    ? Math.floor(options.messageMaxChars)
    : PC_APP_STATUS_MESSAGE_MAX_CHARS;
  const activeTasks = snapshot.activeTasks.filter(
    (task) => !TERMINAL_TASK_STATUSES.has(task.status.toLowerCase()),
  );
  const taskCounts = snapshot.taskCounts
    ? normalizePcAppTaskCounts({ taskCounts: snapshot.taskCounts }, activeTasks)
    : normalizePcAppTaskCounts({ activeTasks }, activeTasks);
  const compactCountsText = `${taskCounts.all} · ${taskCounts.attention} · ${taskCounts.working} · ${taskCounts.audit} · ${taskCounts.done}`;
  const countsSummary = tPcApp(locale, 'statusTicker.countsTooltip', { ...taskCounts });

  const target = filterMainSessionStatusTarget(snapshot.target);
  const recentItems = (target?.recentMessages ?? [])
    .map((msg) => ({
      role: msg.role,
      text: sanitizeTaskField(
        extractCleanMessagePreviewText(msg.text, messageMaxChars),
        messageMaxChars,
      ),
    }))
    .filter((item) => item.text.length > 0)
    .slice(-3);

  const safeTargetServer = target
    ? sanitizeTaskField(target.serverName, PC_APP_STATUS_SERVER_NAME_MAX_CHARS)
      || sanitizeTaskField(target.serverId, PC_APP_STATUS_SERVER_NAME_MAX_CHARS)
    : '';
  const safeTargetLabel = target ? sanitizeTaskField(target.label, PC_APP_STATUS_LABEL_MAX_CHARS) : '';
  const safeTargetTag = [safeTargetServer, safeTargetLabel].filter(Boolean).join('/');
  const targetSourceTag = safeTargetTag ? `[${safeTargetTag}]` : '';

  if (activeTasks.length > 0) {
    const countPrefix = activeTasks.length === 1
      ? tPcApp(locale, 'statusTicker.taskCountOne')
      : tPcApp(locale, 'statusTicker.taskCountMany', { count: activeTasks.length });

    const taskItems: PcAppFormattedTaskItem[] = [];
    const tickerSegments: string[] = [];

    for (const task of activeTasks) {
      const stageText = formatTaskStageText(task, locale);
      const progress = formatTaskChecklistProgress(task);
      const safeServer = sanitizeTaskField(task.serverName, PC_APP_STATUS_SERVER_NAME_MAX_CHARS)
        || sanitizeTaskField(task.serverId, PC_APP_STATUS_SERVER_NAME_MAX_CHARS);
      const safeBrain = sanitizeTaskField(task.brainLabel, PC_APP_STATUS_LABEL_MAX_CHARS);
      const safeTitle = sanitizeTaskField(task.title, PC_APP_STATUS_TITLE_MAX_CHARS) || safeBrain || safeServer;
      const sourceTag = safeBrain && safeBrain !== safeServer
        ? `[${safeServer}/${safeBrain}]`
        : safeServer
          ? `[${safeServer}]`
          : '';
      const compactTitle = truncateByDisplayColumns(safeTitle, PC_APP_STATUS_TICKER_ITEM_TITLE_MAX_COLS);
      const compactStatus = progress ? `${stageText} ${progress}` : stageText;
      const tickerSeg = sourceTag ? `${sourceTag} ${compactTitle}·${compactStatus}` : `${compactTitle}·${compactStatus}`;
      tickerSegments.push(tickerSeg);

      const menuTitle = truncateByDisplayColumns(safeTitle, PC_APP_STATUS_MENU_TITLE_MAX_COLS);
      const baseLabel = sourceTag ? `${sourceTag} ${menuTitle}` : menuTitle;
      const menuLabel = progress
        ? `${baseLabel} · ${stageText} (${progress})`
        : `${baseLabel} · ${stageText}`;
      taskItems.push({ label: menuLabel, task });
    }

    const tickerText = `${countPrefix} ${tickerSegments.join(' · ')}`;
    const tooltipLines = [
      countsSummary,
      tPcApp(locale, 'statusTicker.tray.headerTasks', { count: activeTasks.length }),
      ...taskItems.slice(0, 6).map((item) => item.label),
    ];

    return {
      mode: 'tasks',
      modeKey: 'tasks',
      allowScroll: false,
      tickerText,
      compactCountsText,
      tooltipText: tooltipLines.join('\n'),
      badgeText: String(activeTasks.length),
      dotKind: dotKindForTaskStage(activeTasks[0]!.stage),
      taskCounts,
      taskItems,
      recentItems,
    };
  }

  if (target && recentItems.length > 0) {
    const latest = recentItems[recentItems.length - 1]!;
    const roleLabel = latest.role === 'assistant'
      ? tPcApp(locale, 'statusTicker.role.assistant')
      : tPcApp(locale, 'statusTicker.role.user');
    const stateLabel = formatSessionStateLabel(target.state, locale);
    const headerPrefix = targetSourceTag ? `${targetSourceTag} ${stateLabel}` : stateLabel;
    const tickerText = `${headerPrefix} · ${roleLabel}: ${latest.text}`;
    const tooltipLines = [
      countsSummary,
      headerPrefix,
      ...recentItems.map((item) => {
        const prefix = item.role === 'assistant'
          ? tPcApp(locale, 'statusTicker.role.assistant')
          : tPcApp(locale, 'statusTicker.role.user');
        return `${prefix}: ${item.text}`;
      }),
    ];
    return {
      mode: 'message',
      modeKey: `message:${target.relayOrigin ?? ''}\u0000${target.serverId}\u0000${target.sessionName}`,
      allowScroll: false,
      tickerText,
      compactCountsText,
      tooltipText: tooltipLines.join('\n'),
      badgeText: '',
      dotKind: dotKindForSessionState(target.state),
      taskCounts,
      taskItems: [],
      recentItems,
    };
  }

  const standbyText = target
    ? (targetSourceTag ? `${targetSourceTag} ${formatSessionStateLabel(target.state, locale)}` : formatSessionStateLabel(target.state, locale))
    : tPcApp(locale, 'statusTicker.standby');

  return {
    mode: 'idle',
    modeKey: 'idle',
    allowScroll: false,
    tickerText: standbyText,
    compactCountsText,
    tooltipText: [countsSummary, standbyText].join('\n'),
    badgeText: '',
    dotKind: target ? dotKindForSessionState(target.state) : 'idle',
    taskCounts,
    taskItems: [],
    recentItems: [],
  };
}

export interface TickerScrollerOptions {
  maxCols?: number;
  separator?: string;
  startPauseTicks?: number;
}

/**
 * Grapheme-safe fixed-column-width horizontal scroller for status surfaces
 * such as macOS `Tray.setTitle()`. Does not allocate timers itself.
 */
export class TickerScroller {
  private readonly maxCols: number;
  private readonly separator: string;
  private readonly startPauseTicks: number;
  private currentText = '';
  private clusters: string[] = [];
  private widths: number[] = [];
  private totalLoopCols = 0;
  private cursorIdx = 0;
  private pauseTicksLeft = 0;

  constructor(options?: TickerScrollerOptions) {
    this.maxCols = Math.max(6, Math.floor(options?.maxCols ?? PC_APP_STATUS_TICKER_DEFAULT_COLS));
    this.separator = options?.separator ?? '   ·   ';
    this.startPauseTicks = Math.max(0, Math.floor(options?.startPauseTicks ?? 4));
  }

  setText(rawText: string, resetScroll = true): { changed: boolean; overflowing: boolean; frame: string } {
    const clean = sanitizeTickerText(rawText, Number.POSITIVE_INFINITY);
    if (clean === this.currentText) {
      return {
        changed: false,
        overflowing: this.isOverflowing(),
        frame: this.currentFrame(),
      };
    }
    const wasOverflowing = this.isOverflowing();
    this.currentText = clean;

    const textCols = measureDisplayWidth(clean);
    if (textCols <= this.maxCols) {
      this.clusters = [];
      this.widths = [];
      this.totalLoopCols = textCols;
      this.cursorIdx = 0;
      this.pauseTicksLeft = this.startPauseTicks;
      return {
        changed: true,
        overflowing: false,
        frame: clean,
      };
    }

    const loopText = `${clean}${this.separator}`;
    this.clusters = segmentGraphemes(loopText);
    this.widths = this.clusters.map((g) => graphemeDisplayWidth(g));
    this.totalLoopCols = this.widths.reduce((acc, w) => acc + w, 0);
    if (resetScroll || !wasOverflowing) {
      this.cursorIdx = 0;
      this.pauseTicksLeft = this.startPauseTicks;
    } else {
      this.cursorIdx = Math.min(this.cursorIdx, Math.max(0, this.clusters.length - 1));
    }
    return {
      changed: true,
      overflowing: true,
      frame: this.currentFrame(),
    };
  }

  resetToStatic(rawText: string): { changed: boolean; frame: string } {
    const clean = sanitizeTickerText(rawText, Number.POSITIVE_INFINITY);
    const frame = measureDisplayWidth(clean) <= this.maxCols
      ? clean
      : truncateByDisplayColumns(clean, this.maxCols);
    const changed = frame !== this.currentText || this.isOverflowing();
    this.currentText = frame;
    this.clusters = [];
    this.widths = [];
    this.totalLoopCols = measureDisplayWidth(frame);
    this.cursorIdx = 0;
    this.pauseTicksLeft = 0;
    return { changed, frame };
  }

  isOverflowing(): boolean {
    return this.clusters.length > 0;
  }

  currentFrame(): string {
    if (!this.isOverflowing()) return this.currentText;
    const n = this.clusters.length;
    if (n === 0 || this.totalLoopCols <= 0) return this.currentText;

    let out = '';
    let usedCols = 0;
    for (let step = 0; step < n; step += 1) {
      const idx = (this.cursorIdx + step) % n;
      const w = this.widths[idx]!;
      if (usedCols + w > this.maxCols) break;
      out += this.clusters[idx]!;
      usedCols += w;
    }
    return out;
  }

  tick(): { changed: boolean; frame: string } {
    if (!this.isOverflowing()) {
      return { changed: false, frame: this.currentText };
    }
    if (this.pauseTicksLeft > 0) {
      this.pauseTicksLeft -= 1;
      return { changed: false, frame: this.currentFrame() };
    }
    const n = this.clusters.length;
    if (n === 0) {
      return { changed: false, frame: this.currentText };
    }
    this.cursorIdx = (this.cursorIdx + 1) % n;
    if (this.cursorIdx === 0) {
      this.pauseTicksLeft = this.startPauseTicks;
    }
    return {
      changed: true,
      frame: this.currentFrame(),
    };
  }
}

/**
 * Clamp a floating window position so it always remains wholly visible within `workArea`.
 */
export function clampWinStatusPillPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  workArea: PcAppWorkArea | null | undefined,
): PcAppStatusTickerPosition {
  if (!workArea || workArea.width <= 0 || workArea.height <= 0) {
    return { x: Math.round(x), y: Math.round(y) };
  }
  const minX = workArea.x;
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - width);
  const minY = workArea.y;
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - height);
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, Number.isFinite(x) ? x : minX))),
    y: Math.round(Math.min(maxY, Math.max(minY, Number.isFinite(y) ? y : minY))),
  };
}

/**
 * Compute default top-edge coordinates for the Windows floating status pill so it stays
 * at the top edge and cleanly separated from the bottom-edge global voice overlay.
 */
export function defaultWinStatusPillPosition(
  width: number,
  height: number,
  workArea: PcAppWorkArea | null | undefined,
): PcAppStatusTickerPosition {
  if (!workArea || workArea.width <= 0 || workArea.height <= 0) {
    return { x: 24, y: 12 };
  }
  const rawX = workArea.x + Math.round((workArea.width - width) / 2);
  const rawY = workArea.y + 12;
  return clampWinStatusPillPosition(rawX, rawY, width, height, workArea);
}

function rectsOverlapWithPadding(a: PcAppWorkArea, b: PcAppWorkArea, padding: number): boolean {
  return (
    a.x < b.x + b.width + padding
    && a.x + a.width + padding > b.x
    && a.y < b.y + b.height + padding
    && a.y + a.height + padding > b.y
  );
}

/**
 * Resolve a non-overlapping Windows floating pill position relative to `avoidRect`
 * (such as the bottom global voice overlay) without ever leaving `workArea`.
 */
export function resolveNonOverlappingWinPillPosition(
  basePos: PcAppStatusTickerPosition,
  width: number,
  height: number,
  workArea: PcAppWorkArea | null | undefined,
  avoidRect: PcAppWorkArea | null | undefined,
  gap = 8,
): PcAppStatusTickerPosition {
  const clampedBase = clampWinStatusPillPosition(basePos.x, basePos.y, width, height, workArea);
  if (!avoidRect || avoidRect.width <= 0 || avoidRect.height <= 0) {
    return clampedBase;
  }
  const baseRect: PcAppWorkArea = { x: clampedBase.x, y: clampedBase.y, width, height };
  if (!rectsOverlapWithPadding(baseRect, avoidRect, gap)) {
    return clampedBase;
  }

  const rawCandidates: PcAppStatusTickerPosition[] = [
    { x: clampedBase.x, y: avoidRect.y - height - gap },
    { x: clampedBase.x, y: avoidRect.y + avoidRect.height + gap },
    { x: avoidRect.x - width - gap, y: clampedBase.y },
    { x: avoidRect.x + avoidRect.width + gap, y: clampedBase.y },
    defaultWinStatusPillPosition(width, height, workArea),
  ];
  if (workArea && workArea.width > 0 && workArea.height > 0) {
    rawCandidates.push(
      { x: workArea.x + 12, y: workArea.y + 12 },
      { x: workArea.x + workArea.width - width - 12, y: workArea.y + 12 },
      { x: workArea.x + 12, y: workArea.y + Math.round((workArea.height - height) / 2) },
      { x: workArea.x + workArea.width - width - 12, y: workArea.y + Math.round((workArea.height - height) / 2) },
    );
  }

  const clampedCandidates = rawCandidates.map((cand) =>
    clampWinStatusPillPosition(cand.x, cand.y, width, height, workArea),
  );

  for (const requiredGap of [gap, 0]) {
    let best: PcAppStatusTickerPosition | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const cand of clampedCandidates) {
      if (rectsOverlapWithPadding({ x: cand.x, y: cand.y, width, height }, avoidRect, requiredGap)) {
        continue;
      }
      const dist = Math.hypot(cand.x - clampedBase.x, cand.y - clampedBase.y);
      if (dist < bestDist) {
        bestDist = dist;
        best = cand;
      }
    }
    if (best) return best;
  }
  return defaultWinStatusPillPosition(width, height, workArea);
}

/**
 * Atomic file-backed persistence for status ticker enabled flag & Windows pill coordinates.
 * Fails soft on corrupt files or read-only storage.
 */
export class PcAppStatusTickerStore {
  private readonly filePath: string;

  constructor(userDataDir: string, fileName = 'status-ticker.json') {
    this.filePath = path.join(userDataDir, fileName);
  }

  load(): PcAppStatusTickerPersistedState | null {
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as {
        version?: unknown;
        enabled?: unknown;
        winPosition?: unknown;
      } | null;
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null;
      if (typeof parsed.enabled !== 'boolean') return null;

      let winPosition: PcAppStatusTickerPosition | undefined;
      if (parsed.winPosition && typeof parsed.winPosition === 'object') {
        const pos = parsed.winPosition as { x?: unknown; y?: unknown };
        if (
          typeof pos.x === 'number' && Number.isFinite(pos.x)
          && typeof pos.y === 'number' && Number.isFinite(pos.y)
        ) {
          winPosition = { x: Math.round(pos.x), y: Math.round(pos.y) };
        }
      }
      return winPosition ? { enabled: parsed.enabled, winPosition } : { enabled: parsed.enabled };
    } catch {
      return null;
    }
  }

  save(state: PcAppStatusTickerPersistedState): void {
    const dir = path.dirname(this.filePath);
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const payload: {
        version: number;
        enabled: boolean;
        winPosition?: PcAppStatusTickerPosition;
      } = {
        version: 1,
        enabled: Boolean(state.enabled),
      };
      if (
        state.winPosition
        && Number.isFinite(state.winPosition.x)
        && Number.isFinite(state.winPosition.y)
      ) {
        payload.winPosition = {
          x: Math.round(state.winPosition.x),
          y: Math.round(state.winPosition.y),
        };
      }
      writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, this.filePath);
    } catch {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Fail soft when userDataDir is unwritable.
      }
    }
  }
}
