import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import { SESSION_IDENTITY_HISTORY_MAX_ENTRIES } from '@shared/session-identity-guard.js';
import {
  fetchSessionIdentityHistory,
  fetchSessionIdentityHistoryEntry,
  parseIdentityHistoryError,
  restoreSessionIdentityFromHistory,
  type SessionIdentityHistoryEntry,
  type SessionIdentityHistoryScope,
  type SessionIdentityRestoreResult,
} from '../api/session-identity-history.js';
import { computeIdentityLineDiff } from '../util/identity-line-diff.js';

export interface SessionIdentityConflictSnapshot {
  content: string;
  contentHash: string | null;
  revision: number;
  deleted: boolean;
}

export interface SessionIdentityHistoryModalProps {
  scope: SessionIdentityHistoryScope;
  scopeKey: string;
  serverId?: string;
  localOnly?: boolean;
  accountUserId?: string | null;
  currentContent: string;
  savedContent: string;
  savedContentHash: string | null;
  hasUnsavedChanges: boolean;
  onClose: () => void;
  onRestored: (result: SessionIdentityRestoreResult) => void | Promise<void>;
  onConflictRefresh: () => Promise<SessionIdentityConflictSnapshot | null>;
}

const KNOWN_ACTIONS = new Set([
  'overwrite',
  'update',
  'save',
  'clear',
  'delete',
  'before_restore',
  'before_update',
  'before_delete',
  'before_sync_apply',
  'before_cloud_sync',
  'before_cloud_delete',
  'before_collab_topology',
  'before_project_preferences',
  'restore',
]);

function formatTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
}

export function SessionIdentityHistoryModal({
  scope,
  scopeKey,
  serverId,
  localOnly = false,
  accountUserId,
  currentContent,
  savedContent,
  savedContentHash,
  hasUnsavedChanges,
  onClose,
  onRestored,
  onConflictRefresh,
}: SessionIdentityHistoryModalProps) {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<SessionIdentityHistoryEntry[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [entryContents, setEntryContents] = useState<Record<number, string>>({});
  const [loadingList, setLoadingList] = useState(true);
  const [loadingEntryId, setLoadingEntryId] = useState<number | null>(null);
  const [viewMode, setViewMode] = useState<'preview' | 'diff'>('preview');
  const [restoring, setRestoring] = useState(false);
  const [confirmUnsaved, setConfirmUnsaved] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [conflictMsg, setConflictMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [conflictNeedsRefresh, setConflictNeedsRefresh] = useState(false);
  const [remoteLatest, setRemoteLatest] = useState<SessionIdentityConflictSnapshot | null>(null);
  // Capture a single indivisible CAS baseline snapshot on mount so background WS updates
  // in the parent editor can never silently advance expectedContentHash ahead of what the user sees.
  const [baselineSnapshot, setBaselineSnapshot] = useState<{
    content: string;
    contentHash: string | null | undefined;
    deleted: boolean;
  }>(() => ({
    content: savedContent,
    contentHash: savedContentHash
      ? savedContentHash
      : (savedContent ? undefined : null),
    deleted: !savedContent && !savedContentHash,
  }));
  const mountedRef = useRef(true);
  const listSeqRef = useRef(0);
  const entrySeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const formatErrorText = useCallback((err: unknown, mode: 'load' | 'restore'): string => {
    const info = parseIdentityHistoryError(err);
    if (info.code === 'daemon_offline') return t('session.identityHistoryErrorOffline');
    if (info.code === 'daemon_timeout' || info.status === 504) return t('session.identityHistoryErrorTimeout');
    if (info.code === 'forbidden' || info.status === 403) return t('session.identityHistoryErrorForbidden');
    if (info.code === 'not_found' || info.status === 404) return t('session.identityHistoryErrorNotFound');
    return mode === 'restore'
      ? t('session.identityHistoryRestoreErrorGeneric', { error: info.message })
      : t('session.identityHistoryErrorGeneric', { error: info.message });
  }, [t]);
  const formatErrorTextRef = useRef(formatErrorText);
  formatErrorTextRef.current = formatErrorText;

  const loadHistory = useCallback(async (opts?: { preserveMessages?: boolean }) => {
    const seq = ++listSeqRef.current;
    setLoadingList(true);
    if (!opts?.preserveMessages) {
      setErrorMsg('');
      setConflictMsg('');
      setSuccessMsg('');
    }
    try {
      const result = await fetchSessionIdentityHistory({
        scope,
        scopeKey,
        serverId,
        localOnly,
        accountUserId,
      });
      if (!mountedRef.current || listSeqRef.current !== seq) return;
      const nextEntries = result.entries.slice(0, SESSION_IDENTITY_HISTORY_MAX_ENTRIES);
      setEntries(nextEntries);
      const inlineContents: Record<number, string> = {};
      for (const entry of nextEntries) {
        if (typeof entry.content === 'string') {
          inlineContents[entry.id] = entry.content;
        }
      }
      if (Object.keys(inlineContents).length > 0) {
        setEntryContents((prev) => ({ ...prev, ...inlineContents }));
      }
      setSelectedId((prev) => {
        if (prev !== null && nextEntries.some((entry) => entry.id === prev)) return prev;
        return nextEntries[0]?.id ?? null;
      });
    } catch (err) {
      if (!mountedRef.current || listSeqRef.current !== seq) return;
      setEntries([]);
      setSelectedId(null);
      setErrorMsg(formatErrorTextRef.current(err, 'load'));
    } finally {
      if (mountedRef.current && listSeqRef.current === seq) {
        setLoadingList(false);
      }
    }
  }, [accountUserId, localOnly, scope, scopeKey, serverId]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const selectedEntry = useMemo(
    () => entries.find((entry) => entry.id === selectedId) ?? null,
    [entries, selectedId],
  );

  useEffect(() => {
    if (!selectedEntry || selectedEntry.isDeleted) return;
    if (typeof selectedEntry.content === 'string' || Object.prototype.hasOwnProperty.call(entryContents, selectedEntry.id)) {
      return;
    }
    const seq = ++entrySeqRef.current;
    setLoadingEntryId(selectedEntry.id);
    void fetchSessionIdentityHistoryEntry({
      scope,
      scopeKey,
      historyId: selectedEntry.id,
      serverId,
      localOnly,
      accountUserId,
    }).then((entry) => {
      if (!mountedRef.current || entrySeqRef.current !== seq) return;
      if (entry && typeof entry.content === 'string') {
        setEntryContents((prev) => ({ ...prev, [selectedEntry.id]: entry.content! }));
      }
    }).catch((err) => {
      if (!mountedRef.current || entrySeqRef.current !== seq) return;
      setErrorMsg(formatErrorTextRef.current(err, 'load'));
    }).finally(() => {
      if (mountedRef.current && entrySeqRef.current === seq) {
        setLoadingEntryId(null);
      }
    });
  }, [accountUserId, entryContents, localOnly, scope, scopeKey, selectedEntry, serverId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!restoring) onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose, restoring]);

  const selectedContent = selectedEntry
    ? (selectedEntry.isDeleted
      ? ''
      : (typeof selectedEntry.content === 'string'
        ? selectedEntry.content
        : entryContents[selectedEntry.id]))
    : undefined;

  const diffBaselineContent = remoteLatest
    ? remoteLatest.content
    : (hasUnsavedChanges ? currentContent : baselineSnapshot.content);
  const diffResult = useMemo(() => {
    if (viewMode !== 'diff' || !selectedEntry || selectedContent === undefined) return null;
    return computeIdentityLineDiff(diffBaselineContent, selectedContent);
  }, [diffBaselineContent, selectedContent, selectedEntry, viewMode]);

  const actionLabel = (action: string): string => {
    const clean = action.trim().toLowerCase();
    return KNOWN_ACTIONS.has(clean)
      ? t(`session.identityHistoryAction_${clean}`)
      : t('session.identityHistoryAction_unknown');
  };

  const refreshConflictSnapshot = async (): Promise<boolean> => {
    try {
      const snapshot = await onConflictRefresh();
      if (!mountedRef.current) return false;
      if (!snapshot) {
        setRemoteLatest(null);
        setConflictNeedsRefresh(true);
        setConflictMsg(t('session.identityHistoryConflictRefreshFailed'));
        return false;
      }
      setRemoteLatest(snapshot);
      setBaselineSnapshot({
        content: snapshot.deleted ? '' : snapshot.content,
        contentHash: snapshot.deleted ? null : (snapshot.contentHash ?? null),
        deleted: snapshot.deleted,
      });
      setConflictNeedsRefresh(false);
      setConflictMsg(t('session.identityHistoryConflict'));
      setViewMode('diff');
      return true;
    } catch {
      if (!mountedRef.current) return false;
      setRemoteLatest(null);
      setConflictNeedsRefresh(true);
      setConflictMsg(t('session.identityHistoryConflictRefreshFailed'));
      return false;
    }
  };

  const handleManualRefresh = async () => {
    if (conflictNeedsRefresh || remoteLatest) {
      await refreshConflictSnapshot();
      if (mountedRef.current) await loadHistory({ preserveMessages: true });
      return;
    }
    setConfirmUnsaved(false);
    await loadHistory();
  };

  const executeRestore = async () => {
    if (!selectedEntry || restoring || conflictNeedsRefresh) return;
    setConfirmUnsaved(false);
    setRestoring(true);
    setErrorMsg('');
    setConflictMsg('');
    setSuccessMsg('');
    try {
      const casHash = remoteLatest
        ? (remoteLatest.deleted ? null : (remoteLatest.contentHash ?? null))
        : baselineSnapshot.contentHash;
      const result = await restoreSessionIdentityFromHistory({
        scope,
        scopeKey,
        historyId: selectedEntry.id,
        serverId,
        localOnly,
        ...(casHash !== undefined ? { expectedContentHash: casHash } : {}),
        accountUserId,
      });
      if (!mountedRef.current) return;
      const restoredContent = result.deleted ? '' : (result.profile?.content ?? '');
      const restoredHash = result.deleted ? null : (result.profile?.contentHash ?? null);
      setRemoteLatest(null);
      setConflictNeedsRefresh(false);
      setBaselineSnapshot({
        content: restoredContent,
        contentHash: restoredHash,
        deleted: result.deleted,
      });
      await onRestored(result);
      if (!mountedRef.current) return;
      setSuccessMsg(
        result.deleted
          ? t('session.identityHistoryRestoreDeletedSuccess')
          : t('session.identityHistoryRestoreSuccess', { revision: result.revision ?? result.profile?.revision ?? selectedEntry.revision }),
      );
      await loadHistory({ preserveMessages: true });
    } catch (err) {
      if (!mountedRef.current) return;
      const info = parseIdentityHistoryError(err);
      if (info.code === 'revision_conflict') {
        // Never adopt info.currentContentHash until the corresponding remote content is loaded and shown.
        setRemoteLatest(null);
        setConflictNeedsRefresh(true);
        setConflictMsg(t('session.identityHistoryConflict'));
        await refreshConflictSnapshot();
        if (mountedRef.current) await loadHistory({ preserveMessages: true });
      } else if (info.code === 'not_found' || info.status === 404) {
        setErrorMsg(t('session.identityHistoryErrorNotFound'));
        await loadHistory({ preserveMessages: true });
      } else {
        setErrorMsg(formatErrorText(err, 'restore'));
      }
    } finally {
      if (mountedRef.current) setRestoring(false);
    }
  };

  const handleRestoreClick = () => {
    if (!selectedEntry || restoring || conflictNeedsRefresh) return;
    if (hasUnsavedChanges && !confirmUnsaved) {
      setConfirmUnsaved(true);
      return;
    }
    void executeRestore();
  };

  const modalNode = (
    <div
      class="session-settings-child-overlay id-hist-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('session.identityHistoryTitle')}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !restoring) onClose();
      }}
    >
      <div class="id-hist-modal" onMouseDown={(event) => event.stopPropagation()}>
        <div class="id-hist-header">
          <div class="id-hist-header-main">
            <div class="id-hist-title-row">
              <h3 class="id-hist-title">{t('session.identityHistoryTitle')}</h3>
              <span class="id-hist-badge is-scope">{t(`session.identityScope_${scope}`)}</span>
              {localOnly && <span class="id-hist-badge is-local">{t('session.identityHistoryLocalBadge')}</span>}
            </div>
            <p class="id-hist-subtitle">
              {t('session.identityHistorySubtitle', { count: SESSION_IDENTITY_HISTORY_MAX_ENTRIES })}
            </p>
          </div>
          <div class="id-hist-header-actions">
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              disabled={loadingList || restoring}
              onClick={() => { void handleManualRefresh(); }}
            >
              {t('session.identityHistoryRefresh')}
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              disabled={restoring}
              onClick={onClose}
              aria-label={t('session.identityHistoryClose')}
            >
              {t('session.identityHistoryClose')}
            </button>
          </div>
        </div>

        {conflictMsg && <div class="id-hist-banner is-warn" role="alert">{conflictMsg}</div>}
        {successMsg && <div class="id-hist-banner is-ok" role="status">{successMsg}</div>}
        {errorMsg && <div class="id-hist-banner is-error" role="alert">{errorMsg}</div>}

        <div class="id-hist-body">
          <div class="id-hist-list-pane" role="listbox" aria-label={t('session.identityHistoryTitle')}>
            {loadingList ? (
              <div class="id-hist-placeholder">{t('session.identityHistoryLoading')}</div>
            ) : entries.length === 0 ? (
              <div class="id-hist-placeholder">{t('session.identityHistoryEmpty')}</div>
            ) : (
              entries.map((entry) => {
                const isSelected = entry.id === selectedId;
                const charCount = entry.contentLength ?? (typeof entry.content === 'string' ? Array.from(entry.content).length : undefined);
                const summaryText = entry.changeSummary?.trim()
                  || (entry.isDeleted
                    ? t('session.identityHistoryEmptyContent')
                    : (entry.preview?.trim() || t('session.identityHistoryEmptyContent')));
                return (
                  <button
                    key={entry.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    class={`id-hist-entry-btn${isSelected ? ' is-selected' : ''}`}
                    onClick={() => {
                      if (entry.id !== selectedId) setConfirmUnsaved(false);
                      setSelectedId(entry.id);
                    }}
                  >
                    <div class="id-hist-entry-badges">
                      <span class="id-hist-badge is-rev">
                        {t('session.identityHistoryRevision', { revision: entry.revision })}
                      </span>
                      <span class={`id-hist-badge ${entry.source === 'web' ? 'is-web' : 'is-mcp'}`}>
                        {entry.source === 'web'
                          ? t('session.identityHistorySourceWeb')
                          : t('session.identityHistorySourceMcp')}
                      </span>
                      <span class="id-hist-badge">{actionLabel(entry.action)}</span>
                      {entry.isDeleted && (
                        <span class="id-hist-badge is-deleted">{t('session.identityHistoryDeletedBadge')}</span>
                      )}
                    </div>
                    <div class="id-hist-entry-time">
                      <span>{formatTimestamp(entry.createdAt)}</span>
                      {charCount !== undefined && !entry.isDeleted && (
                        <span>{t('session.identityHistoryCharCount', { count: charCount })}</span>
                      )}
                    </div>
                    <div class="id-hist-entry-summary">{summaryText}</div>
                  </button>
                );
              })
            )}
          </div>

          <div class="id-hist-detail-pane">
            {selectedEntry ? (
              <>
                <div class="id-hist-detail-toolbar">
                  <div class="id-hist-detail-tabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === 'preview'}
                      class={`id-hist-detail-tab${viewMode === 'preview' ? ' is-active' : ''}`}
                      onClick={() => setViewMode('preview')}
                    >
                      {t('session.identityHistoryTabPreview')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === 'diff'}
                      class={`id-hist-detail-tab${viewMode === 'diff' ? ' is-active' : ''}`}
                      onClick={() => setViewMode('diff')}
                    >
                      {t('session.identityHistoryTabDiff')}
                    </button>
                  </div>
                  <div class="id-hist-detail-meta">
                    <span>{t('session.identityHistoryRevision', { revision: selectedEntry.revision })}</span>
                    <span>·</span>
                    <span>{formatTimestamp(selectedEntry.createdAt)}</span>
                  </div>
                </div>
                <div class="id-hist-detail-content">
                  {remoteLatest && (
                    <div class="id-hist-remote-box" data-testid="identity-history-remote-latest">
                      <div class="id-hist-remote-box-title">
                        {t('session.identityHistoryConflictRemoteHeading', { revision: remoteLatest.revision })}
                      </div>
                      <pre class="id-hist-pre">
                        {remoteLatest.deleted
                          ? t('session.identityHistoryRemoteDeleted')
                          : (remoteLatest.content || t('session.identityHistoryEmptyContent'))}
                      </pre>
                    </div>
                  )}
                  {selectedEntry.changeSummary?.trim() && (
                    <div class="id-hist-detail-summary-box">{selectedEntry.changeSummary}</div>
                  )}
                  {selectedEntry.isDeleted && viewMode === 'preview' ? (
                    <div class="id-hist-tombstone-note">{t('session.identityHistoryDeletedPreview')}</div>
                  ) : loadingEntryId === selectedEntry.id && selectedContent === undefined ? (
                    <div class="id-hist-placeholder">{t('session.identityHistoryEntryLoading')}</div>
                  ) : viewMode === 'preview' ? (
                    <pre class="id-hist-pre">
                      {selectedContent ?? selectedEntry.preview ?? t('session.identityHistoryEmptyContent')}
                    </pre>
                  ) : diffResult ? (
                    <>
                      <p class="id-hist-diff-legend">
                        {remoteLatest
                          ? t('session.identityHistoryDiffLegendRemote')
                          : t('session.identityHistoryDiffLegend')}
                      </p>
                      {diffResult.unchanged ? (
                        <div class="id-hist-placeholder">{t('session.identityHistoryDiffUnchanged')}</div>
                      ) : (
                        <div class="id-hist-diff-list">
                          {diffResult.lines.map((line, idx) => (
                            <div
                              key={idx}
                              class={`id-hist-diff-line${line.kind === 'added' ? ' is-added' : (line.kind === 'removed' ? ' is-removed' : '')}`}
                            >
                              <span class="id-hist-diff-gutter">
                                {line.kind === 'added' ? '+' : (line.kind === 'removed' ? '-' : ' ')}
                              </span>
                              <span>{line.text || ' '}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      {diffResult.truncated && (
                        <p class="id-hist-diff-legend">{t('session.identityHistoryDiffTruncated')}</p>
                      )}
                    </>
                  ) : (
                    <div class="id-hist-placeholder">{t('session.identityHistoryEntryLoading')}</div>
                  )}
                </div>
              </>
            ) : (
              <div class="id-hist-placeholder">{t('session.identityHistorySelectPrompt')}</div>
            )}
          </div>
        </div>

        <div class="id-hist-footer">
          {confirmUnsaved && (
            <div class="id-hist-unsaved-confirm" role="alert">
              <span>{t('session.identityHistoryUnsavedWarning')}</span>
              <div class="id-hist-footer-actions">
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  disabled={restoring}
                  onClick={() => setConfirmUnsaved(false)}
                >
                  {t('session.identityHistoryCancel')}
                </button>
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  disabled={restoring}
                  onClick={() => { void executeRestore(); }}
                >
                  {restoring ? t('session.identityHistoryRestoring') : t('session.identityHistoryConfirmRestore')}
                </button>
              </div>
            </div>
          )}
          <div class="id-hist-footer-row">
            <span class="id-hist-footer-note">{t('session.identityHistoryReversibleNote')}</span>
            <div class="id-hist-footer-actions">
              <button
                type="button"
                class="btn btn-secondary"
                disabled={restoring}
                onClick={onClose}
              >
                {t('session.identityHistoryClose')}
              </button>
              <button
                type="button"
                class="btn btn-primary"
                disabled={!selectedEntry || restoring || conflictNeedsRefresh}
                onClick={handleRestoreClick}
              >
                {restoring
                  ? t('session.identityHistoryRestoring')
                  : (selectedEntry?.isDeleted
                    ? t('session.identityHistoryRestoreDeletedAction')
                    : t('session.identityHistoryRestoreAction'))}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
