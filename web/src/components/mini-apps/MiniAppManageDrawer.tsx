import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  MINI_APP_ERROR_CODE,
  buildMiniAppLoopbackUrl,
  type MiniAppLogsResponse,
  type MiniAppRecord,
  type MiniAppRuntimeStatus,
  type MiniAppSchemaResponse,
} from '@shared/mini-apps.js';
import { getExpectedUserId, subscribeAuthIdentityChange } from '../../api.js';
import { mapMiniAppErrorCode, type MiniAppUiErrorCode } from '../../api/mini-apps.js';
import { shareBlobOrDownload } from '../../browser-download.js';
import type { MiniAppBackupExportResult, MiniAppServerPollStatus } from '../../hooks/useMiniApps.js';
import { MiniAppStatusBadge, type MiniAppDisplayState } from './MiniAppStatusBadge.js';
import { MiniAppDeployPanel } from './MiniAppDeployPanel.js';
import type { PreviewServerOption } from '../LocalPreviewBookmarksView.js';

export type MiniAppDrawerTab = 'overview' | 'logs' | 'schema';

const LOG_FOLLOW_INTERVAL_MS = 3_000;

interface PendingBackupState {
  filename: string;
  sizeBytes: number;
  blob: Blob;
  accountId: string;
}

function readDrawerAccountId(): string {
  try {
    const id = getExpectedUserId?.();
    return typeof id === 'string' ? id.trim() : '';
  } catch {
    return '';
  }
}

export interface MiniAppManageDrawerProps {
  open: boolean;
  serverId: string;
  serverName: string;
  availableServers?: readonly PreviewServerOption[];
  appId: string;
  record: MiniAppRecord | null;
  recordConfirmed?: boolean;
  serverStatus?: MiniAppServerPollStatus;
  busyAction: string | null;
  error: MiniAppUiErrorCode | null;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onLoadDetail?: () => Promise<MiniAppRecord | null>;
  onStart: () => Promise<MiniAppRuntimeStatus | null>;
  onStop: () => Promise<MiniAppRuntimeStatus | null>;
  onRestart: () => Promise<MiniAppRuntimeStatus | null>;
  onExportBackup: () => Promise<MiniAppBackupExportResult>;
  onUninstall: (keepBookmark: boolean) => Promise<boolean>;
  onLoadLogs: (lines?: number) => Promise<MiniAppLogsResponse>;
  onLoadSchema: () => Promise<MiniAppSchemaResponse>;
  onClearError: () => void;
  initialTab?: MiniAppDrawerTab;
}

export function formatMiniAppError(
  t: (key: string) => string,
  code: MiniAppUiErrorCode | null | undefined,
): string | null {
  if (!code) return null;
  switch (code) {
    case 'daemon_offline': return t('miniApps.error.daemonOffline');
    case 'unsupported': return t('miniApps.error.unsupported');
    case 'timeout': return t('miniApps.error.timeout');
    case 'backup_too_large': return t('miniApps.error.backupTooLarge');
    case 'deploy_too_large': return t('miniApps.error.deployTooLarge');
    case 'invalid_archive': return t('miniApps.error.invalidArchive');
    case 'deploy_failed': return t('miniApps.error.deployFailed');
    case 'forbidden': return t('miniApps.error.forbidden');
    case 'controlled_node_denied': return t('miniApps.error.controlledNode');
    case 'app_not_found': return t('miniApps.error.notFound');
    case MINI_APP_ERROR_CODE.INVALID_REQUEST: return t('miniApps.error.invalidRequest');
    default: return t('miniApps.error.generic');
  }
}

export function formatMiniAppUptime(
  t: (key: string, params?: Record<string, number>) => string,
  startedAt: number | null | undefined,
  now = Date.now(),
): string {
  if (!startedAt || startedAt <= 0) return '—';
  const totalSec = Math.max(0, Math.floor((now - startedAt) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return t('miniApps.duration.hms', { h, m, s });
  if (m > 0) return t('miniApps.duration.ms', { m, s });
  return t('miniApps.duration.s', { s });
}

function formatLocalizedBytes(
  t: (key: string, params?: Record<string, string>) => string,
  bytes: number,
  locale?: string,
): string {
  const safeLocale = locale || undefined;
  if (bytes < 1024) {
    const value = new Intl.NumberFormat(safeLocale, { maximumFractionDigits: 0 }).format(bytes);
    return t('miniApps.size.bytes', { value });
  }
  if (bytes < 1024 * 1024) {
    const value = new Intl.NumberFormat(safeLocale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(bytes / 1024);
    return t('miniApps.size.kb', { value });
  }
  const value = new Intl.NumberFormat(safeLocale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(bytes / (1024 * 1024));
  return t('miniApps.size.mb', { value });
}

function formatStorageLabel(
  t: (key: string) => string,
  storage: string | null | undefined,
): string {
  if (!storage) return t('miniApps.storage.unknown');
  const lower = storage.trim().toLowerCase();
  if (lower === 'sqlite') return t('miniApps.storage.sqlite');
  if (lower === 'json') return t('miniApps.storage.json');
  return storage;
}

function isLiveRunningRuntime(runtime: MiniAppRuntimeStatus | null | undefined, stale: boolean): boolean {
  if (stale || !runtime) return false;
  if (runtime.pid === null || typeof runtime.startedAt !== 'number' || runtime.startedAt <= 0) return false;
  return runtime.state === 'healthy' || runtime.state === 'starting' || runtime.state === 'unhealthy';
}

function resolveDrawerBadgeState(
  record: MiniAppRecord | null,
  serverStatus: MiniAppServerPollStatus | undefined,
  effectiveConfirmed: boolean,
): MiniAppDisplayState {
  if (serverStatus === 'offline') return 'offline';
  if (serverStatus === 'unsupported') return 'unsupported';
  if (serverStatus === 'error') return 'error';
  if (!record || !effectiveConfirmed) return 'unknown';
  return record.runtime.state;
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; message?: unknown };
  if (rec.name === 'AbortError') return true;
  return typeof rec.message === 'string' && /abort|cancel/i.test(rec.message);
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to false.
  }
  return false;
}

/** Isolated 1Hz uptime leaf: ticks only while drawer is open and app has a live non-stale runtime. */
function MiniAppUptimeValue({
  active,
  startedAt,
}: {
  active: boolean;
  startedAt: number | null | undefined;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active || !startedAt || startedAt <= 0) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active, startedAt]);

  return (
    <span class="ma-meta-value ma-mono ma-uptime-leaf" data-testid="ma-uptime-value">
      {active ? formatMiniAppUptime(t, startedAt, now) : '—'}
    </span>
  );
}

export function MiniAppManageDrawer({
  open,
  serverId,
  serverName,
  availableServers = [],
  appId,
  record,
  recordConfirmed,
  serverStatus = 'idle',
  busyAction,
  error,
  onClose,
  onRefresh,
  onLoadDetail,
  onStart,
  onStop,
  onRestart,
  onExportBackup,
  onUninstall,
  onLoadLogs,
  onLoadSchema,
  onClearError,
  initialTab = 'overview',
}: MiniAppManageDrawerProps) {
  const { t, i18n } = useTranslation();
  const [tab, setTab] = useState<MiniAppDrawerTab>(initialTab);
  const [logs, setLogs] = useState<MiniAppLogsResponse | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<MiniAppUiErrorCode | null>(null);
  const [schemaData, setSchemaData] = useState<MiniAppSchemaResponse | null>(null);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [schemaError, setSchemaError] = useState<MiniAppUiErrorCode | null>(null);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [keepBookmark, setKeepBookmark] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<'logs' | 'schema' | null>(null);
  const [backupNotice, setBackupNotice] = useState<{ kind: 'success' | 'warn'; text: string } | null>(null);
  const [pendingBackup, setPendingBackup] = useState<PendingBackupState | null>(null);
  const [savingPending, setSavingPending] = useState(false);

  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const accountIdRef = useRef(readDrawerAccountId());
  const targetKey = `${serverId}\0${appId}`;
  const activeTargetKeyRef = useRef(targetKey);
  activeTargetKeyRef.current = targetKey;
  const contextGenRef = useRef(0);
  const logsSeqRef = useRef(0);
  const logsInFlightRef = useRef<{ gen: number; key: string; promise: Promise<void> } | null>(null);
  const logsQueuedRef = useRef<{ gen: number; key: string; showSpinner: boolean } | null>(null);
  const schemaSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onLoadLogsRef = useRef(onLoadLogs);
  onLoadLogsRef.current = onLoadLogs;
  const onLoadSchemaRef = useRef(onLoadSchema);
  onLoadSchemaRef.current = onLoadSchema;
  const onLoadDetailRef = useRef(onLoadDetail);
  onLoadDetailRef.current = onLoadDetail;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const isCurrentContext = useCallback((gen: number, key: string) => (
    mountedRef.current
    && openRef.current
    && contextGenRef.current === gen
    && activeTargetKeyRef.current === key
  ), []);

  const resetTransientState = useCallback(() => {
    contextGenRef.current += 1;
    logsSeqRef.current += 1;
    logsInFlightRef.current = null;
    logsQueuedRef.current = null;
    schemaSeqRef.current += 1;
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setPendingBackup(null);
    setSavingPending(false);
    setConfirmUninstall(false);
    setKeepBookmark(false);
    setBackupNotice(null);
    setCopiedTarget(null);
    setLogs(null);
    setLogsLoading(false);
    setLogsError(null);
    setSchemaData(null);
    setSchemaLoading(false);
    setSchemaError(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      contextGenRef.current += 1;
      logsInFlightRef.current = null;
      logsQueuedRef.current = null;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeAuthIdentityChange(() => {
      const nextAccount = readDrawerAccountId();
      if (nextAccount !== accountIdRef.current) {
        accountIdRef.current = nextAccount;
        resetTransientState();
        if (openRef.current) {
          onCloseRef.current();
        }
      }
    });
    return unsubscribe;
  }, [resetTransientState]);

  useEffect(() => {
    resetTransientState();
    if (!open) return;
    setTab(initialTab);
    if (serverId && appId && onLoadDetailRef.current) {
      void onLoadDetailRef.current();
    }
  }, [open, serverId, appId, initialTab, resetTransientState]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const fetchLogs = useCallback((showSpinner = true): Promise<void> => {
    const gen = contextGenRef.current;
    const key = activeTargetKeyRef.current;
    const active = logsInFlightRef.current;
    if (active && active.gen === gen && active.key === key) {
      // Coalesce overlapping follow/manual/visibility triggers into one follow-up fetch after settlement.
      logsQueuedRef.current = {
        gen,
        key,
        showSpinner: Boolean(logsQueuedRef.current?.gen === gen && logsQueuedRef.current?.key === key && logsQueuedRef.current.showSpinner) || showSpinner,
      };
      return active.promise;
    }

    const runOnce = async (spinner: boolean): Promise<void> => {
      const seq = ++logsSeqRef.current;
      if (spinner) setLogsLoading(true);
      setLogsError(null);
      try {
        const res = await onLoadLogsRef.current(150);
        if (!isCurrentContext(gen, key) || seq !== logsSeqRef.current) return;
        setLogs(res);
      } catch (err) {
        if (!isCurrentContext(gen, key) || seq !== logsSeqRef.current) return;
        setLogsError(mapMiniAppErrorCode(err));
      } finally {
        if (isCurrentContext(gen, key) && seq === logsSeqRef.current) {
          setLogsLoading(false);
        }
      }
    };

    const promise = (async () => {
      try {
        await runOnce(showSpinner);
        while (isCurrentContext(gen, key)) {
          const queued = logsQueuedRef.current;
          if (!queued || queued.gen !== gen || queued.key !== key) break;
          logsQueuedRef.current = null;
          await runOnce(queued.showSpinner);
        }
      } finally {
        if (logsInFlightRef.current?.gen === gen && logsInFlightRef.current?.key === key) {
          logsInFlightRef.current = null;
        }
      }
    })();

    logsInFlightRef.current = { gen, key, promise };
    return promise;
  }, [isCurrentContext]);

  const fetchSchema = useCallback(async () => {
    const gen = contextGenRef.current;
    const key = activeTargetKeyRef.current;
    const seq = ++schemaSeqRef.current;
    setSchemaLoading(true);
    setSchemaError(null);
    try {
      const res = await onLoadSchemaRef.current();
      if (!isCurrentContext(gen, key) || seq !== schemaSeqRef.current) return;
      setSchemaData(res);
    } catch (err) {
      if (!isCurrentContext(gen, key) || seq !== schemaSeqRef.current) return;
      setSchemaError(mapMiniAppErrorCode(err));
    } finally {
      if (isCurrentContext(gen, key) && seq === schemaSeqRef.current) {
        setSchemaLoading(false);
      }
    }
  }, [isCurrentContext]);

  // Non-overlapping bounded log-follow loop while Logs tab is open & document is visible.
  useEffect(() => {
    if (!open || tab !== 'logs' || !serverId || !appId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const gen = contextGenRef.current;
    const key = `${serverId}\0${appId}`;

    const scheduleNext = () => {
      if (cancelled || !isCurrentContext(gen, key)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (cancelled || !isCurrentContext(gen, key)) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          scheduleNext();
          return;
        }
        void fetchLogs(false).finally(scheduleNext);
      }, LOG_FOLLOW_INTERVAL_MS);
    };

    void fetchLogs(true).finally(scheduleNext);

    const onVisibility = () => {
      if (
        !cancelled
        && isCurrentContext(gen, key)
        && typeof document !== 'undefined'
        && document.visibilityState === 'visible'
      ) {
        if (timer) clearTimeout(timer);
        void fetchLogs(false).finally(scheduleNext);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [open, tab, serverId, appId, fetchLogs, isCurrentContext]);

  // AI Schema stays strictly on-demand (loaded once per tab visit / target switch or manual Refresh).
  useEffect(() => {
    if (!open || tab !== 'schema' || !serverId || !appId) return;
    void fetchSchema();
  }, [open, tab, serverId, appId, fetchSchema]);

  const handleCopy = async (kind: 'logs' | 'schema', text: string) => {
    if (!text) return;
    const gen = contextGenRef.current;
    const key = activeTargetKeyRef.current;
    const ok = await copyText(text);
    if (!ok || !isCurrentContext(gen, key)) return;
    setCopiedTarget(kind);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      if (isCurrentContext(gen, key)) {
        setCopiedTarget((prev) => (prev === kind ? null : prev));
      }
    }, 1800);
  };

  const handleExportBackup = async () => {
    const gen = contextGenRef.current;
    const key = activeTargetKeyRef.current;
    const startedAccount = readDrawerAccountId();
    setBackupNotice(null);
    setPendingBackup(null);
    try {
      const result = await onExportBackup();
      if (
        result.status === 'stale'
        || !isCurrentContext(gen, key)
        || readDrawerAccountId() !== startedAccount
      ) {
        return;
      }
      const formattedSize = formatLocalizedBytes(t, result.sizeBytes, i18n?.language);
      if (result.status === 'ready') {
        setPendingBackup({
          filename: result.filename,
          sizeBytes: result.sizeBytes,
          blob: result.blob,
          accountId: startedAccount,
        });
        setBackupNotice({
          kind: 'warn',
          text: t('miniApps.backupReadyToSave', { size: formattedSize }),
        });
      } else if (result.status === 'shared') {
        setBackupNotice({
          kind: 'success',
          text: t('miniApps.backupShared', { filename: result.filename, size: formattedSize }),
        });
      } else if (result.status === 'downloaded') {
        setBackupNotice({
          kind: 'success',
          text: t('miniApps.backupExported', { filename: result.filename, size: formattedSize }),
        });
      } else {
        setBackupNotice({
          kind: 'warn',
          text: t('miniApps.backupCancelled'),
        });
      }
    } catch {
      // Error is surfaced through `error` prop from the hook.
    }
  };

  // Fresh synchronous button click invokes `shareBlobOrDownload` with zero preceding await.
  const handleSavePendingBackup = () => {
    if (!pendingBackup || savingPending) return;
    const gen = contextGenRef.current;
    const key = activeTargetKeyRef.current;
    const staged = pendingBackup;
    if (staged.accountId !== readDrawerAccountId()) {
      setPendingBackup(null);
      setBackupNotice(null);
      return;
    }
    setSavingPending(true);
    const promise = shareBlobOrDownload(staged.blob, staged.filename);
    void promise.then((delivery) => {
      if (!isCurrentContext(gen, key) || staged.accountId !== readDrawerAccountId()) return;
      const formattedSize = formatLocalizedBytes(t, staged.sizeBytes, i18n?.language);
      setPendingBackup(null);
      setBackupNotice({
        kind: 'success',
        text: delivery === 'shared'
          ? t('miniApps.backupShared', { filename: staged.filename, size: formattedSize })
          : t('miniApps.backupExported', { filename: staged.filename, size: formattedSize }),
      });
    }).catch((err) => {
      if (!isCurrentContext(gen, key) || staged.accountId !== readDrawerAccountId()) return;
      if (isAbortLikeError(err)) {
        setBackupNotice({ kind: 'warn', text: t('miniApps.backupCancelled') });
      } else {
        setBackupNotice({ kind: 'warn', text: formatMiniAppError(t, mapMiniAppErrorCode(err)) ?? t('miniApps.error.generic') });
      }
    }).finally(() => {
      if (isCurrentContext(gen, key)) {
        setSavingPending(false);
      }
    });
  };

  const handleConfirmUninstall = async () => {
    const gen = contextGenRef.current;
    const key = activeTargetKeyRef.current;
    const ok = await onUninstall(keepBookmark);
    if (!isCurrentContext(gen, key)) return;
    if (ok) {
      setConfirmUninstall(false);
      onCloseRef.current();
    }
  };

  const handleRefresh = async () => {
    await onRefresh();
    if (onLoadDetailRef.current && openRef.current) {
      await onLoadDetailRef.current();
    }
  };

  const isUnreachable = serverStatus === 'offline' || serverStatus === 'unsupported' || serverStatus === 'error';
  const effectiveConfirmed = recordConfirmed !== undefined ? recordConfirmed : serverStatus === 'ok';
  const isStale = isUnreachable || !effectiveConfirmed;
  const badgeState = resolveDrawerBadgeState(record, serverStatus, effectiveConfirmed);
  const port = record?.runtime.port ?? record?.manifest.port ?? null;
  const isRunning = Boolean(
    record
    && !isStale
    && (record.runtime.state === 'healthy' || record.runtime.state === 'starting' || record.runtime.state === 'unhealthy'),
  );
  const uptimeActive = open && isLiveRunningRuntime(record?.runtime, isStale);
  const isBusy = Boolean(busyAction) || savingPending;
  const formattedError = formatMiniAppError(t, error);
  const schemaText = schemaData?.schema !== undefined && schemaData?.schema !== null
    ? JSON.stringify(schemaData.schema, null, 2)
    : '';
  const logsText = logs?.lines.join('\n') ?? '';
  const displayName = record?.manifest.name || appId;

  return (
    <div
      class={`ma-drawer-overlay${open ? ' is-open' : ''}`}
      data-testid="ma-manage-drawer-overlay"
      aria-hidden={!open}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <aside
        class="ma-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={t('miniApps.drawerTitle', { name: displayName })}
        data-testid="ma-manage-drawer"
      >
        <header class="ma-drawer-header">
          <div class="ma-drawer-heading">
            <div class="ma-drawer-title-row">
              <h3 class="ma-drawer-title">{displayName}</h3>
              <MiniAppStatusBadge state={badgeState} />
            </div>
            <div class="ma-drawer-subtitle">
              {`${serverName || serverId}${port ? ` · :${port}` : ''}`}
            </div>
          </div>
          <div class="ma-drawer-header-actions">
            <button
              type="button"
              class="ma-icon-btn"
              data-testid="ma-refresh-btn"
              aria-label={t('miniApps.actions.refresh')}
              title={t('miniApps.actions.refresh')}
              disabled={isBusy}
              onClick={() => void handleRefresh()}
            >
              ↻
            </button>
            <button
              type="button"
              class="ma-icon-btn"
              data-testid="ma-close-btn"
              aria-label={t('common.close')}
              title={t('common.close')}
              onClick={() => onCloseRef.current()}
            >
              ✕
            </button>
          </div>
        </header>

        <nav class="ma-tabs" role="tablist" aria-label={t('miniApps.tabsLabel')}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'overview'}
            class={`ma-tab${tab === 'overview' ? ' is-active' : ''}`}
            data-testid="ma-tab-overview"
            onClick={() => setTab('overview')}
          >
            {t('miniApps.tabs.overview')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'logs'}
            class={`ma-tab${tab === 'logs' ? ' is-active' : ''}`}
            data-testid="ma-tab-logs"
            onClick={() => setTab('logs')}
          >
            {t('miniApps.tabs.logs')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'schema'}
            class={`ma-tab${tab === 'schema' ? ' is-active' : ''}`}
            data-testid="ma-tab-schema"
            onClick={() => setTab('schema')}
          >
            {t('miniApps.tabs.schema')}
          </button>
        </nav>

        {formattedError && (
          <div class="ma-alert is-error" role="alert" data-testid="ma-drawer-error">
            <span class="ma-alert-content">{formattedError}</span>
            <button type="button" class="ma-link-btn" onClick={onClearError}>
              {t('common.close')}
            </button>
          </div>
        )}

        {backupNotice && (
          <div
            class={`ma-alert ${backupNotice.kind === 'success' ? 'is-success' : 'is-warn'}`}
            role="status"
            data-testid="ma-backup-notice"
          >
            <span class="ma-alert-content">{backupNotice.text}</span>
          </div>
        )}

        <div class="ma-drawer-body">
          {tab === 'overview' && (
            <div class="ma-overview" data-testid="ma-panel-overview">
              {!record ? (
                <div class="ma-empty-box" data-testid="ma-unavailable-box">
                  <p>{t('miniApps.unavailableHint')}</p>
                  <button
                    type="button"
                    class="ma-btn"
                    onClick={() => void handleRefresh()}
                  >
                    {t('miniApps.actions.refresh')}
                  </button>
                </div>
              ) : (
                <>
                  {isStale && (
                    <div class="ma-alert is-warn" role="status" data-testid="ma-stale-banner">
                      <span class="ma-alert-content">{t('miniApps.staleStatusHint')}</span>
                    </div>
                  )}

                  {pendingBackup && (
                    <div class="ma-pending-backup" data-testid="ma-pending-backup">
                      <span>{pendingBackup.filename}</span>
                      <div class="ma-pending-backup-actions">
                        <button
                          type="button"
                          class="ma-btn is-primary is-small"
                          data-testid="ma-save-backup-btn"
                          disabled={savingPending}
                          onClick={handleSavePendingBackup}
                        >
                          {savingPending ? t('common.loading') : t('miniApps.actions.saveBackup')}
                        </button>
                        <button
                          type="button"
                          class="ma-btn is-small"
                          disabled={savingPending}
                          onClick={() => {
                            setPendingBackup(null);
                            setBackupNotice(null);
                          }}
                        >
                          {t('miniApps.actions.dismiss')}
                        </button>
                      </div>
                    </div>
                  )}

                  <div class="ma-meta-grid">
                    <div class="ma-meta-item">
                      <span class="ma-meta-label">{t('miniApps.meta.id')}</span>
                      <span class="ma-meta-value ma-mono">{record.manifest.id}</span>
                    </div>
                    <div class="ma-meta-item">
                      <span class="ma-meta-label">{t('miniApps.meta.version')}</span>
                      <span class="ma-meta-value ma-mono">{record.manifest.version}</span>
                    </div>
                    <div class="ma-meta-item is-wide">
                      <span class="ma-meta-label">{t('miniApps.meta.port')}</span>
                      <span class="ma-meta-value ma-mono">
                        {port !== null ? buildMiniAppLoopbackUrl(port) : '—'}
                      </span>
                    </div>
                    <div class="ma-meta-item">
                      <span class="ma-meta-label">{t('miniApps.meta.pid')}</span>
                      <span class="ma-meta-value ma-mono">{isStale ? '—' : (record.runtime.pid ?? '—')}</span>
                    </div>
                    <div class="ma-meta-item">
                      <span class="ma-meta-label">{t('miniApps.meta.uptime')}</span>
                      <MiniAppUptimeValue active={uptimeActive} startedAt={record.runtime.startedAt} />
                    </div>
                    <div class="ma-meta-item">
                      <span class="ma-meta-label">{t('miniApps.meta.restarts')}</span>
                      <span class="ma-meta-value ma-mono">{record.runtime.restartCountInWindow}</span>
                    </div>
                    <div class="ma-meta-item">
                      <span class="ma-meta-label">{t('miniApps.meta.storage')}</span>
                      <span class="ma-meta-value" data-testid="ma-storage-value">
                        {formatStorageLabel(t, record.runtime.storage)}
                      </span>
                    </div>
                  </div>

                  {record.manifest.description && (
                    <p class="ma-description">{record.manifest.description}</p>
                  )}

                  {record.runtime.lastError && (
                    <div class="ma-alert is-error" data-testid="ma-last-error">
                      <span class="ma-alert-content">
                        <strong>{t('miniApps.meta.lastError')}: </strong>
                        <span>{record.runtime.lastError}</span>
                      </span>
                    </div>
                  )}

                  {record.runtime.crashLogTail.length > 0 && (
                    <div class="ma-crash-section">
                      <div class="ma-section-label">{t('miniApps.crashLogTitle')}</div>
                      <pre class="ma-code-viewer is-compact" data-testid="ma-crash-log">
                        {record.runtime.crashLogTail.join('\n')}
                      </pre>
                    </div>
                  )}

                  <div class="ma-actions-section">
                    <div class="ma-section-label">{t('miniApps.actionsTitle')}</div>
                    <div class="ma-action-buttons">
                      <button
                        type="button"
                        class="ma-btn is-primary"
                        data-testid="ma-action-start"
                        disabled={isBusy || isRunning}
                        onClick={() => void onStart()}
                      >
                        {busyAction === 'start' ? t('common.loading') : t('miniApps.actions.start')}
                      </button>
                      <button
                        type="button"
                        class="ma-btn"
                        data-testid="ma-action-stop"
                        disabled={isBusy || (!isStale && record.runtime.state === 'stopped')}
                        onClick={() => void onStop()}
                      >
                        {busyAction === 'stop' ? t('common.loading') : t('miniApps.actions.stop')}
                      </button>
                      <button
                        type="button"
                        class="ma-btn"
                        data-testid="ma-action-restart"
                        disabled={isBusy}
                        onClick={() => void onRestart()}
                      >
                        {busyAction === 'restart' ? t('common.loading') : t('miniApps.actions.restart')}
                      </button>
                      <button
                        type="button"
                        class="ma-btn"
                        data-testid="ma-action-backup"
                        disabled={isBusy}
                        onClick={() => void handleExportBackup()}
                      >
                        {busyAction === 'backup' ? t('common.loading') : t('miniApps.actions.exportBackup')}
                      </button>
                    </div>
                  </div>

                  {!isStale && (
                    <MiniAppDeployPanel
                      open={open}
                      sourceServerId={serverId}
                      appId={appId}
                      availableServers={availableServers}
                      disabled={isBusy}
                      formatError={(code) => formatMiniAppError(t, code)}
                    />
                  )}

                  <div class="ma-danger-zone">
                    {!confirmUninstall ? (
                      <button
                        type="button"
                        class="ma-btn is-danger-ghost"
                        data-testid="ma-action-uninstall"
                        disabled={isBusy}
                        onClick={() => setConfirmUninstall(true)}
                      >
                        {t('miniApps.actions.uninstall')}
                      </button>
                    ) : (
                      <div class="ma-uninstall-confirm" data-testid="ma-uninstall-confirm">
                        <p class="ma-uninstall-warning">{t('miniApps.uninstallConfirmText', { name: displayName })}</p>
                        <label class="ma-checkbox-row">
                          <input
                            type="checkbox"
                            data-testid="ma-keep-bookmark-checkbox"
                            checked={keepBookmark}
                            onChange={(e) => setKeepBookmark((e.currentTarget as HTMLInputElement).checked)}
                          />
                          <span>{t('miniApps.keepBookmarkOption')}</span>
                        </label>
                        <div class="ma-uninstall-buttons">
                          <button
                            type="button"
                            class="ma-btn is-danger"
                            data-testid="ma-confirm-uninstall-btn"
                            disabled={isBusy}
                            onClick={() => void handleConfirmUninstall()}
                          >
                            {busyAction === 'uninstall' ? t('common.loading') : t('miniApps.actions.confirmUninstall')}
                          </button>
                          <button
                            type="button"
                            class="ma-btn"
                            disabled={isBusy}
                            onClick={() => setConfirmUninstall(false)}
                          >
                            {t('common.cancel')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {tab === 'logs' && (
            <div class="ma-tab-panel" data-testid="ma-panel-logs">
              <div class="ma-toolbar">
                <span class="ma-toolbar-meta">
                  {logs ? t('miniApps.logsCount', { count: logs.totalLines }) : t('miniApps.tabs.logs')}
                </span>
                <div class="ma-toolbar-actions">
                  <button
                    type="button"
                    class="ma-btn is-small"
                    data-testid="ma-logs-refresh"
                    disabled={logsLoading}
                    onClick={() => void fetchLogs(true)}
                  >
                    {t('miniApps.actions.refresh')}
                  </button>
                  <button
                    type="button"
                    class="ma-btn is-small"
                    data-testid="ma-logs-copy"
                    disabled={!logsText}
                    onClick={() => void handleCopy('logs', logsText)}
                  >
                    {copiedTarget === 'logs' ? t('miniApps.copied') : t('miniApps.actions.copy')}
                  </button>
                </div>
              </div>
              {logs?.truncated && (
                <div class="ma-hint-banner">{t('miniApps.logsTruncated')}</div>
              )}
              {logsError && (
                <div class="ma-alert is-error">
                  <span class="ma-alert-content">{formatMiniAppError(t, logsError)}</span>
                </div>
              )}
              {logsLoading && !logs ? (
                <div class="ma-empty-box">{t('common.loading')}</div>
              ) : logsText ? (
                <pre class="ma-code-viewer" data-testid="ma-logs-viewer">{logsText}</pre>
              ) : (
                <div class="ma-empty-box">{t('miniApps.logsEmpty')}</div>
              )}
            </div>
          )}

          {tab === 'schema' && (
            <div class="ma-tab-panel" data-testid="ma-panel-schema">
              <div class="ma-toolbar">
                <span class="ma-toolbar-meta">{record?.manifest.schemaPath ?? '/api/schema'}</span>
                <div class="ma-toolbar-actions">
                  <button
                    type="button"
                    class="ma-btn is-small"
                    data-testid="ma-schema-refresh"
                    disabled={schemaLoading}
                    onClick={() => void fetchSchema()}
                  >
                    {t('miniApps.actions.refresh')}
                  </button>
                  <button
                    type="button"
                    class="ma-btn is-small"
                    data-testid="ma-schema-copy"
                    disabled={!schemaText}
                    onClick={() => void handleCopy('schema', schemaText)}
                  >
                    {copiedTarget === 'schema' ? t('miniApps.copied') : t('miniApps.actions.copy')}
                  </button>
                </div>
              </div>
              {schemaError && (
                <div class="ma-alert is-error">
                  <span class="ma-alert-content">{formatMiniAppError(t, schemaError)}</span>
                </div>
              )}
              {schemaLoading && !schemaData ? (
                <div class="ma-empty-box">{t('common.loading')}</div>
              ) : schemaData?.available && schemaText ? (
                <pre class="ma-code-viewer" data-testid="ma-schema-viewer">{schemaText}</pre>
              ) : (
                <div class="ma-empty-box" data-testid="ma-schema-empty">
                  <p>
                    {schemaData?.reason === 'app_not_running'
                      ? t('miniApps.schemaNotRunning')
                      : t('miniApps.schemaUnavailable')}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
