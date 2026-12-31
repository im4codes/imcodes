import { useMemo } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { FoldedServerToggle } from './FoldedServerToggle.js';
import { getServerPresence } from '../unified-server-projection.js';
import type { SharedStateSummary } from '../tab-sharing-ui.js';
import type { SharedEntrySummary } from '../api.js';
import { SharedStateIndicator } from './SharedStateIndicator.js';
import { PushStatusBadge } from './PushStatusBadge.js';
import { isDaemonUpgradeAvailable } from '@shared/daemon-upgrade.js';
import { buildServerIconLabels } from '@shared/server-icon-label.js';
import { WorkspaceIcon } from './SessionActionMenuIcon.js';
import { PersonalAssistantButton } from './PersonalAssistantButton.js';

interface ServerInfo {
  id: string;
  name: string;
  remark?: string | null;
  status: string;
  lastHeartbeatAt: number | null;
  daemonVersion?: string | null;
  latestDaemonVersion?: string | null;
  createdAt?: number;
  isSharedIn?: boolean;
  sharedEntry?: SharedEntrySummary;
  accountUserId?: string;
  accountBadge?: string;
}

interface Props {
  servers: ServerInfo[];
  activeServerId: string | null;
  onSelectServer: (id: string, name: string) => void;
  onPrewarmServer?: (id: string) => void;
  onOpenSharedEntry?: (entry: SharedEntrySummary) => void;
  onServerContextMenu?: (server: ServerInfo, x: number, y: number) => void;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onDownloads?: () => void;
  onPersonalAssistant?: () => void;
  personalAssistantActive?: boolean;
  onSettings?: () => void;
  onHome?: () => void;
  isAdmin?: boolean;
  onAdmin?: () => void;
  sharedServerStates?: ReadonlyMap<string, SharedStateSummary>;
  returnHintServerId?: string | null;
  pinnedServerIds?: ReadonlySet<string>;
  foldedServerIds?: ReadonlySet<string>;
  foldedOpen?: boolean;
  onToggleFolded?: () => void;
  pushEnabledServerIds?: ReadonlySet<string>;
  workspaceAggregateActive?: boolean;
  workspaceAggregateCount?: number;
  onSelectWorkspaceAggregate?: () => void;
  onAddServer?: () => void;
}

export function ServerIconBar({
  servers,
  activeServerId,
  onSelectServer,
  onPrewarmServer,
  onOpenSharedEntry,
  onServerContextMenu,
  sidebarCollapsed,
  onToggleSidebar,
  onDownloads,
  onPersonalAssistant,
  personalAssistantActive = false,
  onSettings,
  onHome,
  isAdmin,
  onAdmin,
  sharedServerStates,
  returnHintServerId = null,
  pinnedServerIds,
  foldedServerIds,
  foldedOpen = false,
  onToggleFolded,
  pushEnabledServerIds,
  workspaceAggregateActive = false,
  workspaceAggregateCount = 0,
  onSelectWorkspaceAggregate,
  onAddServer,
}: Props) {
  const { t } = useTranslation();
  // One short label per server, unique across the list; recomputed when a server is added, renamed or removed.
  const namesKey = servers.map((server) => server.name).join('\u0000');
  const labels = useMemo(() => buildServerIconLabels(servers.map((server) => server.name)), [namesKey]);

  const renderServer = (server: ServerInfo, label: (typeof labels)[number], sequenceNumber?: number) => {
    const isActive = !workspaceAggregateActive && server.id === activeServerId;
    const presence = getServerPresence(server);
    const presenceColor = presence === 'online' ? '#4ade80' : presence === 'offline' ? '#475569' : '#94a3b8';
    const presenceLabel = presence === 'online'
      ? t('server.online', { defaultValue: 'Online' })
      : presence === 'offline'
        ? t('server.offline', { defaultValue: 'Offline' })
        : t('server.status_unknown', { defaultValue: 'Status unknown' });
    const sharedState = sharedServerStates?.get(server.id) ?? null;
    const isPinned = !foldedServerIds?.has(server.id) && pinnedServerIds?.has(server.id);
    const isSharedIn = Boolean(server.isSharedIn);
    const remark = server.remark?.trim() || null;
    const accessibleName = remark ? `${server.name} — ${remark}` : server.name;
    return (
      <button
        key={server.id}
        class={`server-icon server-icon-server${isActive ? ' server-icon-active' : ''}${server.id === returnHintServerId ? ' server-icon-return-hint' : ''}${isSharedIn ? ' server-icon-shared-in' : ''}${server.accountBadge ? ' server-icon-has-account-badge' : ''}`}
        title={accessibleName}
        aria-label={accessibleName}
        aria-pressed={isActive}
        onPointerDown={() => {
          if (!isSharedIn) onPrewarmServer?.(server.id);
        }}
        onMouseEnter={() => {
          if (!isSharedIn) onPrewarmServer?.(server.id);
        }}
        onFocus={() => {
          if (!isSharedIn) onPrewarmServer?.(server.id);
        }}
        onClick={() => {
          if (isSharedIn) {
            if (server.sharedEntry && onOpenSharedEntry) {
              onOpenSharedEntry(server.sharedEntry);
            }
            return;
          }
          onSelectServer(server.id, server.name);
        }}
        onContextMenu={(e: MouseEvent) => {
          e.preventDefault();
          onServerContextMenu?.(server, e.clientX, e.clientY);
        }}
      >
        {sequenceNumber !== undefined && (
          <span
            class="server-icon-seq"
            data-testid={`server-icon-seq-${server.id}`}
            aria-hidden="true"
          >
            {sequenceNumber}
          </span>
        )}
        <span class={`server-icon-letter server-icon-label-${label.size}`} aria-hidden="true">
          {label.lines.map((line, lineIndex) => <span key={lineIndex} class="server-icon-line">{line}</span>)}
        </span>
        <span
          class="server-icon-accessible-name"
          style={{
            position: 'absolute',
            width: 1,
            height: 1,
            padding: 0,
            margin: -1,
            overflow: 'hidden',
            clip: 'rect(0,0,0,0)',
            whiteSpace: 'nowrap',
            border: 0,
          }}
        >
          {accessibleName}
        </span>
        {isPinned && (
          <span
            class="server-icon-pin"
            aria-label={t('session.pinned', { defaultValue: 'Pinned' })}
            title={t('session.pinned', { defaultValue: 'Pinned' })}
          >
            📌
          </span>
        )}
        {isSharedIn ? (
          <SharedStateIndicator variant="shared-in" iconOnly />
        ) : (
          <SharedStateIndicator state={sharedState} iconOnly variant="shared-out" />
        )}
        {!isSharedIn && isDaemonUpgradeAvailable(server.daemonVersion, server.latestDaemonVersion) && (
          <span class="server-icon-upgrade" aria-label={t('server.daemon_upgrade_available')} title={t('server.daemon_upgrade_available')}>↥</span>
        )}
        {!isSharedIn && pushEnabledServerIds && (
          <PushStatusBadge enabled={pushEnabledServerIds.has(server.id)} />
        )}
        {server.accountBadge && (
          <span
            class="server-icon-account-badge"
            data-testid={`server-icon-account-badge-${server.id}`}
            title={server.accountBadge}
          >
            {server.accountBadge}
          </span>
        )}
        <span
          class={`server-icon-dot server-icon-dot-${presence}`}
          style={{ background: presenceColor }}
          title={presenceLabel}
          aria-label={presenceLabel}
        />
      </button>
    );
  };
  const foldedServers: { server: ServerInfo; label: (typeof labels)[number] }[] = [];
  // Workspace Aggregate sits at slot #1 above unfolded servers when enabled, so unfolded servers start at 2.
  let visibleSequence = onSelectWorkspaceAggregate ? 1 : 0;
  const visibleIcons = servers.flatMap((server, index) => {
    const label = labels[index]!;
    if (foldedServerIds?.has(server.id)) {
      foldedServers.push({ server, label });
      return [];
    }
    visibleSequence += 1;
    return [renderServer(server, label, visibleSequence)];
  });

  return (
    <div class="server-icon-bar" role="navigation" aria-label={t('sidebar.serverNav')}>
      {/* Sidebar toggle — always visible */}
      {onToggleSidebar && (
        <button
          class="server-icon sidebar-toggle-icon"
          onClick={onToggleSidebar}
          title={sidebarCollapsed ? t('sidebar.expand') : t('sidebar.collapse')}
        >
          {sidebarCollapsed ? '☰' : '‹'}
        </button>
      )}
      {onSelectWorkspaceAggregate && (
        <button
          type="button"
          class={`server-icon server-icon-workspace${workspaceAggregateActive ? ' server-icon-active' : ''}`}
          data-testid="server-icon-workspace"
          title={t('workspace.title')}
          aria-label={t('workspace.title')}
          aria-pressed={workspaceAggregateActive}
          onClick={onSelectWorkspaceAggregate}
        >
          <span
            class="server-icon-seq"
            data-testid="server-icon-seq-workspace"
            aria-hidden="true"
          >
            1
          </span>
          <WorkspaceIcon size={18} />
          {workspaceAggregateCount > 0 && (
            <span class="server-icon-workspace-count" data-testid="server-icon-workspace-count">
              {workspaceAggregateCount}
            </span>
          )}
        </button>
      )}
      {visibleIcons}
      {onToggleFolded && (
        <FoldedServerToggle
          compact
          count={foldedServers.length}
          open={foldedOpen}
          containsActive={!workspaceAggregateActive && foldedServers.some(({ server }) => server.id === activeServerId)}
          onToggle={onToggleFolded}
        />
      )}
      {foldedOpen && foldedServers.map(({ server, label }) => renderServer(server, label))}
      {onAddServer && (
        <button
          type="button"
          class="server-icon server-icon-add"
          data-testid="server-icon-add-api-key"
          title={t('sidebar.add_server_api_key')}
          aria-label={t('sidebar.add_server_api_key')}
          onClick={onAddServer}
        >
          +
        </button>
      )}

      {/* Spacer — push bottom icons down */}
      <div style={{ flex: 1 }} />

      {/* Bottom icons: admin, downloads, settings, home */}
      {isAdmin && onAdmin && (
        <button class="server-icon" onClick={onAdmin} title={t('common.admin', 'Admin')}>
          🛡
        </button>
      )}
      {onDownloads && (
        <button
          class="server-icon"
          onClick={onDownloads}
          title={t('client_downloads.button_title')}
          aria-label={t('client_downloads.button_title')}
          data-testid="server-icon-downloads"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 3v12" />
            <path d="M7 10l5 5 5-5" />
            <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
          </svg>
        </button>
      )}
      {onPersonalAssistant && (
        <PersonalAssistantButton
          variant="desktop-rail"
          testId="server-icon-personal-assistant"
          active={personalAssistantActive}
          title={t('mobile_assistant.button_title')}
          onClick={onPersonalAssistant}
        />
      )}
      {onSettings && (
        <button class="server-icon" data-onboarding="settings-page" onClick={onSettings} title={t('common.settings', 'Settings')}>
          ⚙
        </button>
      )}
      {onHome && (
        <button class="server-icon" onClick={onHome} title={t('common.home', 'Home')}>
          ⌂
        </button>
      )}
    </div>
  );
}
