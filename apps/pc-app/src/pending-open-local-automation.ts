import {
  LOCAL_AUTOMATION_OPEN_EVENT,
  LOCAL_AUTOMATION_OPEN_PENDING_KEY,
} from './shared-local-automation.js';

export interface PendingOpenWindowLike {
  isDestroyed(): boolean;
  webContents: {
    executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
  };
}

export type PendingOpenClearReason =
  | 'server_selected'
  | 'welcome'
  | 'renderer_gone'
  | 'closed'
  | 'dispose';

export interface PendingOpenLocalAutomationController {
  request(win: PendingOpenWindowLike | null, origin: string | null): 'dispatched' | 'queued' | 'ignored';
  onDidFinishLoad(win: PendingOpenWindowLike, origin: string | null): boolean;
  onDidNavigate(win: PendingOpenWindowLike, origin: string | null): void;
  clear(reason?: PendingOpenClearReason, win?: PendingOpenWindowLike): void;
  hasPending(): boolean;
}

/**
 * Build the renderer snippet that sets a pending flag before dispatching
 * `LOCAL_AUTOMATION_OPEN_EVENT`, so cold-start clicks survive even when the
 * web app's `useEffect` listener or auth state finishes after `did-finish-load`.
 */
export function buildOpenLocalAutomationScript(
  eventName: string = LOCAL_AUTOMATION_OPEN_EVENT,
  pendingKey: string = LOCAL_AUTOMATION_OPEN_PENDING_KEY,
): string {
  return `window[${JSON.stringify(pendingKey)}] = true; window.dispatchEvent(new CustomEvent(${JSON.stringify(eventName)}));`;
}

/**
 * Retain a single pending "open Local Automation" request scoped to the exact
 * `(window, trustedOrigin)` pair until `did-finish-load` fires, and clear it on
 * server switch, cross-origin navigation, renderer crash, window close, or dispose.
 */
export function createPendingOpenLocalAutomationController(
  getMainWindow: () => PendingOpenWindowLike | null,
  getCurrentTrustedOrigin: () => string | null,
): PendingOpenLocalAutomationController {
  let pending: { win: PendingOpenWindowLike; origin: string } | null = null;
  let loadedFor: { win: PendingOpenWindowLike; origin: string } | null = null;

  const dispatch = (win: PendingOpenWindowLike): void => {
    void win.webContents
      .executeJavaScript?.(buildOpenLocalAutomationScript(), true)
      ?.catch(() => {});
  };

  return {
    request(win, origin) {
      if (
        !win
        || win.isDestroyed()
        || !origin
        || getMainWindow() !== win
        || getCurrentTrustedOrigin() !== origin
      ) {
        return 'ignored';
      }
      if (loadedFor?.win === win && loadedFor.origin === origin) {
        pending = null;
        dispatch(win);
        return 'dispatched';
      }
      pending = { win, origin };
      return 'queued';
    },

    onDidFinishLoad(win, origin) {
      loadedFor = origin && !win.isDestroyed() ? { win, origin } : null;
      if (!pending) return false;
      if (
        pending.win !== win
        || pending.win.isDestroyed()
        || getMainWindow() !== win
        || !origin
        || pending.origin !== origin
        || getCurrentTrustedOrigin() !== origin
      ) {
        pending = null;
        return false;
      }
      const target = pending;
      pending = null;
      dispatch(target.win);
      return true;
    },

    onDidNavigate(_win, origin) {
      loadedFor = null;
      if (pending && pending.origin !== origin) {
        pending = null;
      }
    },

    clear(reason, win) {
      if (reason === 'closed' && win) {
        if (loadedFor?.win === win) loadedFor = null;
        if (pending?.win === win) pending = null;
        return;
      }
      loadedFor = null;
      pending = null;
    },

    hasPending() {
      return pending !== null;
    },
  };
}
