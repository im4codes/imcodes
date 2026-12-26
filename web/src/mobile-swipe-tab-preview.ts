/**
 * Fine-grained external store syncing mobile left/right swipe preview state from
 * `MobileSwipeHudOverlay` directly to `SessionTabs` DOM without routing 120Hz
 * `touchmove` updates through `App()` root state or re-rendering tab trees.
 */
import type { MobileNavigationGestureProgress } from './mobile-navigation-gestures.js';
import type { MobileSwipeTargets } from './components/MobileSwipeHud.js';

export interface MobileSwipePreviewTabState {
  readonly tabKey: string | null;
  readonly armed: boolean;
  readonly committed: boolean;
}

type Listener = (state: MobileSwipePreviewTabState) => void;

const EMPTY_STATE: MobileSwipePreviewTabState = {
  tabKey: null,
  armed: false,
  committed: false,
};

let currentState: MobileSwipePreviewTabState = EMPTY_STATE;
const listeners = new Set<Listener>();

export function getMobileSwipePreviewTab(): MobileSwipePreviewTabState {
  return currentState;
}

export function isMobileSwipePreviewActive(): boolean {
  return currentState.tabKey !== null;
}

export function subscribeMobileSwipePreviewTab(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setMobileSwipePreviewTab(
  tabKey: string | null,
  armed: boolean,
  options?: { committed?: boolean },
): void {
  const nextKey = typeof tabKey === 'string' && tabKey.length > 0 ? tabKey : null;
  const nextArmed = Boolean(nextKey && armed);
  const nextCommitted = nextKey === null && Boolean(options?.committed);

  if (
    nextKey === currentState.tabKey
    && nextArmed === currentState.armed
    && (nextKey !== null || nextCommitted === currentState.committed)
  ) {
    return;
  }

  currentState = nextKey === null && !nextCommitted
    ? EMPTY_STATE
    : { tabKey: nextKey, armed: nextArmed, committed: nextCommitted };

  for (const listener of listeners) {
    listener(currentState);
  }
}

export function resolveMobileSwipePreviewTarget(
  progress: MobileNavigationGestureProgress | null,
  targets: MobileSwipeTargets | null,
): { readonly tabKey: string | null; readonly armed: boolean } {
  if (!progress || !targets) {
    return { tabKey: null, armed: false };
  }

  if (progress.mode === 'direct_horizontal') {
    const directAction = progress.swipeAction
      ?? (progress.action === 'tabNext' || progress.action === 'tabPrev'
        ? progress.action
        : (progress.dx < 0 ? 'tabNext' : (progress.dx > 0 ? 'tabPrev' : null)));
    if (!directAction) return { tabKey: null, armed: false };
    const dir: 'left' | 'right' = directAction === 'tabNext' ? 'right' : 'left';
    const entry = targets[dir][0];
    if (!entry) return { tabKey: null, armed: false };
    return { tabKey: entry.id, armed: Boolean(progress.armed) };
  }

  if (
    (progress.direction === 'left' || progress.direction === 'right')
    && progress.armed
    && progress.step > 0
  ) {
    const entry = targets[progress.direction].find((item) => item.step === progress.step);
    if (entry) return { tabKey: entry.id, armed: true };
  }

  return { tabKey: null, armed: false };
}
