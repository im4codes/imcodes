import { tPcApp, type PcAppLocale } from './i18n.js';
import { escapeHtml, WELCOME_SUBMIT_ORIGIN } from './server-prompt.js';

export const RENDERER_CRASH_WINDOW_MS = 60_000;
export const RENDERER_CRASH_MAX_AUTO_RELOADS = 3;
export const RENDERER_CRASH_RETRY_DELAYS_MS = [300, 1_500, 4_000] as const;

export const LOAD_FAIL_MAX_AUTO_RETRIES = 3;
export const LOAD_FAIL_RETRY_DELAYS_MS = [1_500, 4_000, 8_000] as const;
export const LOAD_FAIL_BUNDLE_FALLBACK_DELAY_MS = 300;

export const HEALTHY_RESET_MS = 15_000;
export const GPU_PROBE_TIMEOUT_MS = 2_500;

export const RECOVERY_RELOAD_PATH = '/recover-reload';
export const RECOVERY_SERVERS_PATH = '/recover-servers';

export type PcAppRecoveryTrigger = 'gpu-gone' | 'power-resume' | 'screen-unlock';
export type RecoveryPageKind = 'crashed' | 'load-failed';

export interface RenderProcessGoneDetails {
  reason?: string;
  exitCode?: number;
}

export interface DidFailLoadParams {
  errorCode: number;
  errorDescription?: string;
  validatedURL?: string;
  isMainFrame?: boolean;
  invalidatedActiveBundle: boolean;
}

export interface RecoveryWindowLike {
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void> | void;
  webContents: {
    getURL(): string;
    reload(): void;
    reloadIgnoringCache(): void;
    isCrashed?(): boolean;
    invalidate?(): void;
    executeJavaScript?(code: string, userGesture?: boolean): Promise<unknown>;
  };
}

export interface RecoveryTimerHandle {
  unref?: () => void;
}

export interface BuildRecoveryDataUrlOptions {
  locale: PcAppLocale;
  kind: RecoveryPageKind;
  origin?: string | null;
  detail?: string;
  theme?: 'dark' | 'light';
}

export function buildRecoveryDataUrl(options: BuildRecoveryDataUrlOptions): string {
  const { locale, kind, origin, detail, theme = 'dark' } = options;
  const isLight = theme === 'light';
  const bg = isLight ? '#f8fafc' : '#0a0e1a';
  const cardBg = isLight ? '#ffffff' : '#111827';
  const border = isLight ? '#e2e8f0' : 'rgba(148, 163, 184, 0.22)';
  const fg = isLight ? '#0f172a' : '#e2e8f0';
  const muted = isLight ? '#475569' : '#94a3b8';
  const primaryBg = isLight ? '#0284c7' : '#0ea5e9';
  const primaryFg = '#ffffff';
  const secondaryBg = isLight ? '#f1f5f9' : 'rgba(148, 163, 184, 0.14)';

  const title = tPcApp(locale, kind === 'crashed' ? 'recovery.titleCrashed' : 'recovery.titleLoadFailed');
  const body = tPcApp(locale, kind === 'crashed' ? 'recovery.bodyCrashed' : 'recovery.bodyLoadFailed');
  const reloadLabel = tPcApp(locale, 'recovery.reloadButton');
  const switchLabel = tPcApp(locale, 'recovery.switchServerButton');
  const reasonLabel = tPcApp(locale, 'recovery.reasonLabel');

  const safeTitle = escapeHtml(title);
  const safeBody = escapeHtml(body);
  const safeReload = escapeHtml(reloadLabel);
  const safeSwitch = escapeHtml(switchLabel);
  const safeOrigin = origin ? escapeHtml(origin) : '';
  const trimmedDetail = typeof detail === 'string' ? detail.trim().slice(0, 240) : '';
  const safeDetail = trimmedDetail ? escapeHtml(trimmedDetail) : '';
  const safeReasonLabel = escapeHtml(reasonLabel);

  const metaParts: string[] = [];
  if (safeOrigin) {
    metaParts.push(`<div class="meta-line">${safeOrigin}</div>`);
  }
  if (safeDetail) {
    metaParts.push(`<div class="meta-line">${safeReasonLabel}: ${safeDetail}</div>`);
  }
  const metaHtml = metaParts.length > 0 ? `<div class="meta">${metaParts.join('')}</div>` : '';

  const html = `<!doctype html>
<html lang="${escapeHtml(locale)}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    min-height: 100%;
    background: ${bg};
    color: ${fg};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .card {
    width: 100%;
    max-width: 460px;
    background: ${cardBg};
    border: 1px solid ${border};
    border-radius: 14px;
    padding: 28px 24px;
    box-shadow: 0 18px 48px rgba(0, 0, 0, ${isLight ? '0.08' : '0.35'});
  }
  h1 {
    margin: 0 0 10px;
    font-size: 18px;
    line-height: 1.35;
    font-weight: 600;
  }
  p {
    margin: 0 0 18px;
    font-size: 13px;
    line-height: 1.55;
    color: ${muted};
  }
  .meta {
    margin: 0 0 20px;
    padding: 10px 12px;
    border-radius: 8px;
    background: ${secondaryBg};
    border: 1px solid ${border};
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    line-height: 1.5;
    color: ${muted};
    word-break: break-all;
  }
  .actions {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
  }
  a.btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 9px 16px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
  }
  a.primary {
    background: ${primaryBg};
    color: ${primaryFg};
  }
  a.secondary {
    background: ${secondaryBg};
    color: ${fg};
    border: 1px solid ${border};
  }
</style>
</head>
<body>
  <main class="card">
    <h1>${safeTitle}</h1>
    <p>${safeBody}</p>
    ${metaHtml}
    <div class="actions">
      <a class="btn primary" href="${WELCOME_SUBMIT_ORIGIN}${RECOVERY_RELOAD_PATH}">${safeReload}</a>
      <a class="btn secondary" href="${WELCOME_SUBMIT_ORIGIN}${RECOVERY_SERVERS_PATH}">${safeSwitch}</a>
    </div>
  </main>
</body>
</html>`;

  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export interface PcAppWindowRecoveryDeps {
  getWindow: () => RecoveryWindowLike | null;
  getActiveOrigin: () => string | null;
  currentTrustedOrigin: () => string | null;
  getLocale: () => PcAppLocale;
  getTheme: () => 'dark' | 'light';
  loadWelcomeScreen: () => Promise<void> | void;
  setBypassLocalBundleOnce: (bypass: boolean) => void;
  log?: (message: string) => void;
  now?: () => number;
  setTimeoutImpl?: (cb: () => void, ms: number) => RecoveryTimerHandle;
  clearTimeoutImpl?: (handle: RecoveryTimerHandle) => void;
}

export interface RecoveryReloadRejectedParams {
  epoch: number;
  targetOrigin: string | null;
  targetUrl: string | null;
  error: unknown;
}

export interface PcAppWindowRecovery {
  isRecoveryPageActive: () => boolean;
  getNavigationEpoch: () => number;
  getRecoveryTargetUrl: () => string | null;
  getRecoveryTargetOrigin: () => string | null;
  getLastKnownTrustedUrl: () => string | null;
  noteNavigation: () => void;
  onServerSelected: (origin: string) => void;
  onWelcomeScreenLoaded: () => void;
  onExplicitNavigationOrReload: () => number;
  onRecoveryReloadRejected: (params: RecoveryReloadRejectedParams) => void;
  onRenderProcessGone: (details?: RenderProcessGoneDetails) => void;
  onDidFailLoad: (params: DidFailLoadParams) => void;
  onDidFinishLoad: () => void;
  recoverMainWindowIfNeeded: (trigger: PcAppRecoveryTrigger, reason?: string) => Promise<void>;
  onWindowClosed: () => void;
  dispose: () => void;
}

function isSameHttpOrigin(rawUrl: string, origin: string): boolean {
  if (!rawUrl || !origin) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.origin === origin;
  } catch {
    return false;
  }
}

export function createPcAppWindowRecovery(deps: PcAppWindowRecoveryDeps): PcAppWindowRecovery {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimeoutImpl ?? ((cb, ms) => setTimeout(cb, ms) as unknown as RecoveryTimerHandle);
  const clearTimer = deps.clearTimeoutImpl ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const log = deps.log ?? (() => {});

  let disposed = false;
  let navigationEpoch = 0;
  let lastKnownTrustedUrl: string | null = null;
  let lastKnownTrustedOrigin: string | null = null;
  let recoveryPageActive = false;
  let recoveryTargetUrl: string | null = null;
  let recoveryTargetOrigin: string | null = null;

  let crashTimestamps: number[] = [];
  let loadFailCount = 0;

  let retryTimer: RecoveryTimerHandle | null = null;
  let healthyTimer: RecoveryTimerHandle | null = null;
  let probeTimer: RecoveryTimerHandle | null = null;
  let activeProbeCancel: (() => void) | null = null;
  let probeGeneration = 0;

  const cancelRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
  };

  const cancelHealthyTimer = () => {
    if (healthyTimer !== null) {
      clearTimer(healthyTimer);
      healthyTimer = null;
    }
  };

  const cancelProbeTimer = () => {
    probeGeneration += 1;
    if (probeTimer !== null) {
      clearTimer(probeTimer);
      probeTimer = null;
    }
    const cancel = activeProbeCancel;
    activeProbeCancel = null;
    cancel?.();
  };

  const cancelAllTimers = () => {
    cancelRetryTimer();
    cancelHealthyTimer();
    cancelProbeTimer();
  };

  const pruneCrashWindow = (ts: number) => {
    const cutoff = ts - RENDERER_CRASH_WINDOW_MS;
    crashTimestamps = crashTimestamps.filter((entry) => entry >= cutoff);
  };

  const getLiveWindow = (): RecoveryWindowLike | null => {
    if (disposed) return null;
    const win = deps.getWindow();
    if (!win || win.isDestroyed()) return null;
    return win;
  };

  const showRecoveryPage = (
    kind: RecoveryPageKind,
    detail?: string,
    explicitTarget?: { targetOrigin?: string | null; targetUrl?: string | null },
  ) => {
    const win = getLiveWindow();
    if (!win) return;
    cancelRetryTimer();
    cancelHealthyTimer();
    cancelProbeTimer();
    const activeOrigin = deps.getActiveOrigin();
    const resolvedOrigin = explicitTarget && explicitTarget.targetOrigin !== undefined
      ? explicitTarget.targetOrigin
      : (activeOrigin ?? lastKnownTrustedOrigin);
    recoveryTargetOrigin = resolvedOrigin;
    if (explicitTarget && explicitTarget.targetUrl !== undefined) {
      recoveryTargetUrl = explicitTarget.targetUrl;
    } else {
      recoveryTargetUrl = resolvedOrigin
        ? (lastKnownTrustedOrigin === resolvedOrigin && lastKnownTrustedUrl ? lastKnownTrustedUrl : resolvedOrigin)
        : null;
    }
    recoveryPageActive = true;
    const url = buildRecoveryDataUrl({
      locale: deps.getLocale(),
      kind,
      origin: resolvedOrigin,
      detail,
      theme: deps.getTheme(),
    });
    log(`[pc-app recovery] showing recovery page kind=${kind} origin=${resolvedOrigin ?? 'welcome'} detail=${detail ?? ''}`);
    void Promise.resolve(win.loadURL(url)).catch((err) => {
      log(`[pc-app recovery] failed to load recovery page: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  const performTargetReload = (options?: { ignoreCache?: boolean; bypassLocalBundleOnce?: boolean }) => {
    const win = getLiveWindow();
    if (!win) return;
    const activeOrigin = deps.getActiveOrigin();
    if (options?.bypassLocalBundleOnce) {
      deps.setBypassLocalBundleOnce(true);
    }
    if (!activeOrigin) {
      void Promise.resolve(deps.loadWelcomeScreen()).catch((err) => {
        log(`[pc-app recovery] welcome reload failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }
    const currentUrl = typeof win.webContents.getURL === 'function' ? win.webContents.getURL() : '';
    const sameOriginHttp = isSameHttpOrigin(currentUrl, activeOrigin);
    if (sameOriginHttp) {
      if (options?.ignoreCache) {
        win.webContents.reloadIgnoringCache();
      } else {
        win.webContents.reload();
      }
      return;
    }
    const targetUrl =
      lastKnownTrustedOrigin === activeOrigin && lastKnownTrustedUrl && isSameHttpOrigin(lastKnownTrustedUrl, activeOrigin)
        ? lastKnownTrustedUrl
        : activeOrigin;
    void Promise.resolve(win.loadURL(targetUrl)).catch((err) => {
      log(`[pc-app recovery] loadURL failed for ${targetUrl}: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  const scheduleTimer = (delayMs: number, action: () => void) => {
    cancelRetryTimer();
    const handle = setTimer(() => {
      retryTimer = null;
      if (disposed) return;
      action();
    }, delayMs);
    handle?.unref?.();
    retryTimer = handle;
  };

  const noteNavigation = () => {
    if (disposed) return;
    const trusted = deps.currentTrustedOrigin();
    const win = getLiveWindow();
    if (!trusted || !win) return;
    const currentUrl = typeof win.webContents.getURL === 'function' ? win.webContents.getURL() : '';
    if (isSameHttpOrigin(currentUrl, trusted)) {
      lastKnownTrustedOrigin = trusted;
      lastKnownTrustedUrl = currentUrl;
    }
  };

  const onServerSelected = (origin: string) => {
    navigationEpoch += 1;
    cancelAllTimers();
    recoveryPageActive = false;
    recoveryTargetOrigin = null;
    recoveryTargetUrl = null;
    lastKnownTrustedOrigin = origin;
    lastKnownTrustedUrl = origin;
    crashTimestamps = [];
    loadFailCount = 0;
  };

  const onWelcomeScreenLoaded = () => {
    navigationEpoch += 1;
    cancelAllTimers();
    recoveryPageActive = false;
    recoveryTargetOrigin = null;
    recoveryTargetUrl = null;
    lastKnownTrustedOrigin = null;
    lastKnownTrustedUrl = null;
    crashTimestamps = [];
    loadFailCount = 0;
  };

  const onExplicitNavigationOrReload = (): number => {
    navigationEpoch += 1;
    cancelAllTimers();
    recoveryPageActive = false;
    crashTimestamps = [];
    loadFailCount = 0;
    return navigationEpoch;
  };

  const onRecoveryReloadRejected = (params: RecoveryReloadRejectedParams) => {
    if (disposed || params.epoch !== navigationEpoch) return;
    if (!getLiveWindow()) return;
    const activeOrigin = deps.getActiveOrigin();
    // If did-fail-load already scheduled a bounded retry and activeOrigin is still bound
    // to the target server, keep that retry chain intact. Otherwise (no did-fail-load or
    // trust rollback cleared activeOrigin), restore the actionable recovery page immediately
    // with the original target preserved so Reload / Switch Server stay available.
    if (
      retryTimer !== null &&
      params.targetOrigin !== null &&
      activeOrigin === params.targetOrigin
    ) {
      return;
    }
    const detail = params.error instanceof Error ? params.error.message : String(params.error);
    log(`[pc-app recovery] explicit recovery reload rejected origin=${params.targetOrigin ?? 'welcome'} detail=${detail}`);
    showRecoveryPage('load-failed', detail, {
      targetOrigin: params.targetOrigin,
      targetUrl: params.targetUrl,
    });
  };

  const onRenderProcessGone = (details?: RenderProcessGoneDetails) => {
    if (disposed) return;
    const reason = details?.reason;
    const exitCode = details?.exitCode;
    if (reason === 'clean-exit') {
      log('[pc-app recovery] render-process-gone ignored (clean-exit)');
      return;
    }
    const win = getLiveWindow();
    if (!win) return;

    cancelHealthyTimer();
    cancelProbeTimer();

    const ts = now();
    pruneCrashWindow(ts);
    crashTimestamps.push(ts);
    const count = crashTimestamps.length;
    const detail = [
      reason || 'unknown',
      typeof exitCode === 'number' ? `exitCode=${exitCode}` : '',
    ].filter(Boolean).join(', ');
    log(`[pc-app recovery] render-process-gone #${count}/${RENDERER_CRASH_MAX_AUTO_RELOADS}: ${detail}`);

    if (count > RENDERER_CRASH_MAX_AUTO_RELOADS) {
      showRecoveryPage('crashed', detail);
      return;
    }

    const delayMs = RENDERER_CRASH_RETRY_DELAYS_MS[Math.min(count - 1, RENDERER_CRASH_RETRY_DELAYS_MS.length - 1)]!;
    scheduleTimer(delayMs, () => {
      performTargetReload();
    });
  };

  const onDidFailLoad = (params: DidFailLoadParams) => {
    if (disposed) return;
    if (params.isMainFrame === false || params.errorCode === -3) return;
    const activeOrigin = deps.getActiveOrigin();
    if (!activeOrigin) return;
    if (typeof params.validatedURL === 'string' && params.validatedURL) {
      if (!isSameHttpOrigin(params.validatedURL, activeOrigin)) return;
    }
    if (!getLiveWindow()) return;

    cancelHealthyTimer();
    cancelProbeTimer();

    loadFailCount += 1;
    const detail = [
      params.errorDescription?.trim() || '',
      `(${params.errorCode})`,
    ].filter(Boolean).join(' ');
    log(`[pc-app recovery] did-fail-load #${loadFailCount}/${LOAD_FAIL_MAX_AUTO_RETRIES}: ${detail} bundleInvalidated=${params.invalidatedActiveBundle}`);

    if (loadFailCount > LOAD_FAIL_MAX_AUTO_RETRIES) {
      showRecoveryPage('load-failed', detail);
      return;
    }

    const shouldFastFallback = params.invalidatedActiveBundle && loadFailCount === 1;
    const delayMs = shouldFastFallback
      ? LOAD_FAIL_BUNDLE_FALLBACK_DELAY_MS
      : LOAD_FAIL_RETRY_DELAYS_MS[Math.min(loadFailCount - 1, LOAD_FAIL_RETRY_DELAYS_MS.length - 1)]!;

    scheduleTimer(delayMs, () => {
      performTargetReload({
        ignoreCache: shouldFastFallback,
        bypassLocalBundleOnce: shouldFastFallback,
      });
    });
  };

  const onDidFinishLoad = () => {
    if (disposed) return;
    if (recoveryPageActive) return;
    const win = getLiveWindow();
    if (!win) return;
    const currentUrl = typeof win.webContents.getURL === 'function' ? win.webContents.getURL() : '';
    if (currentUrl.startsWith('chrome-error://')) return;
    noteNavigation();
    cancelRetryTimer();
    cancelHealthyTimer();
    const handle = setTimer(() => {
      healthyTimer = null;
      if (disposed || recoveryPageActive) return;
      crashTimestamps = [];
      loadFailCount = 0;
    }, HEALTHY_RESET_MS);
    handle?.unref?.();
    healthyTimer = handle;
  };

  const recoverMainWindowIfNeeded = async (trigger: PcAppRecoveryTrigger, reason?: string): Promise<void> => {
    const win = getLiveWindow();
    if (!win) return;
    log(`[pc-app recovery] recoverMainWindowIfNeeded trigger=${trigger} reason=${reason ?? ''}`);

    if (win.webContents.isCrashed?.()) {
      onRenderProcessGone({ reason: reason || trigger });
      return;
    }

    try {
      win.webContents.invalidate?.();
    } catch {
      // Ignore invalidate errors on transitional webContents.
    }

    if (trigger !== 'gpu-gone') return;
    if (!deps.currentTrustedOrigin()) return;
    if (retryTimer !== null || recoveryPageActive) return;
    const execJs = win.webContents.executeJavaScript;
    if (typeof execJs !== 'function') return;

    cancelProbeTimer();
    const gen = probeGeneration;
    let settled = false;
    let myTimer: RecoveryTimerHandle | null = null;

    await new Promise<void>((resolve) => {
      const finish = (shouldRecover: boolean, probeDetail?: string) => {
        if (settled) return;
        settled = true;
        if (myTimer !== null) {
          clearTimer(myTimer);
          myTimer = null;
        }
        if (gen !== probeGeneration) {
          resolve();
          return;
        }
        probeTimer = null;
        activeProbeCancel = null;
        if (shouldRecover && !disposed && retryTimer === null && !recoveryPageActive) {
          onRenderProcessGone({ reason: probeDetail || reason || 'gpu-gone' });
        }
        resolve();
      };

      activeProbeCancel = () => finish(false);
      myTimer = setTimer(() => {
        finish(true, 'gpu-probe-timeout');
      }, GPU_PROBE_TIMEOUT_MS);
      myTimer?.unref?.();
      probeTimer = myTimer;

      void Promise.resolve(execJs.call(win.webContents, 'document.readyState', true)).then(
        () => finish(false),
        (err) => finish(true, `gpu-probe-failed:${err instanceof Error ? err.message : String(err)}`),
      );
    });
  };

  const onWindowClosed = () => {
    navigationEpoch += 1;
    cancelAllTimers();
    recoveryPageActive = false;
  };

  const dispose = () => {
    disposed = true;
    navigationEpoch += 1;
    cancelAllTimers();
    recoveryPageActive = false;
  };

  return {
    isRecoveryPageActive: () => recoveryPageActive,
    getNavigationEpoch: () => navigationEpoch,
    getRecoveryTargetUrl: () => recoveryTargetUrl,
    getRecoveryTargetOrigin: () => recoveryTargetOrigin,
    getLastKnownTrustedUrl: () => lastKnownTrustedUrl,
    noteNavigation,
    onServerSelected,
    onWelcomeScreenLoaded,
    onExplicitNavigationOrReload,
    onRecoveryReloadRejected,
    onRenderProcessGone,
    onDidFailLoad,
    onDidFinishLoad,
    recoverMainWindowIfNeeded,
    onWindowClosed,
    dispose,
  };
}
