import { useEffect, useMemo } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { FS_READ_ERROR_CODES } from '@shared/fs-read-error-codes.js';
import { FILE_TRANSFER_LIMITS } from '@shared/transport/file-transfer.js';
import { WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID } from '@shared/workspace-aggregate.js';
import type { SessionInfo } from '../types.js';
import type { SharedPayload } from '../services/share-receiver.js';
import {
  isWorkspaceAggregateTabUnavailableForShare,
  type ResolvedWorkspaceAggregateTab,
} from '../workspace-aggregate.js';
import { formatLabel } from '../format-label.js';
import { formatTransferBytes } from '../util/transfer-format.js';
import { isNavigableMainSession } from '../session-list-merge.js';

export interface ShareTargetServerItem {
  id: string;
  name: string;
}

export interface ShareTargetModalProps {
  payload: SharedPayload;
  servers: readonly ShareTargetServerItem[];
  selectedServerId: string | null;
  sessions: readonly SessionInfo[];
  activeSession: string | null;
  sessionsLoading?: boolean;
  workspaceTabs?: readonly ResolvedWorkspaceAggregateTab[];
  workspaceActive?: boolean;
  workspaceActiveTab?: { serverId: string; sessionName: string } | null;
  workspaceFailedTarget?: { serverId: string; sessionName: string } | null;
  workspaceSelected?: boolean;
  onSelectWorkspace?: () => void;
  onSelectWorkspaceTab?: (tab: ResolvedWorkspaceAggregateTab) => void;
  onSelectServer: (serverId: string) => void;
  onSelectSession: (serverId: string, sessionName: string) => void;
  onClose: () => void;
}

export function ShareTargetModal({
  payload,
  servers,
  selectedServerId,
  sessions,
  activeSession,
  sessionsLoading = false,
  workspaceTabs,
  workspaceActive = false,
  workspaceActiveTab = null,
  workspaceFailedTarget = null,
  workspaceSelected = false,
  onSelectWorkspace,
  onSelectWorkspaceTab,
  onSelectServer,
  onSelectSession,
  onClose,
}: ShareTargetModalProps) {
  const { t } = useTranslation();

  const hasWorkspaceOption = Boolean(workspaceTabs && workspaceTabs.length > 0);
  const isWorkspaceSelected = hasWorkspaceOption && workspaceSelected;
  const effectiveServerId = selectedServerId ?? servers[0]?.id ?? '';
  const selectValue = isWorkspaceSelected ? WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID : effectiveServerId;

  useEffect(() => {
    if (!isWorkspaceSelected && !selectedServerId && servers.length > 0 && servers[0]?.id) {
      onSelectServer(servers[0].id);
    }
  }, [isWorkspaceSelected, onSelectServer, selectedServerId, servers]);

  const orderedMainSessions = useMemo(() => {
    const main = sessions.filter(isNavigableMainSession);
    if (!activeSession) return main;
    const activeIdx = main.findIndex((s) => s.name === activeSession);
    if (activeIdx <= 0) return main;
    const activeItem = main[activeIdx]!;
    return [activeItem, ...main.slice(0, activeIdx), ...main.slice(activeIdx + 1)];
  }, [activeSession, sessions]);

  const orderedWorkspaceTabs = useMemo(() => {
    if (!workspaceTabs || workspaceTabs.length === 0) return [];
    if (!workspaceActive || !workspaceActiveTab) return [...workspaceTabs];
    const activeIdx = workspaceTabs.findIndex(
      (tab) => tab.serverId === workspaceActiveTab.serverId
        && tab.sessionName === workspaceActiveTab.sessionName,
    );
    if (activeIdx <= 0) return [...workspaceTabs];
    const activeItem = workspaceTabs[activeIdx]!;
    return [activeItem, ...workspaceTabs.slice(0, activeIdx), ...workspaceTabs.slice(activeIdx + 1)];
  }, [workspaceActive, workspaceActiveTab, workspaceTabs]);

  const handleSourceSelectChange = (nextValue: string) => {
    if (!nextValue) return;
    if (nextValue === WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID) {
      if (!isWorkspaceSelected) {
        onSelectWorkspace?.();
      }
      return;
    }
    if (isWorkspaceSelected || nextValue !== selectedServerId) {
      onSelectServer(nextValue);
    }
  };

  const hasUsableContent = payload.files.length > 0 || Boolean(payload.text && payload.text.trim());
  const hasPayloadError = Boolean(payload.error);
  // Workspace targets strictly fail closed on any error payload even if caption text or residual files exist.
  const canSelectWorkspacePayload = hasUsableContent && !hasPayloadError;

  const errorMessage = useMemo(() => {
    if (!payload.error) return null;
    if (payload.error === FS_READ_ERROR_CODES.FILE_TOO_LARGE) {
      return t('shareTarget.error.file_too_large', {
        max: Math.round(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE / (1024 * 1024)),
      });
    }
    if (payload.error === 'read_failed') {
      return t('shareTarget.error.read_failed');
    }
    if (payload.error === 'partial_files_skipped') {
      return t('shareTarget.error.partial_files_skipped');
    }
    return t('shareTarget.error.generic');
  }, [payload.error, t]);

  return (
    <div
      class="modal-backdrop"
      data-testid="share-target-modal-backdrop"
      style={{
        position: 'fixed',
        inset: 0,
        width: 'var(--imcodes-ui-vw, 100%)',
        height: 'var(--vvh, var(--imcodes-ui-dvh))',
        boxSizing: 'border-box',
        background: 'rgba(4, 6, 10, 0.75)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 9500,
        padding: 16,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('shareTarget.title')}
        data-testid="share-target-modal"
        style={{
          width: '100%',
          maxWidth: 460,
          maxHeight: 'calc(var(--imcodes-ui-vh, 100vh) * 0.85)',
          background: 'var(--light-bg-elevated, #14181f)',
          border: '1px solid var(--light-border, rgba(255, 255, 255, 0.16))',
          borderRadius: 12,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxShadow: '0 20px 50px rgba(0, 0, 0, 0.56)',
          color: 'var(--light-text, #e2e8f0)',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '14px 16px',
            borderBottom: '1px solid var(--light-border, rgba(255, 255, 255, 0.09))',
          }}
        >
          <div style={{ fontWeight: 600, fontSize: 15 }}>
            {t('shareTarget.title')}
          </div>
          <button
            type="button"
            class="btn"
            aria-label={t('common.close')}
            data-testid="share-target-close"
            onClick={onClose}
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--light-text-muted, #94a3b8)',
              fontSize: 18,
              lineHeight: 1,
              padding: '4px 8px',
              cursor: 'pointer',
            }}
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <div
          style={{
            padding: 16,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          {errorMessage && (
            <div
              role="alert"
              data-testid="share-target-error"
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                background: 'var(--light-danger-bg, rgba(239, 68, 68, 0.14))',
                border: '1px solid rgba(239, 68, 68, 0.4)',
                color: 'var(--light-danger, #fca5a5)',
                fontSize: 13,
              }}
            >
              {errorMessage}
            </div>
          )}

          {/* Shared files summary */}
          {payload.files.length > 0 && (
            <div
              data-testid="share-target-files-section"
              style={{
                background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.05))',
                border: '1px solid var(--light-border, rgba(255, 255, 255, 0.10))',
                borderRadius: 8,
                padding: '10px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--light-text-muted, #94a3b8)' }}>
                {t('shareTarget.files_summary', { count: payload.files.length })}
              </div>
              <div
                data-testid="share-target-file-list"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  maxHeight: 110,
                  overflowY: 'auto',
                }}
              >
                {payload.files.map((file, idx) => (
                  <div
                    key={`${file.name}-${idx}`}
                    data-testid="share-target-file-item"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      fontSize: 13,
                    }}
                  >
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        color: 'var(--light-text, #f8fafc)',
                      }}
                    >
                      📎 {file.name}
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--light-text-muted, #94a3b8)', flexShrink: 0 }}>
                      {formatTransferBytes(file.size)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Optional shared text preview */}
          {payload.text && (
            <div
              data-testid="share-target-text-preview"
              style={{
                background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.05))',
                border: '1px solid var(--light-border, rgba(255, 255, 255, 0.10))',
                borderRadius: 8,
                padding: '8px 12px',
                fontSize: 12,
                color: 'var(--light-text-secondary, #cbd5e1)',
                maxHeight: 72,
                overflowY: 'auto',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {payload.text}
            </div>
          )}

          {/* Target source selector (Workspace Aggregate when present + owned servers) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label
              for="share-target-server-select"
              style={{ fontSize: 12, fontWeight: 600, color: 'var(--light-text-muted, #94a3b8)' }}
            >
              {hasWorkspaceOption ? t('shareTarget.target_label') : t('shareTarget.server_label')}
            </label>
            <select
              id="share-target-server-select"
              data-testid="share-target-server-select"
              value={selectValue}
              disabled={!hasWorkspaceOption && servers.length === 0}
              onInput={(e) => {
                const nextValue = ((e.currentTarget ?? e.target) as HTMLSelectElement).value;
                handleSourceSelectChange(nextValue);
              }}
              onChange={(e) => {
                const nextValue = ((e.currentTarget ?? e.target) as HTMLSelectElement).value;
                handleSourceSelectChange(nextValue);
              }}
              style={{
                width: '100%',
                padding: '8px 10px',
                borderRadius: 8,
                background: 'var(--light-input-bg, #080b10)',
                border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
                color: 'var(--light-text, #f8fafc)',
                fontSize: 13,
              }}
            >
              {hasWorkspaceOption && (
                <option value={WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID}>
                  {t('workspace.title')}
                </option>
              )}
              {!hasWorkspaceOption && servers.length === 0 ? (
                <option value="">{t('shareTarget.no_servers')}</option>
              ) : (
                servers.map((server) => (
                  <option key={server.id} value={server.id}>
                    {server.name}
                  </option>
                ))
              )}
            </select>
          </div>

          {/* Workspace Aggregate tabs or single-server main sessions list */}
          {isWorkspaceSelected ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--light-text-muted, #94a3b8)' }}>
                {t('shareTarget.workspace_sessions_label')}
              </div>
              <div
                data-testid="share-target-session-list"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  maxHeight: 260,
                  overflowY: 'auto',
                }}
              >
                {orderedWorkspaceTabs.map((tab) => {
                  const isCurrent = Boolean(
                    workspaceActive
                    && workspaceActiveTab
                    && tab.serverId === workspaceActiveTab.serverId
                    && tab.sessionName === workspaceActiveTab.sessionName,
                  );
                  const isUnavailable = isWorkspaceAggregateTabUnavailableForShare(tab, workspaceFailedTarget);
                  const canSelect = canSelectWorkspacePayload && !isUnavailable;
                  const displayTitle = tab.displayLabel || tab.sessionName;
                  return (
                    <button
                      key={tab.tabId}
                      type="button"
                      data-testid={`share-target-workspace-tab-${tab.tabId}`}
                      disabled={!canSelect}
                      onClick={() => {
                        if (!canSelect) return;
                        onSelectWorkspaceTab?.(tab);
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        width: '100%',
                        textAlign: 'left',
                        padding: '10px 12px',
                        borderRadius: 8,
                        background: isCurrent
                          ? 'var(--light-bg-active, rgba(56, 189, 248, 0.16))'
                          : 'var(--light-bg-subtle, rgba(255, 255, 255, 0.05))',
                        border: isCurrent
                          ? '1px solid var(--light-info, rgba(56, 189, 248, 0.55))'
                          : '1px solid var(--light-border, rgba(255, 255, 255, 0.12))',
                        color: 'var(--light-text, #f8fafc)',
                        cursor: canSelect ? 'pointer' : 'not-allowed',
                        opacity: canSelect ? 1 : 0.5,
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            fontWeight: 600,
                            fontSize: 13,
                          }}
                        >
                          <span
                            style={{
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {displayTitle}
                          </span>
                          <span
                            data-testid="share-target-workspace-server-badge"
                            style={{
                              fontSize: 10,
                              padding: '1px 6px',
                              borderRadius: 999,
                              background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.09))',
                              border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
                              color: 'var(--light-text-muted, #94a3b8)',
                              fontWeight: 600,
                              flexShrink: 0,
                            }}
                          >
                            {tab.serverName}
                          </span>
                          {tab.isSharedIn && (
                            <span
                              data-testid="share-target-workspace-shared-badge"
                              style={{
                                fontSize: 10,
                                padding: '1px 6px',
                                borderRadius: 999,
                                background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.09))',
                                color: 'var(--light-text-muted, #94a3b8)',
                                fontWeight: 600,
                                flexShrink: 0,
                              }}
                            >
                              {t('shareTarget.shared_badge')}
                            </span>
                          )}
                          {isCurrent && (
                            <span
                              data-testid="share-target-current-badge"
                              style={{
                                fontSize: 10,
                                padding: '1px 6px',
                                borderRadius: 999,
                                background: '#2563eb',
                                color: '#ffffff',
                                fontWeight: 600,
                                flexShrink: 0,
                              }}
                            >
                              {t('shareTarget.current_session')}
                            </span>
                          )}
                        </div>
                        <div
                          style={{
                            fontSize: 11,
                            color: 'var(--light-text-muted, #94a3b8)',
                            marginTop: 2,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {tab.serverMissing
                            ? t('workspace.server_missing')
                            : isUnavailable
                              ? t('workspace.session_missing')
                              : `${tab.project ? `${tab.project} · ` : ''}${tab.agentType}`}
                        </div>
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--light-info, #60a5fa)', flexShrink: 0 }}>
                        →
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--light-text-muted, #94a3b8)' }}>
                {t('shareTarget.main_sessions_label')}
              </div>

              {sessionsLoading && orderedMainSessions.length === 0 ? (
                <div
                  data-testid="share-target-sessions-loading"
                  style={{
                    padding: '20px 12px',
                    textAlign: 'center',
                    color: 'var(--light-text-muted, #94a3b8)',
                    fontSize: 13,
                  }}
                >
                  {t('shareTarget.loading_sessions')}
                </div>
              ) : orderedMainSessions.length === 0 ? (
                <div
                  data-testid="share-target-no-sessions"
                  style={{
                    padding: '20px 12px',
                    textAlign: 'center',
                    color: 'var(--light-text-muted, #64748b)',
                    fontSize: 13,
                    background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.04))',
                    borderRadius: 8,
                  }}
                >
                  {t('shareTarget.no_sessions')}
                </div>
              ) : (
                <div
                  data-testid="share-target-session-list"
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    maxHeight: 260,
                    overflowY: 'auto',
                  }}
                >
                  {orderedMainSessions.map((session) => {
                    const isCurrent = session.name === activeSession;
                    const displayTitle = session.label
                      ? formatLabel(session.label)
                      : (session.project || session.name);
                    return (
                      <button
                        key={session.name}
                        type="button"
                        data-testid={`share-target-session-${session.name}`}
                        disabled={!hasUsableContent || !effectiveServerId}
                        onClick={() => {
                          if (!effectiveServerId || !hasUsableContent) return;
                          onSelectSession(effectiveServerId, session.name);
                        }}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          width: '100%',
                          textAlign: 'left',
                          padding: '10px 12px',
                          borderRadius: 8,
                          background: isCurrent
                            ? 'var(--light-bg-active, rgba(56, 189, 248, 0.16))'
                            : 'var(--light-bg-subtle, rgba(255, 255, 255, 0.05))',
                          border: isCurrent
                            ? '1px solid var(--light-info, rgba(56, 189, 248, 0.55))'
                            : '1px solid var(--light-border, rgba(255, 255, 255, 0.12))',
                          color: 'var(--light-text, #f8fafc)',
                          cursor: hasUsableContent && effectiveServerId ? 'pointer' : 'not-allowed',
                          opacity: hasUsableContent && effectiveServerId ? 1 : 0.5,
                        }}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              fontWeight: 600,
                              fontSize: 13,
                            }}
                          >
                            <span
                              style={{
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {displayTitle}
                            </span>
                            {isCurrent && (
                              <span
                                data-testid="share-target-current-badge"
                                style={{
                                  fontSize: 10,
                                  padding: '1px 6px',
                                  borderRadius: 999,
                                  background: '#2563eb',
                                  color: '#ffffff',
                                  fontWeight: 600,
                                  flexShrink: 0,
                                }}
                              >
                                {t('shareTarget.current_session')}
                              </span>
                            )}
                          </div>
                          <div
                            style={{
                              fontSize: 11,
                              color: 'var(--light-text-muted, #94a3b8)',
                              marginTop: 2,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {session.project ? `${session.project} · ` : ''}{session.agentType}
                          </div>
                        </div>
                        <span style={{ fontSize: 12, color: 'var(--light-info, #60a5fa)', flexShrink: 0 }}>
                          →
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div style={{ fontSize: 12, color: 'var(--light-text-muted, #94a3b8)' }}>
            {t('shareTarget.composer_hint')}
          </div>
        </div>

        {/* Footer */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            padding: '10px 16px',
            borderTop: '1px solid var(--light-border, rgba(255, 255, 255, 0.09))',
          }}
        >
          <button
            type="button"
            class="btn btn-secondary"
            data-testid="share-target-cancel"
            onClick={onClose}
            style={{ fontSize: 12 }}
          >
            {t('common.cancel')}
          </button>
        </div>
      </div>
    </div>
  );
}
