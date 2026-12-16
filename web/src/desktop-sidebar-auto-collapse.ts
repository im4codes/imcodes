export const DESKTOP_SIDEBAR_AUTO_COLLAPSE_WIDTH = 1050;
export const DESKTOP_SUBSESSION_AUTO_OPEN_MAX_WIDTH = 1300;

export interface DesktopSidebarState {
  readonly manualCollapsed: boolean;
  readonly autoCollapsed: boolean;
  readonly narrowManualOpen: boolean;
}

/** Reads the current desktop layout viewport width for sidebar auto-collapse. */
export function getDesktopSidebarViewportWidth(): number | undefined {
  if (typeof window === 'undefined') return undefined;
  if (Number.isFinite(window.innerWidth) && window.innerWidth > 0) {
    return window.innerWidth;
  }
  const vvWidth = window.visualViewport?.width;
  if (typeof vvWidth === 'number' && Number.isFinite(vvWidth) && vvWidth > 0) {
    return vvWidth;
  }
  return undefined;
}

/** Returns true only for valid non-mobile viewports at or below 1050px. */
export function isDesktopSidebarNarrowViewport(width: number | null | undefined, isMobile: boolean): boolean {
  if (isMobile) return false;
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) return false;
  return width <= DESKTOP_SIDEBAR_AUTO_COLLAPSE_WIDTH;
}

/** Returns true only for valid non-mobile viewports at or below 1300px where sub-sessions should not auto-open. */
export function shouldSuppressDesktopSubSessionAutoOpen(width: number | null | undefined, isMobile: boolean): boolean {
  if (isMobile) return false;
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) return false;
  return width <= DESKTOP_SUBSESSION_AUTO_OPEN_MAX_WIDTH;
}

/** Derives whether the desktop sidebar should currently be collapsed. */
export function isDesktopSidebarCollapsed(state: DesktopSidebarState, isMobile: boolean): boolean {
  if (isMobile) return state.manualCollapsed;
  return state.manualCollapsed || (state.autoCollapsed && !state.narrowManualOpen);
}

/** Creates initial desktop sidebar state from persisted manual preference and current viewport width. */
export function createInitialDesktopSidebarState(
  manualCollapsed: boolean,
  isMobile: boolean,
  width: number | null | undefined,
): DesktopSidebarState {
  const autoCollapsed = isDesktopSidebarNarrowViewport(width, isMobile);
  return {
    manualCollapsed,
    autoCollapsed,
    narrowManualOpen: false,
  };
}

/** Updates desktop sidebar auto-collapse state across window resize or device-layout transitions. */
export function reduceDesktopSidebarResize(
  state: DesktopSidebarState,
  isMobile: boolean,
  width: number | null | undefined,
): DesktopSidebarState {
  const narrow = isDesktopSidebarNarrowViewport(width, isMobile);
  if (!narrow) {
    if (!state.autoCollapsed && !state.narrowManualOpen) return state;
    return {
      manualCollapsed: state.manualCollapsed,
      autoCollapsed: false,
      narrowManualOpen: false,
    };
  }
  if (state.autoCollapsed) {
    return state;
  }
  return {
    manualCollapsed: state.manualCollapsed,
    autoCollapsed: true,
    narrowManualOpen: false,
  };
}

/** Toggles the desktop sidebar when the user explicitly clicks the rail toggle button. */
export function toggleDesktopSidebar(
  state: DesktopSidebarState,
  isMobile: boolean,
  width: number | null | undefined,
): DesktopSidebarState {
  const narrow = isDesktopSidebarNarrowViewport(width, isMobile);
  const currentlyCollapsed = isDesktopSidebarCollapsed(
    {
      manualCollapsed: state.manualCollapsed,
      autoCollapsed: narrow,
      narrowManualOpen: state.narrowManualOpen,
    },
    isMobile,
  );

  if (currentlyCollapsed) {
    return {
      manualCollapsed: false,
      autoCollapsed: narrow,
      narrowManualOpen: narrow,
    };
  }

  return {
    manualCollapsed: true,
    autoCollapsed: narrow,
    narrowManualOpen: false,
  };
}

/** Explicitly opens the desktop sidebar (e.g. clicking a pinned subsession in desktop mode). */
export function openDesktopSidebar(
  state: DesktopSidebarState,
  isMobile: boolean,
  width: number | null | undefined,
): DesktopSidebarState {
  const narrow = isDesktopSidebarNarrowViewport(width, isMobile);
  if (!state.manualCollapsed && state.autoCollapsed === narrow && state.narrowManualOpen === narrow) {
    return state;
  }
  return {
    manualCollapsed: false,
    autoCollapsed: narrow,
    narrowManualOpen: narrow,
  };
}
