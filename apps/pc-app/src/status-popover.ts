import { normalizePcAppLocale, tPcApp, type PcAppLocale } from './i18n.js';
import {
  buildPcAppStatusIconUrl,
  dotKindForSessionState,
  dotKindForTaskStage,
  filterMainSessionStatusTarget,
  formatPcAppStatusSnapshot,
  formatSessionStateLabel,
  formatTaskStageText,
  parseTrustedNavigationActionUrl,
  sanitizeTaskField,
  sanitizeTickerText,
  type PcAppActiveTaskStage,
  type PcAppActiveTaskSummary,
  type PcAppDesktopStatusSnapshot,
  type PcAppStatusDotKind,
  type PcAppTaskCounts,
  type PcAppWorkArea,
} from './status-ticker-core.js';

export const STATUS_POPOVER_WIDTH = 680;
export const STATUS_POPOVER_MIN_HEIGHT = 216;
export const STATUS_POPOVER_MAX_HEIGHT = 560;
export const STATUS_POPOVER_GAP_PX = 6;
export const STATUS_POPOVER_MARGIN_PX = 8;
export const STATUS_POPOVER_CLICK_DEBOUNCE_MS = 180;
export const STATUS_POPOVER_MAX_RENDERED_TASKS = 50;
export const STATUS_POPOVER_TITLE_MAX_CHARS = 180;
export const STATUS_POPOVER_MESSAGE_MAX_CHARS = 280;
export const STATUS_POPOVER_ACTION_ORIGIN = 'https://imcodes-status-popover.local';

const DEFAULT_FALLBACK_WORK_AREA: PcAppWorkArea = { x: 0, y: 0, width: 1280, height: 800 };

export interface CreateStatusPopoverWindowOptions {
  x: number;
  y: number;
  width: number;
  height: number;
  type?: 'panel';
  frame: false;
  transparent: true;
  focusable: true;
  alwaysOnTop: true;
  skipTaskbar: true;
  resizable: false;
  movable: false;
  minimizable: false;
  maximizable: false;
  closable: false;
  fullscreen: false;
  fullscreenable: false;
  hasShadow: true;
  show: false;
  webPreferences: {
    contextIsolation: true;
    nodeIntegration: false;
    sandbox: true;
  };
}

export interface StatusPopoverWebContentsLike {
  isLoading?(): boolean;
  once?(event: string, listener: () => void): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  setWindowOpenHandler?(handler: (details: { url: string }) => { action: 'deny' }): void;
  executeJavaScript?(code: string, userGesture?: boolean): Promise<unknown>;
}

export interface StatusPopoverWindowLike {
  loadURL(url: string): Promise<void> | void;
  show?(): void;
  focus?(): void;
  hide?(): void;
  close?(): void;
  destroy?(): void;
  isDestroyed?(): boolean;
  isVisible?(): boolean;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  getBounds?(): { x: number; y: number; width: number; height: number };
  setBounds?(bounds: { x: number; y: number; width: number; height: number }): void;
  setAlwaysOnTop?(flag: boolean, level?: string): void;
  setFullScreenable?(flag: boolean): void;
  setVisibleOnAllWorkspaces?(
    visible: boolean,
    options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean },
  ): void;
  isFullScreen?(): boolean;
  setFullScreen?(flag: boolean): void;
  webContents: StatusPopoverWebContentsLike;
}

export interface StatusPopoverTaskPayload {
  index: number;
  sourceTag: string;
  stage: PcAppActiveTaskStage;
  dotKind: PcAppStatusDotKind;
  stageLabel: string;
  roundBadge: string;
  title: string;
  progressText: string;
  progressPct: number;
  needsAttention: boolean;
}

export interface StatusPopoverRecentPayload {
  role: 'user' | 'assistant';
  roleLabel: string;
  text: string;
}

export interface StatusPopoverRenderPayload {
  brandTitle: string;
  dotKind: PcAppStatusDotKind;
  counts: PcAppTaskCounts;
  countsTooltip: string;
  tasksHeader: string;
  tasks: StatusPopoverTaskPayload[];
  moreTasksText: string;
  hasSession: boolean;
  sessionHeader: string;
  sessionStateLabel: string;
  sessionDotKind: PcAppStatusDotKind;
  recentMessages: StatusPopoverRecentPayload[];
  emptyText: string;
  showMainLabel: string;
  localAutomationLabel: string;
  toggleLabel: string;
  enabled: boolean;
}

export interface PcAppStatusPopoverDeps {
  surface: 'darwin' | 'win32';
  iconPath?: string | null;
  getLocale: () => string;
  getWorkArea: (anchorBounds?: PcAppWorkArea) => PcAppWorkArea | null;
  getAvoidRect?: () => PcAppWorkArea | null;
  createWindow: (options: CreateStatusPopoverWindowOptions) => StatusPopoverWindowLike | null;
  onFocusMainWindow: () => void;
  onOpenLocalAutomation?: () => void;
  onFocusTask?: (task: PcAppActiveTaskSummary) => void;
  onSetEnabled: (enabled: boolean) => void;
  onVisibilityChanged?: (visible: boolean) => void;
  now?: () => number;
  clickDebounceMs?: number;
}

export interface PcAppStatusPopoverController {
  isVisible(): boolean;
  open(anchorBounds: PcAppWorkArea): boolean;
  hide(): void;
  toggle(anchorBounds: PcAppWorkArea): boolean;
  reposition(anchorBounds: PcAppWorkArea): void;
  updateState(state: {
    snapshot: PcAppDesktopStatusSnapshot;
    locale?: string;
    enabled: boolean;
  }): void;
  dispose(): void;
}

function normalizeWorkArea(raw: PcAppWorkArea | null | undefined): PcAppWorkArea {
  if (
    !raw
    || !Number.isFinite(raw.x)
    || !Number.isFinite(raw.y)
    || !Number.isFinite(raw.width)
    || !Number.isFinite(raw.height)
    || raw.width <= 0
    || raw.height <= 0
  ) {
    return DEFAULT_FALLBACK_WORK_AREA;
  }
  return {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width: Math.round(raw.width),
    height: Math.round(raw.height),
  };
}

function normalizeOptionalRect(raw: PcAppWorkArea | null | undefined): PcAppWorkArea | null {
  if (
    !raw
    || !Number.isFinite(raw.x)
    || !Number.isFinite(raw.y)
    || !Number.isFinite(raw.width)
    || !Number.isFinite(raw.height)
    || raw.width <= 0
    || raw.height <= 0
  ) {
    return null;
  }
  return {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width: Math.round(raw.width),
    height: Math.round(raw.height),
  };
}

function clampBetween(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.max(min, Math.min(max, value));
}

function effectiveMargin(span: number, minTarget: number, margin: number): number {
  if (span >= minTarget + margin * 2) return margin;
  return Math.max(0, Math.floor((span - Math.min(span, minTarget)) / 2));
}

function subtractVerticalInterval(
  top: number,
  bottom: number,
  blockTop: number,
  blockBottom: number,
): Array<{ top: number; bottom: number }> {
  if (bottom <= top) return [];
  if (blockBottom <= top || blockTop >= bottom) {
    return [{ top, bottom }];
  }
  const out: Array<{ top: number; bottom: number }> = [];
  if (blockTop > top) {
    out.push({ top, bottom: Math.min(bottom, blockTop) });
  }
  if (blockBottom < bottom) {
    out.push({ top: Math.max(top, blockBottom), bottom });
  }
  return out;
}

export function computeStatusPopoverHeight(
  payload: StatusPopoverRenderPayload,
  workAreaInput?: PcAppWorkArea | null,
): number {
  const workArea = normalizeWorkArea(workAreaInput);
  const effMarginY = effectiveMargin(workArea.height, STATUS_POPOVER_MIN_HEIGHT, STATUS_POPOVER_MARGIN_PX);
  const availH = Math.max(1, workArea.height - effMarginY * 2);
  const maxAllowed = Math.min(STATUS_POPOVER_MAX_HEIGHT, availH);
  const minAllowed = Math.min(STATUS_POPOVER_MIN_HEIGHT, maxAllowed);
  let h = 112;
  if (payload.tasks.length > 0) {
    h += 24;
    for (const task of payload.tasks) {
      h += (task.progressText ? 68 : 50) + (task.title.length > 52 ? 18 : 0) + 6;
    }
    if (payload.moreTasksText) {
      h += 22;
    }
  }
  if (payload.hasSession) {
    h += 30;
    for (const msg of payload.recentMessages) {
      const extraLines = msg.text.length > 136 ? 2 : msg.text.length > 68 ? 1 : 0;
      h += 36 + extraLines * 16;
    }
    if (payload.recentMessages.length === 0 && payload.tasks.length === 0) {
      h += 44;
    }
  } else if (payload.tasks.length === 0) {
    h += 54;
  }
  return clampBetween(Math.round(h), minAllowed, maxAllowed);
}

export function computeStatusPopoverBounds(params: {
  anchorBounds: PcAppWorkArea;
  workArea?: PcAppWorkArea | null;
  avoidRect?: PcAppWorkArea | null;
  width?: number;
  height?: number;
  gap?: number;
  margin?: number;
}): { x: number; y: number; width: number; height: number } {
  const workArea = normalizeWorkArea(params.workArea);
  const avoidRect = normalizeOptionalRect(params.avoidRect);
  const gap = Math.max(0, Math.round(params.gap ?? STATUS_POPOVER_GAP_PX));
  const margin = Math.max(0, Math.round(params.margin ?? STATUS_POPOVER_MARGIN_PX));

  const effMarginX = effectiveMargin(workArea.width, 240, margin);
  const effMarginY = effectiveMargin(workArea.height, STATUS_POPOVER_MIN_HEIGHT, margin);
  const minX = workArea.x + effMarginX;
  const maxRight = workArea.x + workArea.width - effMarginX;
  const minY = workArea.y + effMarginY;
  const maxBottom = workArea.y + workArea.height - effMarginY;
  const availW = Math.max(1, maxRight - minX);
  const availH = Math.max(1, maxBottom - minY);

  const width = clampBetween(
    Math.round(params.width ?? STATUS_POPOVER_WIDTH),
    Math.min(240, availW),
    availW,
  );
  const desiredHeight = clampBetween(
    Math.round(params.height ?? STATUS_POPOVER_MAX_HEIGHT),
    1,
    availH,
  );

  const anchor = params.anchorBounds;
  const maxX = Math.max(minX, maxRight - width);
  const centeredX = clampBetween(Math.round(anchor.x + (anchor.width - width) / 2), minX, maxX);

  interface SlotCandidate {
    x: number;
    y: number;
    height: number;
    isBelow: boolean;
  }

  const pickBestForX = (candX: number, avoidPad: number): SlotCandidate[] => {
    const slots: Array<{ top: number; bottom: number; isBelow: boolean }> = [
      { top: Math.max(minY, Math.round(anchor.y + anchor.height + gap)), bottom: maxBottom, isBelow: true },
      { top: minY, bottom: Math.min(maxBottom, Math.round(anchor.y - gap)), isBelow: false },
    ];
    const results: SlotCandidate[] = [];
    for (const slot of slots) {
      if (slot.bottom <= slot.top) continue;
      const horizOverlapAvoid = Boolean(
        avoidRect
        && candX < avoidRect.x + avoidRect.width + avoidPad
        && candX + width > avoidRect.x - avoidPad,
      );
      const subIntervals = horizOverlapAvoid && avoidRect
        ? subtractVerticalInterval(
          slot.top,
          slot.bottom,
          avoidRect.y - avoidPad,
          avoidRect.y + avoidRect.height + avoidPad,
        )
        : [{ top: slot.top, bottom: slot.bottom }];
      for (const seg of subIntervals) {
        const segH = seg.bottom - seg.top;
        if (segH <= 0) continue;
        const h = Math.min(desiredHeight, segH);
        const y = slot.isBelow ? seg.top : seg.bottom - h;
        results.push({ x: candX, y, height: h, isBelow: slot.isBelow });
      }
    }
    return results;
  };

  for (const avoidPad of [gap, 0]) {
    const centeredCandidates = pickBestForX(centeredX, avoidPad);
    const fullHeightCentered = centeredCandidates.filter((c) => c.height >= desiredHeight);
    if (fullHeightCentered.length > 0) {
      const chosen = fullHeightCentered.find((c) => c.isBelow) ?? fullHeightCentered[0]!;
      return { x: chosen.x, y: chosen.y, width, height: chosen.height };
    }
    if (centeredCandidates.length > 0) {
      centeredCandidates.sort((a, b) => (b.height - a.height) || (a.isBelow === b.isBelow ? 0 : a.isBelow ? -1 : 1));
      const bestCentered = centeredCandidates[0]!;
      if (bestCentered.height >= Math.min(desiredHeight, 160) || !avoidRect) {
        return { x: bestCentered.x, y: bestCentered.y, width, height: bestCentered.height };
      }
      const altXs = [
        clampBetween(avoidRect.x - width - gap, minX, maxX),
        clampBetween(avoidRect.x + avoidRect.width + gap, minX, maxX),
      ];
      let bestAlt = bestCentered;
      for (const altX of altXs) {
        for (const c of pickBestForX(altX, avoidPad)) {
          if (c.height > bestAlt.height) {
            bestAlt = c;
          }
        }
      }
      return { x: bestAlt.x, y: bestAlt.y, width, height: bestAlt.height };
    }
    if (avoidRect) {
      const altXs = [
        clampBetween(avoidRect.x - width - gap, minX, maxX),
        clampBetween(avoidRect.x + avoidRect.width + gap, minX, maxX),
      ];
      const altCands: SlotCandidate[] = [];
      for (const altX of altXs) {
        altCands.push(...pickBestForX(altX, avoidPad));
      }
      if (altCands.length > 0) {
        altCands.sort((a, b) => b.height - a.height);
        const bestAlt = altCands[0]!;
        return { x: bestAlt.x, y: bestAlt.y, width, height: bestAlt.height };
      }
    }
  }

  const belowH = Math.max(0, maxBottom - Math.max(minY, Math.round(anchor.y + anchor.height + gap)));
  const aboveH = Math.max(0, Math.min(maxBottom, Math.round(anchor.y - gap)) - minY);
  if (belowH >= aboveH && belowH > 0) {
    const h = Math.min(desiredHeight, belowH);
    return { x: centeredX, y: Math.max(minY, Math.round(anchor.y + anchor.height + gap)), width, height: h };
  }
  if (aboveH > 0) {
    const h = Math.min(desiredHeight, aboveH);
    return { x: centeredX, y: Math.min(maxBottom, Math.round(anchor.y - gap)) - h, width, height: h };
  }
  const h = Math.min(desiredHeight, availH);
  return { x: centeredX, y: clampBetween(minY, minY, Math.max(minY, maxBottom - h)), width, height: h };
}

export function buildStatusPopoverPayload(params: {
  snapshot: PcAppDesktopStatusSnapshot;
  locale: PcAppLocale;
  surface: 'darwin' | 'win32';
  enabled: boolean;
  hasLocalAutomation?: boolean;
}): { payload: StatusPopoverRenderPayload; renderedTasks: PcAppActiveTaskSummary[] } {
  const { snapshot, locale, surface, enabled, hasLocalAutomation = false } = params;
  const formatted = formatPcAppStatusSnapshot(snapshot, locale, {
    messageMaxChars: STATUS_POPOVER_MESSAGE_MAX_CHARS,
  });
  const counts = formatted.taskCounts;
  const visibleItems = formatted.taskItems.slice(0, STATUS_POPOVER_MAX_RENDERED_TASKS);
  const overflowCount = Math.max(0, formatted.taskItems.length - visibleItems.length);

  const renderedTasks: PcAppActiveTaskSummary[] = [];
  const tasks: StatusPopoverTaskPayload[] = visibleItems.map((entry, idx) => {
    const task = entry.task;
    renderedTasks.push(task);
    const safeServer = sanitizeTaskField(task.serverName, 64) || sanitizeTaskField(task.serverId, 64);
    const safeBrain = sanitizeTaskField(task.brainLabel, 48);
    const sourceTag = safeBrain && safeBrain !== safeServer
      ? (safeServer ? `${safeServer} / ${safeBrain}` : safeBrain)
      : safeServer;
    const total = Math.max(0, task.checklistTotal);
    const useAudit = task.stage === 'in_audit' || (task.stage === 'passed' && task.checklistAudited > 0);
    const done = total > 0 ? Math.min(total, Math.max(0, useAudit ? task.checklistAudited : task.checklistImplemented)) : 0;
    const progressText = total > 0 ? `${done}/${total}` : '';
    const progressPct = total > 0 ? Math.round((done / total) * 100) : 0;
    const cleanTitle = sanitizeTaskField(task.title, STATUS_POPOVER_TITLE_MAX_CHARS);
    const stageLabel = formatTaskStageText(task, locale);
    return {
      index: idx,
      sourceTag: sanitizeTickerText(sourceTag, 64),
      stage: task.stage,
      dotKind: dotKindForTaskStage(task.stage),
      stageLabel,
      roundBadge: task.round > 1 && task.stage !== 'rework' ? `R${task.round}` : '',
      title: cleanTitle || sourceTag || stageLabel,
      progressText,
      progressPct,
      needsAttention: task.needsAttention,
    };
  });

  const target = filterMainSessionStatusTarget(snapshot.target);
  const recentMessages: StatusPopoverRecentPayload[] = formatted.recentItems
    .map((item) => ({
      role: item.role,
      roleLabel: item.role === 'assistant'
        ? tPcApp(locale, 'statusTicker.role.assistant')
        : tPcApp(locale, 'statusTicker.role.user'),
      text: sanitizeTaskField(item.text, STATUS_POPOVER_MESSAGE_MAX_CHARS),
    }))
    .filter((item) => item.text.length > 0);

  const safeTargetServer = target
    ? sanitizeTaskField(target.serverName, 36) || sanitizeTaskField(target.serverId, 36)
    : '';
  const safeTargetLabel = target ? sanitizeTaskField(target.label, 36) : '';
  const sessionName = target
    ? sanitizeTickerText([safeTargetServer, safeTargetLabel].filter(Boolean).join(' · '), 64)
    : '';
  const toggleKey = surface === 'darwin' ? 'menu.view.statusTickerMac' : 'menu.view.statusTickerWin';

  return {
    renderedTasks,
    payload: {
      brandTitle: 'IM.codes',
      dotKind: formatted.dotKind,
      counts,
      countsTooltip: tPcApp(locale, 'statusTicker.countsTooltip', { ...counts }),
      tasksHeader: tPcApp(locale, 'statusTicker.tray.headerTasks', { count: formatted.taskItems.length }),
      tasks,
      moreTasksText: overflowCount > 0
        ? tPcApp(locale, 'statusTicker.tray.moreTasks', { count: overflowCount })
        : '',
      hasSession: Boolean(target),
      sessionHeader: target
        ? (sessionName
          ? tPcApp(locale, 'statusTicker.tray.headerRecent', { session: sessionName })
          : tPcApp(locale, 'statusTicker.standby'))
        : '',
      sessionStateLabel: target ? formatSessionStateLabel(target.state, locale) : '',
      sessionDotKind: target ? dotKindForSessionState(target.state) : 'idle',
      recentMessages,
      emptyText: tPcApp(locale, 'statusTicker.tray.empty'),
      showMainLabel: tPcApp(locale, 'statusTicker.tray.showMain'),
      localAutomationLabel: hasLocalAutomation ? tPcApp(locale, 'menu.app.localAutomation') : '',
      toggleLabel: tPcApp(locale, toggleKey),
      enabled,
    },
  };
}

/**
 * Build the dark-glass frameless popover HTML shell. All dynamic strings are rendered
 * exclusively via `document.createElement` and `textContent` (zero `innerHTML`).
 */
export function buildStatusPopoverDataUri(iconPath?: string | null): string {
  const imgUrl = buildPcAppStatusIconUrl(iconPath);
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: transparent; overflow: hidden; user-select: none;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
    color: #f1f5f9;
  }
  .popover {
    width: 100%; height: 100%;
    display: flex; flex-direction: column;
    border-radius: 16px;
    background: linear-gradient(180deg, rgba(15, 23, 42, 0.97) 0%, #0b1120 100%);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border: 1px solid rgba(255, 255, 255, 0.13);
    overflow: hidden;
  }
  .header {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 10px 12px 9px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    flex-shrink: 0;
  }
  .brand {
    display: inline-flex; align-items: center; gap: 6px; min-width: 0;
  }
  .brand-logo {
    width: 18px; height: 18px; border-radius: 5px; flex-shrink: 0; object-fit: cover;
  }
  .brand-title {
    font-size: 12.5px; font-weight: 700; letter-spacing: -0.01em; color: #f8fafc;
    white-space: nowrap;
  }
  .status-dot {
    width: 7px; height: 7px; border-radius: 999px; flex-shrink: 0;
    background: #94a3b8;
  }
  .status-dot[data-dot="running"], .status-dot[data-dot="working"] { background: #38bdf8; box-shadow: 0 0 8px rgba(56, 189, 248, 0.7); }
  .status-dot[data-dot="audit"] { background: #c084fc; box-shadow: 0 0 8px rgba(192, 132, 252, 0.65); }
  .status-dot[data-dot="passed"] { background: #34d399; box-shadow: 0 0 8px rgba(52, 211, 153, 0.65); }
  .status-dot[data-dot="decision"], .status-dot[data-dot="waiting"] { background: #fbbf24; box-shadow: 0 0 8px rgba(251, 191, 36, 0.7); }
  .status-dot[data-dot="rework"] { background: #fb923c; box-shadow: 0 0 8px rgba(251, 146, 60, 0.7); }
  .status-dot[data-dot="blocked"], .status-dot[data-dot="error"] { background: #ef4444; box-shadow: 0 0 8px rgba(239, 68, 68, 0.75); }
  .pills-group {
    display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0;
  }
  .count-pill {
    display: inline-flex; align-items: center; gap: 2.5px;
    padding: 2.5px 5.5px; border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(15, 23, 42, 0.92);
    color: #cbd5e1; font-size: 10.5px; line-height: 1; white-space: nowrap;
  }
  .count-icon { display: inline-flex; align-items: center; justify-content: center; }
  .count-icon svg { width: 9.5px; height: 9.5px; display: block; }
  .count-pill[data-filter="all"] .count-icon { color: #94a3b8; }
  .count-pill[data-filter="attention"] .count-icon { color: #94a3b8; }
  .count-pill[data-filter="attention"].has-attention {
    border-color: rgba(251, 191, 36, 0.5);
    background: rgba(251, 191, 36, 0.12);
  }
  .count-pill[data-filter="attention"].has-attention .count-icon { color: #fbbf24; }
  .count-pill[data-filter="working"] .count-icon { color: #38bdf8; }
  .count-pill[data-filter="audit"] .count-icon { color: #c084fc; }
  .count-pill[data-filter="done"] .count-icon { color: #34d399; }
  .count-num { font-size: 10.5px; font-weight: 700; color: #e2e8f0; font-variant-numeric: tabular-nums; }
  .body {
    flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden;
    padding: 9px 11px; display: flex; flex-direction: column; gap: 9px;
  }
  .body::-webkit-scrollbar { width: 5px; }
  .body::-webkit-scrollbar-track { background: transparent; }
  .body::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.25); border-radius: 999px; }
  .section { display: flex; flex-direction: column; gap: 6px; }
  .section-head {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    font-size: 10.5px; font-weight: 600; letter-spacing: 0.02em; color: #94a3b8;
    padding: 0 2px;
  }
  .section-head-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .task-list, .recent-list { display: flex; flex-direction: column; gap: 5px; }
  .task-card {
    appearance: none; width: 100%; text-align: left; cursor: pointer;
    display: flex; flex-direction: column; gap: 5px;
    padding: 8px 9px; border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.09);
    background: rgba(30, 41, 59, 0.45);
    color: #f1f5f9; font-family: inherit;
    transition: background 120ms ease, border-color 120ms ease;
  }
  .task-card:hover {
    background: rgba(30, 41, 59, 0.85);
    border-color: rgba(148, 163, 184, 0.3);
  }
  .task-card.is-attention {
    border-color: rgba(251, 191, 36, 0.35);
    background: rgba(245, 158, 11, 0.08);
  }
  .task-meta {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
  }
  .task-source {
    font-size: 10px; font-weight: 600; color: #94a3b8;
    background: rgba(15, 23, 42, 0.65);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 6px; padding: 1.5px 5.5px;
    max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .task-badges { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }
  .stage-badge {
    display: inline-flex; align-items: center; gap: 4px;
    font-size: 10px; font-weight: 600; line-height: 1;
    padding: 2.5px 6px; border-radius: 999px;
    background: rgba(148, 163, 184, 0.14); color: #cbd5e1;
  }
  .stage-badge[data-stage="working"] { background: rgba(56, 189, 248, 0.16); color: #bae6fd; }
  .stage-badge[data-stage="in_audit"] { background: rgba(192, 132, 252, 0.16); color: #e9d5ff; }
  .stage-badge[data-stage="passed"] { background: rgba(52, 211, 153, 0.16); color: #a7f3d0; }
  .stage-badge[data-stage="awaiting_brain_decision"] { background: rgba(245, 158, 11, 0.18); color: #fde68a; }
  .stage-badge[data-stage="rework"] { background: rgba(249, 115, 22, 0.18); color: #fed7aa; }
  .stage-badge[data-stage="blocked"] { background: rgba(239, 68, 68, 0.18); color: #fca5a5; }
  .round-badge {
    font-size: 9.5px; font-weight: 700; color: #94a3b8;
    background: rgba(15, 23, 42, 0.7); border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 6px; padding: 1.5px 4.5px;
  }
  .task-title {
    font-size: 12px; font-weight: 600; line-height: 1.35; color: #f8fafc;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    overflow: hidden; word-break: break-word; overflow-wrap: anywhere;
  }
  .task-progress {
    display: flex; align-items: center; gap: 7px;
  }
  .progress-track {
    flex: 1 1 auto; height: 4px; border-radius: 999px;
    background: rgba(255, 255, 255, 0.08); overflow: hidden;
  }
  .progress-fill {
    height: 100%; border-radius: 999px;
    background: linear-gradient(90deg, #38bdf8 0%, #34d399 100%);
  }
  .progress-fill.is-audit {
    background: linear-gradient(90deg, #c084fc 0%, #34d399 100%);
  }
  .progress-label {
    font-size: 10px; font-weight: 600; color: #94a3b8;
    font-variant-numeric: tabular-nums; flex-shrink: 0;
  }
  .more-tasks {
    font-size: 11px; color: #94a3b8; text-align: center; padding: 2px 0;
  }
  .session-state-pill {
    display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0;
    font-size: 10px; font-weight: 600; color: #cbd5e1;
    background: rgba(30, 41, 59, 0.6); border: 1px solid rgba(255, 255, 255, 0.09);
    border-radius: 999px; padding: 1.5px 6px;
  }
  .msg-row {
    appearance: none; width: 100%; text-align: left; cursor: pointer;
    display: flex; align-items: baseline; gap: 6px;
    padding: 6px 8px; border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.07);
    background: rgba(15, 23, 42, 0.52);
    color: #e2e8f0; font-family: inherit; font-size: 11.5px; line-height: 1.35;
  }
  .msg-row:hover {
    background: rgba(30, 41, 59, 0.72); border-color: rgba(148, 163, 184, 0.24);
  }
  .msg-role {
    font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 5px; flex-shrink: 0;
  }
  .msg-role[data-role="user"] { color: #93c5fd; background: rgba(147, 197, 253, 0.14); }
  .msg-role[data-role="assistant"] { color: #6ee7b7; background: rgba(110, 231, 183, 0.14); }
  .msg-text {
    min-width: 0; flex: 1 1 auto;
    overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical;
    word-break: break-word; overflow-wrap: anywhere;
  }
  .empty-card {
    padding: 14px 10px; border-radius: 10px; text-align: center;
    border: 1px dashed rgba(255, 255, 255, 0.12);
    background: rgba(15, 23, 42, 0.35);
    font-size: 11.5px; color: #94a3b8;
  }
  .footer {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 9px 11px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(11, 17, 32, 0.88);
    flex-shrink: 0;
  }
  .footer-actions {
    display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0;
  }
  .cta-btn {
    appearance: none; border: 1px solid rgba(56, 189, 248, 0.36);
    background: rgba(56, 189, 248, 0.16); color: #e0f2fe;
    border-radius: 8px; padding: 5.5px 10px;
    font-family: inherit; font-size: 11.5px; font-weight: 600;
    cursor: pointer; white-space: nowrap;
  }
  .cta-btn:hover { background: rgba(56, 189, 248, 0.26); border-color: rgba(56, 189, 248, 0.55); }
  .cta-btn.is-secondary {
    border-color: rgba(148, 163, 184, 0.28);
    background: rgba(30, 41, 59, 0.72); color: #cbd5e1;
  }
  .cta-btn.is-secondary:hover {
    border-color: rgba(56, 189, 248, 0.5);
    background: rgba(30, 41, 59, 0.92); color: #f8fafc;
  }
  .toggle-wrap {
    display: inline-flex; align-items: center; gap: 6px; min-width: 0; cursor: pointer;
  }
  .toggle-label {
    font-size: 10.5px; color: #94a3b8;
    max-width: 300px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .switch-btn {
    appearance: none; position: relative; width: 30px; height: 17px; padding: 0;
    border-radius: 999px; border: 1px solid rgba(255, 255, 255, 0.18);
    background: rgba(51, 65, 85, 0.8); cursor: pointer; flex-shrink: 0;
    transition: background 140ms ease, border-color 140ms ease;
  }
  .switch-btn[aria-checked="true"] {
    background: rgba(34, 211, 238, 0.45);
    border-color: rgba(34, 211, 238, 0.75);
  }
  .switch-knob {
    position: absolute; top: 2px; left: 2px; width: 11px; height: 11px;
    border-radius: 999px; background: #f8fafc;
    transition: transform 140ms ease;
  }
  .switch-btn[aria-checked="true"] .switch-knob { transform: translateX(13px); }
</style>
</head>
<body>
  <div id="popover" class="popover">
    <div class="header">
      <div class="brand">
        <img class="brand-logo" src="${imgUrl}" alt="" />
        <span id="brand-title" class="brand-title">IM.codes</span>
        <span id="brand-dot" class="status-dot" data-dot="idle"></span>
      </div>
      <div id="pills-group" class="pills-group">
        <span id="pill-all" class="count-pill" data-filter="all">
          <span class="count-icon" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2" fill="currentColor"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/></svg></span>
          <span id="num-all" class="count-num">0</span>
        </span>
        <span id="pill-attention" class="count-pill" data-filter="attention">
          <span class="count-icon" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></span>
          <span id="num-attention" class="count-num">0</span>
        </span>
        <span id="pill-working" class="count-pill" data-filter="working">
          <span class="count-icon" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg></span>
          <span id="num-working" class="count-num">0</span>
        </span>
        <span id="pill-audit" class="count-pill" data-filter="audit">
          <span class="count-icon" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/></svg></span>
          <span id="num-audit" class="count-num">0</span>
        </span>
        <span id="pill-done" class="count-pill" data-filter="done">
          <span class="count-icon" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/></svg></span>
          <span id="num-done" class="count-num">0</span>
        </span>
      </div>
    </div>
    <div id="body" class="body"></div>
    <div class="footer">
      <div class="footer-actions">
        <button id="show-main-btn" class="cta-btn" type="button"></button>
        <button id="local-automation-btn" class="cta-btn is-secondary" type="button" hidden></button>
      </div>
      <div id="toggle-wrap" class="toggle-wrap">
        <span id="toggle-label" class="toggle-label"></span>
        <button id="toggle-switch" class="switch-btn" type="button" role="switch" aria-checked="true">
          <span class="switch-knob"></span>
        </button>
      </div>
    </div>
  </div>
  <script>
    const ACTION_ORIGIN = ${JSON.stringify(STATUS_POPOVER_ACTION_ORIGIN)};
    const brandTitleEl = document.getElementById('brand-title');
    const brandDotEl = document.getElementById('brand-dot');
    const pillsGroupEl = document.getElementById('pills-group');
    const pillAttentionEl = document.getElementById('pill-attention');
    const numAllEl = document.getElementById('num-all');
    const numAttentionEl = document.getElementById('num-attention');
    const numWorkingEl = document.getElementById('num-working');
    const numAuditEl = document.getElementById('num-audit');
    const numDoneEl = document.getElementById('num-done');
    const bodyEl = document.getElementById('body');
    const showMainBtn = document.getElementById('show-main-btn');
    const localAutomationBtn = document.getElementById('local-automation-btn');
    const toggleWrapEl = document.getElementById('toggle-wrap');
    const toggleLabelEl = document.getElementById('toggle-label');
    const toggleSwitchBtn = document.getElementById('toggle-switch');

    let currentEnabled = true;

    function sendAction(pathAndQuery) {
      try {
        window.location.replace(ACTION_ORIGIN + pathAndQuery);
      } catch {}
    }

    function toCountStr(n) {
      return typeof n === 'number' && isFinite(n) && n >= 0 ? String(Math.floor(n)) : '0';
    }

    function clearNode(node) {
      while (node.firstChild) {
        node.removeChild(node.firstChild);
      }
    }

    showMainBtn.addEventListener('click', function () {
      sendAction('/focus-main');
    });

    localAutomationBtn.addEventListener('click', function () {
      sendAction('/action/local-automation');
    });

    toggleWrapEl.addEventListener('click', function () {
      sendAction('/toggle-enabled?enabled=' + (currentEnabled ? '0' : '1'));
    });

    window.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        sendAction('/close');
      }
    });

    window.__imcodesStatusPopoverUpdate = function (state) {
      if (!state || typeof state !== 'object') return;
      brandTitleEl.textContent = typeof state.brandTitle === 'string' ? state.brandTitle : 'IM.codes';
      brandDotEl.setAttribute('data-dot', typeof state.dotKind === 'string' ? state.dotKind : 'idle');

      const counts = state.counts && typeof state.counts === 'object' ? state.counts : {};
      const attention = typeof counts.attention === 'number' && isFinite(counts.attention) && counts.attention > 0
        ? Math.floor(counts.attention)
        : 0;
      numAllEl.textContent = toCountStr(counts.all);
      numAttentionEl.textContent = String(attention);
      numWorkingEl.textContent = toCountStr(counts.working);
      numAuditEl.textContent = toCountStr(counts.audit);
      numDoneEl.textContent = toCountStr(counts.done);
      pillAttentionEl.className = attention > 0 ? 'count-pill has-attention' : 'count-pill';
      if (typeof state.countsTooltip === 'string') {
        pillsGroupEl.title = state.countsTooltip;
      }

      currentEnabled = state.enabled !== false;
      toggleSwitchBtn.setAttribute('aria-checked', currentEnabled ? 'true' : 'false');
      showMainBtn.textContent = typeof state.showMainLabel === 'string' ? state.showMainLabel : 'Show IM.codes';
      const localAutomationLabel = typeof state.localAutomationLabel === 'string'
        ? state.localAutomationLabel
        : '';
      localAutomationBtn.hidden = !localAutomationLabel;
      localAutomationBtn.textContent = localAutomationLabel;
      localAutomationBtn.title = localAutomationLabel;
      toggleLabelEl.textContent = typeof state.toggleLabel === 'string' ? state.toggleLabel : '';
      toggleLabelEl.title = toggleLabelEl.textContent;

      clearNode(bodyEl);

      const tasks = Array.isArray(state.tasks) ? state.tasks : [];
      const recent = Array.isArray(state.recentMessages) ? state.recentMessages : [];

      if (tasks.length > 0) {
        const sec = document.createElement('div');
        sec.className = 'section';
        const head = document.createElement('div');
        head.className = 'section-head';
        const headTitle = document.createElement('span');
        headTitle.className = 'section-head-title';
        headTitle.textContent = typeof state.tasksHeader === 'string' ? state.tasksHeader : '';
        head.appendChild(headTitle);
        sec.appendChild(head);

        const list = document.createElement('div');
        list.className = 'task-list';
        for (let i = 0; i < tasks.length; i += 1) {
          const item = tasks[i];
          if (!item || typeof item !== 'object') continue;
          const card = document.createElement('button');
          card.type = 'button';
          card.className = item.needsAttention ? 'task-card is-attention' : 'task-card';
          const taskIndex = typeof item.index === 'number' && isFinite(item.index) ? Math.floor(item.index) : i;
          card.addEventListener('click', function () {
            sendAction('/focus-task?index=' + taskIndex);
          });

          const meta = document.createElement('div');
          meta.className = 'task-meta';
          const src = document.createElement('span');
          src.className = 'task-source';
          src.textContent = typeof item.sourceTag === 'string' ? item.sourceTag : '';
          meta.appendChild(src);

          const badges = document.createElement('div');
          badges.className = 'task-badges';
          if (typeof item.roundBadge === 'string' && item.roundBadge) {
            const roundEl = document.createElement('span');
            roundEl.className = 'round-badge';
            roundEl.textContent = item.roundBadge;
            badges.appendChild(roundEl);
          }
          const stageEl = document.createElement('span');
          stageEl.className = 'stage-badge';
          stageEl.setAttribute('data-stage', typeof item.stage === 'string' ? item.stage : 'working');
          const stageDot = document.createElement('span');
          stageDot.className = 'status-dot';
          stageDot.setAttribute('data-dot', typeof item.dotKind === 'string' ? item.dotKind : 'running');
          stageEl.appendChild(stageDot);
          const stageTxt = document.createElement('span');
          stageTxt.textContent = typeof item.stageLabel === 'string' ? item.stageLabel : '';
          stageEl.appendChild(stageTxt);
          badges.appendChild(stageEl);
          meta.appendChild(badges);
          card.appendChild(meta);

          const titleEl = document.createElement('div');
          titleEl.className = 'task-title';
          titleEl.textContent = typeof item.title === 'string' ? item.title : '';
          titleEl.title = titleEl.textContent;
          card.appendChild(titleEl);

          if (typeof item.progressText === 'string' && item.progressText) {
            const prog = document.createElement('div');
            prog.className = 'task-progress';
            const track = document.createElement('div');
            track.className = 'progress-track';
            const fill = document.createElement('div');
            fill.className = item.stage === 'in_audit' ? 'progress-fill is-audit' : 'progress-fill';
            const pct = typeof item.progressPct === 'number' && isFinite(item.progressPct)
              ? Math.max(0, Math.min(100, item.progressPct))
              : 0;
            fill.style.width = pct + '%';
            track.appendChild(fill);
            prog.appendChild(track);
            const progLabel = document.createElement('span');
            progLabel.className = 'progress-label';
            progLabel.textContent = item.progressText;
            prog.appendChild(progLabel);
            card.appendChild(prog);
          }

          list.appendChild(card);
        }
        sec.appendChild(list);

        if (typeof state.moreTasksText === 'string' && state.moreTasksText) {
          const moreEl = document.createElement('div');
          moreEl.className = 'more-tasks';
          moreEl.textContent = state.moreTasksText;
          sec.appendChild(moreEl);
        }
        bodyEl.appendChild(sec);
      }

      if (state.hasSession) {
        const sec = document.createElement('div');
        sec.className = 'section';
        const head = document.createElement('div');
        head.className = 'section-head';
        const headTitle = document.createElement('span');
        headTitle.className = 'section-head-title';
        headTitle.textContent = typeof state.sessionHeader === 'string' ? state.sessionHeader : '';
        head.appendChild(headTitle);

        const statePill = document.createElement('span');
        statePill.className = 'session-state-pill';
        const sDot = document.createElement('span');
        sDot.className = 'status-dot';
        sDot.setAttribute('data-dot', typeof state.sessionDotKind === 'string' ? state.sessionDotKind : 'idle');
        statePill.appendChild(sDot);
        const sTxt = document.createElement('span');
        sTxt.textContent = typeof state.sessionStateLabel === 'string' ? state.sessionStateLabel : '';
        statePill.appendChild(sTxt);
        head.appendChild(statePill);
        sec.appendChild(head);

        if (recent.length > 0) {
          const rList = document.createElement('div');
          rList.className = 'recent-list';
          for (let i = 0; i < recent.length; i += 1) {
            const msg = recent[i];
            if (!msg || typeof msg !== 'object') continue;
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'msg-row';
            row.addEventListener('click', function () {
              sendAction('/focus-main');
            });
            const roleSpan = document.createElement('span');
            roleSpan.className = 'msg-role';
            roleSpan.setAttribute('data-role', msg.role === 'assistant' ? 'assistant' : 'user');
            roleSpan.textContent = typeof msg.roleLabel === 'string' ? msg.roleLabel : '';
            const textSpan = document.createElement('span');
            textSpan.className = 'msg-text';
            textSpan.textContent = typeof msg.text === 'string' ? msg.text : '';
            row.appendChild(roleSpan);
            row.appendChild(textSpan);
            rList.appendChild(row);
          }
          sec.appendChild(rList);
        } else if (tasks.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'empty-card';
          empty.textContent = typeof state.emptyText === 'string' ? state.emptyText : '';
          sec.appendChild(empty);
        }
        bodyEl.appendChild(sec);
      } else if (tasks.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-card';
        empty.textContent = typeof state.emptyText === 'string' ? state.emptyText : '';
        bodyEl.appendChild(empty);
      }
    };
  </script>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function createPcAppStatusPopover(deps: PcAppStatusPopoverDeps): PcAppStatusPopoverController {
  const now = deps.now ?? (() => Date.now());
  const clickDebounceMs = Math.max(0, Math.floor(deps.clickDebounceMs ?? STATUS_POPOVER_CLICK_DEBOUNCE_MS));

  let disposed = false;
  let visible = false;
  let win: StatusPopoverWindowLike | null = null;
  let currentLocale = normalizePcAppLocale(deps.getLocale());
  let currentEnabled = true;
  let currentSnapshot: PcAppDesktopStatusSnapshot = { target: null, activeTasks: [] };
  let lastAnchorBounds: PcAppWorkArea | null = null;
  let lastBlurHiddenAt = 0;
  let lastPushedJson = '';
  let isWindowLoaded = false;
  let wantOpenAfterFullscreenExit = false;
  let exitingFullScreenWin: StatusPopoverWindowLike | null = null;

  let { payload: pendingPayload, renderedTasks } = buildStatusPopoverPayload({
    snapshot: currentSnapshot,
    locale: currentLocale,
    surface: deps.surface,
    enabled: currentEnabled,
    hasLocalAutomation: Boolean(deps.onOpenLocalAutomation),
  });

  const pushPayload = (
    targetWin: StatusPopoverWindowLike,
    payload: StatusPopoverRenderPayload,
    force = false,
  ): void => {
    pendingPayload = payload;
    if (targetWin.isDestroyed?.() || (!force && !isWindowLoaded && targetWin.webContents.isLoading?.())) return;
    const json = JSON.stringify(payload);
    if (json === lastPushedJson) return;
    lastPushedJson = json;
    const script = `window.__imcodesStatusPopoverUpdate && window.__imcodesStatusPopoverUpdate(${json});`;
    void targetWin.webContents.executeJavaScript?.(script, true)?.catch(() => {});
  };

  const hideInternal = (reason: 'blur' | 'action' | 'api'): void => {
    if (reason === 'blur') {
      if (!visible) return;
    } else {
      wantOpenAfterFullscreenExit = false;
    }
    if (!visible) return;
    visible = false;
    if (reason === 'blur') {
      lastBlurHiddenAt = now();
    } else {
      lastBlurHiddenAt = 0;
    }
    if (win && !win.isDestroyed?.()) {
      try {
        win.hide?.();
      } catch {
        // Ignore disposed window edge cases.
      }
    }
    deps.onVisibilityChanged?.(false);
  };

  const handleNavigationAction = (rawUrl: string): void => {
    const parsed = parseTrustedNavigationActionUrl(rawUrl, STATUS_POPOVER_ACTION_ORIGIN);
    if (!parsed) return;
    if (parsed.pathname === '/close') {
      hideInternal('action');
      return;
    }
    if (parsed.pathname === '/focus-main') {
      hideInternal('action');
      deps.onFocusMainWindow();
      return;
    }
    if (parsed.pathname === '/action/local-automation') {
      if (!deps.onOpenLocalAutomation) return;
      hideInternal('action');
      deps.onOpenLocalAutomation();
      return;
    }
    if (parsed.pathname === '/focus-task') {
      const idx = Number(parsed.searchParams.get('index'));
      const task = Number.isInteger(idx) && idx >= 0 && idx < renderedTasks.length
        ? renderedTasks[idx]
        : undefined;
      hideInternal('action');
      if (task && deps.onFocusTask) {
        deps.onFocusTask(task);
      } else {
        deps.onFocusMainWindow();
      }
      return;
    }
    if (parsed.pathname === '/toggle-enabled') {
      const nextEnabled = parsed.searchParams.get('enabled') === '1';
      if (!nextEnabled) {
        hideInternal('action');
      }
      deps.onSetEnabled(nextEnabled);
    }
  };

  const applySurfaceGuards = (targetWin: StatusPopoverWindowLike): void => {
    try {
      targetWin.setFullScreenable?.(false);
      if (deps.surface === 'darwin') {
        targetWin.setVisibleOnAllWorkspaces?.(true, {
          visibleOnFullScreen: true,
          skipTransformProcessType: true,
        });
      }
      targetWin.setAlwaysOnTop?.(true, 'pop-up-menu');
    } catch {
      // Ignore disposed window edge cases.
    }
  };

  const awaitFullScreenExit = (targetWin: StatusPopoverWindowLike, shouldPresent: boolean): boolean => {
    if (shouldPresent) {
      wantOpenAfterFullscreenExit = true;
    }
    const canAwaitLeaveEvent = (
      deps.surface === 'darwin'
      && typeof targetWin.setFullScreen === 'function'
      && typeof targetWin.on === 'function'
    );
    try {
      targetWin.setFullScreenable?.(false);
      if (exitingFullScreenWin !== targetWin) {
        exitingFullScreenWin = targetWin;
        targetWin.setFullScreen?.(false);
      }
      if (canAwaitLeaveEvent || targetWin.isFullScreen?.()) {
        return true;
      }
    } catch {
      // Ignore disposed window edge cases.
    }
    exitingFullScreenWin = null;
    return false;
  };

  const ensureWindow = (anchorBounds: PcAppWorkArea): StatusPopoverWindowLike | null => {
    if (disposed) return null;
    if (win && !win.isDestroyed?.()) return win;

    const workArea = normalizeWorkArea(deps.getWorkArea(anchorBounds));
    const bounds = computeStatusPopoverBounds({
      anchorBounds,
      workArea,
      avoidRect: deps.getAvoidRect?.(),
      height: computeStatusPopoverHeight(pendingPayload, workArea),
    });

    const created = deps.createWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      ...(deps.surface === 'darwin' ? { type: 'panel' as const } : {}),
      frame: false,
      transparent: true,
      focusable: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      fullscreen: false,
      fullscreenable: false,
      hasShadow: true,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (!created) return null;

    win = created;
    lastPushedJson = '';
    isWindowLoaded = false;
    applySurfaceGuards(created);
    created.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    created.webContents.on?.('will-navigate', (...args: unknown[]) => {
      const ev = args[0] as { preventDefault?: () => void } | undefined;
      const targetUrl = typeof args[1] === 'string' ? args[1] : '';
      ev?.preventDefault?.();
      handleNavigationAction(targetUrl);
    });
    created.on?.('enter-full-screen', () => {
      if (disposed || win !== created || created.isDestroyed?.()) return;
      let nextShouldPresent = wantOpenAfterFullscreenExit;
      if (visible) {
        nextShouldPresent = true;
        visible = false;
        deps.onVisibilityChanged?.(false);
      }
      if (awaitFullScreenExit(created, nextShouldPresent)) {
        return;
      }
      if (wantOpenAfterFullscreenExit && lastAnchorBounds) {
        wantOpenAfterFullscreenExit = false;
        presentWindow(created, lastAnchorBounds);
      } else {
        applySurfaceGuards(created);
        if (lastAnchorBounds) {
          applyAnchorBounds(created, lastAnchorBounds);
        }
      }
    });
    created.on?.('leave-full-screen', () => {
      if (disposed || win !== created || created.isDestroyed?.() || exitingFullScreenWin !== created) return;
      exitingFullScreenWin = null;
      const shouldPresent = wantOpenAfterFullscreenExit;
      wantOpenAfterFullscreenExit = false;
      applySurfaceGuards(created);
      if (lastAnchorBounds) {
        applyAnchorBounds(created, lastAnchorBounds);
      }
      if (shouldPresent && lastAnchorBounds) {
        presentWindow(created, lastAnchorBounds);
      } else {
        visible = false;
        try {
          created.hide?.();
        } catch {
          // Ignore disposed window edge cases.
        }
      }
    });
    created.on?.('blur', () => {
      if (disposed || win !== created || created.isDestroyed?.()) return;
      hideInternal('blur');
    });
    created.on?.('closed', () => {
      if (win === created) {
        win = null;
        visible = false;
        wantOpenAfterFullscreenExit = false;
        if (exitingFullScreenWin === created) {
          exitingFullScreenWin = null;
        }
        isWindowLoaded = false;
        lastPushedJson = '';
        deps.onVisibilityChanged?.(false);
      }
    });
    created.webContents.once?.('did-finish-load', () => {
      if (win === created && !created.isDestroyed?.()) {
        isWindowLoaded = true;
        pushPayload(created, pendingPayload, true);
      }
    });
    void Promise.resolve(created.loadURL(buildStatusPopoverDataUri(deps.iconPath))).catch(() => {});
    return created;
  };

  const applyAnchorBounds = (targetWin: StatusPopoverWindowLike, anchorBounds: PcAppWorkArea): void => {
    const workArea = normalizeWorkArea(deps.getWorkArea(anchorBounds));
    const bounds = computeStatusPopoverBounds({
      anchorBounds,
      workArea,
      avoidRect: deps.getAvoidRect?.(),
      height: computeStatusPopoverHeight(pendingPayload, workArea),
    });
    try {
      targetWin.setBounds?.(bounds);
    } catch {
      // Ignore disposed window edge cases.
    }
  };

  const presentWindow = (targetWin: StatusPopoverWindowLike, anchorBounds: PcAppWorkArea): void => {
    if (disposed || win !== targetWin || targetWin.isDestroyed?.()) return;
    applySurfaceGuards(targetWin);
    applyAnchorBounds(targetWin, anchorBounds);
    pushPayload(targetWin, pendingPayload);
    visible = true;
    try {
      targetWin.show?.();
      targetWin.focus?.();
    } catch {
      // Ignore disposed window edge cases.
    }
    deps.onVisibilityChanged?.(true);
  };

  const controller: PcAppStatusPopoverController = {
    isVisible() {
      return visible;
    },

    open(anchorBounds: PcAppWorkArea): boolean {
      if (disposed) return false;
      lastAnchorBounds = anchorBounds;
      lastBlurHiddenAt = 0;
      const targetWin = ensureWindow(anchorBounds);
      if (!targetWin) return false;
      if (exitingFullScreenWin === targetWin || targetWin.isFullScreen?.()) {
        if (awaitFullScreenExit(targetWin, true)) {
          return true;
        }
      }
      wantOpenAfterFullscreenExit = false;
      presentWindow(targetWin, anchorBounds);
      return true;
    },

    hide() {
      hideInternal('api');
    },

    toggle(anchorBounds: PcAppWorkArea): boolean {
      if (disposed) return false;
      if (visible || wantOpenAfterFullscreenExit) {
        hideInternal('api');
        return false;
      }
      if (lastBlurHiddenAt > 0 && now() - lastBlurHiddenAt <= clickDebounceMs) {
        lastBlurHiddenAt = 0;
        return false;
      }
      return controller.open(anchorBounds);
    },

    reposition(anchorBounds: PcAppWorkArea) {
      lastAnchorBounds = anchorBounds;
      if (!disposed && visible && win && !win.isDestroyed?.()) {
        applyAnchorBounds(win, anchorBounds);
      }
    },

    updateState(state) {
      currentSnapshot = {
        target: state.snapshot.target,
        activeTasks: Array.isArray(state.snapshot.activeTasks) ? state.snapshot.activeTasks : [],
        ...(state.snapshot.taskCounts ? { taskCounts: state.snapshot.taskCounts } : {}),
      };
      if (state.locale) {
        currentLocale = normalizePcAppLocale(state.locale);
      }
      currentEnabled = Boolean(state.enabled);

      const built = buildStatusPopoverPayload({
        snapshot: currentSnapshot,
        locale: currentLocale,
        surface: deps.surface,
        enabled: currentEnabled,
        hasLocalAutomation: Boolean(deps.onOpenLocalAutomation),
      });
      renderedTasks = built.renderedTasks;
      pendingPayload = built.payload;

      if (!disposed && win && !win.isDestroyed?.()) {
        if (visible && lastAnchorBounds) {
          applyAnchorBounds(win, lastAnchorBounds);
        }
        pushPayload(win, pendingPayload);
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      visible = false;
      wantOpenAfterFullscreenExit = false;
      exitingFullScreenWin = null;
      const activeWin = win;
      win = null;
      lastPushedJson = '';
      if (!activeWin || activeWin.isDestroyed?.()) return;
      try {
        activeWin.hide?.();
        if (activeWin.destroy) {
          activeWin.destroy();
        } else {
          activeWin.close?.();
        }
      } catch {
        // Ignore disposed window edge cases.
      }
    },
  };

  return controller;
}
