/**
 * SubSessionBar — bottom panel showing sub-session preview cards.
 * Cards show live chat/terminal previews. Single or double row layout.
 */
import {
  DAEMON_LIVENESS_MSG,
  DAEMON_STATS_MSG,
  isFiniteStat,
  mergeDaemonLiveness,
  mergeDaemonStats,
  type DaemonStatsView,
} from '@shared/daemon-stats.js';
import {
  DAEMON_STAT_PLACEHOLDER,
  cpuSeverity,
  formatCpuPercent,
  formatLoadTriple,
  formatMemoryCompact,
  formatMemoryPair,
  formatStatNumber,
  formatUptime,
} from '../util/daemon-stats-format.js';
import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'preact/hooks';
import type { JSX } from 'preact';
import { createPortal, memo } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import { SubSessionCard } from './SubSessionCard.js';
import { computeEffectivePinnedSubSessionIds } from '../subsession-pin-sync.js';
import { SessionActionMenuIcon } from './SessionActionMenuIcon.js';
import type { SubSession } from '../hooks/useSubSessions.js';
import type { WsClient } from '../ws-client.js';
import type { TerminalDiff } from '../types.js';
import { isVisuallyBusy } from '../thinking-utils.js';
import { apiFetch, reorderSubSessions } from '../api.js';
import { normalizeRelayOrigin, relayApiFetch } from '../multi-relay.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import { formatLabel } from '../format-label.js';
import { getAgentBadgeLabel } from '../agent-display.js';
import { resolveContextWindow } from '../model-context.js';
import { compactSubSessionModelLabel, subSessionModelPresentation } from '../model-label.js';
import { P2pProgressCard } from './P2pProgressCard.js';
import type { P2pProgressDiscussion } from './P2pProgressCard.js';
import { IdleFlashLayer } from './IdleFlashLayer.js';
import { useIdleFlashPlayback } from '../hooks/useIdleFlashPlayback.js';
import { useNowTicker } from '../hooks/useNowTicker.js';
import { EmbeddingStatusIcon } from './EmbeddingStatusIcon.js';
import { SharedStateIndicator } from './SharedStateIndicator.js';
import { canSharedActorManageServer, type SharedStateSummary } from '../tab-sharing-ui.js';
import { formatImcodesSendCommand } from '@shared/imcodes-send.js';
import { copyToClipboard } from '../util/clipboard.js';
import type { EmbeddingStatus } from '@shared/embedding-status.js';
import { SUBSESSION_BAR_MAX_EXPANDED_CARDS, SUBSESSION_BAR_MOBILE_MAX_EXPANDED_CARDS } from '@shared/scale-limits.js';
import type { DiskUsage } from '@shared/disk-usage.js';
import type { MemoryShortRefHealth } from '@shared/memory-short-ref-health.js';
import { formatDaemonVersionMobile, formatDaemonVersionShort, getBuildTimeCompact } from '../util/format-version.js';
import { triggerHaptic } from '../util/haptics.js';
import { useNonDeveloperMode } from '../hooks/useNonDeveloperMode.js';
import { isBarActiveDiscussion } from '../discussion-reconcile.js';
import { isAuthoritativeUsageContextWindowSource, type UsageContextWindowSource } from '@shared/usage-context-window.js';
import { resolveQuickAgentDelegationModel } from '../quick-agent-delegation-model.js';
import {
  createSubSessionEntryGestureController,
  shouldIgnoreSubSessionEntryGestureTarget,
  type SubSessionEntryGestureController,
} from '../subsession-entry-gesture.js';
import {
  DEFAULT_SUBSESSION_ACCENT_COLOR,
  getSubSessionAccentColorMap,
} from '../subsession-accent-colors.js';
import { recordPerfRender } from '../perf-render-debug.js';
import {
  loadSubSessionDesktopLayout,
  SUBSESSION_DESKTOP_DOCK_SIDE,
  SUBSESSION_DESKTOP_LAYOUT,
  type SubSessionDesktopDockSide,
  type SubSessionDesktopLayout,
} from '../subsession-desktop-layout-preference.js';
import {
  TEAM_DISCUSSION_LAYOUT,
  type TeamDiscussionLayout,
} from '../team-discussion-layout-preference.js';
import {
  DIRECT_CONNECTIVITY_ENDPOINT_KIND,
  DIRECT_CONNECTIVITY_PROBE_STAGE,
  DIRECT_CONNECTIVITY_ROUTE,
  DIRECT_CONNECTIVITY_RUNTIME_STATE,
  DIRECT_FILE_CONNECTION_STATUS,
  DIRECT_FILE_TRANSFER_LEASE_CAPABILITY,
  DIRECT_FILE_TRANSFER_ERROR,
  inferDirectConnectivityEndpointKind,
  inferDirectConnectivityEndpointKindFromTypes,
  type DirectConnectivityCandidateInfo,
  type DirectConnectivityCandidateType,
  type DirectConnectivityEndpointKind,
  type DirectConnectivityProbeDiagnostics,
  type DirectConnectivityProbeResult,
  type DirectConnectivityProbeStage,
  type DirectConnectivityRuntimeStatus,
  type DirectFileConnectionStatus,
} from '@shared/direct-file-transfer.js';
import {
  DirectFileTransferFailure,
  prewarmDirectFileLease,
  probeDirectConnectivity,
  subscribeDirectFileConnectionStatus,
} from '../direct-file-transfer.js';
import { SubSessionRenameDialog } from './SubSessionRenameDialog.js';

const EDITABLE_CONTEXT_MENU_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

const SUBSESSION_CONTEXT_MENU_MAX_WIDTH = 260;
const SUBSESSION_CONTEXT_MENU_ESTIMATED_HEIGHT = 180;
const SUBSESSION_CONTEXT_MENU_VIEWPORT_MARGIN = 8;

function cpuClass(cpu: number | null | undefined): string {
  const severity = cpuSeverity(cpu);
  return severity === 'danger' ? ' danger' : severity === 'warn' ? ' warn' : '';
}

interface DaemonStats extends DaemonStatsView {
  embedding?: EmbeddingStatus | null;
  disks?: DiskUsage[] | null;
  shortRefHealth?: MemoryShortRefHealth | null;
  directConnectivity?: DirectConnectivityRuntimeStatus | null;
}

type DiscussionSummary = P2pProgressDiscussion & {
  currentSpeaker?: string;
  filePath?: string;
  fileId?: string;
};

interface CollapsedSubSessionButtonProps {
  sub: SubSession;
  accentColor: string;
  sequenceNumber?: number;
  isOpen: boolean;
  isFocused: boolean;
  idleFlashToken: number;
  usage?: { inputTokens: number; cacheTokens: number; contextWindow: number; contextWindowSource?: UsageContextWindowSource; model?: string };
  detectedModel?: string;
  orientation?: 'horizontal' | 'vertical';
  extraClass?: string;
  sharedState?: SharedStateSummary | null;
  inP2p: boolean;
  draggable?: boolean;
  onEntryPointerDown: (id: string, event: JSX.TargetedPointerEvent<HTMLButtonElement>) => void;
  onEntryTouchStart: (id: string) => void;
  onEntryClick: (id: string, event: JSX.TargetedMouseEvent<HTMLButtonElement>) => void;
  onEntryDoubleClick: (id: string, event: JSX.TargetedMouseEvent<HTMLButtonElement>) => void;
  onEntryDragStart: (id: string, event: JSX.TargetedDragEvent<HTMLButtonElement>) => void;
  onEntryDragOver: (id: string, event: JSX.TargetedDragEvent<HTMLButtonElement>) => void;
  onEntryDragEnd: (id: string, event: JSX.TargetedDragEvent<HTMLButtonElement>) => void;
  onContextMenu: (id: string, event: JSX.TargetedMouseEvent<HTMLElement>) => void;
  pinned: boolean;
  pinExcludesPairs?: boolean;
  t: (key: string, vars?: Record<string, unknown>) => string;
}

interface Props {
  subSessions: SubSession[];
  openIds: Set<string>;
  maximizedIds?: ReadonlySet<string>;
  desktopLayoutCapable?: boolean;
  desktopLayout?: SubSessionDesktopLayout;
  onDesktopLayoutChange?: (layout: SubSessionDesktopLayout) => void;
  desktopDockSide?: SubSessionDesktopDockSide;
  onDesktopDockSideChange?: (side: SubSessionDesktopDockSide) => void;
  verticalRailHost?: HTMLElement | null;
  teamDiscussionLayout?: TeamDiscussionLayout;
  onTeamDiscussionLayoutChange?: (layout: TeamDiscussionLayout) => void;
  teamDiscussionRailHost?: HTMLElement | null;
  idleFlashTokens?: Map<string, number>;
  sharedSubSessionStates?: ReadonlyMap<string, SharedStateSummary>;
  onOpen: (id: string) => void;
  onFocus?: (id: string) => void;
  onClose: (id: string) => void;
  onCloseAllOpen?: () => void;
  onRestoreQuickClosed?: (ids: string[]) => void;
  onOpenMaximized?: (id: string) => void;
  onMaximize?: (id: string) => void;
  onRestore?: (id: string) => void;
  onRestoreThenClose?: (id: string) => void;
  onRestart: (id: string) => void;
  onRenameSubSession?: (id: string, label: string | null) => void;
  pinnedSubSessionIds?: ReadonlySet<string>;
  pinnedSubSessionIdsCanonical?: boolean;
  pinExcludesPairs?: boolean;
  onToggleSubSessionPin?: (id: string) => void;
  onNew?: () => void;
  onViewDiscussions?: () => void;
  onViewDiscussion?: (fileId: string) => void;
  onViewRepo?: () => void;
  onViewCron?: () => void;
  /** Number of cron jobs inside Cron Manager for the active scope (rendered as a corner badge on ⏰). */
  cronJobCount?: number;

  discussions?: DiscussionSummary[];
  nonDevActiveDiscussions?: DiscussionSummary[];
  nonDevStoppingDiscussionIds?: ReadonlySet<string>;
  nonDevFailedStopDiscussionIds?: ReadonlySet<string>;
  /**
   * Total number of in-progress P2P discussions across the whole
   * daemon (NOT scoped to the active session). The scoped
   * `discussions` array shows only those relevant to the current
   * session view; this number is rendered as a badge on the
   * "View Discussions" (👥) button so the user can see at a glance
   * that more runs exist elsewhere even when this session has none.
   */
  totalRunningDiscussions?: number;
  onStopDiscussion?: (id: string) => void;
  ws: WsClient | null;
  connected: boolean;
  onDiff: (sessionName: string, apply: (d: TerminalDiff) => void) => void | (() => void);
  onHistory: (sessionName: string, apply: (c: string) => void) => void;
  serverId?: string;
  externalRelayOrigin?: string | null;
  /** Main-session identity used to isolate the temporary quick-collapse stash. */
  quickClosePersistenceScope?: string;
  /** Per-sub-session usage data (ctx tokens, model) collected from timeline events. */
  subUsages?: Map<string, { inputTokens: number; cacheTokens: number; contextWindow: number; contextWindowSource?: UsageContextWindowSource; model?: string }>;
  /** Last model detected from timeline/terminal events, keyed by sessionName. */
  detectedModels?: Map<string, string>;
  /** ID of the currently focused (topmost) sub-session window. */
  focusedSubId?: string | null;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  onVisualOrderChange?: (ids: string[]) => void;
  /** Quick data for compact SessionControls in cards. */
  quickData?: import('./QuickInputPanel.js').UseQuickDataResult;
  /** All sessions — for @ picker. */
  sessions?: import('../types.js').SessionInfo[];
  /** All sub-sessions slim — for @ picker. */
  allSubSessions?: Array<{ sessionName: string; type: string; label?: string | null; state: string; parentSession?: string | null }>;
  /** Set of sub-session labels participating in active P2P discussions. */
  p2pSessionLabels?: Set<string>;
  onSubTransportConfigSaved?: (subId: string, transportConfig: Record<string, unknown> | null) => void;
  /** Daemon connection badge state rendered inside the mobile bottom footer strip. */
  daemonBadgeState?: 'online' | 'connecting' | 'offline';
  onSuccessToast?: (message: string) => void;
  onErrorToast?: (message: string) => void;
}

type Layout = 'single' | 'double';

interface CardSize { w: number; h: number }

const DEFAULT_SIZE: CardSize = { w: 350, h: 250 };
export const SUBSESSION_BAR_COLLAPSED_STORAGE_KEY = 'rcc_subcard_collapsed';
export const SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY = 'rcc_subcard_collapsed_default_v2';
export const MOBILE_SUBSESSION_BUTTONS_COLLAPSED_STORAGE_KEY = 'rcc_mobile_subbuttons_collapsed';
export const SUBSESSION_QUICK_CLOSED_STORAGE_KEY_PREFIX = 'rcc_subcard_quick_closed_v1:';
const P2P_MOBILE_COMPACT_STORAGE_KEY = 'rcc_subcard_p2p_hidden';
const P2P_DESKTOP_COMPACT_STORAGE_KEY = 'rcc_subcard_p2p_desktop_compact';
const EXPANDED_PREVIEW_INITIAL_COUNT = 8;
const EXPANDED_PREVIEW_BATCH_SIZE = 4;
const EXPANDED_PREVIEW_BATCH_DELAY_MS = 32;
const COMPACT_REORDER_HOLD_MS = 400;
const SUBSESSION_TOUCH_TAP_SLOP_PX = 15;
const COMPACT_REORDER_ACTIVE_DRAG_MOVE_PX = 8;

function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    if (v) return JSON.parse(v) as T;
  } catch { /* ignore */ }
  return fallback;
}

function save(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}

export function subSessionQuickClosedStorageKey(
  serverId: string | undefined,
  scope: string | undefined,
): string {
  return `${SUBSESSION_QUICK_CLOSED_STORAGE_KEY_PREFIX}${encodeURIComponent(serverId?.trim() || 'local')}:${encodeURIComponent(scope?.trim() || 'global')}`;
}

function loadQuickClosedIds(key: string): string[] {
  const stored = load<unknown>(key, []);
  if (!Array.isArray(stored)) return [];
  return [...new Set(stored.filter((value): value is string => typeof value === 'string' && value.trim().length > 0))];
}

/** Format a used/total byte pair in a shared GB or TB unit — never smaller
 *  units, so disk sizes always read as e.g. "440/460GB" or "1.2/2.0TB". */
function formatDiskPair(usedBytes: number, totalBytes: number): string {
  const useTb = totalBytes >= 1024 ** 4;
  const div = useTb ? 1024 ** 4 : 1024 ** 3;
  const unit = useTb ? 'TB' : 'GB';
  const fmt = (b: number) => {
    const v = b / div;
    return v >= 100 ? v.toFixed(0) : v.toFixed(1);
  };
  return `${fmt(usedBytes)}/${fmt(totalBytes)}${unit}`;
}

function shortMountLabel(mount: string): string {
  if (mount === '/') return '/';
  const seg = mount.replace(/[\\/]+$/, '').split(/[/\\]/).filter(Boolean).pop();
  return seg || mount;
}

function diskUsageColor(usedPercent: number): string | undefined {
  return usedPercent >= 90 ? 'var(--light-danger, #f87171)' : usedPercent >= 75 ? 'var(--light-warn, #fbbf24)' : undefined;
}

/**
 * Desktop-only disk-capacity readout for the daemon stats strip. Shows up to two
 * partitions inline; with more than two, only the fullest shows inline (plus a
 * "+N" hint) and every partition is listed in the hover tooltip. Mobile clients
 * receive no disk data, so this renders nothing there.
 */
/**
 * Memory handles stopped persisting. The daemon can only report this over the
 * socket — its counter is process-local and its log shares the disk that is
 * usually what failed — so this marker is the one place an operator sees it.
 */
function renderShortRefAlert(health: MemoryShortRefHealth | null | undefined, t: (k: string, v?: Record<string, unknown>) => string): JSX.Element | null {
  if (!health) return null;
  const when = new Date(health.lastFailureAt).toLocaleString();
  return (
    <span
      class="daemon-stat-shortref-alert"
      style={{ color: 'var(--light-danger, #f87171)' }}
      title={t('memory.short_ref_failure_detail', { stage: health.stage, failures: health.failures, when, error: health.lastError })}
    >
      <span style={{ fontSize: '0.65em', verticalAlign: 'middle' }}>⚠️</span>
      {t('memory.short_ref_failure_short')}
    </span>
  );
}

function renderDiskStats(disks: DiskUsage[] | null | undefined): JSX.Element | null {
  if (!disks || disks.length === 0) return null;
  const tooltip = disks
    .map((d) => `${shortMountLabel(d.mount)}  ${formatDiskPair(d.usedBytes, d.totalBytes)} (${d.usedPercent}%)`)
    .join('\n');
  const inline = disks.length <= 2 ? disks : disks.slice(0, 1);
  return (
    <span class="daemon-stat-disk" title={tooltip}>
      {inline.map((d, i) => (
        <span style={{ color: diskUsageColor(d.usedPercent) }}>
          {i > 0 ? ' ' : ''}
          <span style={{ fontSize: '0.65em', verticalAlign: 'middle' }}>💾</span>
          {formatDiskPair(d.usedBytes, d.totalBytes)}
        </span>
      ))}
      {disks.length > 2 && <span style={{ opacity: 0.7 }}>+{disks.length - 1}</span>}
    </span>
  );
}

function formatLocalDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function renderTechClockDigits(text: string, keyPrefix: string): JSX.Element {
  return (
    <>
      {Array.from(text).map((char, index) => (
        <span
          key={`${keyPrefix}-${index}-${char}`}
          class={/\d/.test(char) ? 'daemon-local-clock-digit' : 'daemon-local-clock-separator'}
        >
          {char}
        </span>
      ))}
    </>
  );
}

function renderTechClock(text: string): JSX.Element {
  const [dateText, timeText] = text.includes(' ') ? text.split(' ', 2) : ['', text];
  if (!dateText) {
    return <span class="daemon-local-clock-time">{renderTechClockDigits(timeText, 'time')}</span>;
  }
  return (
    <>
      <span class="daemon-local-clock-date">{renderTechClockDigits(dateText, 'date')}</span>
      <span class="daemon-local-clock-space" aria-hidden="true"> </span>
      <span class="daemon-local-clock-time">{renderTechClockDigits(timeText, 'time')}</span>
    </>
  );
}

/** Isolated 1s clock leaf so ticking seconds never re-render the full SubSessionBar tree. */
const DaemonLocalClock = memo(function DaemonLocalClock({
  className,
  testId,
}: {
  className?: string;
  testId?: string;
}) {
  const now = useNowTicker(true);
  const text = useMemo(() => formatLocalDateTime(now), [now]);
  const isNativeIos = typeof document !== 'undefined'
    && document.documentElement?.getAttribute('data-native-platform') === 'ios';
  const [dateText, timeText] = text.includes(' ') ? text.split(' ', 2) : ['', text];
  return (
    <span class={className ? `daemon-local-clock ${className}` : 'daemon-local-clock'} data-testid={testId}>
      {isNativeIos ? (
        dateText ? (
          <>
            <span class="daemon-local-clock-date">{dateText}</span>
            <span class="daemon-local-clock-space" aria-hidden="true"> </span>
            <span class="daemon-local-clock-time">{timeText}</span>
          </>
        ) : (
          <span class="daemon-local-clock-time">{timeText}</span>
        )
      ) : (
        renderTechClock(text)
      )}
    </span>
  );
});

export function selectPrioritizedExpandedSessions(
  orderedSessions: SubSession[],
  openIds: Set<string>,
  focusedSubId: string | null | undefined,
  maxExpandedCards = SUBSESSION_BAR_MAX_EXPANDED_CARDS,
): { cardSessions: SubSession[]; overflowSessions: SubSession[] } {
  if (orderedSessions.length <= maxExpandedCards) {
    return { cardSessions: orderedSessions, overflowSessions: [] };
  }
  const selectedIds = new Set<string>();
  const addTier = (predicate: (sub: SubSession) => boolean, enforceCap: boolean) => {
    for (const sub of orderedSessions) {
      if (enforceCap && selectedIds.size >= maxExpandedCards) break;
      if (selectedIds.has(sub.id)) continue;
      if (predicate(sub)) selectedIds.add(sub.id);
    }
  };
  // Focused or currently open floating cards always remain hydrated.
  addTier((sub) => focusedSubId === sub.id || openIds.has(sub.id), false);
  // Active/running/queued sessions take precedence over idle historical sessions.
  addTier((sub) => isVisuallyBusy(sub.state, false) || sub.state === 'error', true);
  // Fill remaining expanded slots in bar visual order.
  addTier(() => true, true);

  const cardSessions: SubSession[] = [];
  const overflowSessions: SubSession[] = [];
  for (const sub of orderedSessions) {
    if (selectedIds.has(sub.id)) cardSessions.push(sub);
    else overflowSessions.push(sub);
  }
  return { cardSessions, overflowSessions };
}

function CollapsedSubSessionButtonImpl({ sub, accentColor, sequenceNumber, isOpen, isFocused, idleFlashToken, usage, sharedState, inP2p, draggable, onEntryPointerDown, onEntryTouchStart, onEntryClick, onEntryDoubleClick, onEntryDragStart, onEntryDragOver, onEntryDragEnd, onContextMenu, pinned, pinExcludesPairs = false, t, detectedModel, orientation = 'horizontal', extraClass }: CollapsedSubSessionButtonProps) {
  const activeIdleFlashToken = useIdleFlashPlayback(idleFlashToken);
  const agentTag = sub.type === 'shell' ? (sub.shellBin?.split(/[/\\]/).pop() ?? 'shell') : sub.type;
  const label = sub.label ? `${formatLabel(sub.label)} · ${agentTag}` : agentTag;
  const abbr = getAgentBadgeLabel(sub.type);
  const effectiveModel = resolveQuickAgentDelegationModel(sub, detectedModel, usage?.model);
  const { label: model, title: modelTitle } = subSessionModelPresentation(effectiveModel, usage?.model);
  const compactModel = compactSubSessionModelLabel(model);
  let ctxPct = 0;
  if (usage) {
    const ctx = resolveContextWindow(
      usage.contextWindow,
      effectiveModel,
      1_000_000,
      { preferExplicit: isAuthoritativeUsageContextWindowSource(usage.contextWindowSource) },
    );
    ctxPct = Math.min(100, (usage.inputTokens + usage.cacheTokens) / ctx * 100);
  }

  const p2pTagLabel = inP2p ? t('session.p2p_tag') : '';
  const pinnedText = pinExcludesPairs
    ? t('session.pinned_excludes_pairs', { defaultValue: 'Pinned (excluded from Task Pairs)' })
    : t('session.pinned', { defaultValue: 'Pinned' });
  const pinnedLabel = pinned ? pinnedText : '';
  const buttonTitle = label
    + (modelTitle ? ` · ${modelTitle}` : '')
    + (ctxPct > 0 ? ` · ctx ${ctxPct.toFixed(0)}%` : '')
    + (p2pTagLabel ? ` · ${p2pTagLabel}` : '')
    + (pinnedLabel ? ` · ${pinnedLabel}` : '');

  return (
    <button
      key={sub.id}
      data-sub-id={sub.id}
      class={`subsession-card${sub.incognito ? ' incognito' : ''}${orientation === 'vertical' ? ' subsession-card-rail' : ''}${isOpen ? ' open' : ''}${isFocused ? ' focused' : ''}${typeof sequenceNumber === 'number' && sequenceNumber > 0 ? ' has-seq' : ''} mobile${isVisuallyBusy(sub.state, false) ? ' subcard-running-pulse' : ''}${extraClass ? ` ${extraClass}` : ''}`}
      draggable={draggable}
      onPointerDown={(event) => onEntryPointerDown(sub.id, event)}
      onTouchStart={() => onEntryTouchStart(sub.id)}
      onClick={(event) => onEntryClick(sub.id, event)}
      onDblClick={(event) => onEntryDoubleClick(sub.id, event)}
      onDragStart={(event) => onEntryDragStart(sub.id, event)}
      onDragOver={(event) => onEntryDragOver(sub.id, event)}
      onDragEnd={(event) => onEntryDragEnd(sub.id, event)}
      onContextMenu={(event) => onContextMenu(sub.id, event)}
      title={buttonTitle}
      aria-label={inP2p ? buttonTitle : undefined}
      style={{ '--subsession-accent-color': accentColor } as JSX.CSSProperties}
    >
      {activeIdleFlashToken ? <IdleFlashLayer key={`subbutton-idle-${activeIdleFlashToken}`} variant="frame" /> : null}
      {typeof sequenceNumber === 'number' && sequenceNumber > 0 && (
        <sup class="subsession-card-seq" data-testid={`subsession-seq-${sub.id}`}>
          {sequenceNumber}
        </sup>
      )}
      <span class="subsession-card-icon">{abbr}</span>
      <span class="subsession-card-label">{sub.label ? formatLabel(sub.label).slice(0, 12) : agentTag.slice(0, 6)}</span>
      {inP2p && (
        <sub class="subsession-card-team" data-testid={`subsession-team-${sub.id}`} aria-hidden="true">
          T
        </sub>
      )}
      <SharedStateIndicator state={sharedState} iconOnly />
      {compactModel && <span class="subsession-card-model" title={modelTitle}>{compactModel}</span>}
      {(sub.ccPresetId || isVisuallyBusy(sub.state, false) || sub.state === 'starting' || sub.state === 'error') && (
        <span class="subsession-card-marks">
          {sub.ccPresetId && <span class="subsession-card-custom-api" title={`Custom API: ${sub.ccPresetId}`}>◉</span>}
          {/* tsk_5zv: a static running mark so the running state never depends on the
              bottom marquee alone - it survives prefers-reduced-motion and reads at a
              glance next to idle/starting. */}
          {isVisuallyBusy(sub.state, false) && <span class="subcard-running" aria-hidden="true">●</span>}
          {sub.state === 'starting' && <span class="subsession-card-badge">…</span>}
          {sub.state === 'error' && (
            <span class="subsession-card-badge" aria-label={t('session.state_error')} title={t('session.state_error')}>⚠️</span>
          )}
        </span>
      )}
      {pinned && (
        <span
          class="subsession-card-pin"
          aria-label={pinnedText}
          title={pinnedText}
        >
          📌
        </span>
      )}
      {ctxPct > 0 && (
        <span class="subsession-card-ctx" style={{ width: '100%' }}>
          <span class="subsession-card-ctx-fill" style={{ width: `${ctxPct}%` }} />
        </span>
      )}
    </button>
  );
}

function sameCollapsedSub(a: SubSession, b: SubSession): boolean {
  return a.sessionName === b.sessionName
    && a.id === b.id
    && a.type === b.type
    && a.state === b.state
    && a.label === b.label
    && a.runtimeType === b.runtimeType
    && a.activeModel === b.activeModel
    && a.requestedModel === b.requestedModel
    && a.modelDisplay === b.modelDisplay
    && !!a.incognito === !!b.incognito;
}

const CollapsedSubSessionButton = memo(CollapsedSubSessionButtonImpl, (prev, next) => (
  sameCollapsedSub(prev.sub, next.sub)
  && prev.accentColor === next.accentColor
  && prev.sequenceNumber === next.sequenceNumber
  && prev.isOpen === next.isOpen
  && prev.isFocused === next.isFocused
  && prev.idleFlashToken === next.idleFlashToken
  && prev.usage?.inputTokens === next.usage?.inputTokens
  && prev.usage?.cacheTokens === next.usage?.cacheTokens
  && prev.usage?.contextWindow === next.usage?.contextWindow
  && prev.usage?.model === next.usage?.model
  && prev.sharedState === next.sharedState
  && prev.inP2p === next.inP2p
  && prev.draggable === next.draggable
  && prev.onEntryPointerDown === next.onEntryPointerDown
  && prev.onEntryTouchStart === next.onEntryTouchStart
  && prev.onEntryClick === next.onEntryClick
  && prev.onEntryDoubleClick === next.onEntryDoubleClick
  && prev.onEntryDragStart === next.onEntryDragStart
  && prev.onEntryDragOver === next.onEntryDragOver
  && prev.onEntryDragEnd === next.onEntryDragEnd
  && prev.onContextMenu === next.onContextMenu
  && prev.pinned === next.pinned
  && prev.pinExcludesPairs === next.pinExcludesPairs
  && prev.t === next.t
  && prev.detectedModel === next.detectedModel
  && prev.orientation === next.orientation
  && prev.extraClass === next.extraClass
));

function ExpandedSubSessionPlaceholder({ sub, accentColor, sequenceNumber, cardSize, sharedState, inP2p, pinned = false, pinExcludesPairs = false, t }: { sub: SubSession; accentColor: string; sequenceNumber?: number; cardSize: CardSize; sharedState?: SharedStateSummary | null; inP2p: boolean; pinned?: boolean; pinExcludesPairs?: boolean; t: (key: string, vars?: Record<string, unknown>) => string }) {
  const agentTag = sub.type === 'shell' ? (sub.shellBin?.split(/[/\\]/).pop() ?? 'shell') : sub.type;
  const label = sub.label ? `${formatLabel(sub.label)} · ${agentTag}` : agentTag;
  const abbr = getAgentBadgeLabel(sub.type);
  const pinnedText = pinExcludesPairs
    ? t('session.pinned_excludes_pairs', { defaultValue: 'Pinned (excluded from Task Pairs)' })
    : t('session.pinned', { defaultValue: 'Pinned' });
  return (
    <div
      class={`subcard subcard-preview-placeholder${sub.incognito ? ' incognito' : ''}${isVisuallyBusy(sub.state, false) ? ' subcard-running-pulse' : ''}`}
      style={{
        width: cardSize.w,
        height: cardSize.h,
        minWidth: cardSize.w,
        position: 'relative',
        '--subsession-accent-color': accentColor,
        '--subcard-h': `${cardSize.h}px`,
      } as JSX.CSSProperties}
    >
      <div class={`subcard-header${typeof sequenceNumber === 'number' && sequenceNumber > 0 ? ' has-seq' : ''}`}>
        {typeof sequenceNumber === 'number' && sequenceNumber > 0 && (
          <sup class="subcard-seq" data-testid={`subsession-seq-${sub.id}`}>
            {sequenceNumber}
          </sup>
        )}
        <span class="subcard-icon">{abbr}</span>
        {pinned && <span class="subcard-pin" aria-label={pinnedText} title={pinnedText}>📌</span>}
        <span class="subcard-label">{label}</span>
        {inP2p && <span class="p2p-tag">{t('session.p2p_tag')}</span>}
        <SharedStateIndicator state={sharedState} iconOnly />
      </div>
    </div>
  );
}

let daemonStatsModalRenderProbe: (() => void) | null = null;
/** Test-only hook for asserting DaemonStatsModal does not re-render on 1Hz clock ticks. */
export function __setDaemonStatsModalRenderProbeForTests(probe: (() => void) | null): void {
  daemonStatsModalRenderProbe = probe;
}

const DaemonModalLocalClock = memo(function DaemonModalLocalClock() {
  const localClockNow = useNowTicker(true);
  const localClockText = useMemo(() => formatLocalDateTime(localClockNow), [localClockNow]);
  return <span class="daemon-details-clock">{localClockText}</span>;
});

function DaemonStatsModal({
  stats,
  ws,
  serverId,
  onClose,
  t,
}: {
  stats: DaemonStats;
  ws: WsClient | null;
  serverId?: string;
  onClose: () => void;
  t: (key: string, vars?: Record<string, unknown>) => string;
}) {
  daemonStatsModalRenderProbe?.();
  const PROBE_VIEW_STATE = {
    IDLE: 'idle',
    PROBING: 'probing',
    SUCCESS: 'success',
    FAILED: 'failed',
  } as const;
  const [probeState, setProbeState] = useState<typeof PROBE_VIEW_STATE[keyof typeof PROBE_VIEW_STATE]>(PROBE_VIEW_STATE.IDLE);
  const [probeResult, setProbeResult] = useState<DirectConnectivityProbeResult | null>(null);
  const [probeDiagnostics, setProbeDiagnostics] = useState<DirectConnectivityProbeDiagnostics | null>(null);
  const [probeErrorKey, setProbeErrorKey] = useState<string | null>(null);
  const autoProbeStarted = useRef(false);
  const embeddingKey = stats.embedding?.state
    ? `embedding.status_${stats.embedding.state}`
    : 'embedding.status_unknown';
  const shortRefHealth = stats.shortRefHealth;
  const capabilityReady = Boolean(ws?.getDaemonCapabilitySnapshot?.()?.capabilities.includes(DIRECT_FILE_TRANSFER_LEASE_CAPABILITY));
  const runtimeUnavailable = stats.directConnectivity?.state === DIRECT_CONNECTIVITY_RUNTIME_STATE.RUNTIME_UNAVAILABLE;

  const runProbe = useCallback(async () => {
    if (!ws || runtimeUnavailable || !capabilityReady) return;
    setProbeState(PROBE_VIEW_STATE.PROBING);
    setProbeResult(null);
    setProbeDiagnostics({
      stage: DIRECT_CONNECTIVITY_PROBE_STAGE.AUTHORIZING,
      browserCandidateTypes: [],
      daemonCandidateTypes: [],
    });
    setProbeErrorKey(null);
    try {
      const result = await probeDirectConnectivity(ws, setProbeDiagnostics, serverId);
      setProbeResult(result);
      setProbeDiagnostics((current) => ({
        stage: DIRECT_CONNECTIVITY_PROBE_STAGE.COMPLETE,
        browserCandidateTypes: current?.browserCandidateTypes ?? [],
        daemonCandidateTypes: current?.daemonCandidateTypes ?? [],
      }));
      setProbeState(PROBE_VIEW_STATE.SUCCESS);
    } catch (error) {
      const code = error instanceof DirectFileTransferFailure ? error.code : DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED;
      const key = code === DIRECT_FILE_TRANSFER_ERROR.NEGOTIATION_TIMEOUT
        ? 'subsessionBar.daemon_details_direct_timeout'
        : code === DIRECT_FILE_TRANSFER_ERROR.DAEMON_OFFLINE
          ? 'subsessionBar.daemon_details_direct_signaling_failed'
          : code === DIRECT_FILE_TRANSFER_ERROR.CAPABILITY_UNAVAILABLE
            ? 'subsessionBar.daemon_details_direct_runtime_unavailable'
            : 'subsessionBar.daemon_details_direct_ice_failed';
      setProbeErrorKey(key);
      setProbeState(PROBE_VIEW_STATE.FAILED);
    }
  }, [capabilityReady, runtimeUnavailable, serverId, ws]);

  useEffect(() => {
    if (autoProbeStarted.current || !capabilityReady || runtimeUnavailable) return;
    autoProbeStarted.current = true;
    void runProbe();
  }, [capabilityReady, runProbe, runtimeUnavailable]);

  const routeKey = probeResult?.route === DIRECT_CONNECTIVITY_ROUTE.LAN_DIRECT
    ? 'subsessionBar.daemon_details_direct_lan'
    : probeResult?.route === DIRECT_CONNECTIVITY_ROUTE.RELAY
      ? 'subsessionBar.daemon_details_direct_relay'
      : 'subsessionBar.daemon_details_direct_ip';
  const probeStageKeys: Record<DirectConnectivityProbeStage, string> = {
    [DIRECT_CONNECTIVITY_PROBE_STAGE.AUTHORIZING]: 'subsessionBar.daemon_details_direct_stage_authorizing',
    [DIRECT_CONNECTIVITY_PROBE_STAGE.CREATING_OFFER]: 'subsessionBar.daemon_details_direct_stage_offer',
    [DIRECT_CONNECTIVITY_PROBE_STAGE.EXCHANGING_CANDIDATES]: 'subsessionBar.daemon_details_direct_stage_candidates',
    [DIRECT_CONNECTIVITY_PROBE_STAGE.CHECKING]: 'subsessionBar.daemon_details_direct_stage_checking',
    [DIRECT_CONNECTIVITY_PROBE_STAGE.DATA_CHANNEL_OPEN]: 'subsessionBar.daemon_details_direct_stage_channel',
    [DIRECT_CONNECTIVITY_PROBE_STAGE.VERIFYING]: 'subsessionBar.daemon_details_direct_stage_verifying',
    [DIRECT_CONNECTIVITY_PROBE_STAGE.COMPLETE]: 'subsessionBar.daemon_details_direct_stage_complete',
  };
  const endpointKindKeys: Record<DirectConnectivityEndpointKind, string> = {
    [DIRECT_CONNECTIVITY_ENDPOINT_KIND.PRIVATE_ROUTED]: 'subsessionBar.daemon_details_direct_endpoint_private',
    [DIRECT_CONNECTIVITY_ENDPOINT_KIND.PUBLIC_DIRECT]: 'subsessionBar.daemon_details_direct_endpoint_public',
    [DIRECT_CONNECTIVITY_ENDPOINT_KIND.NAT_MAPPED]: 'subsessionBar.daemon_details_direct_endpoint_nat',
    [DIRECT_CONNECTIVITY_ENDPOINT_KIND.PEER_REFLEXIVE]: 'subsessionBar.daemon_details_direct_endpoint_prflx',
    [DIRECT_CONNECTIVITY_ENDPOINT_KIND.TURN_RELAY]: 'subsessionBar.daemon_details_direct_endpoint_relay',
    [DIRECT_CONNECTIVITY_ENDPOINT_KIND.HOST_CANDIDATE]: 'subsessionBar.daemon_details_direct_endpoint_host',
    [DIRECT_CONNECTIVITY_ENDPOINT_KIND.UNKNOWN]: 'subsessionBar.daemon_details_direct_endpoint_unknown',
  };
  const resolveEndpointKind = (
    candidate: DirectConnectivityCandidateInfo | null,
    candidateTypes: readonly DirectConnectivityCandidateType[],
  ): DirectConnectivityEndpointKind => candidate
      ? inferDirectConnectivityEndpointKind(candidate)
      : inferDirectConnectivityEndpointKindFromTypes(candidateTypes);
  const formatEndpointSummary = (
    candidate: DirectConnectivityCandidateInfo | null,
    candidateTypes: readonly DirectConnectivityCandidateType[],
  ) => candidate || candidateTypes.length > 0
    ? t(endpointKindKeys[resolveEndpointKind(candidate, candidateTypes)])
    : t('subsessionBar.daemon_details_direct_no_candidates');
  const formatEndpointTechnicalDetail = (
    candidate: DirectConnectivityCandidateInfo | null,
    candidateTypes: readonly DirectConnectivityCandidateType[],
  ) => candidate
      ? `${candidate.type.toUpperCase()} · ${candidate.address.includes(':') ? `[${candidate.address}]` : candidate.address}:${candidate.port}`
      : candidateTypes.length > 0
        ? candidateTypes.map((type) => type.toUpperCase()).join(' / ')
        : t('subsessionBar.daemon_details_direct_no_candidates');
  const browserCandidateTypes = probeDiagnostics?.browserCandidateTypes ?? [];
  const daemonCandidateTypes = probeDiagnostics?.daemonCandidateTypes ?? [];
  const probeStages = Object.values(DIRECT_CONNECTIVITY_PROBE_STAGE);
  const probeStep = probeDiagnostics ? probeStages.indexOf(probeDiagnostics.stage) + 1 : 0;

  return (
    <div
      class="daemon-details-backdrop"
      data-testid="daemon-details-backdrop"
      onClick={onClose}
    >
      <section
        class="daemon-details-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="daemon-details-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div class="daemon-details-scanline" aria-hidden="true" />
        <header class="daemon-details-header">
          <div>
            <div class="daemon-details-kicker">{t('subsessionBar.daemon_details_kicker')}</div>
            <h2 id="daemon-details-title">{t('subsessionBar.daemon_details_title')}</h2>
          </div>
          <button
            type="button"
            class="daemon-details-close"
            onClick={onClose}
            aria-label={t('subsessionBar.daemon_details_close')}
          >
            ×
          </button>
        </header>

        <div class="daemon-details-version">
          <span>{t('subsessionBar.daemon_details_version')}</span>
          <code>{stats.daemonVersion ? `v${stats.daemonVersion}` : '—'}</code>
        </div>

        <div class="daemon-details-grid">
          <div class="daemon-details-card daemon-details-card-cpu">
            <span>{t('subsessionBar.daemon_details_cpu')}</span>
            <strong>{formatCpuPercent(stats.cpu)}</strong>
          </div>
          <div class="daemon-details-card daemon-details-card-memory">
            <span>{t('subsessionBar.daemon_details_memory')}</span>
            <strong>{formatMemoryPair(stats.memUsed, stats.memTotal)}</strong>
          </div>
          <div class="daemon-details-card daemon-details-card-load">
            <span>{t('subsessionBar.daemon_details_load')}</span>
            <strong>{formatLoadTriple(stats.load1, stats.load5, stats.load15)}</strong>
          </div>
          <div class="daemon-details-card daemon-details-card-uptime">
            <span>{t('subsessionBar.daemon_details_uptime')}</span>
            <strong>{formatUptime(stats.uptime)}</strong>
          </div>
        </div>

        <div class="daemon-details-section">
          <div class="daemon-details-section-label">{t('subsessionBar.daemon_details_disks')}</div>
          {stats.disks && stats.disks.length > 0 ? (
            <div class="daemon-details-disks">
              {stats.disks.map((disk) => (
                <div class="daemon-details-disk" key={disk.mount}>
                  <div>
                    <strong>{shortMountLabel(disk.mount)}</strong>
                    <span>{formatDiskPair(disk.usedBytes, disk.totalBytes)}</span>
                  </div>
                  <div class="daemon-details-disk-track" aria-hidden="true">
                    <span
                      style={{
                        width: `${Math.max(0, Math.min(100, disk.usedPercent))}%`,
                        background: diskUsageColor(disk.usedPercent),
                      }}
                    />
                  </div>
                  <b style={{ color: diskUsageColor(disk.usedPercent) }}>{disk.usedPercent}%</b>
                </div>
              ))}
            </div>
          ) : (
            <div class="daemon-details-empty">{t('subsessionBar.daemon_details_no_data')}</div>
          )}
        </div>

        <div class="daemon-details-health">
          <div class="daemon-details-health-row daemon-details-direct-row">
            <span>{t('subsessionBar.daemon_details_direct_connectivity')}</span>
            <span class="daemon-details-direct-block">
              <span class="daemon-details-direct-result">
                {runtimeUnavailable || !capabilityReady ? (
                  <span class="is-danger">{t('subsessionBar.daemon_details_direct_runtime_unavailable')}</span>
                ) : probeState === PROBE_VIEW_STATE.PROBING ? (
                  <span class="is-probing">{t('subsessionBar.daemon_details_direct_probing')}</span>
                ) : probeState === PROBE_VIEW_STATE.SUCCESS && probeResult ? (
                  <span class={probeResult.route === DIRECT_CONNECTIVITY_ROUTE.RELAY ? 'is-warning' : 'is-direct'}>
                    {t(routeKey)} · {probeResult.rttMs.toFixed(1)} ms
                    <small title={`${probeResult.remoteCandidate.address}:${probeResult.remoteCandidate.port}`}>
                      {probeResult.localCandidate.type}/{probeResult.remoteCandidate.type} · {probeResult.localCandidate.transportType.toUpperCase()}
                    </small>
                  </span>
                ) : probeState === PROBE_VIEW_STATE.FAILED && probeErrorKey ? (
                  <span class="is-danger">{t(probeErrorKey)}</span>
                ) : (
                  <span>{t('subsessionBar.daemon_details_direct_not_tested')}</span>
                )}
                <button
                  type="button"
                  class="daemon-details-direct-refresh"
                  onClick={() => { void runProbe(); }}
                  disabled={!capabilityReady || runtimeUnavailable || probeState === PROBE_VIEW_STATE.PROBING}
                  aria-label={t('subsessionBar.daemon_details_direct_refresh')}
                  title={t('subsessionBar.daemon_details_direct_refresh')}
                >
                  ↻
                </button>
              </span>
              {probeDiagnostics && !runtimeUnavailable && capabilityReady && (
                <span class="daemon-details-direct-diagnostics" data-testid="direct-connectivity-diagnostics">
                  <span>
                    <b>{t('subsessionBar.daemon_details_direct_current_step')}</b>
                    <em><strong>{probeStep}/{probeStages.length}</strong> · {t(probeStageKeys[probeDiagnostics.stage])}</em>
                  </span>
                  <span>
                    <b>{t('subsessionBar.daemon_details_direct_browser_nat')}</b>
                    <em>{formatEndpointSummary(probeResult?.remoteCandidate ?? null, browserCandidateTypes)}</em>
                  </span>
                  <span>
                    <b>{t('subsessionBar.daemon_details_direct_daemon_nat')}</b>
                    <em>{formatEndpointSummary(probeResult?.localCandidate ?? null, daemonCandidateTypes)}</em>
                  </span>
                  <details>
                    <summary>{t('subsessionBar.daemon_details_direct_technical_details')}</summary>
                    <span>
                      <b>{t('subsessionBar.daemon_details_direct_browser_nat')}</b>
                      <code>{formatEndpointTechnicalDetail(probeResult?.remoteCandidate ?? null, browserCandidateTypes)}</code>
                    </span>
                    <span>
                      <b>{t('subsessionBar.daemon_details_direct_daemon_nat')}</b>
                      <code>{formatEndpointTechnicalDetail(probeResult?.localCandidate ?? null, daemonCandidateTypes)}</code>
                    </span>
                    <small>{t('subsessionBar.daemon_details_direct_nat_note')}</small>
                  </details>
                </span>
              )}
            </span>
          </div>
          <div class="daemon-details-health-row">
            <span>{t('subsessionBar.daemon_details_embedding')}</span>
            <span>
              <EmbeddingStatusIcon status={stats.embedding} />
              {t(embeddingKey)}
              {stats.embedding?.reason ? ` · ${stats.embedding.reason}` : ''}
            </span>
          </div>
          <div class={`daemon-details-health-row${shortRefHealth ? ' is-danger' : ''}`}>
            <span>{t('subsessionBar.daemon_details_memory_handles')}</span>
            <span>
              {shortRefHealth
                ? t('memory.short_ref_failure_detail', {
                  stage: shortRefHealth.stage,
                  failures: shortRefHealth.failures,
                  when: new Date(shortRefHealth.lastFailureAt).toLocaleString(),
                  error: shortRefHealth.lastError,
                })
                : t('subsessionBar.daemon_details_memory_handles_ok')}
            </span>
          </div>
          <div class="daemon-details-health-row">
            <span>{t('subsessionBar.daemon_details_local_time')}</span>
            <DaemonModalLocalClock />
          </div>
        </div>
      </section>
    </div>
  );
}

export function SubSessionBar({ subSessions, openIds, maximizedIds, desktopLayoutCapable = true, desktopLayout: requestedDesktopLayout, onDesktopLayoutChange, desktopDockSide = SUBSESSION_DESKTOP_DOCK_SIDE.LEFT, onDesktopDockSideChange, verticalRailHost, teamDiscussionLayout = TEAM_DISCUSSION_LAYOUT.BOTTOM, onTeamDiscussionLayoutChange, teamDiscussionRailHost, idleFlashTokens, sharedSubSessionStates, onOpen, onFocus, onClose, onCloseAllOpen, onRestoreQuickClosed, onOpenMaximized, onMaximize, onRestore, onRestoreThenClose, onRestart, onRenameSubSession, pinnedSubSessionIds, pinnedSubSessionIdsCanonical = false, pinExcludesPairs = false, onToggleSubSessionPin, onNew, onViewDiscussions, onViewDiscussion, onViewRepo, onViewCron, cronJobCount = 0, discussions = [], nonDevActiveDiscussions, nonDevStoppingDiscussionIds, nonDevFailedStopDiscussionIds, totalRunningDiscussions = 0, onStopDiscussion, ws, connected, onDiff, onHistory, serverId, externalRelayOrigin: externalRelayOriginProp, quickClosePersistenceScope, subUsages, detectedModels, focusedSubId, collapsed: controlledCollapsed, onCollapsedChange, onVisualOrderChange, quickData, sessions, allSubSessions, p2pSessionLabels, onSubTransportConfigSaved, daemonBadgeState, onSuccessToast, onErrorToast }: Props) {
  const { enabled: nonDeveloperMode } = useNonDeveloperMode();
  const activeDiscussions = useMemo(
    () => (nonDevActiveDiscussions ?? discussions).filter(isBarActiveDiscussion),
    [discussions, nonDevActiveDiscussions],
  );
  recordPerfRender('SubSessionBar');
  const { t } = useTranslation();
  const isMobile = !desktopLayoutCapable;
  const isTeamDiscussionRail = !nonDeveloperMode
    && desktopLayoutCapable
    && teamDiscussionLayout === TEAM_DISCUSSION_LAYOUT.RIGHT;
  const [layout, setLayout] = useState<Layout>(() => load('rcc_subcard_layout', 'single'));
  const [internalCollapsed, setInternalCollapsed] = useState(() => load(SUBSESSION_BAR_COLLAPSED_STORAGE_KEY, true));
  const collapsed = controlledCollapsed ?? internalCollapsed;
  const desktopLayout = requestedDesktopLayout ?? loadSubSessionDesktopLayout();
  const isVerticalRail = desktopLayoutCapable && desktopLayout === SUBSESSION_DESKTOP_LAYOUT.VERTICAL;
  // Mobile disables preview card mode completely and persists its button-strip fold state separately.
  const [mobileSubButtonsExpanded, setMobileSubButtonsExpanded] = useState<boolean>(() => (
    nonDeveloperMode ? false : !load(MOBILE_SUBSESSION_BUTTONS_COLLAPSED_STORAGE_KEY, false)
  ));
  const prevNonDevOrMobileRef = useRef({ nonDeveloperMode, isMobile });
  useEffect(() => {
    const prev = prevNonDevOrMobileRef.current;
    if ((nonDeveloperMode && !prev.nonDeveloperMode) || (isMobile && !prev.isMobile && nonDeveloperMode)) {
      setMobileSubButtonsExpanded(false);
    }
    prevNonDevOrMobileRef.current = { nonDeveloperMode, isMobile };
  }, [nonDeveloperMode, isMobile]);
  const toggleMobileSubButtonsExpanded = useCallback(() => {
    setMobileSubButtonsExpanded((prev) => {
      const next = !prev;
      save(MOBILE_SUBSESSION_BUTTONS_COLLAPSED_STORAGE_KEY, !next);
      return next;
    });
  }, []);
  const effectiveCardExpanded = !isMobile && !isVerticalRail && !collapsed;
  const showCollapsedButtons = !isVerticalRail && (isMobile ? mobileSubButtonsExpanded : collapsed);
  const showDesktopExpandedToolbar = !isMobile && !collapsed;
  const showCompactDaemonStats = isMobile || collapsed;
  const [p2pHidden, setP2pHidden] = useState(() => load(P2P_MOBILE_COMPACT_STORAGE_KEY, false));
  const [p2pDesktopCompact, setP2pDesktopCompact] = useState(() => load(P2P_DESKTOP_COMPACT_STORAGE_KEY, false));
  const [showSizePanel, setShowSizePanel] = useState(false);
  const [cardSize, setCardSize] = useState<CardSize>(() => load('rcc_subcard_size', DEFAULT_SIZE));
  const [draftW, setDraftW] = useState(String(cardSize.w));
  const [draftH, setDraftH] = useState(String(cardSize.h));
  const [stats, setStats] = useState<DaemonStats | null>(null);
  const [directFileConnectionStatus, setDirectFileConnectionStatus] = useState<DirectFileConnectionStatus>(DIRECT_FILE_CONNECTION_STATUS.NONE);
  const [showDaemonDetails, setShowDaemonDetails] = useState(false);
  const [subSessionContextMenu, setSubSessionContextMenu] = useState<{
    seq: number;
    id: string;
    rawX: number;
    rawY: number;
    x: number;
    y: number;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const contextMenuSeqRef = useRef(0);
  const [renameTarget, setRenameTarget] = useState<{ id: string; label: string | null } | null>(null);
  const showMobileFooter = isMobile && !!daemonBadgeState;
  const quickClosedStorageKey = useMemo(
    () => subSessionQuickClosedStorageKey(serverId, quickClosePersistenceScope),
    [quickClosePersistenceScope, serverId],
  );
  const [quickClosedState, setQuickClosedState] = useState(() => ({
    storageKey: quickClosedStorageKey,
    ids: loadQuickClosedIds(quickClosedStorageKey),
  }));
  const quickClosedIds = quickClosedState.storageKey === quickClosedStorageKey
    ? quickClosedState.ids
    : loadQuickClosedIds(quickClosedStorageKey);
  const setQuickClosedIds = useCallback((ids: string[]) => {
    const normalized = [...new Set(ids.filter((id) => id.trim().length > 0))];
    save(quickClosedStorageKey, normalized);
    setQuickClosedState({ storageKey: quickClosedStorageKey, ids: normalized });
  }, [quickClosedStorageKey]);
  useEffect(() => {
    setQuickClosedState((current) => current.storageKey === quickClosedStorageKey
      ? current
      : { storageKey: quickClosedStorageKey, ids: loadQuickClosedIds(quickClosedStorageKey) });
  }, [quickClosedStorageKey]);
  // DB sort_order is the authority — subSessions arrive pre-sorted from server.
  // Local dragOrder only tracks in-session drag reorder (synced back to DB via reorderSubSessions).
  const [dragOrder, setDragOrder] = useState<string[] | null>(null);
  const dragIdRef = useRef<string | null>(null);
  const reorderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Touch-drag state for collapsed bar (persists across re-renders)
  const touchDragRef = useRef<{
    id: string | null;
    active: boolean;
    startX: number;
    startY: number;
    moved: boolean;
    lastSwapOverId: string | null;
    initialOrder: string[] | null;
  }>({ id: null, active: false, startX: 0, startY: 0, moved: false, lastSwapOverId: null, initialOrder: null });
  const expandedTouchRef = useRef<{
    id: string | null;
    startX: number;
    startY: number;
    moved: boolean;
    startScrollLeft: number;
    previewEl: HTMLElement | null;
    startPreviewScrollTop: number;
  }>({
    id: null,
    startX: 0,
    startY: 0,
    moved: false,
    startScrollLeft: 0,
    previewEl: null,
    startPreviewScrollTop: 0,
  });
  const entryGestureControllersRef = useRef<Map<string, SubSessionEntryGestureController>>(new Map());
  const suppressEntryClickRef = useRef(false);
  const openIdsRef = useRef(openIds);
  openIdsRef.current = openIds;
  const maximizedIdsRef = useRef(maximizedIds);
  maximizedIdsRef.current = maximizedIds;
  const desktopLayoutCapableRef = useRef(desktopLayoutCapable);
  desktopLayoutCapableRef.current = desktopLayoutCapable;
  const focusedSubIdRef = useRef(focusedSubId);
  focusedSubIdRef.current = focusedSubId;

  useEffect(() => {
    if (!showDaemonDetails) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowDaemonDetails(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [showDaemonDetails]);

  const gestureCallbacksRef = useRef({
    onOpen,
    onFocus,
    onOpenMaximized,
    onMaximize,
    onRestore,
    onRestoreThenClose,
  });
  gestureCallbacksRef.current = {
    onOpen,
    onFocus,
    onOpenMaximized,
    onMaximize,
    onRestore,
    onRestoreThenClose,
  };
  const [collapsedBarElement, setCollapsedBarElement] = useState<HTMLDivElement | null>(null);
  const expandedScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => () => {
    for (const controller of entryGestureControllersRef.current.values()) controller.dispose();
    entryGestureControllersRef.current.clear();
  }, []);

  const isEntryGestureSuppressed = useCallback(() => {
    return suppressEntryClickRef.current || touchDragRef.current.active || !!dragIdRef.current;
  }, []);

  const getEntryGestureController = useCallback((id: string) => {
    const existing = entryGestureControllersRef.current.get(id);
    if (existing) return existing;

    const controller = createSubSessionEntryGestureController({
      getState: () => ({
        isOpen: openIdsRef.current.has(id),
        isMaximized: maximizedIdsRef.current?.has(id) ?? false,
        isFocused: !desktopLayoutCapableRef.current || focusedSubIdRef.current == null || focusedSubIdRef.current === id,
      }),
      actions: {
        openNormal: () => gestureCallbacksRef.current.onOpen(id),
        focus: () => gestureCallbacksRef.current.onFocus?.(id),
        closeNormal: () => gestureCallbacksRef.current.onOpen(id),
        restoreThenClose: () => {
          const callbacks = gestureCallbacksRef.current;
          if (callbacks.onRestoreThenClose) callbacks.onRestoreThenClose(id);
          else {
            callbacks.onRestore?.(id);
            callbacks.onOpen(id);
          }
        },
        openMaximized: () => {
          const callbacks = gestureCallbacksRef.current;
          if (callbacks.onOpenMaximized) callbacks.onOpenMaximized(id);
          else callbacks.onOpen(id);
        },
        maximize: () => gestureCallbacksRef.current.onMaximize?.(id),
        restore: () => gestureCallbacksRef.current.onRestore?.(id),
      },
      isGestureSuppressed: isEntryGestureSuppressed,
      isDesktopDoubleClickEnabled: () => desktopLayoutCapableRef.current,
    });
    entryGestureControllersRef.current.set(id, controller);
    return controller;
  }, [isEntryGestureSuppressed]);

  const handleEntryPointerDown = useCallback((id: string, event: JSX.TargetedPointerEvent<HTMLElement>) => {
    getEntryGestureController(id).handlePointerDown(event);
  }, [getEntryGestureController]);

  const handleEntryTouchStart = useCallback((id: string) => {
    getEntryGestureController(id).handlePointerDown({ pointerType: 'touch' });
  }, [getEntryGestureController]);

  const handleEntryClick = useCallback((id: string, event: JSX.TargetedMouseEvent<HTMLElement>) => {
    getEntryGestureController(id).handleClick(event, event.currentTarget as Element);
  }, [getEntryGestureController]);

  const handleEntryDoubleClick = useCallback((id: string, event: JSX.TargetedMouseEvent<HTMLElement>) => {
    getEntryGestureController(id).handleDoubleClick(event, event.currentTarget as Element);
  }, [getEntryGestureController]);

  const resetExpandedTouch = () => {
    expandedTouchRef.current = {
      id: null,
      startX: 0,
      startY: 0,
      moved: false,
      startScrollLeft: 0,
      previewEl: null,
      startPreviewScrollTop: 0,
    };
  };

  const handleExpandedEntryTouchStart = useCallback((id: string, event: JSX.TargetedTouchEvent<HTMLElement>) => {
    if (event.touches.length !== 1) {
      const prevId = expandedTouchRef.current.id;
      resetExpandedTouch();
      if (prevId) getEntryGestureController(prevId).cancelTouchSequence();
      return;
    }
    handleEntryTouchStart(id);
    const touch = event.touches[0];
    const previewEl = (event.target instanceof Element
      ? event.target.closest('.subcard-preview')
      : null) as HTMLElement | null;
    expandedTouchRef.current = {
      id,
      startX: touch?.clientX ?? 0,
      startY: touch?.clientY ?? 0,
      moved: false,
      startScrollLeft: expandedScrollRef.current?.scrollLeft ?? 0,
      previewEl,
      startPreviewScrollTop: previewEl?.scrollTop ?? 0,
    };
  }, [getEntryGestureController, handleEntryTouchStart]);

  const handleExpandedEntryTouchMove = useCallback((id: string, event: JSX.TargetedTouchEvent<HTMLElement>) => {
    const state = expandedTouchRef.current;
    if (state.id !== id) return;
    if (event.touches.length !== 1) {
      state.moved = true;
      return;
    }
    const touch = event.touches[0];
    if (!touch) return;
    const dx = touch.clientX - state.startX;
    const dy = touch.clientY - state.startY;
    const barScrolled = Math.abs((expandedScrollRef.current?.scrollLeft ?? 0) - state.startScrollLeft) > 2;
    const previewScrolled = state.previewEl
      ? Math.abs(state.previewEl.scrollTop - state.startPreviewScrollTop) > 2
      : false;
    if (Math.hypot(dx, dy) > SUBSESSION_TOUCH_TAP_SLOP_PX || barScrolled || previewScrolled) {
      state.moved = true;
    }
  }, []);

  const handleExpandedEntryTouchEnd = useCallback((id: string, event: JSX.TargetedTouchEvent<HTMLElement>) => {
    const state = expandedTouchRef.current;
    const releaseTouch = event.changedTouches?.[0];
    const releaseDist = releaseTouch
      ? Math.hypot(releaseTouch.clientX - state.startX, releaseTouch.clientY - state.startY)
      : 0;
    const barScrolled = Math.abs((expandedScrollRef.current?.scrollLeft ?? 0) - state.startScrollLeft) > 2;
    const previewScrolled = state.previewEl
      ? Math.abs(state.previewEl.scrollTop - state.startPreviewScrollTop) > 2
      : false;
    const moved = state.moved || releaseDist > SUBSESSION_TOUCH_TAP_SLOP_PX || barScrolled || previewScrolled;
    const shouldActivate = state.id === id && !moved;
    resetExpandedTouch();
    if (!shouldActivate) {
      if (state.id === id) getEntryGestureController(id).cancelTouchSequence();
      return;
    }
    getEntryGestureController(id).handleTouchEndFallback(event, event.currentTarget as Element);
  }, [getEntryGestureController]);

  const handleExpandedEntryTouchCancel = useCallback((id: string) => {
    const state = expandedTouchRef.current;
    if (state.id !== id) return;
    resetExpandedTouch();
    getEntryGestureController(id).cancelTouchSequence();
  }, [getEntryGestureController]);

  // Reset drag order only when session membership changes (add/remove),
  // NOT on state updates (idle/running) which just change the array reference.
  const sessionIdList = subSessions.map(s => s.id).join(',');
  useEffect(() => {
    setDragOrder(null);
    const activeIds = new Set(sessionIdList ? sessionIdList.split(',') : []);
    for (const [id, controller] of entryGestureControllersRef.current) {
      if (activeIds.has(id)) continue;
      controller.dispose();
      entryGestureControllersRef.current.delete(id);
    }
  }, [sessionIdList]);

  const normalizedPropRelayOrigin = externalRelayOriginProp !== undefined
    ? (externalRelayOriginProp ? normalizeRelayOrigin(externalRelayOriginProp) : null)
    : undefined;
  const wsMatchesTarget = ws ? doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin) : false;
  const matchedWs = wsMatchesTarget ? ws : null;
  const resolvedExternalRelayOrigin = normalizedPropRelayOrigin !== undefined
    ? normalizedPropRelayOrigin
    : (matchedWs?.getExternalRelayOrigin?.() ? normalizeRelayOrigin(matchedWs.getExternalRelayOrigin()) : null);
  const syncOrderToServer = useCallback((ids: string[]) => {
    if (reorderTimerRef.current) clearTimeout(reorderTimerRef.current);
    reorderTimerRef.current = setTimeout(() => {
      if (!serverId) return;
      if (resolvedExternalRelayOrigin) {
        relayApiFetch(resolvedExternalRelayOrigin, `/api/server/${encodeURIComponent(serverId)}/sub-sessions/reorder`, {
          method: 'PATCH',
          body: JSON.stringify({ ids }),
        }).catch(() => {});
        return;
      }
      const explicitAccountUserId = matchedWs?.getExplicitAccountUserId?.();
      if (explicitAccountUserId !== undefined) {
        apiFetch(`/api/server/${encodeURIComponent(serverId)}/sub-sessions/reorder`, {
          method: 'PATCH',
          body: JSON.stringify({ ids }),
          accountUserId: explicitAccountUserId,
        }).catch(() => {});
        return;
      }
      reorderSubSessions(serverId, ids).catch(() => {});
    }, 150);
  }, [matchedWs, resolvedExternalRelayOrigin, serverId]);

  // Use drag order if active, otherwise DB order (subSessions is pre-sorted).
  // Pinning is a stable partition over that authority: it never creates or
  // drops entries and therefore cannot produce ghost sessions after refresh.
  const canonicalPinnedIds = useMemo(() => {
    if (!pinnedSubSessionIds || pinnedSubSessionIds.size === 0) return undefined;
    if (pinnedSubSessionIdsCanonical) return pinnedSubSessionIds;
    return computeEffectivePinnedSubSessionIds(subSessions, [...pinnedSubSessionIds], {
      useAuthoritativeTransportConfig: false,
    });
  }, [pinnedSubSessionIds, pinnedSubSessionIdsCanonical, subSessions]);
  const orderedSessions = useMemo(() => {
    const base = dragOrder
      ? (() => {
        const sessionMap = new Map(subSessions.map((s) => [s.id, s]));
        return dragOrder.map((id) => sessionMap.get(id)).filter(Boolean) as SubSession[];
      })()
      : subSessions;
    if (!canonicalPinnedIds || canonicalPinnedIds.size === 0) return base;
    const pinned = base.filter((sub) => canonicalPinnedIds.has(sub.id));
    const unpinned = base.filter((sub) => !canonicalPinnedIds.has(sub.id));
    return [...pinned, ...unpinned];
  }, [subSessions, dragOrder, canonicalPinnedIds]);
  const orderedSessionIds = useMemo(() => orderedSessions.map((sub) => sub.id), [orderedSessions]);
  const orderedSessionIdsKey = orderedSessionIds.join(',');
  const sequenceById = useMemo(() => {
    const map = new Map<string, number>();
    orderedSessions.forEach((sub, idx) => {
      map.set(sub.id, idx + 1);
    });
    return map;
  }, [orderedSessions]);
  // Status/state frames replace the SubSession objects while preserving the
  // same ordered ids. Accent assignment is structural, so do not recompute it
  // for every metadata update (the per-card components receive the latest
  // object separately).
  const accentColorsById = useMemo(() => getSubSessionAccentColorMap(orderedSessions), [orderedSessionIdsKey]);
  const orderedSessionsRef = useRef(orderedSessions);
  orderedSessionsRef.current = orderedSessions;
  const dragOrderRef = useRef(dragOrder);
  dragOrderRef.current = dragOrder;
  const expandedPreviewKeyRef = useRef(orderedSessionIdsKey);
  const [expandedPreviewBudget, setExpandedPreviewBudget] = useState(EXPANDED_PREVIEW_INITIAL_COUNT);
  const currentExpandedPreviewBudget = expandedPreviewKeyRef.current === orderedSessionIdsKey
    ? expandedPreviewBudget
    : EXPANDED_PREVIEW_INITIAL_COUNT;
  const maxExpandedCards = isMobile ? SUBSESSION_BAR_MOBILE_MAX_EXPANDED_CARDS : SUBSESSION_BAR_MAX_EXPANDED_CARDS;
  const { cardSessions: expandedCardSessions, overflowSessions: expandedOverflowSessions } = useMemo(
    () => selectPrioritizedExpandedSessions(orderedSessions, openIds, focusedSubId, maxExpandedCards),
    [orderedSessions, openIds, focusedSubId, maxExpandedCards],
  );
  const hydratedExpandedPreviewIds = useMemo(
    () => new Set(expandedCardSessions.slice(0, currentExpandedPreviewBudget).map((sub) => sub.id)),
    [currentExpandedPreviewBudget, expandedCardSessions],
  );
  const openSubWindowCount = useMemo(
    () => orderedSessionIds.filter((id) => openIds.has(id)).length,
    [openIds, orderedSessionIdsKey],
  );
  const restorableQuickClosedIds = useMemo(() => {
    if (quickClosedIds.length === 0) return [];
    const knownIds = new Set(orderedSessionIds);
    return quickClosedIds.filter((id) => knownIds.has(id) && !openIds.has(id));
  }, [openIds, orderedSessionIds, quickClosedIds]);
  const canQuickCloseSubWindows = desktopLayoutCapable && openSubWindowCount > 0 && !!onCloseAllOpen;
  const canQuickRestoreSubWindows = desktopLayoutCapable
    && openSubWindowCount === 0
    && restorableQuickClosedIds.length > 0
    && !!onRestoreQuickClosed;
  const showQuickSubWindowControl = desktopLayoutCapable && !!onCloseAllOpen;
  const quickSubWindowIsRestore = !canQuickCloseSubWindows && canQuickRestoreSubWindows;
  const quickSubWindowDisabled = !canQuickCloseSubWindows && !canQuickRestoreSubWindows;
  const quickSubWindowLabel = canQuickCloseSubWindows
    ? t('subsessionBar.quick_close_open')
    : canQuickRestoreSubWindows
      ? t('subsessionBar.restore_quick_closed')
      : t('subsessionBar.quick_close_unavailable');

  const handleQuickSubWindowControl = useCallback((event: JSX.TargetedMouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const openIdsSnapshot = openIdsRef.current;
    const closingIds = orderedSessionsRef.current
      .filter((sub) => openIdsSnapshot.has(sub.id))
      .map((sub) => sub.id);
    if (closingIds.length > 0 && onCloseAllOpen) {
      setQuickClosedIds(closingIds);
      onCloseAllOpen();
      return;
    }
    if (restorableQuickClosedIds.length > 0 && onRestoreQuickClosed) {
      const restoreIds = restorableQuickClosedIds;
      setQuickClosedIds([]);
      onRestoreQuickClosed(restoreIds);
    }
  }, [onCloseAllOpen, onRestoreQuickClosed, restorableQuickClosedIds, setQuickClosedIds]);

  const moveSubSessionInDragOrder = useCallback((draggedId: string, overId: string) => {
    if (draggedId === overId) return;
    setDragOrder((prev) => {
      const ids = dragOrderRef.current ?? prev ?? orderedSessionsRef.current.map((s) => s.id);
      const from = ids.indexOf(draggedId);
      const to = ids.indexOf(overId);
      if (from === -1 || to === -1) return prev;
      const next = [...ids];
      next.splice(from, 1);
      next.splice(to, 0, draggedId);
      dragOrderRef.current = next;
      return next;
    });
  }, []);

  const handleCollapsedEntryDragStart = useCallback((id: string, event: JSX.TargetedDragEvent<HTMLElement>) => {
    if (!desktopLayoutCapableRef.current || touchDragRef.current.id) {
      event.preventDefault();
      return;
    }
    dragIdRef.current = id;
    suppressEntryClickRef.current = true;
    getEntryGestureController(id).cancelPendingSingleClick();
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      try { event.dataTransfer.setData('text/plain', id); } catch { /* ignore */ }
    }
    (event.currentTarget as HTMLElement).style.opacity = '0.5';
    setDragOrder(orderedSessionsRef.current.map((s) => s.id));
  }, [getEntryGestureController]);

  const handleCollapsedEntryDragOver = useCallback((id: string, event: JSX.TargetedDragEvent<HTMLElement>) => {
    if (!desktopLayoutCapableRef.current) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const draggedId = dragIdRef.current;
    if (!draggedId) return;
    moveSubSessionInDragOrder(draggedId, id);
  }, [moveSubSessionInDragOrder]);

  const handleCollapsedEntryDragEnd = useCallback((id: string, event: JSX.TargetedDragEvent<HTMLElement>) => {
    getEntryGestureController(id).cancelPendingSingleClick();
    dragIdRef.current = null;
    setTimeout(() => { suppressEntryClickRef.current = false; }, 0);
    (event.currentTarget as HTMLElement).style.opacity = '';
    const ids = dragOrderRef.current;
    if (ids) syncOrderToServer(ids);
  }, [getEntryGestureController, syncOrderToServer]);

  useEffect(() => {
    onVisualOrderChange?.(orderedSessionIds);
  }, [onVisualOrderChange, orderedSessionIds]);

  useEffect(() => {
    expandedPreviewKeyRef.current = orderedSessionIdsKey;
    if (!effectiveCardExpanded) {
      setExpandedPreviewBudget(0);
      return;
    }
    const total = expandedCardSessions.length;
    const initial = Math.min(total, EXPANDED_PREVIEW_INITIAL_COUNT);
    setExpandedPreviewBudget(initial);
    if (initial >= total) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let nextBudget = initial;
    const step = () => {
      if (cancelled) return;
      nextBudget = Math.min(total, nextBudget + EXPANDED_PREVIEW_BATCH_SIZE);
      setExpandedPreviewBudget(nextBudget);
      if (nextBudget < total) {
        timer = setTimeout(step, EXPANDED_PREVIEW_BATCH_DELAY_MS);
      }
    };
    timer = setTimeout(step, 0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [effectiveCardExpanded, orderedSessionIdsKey, expandedCardSessions.length]);

  useEffect(() => {
    if (!isMobile) save(SUBSESSION_BAR_COLLAPSED_STORAGE_KEY, collapsed);
  }, [collapsed, isMobile]);

  const setCollapsed = useCallback((next: boolean | ((current: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(collapsed) : next;
    if (controlledCollapsed === undefined) setInternalCollapsed(resolved);
    onCollapsedChange?.(resolved);
  }, [collapsed, controlledCollapsed, onCollapsedChange]);

  const closeSubSessionContextMenu = useCallback(() => {
    setSubSessionContextMenu(null);
  }, []);

  useEffect(() => {
    if (!subSessionContextMenu) return;
    const close = (event: MouseEvent) => {
      if (contextMenuRef.current?.contains(event.target as Node)) return;
      closeSubSessionContextMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeSubSessionContextMenu();
    };
    document.addEventListener('mousedown', close, true);
    document.addEventListener('contextmenu', close, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', close, true);
      document.removeEventListener('contextmenu', close, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [closeSubSessionContextMenu, subSessionContextMenu]);

  const openSubSessionContextMenuAt = useCallback((id: string, clientX: number, clientY: number) => {
    suppressEntryClickRef.current = true;
    const seq = ++contextMenuSeqRef.current;
    const margin = SUBSESSION_CONTEXT_MENU_VIEWPORT_MARGIN;
    const x = Math.max(margin, Math.min(clientX, window.innerWidth - SUBSESSION_CONTEXT_MENU_MAX_WIDTH - margin));
    const y = Math.max(margin, Math.min(clientY, window.innerHeight - SUBSESSION_CONTEXT_MENU_ESTIMATED_HEIGHT - margin));
    setSubSessionContextMenu({ seq, id, rawX: clientX, rawY: clientY, x, y });
  }, []);

  const handleSubSessionContextMenu = useCallback((id: string, event: JSX.TargetedMouseEvent<HTMLElement>) => {
    const target = event.target as Element | null;
    if (target?.closest(EDITABLE_CONTEXT_MENU_SELECTOR)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!desktopLayoutCapableRef.current) return;
    openSubSessionContextMenuAt(id, event.clientX, event.clientY);
    setTimeout(() => { suppressEntryClickRef.current = false; }, 0);
  }, [openSubSessionContextMenuAt]);

  const contextSubSession = subSessionContextMenu
    ? subSessions.find((sub) => sub.id === subSessionContextMenu.id)
    : undefined;

  const hasToggleSubSessionPin = Boolean(onToggleSubSessionPin);
  useLayoutEffect(() => {
    if (!subSessionContextMenu || !contextSubSession || !contextMenuRef.current) return;
    const rect = contextMenuRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const margin = SUBSESSION_CONTEXT_MENU_VIEWPORT_MARGIN;
    const clampedX = Math.floor(Math.max(
      margin,
      Math.min(subSessionContextMenu.rawX, Math.max(margin, window.innerWidth - Math.ceil(rect.width) - margin)),
    ));
    const clampedY = Math.floor(Math.max(
      margin,
      Math.min(subSessionContextMenu.rawY, Math.max(margin, window.innerHeight - Math.ceil(rect.height) - margin)),
    ));
    if (clampedX !== subSessionContextMenu.x || clampedY !== subSessionContextMenu.y) {
      setSubSessionContextMenu((prev) => (
        prev && prev.seq === subSessionContextMenu.seq
          ? { ...prev, x: clampedX, y: clampedY }
          : prev
      ));
    }
  }, [
    contextSubSession?.id,
    hasToggleSubSessionPin,
    subSessionContextMenu?.seq,
  ]);

  const closeRenameDialog = useCallback(() => {
    setRenameTarget(null);
  }, []);

  const renameFromContextMenu = useCallback(() => {
    const sub = contextSubSession;
    closeSubSessionContextMenu();
    if (!sub || !onRenameSubSession) return;
    setRenameTarget({ id: sub.id, label: sub.label ?? null });
  }, [closeSubSessionContextMenu, contextSubSession, onRenameSubSession]);

  const submitRenameDialog = useCallback((id: string, label: string | null) => {
    if (!onRenameSubSession) return;
    onRenameSubSession(id, label);
  }, [onRenameSubSession]);

  useEffect(() => {
    save(P2P_MOBILE_COMPACT_STORAGE_KEY, p2pHidden);
  }, [p2pHidden]);

  useEffect(() => {
    save(P2P_DESKTOP_COMPACT_STORAGE_KEY, p2pDesktopCompact);
  }, [p2pDesktopCompact]);

  // Touch-based reorder for collapsed bar — desktop collapsed buttons use HTML5 drag events below.
  // The touch path must use addEventListener({ passive: false }) so touchmove can preventDefault.
  useEffect(() => {
    // The bar can mount after an initially empty session list or be replaced.
    // Follow the actual element, not an unrelated callback changing identity.
    const el = collapsedBarElement;
    if (!el) return;
    const td = touchDragRef.current;

    let holdTimer: ReturnType<typeof setTimeout> | null = null;
    const clearHold = () => {
      if (holdTimer !== null) clearTimeout(holdTimer);
      holdTimer = null;
    };

    const findBtnId = (target: EventTarget | null): string | null => {
      let node = target as HTMLElement | null;
      while (node && node !== el) { if (node.dataset.subId) return node.dataset.subId; node = node.parentElement; }
      return null;
    };

    const onStart = (e: TouchEvent) => {
      onCancel();
      const id = findBtnId(e.target);
      const touch = e.touches[0];
      if (!id || !touch || e.touches.length !== 1) return;
      getEntryGestureController(id).handlePointerDown({ pointerType: 'touch' });
      td.id = id;
      td.startX = touch.clientX;
      td.startY = touch.clientY;
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (td.id === id && !td.moved && el.isConnected
          && orderedSessionsRef.current.some((sub) => sub.id === id)) activateDrag(id);
      }, COMPACT_REORDER_HOLD_MS);
    };

    const activateDrag = (id: string) => {
      td.id = id;
      td.active = true;
      td.lastSwapOverId = null;
      getEntryGestureController(id).cancelTouchSequence();
      const initialOrder = orderedSessionsRef.current.map((s) => s.id);
      td.initialOrder = initialOrder;
      dragOrderRef.current = initialOrder;
      setDragOrder(initialOrder);
      const btn = el.querySelector(`[data-sub-id="${id}"]`) as HTMLElement | null;
      if (btn) { btn.style.transform = 'scale(1.18)'; btn.style.boxShadow = '0 0 10px rgba(251,191,36,0.6)'; btn.style.borderColor = '#f59e0b'; btn.style.zIndex = '2'; }
      el.style.overflowX = 'hidden';
      window.getSelection()?.removeAllRanges();
      triggerHaptic('medium', 20);
    };

    const onMove = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        onCancel();
        return;
      }
      const touch = e.touches[0];
      const dx = touch.clientX - td.startX;
      const dy = touch.clientY - td.startY;
      const moveThreshold = td.active ? COMPACT_REORDER_ACTIVE_DRAG_MOVE_PX : SUBSESSION_TOUCH_TAP_SLOP_PX;
      if (Math.hypot(dx, dy) > moveThreshold) {
        td.moved = true;
        if (!td.active) {
          clearHold();
          if (td.id) getEntryGestureController(td.id).cancelTouchSequence();
        }
      }
      // A swipe never promotes itself to reorder, even if the finger stops.
      if (!td.active || !td.id) return;
      e.preventDefault(); // works because { passive: false }
      if (!touch) return;
      const targetEl = typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(touch.clientX, touch.clientY)
        : null;
      const overId = findBtnId(targetEl);
      if (overId === td.id) {
        td.lastSwapOverId = null;
      } else if (overId && overId !== td.lastSwapOverId) {
        const ids = dragOrderRef.current ?? orderedSessionsRef.current.map((s) => s.id);
        if (ids.includes(td.id) && ids.includes(overId)) {
          td.moved = true;
          td.lastSwapOverId = overId;
          moveSubSessionInDragOrder(td.id, overId);
          triggerHaptic('light', 10);
        }
      }
    };

    const resetTouchDrag = () => {
      clearHold();
      td.id = null;
      td.active = false;
      td.moved = false;
      td.lastSwapOverId = null;
      td.initialOrder = null;
      td.startX = 0;
      td.startY = 0;
    };

    const onEnd = (e: TouchEvent) => {
      clearHold();
      const endedId = td.id ?? findBtnId(e.target);
      const wasActive = td.active;
      const moved = td.moved;
      if (wasActive && td.id) {
        suppressEntryClickRef.current = true;
        setTimeout(() => { suppressEntryClickRef.current = false; }, 0);
        const btn = el.querySelector(`[data-sub-id="${td.id}"]`) as HTMLElement | null;
        if (btn) { btn.style.transform = ''; btn.style.boxShadow = ''; btn.style.borderColor = ''; btn.style.zIndex = ''; }
        el.style.overflowX = '';
        getEntryGestureController(td.id).cancelTouchSequence();
        if (moved && dragOrderRef.current) {
          syncOrderToServer(dragOrderRef.current);
          const initialOrder = td.initialOrder;
          const orderChanged = Boolean(
            initialOrder
            && dragOrderRef.current.length === initialOrder.length
            && dragOrderRef.current.some((id, idx) => id !== initialOrder[idx]),
          );
          if (orderChanged) {
            triggerHaptic('success', 18);
          }
        }
      } else if (endedId && moved) {
        getEntryGestureController(endedId).cancelTouchSequence();
      } else if (endedId) {
        const btn = el.querySelector(`[data-sub-id="${endedId}"]`) as HTMLElement | null;
        getEntryGestureController(endedId).handleTouchEndFallback(e, btn);
      }
      resetTouchDrag();
    };

    const onCancel = () => {
      clearHold();
      if (td.active && td.id) {
        const btn = el.querySelector(`[data-sub-id="${td.id}"]`) as HTMLElement | null;
        if (btn) { btn.style.transform = ''; btn.style.boxShadow = ''; btn.style.borderColor = ''; btn.style.zIndex = ''; }
        el.style.overflowX = '';
      }
      if (td.id) getEntryGestureController(td.id).cancelTouchSequence();
      suppressEntryClickRef.current = false;
      resetTouchDrag();
    };

    const onScroll = () => {
      if (td.id || td.active) onCancel();
    };

    const onContext = (e: Event) => { if (td.active) e.preventDefault(); };

    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd);
    el.addEventListener('touchcancel', onCancel);
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('contextmenu', onContext);
    return () => {
      clearHold();
      if (td.active && td.id) {
        const btn = el.querySelector(`[data-sub-id="${td.id}"]`) as HTMLElement | null;
        if (btn) { btn.style.transform = ''; btn.style.boxShadow = ''; btn.style.borderColor = ''; btn.style.zIndex = ''; }
        el.style.overflowX = '';
      }
      td.id = null;
      td.active = false;
      td.moved = false;
      td.lastSwapOverId = null;
      td.initialOrder = null;
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onCancel);
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('contextmenu', onContext);
    };
  }, [collapsedBarElement, showCollapsedButtons, getEntryGestureController, isVerticalRail, moveSubSessionInDragOrder, syncOrderToServer]);

  useEffect(() => {
    const installHorizontalEdgeGuard = (el: HTMLDivElement | null) => {
      if (!el) return () => {};
      let startX = 0;
      let startY = 0;

      const onTouchStart = (e: TouchEvent) => {
        const touch = e.touches[0];
        if (!touch) return;
        startX = touch.clientX;
        startY = touch.clientY;
      };

      const onTouchMove = (e: TouchEvent) => {
        const touch = e.touches[0];
        if (!touch) return;
        const dx = touch.clientX - startX;
        const dy = touch.clientY - startY;
        if (Math.abs(dx) <= SUBSESSION_TOUCH_TAP_SLOP_PX || Math.abs(dx) <= Math.abs(dy)) return;
        const maxScrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
        if (maxScrollLeft <= 0) {
          e.preventDefault();
          return;
        }
        const atStart = el.scrollLeft <= 0;
        const atEnd = el.scrollLeft >= maxScrollLeft - 1;
        if ((atStart && dx > 0) || (atEnd && dx < 0)) {
          e.preventDefault();
        }
      };

      el.addEventListener('touchstart', onTouchStart, { passive: true });
      el.addEventListener('touchmove', onTouchMove, { passive: false });
      return () => {
        el.removeEventListener('touchstart', onTouchStart);
        el.removeEventListener('touchmove', onTouchMove);
      };
    };

    const cleanupCollapsed = installHorizontalEdgeGuard(collapsedBarElement);
    const expandedEl = expandedScrollRef.current;
    const cleanupExpanded = installHorizontalEdgeGuard(expandedEl);
    const onExpandedScroll = () => {
      const state = expandedTouchRef.current;
      if (!state.id) return;
      state.moved = true;
      getEntryGestureController(state.id).cancelTouchSequence();
    };
    expandedEl?.addEventListener('scroll', onExpandedScroll, { passive: true });
    return () => {
      cleanupCollapsed();
      cleanupExpanded();
      expandedEl?.removeEventListener('scroll', onExpandedScroll);
    };
  }, [collapsedBarElement, showCollapsedButtons, effectiveCardExpanded, getEntryGestureController, isVerticalRail, layout, orderedSessions.length]);

  useEffect(() => {
    // Another server (or socket) never inherits this one's disks, embedding,
    // handle alert or direct status; the first frame of the new one fills in.
    setStats(null);
    if (!ws || !doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) return;
    return ws.onMessage((msg) => {
      if (!doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) return;
      // Frames fold into the last snapshot (see mergeDaemonStats): a partial or
      // liveness-only frame must never blank the card or turn a number into NaN.
      if (msg.type === DAEMON_STATS_MSG) {
        setStats((prev) => mergeDaemonStats<DaemonStats>(prev, msg as unknown as Record<string, unknown>));
      } else if (msg.type === DAEMON_LIVENESS_MSG) {
        setStats((prev) => mergeDaemonLiveness<DaemonStats>(prev, msg as unknown as Record<string, unknown>));
      }
    });
  }, [normalizedPropRelayOrigin, serverId, ws]);

  useEffect(() => {
    setStats(null);
  }, [serverId]);

  useEffect(() => {
    if (!ws || !serverId || !connected) {
      setDirectFileConnectionStatus(DIRECT_FILE_CONNECTION_STATUS.NONE);
      return;
    }
    const unsubscribe = subscribeDirectFileConnectionStatus(ws, serverId, setDirectFileConnectionStatus);
    const releasePrewarm = prewarmDirectFileLease(ws, serverId);
    return () => {
      releasePrewarm();
      unsubscribe();
    };
  }, [connected, serverId, ws]);

  const directFileConnectionLabel = t(
    directFileConnectionStatus === DIRECT_FILE_CONNECTION_STATUS.DIRECT
      ? 'subsessionBar.daemon_connection_direct'
      : directFileConnectionStatus === DIRECT_FILE_CONNECTION_STATUS.RELAY
        ? 'subsessionBar.daemon_connection_relay'
        : 'subsessionBar.daemon_connection_none',
  );
  const directFileConnectionDot = (
    <span
      class={`daemon-connection-status daemon-connection-status-${directFileConnectionStatus}`}
      data-testid="daemon-file-connection-status"
      data-status={directFileConnectionStatus}
      title={directFileConnectionLabel}
      aria-label={directFileConnectionLabel}
    />
  );

  const toggleLayout = () => {
    const next: Layout = layout === 'single' ? 'double' : 'single';
    setLayout(next);
    save('rcc_subcard_layout', next);
  };

  const applySize = () => {
    const w = Math.max(200, Math.min(800, parseInt(draftW) || DEFAULT_SIZE.w));
    const h = Math.max(150, Math.min(600, parseInt(draftH) || DEFAULT_SIZE.h));
    const next = { w, h };
    setCardSize(next);
    save('rcc_subcard_size', next);
    setDraftW(String(w));
    setDraftH(String(h));
    setShowSizePanel(false);
  };

  const resetSize = () => {
    setCardSize(DEFAULT_SIZE);
    save('rcc_subcard_size', DEFAULT_SIZE);
    setDraftW(String(DEFAULT_SIZE.w));
    setDraftH(String(DEFAULT_SIZE.h));
    setShowSizePanel(false);
  };

  const discussionButtonLabel = t('subsessionBar.p2p_discussions');
  const repoButtonLabel = t('repo.info_title', { defaultValue: t('subsessionBar.repository') });
  const cronButtonLabel = t('subsessionBar.scheduled_tasks');
  const safeCronJobCount = typeof cronJobCount === 'number' && Number.isFinite(cronJobCount) && cronJobCount > 0
    ? Math.floor(cronJobCount)
    : 0;
  const cronButtonTitle = safeCronJobCount > 0
    ? t('subsessionBar.scheduled_tasks_with_count', {
        count: safeCronJobCount,
        defaultValue: `${cronButtonLabel} (${safeCronJobCount})`,
      })
    : cronButtonLabel;

  const renderQuickSubWindowControl = () => showQuickSubWindowControl ? (
    <button
      type="button"
      class={`subsession-close-all-strip${quickSubWindowIsRestore ? ' subsession-close-all-strip-restore' : ''}`}
      title={quickSubWindowLabel}
      aria-label={quickSubWindowLabel}
      disabled={quickSubWindowDisabled}
      onClick={handleQuickSubWindowControl}
    >
      <span class="subsession-close-all-arrow" aria-hidden="true">{quickSubWindowIsRestore ? '↑' : '↓'}</span>
    </button>
  ) : null;

  const renderCompactSubSessionButtons = (
    orientation: 'horizontal' | 'vertical',
    sessionsToRender: SubSession[] = orderedSessions,
    extraClass?: string,
  ) => sessionsToRender.map((sub) => (
    <CollapsedSubSessionButton
      key={sub.id}
      sub={sub}
      orientation={orientation}
      extraClass={extraClass}
      accentColor={accentColorsById.get(sub.id) ?? DEFAULT_SUBSESSION_ACCENT_COLOR}
      sequenceNumber={sequenceById.get(sub.id)}
      isOpen={openIds.has(sub.id)}
      isFocused={isMobile ? openIds.has(sub.id) : focusedSubId === sub.id}
      idleFlashToken={idleFlashTokens?.get(sub.sessionName) ?? 0}
      usage={subUsages?.get(`deck_sub_${sub.id}`)}
      detectedModel={detectedModels?.get(sub.sessionName)}
      sharedState={sharedSubSessionStates?.get(sub.id) ?? sharedSubSessionStates?.get(sub.sessionName)}
      inP2p={!!p2pSessionLabels?.has(sub.sessionName)}
      draggable={desktopLayoutCapable}
      onEntryPointerDown={handleEntryPointerDown}
      onEntryTouchStart={handleEntryTouchStart}
      onEntryClick={handleEntryClick}
      onEntryDoubleClick={handleEntryDoubleClick}
      onEntryDragStart={handleCollapsedEntryDragStart}
      onEntryDragOver={handleCollapsedEntryDragOver}
      onEntryDragEnd={handleCollapsedEntryDragEnd}
      onContextMenu={handleSubSessionContextMenu}
      pinned={!!canonicalPinnedIds?.has(sub.id)}
      pinExcludesPairs={pinExcludesPairs}
      t={t}
    />
  ));

  const verticalRail = isVerticalRail && verticalRailHost && orderedSessions.length > 0
    ? createPortal(
      <div class="subsession-vertical-rail" data-testid="subsession-vertical-rail">
        <div class="subsession-vertical-rail-header">
          <span class="subsession-vertical-rail-title">{t('subsessionBar.vertical_rail')}</span>
          <span class="subsession-vertical-rail-count">{subSessions.length}</span>
          <div class="subsession-vertical-rail-actions">
            {onDesktopDockSideChange && (
              <div
                class="subsession-vertical-rail-dock-controls"
                role="group"
                aria-label={t('subsessionBar.dock_side')}
              >
                <button
                  type="button"
                  class="subsession-vertical-rail-dock-button"
                  data-testid="subsession-vertical-rail-dock-left"
                  aria-label={t('subsessionBar.dock_left')}
                  title={t('subsessionBar.dock_left')}
                  aria-pressed={desktopDockSide === SUBSESSION_DESKTOP_DOCK_SIDE.LEFT}
                  onClick={() => onDesktopDockSideChange(SUBSESSION_DESKTOP_DOCK_SIDE.LEFT)}
                >
                  <span aria-hidden="true">←</span>
                </button>
                <button
                  type="button"
                  class="subsession-vertical-rail-dock-button"
                  data-testid="subsession-vertical-rail-dock-right"
                  aria-label={t('subsessionBar.dock_right')}
                  title={t('subsessionBar.dock_right')}
                  aria-pressed={desktopDockSide === SUBSESSION_DESKTOP_DOCK_SIDE.RIGHT}
                  onClick={() => onDesktopDockSideChange(SUBSESSION_DESKTOP_DOCK_SIDE.RIGHT)}
                >
                  <span aria-hidden="true">→</span>
                </button>
              </div>
            )}
            {renderQuickSubWindowControl()}
          </div>
        </div>
        <div
          class="subsession-vertical-rail-scroll"
          data-testid="subsession-vertical-rail-scroll"
          ref={setCollapsedBarElement}
        >
          {renderCompactSubSessionButtons('vertical')}
        </div>
      </div>,
      verticalRailHost,
    )
    : null;

  const renderTeamDiscussionLayoutControls = () => onTeamDiscussionLayoutChange ? (
    <div class="team-discussion-layout-controls" role="group" aria-label={t('subsessionBar.team_layout')}>
      <button
        type="button"
        class="team-discussion-layout-button"
        data-testid="team-discussion-layout-right"
        aria-label={t('subsessionBar.team_dock_right')}
        title={t('subsessionBar.team_dock_right')}
        aria-pressed={teamDiscussionLayout === TEAM_DISCUSSION_LAYOUT.RIGHT}
        onClick={() => onTeamDiscussionLayoutChange(TEAM_DISCUSSION_LAYOUT.RIGHT)}
      >
        <span aria-hidden="true">→</span>
      </button>
      <button
        type="button"
        class="team-discussion-layout-button"
        data-testid="team-discussion-layout-bottom"
        aria-label={t('subsessionBar.team_dock_bottom')}
        title={t('subsessionBar.team_dock_bottom')}
        aria-pressed={teamDiscussionLayout === TEAM_DISCUSSION_LAYOUT.BOTTOM}
        onClick={() => onTeamDiscussionLayoutChange(TEAM_DISCUSSION_LAYOUT.BOTTOM)}
      >
        <span aria-hidden="true">↓</span>
      </button>
    </div>
  ) : null;

  const renderTeamDiscussionCards = (rail: boolean) => {
    const visibleList = nonDeveloperMode ? activeDiscussions : discussions;
    if (visibleList.length === 0) return null;
    if (nonDeveloperMode) {
      return (
        <div class="nondev-active-automation-stop-group">
          {visibleList.map((discussion) => {
            const isStopping = nonDevStoppingDiscussionIds?.has(discussion.id) === true;
            const isFailed = nonDevFailedStopDiscussionIds?.has(discussion.id) === true;
            return (
              <button
                key={discussion.id}
                type="button"
                class="shortcut-btn nondev-active-automation-stop-btn"
                data-testid="nondev-active-discussion-stop"
                data-discussion-id={discussion.id}
                data-stop-failed={isFailed ? 'true' : undefined}
                onClick={() => onStopDiscussion?.(discussion.id)}
                disabled={!onStopDiscussion || isStopping}
                title={t('non_dev_mode.stop_active_automation')}
              >
                <span aria-hidden="true">⏹</span>
                <span>{t('non_dev_mode.stop_active_automation')}</span>
              </button>
            );
          })}
        </div>
      );
    }
    return (
      <div class={`discussion-panel${isMobile ? ' discussion-panel-mobile' : ''}${!isMobile && p2pDesktopCompact ? ' discussion-panel-desktop-compact' : ''}${rail ? ' discussion-panel-rail' : ''}`}>
        {visibleList.map((discussion) => (
          <P2pProgressCard
            key={discussion.id}
            discussion={discussion}
            compact={!isMobile && !p2pDesktopCompact && !rail}
            mobile={isMobile}
            ultraCompact={rail || (!isMobile && p2pDesktopCompact)}
            hidden={isMobile && p2pHidden}
            onToggleHide={isMobile ? () => setP2pHidden((value) => !value) : undefined}
            onStopDiscussion={onStopDiscussion}
            onClick={discussion.fileId && onViewDiscussion ? () => onViewDiscussion(discussion.fileId!) : undefined}
          />
        ))}
      </div>
    );
  };

  const teamDiscussionRail = isTeamDiscussionRail
    && teamDiscussionRailHost
    && (nonDeveloperMode ? activeDiscussions.length > 0 : discussions.length > 0)
    ? createPortal(
      <div class="team-discussion-rail" data-testid="team-discussion-rail">
        <div class="team-discussion-rail-header">
          <span class="team-discussion-rail-title">{t('discussion.team_label')}</span>
          <span class="team-discussion-rail-count">{(nonDeveloperMode ? activeDiscussions : discussions).length}</span>
          {!nonDeveloperMode && renderTeamDiscussionLayoutControls()}
        </div>
        <div class="team-discussion-rail-scroll" data-testid="team-discussion-rail-scroll">
          {renderTeamDiscussionCards(true)}
        </div>
      </div>,
      teamDiscussionRailHost,
    )
    : null;

  const hasSubSessions = subSessions.length > 0;
  const inlineMobileFooterInToolbar = showMobileFooter && !hasSubSessions;

  const renderMobileFooterStatus = (inline: boolean) => {
    if (!showMobileFooter || !daemonBadgeState) return null;
    const buildTimeLabel = getBuildTimeCompact();
    return (
      <div
        class={`subcard-mobile-footer-status${inline ? ' subcard-mobile-footer-status-inline' : ''}`}
        data-testid="mobile-subsession-footer-status"
      >
        <DaemonLocalClock className="subcard-mobile-footer-clock" testId="mobile-subsession-footer-clock" />
        <span
          class={`badge ${
            daemonBadgeState === 'online'
              ? 'badge-online'
              : daemonBadgeState === 'connecting'
                ? 'badge-connecting'
                : 'badge-offline'
          }`}
          data-testid="mobile-subsession-footer-badge"
        >
          {daemonBadgeState === 'online'
            ? '● Online'
            : daemonBadgeState === 'connecting'
              ? (<><span class="connecting-dot" />{' Connecting'}</>)
              : (<><span class="connecting-dot" />{' Daemon Offline'}</>)}
        </span>
        {buildTimeLabel && (
          <span class="subcard-mobile-footer-version" data-testid="mobile-subsession-footer-version">
            {`v${buildTimeLabel}`}
          </span>
        )}
      </div>
    );
  };

  return (
    <>
    {verticalRail}
    {teamDiscussionRail}
    <div
      class={`subcard-bar${isVerticalRail ? ' subcard-bar-vertical-mode' : ''}${isMobile ? ' subcard-bar-mobile' : ''}${isMobile && !hasSubSessions ? ' subcard-bar-mobile-empty' : ''}${inlineMobileFooterInToolbar ? ' subcard-bar-mobile-inline-footer' : ''}`}
    >
      {/* Toolbar */}
      <div class="subcard-toolbar">
        {!isMobile && !isVerticalRail && (
          <button
            type="button"
            class="subcard-toolbar-btn"
            onClick={() => setCollapsed(!collapsed)}
            title={collapsed ? t('subsessionBar.show') : t('subsessionBar.hide')}
          >
            {collapsed ? '▲' : '▼'}
          </button>
        )}
        {isMobile && (
          <button
            type="button"
            class="subcard-toolbar-btn"
            data-testid="mobile-subsession-toggle"
            aria-expanded={mobileSubButtonsExpanded}
            aria-label={mobileSubButtonsExpanded ? t('subsessionBar.collapse_sub_sessions') : t('subsessionBar.expand_sub_sessions')}
            title={mobileSubButtonsExpanded ? t('subsessionBar.collapse_sub_sessions') : t('subsessionBar.expand_sub_sessions')}
            onClick={toggleMobileSubButtonsExpanded}
          >
            <span aria-hidden="true">{mobileSubButtonsExpanded ? '▼' : '▲'}</span>
            {!mobileSubButtonsExpanded && hasSubSessions && (
              <span
                class="subcard-toolbar-folded-count"
                data-testid="mobile-subsession-folded-count"
                style={{ marginLeft: 3, fontSize: 10, fontWeight: 700 }}
              >
                {subSessions.length}
              </span>
            )}
          </button>
        )}
        {!nonDeveloperMode && isMobile && discussions.length > 0 && (
          <button
            class={`subcard-toolbar-btn${p2pHidden ? ' subcard-toolbar-btn-active' : ''}`}
            data-testid="p2p-compact-toggle"
            onClick={() => setP2pHidden((hidden) => !hidden)}
            title={p2pHidden ? t('subsessionBar.p2p_compact_show') : t('subsessionBar.p2p_compact_hide')}
            aria-label={p2pHidden ? t('subsessionBar.p2p_compact_show') : t('subsessionBar.p2p_compact_hide')}
          >
            Team {p2pHidden ? '▾' : '▴'}
          </button>
        )}
        {!nonDeveloperMode && !isMobile && discussions.length > 0 && (
          <button
            class={`subcard-toolbar-btn${p2pDesktopCompact ? ' subcard-toolbar-btn-active' : ''}`}
            data-testid="p2p-desktop-compact-toggle"
            onClick={() => setP2pDesktopCompact((compact) => !compact)}
            title={p2pDesktopCompact ? t('subsessionBar.p2p_compact_expand') : t('subsessionBar.p2p_compact_hide')}
            aria-label={p2pDesktopCompact ? t('subsessionBar.p2p_compact_expand') : t('subsessionBar.p2p_compact_hide')}
          >
            Team {p2pDesktopCompact ? '▾' : '▴'}
          </button>
        )}
        {showDesktopExpandedToolbar && (
          <>
            {!isVerticalRail && <button class="subcard-toolbar-btn" onClick={toggleLayout} title={layout === 'single' ? t('subsessionBar.layout_double') : t('subsessionBar.layout_single')}>
              {layout === 'single' ? '⊞' : '☰'}
            </button>}
            {!isVerticalRail && <button
              class={`subcard-toolbar-btn${showSizePanel ? ' subcard-toolbar-btn-active' : ''}`}
              onClick={() => { setShowSizePanel(!showSizePanel); setDraftW(String(cardSize.w)); setDraftH(String(cardSize.h)); }}
              title={t('subsessionBar.card_size')}
            >
              ⚙
            </button>}
            {!isVerticalRail && <span class="subcard-toolbar-label">{t('subsessionBar.subs_count', { count: subSessions.length })}</span>}
            {desktopLayoutCapable && onDesktopLayoutChange && (
              <button
                type="button"
                class="subcard-toolbar-btn subsession-desktop-layout-toggle"
                data-testid="subsession-desktop-layout-toggle"
                data-layout={desktopLayout}
                aria-pressed={isVerticalRail}
                aria-label={isVerticalRail ? t('subsessionBar.switch_to_horizontal') : t('subsessionBar.switch_to_vertical')}
                title={isVerticalRail ? t('subsessionBar.switch_to_horizontal') : t('subsessionBar.switch_to_vertical')}
                onClick={() => onDesktopLayoutChange(
                  isVerticalRail ? SUBSESSION_DESKTOP_LAYOUT.HORIZONTAL : SUBSESSION_DESKTOP_LAYOUT.VERTICAL,
                )}
              >
                <span aria-hidden="true">{isVerticalRail ? '⇆' : '⇅'}</span>
              </button>
            )}
            {/* Desktop: full stats in expanded toolbar */}
            {stats && (
              <button
                type="button"
                class="daemon-stats-inline daemon-stats-inline-tech daemon-stats-trigger"
                title={`${stats.daemonVersion ? `Daemon ${stats.daemonVersion} | ` : ''}Load: ${formatLoadTriple(stats.load1, stats.load5, stats.load15)} | Uptime: ${formatUptime(stats.uptime)}`}
                onClick={() => setShowDaemonDetails(true)}
                aria-haspopup="dialog"
                aria-label={t('subsessionBar.daemon_details_open')}
              >
                {directFileConnectionDot}
                {stats.daemonVersion && (
                  <>
                    {/* Display the short form (strips trailing -dev.NNN counter); the
                        full version stays available in the title tooltip above. */}
                    {desktopLayoutCapable ? (
                      <span class="daemon-stat-version">v{formatDaemonVersionShort(stats.daemonVersion)}</span>
                    ) : (
                      <span class="daemon-stat-version daemon-stat-version-chip">
                        {formatDaemonVersionMobile(stats.daemonVersion)}
                      </span>
                    )}
                    <span class="daemon-stat-sep"> · </span>
                  </>
                )}
                <span class={`daemon-stat-cpu${cpuClass(stats.cpu)}`}>
                  CPU {formatCpuPercent(stats.cpu)}
                </span>
                <span class="daemon-stat-sep"> · </span>
                <span class="daemon-stat-mem">
                  Mem {formatMemoryCompact(stats.memUsed)}
                </span>
                <span class="daemon-stat-sep"> · </span>
                <span class="daemon-stat-load">
                  Load {formatStatNumber(stats.load1)}
                </span>
                {desktopLayoutCapable && stats.disks && stats.disks.length > 0 && (
                  <>
                    <span class="daemon-stat-sep"> · </span>
                    {renderDiskStats(stats.disks)}
                  </>
                )}
                {stats.shortRefHealth && (
                  <>
                    <span class="daemon-stat-sep"> · </span>
                    {renderShortRefAlert(stats.shortRefHealth, t)}
                  </>
                )}
                <span class="daemon-stat-sep"> · </span>
                <EmbeddingStatusIcon status={stats.embedding} />
                <span class="daemon-stat-sep"> · </span>
                <span class="daemon-stat-uptime">
                  {formatUptime(stats.uptime)}
                </span>
                {desktopLayoutCapable && (
                  <>
                    <span class="daemon-stat-sep"> · </span>
                    <DaemonLocalClock />
                  </>
                )}
              </button>
            )}
          </>
        )}
        {collapsed && desktopLayoutCapable && onDesktopLayoutChange && (
          <button
            type="button"
            class="subcard-toolbar-btn subsession-desktop-layout-toggle"
            data-testid="subsession-desktop-layout-toggle"
            data-layout={desktopLayout}
            aria-pressed={isVerticalRail}
            aria-label={isVerticalRail ? t('subsessionBar.switch_to_horizontal') : t('subsessionBar.switch_to_vertical')}
            title={isVerticalRail ? t('subsessionBar.switch_to_horizontal') : t('subsessionBar.switch_to_vertical')}
            onClick={() => onDesktopLayoutChange(
              isVerticalRail ? SUBSESSION_DESKTOP_LAYOUT.HORIZONTAL : SUBSESSION_DESKTOP_LAYOUT.VERTICAL,
            )}
          >
            <span aria-hidden="true">{isVerticalRail ? '⇆' : '⇅'}</span>
          </button>
        )}
        {/* Collapsed toolbar / mobile: compact stats strip. */}
        {showCompactDaemonStats && stats && (() => {
          const totalGb = (stats.memTotal ?? 0) / (1024 ** 3);
          const useG = totalGb >= 1;
          const div = useG ? 1024 ** 3 : 1024 ** 2;
          const unit = useG ? 'G' : 'M';
          const memKnown = isFiniteStat(stats.memUsed) && isFiniteStat(stats.memTotal);
          const memUsed = memKnown ? ((stats.memUsed ?? 0) / div).toFixed(1) : DAEMON_STAT_PLACEHOLDER;
          const memTotal = memKnown ? (useG ? totalGb.toFixed(1) : ((stats.memTotal ?? 0) / div).toFixed(0)) : DAEMON_STAT_PLACEHOLDER;
          const ei = { fontSize: '0.65em', verticalAlign: 'middle' } as const;
          return (
            <button
              type="button"
              class={`daemon-stats-inline daemon-stats-inline-tech daemon-stats-compact daemon-stats-trigger${desktopLayoutCapable ? '' : ' daemon-stats-mobile'}`}
              title={`${stats.daemonVersion ? `v${stats.daemonVersion} | ` : ''}CPU ${formatCpuPercent(stats.cpu)} | Mem ${memUsed}/${memTotal}${memKnown ? unit : ''} | Load: ${formatLoadTriple(stats.load1, stats.load5, stats.load15)} | Uptime: ${formatUptime(stats.uptime)}`}
              onClick={() => setShowDaemonDetails(true)}
              aria-haspopup="dialog"
              aria-label={t('subsessionBar.daemon_details_open')}
            >
              {directFileConnectionDot}
              {/* Mobile-narrow stat strip — show short version; full string in title above. */}
              {stats.daemonVersion && (desktopLayoutCapable ? (
                <span class="daemon-stat-version">v{formatDaemonVersionShort(stats.daemonVersion)} </span>
              ) : (
                <span class="daemon-stat-version daemon-stat-version-chip">
                  {formatDaemonVersionMobile(stats.daemonVersion)}
                </span>
              ))}
              <span class={`daemon-stat-cpu${cpuClass(stats.cpu)}`}><span style={ei}>⚙️</span>{isFiniteStat(stats.cpu) ? `${stats.cpu}%` : DAEMON_STAT_PLACEHOLDER}</span>
              {' '}
              <span class="daemon-stat-mem"><span style={ei}>🧠</span>{memUsed}/{memTotal}{memKnown ? unit : ''}</span>
              {' '}
              <span class="daemon-stat-load">≡{formatStatNumber(stats.load1, 1)}</span>
              {' '}
              {desktopLayoutCapable && stats.disks && stats.disks.length > 0 && (
                <>{renderDiskStats(stats.disks)}{' '}</>
              )}
              {stats.shortRefHealth && (<>{renderShortRefAlert(stats.shortRefHealth, t)}{' '}</>)}
              <EmbeddingStatusIcon status={stats.embedding} compact />
              {desktopLayoutCapable && (
                <>
                  {' '}
                  <DaemonLocalClock />
                </>
              )}
            </button>
          );
        })()}
        {inlineMobileFooterInToolbar && renderMobileFooterStatus(true)}
        {onNew && (
          <button
            class={`subcard-toolbar-add${desktopLayoutCapable ? ' subcard-toolbar-add-desktop' : ''}`}
            data-onboarding="new-sub-session"
            onClick={onNew}
            title={t('subsessionBar.new_sub_session')}
          >
            {desktopLayoutCapable ? t('subsessionBar.add_sub_session_short') : '+'}
          </button>
        )}
        {!nonDeveloperMode && onViewDiscussions && (
          <button
            class={`subcard-toolbar-btn subcard-toolbar-btn-discussions${desktopLayoutCapable ? ' subcard-toolbar-btn-labeled' : ''}`}
            data-onboarding="discussion-history"
            data-running-discussions={totalRunningDiscussions}
            onClick={onViewDiscussions}
            // Tooltip: "View Team discussions" with running count when > 0,
            // so the user knows how many runs exist daemon-wide even
            // when this session's bar shows none (the scoped
            // discussions list filters to participants only).
            title={
              totalRunningDiscussions > 0
                ? t(
                    'subsessionBar.p2p_discussions_with_running',
                    {
                      count: totalRunningDiscussions,
                      defaultValue: '{{count}} running discussions — view all',
                    },
                  )
                : t('subsessionBar.p2p_discussions')
            }
          >
            <span aria-hidden="true">👥</span>
            {desktopLayoutCapable && <span class="subcard-toolbar-btn-label">{discussionButtonLabel}</span>}
            {totalRunningDiscussions > 0 && (
              <span
                data-testid="p2p-discussions-running-badge"
                aria-label={t(
                  'subsessionBar.p2p_running_count_aria',
                  {
                    count: totalRunningDiscussions,
                    defaultValue: '{{count}} Team discussions running',
                  },
                )}
                style={{
                  position: 'absolute',
                  top: -4,
                  right: -4,
                  minWidth: 14,
                  height: 14,
                  padding: '0 3px',
                  borderRadius: 7,
                  background: '#3b82f6',
                  color: '#fff',
                  fontSize: 9,
                  fontWeight: 700,
                  lineHeight: '14px',
                  textAlign: 'center',
                  pointerEvents: 'none',
                  boxSizing: 'border-box',
                }}
              >
                {totalRunningDiscussions > 99 ? '99+' : totalRunningDiscussions}
              </span>
            )}
          </button>
        )}
        {!nonDeveloperMode && onViewRepo && (
          <button
            class={`subcard-toolbar-btn${desktopLayoutCapable ? ' subcard-toolbar-btn-labeled' : ''}`}
            data-onboarding="repo-page"
            onClick={() => onViewRepo()}
            title={repoButtonLabel}
            aria-label={repoButtonLabel}
            style={{
              marginLeft: 4,
              fontSize: 11,
            }}
          >
            <span aria-hidden="true">🗂️</span>
            {desktopLayoutCapable && <span class="subcard-toolbar-btn-label">{repoButtonLabel}</span>}
          </button>
        )}
        {onViewCron && (
          <button
            class={`subcard-toolbar-btn${desktopLayoutCapable ? ' subcard-toolbar-btn-labeled' : ''}`}
            data-onboarding="cron-manager"
            data-cron-count={safeCronJobCount}
            onClick={onViewCron}
            title={cronButtonTitle}
            aria-label={cronButtonTitle}
            style={{ position: 'relative', overflow: 'visible', marginLeft: 4, fontSize: 11 }}
          >
            <span aria-hidden="true">⏰</span>
            {desktopLayoutCapable && <span class="subcard-toolbar-btn-label">{cronButtonLabel}</span>}
            {safeCronJobCount > 0 && (
              <span
                data-testid="cron-jobs-count-badge"
                aria-label={t('subsessionBar.scheduled_tasks_count_aria', {
                  count: safeCronJobCount,
                  defaultValue: '{{count}} scheduled tasks',
                })}
                style={{
                  position: 'absolute',
                  top: -4,
                  right: -4,
                  minWidth: 14,
                  height: 14,
                  padding: '0 3px',
                  borderRadius: 7,
                  background: '#3b82f6',
                  color: '#fff',
                  fontSize: 9,
                  fontWeight: 700,
                  lineHeight: '14px',
                  textAlign: 'center',
                  pointerEvents: 'none',
                  boxSizing: 'border-box',
                }}
              >
                {safeCronJobCount > 99 ? '99+' : safeCronJobCount}
              </span>
            )}
          </button>
        )}
      </div>

      {/* Size settings panel */}
      {effectiveCardExpanded && showSizePanel && (
        <div class="subcard-size-panel">
          <span class="subcard-size-label">{t('subsessionBar.card_size')}</span>
          <label class="subcard-size-field">
            {t('subsessionBar.width_short')}
            <input
              type="number"
              class="subcard-size-input"
              value={draftW}
              min={200} max={800}
              onInput={(e) => setDraftW((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => e.key === 'Enter' && applySize()}
            />
          </label>
          <label class="subcard-size-field">
            {t('subsessionBar.height_short')}
            <input
              type="number"
              class="subcard-size-input"
              value={draftH}
              min={150} max={600}
              onInput={(e) => setDraftH((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => e.key === 'Enter' && applySize()}
            />
          </label>
          <button class="subcard-toolbar-btn" onClick={applySize}>{t('subsessionBar.apply')}</button>
          <button class="subcard-toolbar-btn" onClick={resetSize}>{t('subsessionBar.reset')}</button>
        </div>
      )}

      {/* Empty state: desktop card mode only when no sub-sessions and expanded */}
      {!isMobile && !collapsed && subSessions.length === 0 && (nonDeveloperMode ? activeDiscussions.length === 0 : discussions.length === 0) && onNew && (
        <div class="subcard-empty-state">
          {t('subsessionBar.empty_prefix')} <strong>+</strong> {t('subsessionBar.empty_suffix')}
        </div>
      )}

      {/* Discussions panel — above sub-session buttons */}
      {(nonDeveloperMode ? activeDiscussions.length > 0 : discussions.length > 0) && !isTeamDiscussionRail && (
        <div class="team-discussion-bottom" data-testid="team-discussion-bottom">
          {!nonDeveloperMode && !isMobile && renderTeamDiscussionLayoutControls()}
          {renderTeamDiscussionCards(false)}
        </div>
      )}

      {/* Compact buttons (desktop collapsed & mobile button mode) — drag on desktop, long-press on touch */}
      {showCollapsedButtons && subSessions.length > 0 && (
        <div class="subsession-row-with-close">
          {renderQuickSubWindowControl()}
          <div class="subsession-bar" style={{ borderTop: 'none' }} ref={setCollapsedBarElement}>
            {renderCompactSubSessionButtons('horizontal')}
          </div>
        </div>
      )}

      {/* Expanded: preview cards (desktop only) */}
      {effectiveCardExpanded && orderedSessions.length > 0 && (
        <div class="subsession-row-with-close">
          {renderQuickSubWindowControl()}
          <div
            ref={expandedScrollRef}
            class={`subcard-scroll ${layout === 'double' ? 'subcard-double' : 'subcard-single'}`}
            style={layout === 'double' ? { gridAutoColumns: 'max-content' } : undefined}
          >
            {expandedCardSessions.map((sub, index) => (
              <div
                key={sub.id}
                class="subcard-drag-wrap"
                draggable={desktopLayoutCapable}
                onPointerDownCapture={(event) => {
                  const target = event.target as Element | null;
                  (event.currentTarget as HTMLDivElement).draggable = desktopLayoutCapable
                    && !shouldIgnoreSubSessionEntryGestureTarget(target, event.currentTarget as Element);
                }}
                onMouseDownCapture={(event) => {
                  const target = event.target as Element | null;
                  (event.currentTarget as HTMLDivElement).draggable = desktopLayoutCapable
                    && !shouldIgnoreSubSessionEntryGestureTarget(target, event.currentTarget as Element);
                }}
                onPointerUpCapture={(event) => {
                  (event.currentTarget as HTMLDivElement).draggable = desktopLayoutCapable;
                }}
                onPointerCancelCapture={(event) => {
                  (event.currentTarget as HTMLDivElement).draggable = desktopLayoutCapable;
                }}
                onMouseUpCapture={(event) => {
                  (event.currentTarget as HTMLDivElement).draggable = desktopLayoutCapable;
                }}
                onPointerDown={(event) => handleEntryPointerDown(sub.id, event)}
                onTouchStart={(event) => handleExpandedEntryTouchStart(sub.id, event)}
                onTouchMove={(event) => handleExpandedEntryTouchMove(sub.id, event)}
                onTouchEnd={(event) => handleExpandedEntryTouchEnd(sub.id, event)}
                onTouchCancel={() => handleExpandedEntryTouchCancel(sub.id)}
                onClick={(event) => handleEntryClick(sub.id, event)}
                onDblClick={(event) => handleEntryDoubleClick(sub.id, event)}
                onContextMenu={(event) => handleSubSessionContextMenu(sub.id, event)}
                onDragStart={(e) => {
                  const target = e.target as Element | null;
                  if (!desktopLayoutCapable || shouldIgnoreSubSessionEntryGestureTarget(target, e.currentTarget as Element)) {
                    e.preventDefault();
                    return;
                  }
                  dragIdRef.current = sub.id;
                  suppressEntryClickRef.current = true;
                  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
                  (e.currentTarget as HTMLElement).style.opacity = '0.5';
                  // Initialize dragOrder from current displayed order
                  if (!dragOrder) setDragOrder(orderedSessions.map((s) => s.id));
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer!.dropEffect = 'move';
                  if (!dragIdRef.current || dragIdRef.current === sub.id) return;
                  setDragOrder((prev) => {
                    const ids = prev ?? orderedSessions.map((s) => s.id);
                    const from = ids.indexOf(dragIdRef.current!);
                    const to = ids.indexOf(sub.id);
                    if (from === -1 || to === -1) return prev;
                    const next = [...ids];
                    next.splice(from, 1);
                    next.splice(to, 0, dragIdRef.current!);
                    return next;
                  });
                }}
                onDragEnd={(e) => {
                  dragIdRef.current = null;
                  setTimeout(() => { suppressEntryClickRef.current = false; }, 0);
                  (e.currentTarget as HTMLElement).style.opacity = '';
                  if (dragOrder) syncOrderToServer(dragOrder);
                }}
              >
                {hydratedExpandedPreviewIds.has(sub.id) || openIds.has(sub.id) || focusedSubId === sub.id ? (
                  <SubSessionCard
                    sub={sub}
                    ws={ws}
                    connected={connected}
                    isOpen={openIds.has(sub.id)}
                    isFocused={focusedSubId === sub.id}
                    idleFlashToken={idleFlashTokens?.get(sub.sessionName) ?? 0}
                    onOpen={() => {}}
                    onClose={() => onClose(sub.id)}
                    onRestart={() => onRestart(sub.id)}
                    onDiff={onDiff}
                    onHistory={onHistory}
                    cardW={cardSize.w}
                    cardH={cardSize.h}
                    quickData={quickData}
                    sessions={sessions}
                    subSessions={allSubSessions}
                    serverId={serverId}
                    {...(externalRelayOriginProp !== undefined ? { externalRelayOrigin: externalRelayOriginProp } : {})}
                    onTransportConfigSaved={onSubTransportConfigSaved}
                    sharedState={sharedSubSessionStates?.get(sub.id) ?? sharedSubSessionStates?.get(sub.sessionName)}
                    inP2p={!!p2pSessionLabels?.has(sub.sessionName)}
                    pinned={!!canonicalPinnedIds?.has(sub.id)}
                    pinExcludesPairs={pinExcludesPairs}
                    accentColor={accentColorsById.get(sub.id) ?? DEFAULT_SUBSESSION_ACCENT_COLOR}
                    previewHydrateDelayMs={Math.min(1200, 120 + index * 60)}
                    sequenceNumber={sequenceById.get(sub.id)}
                  />
                ) : (
                  <ExpandedSubSessionPlaceholder
                    sub={sub}
                    accentColor={accentColorsById.get(sub.id) ?? DEFAULT_SUBSESSION_ACCENT_COLOR}
                    sequenceNumber={sequenceById.get(sub.id)}
                    cardSize={cardSize}
                    sharedState={sharedSubSessionStates?.get(sub.id) ?? sharedSubSessionStates?.get(sub.sessionName)}
                    inP2p={!!p2pSessionLabels?.has(sub.sessionName)}
                    pinned={!!canonicalPinnedIds?.has(sub.id)}
                    pinExcludesPairs={pinExcludesPairs}
                    t={t}
                  />
                )}
              </div>
            ))}
            {expandedOverflowSessions.length > 0 && (
              <div
                class="subsession-overflow-pills"
                data-testid="subsession-overflow-pills"
                style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '4px 6px' }}
              >
                {renderCompactSubSessionButtons('horizontal', expandedOverflowSessions, 'subsession-pill')}
              </div>
            )}
          </div>
        </div>
      )}
      {!inlineMobileFooterInToolbar && renderMobileFooterStatus(false)}
      {subSessionContextMenu && contextSubSession && (() => {
        const isContextPinned = Boolean(canonicalPinnedIds?.has(contextSubSession.id));
        const contextSharedState = sharedSubSessionStates?.get(contextSubSession.id)
          ?? sharedSubSessionStates?.get(contextSubSession.sessionName);
        const canCopySendCommand = Boolean(contextSubSession.sessionName?.trim())
          && canSharedActorManageServer(contextSharedState);
        return createPortal(
          <div
            ref={contextMenuRef}
            class="subsession-context-menu"
            data-testid="subsession-context-menu"
            role="menu"
            style={{ position: 'fixed', left: subSessionContextMenu.x, top: subSessionContextMenu.y, zIndex: 20000 }}
            onMouseDown={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.preventDefault()}
          >
            <button
              type="button"
              role="menuitem"
              class="session-action-menu-item"
              data-testid="subsession-context-rename"
              onClick={renameFromContextMenu}
            >
              <SessionActionMenuIcon kind="rename" />
              <span class="session-action-menu-label">{t('session.rename_plain', 'Rename')}</span>
            </button>
            {onToggleSubSessionPin && (
              <button
                type="button"
                role="menuitem"
                class="session-action-menu-item"
                data-testid="subsession-context-pin"
                title={pinExcludesPairs
                  ? (isContextPinned
                    ? t('session.unpin_allows_pairs_hint', { defaultValue: 'Unpin and allow Task Pair participation' })
                    : t('session.pin_excludes_pairs_hint', { defaultValue: 'Pin to front and exclude from Task Pairs' }))
                  : (isContextPinned ? t('session.unpin_plain', 'Unpin') : t('session.pin_plain', 'Pin'))}
                onClick={() => {
                  onToggleSubSessionPin(contextSubSession.id);
                  closeSubSessionContextMenu();
                }}
              >
                <SessionActionMenuIcon kind={isContextPinned ? 'unpin' : 'pin'} />
                <span class="session-action-menu-label">
                  {isContextPinned ? t('session.unpin_plain', 'Unpin') : t('session.pin_plain', 'Pin')}
                </span>
              </button>
            )}
            {canCopySendCommand && (
              <button
                type="button"
                role="menuitem"
                class="session-action-menu-item"
                data-testid="subsession-context-copy-send-command"
                onClick={() => {
                  const command = formatImcodesSendCommand(contextSubSession.sessionName);
                  closeSubSessionContextMenu();
                  if (!command) return;
                  copyToClipboard(
                    command,
                    () => onSuccessToast?.(t('session.copy_send_command_copied', { command })),
                    () => onErrorToast?.(t('session.copy_send_command_failed')),
                  );
                }}
              >
                <SessionActionMenuIcon kind="copy-command" />
                <span class="session-action-menu-label">{t('session.copy_send_command')}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              class="session-action-menu-item"
              data-testid="subsession-context-restart"
              onClick={() => { closeSubSessionContextMenu(); onRestart(contextSubSession.id); }}
            >
              <SessionActionMenuIcon kind="restart" />
              <span class="session-action-menu-label">{t('session.restart_plain', 'Restart')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="session-action-menu-item subsession-context-menu-danger"
              data-testid="subsession-context-close"
              onClick={() => { closeSubSessionContextMenu(); onClose(contextSubSession.id); }}
            >
              <SessionActionMenuIcon kind="close" />
              <span class="session-action-menu-label">{t('common.close')}</span>
            </button>
          </div>,
          document.body,
        );
      })()}
      {renameTarget && (
        <SubSessionRenameDialog
          targetId={renameTarget.id}
          initialLabel={renameTarget.label}
          exists={Boolean(onRenameSubSession) && subSessions.some((sub) => sub.id === renameTarget.id)}
          onSubmit={submitRenameDialog}
          onClose={closeRenameDialog}
        />
      )}
    </div>
    {showDaemonDetails && stats && (
      <DaemonStatsModal
        stats={stats}
        ws={ws}
        serverId={serverId}
        onClose={() => setShowDaemonDetails(false)}
        t={t}
      />
    )}
    </>
  );
}
