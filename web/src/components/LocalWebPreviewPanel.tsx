import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { isNative } from '../native.js';
import {
  buildLocalTcpTunnelWsUrl,
  normalizeLocalWebPreviewPath,
  requestLocalTcpTunnelTicket,
} from '../api.js';
import {
  derivePreferredLocalTunnelPorts,
  parseTcpTunnelPort,
} from '@shared/local-tcp-tunnel.js';
import {
  closeLocalTcpTunnel,
  isLocalTcpTunnelSupported,
  navigateLocalTcpTunnel,
  openLocalTcpTunnel,
  subscribeLocalTcpTunnelClosed,
  type OpenedLocalTcpTunnel,
} from '../local-tcp-tunnel.js';
import { useLocalPreviewInputHistory } from '../hooks/useLocalPreviewInputHistory.js';
import { DeferredCrossOriginFrame } from '../util/iframe-teardown.js';
import { useFloatingPanelMinimized } from './floating-panel-context.js';

interface Props {
  serverId: string;
  port?: string | number;
  path?: string;
  launchToken?: number;
  onDraftChange?: (draft: { port: string; path: string }) => void;
  offloaded?: boolean;
}

interface ActivePreview extends OpenedLocalTcpTunnel {
  targetPort: number;
  previewUrl: string;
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

interface InputWithHistoryProps {
  value: string;
  onValue: (value: string) => void;
  history: string[];
  /** i18n key for the field's history dropdown aria-label. */
  historyLabelKey: string;
  placeholder?: string;
  inputMode?: 'numeric' | 'text';
}

function InputWithHistory({ value, onValue, history, historyLabelKey, placeholder, inputMode }: InputWithHistoryProps) {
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
    <div ref={containerRef} style={{ position: 'relative', minWidth: 0 }}>
      <input
        class="input"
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
            position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 20, margin: '2px 0 0', padding: 4,
            listStyle: 'none', maxHeight: 180, overflowY: 'auto',
            background: 'var(--light-bg-elevated, #14181f)', border: '1px solid var(--light-border, rgba(255, 255, 255, 0.16))', borderRadius: 6, boxShadow: 'var(--light-shadow-md, 0 8px 20px rgba(0,0,0,0.48))',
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
                padding: '4px 8px', borderRadius: 4, cursor: 'pointer', fontSize: 12,
                color: 'var(--light-text, #e2e8f0)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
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

export function LocalWebPreviewPanel({ serverId, port, path, launchToken, onDraftChange, offloaded }: Props) {
  const { t } = useTranslation();
  const panelMinimized = useFloatingPanelMinimized();
  const isOffloaded = Boolean(offloaded || panelMinimized);
  const tRef = useRef(t);
  tRef.current = t;
  const tunnelSupported = isLocalTcpTunnelSupported();

  const portHistory = useLocalPreviewInputHistory(LOCAL_PORT_HISTORY_KEY, normalizePortForHistory, LOCAL_PORT_KEY);
  const pathHistory = useLocalPreviewInputHistory(LOCAL_PATH_HISTORY_KEY, normalizePathForHistory, LOCAL_PATH_KEY);
  const commitPort = portHistory.commit;
  const commitPath = pathHistory.commit;

  const [portText, setPortText] = useState(() => (port !== undefined ? String(port) : (portHistory.mostRecent ?? '')));
  const [pathText, setPathText] = useState(() => (path !== undefined ? path : (pathHistory.mostRecent ?? '/')));
  const [preview, setPreview] = useState<ActivePreview | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loading, setLoading] = useState(false);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const requestSeqRef = useRef(0);
  const currentPreviewRef = useRef<ActivePreview | null>(null);
  const inFlightPortRef = useRef<number | null>(null);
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

  const liveFrame = preview && !isOffloaded
    ? { id: `${preview.tunnelId}:${reloadNonce}:${mountSeqRef.current}`, src: preview.previewUrl }
    : null;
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
    };
  }, []);

  useEffect(() => {
    if (isOffloaded) {
      setIframeLoaded(false);
    }
  }, [isOffloaded]);

  useEffect(() => {
    if (port === undefined) return;
    const nextPortText = String(port);
    setPortText(nextPortText);
    const nextNum = parsePort(nextPortText);
    const active = currentPreviewRef.current;
    const portChanged = (active && nextNum !== active.targetPort)
      || (inFlightPortRef.current !== null && nextNum !== inFlightPortRef.current);
    if (portChanged) {
      requestSeqRef.current += 1;
      inFlightPortRef.current = null;
      currentPreviewRef.current = null;
      setPreview(null);
      setIframeLoaded(false);
      setLoading(false);
      setError(null);
      autoOpenAttemptedRef.current = false;
      if (active) {
        void closeLocalTcpTunnel(active).catch(() => {});
      }
    }
  }, [port]);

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
    const nextUrl = `http://127.0.0.1:${active.localPort}${normalizeLocalWebPreviewPath(path)}`;
    if (nextUrl === active.previewUrl) return;
    const updated: ActivePreview = { ...active, previewUrl: nextUrl };
    currentPreviewRef.current = updated;
    setPreview(updated);
    setIframeLoaded(false);
    setReloadNonce((n) => n + 1);
  }, [path, port, portText, launchToken]);

  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  useEffect(() => {
    lastEmittedPathRef.current = pathText;
    onDraftChangeRef.current?.({ port: portText, path: pathText });
  }, [portText, pathText]);

  const parsedPort = useMemo(() => parsePort(portText), [portText]);
  const isReady = tunnelSupported && !!serverId && parsedPort !== null;

  const closePreview = useCallback(async (previewToClose: ActivePreview | null = currentPreviewRef.current) => {
    const next = previewToClose;
    requestSeqRef.current += 1;
    inFlightPortRef.current = null;
    currentPreviewRef.current = null;
    setPreview(null);
    setIframeLoaded(false);
    setLoading(false);
    setError(null);
    if (!next) return;
    try {
      await closeLocalTcpTunnel(next);
    } catch {
      // Closing a stale tunnel is best-effort only.
    }
  }, []);

  const openPreview = useCallback(async (
    _forceRefresh = false,
    overrides?: { portText?: string; pathText?: string },
  ) => {
    if (!tunnelSupported) return null;
    const effectivePortText = overrides?.portText ?? portText;
    const effectivePathText = overrides?.pathText ?? pathText;
    const effectiveNormalizedPath = normalizeLocalWebPreviewPath(effectivePathText);
    const portNum = parsePort(effectivePortText);
    if (!serverId) {
      setError(tRef.current('localWebPreview.noServer'));
      return null;
    }
    if (portNum === null) {
      setError(tRef.current('localWebPreview.invalidPort'));
      return null;
    }

    const existing = currentPreviewRef.current;
    // Reuse the live tunnel and local loopback port across refreshes, submits,
    // and same-port chat-link launches; reopen only when closed or port changed.
    if (existing && existing.targetPort === portNum) {
      const nextUrl = `http://127.0.0.1:${existing.localPort}${effectiveNormalizedPath}`;
      const updated: ActivePreview = { ...existing, previewUrl: nextUrl };
      currentPreviewRef.current = updated;
      setPreview(updated);
      setIframeLoaded(false);
      setReloadNonce((n) => n + 1);
      commitPort(effectivePortText);
      commitPath(effectivePathText);
      return updated;
    }

    // Invalidate & close any previous-port tunnel before minting a fresh ticket.
    if (existing) {
      currentPreviewRef.current = null;
      setPreview(null);
      setIframeLoaded(false);
      void closeLocalTcpTunnel(existing).catch(() => {});
    }

    const seq = ++requestSeqRef.current;
    inFlightPortRef.current = portNum;
    setLoading(true);
    setError(null);

    try {
      const ticketRes = await requestLocalTcpTunnelTicket(serverId, portNum);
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
          inFlightPortRef.current = null;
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
        targetPort: portNum,
        previewUrl,
      };
      const previous = currentPreviewRef.current;
      currentPreviewRef.current = nextPreview;
      inFlightPortRef.current = null;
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
        inFlightPortRef.current = null;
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
        inFlightPortRef.current = null;
        setLoading(false);
      }
    }
  }, [tunnelSupported, pathText, portText, serverId, commitPort, commitPath]);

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
      inFlightPortRef.current = null;
      currentPreviewRef.current = null;
      setPreview(null);
      setIframeLoaded(false);
      setLoading(false);
      setError(tRef.current('localWebPreview.openFailed'));
    });
  }, [tunnelSupported]);

  useEffect(() => {
    requestSeqRef.current += 1;
    inFlightPortRef.current = null;
    const prev = currentPreviewRef.current;
    currentPreviewRef.current = null;
    setPreview(null);
    setLoading(false);
    setIframeLoaded(false);
    setError(null);
    autoOpenAttemptedRef.current = false;
    if (prev) {
      void closeLocalTcpTunnel(prev).catch(() => {});
    }
    return () => {
      const next = currentPreviewRef.current;
      currentPreviewRef.current = null;
      if (!next) return;
      void closeLocalTcpTunnel(next).catch(() => {});
    };
  }, [serverId]);

  useEffect(() => {
    if (!tunnelSupported || autoOpenAttemptedRef.current) return;
    if (port !== undefined && parsePort(String(port)) !== parsedPort) return;
    autoOpenAttemptedRef.current = true;
    if (!isReady) return;
    void openPreview();
  }, [tunnelSupported, isReady, openPreview, port, parsedPort]);

  useEffect(() => {
    if (launchToken === prevLaunchTokenRef.current) return;
    prevLaunchTokenRef.current = launchToken;
    if (!tunnelSupported || !serverId) return;
    const nextPortText = port !== undefined ? String(port) : portText;
    const nextPathText = path !== undefined ? path : pathText;
    const nextPortNum = parsePort(nextPortText);
    if (nextPortNum === null) return;
    setPortText(nextPortText);
    setPathText(nextPathText);
    autoOpenAttemptedRef.current = true;
    void openPreview(false, { portText: nextPortText, pathText: nextPathText });
  }, [launchToken, tunnelSupported, serverId, port, path, portText, pathText, openPreview]);

  if (!tunnelSupported) {
    return (
      <div
        data-testid="local-web-preview-app-required"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 12,
          height: '100%',
          minHeight: 0,
          padding: 24,
          textAlign: 'center',
          color: 'var(--light-text-secondary, #cbd5e1)',
          background: 'var(--light-bg, #080b10)',
        }}
      >
        <div style={{ fontSize: 32 }}>🖥️</div>
        <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--light-text, #f1f5f9)' }}>
          {t('localWebPreview.appRequiredTitle')}
        </div>
        <div style={{ maxWidth: 380, fontSize: 13, lineHeight: 1.55, color: 'var(--light-text-muted, #94a3b8)' }}>
          {t('localWebPreview.appRequiredDesc')}
        </div>
        <a
          class="btn btn-primary"
          href={DOWNLOAD_APP_URL}
          target="_blank"
          rel="noopener noreferrer"
          style={{ textDecoration: 'none' }}
        >
          {t('localWebPreview.downloadApp')}
        </a>
      </div>
    );
  }

  const previewStatus = preview
    ? `${t('localWebPreview.previewing')} ${preview.previewUrl}`
    : t('localWebPreview.empty');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: collapsed ? 0 : 8, height: '100%', minHeight: 0, padding: collapsed ? 0 : 10, color: 'var(--light-text-secondary, #cbd5e1)' }}>
      {!collapsed && (
        <>
          <form onSubmit={handleSubmit} style={{ display: 'grid', gridTemplateColumns: '88px 1fr auto', gap: 8, alignItems: 'end' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
              <span style={{ fontSize: 11, color: 'var(--light-text-muted, #94a3b8)' }}>{t('localWebPreview.port')}</span>
              <InputWithHistory
                value={portText}
                onValue={setPortText}
                history={portHistory.history}
                historyLabelKey="localWebPreview.portHistoryLabel"
                placeholder="3000"
                inputMode="numeric"
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
              <span style={{ fontSize: 11, color: 'var(--light-text-muted, #94a3b8)' }}>{t('localWebPreview.path')}</span>
              <InputWithHistory
                value={pathText}
                onValue={setPathText}
                history={pathHistory.history}
                historyLabelKey="localWebPreview.pathHistoryLabel"
                placeholder="/"
              />
            </label>
            <button class="btn btn-primary" type="submit" disabled={!isReady || loading}>
              {loading ? t('common.loading') : t('localWebPreview.open')}
            </button>
          </form>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              class="btn btn-secondary"
              type="button"
              onClick={() => navigateHistory(-1)}
              disabled={!preview}
              title={t('localWebPreview.back')}
              aria-label={t('localWebPreview.back')}
              style={{ padding: '4px 10px', lineHeight: 1 }}
            >
              <span aria-hidden="true">←</span>
            </button>
            <button
              class="btn btn-secondary"
              type="button"
              onClick={() => navigateHistory(1)}
              disabled={!preview}
              title={t('localWebPreview.forward')}
              aria-label={t('localWebPreview.forward')}
              style={{ padding: '4px 10px', lineHeight: 1 }}
            >
              <span aria-hidden="true">→</span>
            </button>
            <button class="btn btn-secondary" type="button" onClick={() => void openPreview(true)} disabled={!isReady || loading}>
              {t('localWebPreview.refresh')}
            </button>
            <button class="btn btn-secondary" type="button" onClick={() => void handleOpenInNewTab()} disabled={!isReady || loading}>
              {t('localWebPreview.openInNewTab')}
            </button>
            <button class="btn btn-secondary" type="button" onClick={handleClosePreview} disabled={!preview && !loading}>
              {t('localWebPreview.closePreview')}
            </button>
            <span style={{ fontSize: 11, color: 'var(--light-text-muted, #64748b)' }}>
              {preview ? preview.previewUrl : t('localWebPreview.sandboxNote')}
            </span>
          </div>

          {error && (
            <div style={{ color: 'var(--light-danger, #fda4af)', fontSize: 12, lineHeight: 1.4, background: 'var(--light-danger-bg, #450a0a)', border: '1px solid var(--light-border, #7f1d1d)', borderRadius: 6, padding: '8px 10px' }}>
              {error}
            </div>
          )}
        </>
      )}

      {collapsed && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px', background: 'var(--light-bg-elevated, #14181f)', borderBottom: '1px solid var(--light-border, rgba(255, 255, 255, 0.09))', flexShrink: 0 }}>
          <button
            class="btn btn-secondary"
            type="button"
            onClick={() => navigateHistory(-1)}
            disabled={!preview}
            title={t('localWebPreview.back')}
            aria-label={t('localWebPreview.back')}
            style={{ padding: '2px 7px', fontSize: 11, lineHeight: 1 }}
          >
            <span aria-hidden="true">←</span>
          </button>
          <button
            class="btn btn-secondary"
            type="button"
            onClick={() => navigateHistory(1)}
            disabled={!preview}
            title={t('localWebPreview.forward')}
            aria-label={t('localWebPreview.forward')}
            style={{ padding: '2px 7px', fontSize: 11, lineHeight: 1 }}
          >
            <span aria-hidden="true">→</span>
          </button>
          <button class="btn btn-secondary" type="button" onClick={() => void openPreview(true)} disabled={!isReady || loading} style={{ padding: '2px 8px', fontSize: 11 }}>
            {t('localWebPreview.refresh')}
          </button>
          <span style={{ flex: 1, fontSize: 11, color: 'var(--light-text-muted, #64748b)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {preview ? preview.previewUrl : `:${portText}${pathText !== '/' ? pathText : ''}`}
          </span>
          <button onClick={() => setCollapsed(false)} style={{ background: 'none', border: 'none', color: 'var(--light-text-muted, #94a3b8)', cursor: 'pointer', fontSize: 14, padding: '2px 4px' }} title={t('remote_desktop.expand_toolbar')}>▾</button>
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, position: 'relative', background: 'var(--light-bg, #080b10)', border: collapsed ? 'none' : '1px solid var(--light-border, rgba(255, 255, 255, 0.12))', borderRadius: collapsed ? 0 : 8, overflow: 'hidden' }}>
        {!collapsed && preview && (
          <button
            onClick={() => setCollapsed(true)}
            style={{ position: 'absolute', top: 4, right: 4, zIndex: 10, background: 'var(--light-bg-elevated, rgba(20,24,31,0.78))', border: '1px solid var(--light-border, rgba(255,255,255,0.14))', borderRadius: 4, color: 'var(--light-text-muted, #94a3b8)', cursor: 'pointer', fontSize: 12, padding: '2px 6px', lineHeight: 1 }}
            title={t('remote_desktop.collapse_toolbar')}
          >▴</button>
        )}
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
        {preview && !isOffloaded ? null : preview && isOffloaded ? (
          <div
            data-testid="local-web-preview-offloaded"
            aria-hidden="true"
            style={{ width: '100%', height: '100%' }}
          />
        ) : (
          <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'center', justifyContent: 'center', color: 'var(--light-text-muted, #64748b)', textAlign: 'center', padding: 24 }}>
            <div style={{ fontSize: 28 }}>🌐</div>
            <div style={{ maxWidth: 360, fontSize: 13, lineHeight: 1.5 }}>{previewStatus}</div>
          </div>
        )}

        {preview && !isOffloaded && !iframeLoaded && (
          <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--light-bg, #080b10)', color: 'var(--light-text-muted, #94a3b8)', pointerEvents: 'none' }}>
            {t('localWebPreview.opening')}
          </div>
        )}
      </div>
    </div>
  );
}
