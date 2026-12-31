import {
  LOCAL_AUTOMATION_OPEN_EVENT,
  LOCAL_AUTOMATION_OPEN_PENDING_KEY,
} from './shared-local-automation.js';

export interface PendingOpenWindowLike {
  isDestroyed(): boolean;
  webContents: {
    mainFrame?: {
      executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
    } | null;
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
  onDidStartNavigation(
    win: PendingOpenWindowLike,
    url: string | null,
    isInPlace?: boolean,
    isMainFrame?: boolean,
  ): void;
  onDidFinishLoad(win: PendingOpenWindowLike, origin: string | null): boolean;
  onDidNavigate(win: PendingOpenWindowLike, origin: string | null): void;
  clear(reason?: PendingOpenClearReason, win?: PendingOpenWindowLike): void;
  hasPending(): boolean;
}

function extractHttpOrigin(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * Build the renderer snippet that guards execution by `expectedOrigin`, sets a
 * pending flag, and dispatches `LOCAL_AUTOMATION_OPEN_EVENT`, so:
 * - cold-start clicks survive when the web listener or auth settles after `did-finish-load`;
 * - deferred `executeJavaScript` calls from an older server never leak onto a switched origin.
 */
export function buildOpenLocalAutomationScript(
  expectedOrigin: string,
  eventName: string = LOCAL_AUTOMATION_OPEN_EVENT,
  pendingKey: string = LOCAL_AUTOMATION_OPEN_PENDING_KEY,
): string {
  return `if (window.location && window.location.origin === ${JSON.stringify(expectedOrigin)}) { window[${JSON.stringify(pendingKey)}] = true; window.dispatchEvent(new CustomEvent(${JSON.stringify(eventName)})); }`;
}

/**
 * Retain a single pending "open Local Automation" request scoped to the exact
 * `(window, trustedOrigin)` pair until `did-finish-load` fires, invalidate it
 * as soon as main-frame navigation starts or switches origins, and bind script
 * execution to the expected origin (and `mainFrame` when exposed).
 */
export function createPendingOpenLocalAutomationController(
  getMainWindow: () => PendingOpenWindowLike | null,
  getCurrentTrustedOrigin: () => string | null,
): PendingOpenLocalAutomationController {
  let pending: { win: PendingOpenWindowLike; origin: string } | null = null;
  let loadedFor: { win: PendingOpenWindowLike; origin: string } | null = null;

  const dispatch = (win: PendingOpenWindowLike, origin: string): void => {
    const script = buildOpenLocalAutomationScript(origin);
    try {
      const mainFrame = win.webContents.mainFrame;
      if (mainFrame && typeof mainFrame.executeJavaScript === 'function') {
        void mainFrame.executeJavaScript(script, true)?.catch(() => {});
        return;
      }
      void win.webContents.executeJavaScript?.(script, true)?.catch(() => {});
    } catch {
      // Ignore disposed frame/window edge cases.
    }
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
        dispatch(win, origin);
        return 'dispatched';
      }
      pending = { win, origin };
      return 'queued';
    },

    onDidStartNavigation(_win, url, isInPlace, isMainFrame) {
      if (isMainFrame === false || isInPlace === true) return;
      loadedFor = null;
      if (!pending) return;
      const nextOrigin = extractHttpOrigin(url);
      if (nextOrigin !== pending.origin) {
        pending = null;
      }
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
      dispatch(target.win, target.origin);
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
