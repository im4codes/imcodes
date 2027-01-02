import { useEffect, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  LOCAL_PREVIEW_BOOKMARKS_LIMITS,
  normalizeLocalPreviewBookmarkPath,
  type LocalPreviewBookmark,
} from '@shared/local-preview-bookmarks.js';
import { parseTcpTunnelPort } from '@shared/local-tcp-tunnel.js';
import type { MiniAppRecord } from '@shared/mini-apps.js';
import type {
  LocalPreviewBookmarkErrorCode,
  LocalPreviewBookmarkSaveInput,
} from '../api/local-preview-bookmarks.js';
import { miniAppPortKey, miniAppRecordKey } from '../api/mini-apps.js';
import type { MiniAppServerPollStatus } from '../hooks/useMiniApps.js';
import { MiniAppStatusBadge, type MiniAppDisplayState } from './mini-apps/MiniAppStatusBadge.js';

export function formatLocalPreviewBookmarkError(
  t: (key: string) => string,
  code: LocalPreviewBookmarkErrorCode | null | undefined,
): string | null {
  if (!code) return null;
  switch (code) {
    case 'load_failed': return t('localWebPreview.bookmarks.errorLoad');
    case 'save_failed': return t('localWebPreview.bookmarks.errorSave');
    case 'delete_failed': return t('localWebPreview.bookmarks.errorDelete');
    case 'conflict': return t('localWebPreview.bookmarks.errorConflict');
    case 'not_found': return t('localWebPreview.bookmarks.errorNotFound');
    case 'limit_reached': return t('localWebPreview.bookmarks.errorLimit');
    case 'payload_too_large': return t('localWebPreview.bookmarks.errorTooLarge');
    case 'controlled_node_denied': return t('localWebPreview.bookmarks.errorControlledNode');
    case 'forbidden': return t('localWebPreview.bookmarks.errorForbidden');
    case 'invalid_port': return t('localWebPreview.invalidPort');
    case 'invalid_server_id': return t('localWebPreview.noServer');
    default: return t('localWebPreview.bookmarks.errorSave');
  }
}

export interface PreviewServerOption {
  id: string;
  name: string;
  online?: boolean;
}

export type BookmarkFilterScope = 'all' | 'current';

export interface LocalPreviewBookmarkEditorModalProps {
  open: boolean;
  servers: PreviewServerOption[];
  initial: {
    id?: string;
    title: string;
    serverId: string;
    port: string;
    path: string;
    pinned: boolean;
    updatedAt?: number;
  };
  saving: boolean;
  error?: LocalPreviewBookmarkErrorCode | null;
  onSave: (input: LocalPreviewBookmarkSaveInput) => Promise<boolean>;
  onDelete?: (id: string) => Promise<boolean>;
  onClose: () => void;
}

export function LocalPreviewBookmarkEditorModal({
  open,
  servers,
  initial,
  saving,
  error,
  onSave,
  onDelete,
  onClose,
}: LocalPreviewBookmarkEditorModalProps) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(initial.title);
  const [serverId, setServerId] = useState(initial.serverId);
  const [portText, setPortText] = useState(initial.port);
  const [pathText, setPathText] = useState(initial.path);
  const [pinned, setPinned] = useState(initial.pinned);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTitle(initial.title);
    setServerId(initial.serverId);
    setPortText(initial.port);
    setPathText(initial.path);
    setPinned(initial.pinned);
    setFormError(null);
    setConfirmDelete(false);
  }, [open, initial.id, initial.title, initial.serverId, initial.port, initial.path, initial.pinned]);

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

  const serverOptions = useMemo(() => {
    const out = [...servers];
    if (initial.serverId && !out.some((s) => s.id === initial.serverId)) {
      out.push({ id: initial.serverId, name: initial.serverId, online: false });
    }
    return out;
  }, [servers, initial.serverId]);

  if (!open) return null;

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (saving) return;
    const cleanServerId = serverId.trim();
    const port = parseTcpTunnelPort(portText);
    if (!cleanServerId) {
      setFormError(t('localWebPreview.noServer'));
      return;
    }
    if (port === null) {
      setFormError(t('localWebPreview.invalidPort'));
      return;
    }
    setFormError(null);
    const ok = await onSave({
      ...(initial.id ? { id: initial.id } : {}),
      ...(title.trim() ? { title: title.trim() } : {}),
      serverId: cleanServerId,
      port,
      path: normalizeLocalPreviewBookmarkPath(pathText),
      pinned,
      ...(initial.id && typeof initial.updatedAt === 'number' ? { expectedUpdatedAt: initial.updatedAt } : {}),
    });
    if (ok) onClose();
  };

  const handleDelete = async () => {
    if (!initial.id || !onDelete || saving) return;
    const ok = await onDelete(initial.id);
    if (ok) onClose();
  };

  return (
    <div
      class="lpb-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={initial.id ? t('localWebPreview.bookmarks.editTitle') : t('localWebPreview.bookmarks.addTitle')}
      data-testid="lpb-editor-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="lpb-modal-card">
        <header class="lpb-modal-header">
          <h3 class="lpb-modal-title">
            {initial.id ? t('localWebPreview.bookmarks.editTitle') : t('localWebPreview.bookmarks.addTitle')}
          </h3>
          <button
            type="button"
            class="lpb-icon-btn"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        <form class="lpb-form" onSubmit={(e) => void handleSubmit(e)}>
          <label class="lpb-field">
            <span class="lpb-label">{t('localWebPreview.bookmarks.fieldTitle')}</span>
            <input
              type="text"
              class="lpb-input"
              data-testid="lpb-title-input"
              maxLength={LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_TITLE_CHARS}
              placeholder={t('localWebPreview.bookmarks.fieldTitlePlaceholder')}
              value={title}
              onInput={(e) => setTitle((e.currentTarget as HTMLInputElement).value)}
            />
          </label>

          <label class="lpb-field">
            <span class="lpb-label">{t('localWebPreview.bookmarks.fieldServer')}</span>
            <select
              class="lpb-input"
              data-testid="lpb-server-select"
              value={serverId}
              onChange={(e) => setServerId((e.currentTarget as HTMLSelectElement).value)}
            >
              {serverOptions.map((srv) => (
                <option key={srv.id} value={srv.id}>
                  {srv.name}
                </option>
              ))}
            </select>
          </label>

          <div class="lpb-grid-2">
            <label class="lpb-field">
              <span class="lpb-label">{t('localWebPreview.port')}</span>
              <input
                type="text"
                inputMode="numeric"
                class="lpb-input"
                data-testid="lpb-port-input"
                placeholder="3000"
                value={portText}
                onInput={(e) => setPortText((e.currentTarget as HTMLInputElement).value)}
              />
            </label>
            <label class="lpb-field">
              <span class="lpb-label">{t('localWebPreview.path')}</span>
              <input
                type="text"
                class="lpb-input"
                data-testid="lpb-path-input"
                placeholder="/"
                maxLength={LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_PATH_CHARS}
                value={pathText}
                onInput={(e) => setPathText((e.currentTarget as HTMLInputElement).value)}
              />
            </label>
          </div>

          <label class="lpb-checkbox-row">
            <input
              type="checkbox"
              data-testid="lpb-pinned-checkbox"
              checked={pinned}
              onChange={(e) => setPinned((e.currentTarget as HTMLInputElement).checked)}
            />
            <span>{t('localWebPreview.bookmarks.fieldPinned')}</span>
          </label>

          {(formError || error) && (
            <div class="lpb-error" role="alert" data-testid="lpb-form-error">
              {formError ?? formatLocalPreviewBookmarkError(t, error)}
            </div>
          )}

          <footer class="lpb-modal-footer">
            {initial.id && onDelete && (
              confirmDelete ? (
                <div class="lpb-delete-confirm">
                  <button
                    type="button"
                    class="lpb-btn is-danger"
                    data-testid="lpb-confirm-delete-btn"
                    disabled={saving}
                    onClick={() => void handleDelete()}
                  >
                    {t('common.confirm')}
                  </button>
                  <button
                    type="button"
                    class="lpb-btn"
                    disabled={saving}
                    onClick={() => setConfirmDelete(false)}
                  >
                    {t('common.cancel')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  class="lpb-btn is-danger-ghost"
                  data-testid="lpb-modal-delete-btn"
                  disabled={saving}
                  onClick={() => setConfirmDelete(true)}
                >
                  {t('common.delete')}
                </button>
              )
            )}
            <div class="lpb-modal-footer-right">
              <button type="button" class="lpb-btn" disabled={saving} onClick={onClose}>
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                class="lpb-btn is-primary"
                data-testid="lpb-save-btn"
                disabled={saving}
              >
                {saving ? t('common.loading') : t('common.save')}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </div>
  );
}

export interface LocalPreviewBookmarksViewProps {
  bookmarks: LocalPreviewBookmark[];
  servers: PreviewServerOption[];
  currentServerId: string;
  filter: BookmarkFilterScope;
  onFilterChange?: (filter: BookmarkFilterScope) => void;
  showFilterBar?: boolean;
  onAdd?: () => void;
  loading: boolean;
  saving: boolean;
  error: LocalPreviewBookmarkErrorCode | null;
  onRetry?: () => void;
  onLaunch: (bookmark: LocalPreviewBookmark) => void;
  onEdit: (bookmark: LocalPreviewBookmark) => void;
  onTogglePin: (bookmark: LocalPreviewBookmark) => void;
  onDelete: (bookmark: LocalPreviewBookmark) => void;
  miniAppsByKey?: Record<string, MiniAppRecord>;
  miniAppsByPortKey?: Record<string, MiniAppRecord>;
  miniAppHealthConfirmedByKey?: Record<string, boolean>;
  miniAppServerStatusById?: Record<string, MiniAppServerPollStatus>;
  onManageMiniApp?: (bookmark: LocalPreviewBookmark, appId: string, record: MiniAppRecord | null) => void;
}

export function LocalPreviewBookmarksView({
  bookmarks,
  servers,
  currentServerId,
  filter,
  onFilterChange,
  showFilterBar = false,
  onAdd,
  loading,
  saving,
  error,
  onRetry,
  onLaunch,
  onEdit,
  onTogglePin,
  onDelete,
  miniAppsByKey,
  miniAppsByPortKey,
  miniAppHealthConfirmedByKey,
  miniAppServerStatusById,
  onManageMiniApp,
}: LocalPreviewBookmarksViewProps) {
  const { t } = useTranslation();
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const serverById = useMemo(() => {
    const map = new Map<string, PreviewServerOption>();
    for (const s of servers) map.set(s.id, s);
    return map;
  }, [servers]);

  const visibleBookmarks = useMemo(() => {
    if (filter === 'current' && currentServerId) {
      return bookmarks.filter((b) => b.serverId === currentServerId);
    }
    return bookmarks;
  }, [bookmarks, filter, currentServerId]);

  return (
    <div class="lpb-view" data-testid="lpb-bookmarks-view">
      {showFilterBar && onFilterChange && (
        <div class="lpb-filter-bar" role="tablist" aria-label={t('localWebPreview.bookmarks.title')}>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'all'}
            class={`lpb-pill${filter === 'all' ? ' is-active' : ''}`}
            data-testid="lpb-filter-all"
            onClick={() => onFilterChange('all')}
          >
            {t('localWebPreview.bookmarks.filterAll')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'current'}
            class={`lpb-pill${filter === 'current' ? ' is-active' : ''}`}
            data-testid="lpb-filter-current"
            onClick={() => onFilterChange('current')}
          >
            {t('localWebPreview.bookmarks.filterCurrent')}
          </button>
          {onAdd && (
            <button
              type="button"
              class="lpb-bar-btn lpb-filter-add-btn"
              data-testid="lpb-add-bookmark-btn"
              aria-label={t('localWebPreview.bookmarks.addTitle')}
              title={t('localWebPreview.bookmarks.addTitle')}
              onClick={onAdd}
            >
              ＋
            </button>
          )}
        </div>
      )}

      {error && (
        <div class="lpb-error" role="alert" data-testid="lpb-error-banner">
          <span>{formatLocalPreviewBookmarkError(t, error)}</span>
          {onRetry && (
            <button type="button" class="lpb-link-btn" onClick={onRetry}>
              {t('localWebPreview.refresh')}
            </button>
          )}
        </div>
      )}

      {loading && visibleBookmarks.length === 0 ? (
        <div class="lpb-empty" data-testid="lpb-loading">{t('common.loading')}</div>
      ) : visibleBookmarks.length === 0 ? (
        <div class="lpb-empty" data-testid="lpb-empty">
          <div class="lpb-empty-title">{t('localWebPreview.bookmarks.emptyTitle')}</div>
          <div class="lpb-empty-desc">{t('localWebPreview.bookmarks.emptyDesc')}</div>
        </div>
      ) : (
        <div class="lpb-grid" data-testid="lpb-grid">
          {visibleBookmarks.map((bm) => {
            const liveServer = serverById.get(bm.serverId);
            const serverName = liveServer?.name || bm.serverNameSnapshot || bm.serverId;
            const isMissing = !liveServer && servers.length > 0;
            const isOffline = Boolean(liveServer && liveServer.online === false);
            const statusClass = isMissing
              ? 'is-missing'
              : isOffline
                ? 'is-offline'
                : liveServer?.online
                  ? 'is-online'
                  : 'is-unknown';
            const pathSuffix = bm.path !== '/' ? bm.path : '';
            const isConfirming = confirmDeleteId === bm.id;
            const matchedMiniApp = bm.managedAppId
              ? (miniAppsByKey?.[miniAppRecordKey(bm.serverId, bm.managedAppId)] ?? null)
              : (miniAppsByPortKey?.[miniAppPortKey(bm.serverId, bm.port)] ?? null);
            const managedAppId = bm.managedAppId || matchedMiniApp?.manifest.id || null;
            const isManagedMiniApp = Boolean(managedAppId);
            const srvPollStatus = miniAppServerStatusById?.[bm.serverId];
            // Prefer per-app confirmation bit from the current visible cycle whenever provided.
            const appConfirmed = miniAppHealthConfirmedByKey !== undefined
              ? Boolean(managedAppId && miniAppHealthConfirmedByKey[miniAppRecordKey(bm.serverId, managedAppId)])
              : srvPollStatus === 'ok';
            // Never render a stale green Running badge or server-online dot on managed cards when unreachable/unconfirmed.
            const managedBadgeState: MiniAppDisplayState | null = !isManagedMiniApp
              ? null
              : (isMissing || isOffline || srvPollStatus === 'offline')
                ? 'offline'
                : srvPollStatus === 'unsupported'
                  ? 'unsupported'
                  : srvPollStatus === 'error'
                    ? 'error'
                    : (matchedMiniApp && appConfirmed)
                      ? matchedMiniApp.runtime.state
                      : 'unknown';

            return (
              <div
                key={bm.id}
                class={`lpb-card${bm.pinned ? ' is-pinned' : ''}${isMissing || isOffline ? ' is-unavailable' : ''}${isManagedMiniApp ? ' is-managed-app' : ''}`}
                data-testid={`lpb-card-${bm.id}`}
              >
                <button
                  type="button"
                  class="lpb-card-main"
                  data-testid={`lpb-launch-${bm.id}`}
                  onClick={() => onLaunch(bm)}
                >
                  <div class="lpb-card-title-row">
                    {bm.pinned && <span class="lpb-pin-mark" aria-hidden="true">📌</span>}
                    <span class="lpb-card-title">{bm.title}</span>
                    {isMissing && (
                      <span class="lpb-badge is-warn">{t('localWebPreview.bookmarks.serverUnavailable')}</span>
                    )}
                    {!isMissing && isOffline && !isManagedMiniApp && (
                      <span class="lpb-badge is-offline">{t('localWebPreview.bookmarks.serverOffline')}</span>
                    )}
                  </div>
                  <div class="lpb-card-meta">
                    {managedBadgeState ? (
                      <MiniAppStatusBadge state={managedBadgeState} compact />
                    ) : (
                      <span class={`lpb-dot ${statusClass}`} aria-hidden="true" />
                    )}
                    <span class="lpb-card-meta-text">{`${serverName} · :${bm.port}${pathSuffix}`}</span>
                  </div>
                </button>

                <div class="lpb-card-actions">
                  {isConfirming ? (
                    <>
                      <button
                        type="button"
                        class="lpb-chip-danger"
                        data-testid={`lpb-confirm-del-${bm.id}`}
                        disabled={saving}
                        onClick={() => {
                          setConfirmDeleteId(null);
                          onDelete(bm);
                        }}
                      >
                        {t('common.confirm')}
                      </button>
                      <button
                        type="button"
                        class="lpb-icon-btn"
                        aria-label={t('common.cancel')}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        ✕
                      </button>
                    </>
                  ) : (
                    <>
                      {isManagedMiniApp && managedAppId && onManageMiniApp && (
                        <button
                          type="button"
                          class="lpb-icon-btn ma-card-manage-btn"
                          data-testid={`lpb-manage-${bm.id}`}
                          aria-label={t('miniApps.actions.manage')}
                          title={t('miniApps.actions.manage')}
                          disabled={saving}
                          onClick={() => onManageMiniApp(bm, managedAppId, matchedMiniApp)}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <line x1="4" y1="6" x2="20" y2="6" />
                            <line x1="4" y1="12" x2="20" y2="12" />
                            <line x1="4" y1="18" x2="20" y2="18" />
                            <circle cx="9" cy="6" r="2" fill="currentColor" />
                            <circle cx="15" cy="12" r="2" fill="currentColor" />
                            <circle cx="10" cy="18" r="2" fill="currentColor" />
                          </svg>
                        </button>
                      )}
                      <button
                        type="button"
                        class={`lpb-icon-btn${bm.pinned ? ' is-active' : ''}`}
                        data-testid={`lpb-pin-${bm.id}`}
                        aria-label={bm.pinned ? t('localWebPreview.bookmarks.unpin') : t('localWebPreview.bookmarks.pin')}
                        title={bm.pinned ? t('localWebPreview.bookmarks.unpin') : t('localWebPreview.bookmarks.pin')}
                        disabled={saving}
                        onClick={() => onTogglePin(bm)}
                      >
                        {bm.pinned ? '★' : '☆'}
                      </button>
                      <button
                        type="button"
                        class="lpb-icon-btn"
                        data-testid={`lpb-edit-${bm.id}`}
                        aria-label={t('localWebPreview.bookmarks.edit')}
                        title={t('localWebPreview.bookmarks.edit')}
                        disabled={saving}
                        onClick={() => onEdit(bm)}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        class="lpb-icon-btn"
                        data-testid={`lpb-del-${bm.id}`}
                        aria-label={t('common.delete')}
                        title={t('common.delete')}
                        disabled={saving}
                        onClick={() => setConfirmDeleteId(bm.id)}
                      >
                        🗑
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
