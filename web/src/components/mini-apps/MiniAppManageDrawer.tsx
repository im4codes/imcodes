import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  buildMiniAppLoopbackUrl,
  type MiniAppLogsResponse,
  type MiniAppRecord,
  type MiniAppRuntimeStatus,
  type MiniAppSchemaResponse,
} from '@shared/mini-apps.js';
import { mapMiniAppErrorCode, type MiniAppUiErrorCode } from '../../api/mini-apps.js';
import { MiniAppStatusBadge } from './MiniAppStatusBadge.js';

export type MiniAppDrawerTab = 'overview' | 'logs' | 'schema';

export interface MiniAppManageDrawerProps {
  open: boolean;
  serverId: string;
  serverName: string;
  appId: string;
  record: MiniAppRecord | null;
  busyAction: string | null;
  error: MiniAppUiErrorCode | null;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onStart: () => Promise<MiniAppRuntimeStatus | null>;
  onStop: () => Promise<MiniAppRuntimeStatus | null>;
  onRestart: () => Promise<MiniAppRuntimeStatus | null>;
  onExportBackup: () => Promise<{ filename: string; sizeBytes: number }>;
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
    case 'forbidden': return t('miniApps.error.forbidden');
    case 'controlled_node_denied': return t('miniApps.error.controlledNode');
    case 'app_not_found': return t('miniApps.error.notFound');
    case 'invalid_request': return t('miniApps.error.invalidRequest');
    default: return t('miniApps.error.generic');
  }
}

export function formatMiniAppUptime(startedAt: number | null | undefined, now = Date.now()): string {
  if (!startedAt || startedAt <= 0) return '—';
  const totalSec = Math.max(0, Math.floor((now - startedAt) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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

export function MiniAppManageDrawer({
  open,
  serverId,
  serverName,
  appId,
  record,
  busyAction,
  error,
  onClose,
  onRefresh,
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
  const { t } = useTranslation();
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
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const logsSeqRef = useRef(0);
  const schemaSeqRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    logsSeqRef.current += 1;
    schemaSeqRef.current += 1;
    setTab(initialTab);
    setConfirmUninstall(false);
    setKeepBookmark(false);
    setBackupNotice(null);
    setCopiedTarget(null);
    setLogs(null);
    setLogsError(null);
    setSchemaData(null);
    setSchemaError(null);
  }, [open, serverId, appId, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const fetchLogs = useCallback(async () => {
    const seq = ++logsSeqRef.current;
    setLogsLoading(true);
    setLogsError(null);
    try {
      const res = await onLoadLogs(150);
      if (seq !== logsSeqRef.current) return;
      setLogs(res);
    } catch (err) {
      if (seq !== logsSeqRef.current) return;
      setLogsError(mapMiniAppErrorCode(err));
    } finally {
      if (seq === logsSeqRef.current) {
        setLogsLoading(false);
      }
    }
  }, [onLoadLogs]);

  const fetchSchema = useCallback(async () => {
    const seq = ++schemaSeqRef.current;
    setSchemaLoading(true);
    setSchemaError(null);
    try {
      const res = await onLoadSchema();
      if (seq !== schemaSeqRef.current) return;
      setSchemaData(res);
    } catch (err) {
      if (seq !== schemaSeqRef.current) return;
      setSchemaError(mapMiniAppErrorCode(err));
    } finally {
      if (seq === schemaSeqRef.current) {
        setSchemaLoading(false);
      }
    }
  }, [onLoadSchema]);

  useEffect(() => {
    if (!open) return;
    if (tab === 'logs') {
      void fetchLogs();
    } else if (tab === 'schema') {
      void fetchSchema();
    }
  }, [open, tab, serverId, appId, fetchLogs, fetchSchema]);

  const handleCopy = async (kind: 'logs' | 'schema', text: string) => {
    if (!text) return;
    const ok = await copyText(text);
    if (ok) {
      setCopiedTarget(kind);
      setTimeout(() => setCopiedTarget((prev) => (prev === kind ? null : prev)), 1800);
    }
  };

  const handleExportBackup = async () => {
    setBackupNotice(null);
    try {
      const result = await onExportBackup();
      setBackupNotice(t('miniApps.backupExported', {
        filename: result.filename,
        size: formatBytes(result.sizeBytes),
      }));
    } catch {
      // Error is surfaced through `error` prop from the hook.
    }
  };

  const handleConfirmUninstall = async () => {
    const ok = await onUninstall(keepBookmark);
    if (ok) {
      setConfirmUninstall(false);
      onClose();
    }
  };

  const state = record?.runtime.state ?? 'stopped';
  const port = record?.runtime.port ?? record?.manifest.port ?? null;
  const isRunning = state === 'healthy' || state === 'starting' || state === 'unhealthy';
  const isBusy = Boolean(busyAction);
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
        if (e.target === e.currentTarget) onClose();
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
              <MiniAppStatusBadge state={state} />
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
              onClick={() => void onRefresh()}
            >
              ↻
            </button>
            <button
              type="button"
              class="ma-icon-btn"
              data-testid="ma-close-btn"
              aria-label={t('common.close')}
              title={t('common.close')}
              onClick={onClose}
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
            <span>{formattedError}</span>
            <button type="button" class="ma-link-btn" onClick={onClearError}>
              {t('common.close')}
            </button>
          </div>
        )}

        {backupNotice && (
          <div class="ma-alert is-success" role="status" data-testid="ma-backup-notice">
            <span>{backupNotice}</span>
          </div>
        )}

        <div class="ma-drawer-body">
          {tab === 'overview' && (
            <div class="ma-overview" data-testid="ma-panel-overview">
              {!record ? (
                <div class="ma-empty-box">
                  <p>{t('miniApps.unavailableHint')}</p>
                  <button
                    type="button"
                    class="ma-btn"
                    onClick={() => void onRefresh()}
                  >
                    {t('miniApps.actions.refresh')}
                  </button>
                </div>
              ) : (
                <>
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
                      <span class="ma-meta-value ma-mono">{record.runtime.pid ?? '—'}</span>
                    </div>
                    <div class="ma-meta-item">
                      <span class="ma-meta-label">{t('miniApps.meta.uptime')}</span>
                      <span class="ma-meta-value ma-mono">
                        {formatMiniAppUptime(record.runtime.startedAt)}
                      </span>
                    </div>
                    <div class="ma-meta-item">
                      <span class="ma-meta-label">{t('miniApps.meta.restarts')}</span>
                      <span class="ma-meta-value ma-mono">{record.runtime.restartCountInWindow}</span>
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
                      <pre class="ma-code-viewer is-compact is-wrapped" data-testid="ma-crash-log">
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
                        disabled={isBusy || state === 'stopped'}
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
                    onClick={() => void fetchLogs()}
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
                <div class="ma-alert is-error">{formatMiniAppError(t, logsError)}</div>
              )}
              {logsLoading && !logs ? (
                <div class="ma-empty-box">{t('common.loading')}</div>
              ) : logsText ? (
                <pre class="ma-code-viewer is-wrapped" data-testid="ma-logs-viewer">{logsText}</pre>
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
                <div class="ma-alert is-error">{formatMiniAppError(t, schemaError)}</div>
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
