import { useTranslation } from 'react-i18next';
import { isServerOnline } from '../server-selection.js';
import type { CliControlTeamOption } from '../api.js';

export interface ServerCliControlViewState {
  availableTeams?: CliControlTeamOption[];
  loading?: boolean;
  saving?: boolean;
  error?: string | null;
}

interface ServerInfo {
  id: string;
  name: string;
  status: string;
  lastHeartbeatAt: number | null;
  daemonVersion?: string | null;
  latestDaemonVersion?: string | null;
  createdAt: number;
  isOwner?: boolean;
  cliControlEnabled?: boolean;
  cliControlTeamIds?: string[] | null;
  defaultCliControlTeamIds?: string[];
}

interface Props {
  servers: ServerInfo[];
  onSelectServer: (serverId: string, serverName: string) => void;
  onDeleteServer?: (server: ServerInfo) => void;
  cliControlStateByServer?: Record<string, ServerCliControlViewState | undefined>;
  onUpdateCliControl?: (serverId: string, enabled: boolean, teamIds?: string[]) => Promise<void> | void;
}

function isOnline(server: ServerInfo): boolean {
  return isServerOnline(server);
}

export function ServerList({
  servers,
  onSelectServer,
  onDeleteServer,
  cliControlStateByServer,
  onUpdateCliControl,
}: Props) {
  const { t } = useTranslation();
  if (servers.length === 0) {
    return (
      <div class="dashboard-empty">
        {t('server.list_empty')} <code>imcodes bind &lt;name&gt;</code>
      </div>
    );
  }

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
          const availableTeams = cliState?.availableTeams ?? [];
          const selectedTeamIds = s.cliControlTeamIds ?? s.defaultCliControlTeamIds ?? [];
          const saving = cliState?.saving === true;
          const loadingTeams = cliState?.loading === true;

          return (
            <div key={s.id} class="dashboard-server-card">
              <div class="dashboard-server-card-top">
                <span class="dashboard-server-name">{s.name}</span>
                <span class="dashboard-server-status" style={{ color: online ? '#22c55e' : '#64748b' }}>
                  {online ? `● ${t('server.online')}` : `○ ${t('server.offline')}`}
                </span>
              </div>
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
                        void onUpdateCliControl(
                          s.id,
                          nextEnabled,
                          Array.isArray(s.cliControlTeamIds) ? s.cliControlTeamIds : undefined,
                        );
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
                      ) : (
                        <div class="dashboard-server-cli-scope">{t('server.cli_control_scope_solo')}</div>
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
                        color: '#f87171',
                        borderColor: 'rgba(248, 113, 113, 0.35)',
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
