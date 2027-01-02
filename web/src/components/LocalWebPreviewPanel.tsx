import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { isNative } from '../native.js';
import {
  buildLocalTcpTunnelWsUrl,
  getExpectedUserId,
  normalizeLocalWebPreviewPath,
  requestLocalTcpTunnelTicket,
  subscribeAuthIdentityChange,
} from '../api.js';
import {
  derivePreferredLocalTunnelPorts,
  parseTcpTunnelPort,
} from '@shared/local-tcp-tunnel.js';
import {
  defaultLocalPreviewBookmarkTitle,
  normalizeLocalPreviewBookmarkPath,
  type LocalPreviewBookmark,
} from '@shared/local-preview-bookmarks.js';
import {
  closeLocalTcpTunnel,
  isLocalTcpTunnelSupported,
  navigateLocalTcpTunnel,
  openLocalTcpTunnel,
  subscribeLocalTcpTunnelClosed,
  type OpenedLocalTcpTunnel,
} from '../local-tcp-tunnel.js';
import { useLocalPreviewInputHistory } from '../hooks/useLocalPreviewInputHistory.js';
import { useLocalPreviewBookmarks } from '../hooks/useLocalPreviewBookmarks.js';
import { useMiniApps } from '../hooks/useMiniApps.js';
import { miniAppRecordKey } from '../api/mini-apps.js';
import { DeferredCrossOriginFrame } from '../util/iframe-teardown.js';
import {
  LocalPreviewBookmarkEditorModal,
  LocalPreviewBookmarksView,
  type BookmarkFilterScope,
  type PreviewServerOption,
} from './LocalPreviewBookmarksView.js';
import { MiniAppManageDrawer } from './mini-apps/MiniAppManageDrawer.js';

interface Props {
  serverId: string;
  /** Explicit server target used by launchToken (chat link / unpin) so chat server switches never disturb an active cross-server preview. */
  launchServerId?: string;
  servers?: PreviewServerOption[];
  /** Authoritative online owner-bound standard Daemon targets eligible for remote Mini-App deploy. */
  deployTargetServers?: PreviewServerOption[];
  port?: string | number;
  path?: string;
  launchToken?: number;
  onDraftChange?: (draft: { serverId?: string; port: string; path: string }) => void;
  onClosePanel?: () => void;
  isMobile?: boolean;
  offloaded?: boolean;
}

interface ActivePreview extends OpenedLocalTcpTunnel {
  targetServerId: string;
  targetPort: number;
  targetPath: string;
  previewUrl: string;
}

interface EditorModalState {
  open: boolean;
  initial: {
    id?: string;
    title: string;
    serverId: string;
    port: string;
    path: string;
    pinned: boolean;
    updatedAt?: number;
  };
}

// Legacy single-value keys — migrated into their respective MRU history lists
// (capability local-web-preview-input-history). Kept only as migration sources.
const LOCAL_PORT_KEY = 'imcodes_local_preview_port';
const LOCAL_PATH_KEY = 'imcodes_local_preview_path';
// MRU history lists (port and path are independent).
const LOCAL_PORT_HISTORY_KEY = 'imcodes_local_preview_port_history';
const LOCAL_PATH_HISTORY_KEY = 'imcodes_local_preview_path_history';
const DOWNLOAD_APP_URL = 'https://im.codes';

function parsePort(text: string): number | null {
  return parseTcpTunnelPort(text);
}

/** History dedup/normalize key for a port: the parsePort output as a string. */
function normalizePortForHistory(raw: string): string | null {
  const port = parsePort(raw);
  return port === null ? null : String(port);
}

/** History dedup/normalize key for a path: normalized document path starting with `/`. */
function normalizePathForHistory(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = normalizeLocalWebPreviewPath(trimmed);
  return normalized || null;
}

function useCompactMobileViewport(override?: boolean): boolean {
  const [narrow, setNarrow] = useState(() => {
    if (override !== undefined) return override;
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 768px)').matches;
    }
    return false;
  });

  useEffect(() => {
    if (override !== undefined) {
      setNarrow(override);
      return;
    }
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 768px)');
    const sync = () => setNarrow(mq.matches);
    sync();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync);
      return () => mq.removeEventListener('change', sync);
    }
    return undefined;
  }, [override]);

  return override ?? narrow;
}

interface InputWithHistoryProps {
  value: string;
  onValue: (value: string) => void;
  history: string[];
  historyLabelKey: string;
  placeholder?: string;
  inputMode?: 'numeric' | 'text';
  className?: string;
  testId?: string;
}

function InputWithHistory({
  value,
  onValue,
  history,
  historyLabelKey,
  placeholder,
  inputMode,
  className = 'lpb-compact-input',
  testId,
}: InputWithHistoryProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const hasHistory = history.length > 0;

  const close = useCallback(() => {
    setOpen(false);
    setActiveIndex(-1);
  }, []);

  const choose = useCallback((item: string) => {
    onValue(item);
    close();
  }, [onValue, close]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      if (!containerRef.current) return;
      if (!containerRef.current.contains(e.target as Node)) close();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown, { passive: true });
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
    };
  }, [open, close]);

  const onKeyDown = useCallback((e: KeyboardEvent) => {
    if (!hasHistory) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActiveIndex((i) => Math.min(i + 1, history.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      if (open && activeIndex >= 0 && activeIndex < history.length) {
        e.preventDefault();
        choose(history[activeIndex]);
      }
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        close();
      }
    }
  }, [hasHistory, history, open, activeIndex, choose, close]);

  return (
    <div ref={containerRef} style={{ position: 'relative', minWidth: 0, width: '100%' }}>
      <input
        class={className}
        data-testid={testId}
        inputMode={inputMode}
        placeholder={placeholder}
        value={value}
        role={hasHistory ? 'combobox' : undefined}
        aria-expanded={hasHistory ? open : undefined}
        aria-haspopup={hasHistory ? 'listbox' : undefined}
        onInput={(e) => onValue((e.currentTarget as HTMLInputElement).value)}
        onFocus={() => { if (hasHistory) setOpen(true); }}
        onClick={() => { if (hasHistory) setOpen(true); }}
        onKeyDown={onKeyDown}
      />
      {open && hasHistory && (
        <ul
          role="listbox"
          aria-label={t(historyLabelKey)}
          style={{
            position: 'absolute',
            top: '100%',
            left: 0,
            right: 0,
            zIndex: 30,
            margin: '2px 0 0',
            padding: 4,
            listStyle: 'none',
            maxHeight: 180,
            overflowY: 'auto',
            background: 'var(--light-bg-elevated, #14181f)',
            border: '1px solid var(--light-border, rgba(255, 255, 255, 0.16))',
            borderRadius: 6,
            boxShadow: 'var(--light-shadow-md, 0 8px 20px rgba(0,0,0,0.48))',
          }}
        >
          {history.map((item, index) => (
            <li
              key={item}
              role="option"
              aria-selected={index === activeIndex}
              onMouseDown={(e) => { e.preventDefault(); choose(item); }}
              onMouseEnter={() => setActiveIndex(index)}
              style={{
                padding: '4px 8px',
                borderRadius: 4,
                cursor: 'pointer',
                fontSize: 12,
                color: 'var(--light-text, #e2e8f0)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                background: index === activeIndex ? 'var(--light-bg-active, rgba(255, 255, 255, 0.10))' : 'transparent',
              }}
            >
              {item}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function LocalWebPreviewPanel({
  serverId,
  launchServerId,
  servers = [],
  deployTargetServers = [],
  port,
  path,
  launchToken,
  onDraftChange,
  onClosePanel,
  isMobile,
  offloaded,
}: Props) {
  const { t } = useTranslation();
  const isOffloaded = Boolean(offloaded);
  const compactMobile = useCompactMobileViewport(isMobile);
  const tRef = useRef(t);
  tRef.current = t;
  const tunnelSupported = isLocalTcpTunnelSupported();

  const portHistory = useLocalPreviewInputHistory(LOCAL_PORT_HISTORY_KEY, normalizePortForHistory, LOCAL_PORT_KEY);
  const pathHistory = useLocalPreviewInputHistory(LOCAL_PATH_HISTORY_KEY, normalizePathForHistory, LOCAL_PATH_KEY);
  const commitPort = portHistory.commit;
  const commitPath = pathHistory.commit;

  const bookmarksHook = useLocalPreviewBookmarks(true);
  const [browserLaunchNotice, setBrowserLaunchNotice] = useState(false);

  const [activeServerId, setActiveServerId] = useState(() => (launchServerId || serverId));
  const [portText, setPortText] = useState(() => (port !== undefined ? String(port) : (portHistory.mostRecent ?? '')));
  const [pathText, setPathText] = useState(() => (path !== undefined ? path : (pathHistory.mostRecent ?? '/')));
  const [preview, setPreview] = useState<ActivePreview | null>(null);
  const [inPreviewMode, setInPreviewMode] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loading, setLoading] = useState(false);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bookmarkFilter, setBookmarkFilter] = useState<BookmarkFilterScope>('all');
  const [manualConnectOpen, setManualConnectOpen] = useState(false);
  const [addressPopoverOpen, setAddressPopoverOpen] = useState(false);
  const [editorState, setEditorState] = useState<EditorModalState>({
    open: false,
    initial: { title: '', serverId, port: '', path: '/', pinned: false },
  });

  const activeServerIdRef = useRef(activeServerId);
  activeServerIdRef.current = activeServerId;
  const requestSeqRef = useRef(0);
  const currentPreviewRef = useRef<ActivePreview | null>(null);
  const inFlightTargetRef = useRef<{ serverId: string; port: number } | null>(null);
  const pendingOpenSeqsRef = useRef<Set<number>>(new Set());
  const earlyClosedTunnelsRef = useRef<Set<string>>(new Set());
  const autoOpenAttemptedRef = useRef(false);
  const prevLaunchTokenRef = useRef(launchToken);
  const lastEmittedPathRef = useRef<string | null>(null);
  const lastAppliedPathPropRef = useRef<string | undefined>(path);
  const mountedRef = useRef(true);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const prevLiveFrameRef = useRef<{ id: string; src: string } | null>(null);
  const retiringFramesRef = useRef<Array<{ id: string; src: string }>>([]);
  const [retiredIds, setRetiredIds] = useState<Set<string>>(() => new Set());
  const mountSeqRef = useRef(0);
  const prevIsOffloadedRef = useRef(isOffloaded);
  if (prevIsOffloadedRef.current && !isOffloaded) {
    mountSeqRef.current += 1;
  }
  prevIsOffloadedRef.current = isOffloaded;

  const serverOptions = useMemo<PreviewServerOption[]>(() => {
    const out: PreviewServerOption[] = [];
    const seen = new Set<string>();
    for (const s of servers) {
      if (!s?.id || seen.has(s.id)) continue;
      seen.add(s.id);
      out.push(s);
    }
    if (activeServerId && !seen.has(activeServerId)) {
      out.push({ id: activeServerId, name: activeServerId });
      seen.add(activeServerId);
    }
    if (serverId && !seen.has(serverId)) {
      out.push({ id: serverId, name: serverId });
    }
    return out;
  }, [servers, activeServerId, serverId]);

  const liveFrame = preview && !isOffloaded
    ? { id: `${preview.tunnelId}:${reloadNonce}:${mountSeqRef.current}`, src: preview.previewUrl }
    : null;

  const [manageTarget, setManageTarget] = useState<{ serverId: string; appId: string } | null>(null);
  const manageTargetRef = useRef(manageTarget);
  manageTargetRef.current = manageTarget;
  const authAccountIdRef = useRef<string>((() => {
    try {
      const id = getExpectedUserId?.();
      return typeof id === 'string' ? id.trim() : '';
    } catch {
      return '';
    }
  })());

  useEffect(() => {
    return subscribeAuthIdentityChange(() => {
      let nextAccount = '';
      try {
        const id = getExpectedUserId?.();
        nextAccount = typeof id === 'string' ? id.trim() : '';
      } catch {
        nextAccount = '';
      }
      if (nextAccount !== authAccountIdRef.current) {
        authAccountIdRef.current = nextAccount;
        setManageTarget(null);
      }
    });
  }, []);

  // Single source of truth for hiding bookmarks and pausing bookmark-list polling.
  const showPreviewChrome = Boolean(preview || inPreviewMode);
  const isBookmarksListVisible = !tunnelSupported || !showPreviewChrome;
  const visibleBookmarksForPolling = useMemo(() => {
    if (!isBookmarksListVisible) return [];
    if (bookmarkFilter === 'current' && serverId) {
      return bookmarksHook.bookmarks.filter((bm) => bm.serverId === serverId);
    }
    return bookmarksHook.bookmarks;
  }, [isBookmarksListVisible, bookmarkFilter, serverId, bookmarksHook.bookmarks]);

  const miniAppsHook = useMiniApps({
    bookmarks: visibleBookmarksForPolling,
    activeDrawerServerId: manageTarget?.serverId ?? null,
    servers: serverOptions,
    enabled: !isOffloaded,
    onAfterUninstall: () => {
      void bookmarksHook.refresh();
    },
  });
  const managedKey = manageTarget ? miniAppRecordKey(manageTarget.serverId, manageTarget.appId) : '';
  const managedRecord = managedKey ? (miniAppsHook.appsByKey[managedKey] ?? null) : null;
  const managedServerStatus = manageTarget ? miniAppsHook.serverStatusById[manageTarget.serverId] : undefined;
  const managedServerName = manageTarget
    ? (serverOptions.find((s) => s.id === manageTarget.serverId)?.name ?? manageTarget.serverId)
    : '';
  const openMiniAppDrawer = useCallback((bm: LocalPreviewBookmark, appId: string) => {
    setManageTarget({ serverId: bm.serverId, appId });
  }, []);
  const closeMiniAppDrawer = useCallback(() => {
    setManageTarget(null);
  }, []);
  const handleDrawerRefresh = useCallback(
    () => (manageTarget ? miniAppsHook.refresh(manageTarget.serverId) : Promise.resolve()),
    [manageTarget, miniAppsHook.refresh],
  );
  const handleDrawerLoadDetail = useCallback(
    () => (manageTarget ? miniAppsHook.loadDetail(manageTarget.serverId, manageTarget.appId) : Promise.resolve(null)),
    [manageTarget, miniAppsHook.loadDetail],
  );
  const handleDrawerStart = useCallback(
    () => (manageTarget ? miniAppsHook.start(manageTarget.serverId, manageTarget.appId) : Promise.resolve(null)),
    [manageTarget, miniAppsHook.start],
  );
  const handleDrawerStop = useCallback(
    () => (manageTarget ? miniAppsHook.stop(manageTarget.serverId, manageTarget.appId) : Promise.resolve(null)),
    [manageTarget, miniAppsHook.stop],
  );
  const handleDrawerRestart = useCallback(
    () => (manageTarget ? miniAppsHook.restart(manageTarget.serverId, manageTarget.appId) : Promise.resolve(null)),
    [manageTarget, miniAppsHook.restart],
  );
  const handleDrawerExportBackup = useCallback(
    () => (
      manageTarget
        ? miniAppsHook.exportBackup(manageTarget.serverId, manageTarget.appId)
        : Promise.reject(new Error('No mini-app selected'))
    ),
    [manageTarget, miniAppsHook.exportBackup],
  );
  const handleDrawerUninstall = useCallback(
    (keepBookmark: boolean) => {
      if (!manageTarget) return Promise.resolve(false);
      const targetSrv = manageTarget.serverId;
      const targetApp = manageTarget.appId;
      return miniAppsHook.uninstall(targetSrv, targetApp, keepBookmark).then((ok) => {
        if (ok && manageTargetRef.current?.serverId === targetSrv && manageTargetRef.current?.appId === targetApp) {
          setManageTarget(null);
        }
        return ok;
      });
    },
    [manageTarget, miniAppsHook.uninstall],
  );
  const handleDrawerLoadLogs = useCallback(
    (lines?: number) => (
      manageTarget
        ? miniAppsHook.loadLogs(manageTarget.serverId, manageTarget.appId, lines)
        : Promise.reject(new Error('No mini-app selected'))
    ),
    [manageTarget, miniAppsHook.loadLogs],
  );
  const handleDrawerLoadSchema = useCallback(
    () => (
      manageTarget
        ? miniAppsHook.loadSchema(manageTarget.serverId, manageTarget.appId)
        : Promise.reject(new Error('No mini-app selected'))
    ),
    [manageTarget, miniAppsHook.loadSchema],
  );
  const handleDrawerClearError = useCallback(() => {
    if (manageTarget) miniAppsHook.clearError(manageTarget.serverId, manageTarget.appId);
  }, [manageTarget, miniAppsHook.clearError]);

  const renderMiniAppDrawer = () => (
    <MiniAppManageDrawer
      open={manageTarget !== null}
      serverId={manageTarget?.serverId ?? ''}
      serverName={managedServerName}
      availableServers={deployTargetServers}
      appId={manageTarget?.appId ?? ''}
      record={managedRecord}
      recordConfirmed={managedKey ? Boolean(miniAppsHook.healthConfirmedByKey[managedKey]) : false}
      serverStatus={managedServerStatus}
      busyAction={managedKey ? (miniAppsHook.busyByKey[managedKey] ?? null) : null}
      error={managedKey ? (miniAppsHook.errorByKey[managedKey] ?? null) : null}
      onClose={closeMiniAppDrawer}
      onRefresh={handleDrawerRefresh}
      onLoadDetail={handleDrawerLoadDetail}
      onStart={handleDrawerStart}
      onStop={handleDrawerStop}
      onRestart={handleDrawerRestart}
      onExportBackup={handleDrawerExportBackup}
      onUninstall={handleDrawerUninstall}
      onLoadLogs={handleDrawerLoadLogs}
      onLoadSchema={handleDrawerLoadSchema}
      onClearError={handleDrawerClearError}
    />
  );
  if (
    prevLiveFrameRef.current
    && prevLiveFrameRef.current.id !== liveFrame?.id
    && !retiringFramesRef.current.some((f) => f.id === prevLiveFrameRef.current!.id)
    && !retiredIds.has(prevLiveFrameRef.current.id)
  ) {
    retiringFramesRef.current = [...retiringFramesRef.current, prevLiveFrameRef.current];
  }
  prevLiveFrameRef.current = liveFrame;
  const activeRetiringFrames = retiringFramesRef.current.filter(
    (f) => f.id !== liveFrame?.id && !retiredIds.has(f.id),
  );
  const renderedFrames = liveFrame ? [...activeRetiringFrames, liveFrame] : activeRetiringFrames;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      const next = currentPreviewRef.current;
      currentPreviewRef.current = null;
      if (next) {
        void closeLocalTcpTunnel(next).catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    if (isOffloaded) {
      setIframeLoaded(false);
    }
  }, [isOffloaded]);

  // Keep activeServerId aligned when browsing Home and switching chat servers,
  // but NEVER tear down an active cross-server bookmark preview on chat switch.
  useEffect(() => {
    if (!serverId) return;
    if (!currentPreviewRef.current && inFlightTargetRef.current === null && serverId !== activeServerIdRef.current) {
      setActiveServerId(serverId);
    }
  }, [serverId]);

  useEffect(() => {
    if (port === undefined) return;
    const nextPortText = String(port);
    setPortText(nextPortText);
    const nextNum = parsePort(nextPortText);
    const active = currentPreviewRef.current;
    const inFlight = inFlightTargetRef.current;
    const portChanged = (active && nextNum !== active.targetPort)
      || (inFlight !== null && nextNum !== inFlight.port);
    if (portChanged && launchToken === prevLaunchTokenRef.current) {
      requestSeqRef.current += 1;
      inFlightTargetRef.current = null;
      currentPreviewRef.current = null;
      setPreview(null);
      setInPreviewMode(false);
      setIframeLoaded(false);
      setLoading(false);
      setError(null);
      setAddressPopoverOpen(false);
      autoOpenAttemptedRef.current = false;
      if (active) {
        void closeLocalTcpTunnel(active).catch(() => {});
      }
    }
  }, [port, launchToken]);

  useEffect(() => {
    if (path === undefined) {
      lastAppliedPathPropRef.current = undefined;
      return;
    }
    const prevPathProp = lastAppliedPathPropRef.current;
    lastAppliedPathPropRef.current = path;
    // Skip when path prop itself did not change (e.g. local portText edit without onDraftChange),
    // and skip echoes from our own onDraftChange (user typing before Submit/Refresh).
    if (path === prevPathProp || path === lastEmittedPathRef.current) return;
    setPathText(path);
    // Defer navigation when launchToken changed in the same commit so we reload once.
    if (launchToken !== prevLaunchTokenRef.current) return;
    const active = currentPreviewRef.current;
    const nextPortNum = parsePort(port !== undefined ? String(port) : portText);
    if (!active || nextPortNum === null || nextPortNum !== active.targetPort) return;
    const nextNormalizedPath = normalizeLocalPreviewBookmarkPath(path);
    const nextUrl = `http://127.0.0.1:${active.localPort}${nextNormalizedPath}`;
    if (nextUrl === active.previewUrl && nextNormalizedPath === active.targetPath) return;
    const updated: ActivePreview = { ...active, targetPath: nextNormalizedPath, previewUrl: nextUrl };
    currentPreviewRef.current = updated;
    setPreview(updated);
    setIframeLoaded(false);
    setReloadNonce((n) => n + 1);
  }, [path, port, portText, launchToken]);

  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  useEffect(() => {
    lastEmittedPathRef.current = pathText;
    onDraftChangeRef.current?.({ serverId: activeServerId, port: portText, path: pathText });
  }, [activeServerId, portText, pathText]);

  const parsedPort = useMemo(() => parsePort(portText), [portText]);
  const isReady = tunnelSupported && !!activeServerId && parsedPort !== null;

  const closePreview = useCallback(async (previewToClose: ActivePreview | null = currentPreviewRef.current) => {
    const next = previewToClose;
    requestSeqRef.current += 1;
    inFlightTargetRef.current = null;
    currentPreviewRef.current = null;
    retiringFramesRef.current = [];
    setPreview(null);
    setInPreviewMode(false);
    setIframeLoaded(false);
    setLoading(false);
    setError(null);
    setAddressPopoverOpen(false);
    if (!next) return;
    try {
      await closeLocalTcpTunnel(next);
    } catch {
      // Closing a stale tunnel is best-effort only.
    }
  }, []);

  const openPreview = useCallback(async (
    _forceRefresh = false,
    overrides?: { serverId?: string; portText?: string; pathText?: string },
  ) => {
    if (!tunnelSupported) return null;
    const targetServerId = (overrides?.serverId ?? activeServerIdRef.current).trim();
    const effectivePortText = overrides?.portText ?? portText;
    const effectivePathText = overrides?.pathText ?? pathText;
    const effectiveNormalizedPath = normalizeLocalWebPreviewPath(effectivePathText);
    const portNum = parsePort(effectivePortText);
    if (!targetServerId) {
      setError(tRef.current('localWebPreview.noServer'));
      return null;
    }
    if (portNum === null) {
      setError(tRef.current('localWebPreview.invalidPort'));
      return null;
    }

    if (targetServerId !== activeServerIdRef.current) {
      activeServerIdRef.current = targetServerId;
      setActiveServerId(targetServerId);
    }

    const existing = currentPreviewRef.current;
    // Reuse the live tunnel and local loopback port across refreshes, submits,
    // and same-(serverId, port) chat-link launches; reopen only when closed or target changed.
    if (existing && existing.targetServerId === targetServerId && existing.targetPort === portNum) {
      const nextUrl = `http://127.0.0.1:${existing.localPort}${effectiveNormalizedPath}`;
      const updated: ActivePreview = { ...existing, targetPath: normalizeLocalPreviewBookmarkPath(effectiveNormalizedPath), previewUrl: nextUrl };
      currentPreviewRef.current = updated;
      setPreview(updated);
      setIframeLoaded(false);
      setAddressPopoverOpen(false);
      setReloadNonce((n) => n + 1);
      commitPort(effectivePortText);
      commitPath(effectivePathText);
      return updated;
    }

    // Invalidate & close any previous tunnel before minting a fresh ticket.
    if (existing) {
      currentPreviewRef.current = null;
      setPreview(null);
      setIframeLoaded(false);
      void closeLocalTcpTunnel(existing).catch(() => {});
    }

    const seq = ++requestSeqRef.current;
    inFlightTargetRef.current = { serverId: targetServerId, port: portNum };
    setInPreviewMode(true);
    setLoading(true);
    setError(null);
    setAddressPopoverOpen(false);

    try {
      const ticketRes = await requestLocalTcpTunnelTicket(targetServerId, portNum);
      if (seq !== requestSeqRef.current || !mountedRef.current) {
        return null;
      }

      const wsUrl = buildLocalTcpTunnelWsUrl(ticketRes.wsPath, ticketRes.ticket);
      const preferredPorts = derivePreferredLocalTunnelPorts(portNum);
      pendingOpenSeqsRef.current.add(seq);
      const opened = await openLocalTcpTunnel({ wsUrl, preferredPorts });
      const closedBeforeDelivery = earlyClosedTunnelsRef.current.delete(opened.tunnelId);
      if (closedBeforeDelivery) {
        void closeLocalTcpTunnel(opened).catch(() => {});
        if (seq === requestSeqRef.current && mountedRef.current) {
          inFlightTargetRef.current = null;
          setError(tRef.current('localWebPreview.openFailed'));
        }
        return null;
      }
      if (seq !== requestSeqRef.current || !mountedRef.current) {
        void closeLocalTcpTunnel(opened).catch(() => {});
        return null;
      }

      const previewUrl = `http://127.0.0.1:${opened.localPort}${effectiveNormalizedPath}`;
      const nextPreview: ActivePreview = {
        ...opened,
        targetServerId,
        targetPort: portNum,
        targetPath: normalizeLocalPreviewBookmarkPath(effectiveNormalizedPath),
        previewUrl,
      };
      const previous = currentPreviewRef.current;
      currentPreviewRef.current = nextPreview;
      inFlightTargetRef.current = null;
      setPreview(nextPreview);
      setIframeLoaded(false);
      setReloadNonce((n) => n + 1);

      commitPort(effectivePortText);
      commitPath(effectivePathText);

      if (previous && previous.tunnelId !== nextPreview.tunnelId) {
        void closeLocalTcpTunnel(previous).catch(() => {});
      }

      return nextPreview;
    } catch (err) {
      if (seq === requestSeqRef.current && mountedRef.current) {
        inFlightTargetRef.current = null;
        const message = err instanceof Error && err.message ? err.message : tRef.current('localWebPreview.openFailed');
        setError(message);
      }
      return null;
    } finally {
      pendingOpenSeqsRef.current.delete(seq);
      if (pendingOpenSeqsRef.current.size === 0) {
        earlyClosedTunnelsRef.current.clear();
      }
      if (seq === requestSeqRef.current && mountedRef.current) {
        inFlightTargetRef.current = null;
        setLoading(false);
      }
    }
  }, [tunnelSupported, pathText, portText, commitPort, commitPath]);

  const handleSubmit = useCallback((e: Event) => {
    e.preventDefault();
    void openPreview();
  }, [openPreview]);

  const handleOpenInNewTab = useCallback(async () => {
    if (!tunnelSupported) return;
    const existing = currentPreviewRef.current;
    const url = existing?.previewUrl ?? (await openPreview())?.previewUrl;
    if (!url) return;
    if (isNative()) {
      const { Browser } = await import('@capacitor/browser');
      await Browser.open({ url });
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }, [tunnelSupported, openPreview]);

  const handleClosePreview = useCallback(() => {
    void closePreview();
  }, [closePreview]);

  const handleLaunchBookmark = useCallback((bm: LocalPreviewBookmark) => {
    const nextPort = String(bm.port);
    const nextPath = normalizeLocalPreviewBookmarkPath(bm.path);
    setActiveServerId(bm.serverId);
    setPortText(nextPort);
    setPathText(nextPath);
    setManualConnectOpen(false);
    setAddressPopoverOpen(false);
    autoOpenAttemptedRef.current = true;
    void openPreview(false, { serverId: bm.serverId, portText: nextPort, pathText: nextPath });
  }, [openPreview]);

  const navigateHistory = useCallback((delta: -1 | 1) => {
    const active = currentPreviewRef.current;
    if (!active) return;
    void (async () => {
      const handledByHost = await navigateLocalTcpTunnel({
        tunnelId: active.tunnelId,
        transport: active.transport,
        delta,
      });
      if (handledByHost) return;
      try {
        iframeRef.current?.contentWindow?.history.go(delta);
      } catch {
        // Cross-origin 127.0.0.1 loopback frame restricts direct contentWindow history traversal.
      }
    })();
  }, []);

  useEffect(() => {
    if (!tunnelSupported) return;
    return subscribeLocalTcpTunnelClosed((ev) => {
      if (!mountedRef.current) return;
      const active = currentPreviewRef.current;
      if (!active || active.tunnelId !== ev.tunnelId) {
        if (pendingOpenSeqsRef.current.size > 0 && ev.tunnelId) {
          earlyClosedTunnelsRef.current.add(ev.tunnelId);
        }
        return;
      }
      requestSeqRef.current += 1;
      inFlightTargetRef.current = null;
      currentPreviewRef.current = null;
      setPreview(null);
      setIframeLoaded(false);
      setLoading(false);
      setError(tRef.current('localWebPreview.openFailed'));
    });
  }, [tunnelSupported]);

  // Only auto-open on mount when an EXPLICIT non-empty `port` prop was provided
  // (chat link, pinned panel, or tests). Never auto-hijack empty `port` with stale MRU history.
  useEffect(() => {
    if (!tunnelSupported || autoOpenAttemptedRef.current) return;
    const explicitPort = port !== undefined ? parsePort(String(port)) : null;
    autoOpenAttemptedRef.current = true;
    if (explicitPort === null || !activeServerIdRef.current) return;
    void openPreview(false, { serverId: activeServerIdRef.current, portText: String(explicitPort), pathText });
  }, [tunnelSupported, openPreview, port, pathText]);

  // Rebind to explicit launchServerId (or chat serverId fallback) when a chat `127.0.0.1` link / unpin fires launchToken.
  useEffect(() => {
    if (launchToken === prevLaunchTokenRef.current) return;
    prevLaunchTokenRef.current = launchToken;
    const targetSrv = (launchServerId || serverId).trim();
    if (!tunnelSupported || !targetSrv) return;
    const nextPortText = port !== undefined ? String(port) : portText;
    const nextPathText = path !== undefined ? path : pathText;
    const nextPortNum = parsePort(nextPortText);
    if (nextPortNum === null) return;
    setActiveServerId(targetSrv);
    setPortText(nextPortText);
    setPathText(nextPathText);
    autoOpenAttemptedRef.current = true;
    void openPreview(false, { serverId: targetSrv, portText: nextPortText, pathText: nextPathText });
  }, [launchToken, tunnelSupported, launchServerId, serverId, port, path, portText, pathText, openPreview]);

  // Committed active preview target always governs Star / Edit state — never uncommitted address drafts.
  const activeBookmark = useMemo(() => {
    if (preview) {
      return bookmarksHook.findMatchingBookmark(preview.targetServerId, preview.targetPort, preview.targetPath);
    }
    return bookmarksHook.findMatchingBookmark(activeServerId, portText, pathText);
  }, [bookmarksHook, preview, activeServerId, portText, pathText]);

  const openStarEditor = useCallback(() => {
    bookmarksHook.clearError();
    if (activeBookmark) {
      setEditorState({
        open: true,
        initial: {
          id: activeBookmark.id,
          title: activeBookmark.title,
          serverId: activeBookmark.serverId,
          port: String(activeBookmark.port),
          path: activeBookmark.path,
          pinned: activeBookmark.pinned,
          updatedAt: activeBookmark.updatedAt,
        },
      });
      return;
    }
    const targetSrv = preview?.targetServerId ?? activeServerId;
    const targetPortNum = preview?.targetPort ?? parsePort(portText);
    const normalizedPath = preview ? preview.targetPath : normalizeLocalPreviewBookmarkPath(pathText);
    setEditorState({
      open: true,
      initial: {
        title: targetPortNum !== null ? defaultLocalPreviewBookmarkTitle(targetPortNum, normalizedPath) : '',
        serverId: targetSrv,
        port: targetPortNum !== null ? String(targetPortNum) : portText,
        path: normalizedPath,
        pinned: false,
      },
    });
  }, [bookmarksHook, activeBookmark, preview, activeServerId, portText, pathText]);

  const openCreateBookmarkModal = useCallback(() => {
    bookmarksHook.clearError();
    setEditorState({
      open: true,
      initial: {
        title: '',
        serverId: activeServerId,
        port: portText.trim(),
        path: normalizeLocalPreviewBookmarkPath(pathText),
        pinned: false,
      },
    });
  }, [bookmarksHook, activeServerId, portText, pathText]);

  const openEditBookmarkModal = useCallback((bm: LocalPreviewBookmark) => {
    bookmarksHook.clearError();
    setEditorState({
      open: true,
      initial: {
        id: bm.id,
        title: bm.title,
        serverId: bm.serverId,
        port: String(bm.port),
        path: bm.path,
        pinned: bm.pinned,
        updatedAt: bm.updatedAt,
      },
    });
  }, [bookmarksHook]);

  const handleBrowserLaunchClick = useCallback(() => {
    setBrowserLaunchNotice(true);
  }, []);

  if (!tunnelSupported) {
    return (
      <div class={`lpb-panel${compactMobile ? ' is-mobile' : ' is-desktop'}`} data-testid="lpb-panel">
        {compactMobile && (
          <div class="lpb-mobile-home-bar" data-testid="lpb-mobile-home-bar">
            <div class="lpb-mobile-home-pills" role="tablist" aria-label={t('localWebPreview.bookmarks.title')}>
              <button
                type="button"
                role="tab"
                aria-selected={bookmarkFilter === 'all'}
                class={`lpb-pill${bookmarkFilter === 'all' ? ' is-active' : ''}`}
                data-testid="lpb-filter-all"
                onClick={() => setBookmarkFilter('all')}
              >
                {t('localWebPreview.bookmarks.filterAll')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={bookmarkFilter === 'current'}
                class={`lpb-pill${bookmarkFilter === 'current' ? ' is-active' : ''}`}
                data-testid="lpb-filter-current"
                onClick={() => setBookmarkFilter('current')}
              >
                {t('localWebPreview.bookmarks.filterCurrent')}
              </button>
            </div>
            <button
              type="button"
              class="lpb-bar-btn"
              data-testid="lpb-add-bookmark-btn"
              aria-label={t('localWebPreview.bookmarks.addTitle')}
              title={t('localWebPreview.bookmarks.addTitle')}
              onClick={openCreateBookmarkModal}
            >
              ＋
            </button>
            {onClosePanel && (
              <button
                type="button"
                class="lpb-bar-btn"
                data-testid="lpb-close-panel-btn"
                aria-label={t('common.close')}
                title={t('common.close')}
                onClick={onClosePanel}
              >
                ✕
              </button>
            )}
          </div>
        )}

        <div
          class={`lpb-browser-banner${browserLaunchNotice ? ' is-highlighted' : ''}`}
          data-testid="local-web-preview-app-required"
          role="note"
        >
          <div class="lpb-browser-banner-text">
            <strong>{t('localWebPreview.appRequiredTitle')}</strong>
            <span>{t('localWebPreview.bookmarks.browserReadOnlyHint')}</span>
          </div>
          <a
            class="lpb-compact-btn"
            href={DOWNLOAD_APP_URL}
            target="_blank"
            rel="noopener noreferrer"
            style={{ textDecoration: 'none' }}
          >
            {t('localWebPreview.downloadApp')}
          </a>
        </div>

        <LocalPreviewBookmarksView
          bookmarks={bookmarksHook.bookmarks}
          servers={serverOptions}
          currentServerId={serverId}
          filter={bookmarkFilter}
          onFilterChange={setBookmarkFilter}
          showFilterBar={!compactMobile}
          onAdd={openCreateBookmarkModal}
          loading={bookmarksHook.loading}
          saving={bookmarksHook.saving}
          error={bookmarksHook.error}
          onRetry={() => void bookmarksHook.refresh()}
          onLaunch={handleBrowserLaunchClick}
          onEdit={openEditBookmarkModal}
          onTogglePin={(bm) => void bookmarksHook.togglePin(bm)}
          onDelete={(bm) => void bookmarksHook.deleteBookmark({ id: bm.id })}
          miniAppsByKey={miniAppsHook.appsByKey}
          miniAppsByPortKey={miniAppsHook.appsByPortKey}
          miniAppHealthConfirmedByKey={miniAppsHook.healthConfirmedByKey}
          miniAppServerStatusById={miniAppsHook.serverStatusById}
          onManageMiniApp={openMiniAppDrawer}
        />

        <LocalPreviewBookmarkEditorModal
          open={editorState.open}
          servers={serverOptions}
          initial={editorState.initial}
          saving={bookmarksHook.saving}
          error={bookmarksHook.error}
          onSave={async (input) => {
            const saved = await bookmarksHook.saveBookmark(input);
            return saved !== null;
          }}
          onDelete={async (id) => bookmarksHook.deleteBookmark({ id })}
          onClose={() => {
            bookmarksHook.clearError();
            setEditorState((prev) => ({ ...prev, open: false }));
          }}
        />
        {renderMiniAppDrawer()}
      </div>
    );
  }

  const showManualConnectStrip = !showPreviewChrome && compactMobile && (
    manualConnectOpen || (!bookmarksHook.loading && bookmarksHook.bookmarks.length === 0)
  );
  const previewTitleLabel = activeBookmark?.title
    ?? (preview ? `:${preview.targetPort}${pathText !== '/' ? pathText : ''}` : `:${portText}`);

  const renderServerSelect = (testId: string, extraClass?: string) => (
    <select
      class={`lpb-compact-input${extraClass ? ` ${extraClass}` : ''}`}
      data-testid={testId}
      aria-label={t('localWebPreview.bookmarks.fieldServer')}
      value={activeServerId}
      onChange={(e) => setActiveServerId((e.currentTarget as HTMLSelectElement).value)}
    >
      {serverOptions.map((srv) => (
        <option key={srv.id} value={srv.id}>{srv.name}</option>
      ))}
    </select>
  );

  return (
    <div class={`lpb-panel${compactMobile ? ' is-mobile' : ' is-desktop'}`} data-testid="lpb-panel">
      {/* ── State 1: Bookmarks Home ─────────────────────────────────── */}
      {!showPreviewChrome && compactMobile && (
        <div class="lpb-mobile-home-bar" data-testid="lpb-mobile-home-bar">
          <div class="lpb-mobile-home-pills" role="tablist" aria-label={t('localWebPreview.bookmarks.title')}>
            <button
              type="button"
              role="tab"
              aria-selected={bookmarkFilter === 'all'}
              class={`lpb-pill${bookmarkFilter === 'all' ? ' is-active' : ''}`}
              data-testid="lpb-filter-all"
              onClick={() => setBookmarkFilter('all')}
            >
              {t('localWebPreview.bookmarks.filterAll')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bookmarkFilter === 'current'}
              class={`lpb-pill${bookmarkFilter === 'current' ? ' is-active' : ''}`}
              data-testid="lpb-filter-current"
              onClick={() => setBookmarkFilter('current')}
            >
              {t('localWebPreview.bookmarks.filterCurrent')}
            </button>
          </div>
          {bookmarksHook.bookmarks.length > 0 && (
            <button
              type="button"
              class={`lpb-bar-btn${manualConnectOpen ? ' is-active' : ''}`}
              data-testid="lpb-toggle-manual-connect"
              aria-label={t('localWebPreview.bookmarks.manualConnect')}
              title={t('localWebPreview.bookmarks.manualConnect')}
              onClick={() => setManualConnectOpen((v) => !v)}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M12 22v-5" />
                <path d="M9 8V2" />
                <path d="M15 8V2" />
                <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
              </svg>
            </button>
          )}
          <button
            type="button"
            class="lpb-bar-btn"
            data-testid="lpb-add-bookmark-btn"
            aria-label={t('localWebPreview.bookmarks.addTitle')}
            title={t('localWebPreview.bookmarks.addTitle')}
            onClick={openCreateBookmarkModal}
          >
            ＋
          </button>
          {onClosePanel && (
            <button
              type="button"
              class="lpb-bar-btn"
              data-testid="lpb-close-panel-btn"
              aria-label={t('common.close')}
              title={t('common.close')}
              onClick={onClosePanel}
            >
              ✕
            </button>
          )}
        </div>
      )}

      {!showPreviewChrome && compactMobile && showManualConnectStrip && (
        <form class="lpb-mobile-connect-bar" onSubmit={handleSubmit} data-testid="lpb-mobile-connect-bar">
          {renderServerSelect('lpb-connect-server-select')}
          <InputWithHistory
            value={portText}
            onValue={setPortText}
            history={portHistory.history}
            historyLabelKey="localWebPreview.portHistoryLabel"
            placeholder="3000"
            inputMode="numeric"
          />
          <InputWithHistory
            value={pathText}
            onValue={setPathText}
            history={pathHistory.history}
            historyLabelKey="localWebPreview.pathHistoryLabel"
            placeholder="/"
          />
          <button class="lpb-compact-btn" type="submit" disabled={!isReady || loading}>
            {loading ? t('common.loading') : t('localWebPreview.open')}
          </button>
        </form>
      )}

      {!showPreviewChrome && !compactMobile && (
        <form class="lpb-desktop-connect-bar" onSubmit={handleSubmit} data-testid="lpb-desktop-connect-bar">
          {renderServerSelect('lpb-connect-server-select')}
          <InputWithHistory
            value={portText}
            onValue={setPortText}
            history={portHistory.history}
            historyLabelKey="localWebPreview.portHistoryLabel"
            placeholder="3000"
            inputMode="numeric"
          />
          <InputWithHistory
            value={pathText}
            onValue={setPathText}
            history={pathHistory.history}
            historyLabelKey="localWebPreview.pathHistoryLabel"
            placeholder="/"
          />
          <button class="lpb-compact-btn" type="submit" disabled={!isReady || loading}>
            {loading ? t('common.loading') : t('localWebPreview.open')}
          </button>
        </form>
      )}

      {/* ── State 2: Active Preview ultra-slim bar ──────────────────── */}
      {showPreviewChrome && compactMobile && (
        <>
          <div class="lpb-preview-bar" data-testid="lpb-mobile-preview-bar">
            <button
              type="button"
              class="lpb-bar-btn"
              onClick={() => navigateHistory(-1)}
              title={t('localWebPreview.back')}
              aria-label={t('localWebPreview.back')}
            >
              <span aria-hidden="true">←</span>
            </button>
            <button
              type="button"
              class="lpb-bar-btn"
              onClick={() => navigateHistory(1)}
              title={t('localWebPreview.forward')}
              aria-label={t('localWebPreview.forward')}
            >
              <span aria-hidden="true">→</span>
            </button>
            <button
              type="button"
              class="lpb-bar-btn"
              onClick={() => void openPreview(true)}
              disabled={!isReady || loading}
              title={t('localWebPreview.refresh')}
              aria-label={t('localWebPreview.refresh')}
            >
              ↻
            </button>
            <button
              type="button"
              class="lpb-bar-btn"
              data-testid="lpb-back-to-bookmarks-btn"
              onClick={handleClosePreview}
              title={t('localWebPreview.bookmarks.title')}
              aria-label={t('localWebPreview.bookmarks.title')}
            >
              📑
            </button>
            <button
              type="button"
              class="lpb-preview-bar-title"
              data-testid="lpb-address-toggle-btn"
              title={preview?.previewUrl ?? `:${portText}${pathText !== '/' ? pathText : ''}`}
              onClick={() => setAddressPopoverOpen((v) => !v)}
            >
              {previewTitleLabel}
            </button>
            <button
              type="button"
              class={`lpb-bar-btn${activeBookmark ? ' is-starred' : ''}`}
              data-testid="lpb-star-btn"
              title={activeBookmark ? t('localWebPreview.bookmarks.edit') : t('localWebPreview.bookmarks.addCurrent')}
              aria-label={activeBookmark ? t('localWebPreview.bookmarks.edit') : t('localWebPreview.bookmarks.addCurrent')}
              onClick={openStarEditor}
            >
              {activeBookmark ? '★' : '☆'}
            </button>
            <button
              type="button"
              class="lpb-bar-btn"
              onClick={() => void handleOpenInNewTab()}
              title={t('localWebPreview.openInNewTab')}
              aria-label={t('localWebPreview.openInNewTab')}
            >
              ↗
            </button>
            {onClosePanel && (
              <button
                type="button"
                class="lpb-bar-btn"
                data-testid="lpb-close-panel-btn"
                onClick={onClosePanel}
                title={t('common.close')}
                aria-label={t('common.close')}
              >
                ✕
              </button>
            )}
          </div>
          {addressPopoverOpen && (
            <form class="lpb-address-popover" onSubmit={handleSubmit} data-testid="lpb-address-popover">
              {renderServerSelect('lpb-popover-server-select')}
              <InputWithHistory
                value={portText}
                onValue={setPortText}
                history={portHistory.history}
                historyLabelKey="localWebPreview.portHistoryLabel"
                placeholder="3000"
                inputMode="numeric"
              />
              <InputWithHistory
                value={pathText}
                onValue={setPathText}
                history={pathHistory.history}
                historyLabelKey="localWebPreview.pathHistoryLabel"
                placeholder="/"
              />
              <button class="lpb-compact-btn" type="submit" disabled={!isReady || loading}>
                {t('localWebPreview.open')}
              </button>
            </form>
          )}
        </>
      )}

      {showPreviewChrome && !compactMobile && (
        <div class="lpb-preview-bar is-desktop" data-testid="lpb-desktop-preview-bar">
          <button
            type="button"
            class="lpb-bar-btn"
            onClick={() => navigateHistory(-1)}
            title={t('localWebPreview.back')}
            aria-label={t('localWebPreview.back')}
          >
            <span aria-hidden="true">←</span>
          </button>
          <button
            type="button"
            class="lpb-bar-btn"
            onClick={() => navigateHistory(1)}
            title={t('localWebPreview.forward')}
            aria-label={t('localWebPreview.forward')}
          >
            <span aria-hidden="true">→</span>
          </button>
          <button
            type="button"
            class="lpb-bar-btn"
            data-testid="lpb-back-to-bookmarks-btn"
            onClick={handleClosePreview}
            title={t('localWebPreview.bookmarks.title')}
            aria-label={t('localWebPreview.bookmarks.title')}
          >
            📑
          </button>
          <form class="lpb-preview-inline-form" onSubmit={handleSubmit}>
            {renderServerSelect('lpb-inline-server-select', 'lpb-preview-inline-server')}
            <div class="lpb-preview-inline-port">
              <InputWithHistory
                value={portText}
                onValue={setPortText}
                history={portHistory.history}
                historyLabelKey="localWebPreview.portHistoryLabel"
                placeholder="3000"
                inputMode="numeric"
              />
            </div>
            <div class="lpb-preview-inline-path">
              <InputWithHistory
                value={pathText}
                onValue={setPathText}
                history={pathHistory.history}
                historyLabelKey="localWebPreview.pathHistoryLabel"
                placeholder="/"
              />
            </div>
            <button
              class="lpb-compact-btn"
              type="submit"
              disabled={!isReady || loading}
            >
              {loading ? t('common.loading') : t('localWebPreview.open')}
            </button>
          </form>
          <button
            type="button"
            class={`lpb-bar-btn${activeBookmark ? ' is-starred' : ''}`}
            data-testid="lpb-star-btn"
            title={activeBookmark ? t('localWebPreview.bookmarks.edit') : t('localWebPreview.bookmarks.addCurrent')}
            aria-label={activeBookmark ? t('localWebPreview.bookmarks.edit') : t('localWebPreview.bookmarks.addCurrent')}
            onClick={openStarEditor}
          >
            {activeBookmark ? '★' : '☆'}
          </button>
          <button
            class="btn btn-secondary"
            type="button"
            onClick={() => void openPreview(true)}
            disabled={!isReady || loading}
            style={{ padding: '3px 8px', fontSize: 12, flexShrink: 0 }}
          >
            {t('localWebPreview.refresh')}
          </button>
          <button
            class="btn btn-secondary"
            type="button"
            onClick={() => void handleOpenInNewTab()}
            disabled={!isReady || loading}
            style={{ padding: '3px 8px', fontSize: 12, flexShrink: 0 }}
          >
            {t('localWebPreview.openInNewTab')}
          </button>
          <button
            class="btn btn-secondary"
            type="button"
            onClick={handleClosePreview}
            disabled={!preview && !loading}
            style={{ padding: '3px 8px', fontSize: 12, flexShrink: 0 }}
          >
            {t('localWebPreview.closePreview')}
          </button>
        </div>
      )}

      {error && (
        <div class="lpb-error" role="alert" data-testid="lpb-preview-error">
          <span>{error}</span>
        </div>
      )}

      {!showPreviewChrome ? (
        <LocalPreviewBookmarksView
          bookmarks={bookmarksHook.bookmarks}
          servers={serverOptions}
          currentServerId={serverId}
          filter={bookmarkFilter}
          onFilterChange={setBookmarkFilter}
          showFilterBar={!compactMobile}
          onAdd={openCreateBookmarkModal}
          loading={bookmarksHook.loading}
          saving={bookmarksHook.saving}
          error={bookmarksHook.error}
          onRetry={() => void bookmarksHook.refresh()}
          onLaunch={handleLaunchBookmark}
          onEdit={openEditBookmarkModal}
          onTogglePin={(bm) => void bookmarksHook.togglePin(bm)}
          onDelete={(bm) => void bookmarksHook.deleteBookmark({ id: bm.id })}
          miniAppsByKey={miniAppsHook.appsByKey}
          miniAppsByPortKey={miniAppsHook.appsByPortKey}
          miniAppHealthConfirmedByKey={miniAppsHook.healthConfirmedByKey}
          miniAppServerStatusById={miniAppsHook.serverStatusById}
          onManageMiniApp={openMiniAppDrawer}
        />
      ) : (
        <div class="lpb-iframe-stage">
          {renderedFrames.map((item) => {
            const isLive = liveFrame?.id === item.id;
            return (
              <DeferredCrossOriginFrame
                key={item.id}
                src={item.src}
                title={t('localWebPreview.title')}
                referrerPolicy="no-referrer"
                styleText="width:100%;height:100%;border:none;background:var(--light-bg,#080b10);"
                onLoad={isLive ? () => setIframeLoaded(true) : undefined}
                externalRef={isLive ? iframeRef : undefined}
                active={isLive}
                onRetired={() => {
                  retiringFramesRef.current = retiringFramesRef.current.filter((entry) => entry.id !== item.id);
                  setRetiredIds((prev) => {
                    const next = new Set(prev);
                    next.add(item.id);
                    return next;
                  });
                }}
              />
            );
          })}
          {!isOffloaded ? null : (
            <div
              data-testid="local-web-preview-offloaded"
              aria-hidden="true"
              style={{ width: '100%', height: '100%' }}
            />
          )}
          {!isOffloaded && preview && !iframeLoaded && (
            <div class="lpb-opening-overlay">
              {t('localWebPreview.opening')}
            </div>
          )}
        </div>
      )}

      <LocalPreviewBookmarkEditorModal
        open={editorState.open}
        servers={serverOptions}
        initial={editorState.initial}
        saving={bookmarksHook.saving}
        error={bookmarksHook.error}
        onSave={async (input) => {
          const saved = await bookmarksHook.saveBookmark(input);
          return saved !== null;
        }}
        onDelete={async (id) => bookmarksHook.deleteBookmark({ id })}
        onClose={() => {
          bookmarksHook.clearError();
          setEditorState((prev) => ({ ...prev, open: false }));
        }}
      />
      {renderMiniAppDrawer()}
    </div>
  );
}
