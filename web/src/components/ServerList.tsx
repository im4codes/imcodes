import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { isServerOnline } from '../server-selection.js';
import type { CliControlRuntimeStatus, CliControlTeamOption } from '../api.js';
import {
  countRemarkCodepoints,
  normalizeServerRemarkInput,
  SERVER_REMARK_MAX_CHARS,
} from '@shared/server-remark.js';
import { isImeComposingKeyEvent } from '../ime-keyboard.js';

export interface ServerCliControlViewState {
  availableTeams?: CliControlTeamOption[];
  hostHasBoundGroups?: boolean;
  runtimeStatus?: CliControlRuntimeStatus;
  loading?: boolean;
  loadAttempted?: boolean;
  saving?: boolean;
  error?: string | null;
}

interface ServerInfo {
  id: string;
  name: string;
  remark?: string | null;
  status: string;
  lastHeartbeatAt: number | null;
  daemonVersion?: string | null;
  latestDaemonVersion?: string | null;
  createdAt: number;
  isOwner?: boolean;
  cliControlEnabled?: boolean;
  cliControlAutoUnlockEnabled?: boolean;
  cliControlTeamIds?: string[] | null;
  defaultCliControlTeamIds?: string[];
  cliControlRuntimeStatus?: CliControlRuntimeStatus;
  accountUserId?: string;
  accountBadge?: string;
}

interface Props {
  servers: ServerInfo[];
  onSelectServer: (serverId: string, serverName: string) => void;
  onDeleteServer?: (server: ServerInfo) => void;
  onUpdateRemark?: (server: ServerInfo, remark: string | null) => Promise<void> | void;
  cliControlStateByServer?: Record<string, ServerCliControlViewState | undefined>;
  onUpdateCliControl?: (serverId: string, enabled: boolean, teamIds?: string[], autoUnlockEnabled?: boolean) => Promise<void> | void;
  focusedServerId?: string | null;
  focusNonce?: number | null;
}

const FOCUS_HIGHLIGHT_DURATION_MS = 2400;

function isOnline(server: ServerInfo): boolean {
  return isServerOnline(server);
}

export function ServerList({
  servers,
  onSelectServer,
  onDeleteServer,
  onUpdateRemark,
  cliControlStateByServer,
  onUpdateCliControl,
  focusedServerId = null,
  focusNonce = null,
}: Props) {
  const { t } = useTranslation();
  const [editingRemarkId, setEditingRemarkId] = useState<string | null>(null);
  const [remarkDraft, setRemarkDraft] = useState('');
  const [remarkError, setRemarkError] = useState<string | null>(null);
  const [savingRemarkId, setSavingRemarkId] = useState<string | null>(null);
  const [highlightedServerId, setHighlightedServerId] = useState<string | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const lastHandledFocusNonceRef = useRef<number | null>(null);
  const focusTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!focusedServerId || focusNonce == null) return;
    if (lastHandledFocusNonceRef.current === focusNonce) return;
    const targetEl = cardRefs.current.get(focusedServerId);
    if (!targetEl) return;
    lastHandledFocusNonceRef.current = focusNonce;
    if (typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    setHighlightedServerId(focusedServerId);
    if (focusTimerRef.current !== null) {
      window.clearTimeout(focusTimerRef.current);
    }
    focusTimerRef.current = window.setTimeout(() => {
      setHighlightedServerId(null);
      focusTimerRef.current = null;
    }, FOCUS_HIGHLIGHT_DURATION_MS);
  }, [focusedServerId, focusNonce, servers]);

  if (servers.length === 0) {
    return (
      <div class="dashboard-empty">
        {t('server.list_empty')} <code>imcodes bind &lt;name&gt;</code>
      </div>
    );
  }

  const startEditRemark = (server: ServerInfo) => {
    setEditingRemarkId(server.id);
    setRemarkDraft(server.remark ?? '');
    setRemarkError(null);
  };

  const cancelEditRemark = () => {
    setEditingRemarkId(null);
    setRemarkDraft('');
    setRemarkError(null);
  };

  const submitRemark = async (server: ServerInfo, overrideValue?: string | null) => {
    if (!onUpdateRemark || savingRemarkId === server.id) return;
    const normalized = normalizeServerRemarkInput(overrideValue !== undefined ? overrideValue : remarkDraft);
    if (!normalized.ok) {
      setRemarkError(t('server.remark_invalid'));
      return;
    }
    setSavingRemarkId(server.id);
    setRemarkError(null);
    try {
      await onUpdateRemark(server, normalized.remark);
      cancelEditRemark();
    } catch {
      setRemarkError(t('server.remark_failed'));
    } finally {
      setSavingRemarkId(null);
    }
  };

  return (
    <section class="dashboard-card">
      <div class="dashboard-card-header">
        <h2 class="dashboard-card-title">{t('server.devices')}</h2>
      </div>
      <div class="dashboard-server-grid">
        {servers.map((s) => {
          const online = isOnline(s);
          const isOwner = s.isOwner !== false;
          const cliState = cliControlStateByServer?.[s.id];
          const cliEnabled = s.cliControlEnabled === true;
          const cliAutoUnlockEnabled = cliEnabled && s.cliControlAutoUnlockEnabled === true;
          const availableTeams = cliState?.availableTeams ?? [];
          const teamsLoaded = cliState?.availableTeams !== undefined;
          const availableTeamIdSet = new Set(availableTeams.map((team) => team.id));
          const rawSelectedTeamIds = s.cliControlTeamIds ?? s.defaultCliControlTeamIds ?? [];
          const selectedTeamIds = teamsLoaded
            ? rawSelectedTeamIds.filter((id) => availableTeamIdSet.has(id))
            : rawSelectedTeamIds;
          const staleTeamIds = teamsLoaded
            ? (s.cliControlTeamIds ?? []).filter((id) => !availableTeamIdSet.has(id))
            : [];
          const hasEffectiveGroupScope = availableTeams.length > 0
            || Array.isArray(s.cliControlTeamIds)
            || cliState?.hostHasBoundGroups === true;
          const saving = cliState?.saving === true;
          const loadingTeams = cliState?.loading === true;
          const runtimeStatus = s.cliControlRuntimeStatus ?? cliState?.runtimeStatus;
          const needsReconfirm = cliEnabled && runtimeStatus !== 'active';

          return (
            <div
              key={s.id}
              data-server-id={s.id}
              ref={(el) => {
                if (el) cardRefs.current.set(s.id, el);
                else cardRefs.current.delete(s.id);
              }}
              class={`dashboard-server-card${highlightedServerId === s.id ? ' is-focused' : ''}`}
            >
              <div class="dashboard-server-card-top">
                <span class="dashboard-server-name-wrap">
                  <span class="dashboard-server-name">{s.name}</span>
                  {s.accountBadge && (
                    <span class="account-origin-badge" data-testid={`server-account-badge-${s.id}`}>
                      {s.accountBadge}
                    </span>
                  )}
                </span>
                <span class="dashboard-server-status" style={{ color: online ? 'var(--light-success, #22c55e)' : 'var(--light-text-muted, #64748b)' }}>
                  {online ? `● ${t('server.online')}` : `○ ${t('server.offline')}`}
                </span>
              </div>
              {editingRemarkId === s.id ? (
                <div class="dashboard-server-remark-editor">
                  <div class="dashboard-server-remark-form">
                    <input
                      class="dashboard-server-remark-input"
                      value={remarkDraft}
                      aria-label={t('server.remark_label')}
                      placeholder={t('server.remark_placeholder')}
                      disabled={savingRemarkId === s.id}
                      onInput={(e) => {
                        setRemarkDraft((e.target as HTMLInputElement).value);
                        setRemarkError(null);
                      }}
                      onKeyDown={(e) => {
                        if (isImeComposingKeyEvent(e)) return;
                        if (e.key === 'Enter') { e.preventDefault(); void submitRemark(s); }
                        if (e.key === 'Escape') cancelEditRemark();
                      }}
                    />
                    <span class="dashboard-server-remark-count">
                      {countRemarkCodepoints(remarkDraft.trim())}/{SERVER_REMARK_MAX_CHARS}
                    </span>
                    <button
                      type="button"
                      class="dashboard-server-remark-action"
                      data-testid={`save-server-remark-${s.id}`}
                      disabled={savingRemarkId === s.id}
                      title={t('common.save')}
                      onClick={() => { void submitRemark(s); }}
                    >✓</button>
                    {(s.remark || remarkDraft) && (
                      <button
                        type="button"
                        class="dashboard-server-remark-action"
                        data-testid={`clear-server-remark-${s.id}`}
                        disabled={savingRemarkId === s.id}
                        title={t('server.remark_clear')}
                        onClick={() => { void submitRemark(s, null); }}
                      >⌫</button>
                    )}
                    <button
                      type="button"
                      class="dashboard-server-remark-action"
                      disabled={savingRemarkId === s.id}
                      title={t('common.cancel')}
                      onClick={cancelEditRemark}
                    >×</button>
                  </div>
                  {remarkError && <div class="dashboard-server-remark-error" role="alert">{remarkError}</div>}
                </div>
              ) : (s.remark || (isOwner && onUpdateRemark)) && (
                <div class="dashboard-server-remark-row">
                  {s.remark && (
                    <span
                      class="dashboard-server-remark server-remark-subtitle"
                      data-testid={`server-remark-${s.id}`}
                      title={s.remark}
                    >
                      {s.remark}
                    </span>
                  )}
                  {isOwner && onUpdateRemark && (
                    <button
                      type="button"
                      class="dashboard-server-remark-edit"
                      data-testid={`edit-server-remark-${s.id}`}
                      title={s.remark ? t('server.edit_remark') : t('server.add_remark')}
                      onClick={() => startEditRemark(s)}
                    >
                      ✎ {s.remark ? t('server.edit_remark') : t('server.add_remark')}
                    </button>
                  )}
                </div>
              )}
              <div class="dashboard-server-date">
                {t('server.added_on', { date: new Date(s.createdAt).toLocaleDateString() })}
              </div>
              {isOwner && onUpdateCliControl && (
                <div class="dashboard-server-cli-control" data-testid={`server-cli-control-${s.id}`}>
                  <label class="dashboard-server-cli-toggle">
                    <input
                      type="checkbox"
                      data-testid={`server-cli-control-toggle-${s.id}`}
                      checked={cliEnabled}
                      disabled={saving}
                      onChange={(e) => {
                        const nextEnabled = (e.currentTarget as HTMLInputElement).checked;
                        const nextTeamIds = nextEnabled && Array.isArray(s.cliControlTeamIds)
                          ? (teamsLoaded
                              ? s.cliControlTeamIds.filter((id) => availableTeamIdSet.has(id))
                              : s.cliControlTeamIds)
                          : undefined;
                        void onUpdateCliControl(s.id, nextEnabled, nextTeamIds);
                      }}
                    />
                    <span>{t('server.cli_control_toggle')}</span>
                  </label>
                  <div class="dashboard-server-cli-hint">{t('server.cli_control_hint')}</div>
                  {cliEnabled && (
                    <div class="dashboard-server-cli-groups">
                      {loadingTeams && availableTeams.length === 0 ? (
                        <div class="dashboard-server-cli-status">{t('server.cli_control_loading')}</div>
                      ) : availableTeams.length > 0 ? (
                        <>
                          <div class="dashboard-server-cli-groups-title">{t('server.cli_control_groups_label')}</div>
                          <div class="dashboard-server-cli-group-list">
                            {availableTeams.map((team) => {
                              const checked = selectedTeamIds.includes(team.id);
                              return (
                                <label key={team.id} class="dashboard-server-cli-group-item">
                                  <input
                                    type="checkbox"
                                    data-testid={`server-cli-control-team-${s.id}-${team.id}`}
                                    checked={checked}
                                    disabled={saving}
                                    onChange={(e) => {
                                      const isChecked = (e.currentTarget as HTMLInputElement).checked;
                                      const nextIds = isChecked
                                        ? [...selectedTeamIds.filter((id) => id !== team.id), team.id]
                                        : selectedTeamIds.filter((id) => id !== team.id);
                                      void onUpdateCliControl(s.id, true, nextIds);
                                    }}
                                  />
                                  <span>{team.displayPath || team.name}</span>
                                </label>
                              );
                            })}
                          </div>
                          <div class={`dashboard-server-cli-scope${selectedTeamIds.length === 0 ? ' is-warning' : ''}`}>
                            {selectedTeamIds.length > 0
                              ? t('server.cli_control_scope_selected')
                              : t('server.cli_control_scope_empty_warning')}
                          </div>
                        </>
                      ) : hasEffectiveGroupScope ? (
                        <div class="dashboard-server-cli-scope is-warning">
                          {t('server.cli_control_scope_empty_warning')}
                        </div>
                      ) : teamsLoaded && !cliState?.error ? (
                        <div class="dashboard-server-cli-scope">{t('server.cli_control_scope_solo')}</div>
                      ) : null}
                      <div class="dashboard-server-cli-auto-unlock">
                        <label class="dashboard-server-cli-toggle">
                          <input
                            type="checkbox"
                            data-testid={`server-cli-control-auto-unlock-${s.id}`}
                            checked={cliAutoUnlockEnabled}
                            disabled={saving}
                            onChange={(e) => {
                              const nextAutoUnlock = (e.currentTarget as HTMLInputElement).checked;
                              void onUpdateCliControl(s.id, true, undefined, nextAutoUnlock);
                            }}
                          />
                          <span>{t('server.cli_control_auto_unlock_toggle')}</span>
                        </label>
                        <div class="dashboard-server-cli-hint">{t('server.cli_control_auto_unlock_hint')}</div>
                      </div>
                      {needsReconfirm && (
                        <div class="dashboard-server-cli-stale" data-testid={`server-cli-control-reconfirm-box-${s.id}`} role="status">
                          <span>{t('server.cli_control_needs_reconfirm_warning')}</span>
                          <button
                            type="button"
                            class="btn btn-secondary btn-xs"
                            data-testid={`server-cli-control-reconfirm-${s.id}`}
                            disabled={saving}
                            onClick={() => {
                              void onUpdateCliControl(s.id, true, selectedTeamIds);
                            }}
                          >
                            {t('server.cli_control_reconfirm_action')}
                          </button>
                        </div>
                      )}
                      {staleTeamIds.length > 0 && (
                        <div class="dashboard-server-cli-stale" data-testid={`server-cli-control-stale-${s.id}`}>
                          <span>{t('server.cli_control_stale_groups_warning', { count: staleTeamIds.length })}</span>
                          <button
                            type="button"
                            class="btn btn-secondary btn-xs"
                            data-testid={`server-cli-control-clear-stale-${s.id}`}
                            disabled={saving}
                            onClick={() => {
                              void onUpdateCliControl(s.id, true, selectedTeamIds);
                            }}
                          >
                            {t('server.cli_control_clear_stale_groups')}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                  {cliState?.error && (
                    <div class="dashboard-server-cli-error" role="alert">{cliState.error}</div>
                  )}
                </div>
              )}
              {(online || onDeleteServer) && (
                <div class="dashboard-server-actions">
                  {online && (
                    <button class="btn btn-primary" style={{ flex: 1 }} onClick={() => onSelectServer(s.id, s.name)}>
                      {t('serverSetup.connect')}
                    </button>
                  )}
                  {onDeleteServer && (
                    <button
                      type="button"
                      class="btn btn-secondary"
                      data-testid={`delete-server-${s.id}`}
                      style={{
                        flex: online ? '0 0 auto' : 1,
                        color: 'var(--light-danger, #f87171)',
                        borderColor: 'var(--light-danger, rgba(248, 113, 113, 0.35))',
                      }}
                      onClick={() => onDeleteServer(s)}
                    >
                      {t('common.delete')}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
