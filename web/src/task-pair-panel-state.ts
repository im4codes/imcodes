/**
 * Open/closed state of the pair status panel, and what it is when the user has not chosen.
 *
 * The owner's rule for a PHONE: opening a sub-session shows its task bar CLOSED, every time. The user may open it by tapping and it
 * then stays as they left it for as long as that view stays open (including viewport resizes: the soft keyboard fires them), but
 * nothing is remembered between visits: leaving the sub-session and coming back, reloading the page or reopening the app closes it
 * again. So a phone sub-session's choice lives only in the mounted panel's memory (never in storage, never at module level) and
 * "closed" is the only default, whether or not a task is running (the collapsed strip already shows the live counts).
 *
 * An explicit split-executor visit follows the same closed/per-visit rule on every device.
 * The main chat and other desktop windows keep their server-wide flag and defaults exactly as before this work (desktop open, the
 * phone main chat closed, one stored flag per server and layout), except that an in-tab copy now backs the stored flag so a blocked
 * storage no longer loses it on a resize.
 */
import { TASK_PAIR_STATUS_PANEL_STORAGE_KEY } from '@shared/task-pair.js';
import { getDomRectToLayoutScale } from './ui-scale.js';

/** The key prefix of the per-sub-session map an earlier version wrote; it is no longer used and is removed once per page load. */
export const LEGACY_SESSION_MAP_KEY_PREFIX = `${TASK_PAIR_STATUS_PANEL_STORAGE_KEY}.sessions` as const;

/** A phone's short side is below this (CSS px); tablets and desktop windows are above it. */
export const PHONE_SHORT_SIDE_MAX_PX = 600;

/** Lightweight window event dispatched when navigating to a task session to collapse covering panels. */
export const TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT = 'deck:collapse-task-panel-overlay' as const;

export interface PendingTaskPanelCollapseTarget {
  serverId?: string | null;
  sessionName: string;
  nonce: number;
}

let pendingCollapseTarget: PendingTaskPanelCollapseTarget | null = null;

let collapseNonceCounter = 0;
const confirmedCollapseNonces = new Set<number>();

/** Generates a monotonically increasing collapse intent nonce. */
export function nextTaskPanelCollapseNonce(): number {
  return ++collapseNonceCounter;
}

/** Check if a collapse intent nonce has already been fulfilled by its target panel. */
export function isPendingTaskPanelCollapseConfirmed(nonce?: number): boolean {
  if (nonce === undefined) return false;
  return confirmedCollapseNonces.has(nonce);
}

/** Mark a collapse intent nonce as permanently fulfilled and clear pending target if matched. */
export function markPendingTaskPanelCollapseConfirmed(nonce?: number): void {
  if (nonce !== undefined) {
    confirmedCollapseNonces.add(nonce);
  }
  if (nonce === undefined || (pendingCollapseTarget && pendingCollapseTarget.nonce === nonce)) {
    pendingCollapseTarget = null;
  }
}

/**
 * Record a pending task panel collapse intent for a target server and session.
 * Preserved across server switches, delayed snapshots, and delayed mounting until consumed by the target panel.
 * Already-confirmed nonces are ignored and will not be re-registered.
 */
export function recordPendingTaskPanelCollapse(target: {
  serverId?: string | null;
  sessionName: string;
  nonce?: number;
}): void {
  const cleanServerId = typeof target.serverId === 'string' && target.serverId.trim() ? target.serverId.trim() : null;
  const cleanSession = target.sessionName.trim();
  if (!cleanSession) {
    pendingCollapseTarget = null;
    return;
  }
  const nonce = typeof target.nonce === 'number' && Number.isFinite(target.nonce)
    ? target.nonce
    : nextTaskPanelCollapseNonce();
  if (confirmedCollapseNonces.has(nonce)) {
    return;
  }
  pendingCollapseTarget = {
    serverId: cleanServerId,
    sessionName: cleanSession,
    nonce,
  };
}

/** Clear any pending task panel collapse intent (optionally matching nonce). */
export function clearPendingTaskPanelCollapse(nonce?: number): void {
  if (nonce === undefined || (pendingCollapseTarget && pendingCollapseTarget.nonce === nonce)) {
    pendingCollapseTarget = null;
  }
}

/** Get the currently recorded pending collapse target (if any). */
export function getPendingTaskPanelCollapse(): PendingTaskPanelCollapseTarget | null {
  return pendingCollapseTarget;
}

/**
 * Check if the given server and session match the active pending collapse intent.
 */
export function matchesPendingTaskPanelCollapse(
  target: PendingTaskPanelCollapseTarget | null | undefined,
  currentServerId: string | null | undefined,
  currentSessionName: string | null | undefined,
): boolean {
  if (!target) return false;
  const targetSid = target.serverId ? target.serverId.trim() : null;
  const currSid = currentServerId ? currentServerId.trim() : null;
  if (targetSid && currSid && targetSid !== currSid) return false;
  const targetSession = target.sessionName.trim();
  const currSession = currentSessionName ? currentSessionName.trim() : '';
  if (!currSession) {
    return true;
  }
  return targetSession === currSession;
}

/**
 * Single source of truth for whether a task pair panel layout is a covering layout
 * (i.e. obscures the chat composer when open, and should be collapsed when navigating to a task).
 *
 * Rules:
 * - Desktop docked main chat (`!isMobile && !scopeSessionId`): NOT covering (docked side-by-side).
 * - Wide mobile tablet main chat (`isMobile && isExpandedMobile && !scopeSessionId`): NOT covering (docked side-by-side).
 * - Narrow mobile phone main chat (`isMobile && !isExpandedMobile && !scopeSessionId`): COVERING (fullscreen overlay).
 * - Phone scoped sub-session (`isMobile && !isExpandedMobile && scopeSessionId`): COVERING (inline fit).
 * - Narrow scoped sub-session (`narrowScoped` < 680px): COVERING (overlay).
 * - Wide desktop scoped sub-session (`!isMobile && !narrowScoped`): NOT covering (docked 300px sidebar).
 */
export function isCoveringTaskPairPanelLayout(opts: {
  isMobile: boolean;
  isExpandedMobile: boolean;
  scopeSessionId?: string | null;
  narrowScoped?: boolean;
}): boolean {
  if (!opts.scopeSessionId) {
    return opts.isMobile && !opts.isExpandedMobile;
  }
  if (opts.isMobile) {
    if (!opts.isExpandedMobile) return true;
    return Boolean(opts.narrowScoped);
  }
  return Boolean(opts.narrowScoped);
}

/**
 * Consume the pending collapse intent if it matches the current server/session and nonce.
 * If isCovering is true, executes onCollapse().
 * In all matching cases (even if not covering or already collapsed), clears the pending collapse target
 * so the intent is never left unconsumed to swallow a subsequent user expand click.
 */
export function consumePendingTaskPanelCollapse(input: {
  serverId?: string | null;
  sessionName?: string | null;
  nonce?: number;
  isCovering: boolean;
  onCollapse: () => void;
}): boolean {
  if (!pendingCollapseTarget) return false;
  if (!matchesPendingTaskPanelCollapse(pendingCollapseTarget, input.serverId, input.sessionName)) {
    return false;
  }
  if (input.nonce !== undefined && pendingCollapseTarget.nonce !== input.nonce) {
    return false;
  }
  const nonce = pendingCollapseTarget.nonce;
  pendingCollapseTarget = null;
  confirmedCollapseNonces.add(nonce);
  if (input.isCovering) {
    input.onCollapse();
  }
  return true;
}

/**
 * Backward compatibility wrapper.
 */
export function consumePendingTaskPanelCollapseIfCovering(input: {
  serverId?: string | null;
  sessionName?: string | null;
  isCovering: boolean;
  onCollapse: () => void;
}): boolean {
  return consumePendingTaskPanelCollapse(input);
}

/**
 * Below this containing `.chat-main` width (CSS px), a scoped sub-session panel
 * cannot dock side-by-side (`300px`) without crushing chat bubbles into a
 * sliver, so it auto-collapses to the titlebar strip and opens as an overlay.
 */
export const NARROW_SCOPED_PANE_MIN_WIDTH_PX = 680;

/** True when a real laid-out scoped `.chat-main` width (`> 0`) is too narrow for side-by-side docking. */
export function isNarrowScopedPaneWidth(width: number | undefined): boolean {
  return typeof width === 'number' && Number.isFinite(width) && width > 0 && width < NARROW_SCOPED_PANE_MIN_WIDTH_PX;
}

/** Measure `.chat-main` width in unzoomed CSS layout pixels; returns `0` when unmeasured (e.g. jsdom `0px`). */
export function measurePaneLayoutWidth(el: HTMLElement): number {
  if (el.clientWidth > 0) return el.clientWidth;
  const rectWidth = el.getBoundingClientRect().width;
  if (!(rectWidth > 0)) return 0;
  const scale = getDomRectToLayoutScale(el);
  return scale > 0 && Number.isFinite(scale) ? rectWidth / scale : rectWidth;
}

/** The server-wide flag of the main chat (and of every desktop/tablet panel). */
export function serverWideStorageKey(serverId: string | null | undefined, mobile: boolean): string {
  const scope = serverId ? `:${serverId}` : '';
  return `${TASK_PAIR_STATUS_PANEL_STORAGE_KEY}${scope}:${mobile ? 'mobile' : 'desktop'}`;
}

/** Is this a phone? The compact mobile panel layout AND a small screen: an iPad or a narrow desktop window is not. */
export function isPhoneScreen(input: { mobile: boolean; screenWidth?: number; screenHeight?: number; innerWidth?: number }): boolean {
  if (!input.mobile) return false;
  const sides = [input.screenWidth, input.screenHeight].filter((side): side is number => typeof side === 'number' && Number.isFinite(side) && side > 0);
  const shortSide = sides.length > 0 ? Math.min(...sides) : input.innerWidth;
  return typeof shortSide === 'number' && Number.isFinite(shortSide) && shortSide > 0 && shortSide < PHONE_SHORT_SIDE_MAX_PX;
}

/** A phone sub-session or explicit split visit keeps its choice in component memory only. */
export function usesVisitScopedChoice(input: { phone: boolean; scopeSessionId?: string | null; collapsedVisitKey?: string | null }): boolean {
  return !!input.collapsedVisitKey || (input.phone && typeof input.scopeSessionId === 'string' && input.scopeSessionId.length > 0);
}

/**
 * Collapsed or not. When `hasActiveTasks === false` (no running / non-terminal tasks), the panel defaults to closed
 * regardless of stored desktop choice, unless the user manually opened it while idle (`manualOpenWhileIdle`).
 * While `manualOpenWhileIdle` remains true into a newly started active batch, it keeps the panel open without
 * overwriting the user's active-state `choice`; once cleared, normal `choice` / visit-scoped / mobile rules apply.
 */
export function resolveTaskPairPanelCollapsed(input: {
  choice: boolean | undefined;
  mobile: boolean;
  phone: boolean;
  scopeSessionId?: string | null;
  collapsedVisitKey?: string | null;
  hasActiveTasks?: boolean;
  manualOpenWhileIdle?: boolean;
}): boolean {
  if (input.hasActiveTasks === false) {
    return !input.manualOpenWhileIdle;
  }
  if (input.manualOpenWhileIdle) {
    return false;
  }
  if (input.choice !== undefined) return input.choice;
  if (usesVisitScopedChoice(input)) return true;
  return input.mobile;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

function defaultStorage(): StorageLike | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

/** What this tab knows when storage is unavailable (private mode, quota, blocked): the server-wide flag survives remounts and resizes. */
const memoryFlags = new Map<string, boolean>();

/** The stored server-wide choice (collapsed = true), or undefined when there is none. */
export function readServerWideChoice(input: { serverId: string | null | undefined; mobile: boolean; storage?: StorageLike | null }): boolean | undefined {
  const storage = input.storage === undefined ? defaultStorage() : input.storage;
  const key = serverWideStorageKey(input.serverId, input.mobile);
  if (storage) {
    try {
      const stored = storage.getItem(key);
      if (stored === '1') return true;
      if (stored === '0') return false;
      return undefined;
    } catch { /* fall through to memory */ }
  }
  return memoryFlags.get(key);
}

export function writeServerWideChoice(input: { serverId: string | null | undefined; mobile: boolean; collapsed: boolean; storage?: StorageLike | null }): void {
  const storage = input.storage === undefined ? defaultStorage() : input.storage;
  const key = serverWideStorageKey(input.serverId, input.mobile);
  memoryFlags.set(key, input.collapsed);
  try { storage?.setItem(key, input.collapsed ? '1' : '0'); } catch { /* the in-tab copy holds it */ }
}

/** Removes the per-sub-session maps an earlier version stored, so they do not linger. Safe to call any number of times. */
export function removeLegacyTaskPairPanelKeys(storage?: StorageLike | null): number {
  const resolved = storage === undefined ? defaultStorage() : storage;
  if (!resolved || typeof resolved.key !== 'function' || typeof resolved.length !== 'number') return 0;
  const doomed: string[] = [];
  try {
    for (let index = 0; index < resolved.length; index += 1) {
      const key = resolved.key(index);
      if (key && key.startsWith(`${LEGACY_SESSION_MAP_KEY_PREFIX}:`)) doomed.push(key);
    }
    for (const key of doomed) resolved.removeItem(key);
  } catch { /* storage went away: nothing to clean */ }
  return doomed.length;
}

let legacyCleaned = false;
/** Once per page load. */
export function cleanLegacyTaskPairPanelKeysOnce(): void {
  if (legacyCleaned) return;
  legacyCleaned = true;
  removeLegacyTaskPairPanelKeys();
}

/** Tests: forget what this tab remembers outside storage, and allow the one-time cleanup to run again. */
export function resetTaskPairPanelMemoryForTests(): void {
  memoryFlags.clear();
  legacyCleaned = false;
  pendingCollapseTarget = null;
  confirmedCollapseNonces.clear();
  collapseNonceCounter = 0;
}
