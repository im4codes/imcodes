/**
 * Interactive 4-direction tactical HUD shown while long-press dragging on mobile
 * to preview multi-level target server/session switching, hysteresis lock, and threshold arming.
 */
import { forwardRef, memo } from 'preact/compat';
import type { RefObject } from 'preact';
import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { cycleOrderedId } from '../keyboard-shortcuts.js';
import {
  MOBILE_SWIPE_HORIZONTAL_MAX_STEPS,
  MOBILE_SWIPE_VERTICAL_MAX_STEPS_TALL,
  resolveMobileSwipeVerticalMaxSteps,
  type MobileNavigationDirection,
  type MobileNavigationGestureProgress,
} from '../mobile-navigation-gestures.js';
import {
  resolveMobileSwipePreviewTarget,
  setMobileSwipePreviewTab,
} from '../mobile-swipe-tab-preview.js';

export interface MobileSwipeServerTargetInput {
  readonly id: string;
  readonly name?: string | null;
  readonly isSharedIn?: boolean;
}

export interface MobileSwipeSessionTargetInput {
  readonly name: string;
  readonly label?: string | null;
  readonly project?: string | null;
  readonly serverName?: string | null;
}

export interface MobileSwipeTargetResolutionInput {
  readonly servers: readonly MobileSwipeServerTargetInput[];
  readonly currentServerId: string | null | undefined;
  readonly hasActiveShareTarget?: boolean;
  readonly tabs: readonly MobileSwipeSessionTargetInput[];
  readonly activeSession: string | null | undefined;
  readonly selectedServerId: string | null | undefined;
  readonly manualDashboard: boolean;
  readonly verticalMaxSteps?: number;
  readonly horizontalMaxSteps?: number;
}

export interface MobileSwipeTargetEntry {
  readonly step: number;
  readonly id: string;
  readonly label: string;
  readonly serverName?: string | null;
}

export function formatMobileSwipeSessionLabel(baseLabel: string, serverName?: string | null): string {
  const trimmedServer = serverName?.trim() ?? '';
  if (!trimmedServer) return baseLabel;
  const suffix = `(${trimmedServer})`;
  if (baseLabel.trimEnd().endsWith(suffix)) return baseLabel;
  return `${baseLabel} ${suffix}`;
}

export function splitMobileSwipeSessionLabel(
  label: string,
  serverName?: string | null,
): { readonly name: string; readonly serverBadge: string | null } {
  const trimmedServer = serverName?.trim() ?? '';
  if (!trimmedServer) {
    return { name: label, serverBadge: null };
  }
  const suffix = `(${trimmedServer})`;
  const trimmedEnd = label.trimEnd();
  if (trimmedEnd.endsWith(suffix)) {
    const base = trimmedEnd.slice(0, trimmedEnd.length - suffix.length).trimEnd();
    return { name: base, serverBadge: suffix };
  }
  return { name: label, serverBadge: suffix };
}

function MobileSwipeTargetLabel({
  label,
  serverName,
  stacked = false,
}: {
  readonly label: string;
  readonly serverName?: string | null;
  readonly stacked?: boolean;
}) {
  const { name, serverBadge } = splitMobileSwipeSessionLabel(label, serverName);
  if (!serverBadge) {
    return <span class="mobile-swipe-hud-target-name">{name}</span>;
  }
  if (stacked) {
    const cleanServerName = serverBadge.startsWith('(') && serverBadge.endsWith(')')
      ? serverBadge.slice(1, -1).trim()
      : serverBadge.trim();
    if (!cleanServerName) {
      return <span class="mobile-swipe-hud-target-name">{name}</span>;
    }
    return (
      <>
        <span class="mobile-swipe-hud-target-name">{name}</span>
        <span class="mobile-swipe-hud-target-server">{cleanServerName}</span>
      </>
    );
  }
  return (
    <>
      <span class="mobile-swipe-hud-target-name">{name}</span>
      {' '}
      <span class="mobile-swipe-hud-target-server">{serverBadge}</span>
    </>
  );
}

export type MobileSwipeTargetInputValue = readonly MobileSwipeTargetEntry[] | string | null;
export type MobileSwipeTargets = Record<MobileNavigationDirection, readonly MobileSwipeTargetEntry[]>;

/**
 * Resolves ordered multi-level preview targets (1..K) for all 4 gesture directions
 * using the exact ordering, cycling, naming, distinct capping, and minCount=2 guards
 * used by `navigateServerByStep` and `navigateTabByStep` in `app.tsx`.
 */
export function resolveMobileSwipeTargets(input: MobileSwipeTargetResolutionInput): MobileSwipeTargets {
  const {
    servers,
    currentServerId,
    hasActiveShareTarget = false,
    tabs,
    activeSession,
    selectedServerId,
    manualDashboard,
    verticalMaxSteps,
    horizontalMaxSteps,
  } = input;

  const verticalLimit = Math.max(
    1,
    Math.min(
      MOBILE_SWIPE_VERTICAL_MAX_STEPS_TALL,
      Math.trunc(verticalMaxSteps ?? resolveMobileSwipeVerticalMaxSteps()),
    ),
  );
  const horizontalLimit = Math.max(
    1,
    Math.min(
      MOBILE_SWIPE_HORIZONTAL_MAX_STEPS,
      Math.trunc(horizontalMaxSteps ?? MOBILE_SWIPE_HORIZONTAL_MAX_STEPS),
    ),
  );

  const serverIds = servers.map((srv) => srv.id);
  const resolveServerDirection = (sign: -1 | 1): readonly MobileSwipeTargetEntry[] => {
    if (servers.length < 2) return [];
    const normalizedCurrent = currentServerId ?? null;
    const entries: MobileSwipeTargetEntry[] = [];
    const seen = new Set<string>();
    for (let step = 1; step <= verticalLimit; step++) {
      const nextId = cycleOrderedId(serverIds, normalizedCurrent, sign * step);
      if (!nextId) break;
      const nextServer = servers.find((srv) => srv.id === nextId);
      if (!nextServer) break;
      const canUseSameServerExit = step === 1 && hasActiveShareTarget && !nextServer.isSharedIn;
      if (nextServer.id === normalizedCurrent && !canUseSameServerExit) {
        break;
      }
      if (seen.has(nextServer.id)) break;
      seen.add(nextServer.id);
      entries.push({
        step,
        id: nextServer.id,
        label: nextServer.name || nextServer.id,
      });
    }
    return entries;
  };

  const tabNames = tabs.map((session) => session.name);
  const resolveSessionDirection = (sign: -1 | 1): readonly MobileSwipeTargetEntry[] => {
    if (!selectedServerId || manualDashboard || tabs.length < 2) return [];
    const normalizedActive = activeSession ?? null;
    const entries: MobileSwipeTargetEntry[] = [];
    const seen = new Set<string>();
    for (let step = 1; step <= horizontalLimit; step++) {
      const nextName = cycleOrderedId(tabNames, normalizedActive, sign * step);
      if (!nextName || nextName === normalizedActive || seen.has(nextName)) break;
      seen.add(nextName);
      const nextSession = tabs.find((session) => session.name === nextName);
      const baseLabel = nextSession
        ? (nextSession.label || nextSession.project || nextSession.name)
        : nextName;
      const serverName = nextSession?.serverName?.trim() || null;
      entries.push({
        step,
        id: nextName,
        label: formatMobileSwipeSessionLabel(baseLabel, serverName),
        ...(serverName ? { serverName } : {}),
      });
    }
    return entries;
  };

  return {
    up: resolveServerDirection(-1),
    down: resolveServerDirection(1),
    left: resolveSessionDirection(-1),
    right: resolveSessionDirection(1),
  };
}

function normalizeDirectionTargets(raw: MobileSwipeTargetInputValue | undefined): readonly MobileSwipeTargetEntry[] {
  if (!raw) return [];
  if (typeof raw === 'string') {
    return [{ step: 1, id: raw, label: raw }];
  }
  return raw;
}

export interface MobileSwipeHudProps {
  progress: MobileNavigationGestureProgress | null;
  targets?: Partial<Record<MobileNavigationDirection, MobileSwipeTargetInputValue>> | null;
}

interface DirectionDescriptor {
  readonly dir: MobileNavigationDirection;
  readonly arrow: string;
  readonly kind: 'server' | 'session';
  readonly i18nKey: string;
  readonly fallback: string;
}

const DIRECTION_ITEMS: readonly DirectionDescriptor[] = [
  { dir: 'up', arrow: '↑', kind: 'server', i18nKey: 'mobile_gesture.hud.up', fallback: 'Previous Server' },
  { dir: 'left', arrow: '←', kind: 'session', i18nKey: 'mobile_gesture.hud.left', fallback: 'Previous Session' },
  { dir: 'right', arrow: '→', kind: 'session', i18nKey: 'mobile_gesture.hud.right', fallback: 'Next Session' },
  { dir: 'down', arrow: '↓', kind: 'server', i18nKey: 'mobile_gesture.hud.down', fallback: 'Next Server' },
];

const RING_RADIUS = 20;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function MobileSwipeHud({ progress, targets }: MobileSwipeHudProps) {
  const { t } = useTranslation();

  if (!progress) return null;

  if (progress.mode === 'direct_horizontal') {
    const directAction = progress.swipeAction
      ?? (progress.action === 'tabNext' || progress.action === 'tabPrev'
        ? progress.action
        : (progress.dx < 0 ? 'tabNext' : (progress.dx > 0 ? 'tabPrev' : null)));
    if (!directAction) return null;

    const isNext = directAction === 'tabNext';
    const edge = isNext ? 'right' : 'left';
    const targetDir: 'left' | 'right' = isNext ? 'right' : 'left';
    const hasTargetSlot = Boolean(targets && Object.prototype.hasOwnProperty.call(targets, targetDir));
    const targetEntries = hasTargetSlot ? normalizeDirectionTargets(targets?.[targetDir]) : [];
    if (hasTargetSlot && targetEntries.length === 0) return null;

    const firstEntry = targetEntries[0];
    const targetLabel = firstEntry?.label
      ?? t(isNext ? 'mobile_gesture.hud.right' : 'mobile_gesture.hud.left', {
        defaultValue: isNext ? 'Next Session' : 'Previous Session',
      });
    const { serverBadge } = splitMobileSwipeSessionLabel(targetLabel, firstEntry?.serverName);
    const hasServer = Boolean(serverBadge && (
      serverBadge.startsWith('(') && serverBadge.endsWith(')')
        ? serverBadge.slice(1, -1).trim()
        : serverBadge.trim()
    ));
    const clampedProgress = Math.max(0, Math.min(1, progress.progress));
    const pct = Math.round(clampedProgress * 100);
    const pullOffsetPx = (clampedProgress * 20).toFixed(1);

    return (
      <div
        class={`mobile-swipe-hud is-direct is-${edge}${progress.armed ? ' is-armed' : ''}`}
        data-testid="mobile-swipe-hud"
        data-mode="direct_horizontal"
        data-direction={progress.direction ?? edge}
        data-edge={edge}
        data-action={directAction}
        data-armed={progress.armed ? 'true' : 'false'}
        data-step={String(progress.step)}
        data-progress={String(pct)}
        aria-hidden="true"
      >
        <div
          class={`mobile-swipe-edge-indicator is-${edge}${progress.armed ? ' is-armed' : ''}${hasServer ? ' has-server' : ''}`}
          data-testid="mobile-swipe-edge-indicator"
          data-edge={edge}
          data-action={directAction}
          data-armed={progress.armed ? 'true' : 'false'}
          data-progress={String(pct)}
          style={{
            '--mobile-swipe-pull': `${pullOffsetPx}px`,
            '--mobile-swipe-progress': String(clampedProgress),
          } as Record<string, string>}
        >
          {edge === 'left' && (
            <span class="mobile-swipe-edge-arrow" data-testid="mobile-swipe-edge-arrow" aria-hidden="true">←</span>
          )}
          <span
            class={`mobile-swipe-edge-label${hasServer ? ' has-server' : ''}`}
            data-testid="mobile-swipe-edge-label"
          >
            <MobileSwipeTargetLabel label={targetLabel} serverName={firstEntry?.serverName} stacked />
          </span>
          {edge === 'right' && (
            <span class="mobile-swipe-edge-arrow" data-testid="mobile-swipe-edge-arrow" aria-hidden="true">→</span>
          )}
        </div>
      </div>
    );
  }

  const pct = Math.max(0, Math.min(100, Math.round(progress.progress * 100)));
  const activeStep = Math.max(0, Math.trunc(progress.step ?? (progress.armed ? 1 : 0)));
  const maxSteps = Math.max(0, Math.trunc(progress.maxSteps ?? 3));
  const dashOffset = RING_CIRCUMFERENCE * (1 - pct / 100);
  const activeKind = progress.direction === 'up' || progress.direction === 'down'
    ? 'server'
    : (progress.direction === 'left' || progress.direction === 'right' ? 'session' : 'neutral');

  return (
    <div
      class={`mobile-swipe-hud is-${activeKind}${progress.armed ? ' is-armed' : ''}`}
      data-testid="mobile-swipe-hud"
      data-mode={progress.mode ?? 'long_press'}
      data-direction={progress.direction ?? 'none'}
      data-armed={progress.armed ? 'true' : 'false'}
      data-step={String(activeStep)}
      data-max-steps={String(maxSteps)}
      data-progress={String(pct)}
      aria-hidden="true"
    >
      <div class={`mobile-swipe-hud-card is-${activeKind}${progress.armed ? ' is-armed' : ''}`}>
        <span class="mobile-swipe-hud-corner is-tl" aria-hidden="true" />
        <span class="mobile-swipe-hud-corner is-tr" aria-hidden="true" />
        <span class="mobile-swipe-hud-corner is-bl" aria-hidden="true" />
        <span class="mobile-swipe-hud-corner is-br" aria-hidden="true" />

        <div class="mobile-swipe-hud-header">
          <span class="mobile-swipe-hud-title-wrap">
            <span class="mobile-swipe-hud-status-dot" aria-hidden="true" />
            <span class="mobile-swipe-hud-title">
              {t('mobile_gesture.hud.title', { defaultValue: 'Gesture' })}
            </span>
          </span>
          <span class="mobile-swipe-hud-pct" data-testid="mobile-swipe-hud-progress">
            {pct}%
          </span>
        </div>

        <div class="mobile-swipe-hud-compass">
          <div class="mobile-swipe-hud-reticle" aria-hidden="true">
            <span class="mobile-swipe-hud-axis is-vertical" />
            <span class="mobile-swipe-hud-axis is-horizontal" />
          </div>

          <div class="mobile-swipe-hud-center">
            <span class="mobile-swipe-hud-orbit" aria-hidden="true" />
            <svg class="mobile-swipe-hud-ring" viewBox="0 0 48 48" width="48" height="48">
              <circle
                class="mobile-swipe-hud-ring-track"
                cx="24"
                cy="24"
                r={RING_RADIUS}
              />
              <circle
                class="mobile-swipe-hud-ring-fill"
                cx="24"
                cy="24"
                r={RING_RADIUS}
                stroke-dasharray={RING_CIRCUMFERENCE.toFixed(2)}
                stroke-dashoffset={dashOffset.toFixed(2)}
              />
            </svg>
            <span class="mobile-swipe-hud-center-badge" data-testid="mobile-swipe-hud-center-badge">
              {activeStep > 0 ? (
                `L${activeStep}`
              ) : (
                <svg class="mobile-swipe-hud-gesture-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M8 1.5l2.2 2.2-.9.9L8.65 3.95v3.4h3.4l-.65-.65.9-.9L14.5 8l-2.2 2.2-.9-.9.65-.65h-3.4v3.4l.65-.65.9.9L8 14.5l-2.2-2.2.9-.9.65.65v-3.4h-3.4l.65.65-.9.9L1.5 8l2.2-2.2.9.9-.65.65h3.4v-3.4l-.65.65-.9-.9L8 1.5z"
                  />
                </svg>
              )}
            </span>
          </div>

          {DIRECTION_ITEMS.map((item) => {
            const isActive = progress.direction === item.dir;
            const isArmed = isActive && progress.armed && activeStep > 0;
            const dirStep = isArmed ? activeStep : 0;
            const hasTargetSlot = Boolean(targets && Object.prototype.hasOwnProperty.call(targets, item.dir));
            const targetEntries = hasTargetSlot ? normalizeDirectionTargets(targets?.[item.dir]) : [];
            const isUnavailable = hasTargetSlot && targetEntries.length === 0;
            return (
              <div
                key={item.dir}
                class={`mobile-swipe-hud-dir is-${item.dir} is-${item.kind}${isActive ? ' is-active' : ''}${isArmed ? ' is-armed' : ''}${isUnavailable ? ' is-unavailable' : ''}`}
                data-testid={`mobile-swipe-hud-dir-${item.dir}`}
                data-active={isActive ? 'true' : 'false'}
                data-armed={isArmed ? 'true' : 'false'}
                data-step={String(dirStep)}
                data-available={hasTargetSlot ? (isUnavailable ? 'false' : 'true') : undefined}
              >
                <div class="mobile-swipe-hud-dir-head">
                  <span class="mobile-swipe-hud-dir-arrow">{item.arrow}</span>
                  <span class="mobile-swipe-hud-dir-label">
                    {t(item.i18nKey, { defaultValue: item.fallback })}
                  </span>
                </div>
                {hasTargetSlot && (
                  isUnavailable ? (
                    <span
                      class="mobile-swipe-hud-dir-target is-empty"
                      data-testid={`mobile-swipe-hud-dir-target-${item.dir}`}
                      data-available="false"
                    >
                      {t('mobile_gesture.hud.no_target', { defaultValue: 'No other target' })}
                    </span>
                  ) : (
                    <div class={`mobile-swipe-hud-dir-targets is-${item.dir}`}>
                      {targetEntries.map((entry) => {
                        const isSelected = isArmed && dirStep === entry.step;
                        return (
                          <div
                            key={entry.step}
                            class={`mobile-swipe-hud-dir-target-row${isSelected ? ' is-selected' : ''}`}
                            data-step={String(entry.step)}
                            data-selected={isSelected ? 'true' : 'false'}
                          >
                            <span class="mobile-swipe-hud-step-badge">{entry.step}</span>
                            <span
                              class={`mobile-swipe-hud-dir-target${isSelected ? ' is-selected' : ''}`}
                              data-testid={
                                entry.step === 1
                                  ? `mobile-swipe-hud-dir-target-${item.dir}`
                                  : `mobile-swipe-hud-dir-target-${item.dir}-${entry.step}`
                              }
                              data-step={String(entry.step)}
                              data-selected={isSelected ? 'true' : 'false'}
                              data-available="true"
                            >
                              <MobileSwipeTargetLabel label={entry.label} serverName={entry.serverName} />
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )
                )}
              </div>
            );
          })}
        </div>

        <div class="mobile-swipe-hud-footer">
          <div class="mobile-swipe-hud-bar-track">
            <div
              class="mobile-swipe-hud-bar-fill"
              data-testid="mobile-swipe-hud-progress-bar"
              style={{ width: `${pct}%` }}
            />
          </div>
          <div class="mobile-swipe-hud-hint" data-testid="mobile-swipe-hud-hint">
            {progress.armed
              ? (activeStep > 1
                ? t('mobile_gesture.hud.release_to_switch_step', {
                  step: activeStep,
                  defaultValue: `Release to switch (L${activeStep})`,
                })
                : t('mobile_gesture.hud.release_to_switch', { defaultValue: 'Release to switch' }))
              : t('mobile_gesture.hud.drag_to_threshold', { defaultValue: 'Drag past threshold to switch' })}
          </div>
        </div>
      </div>
    </div>
  );
}

export interface MobileSwipeHudOverlayHandle {
  setProgress: (next: MobileNavigationGestureProgress | null) => void;
  commitPreviewTab: () => void;
}

export interface MobileSwipeHudOverlayProps {
  navInputRef: RefObject<Omit<MobileSwipeTargetResolutionInput, 'verticalMaxSteps' | 'horizontalMaxSteps'>>;
}

function resolveDirectEdge(progress: MobileNavigationGestureProgress) {
  const directAction = progress.swipeAction
    ?? (progress.action === 'tabNext' || progress.action === 'tabPrev'
      ? progress.action
      : (progress.dx < 0 ? 'tabNext' : (progress.dx > 0 ? 'tabPrev' : null)));
  if (!directAction) return null;
  const isNext = directAction === 'tabNext';
  return {
    directAction,
    edge: isNext ? ('right' as const) : ('left' as const),
    targetDir: isNext ? ('right' as const) : ('left' as const),
  };
}

/**
 * Isolated swipe HUD wrapper owning gesture progress state so 120Hz `touchmove` updates
 * never re-render `App()`, and `direct_horizontal` updates DOM style/attributes via refs.
 */
export const MobileSwipeHudOverlay = memo(
  forwardRef<MobileSwipeHudOverlayHandle, MobileSwipeHudOverlayProps>(function MobileSwipeHudOverlay({ navInputRef }, ref) {
    const { t } = useTranslation();
    const [progress, setProgressState] = useState<MobileNavigationGestureProgress | null>(null);
    const activeDirectRef = useRef<{
      edge: 'left' | 'right';
      action: 'tabNext' | 'tabPrev';
      targetLabel: string;
      serverBadge: string | null;
    } | null>(null);
    const directRootRef = useRef<HTMLDivElement | null>(null);
    const directIndicatorRef = useRef<HTMLDivElement | null>(null);
    const committedClearRef = useRef(false);

    const resolveTargetsFor = useCallback((p: MobileNavigationGestureProgress): MobileSwipeTargets | null => {
      const navInput = navInputRef.current;
      if (!navInput) return null;
      return resolveMobileSwipeTargets({
        ...navInput,
        verticalMaxSteps: p.verticalMaxSteps,
        horizontalMaxSteps: p.horizontalMaxSteps,
      });
    }, [navInputRef]);

    const syncPreview = useCallback((next: MobileNavigationGestureProgress | null, targets?: MobileSwipeTargets | null) => {
      if (!next) {
        const committed = committedClearRef.current;
        committedClearRef.current = false;
        setMobileSwipePreviewTab(null, false, { committed });
        return;
      }
      committedClearRef.current = false;
      const preview = resolveMobileSwipePreviewTarget(next, targets ?? resolveTargetsFor(next));
      setMobileSwipePreviewTab(preview.tabKey, preview.armed);
    }, [resolveTargetsFor]);

    const commitPreviewTab = useCallback(() => {
      committedClearRef.current = true;
      setMobileSwipePreviewTab(null, false, { committed: true });
    }, []);

    useEffect(() => () => {
      committedClearRef.current = false;
      setMobileSwipePreviewTab(null, false);
    }, []);

    const setProgress = useCallback((next: MobileNavigationGestureProgress | null) => {
      const nextTargets = next ? resolveTargetsFor(next) : null;
      syncPreview(next, nextTargets);
      if (
        next?.mode === 'direct_horizontal'
        && activeDirectRef.current
        && directRootRef.current
        && directIndicatorRef.current
      ) {
        const direct = resolveDirectEdge(next);
        if (direct && direct.edge === activeDirectRef.current.edge && direct.directAction === activeDirectRef.current.action) {
          const hasTargetSlot = Boolean(nextTargets && Object.prototype.hasOwnProperty.call(nextTargets, direct.targetDir));
          const targetEntries = hasTargetSlot ? normalizeDirectionTargets(nextTargets?.[direct.targetDir]) : [];
          if (!(hasTargetSlot && targetEntries.length === 0)) {
            const firstEntry = targetEntries[0];
            const isNext = direct.directAction === 'tabNext';
            const nextLabel = firstEntry?.label
              ?? t(isNext ? 'mobile_gesture.hud.right' : 'mobile_gesture.hud.left', {
                defaultValue: isNext ? 'Next Session' : 'Previous Session',
              });
            const nextServerBadge = splitMobileSwipeSessionLabel(nextLabel, firstEntry?.serverName).serverBadge;
            if (
              nextLabel === activeDirectRef.current.targetLabel
              && nextServerBadge === activeDirectRef.current.serverBadge
            ) {
              const clampedProgress = Math.max(0, Math.min(1, next.progress));
              const pct = Math.round(clampedProgress * 100);
              const pullOffsetPx = (clampedProgress * 20).toFixed(1);
              const armedStr = next.armed ? 'true' : 'false';
              const stepStr = String(next.step);
              const pctStr = String(pct);

              const root = directRootRef.current;
              root.classList.toggle('is-armed', Boolean(next.armed));
              root.setAttribute('data-direction', next.direction ?? direct.edge);
              root.setAttribute('data-armed', armedStr);
              root.setAttribute('data-step', stepStr);
              root.setAttribute('data-progress', pctStr);

              const ind = directIndicatorRef.current;
              ind.classList.toggle('is-armed', Boolean(next.armed));
              ind.setAttribute('data-armed', armedStr);
              ind.setAttribute('data-progress', pctStr);
              ind.style.setProperty('--mobile-swipe-pull', `${pullOffsetPx}px`);
              ind.style.setProperty('--mobile-swipe-progress', String(clampedProgress));
              return;
            }
          }
        }
      }
      setProgressState(next);
    }, [resolveTargetsFor, syncPreview, t]);

    useImperativeHandle(ref, () => ({ setProgress, commitPreviewTab }), [setProgress, commitPreviewTab]);

    if (!progress) {
      activeDirectRef.current = null;
      return null;
    }

    const navInput = navInputRef.current;
    const targets = navInput
      ? resolveMobileSwipeTargets({
        ...navInput,
        verticalMaxSteps: progress.verticalMaxSteps,
        horizontalMaxSteps: progress.horizontalMaxSteps,
      })
      : null;

    if (progress.mode === 'direct_horizontal') {
      const direct = resolveDirectEdge(progress);
      if (!direct) {
        activeDirectRef.current = null;
        return null;
      }
      const hasTargetSlot = Boolean(targets && Object.prototype.hasOwnProperty.call(targets, direct.targetDir));
      const targetEntries = hasTargetSlot ? normalizeDirectionTargets(targets?.[direct.targetDir]) : [];
      if (hasTargetSlot && targetEntries.length === 0) {
        activeDirectRef.current = null;
        return null;
      }

      const isNext = direct.directAction === 'tabNext';
      const firstEntry = targetEntries[0];
      const targetLabel = firstEntry?.label
        ?? t(isNext ? 'mobile_gesture.hud.right' : 'mobile_gesture.hud.left', {
          defaultValue: isNext ? 'Next Session' : 'Previous Session',
        });
      const { serverBadge } = splitMobileSwipeSessionLabel(targetLabel, firstEntry?.serverName);
      const hasServer = Boolean(serverBadge && (
        serverBadge.startsWith('(') && serverBadge.endsWith(')')
          ? serverBadge.slice(1, -1).trim()
          : serverBadge.trim()
      ));
      const clampedProgress = Math.max(0, Math.min(1, progress.progress));
      const pct = Math.round(clampedProgress * 100);
      const pullOffsetPx = (clampedProgress * 20).toFixed(1);
      activeDirectRef.current = { edge: direct.edge, action: direct.directAction, targetLabel, serverBadge };

      return (
        <div
          ref={directRootRef}
          class={`mobile-swipe-hud is-direct is-${direct.edge}${progress.armed ? ' is-armed' : ''}`}
          data-testid="mobile-swipe-hud"
          data-mode="direct_horizontal"
          data-direction={progress.direction ?? direct.edge}
          data-edge={direct.edge}
          data-action={direct.directAction}
          data-armed={progress.armed ? 'true' : 'false'}
          data-step={String(progress.step)}
          data-progress={String(pct)}
          aria-hidden="true"
        >
          <div
            ref={directIndicatorRef}
            class={`mobile-swipe-edge-indicator is-${direct.edge}${progress.armed ? ' is-armed' : ''}${hasServer ? ' has-server' : ''}`}
            data-testid="mobile-swipe-edge-indicator"
            data-edge={direct.edge}
            data-action={direct.directAction}
            data-armed={progress.armed ? 'true' : 'false'}
            data-progress={String(pct)}
            style={{
              '--mobile-swipe-pull': `${pullOffsetPx}px`,
              '--mobile-swipe-progress': String(clampedProgress),
            } as Record<string, string>}
          >
            {direct.edge === 'left' && (
              <span class="mobile-swipe-edge-arrow" data-testid="mobile-swipe-edge-arrow" aria-hidden="true">←</span>
            )}
            <span
              class={`mobile-swipe-edge-label${hasServer ? ' has-server' : ''}`}
              data-testid="mobile-swipe-edge-label"
            >
              <MobileSwipeTargetLabel label={targetLabel} serverName={firstEntry?.serverName} stacked />
            </span>
            {direct.edge === 'right' && (
              <span class="mobile-swipe-edge-arrow" data-testid="mobile-swipe-edge-arrow" aria-hidden="true">→</span>
            )}
          </div>
        </div>
      );
    }

    activeDirectRef.current = null;
    return <MobileSwipeHud progress={progress} targets={targets} />;
  }),
);
