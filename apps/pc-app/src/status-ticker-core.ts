import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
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

export interface PcAppDesktopStatusSnapshot {
  target: GlobalVoiceActiveTarget | null;
  activeTasks: PcAppActiveTaskSummary[];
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
  tooltipText: string;
  badgeText: string;
  dotKind: PcAppStatusDotKind;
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

function sanitizeTaskField(raw: unknown, maxCodeUnits: number): string {
  if (typeof raw !== 'string') return '';
  return sanitizeTickerText(raw.replace(RAW_TASK_ID_TOKEN_RE, ''), maxCodeUnits);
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
      || a.title.localeCompare(b.title))
    .slice(0, PC_APP_STATUS_ACTIVE_TASKS_MAX);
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

function formatTaskStageText(task: PcAppActiveTaskSummary, locale: PcAppLocale): string {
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

function formatTaskChecklistProgress(task: PcAppActiveTaskSummary): string {
  if (task.checklistTotal <= 0) return '';
  const useAudit = task.stage === 'in_audit' || (task.stage === 'passed' && task.checklistAudited > 0);
  const done = useAudit ? task.checklistAudited : task.checklistImplemented;
  return `${Math.min(task.checklistTotal, Math.max(0, done))}/${task.checklistTotal}`;
}

function dotKindForTaskStage(stage: PcAppActiveTaskStage): PcAppStatusDotKind {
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

function formatSessionStateLabel(state: GlobalVoiceActiveSessionState, locale: PcAppLocale): string {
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

function dotKindForSessionState(state: GlobalVoiceActiveSessionState): PcAppStatusDotKind {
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

/**
 * Format global cross-machine active tasks (primary mode) or fall back to the active
 * session's latest message summary when and only when active task count is 0.
 */
export function formatPcAppStatusSnapshot(
  snapshot: PcAppDesktopStatusSnapshot,
  localeInput?: string,
): PcAppFormattedStatus {
  const locale = normalizePcAppLocale(localeInput);
  const activeTasks = snapshot.activeTasks.filter(
    (task) => !TERMINAL_TASK_STATUSES.has(task.status.toLowerCase()),
  );

  if (activeTasks.length > 0) {
    const countPrefix = activeTasks.length === 1
      ? tPcApp(locale, 'statusTicker.taskCountOne')
      : tPcApp(locale, 'statusTicker.taskCountMany', { count: activeTasks.length });

    const taskItems: PcAppFormattedTaskItem[] = [];
    const tickerSegments: string[] = [];

    for (const task of activeTasks) {
      const stageText = formatTaskStageText(task, locale);
      const progress = formatTaskChecklistProgress(task);
      const sourceTag = task.brainLabel && task.brainLabel !== task.serverName
        ? `[${task.serverName}/${task.brainLabel}]`
        : `[${task.serverName}]`;
      const compactTitle = truncateByDisplayColumns(task.title, PC_APP_STATUS_TICKER_ITEM_TITLE_MAX_COLS);
      const compactStatus = progress ? `${stageText} ${progress}` : stageText;
      const tickerSeg = `${sourceTag} ${compactTitle}·${compactStatus}`;
      tickerSegments.push(tickerSeg);

      const menuTitle = truncateByDisplayColumns(task.title, PC_APP_STATUS_MENU_TITLE_MAX_COLS);
      const menuLabel = progress
        ? `${sourceTag} ${menuTitle} · ${stageText} (${progress})`
        : `${sourceTag} ${menuTitle} · ${stageText}`;
      taskItems.push({ label: menuLabel, task });
    }

    const tickerText = `${countPrefix} ${tickerSegments.join(' · ')}`;
    const tooltipLines = [
      tPcApp(locale, 'statusTicker.tray.headerTasks', { count: activeTasks.length }),
      ...taskItems.slice(0, 6).map((item) => item.label),
    ];

    return {
      mode: 'tasks',
      modeKey: 'tasks',
      allowScroll: true,
      tickerText,
      tooltipText: tooltipLines.join('\n'),
      badgeText: String(activeTasks.length),
      dotKind: dotKindForTaskStage(activeTasks[0]!.stage),
      taskItems,
      recentItems: [],
    };
  }

  const target = snapshot.target;
  const recentItems = (target?.recentMessages ?? [])
    .slice(-3)
    .map((msg) => ({
      role: msg.role,
      text: sanitizeTickerText(msg.text, PC_APP_STATUS_MESSAGE_MAX_CHARS),
    }))
    .filter((item) => item.text.length > 0);

  if (target && recentItems.length > 0) {
    const latest = recentItems[recentItems.length - 1]!;
    const roleLabel = latest.role === 'assistant'
      ? tPcApp(locale, 'statusTicker.role.assistant')
      : tPcApp(locale, 'statusTicker.role.user');
    const sourceTag = `[${target.serverName}/${target.label}]`;
    const stateLabel = formatSessionStateLabel(target.state, locale);
    const tickerText = `${sourceTag} ${stateLabel} · ${roleLabel}: ${latest.text}`;
    const tooltipLines = [
      `${sourceTag} ${stateLabel}`,
      ...recentItems.map((item) => {
        const prefix = item.role === 'assistant'
          ? tPcApp(locale, 'statusTicker.role.assistant')
          : tPcApp(locale, 'statusTicker.role.user');
        return `${prefix}: ${item.text}`;
      }),
    ];
    return {
      mode: 'message',
      modeKey: `message:${target.serverId}\u0000${target.sessionName}`,
      allowScroll: true,
      tickerText,
      tooltipText: tooltipLines.join('\n'),
      badgeText: '',
      dotKind: dotKindForSessionState(target.state),
      taskItems: [],
      recentItems,
    };
  }

  const standbyText = target
    ? `[${target.serverName}/${target.label}] ${formatSessionStateLabel(target.state, locale)}`
    : tPcApp(locale, 'statusTicker.standby');

  return {
    mode: 'idle',
    modeKey: 'idle',
    allowScroll: false,
    tickerText: standbyText,
    tooltipText: standbyText,
    badgeText: '',
    dotKind: target ? dotKindForSessionState(target.state) : 'idle',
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
