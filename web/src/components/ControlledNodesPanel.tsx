import { ConfirmButton } from './ConfirmButton.js';
import { getCurrentAuthUserId } from '../stores/auth-scope.js';
import { MachineGroupTabs } from './MachineGroupTabs.js';
import { createPortal } from 'preact/compat';
import {
  CONTROLLED_NODE_ABI_MODERN,
  normalizeControlledNodeAbiProfile,
  type ControlledNodeAbiProfile,
} from '@shared/controlled-node-abi.js';
import {
  CONTROLLED_NODE_ARCH_ARM64,
  CONTROLLED_NODE_ARCH_ARMV7,
  CONTROLLED_NODE_OS_LINUX,
  CONTROLLED_NODE_REMOTE_LINK_TEAM_STATUS,
  controlledNodeArtifactFilename,
  controlledNodeArtifactFilenameForEdition,
  isControlledNodeArtifactArch,
  isControlledNodeOs,
} from '@shared/controlled-node-artifacts.js';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  controlledNodeDownloadErrorKey,
  createControlledNodeRemoteInstallLink,
  createControlledNodeInstallCommand,
  downloadControlledNodeExecutable,
  beginControlledNodeDesktopDownload,
  getAuthIdentityEpoch,
  listControlledNodeRemoteInstallLinks,
  listMintableDesks,
  listTeams,
  resolveExplicitTargetAccountScope,
  revokeControlledNodeRemoteInstallLink,
  subscribeAuthIdentityChange,
  updateControlledNodeTargetGroupRollout,
  type ControlledNodeRemoteLinkMetadata,
  type TeamSummary,
} from '../api.js';
import {
  artifactSelectionKey,
  installMachineRemoteDesktopWorker,
  refreshMachineRemoteDesktopWorker,
  requestMachineRemoteDesktopPermissions,
  listAvailableExecutables,
  renameMachine,
  selectPreferredControlledNodeDownloadTargets,
  updateMachineRemark,
  revokeMachine,
  setMachineAutoUnlock,
  setMachineExecEnabled,
  setMachineGroupMembership,
  upgradeControlledMachine,
  getMachineUpgradeStatus,
  requestMachineUpgrade,
  type ControlledNodeArtifactMetadata,
  type ControlledNodeArtifactSelection,
  type ControlledNodeOs,
  type MachineAccountScopeOptions,
} from '../api/machines.js';
import { CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY } from '@shared/controlled-node-auto-unlock.js';
import {
  REMOTE_DESKTOP_LOCAL_MANAGEMENT,
  REMOTE_DESKTOP_LOCAL_WEB_ACTION,
} from '@shared/remote-desktop-local-management.js';
import { REMOTE_DESKTOP_STOP_ORIGIN } from '@shared/remote-desktop.js';
import { supportsControlledNodeWorkerRefresh } from '@shared/controlled-node-worker-refresh.js';
import { CONTROLLED_NODE_OS_MAC } from '@shared/controlled-node-artifacts.js';
import {
  countRemarkCodepoints,
  normalizeServerRemarkInput,
  SERVER_REMARK_MAX_CHARS,
} from '@shared/server-remark.js';
import { isImeComposingKeyEvent } from '../ime-keyboard.js';
import {
  type ConfiguringTrackingMap,
  beginConfiguringRequest,
  canInstallRemoteDesktopWorker,
  confirmConfiguringRequestAccepted,
  failConfiguringRequest,
  isControlledNodeUpgrading,
  isControlledNodeUpgradingRestart,
  isRemoteDesktopConfiguringDisplay,
  machineAccessRole,
  needsRemoteDesktopPermission,
  nextConfiguringTrackingDeadlineMs,
  reconcileConfiguringTracking,
  resolveControlledNodeWorkerRefresh,
  shouldPollConfiguringMachine,
  useControlledNodeUpgradingExpiryTick,
} from '../controlled-node-remote-desktop.js';
import {
  canOpenMachineTerminal,
  resolveMachineTerminalDisabledReason,
} from '../controlled-node-terminal.js';
import { openMachineTerminalWindow } from '../machine-terminal-window.js';
import {
  MACHINE_IDENTITY_UNAVAILABLE,
  formatMachineComposerReference,
  normalizeMachineDisplayName,
} from '@shared/machine-reference.js';
import { formatByteSize } from '../util/byte-size.js';
import { copyToClipboard, copyToClipboardWhenReady } from '../util/clipboard.js';
import { tryBuildControlledNodeDirectLink } from '../util/direct-link.js';
import { useMachines } from '../hooks/useMachines.js';
import { isNative } from '../native.js';
import { ShareSessionDialog } from './ShareSessionDialog.js';
import { LinuxDesktopManualInstallDialog } from './LinuxDesktopManualInstallDialog.js';
import { RemoteDesktopGuestAccess } from './remote-desktop-guest-lazy.js';
import { REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY } from '@shared/remote-desktop-install.js';
import type { MachineListItem } from '../api/machines.js';
import { canOpenRemoteDesktopMachine } from '../remote-desktop-profile.js';
import { openRemoteDesktopWindow } from '../remote-desktop-window.js';
import { RemoteDesktopReadiness } from './RemoteDesktopReadiness.js';
import { RemoteDesktopGlyphIcon } from './DaemonRemoteDesktopControl.js';
import { TeamManagementPanel } from './TeamManagementPanel.js';
import {
  countScopedMachineStatuses,
  formatOtherGroupBadge,
  formatTeamApiError,
  machineGroupsOf,
  machineIsInGroup,
  machinesInGroup,
  matchesMachineQuery,
  resolveMachineGroup,
  searchMachinesAcrossGroups,
  useRememberedMachineGroup,
} from '../machine-grouping.js';

import {
  notifyControlledNodeTargetGroupRolloutChanged,
  runSerializedRolloutMutation,
  subscribeControlledNodeTargetGroupRolloutChanged,
} from '../controlled-node-rollout-sync.js';
import { VerificationMachinesSection } from './VerificationMachinesSection.js';
import { UiTreeBlocklistSection } from './UiTreeBlocklistSection.js';
import {
  REMOTE_DESKTOP_ACCESS_LIMITS,
  normalizeRemoteDesktopSavedDeviceCustomName,
} from '@shared/remote-desktop-access.js';
import { createRemoteDesktopAccessApi, type SavedRemoteDesktopDevice } from '../api/remote-desktop-access.js';
import type { RemoteDesktopConnectionManager, RemoteDesktopConnectionSummary } from '../remote-desktop-connection-manager.js';
import type { ControlledNodesInitialTab } from '../enterprise/contract.js';

/**
 * Auto unlock exists only where the remote-desktop worker does: it is that
 * worker that holds the secret and types it at the sign-in desktop. Offering
 * it on a node that cannot run one would promise something unreachable.
 */
function canConfigureAutoUnlock(machine: MachineListItem): boolean {
  return (machine.accessRole ?? 'owner') === 'owner'
    && Boolean(machine.capabilities?.includes(CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY));
}

/**
 * Presence is DB-backed and changes independently of this browser after an
 * installer starts. Keep the open management panel fresh so a first install
 * moves from offline to online without requiring a second installer run or a
 * manual refresh.
 */
export const CONTROLLED_NODE_PRESENCE_REFRESH_MS = 5_000;

function formatExpiryTime(expiresAt: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(expiresAt));
  } catch {
    return new Date(expiresAt).toLocaleString();
  }
}

const PRESENCE_DURATION_REFRESH_MS = 30_000;

export function formatPresenceDuration(
  ms: number,
  t: (key: string, opts?: Record<string, string>) => string,
): string {
  if (!Number.isFinite(ms)) return '—';
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes === 0) return t('controlled_nodes.presence_less_minute');
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor(minutes / 60) % 24;
  if (days > 0) {
    const dayText = t('controlled_nodes.presence_days', { value: String(days) });
    return hours > 0 ? `${dayText} ${t('controlled_nodes.presence_hours', { value: String(hours) })}` : dayText;
  }
  if (hours > 0) {
    const hourText = t('controlled_nodes.presence_hours', { value: String(hours) });
    const remainder = minutes % 60;
    return remainder > 0 ? `${hourText} ${t('controlled_nodes.presence_minutes', { value: String(remainder) })}` : hourText;
  }
  return t('controlled_nodes.presence_minutes', { value: String(minutes) });
}

function formatPresenceTimestamp(value: number | undefined, formatter: Intl.DateTimeFormat): string {
  if (value === undefined || !Number.isFinite(new Date(value).getTime())) return '—';
  return formatter.format(value);
}

type EditionKeyFlagSetter = (updater: (prev: Partial<Record<string, boolean>>) => Partial<Record<string, boolean>>) => void;

function setEditionFlag(setter: EditionKeyFlagSetter, key: string, active: boolean): void {
  setter((prev) => {
    if (active) {
      if (prev[key]) return prev;
      return { ...prev, [key]: true };
    }
    if (!prev[key]) return prev;
    const next = { ...prev };
    delete next[key];
    return next;
  });
}

function scheduleEditionFlash(
  setter: EditionKeyFlagSetter,
  timers: Map<string, ReturnType<typeof setTimeout>>,
  key: string,
  durationMs = 4000,
): void {
  const existing = timers.get(key);
  if (existing) clearTimeout(existing);
  setEditionFlag(setter, key, true);
  const timer = setTimeout(() => {
    timers.delete(key);
    setEditionFlag(setter, key, false);
  }, durationMs);
  timers.set(key, timer);
}

function clearEditionFlash(
  setter: EditionKeyFlagSetter,
  timers: Map<string, ReturnType<typeof setTimeout>>,
  key: string,
): void {
  const existing = timers.get(key);
  if (existing) {
    clearTimeout(existing);
    timers.delete(key);
  }
  setEditionFlag(setter, key, false);
}

function isLinuxX64Target(target: ControlledNodeArtifactSelection): boolean {
  return target.os === 'linux' && target.arch === 'x64';
}

function artifactEditionKey(
  target: ControlledNodeArtifactSelection,
  withRemoteDesktop = false,
): string {
  const base = artifactSelectionKey(target);
  return isLinuxX64Target(target) && withRemoteDesktop ? `${base}:desktop` : base;
}

function artifactMetaLine(
  artifact: ControlledNodeArtifactMetadata | undefined,
  t: (key: string, opts?: Record<string, string>) => string,
  target?: ControlledNodeArtifactSelection,
  withRemoteDesktop = false,
): string | null {
  if (!artifact) return null;
  const parts: string[] = [];
  parts.push(artifact.arch);
  if (target && isLinuxX64Target(target)) {
    const baseFilename = artifact.filename
      || controlledNodeArtifactFilename(target.os, target.arch, target.abiProfile)
      || undefined;
    if (baseFilename) {
      parts.push(controlledNodeArtifactFilenameForEdition(baseFilename, withRemoteDesktop));
    }
  }
  if (artifact.sizeBytes > 0) parts.push(formatByteSize(artifact.sizeBytes));
  if (parts.length === 0) return null;
  return t('controlled_nodes.artifact_meta', { detail: parts.join(' · ') });
}

function downloadLabel(
  target: ControlledNodeArtifactSelection,
  t: (key: string, opts?: Record<string, string>) => string,
): string {
  return t('controlled_nodes.download_target', {
    os: t(`controlled_nodes.os_${target.os}`),
    arch: target.arch,
  });
}

function findArtifactForTarget(
  artifacts: ControlledNodeArtifactMetadata[],
  target: ControlledNodeArtifactSelection,
): ControlledNodeArtifactMetadata | undefined {
  return artifacts.find((a) => artifactSelectionKey(a) === artifactSelectionKey(target));
}


const PLATFORM_PRESENTATION: Record<ControlledNodeOs, { glyph: string; name: string }> = {
  win: { glyph: '⊞', name: 'Windows' },
  mac: { glyph: '⌘', name: 'macOS' },
  linux: { glyph: '◇', name: 'Linux' },
};

export interface ControlledNodesPanelProps {
  isAdmin?: boolean;
  onOpenRemoteDesktop?(machine: MachineListItem): void;
  onOpenTerminal?(machine: MachineListItem): void;
  onOpenRemoteDesktopWall?(): void;
  onConnectById?(initialPublicNodeId?: string): void;
  onScanQr?(): void;
  projectKey?: string;
  initialNodeId?: string;
  initialAction?: typeof REMOTE_DESKTOP_LOCAL_WEB_ACTION[
    keyof typeof REMOTE_DESKTOP_LOCAL_WEB_ACTION
  ];
  initialTab?: ControlledNodesInitialTab;
  initialTabNonce?: number;
  remoteDesktopManager?: RemoteDesktopConnectionManager;
  companionMachines?: MachineListItem[];
  primaryAccountBadge?: string | null;
  onRefreshCompanionMachines?: () => Promise<void> | void;
}

const CONTROLLED_NODES_MOBILE_ACTIONS_MAX_WIDTH = 640;

function machineGroupOpKey(serverId: string, teamId: string): string {
  return `${serverId}\u0000${teamId}`;
}

interface MachineGroupPickerEntry {
  id: string;
  name: string;
  role: TeamSummary['role'] | null;
  canManage: boolean;
}

interface MachineGroupPickerDialogProps {
  machine: MachineListItem;
  scopeArgs: [MachineAccountScopeOptions] | [];
  busyByTeamId: Record<string, boolean>;
  optimisticByTeamId: Record<string, boolean>;
  toggleError: string | null;
  onToggleGroup: (teamId: string, nextChecked: boolean) => Promise<void>;
  onOpenGroupsTab: () => void;
  onClose: () => void;
}

function MachineGroupPickerDialog({
  machine,
  scopeArgs,
  busyByTeamId,
  optimisticByTeamId,
  toggleError,
  onToggleGroup,
  onOpenGroupsTab,
  onClose,
}: MachineGroupPickerDialogProps) {
  const { t } = useTranslation();
  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [loadingTeams, setLoadingTeams] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const scopeAccountUserId = scopeArgs[0]?.accountUserId;
  const effectiveScopeArgs = useMemo<[MachineAccountScopeOptions] | []>(
    () => (scopeAccountUserId !== undefined ? [{ accountUserId: scopeAccountUserId }] : []),
    [scopeAccountUserId],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    let active = true;
    setLoadingTeams(true);
    setLoadError(null);
    void listTeams(...effectiveScopeArgs).then((rows) => {
      if (!active) return;
      setTeams(rows);
      setLoadingTeams(false);
    }).catch((cause) => {
      if (!active) return;
      setLoadError(formatTeamApiError(cause, t));
      setLoadingTeams(false);
    });
    return () => { active = false; };
  }, [machine.serverId, effectiveScopeArgs, t]);

  const visibleEntries = useMemo<MachineGroupPickerEntry[]>(() => {
    const entries: MachineGroupPickerEntry[] = [];
    const seenIds = new Set<string>();
    for (const team of teams) {
      const canManage = team.role === 'owner' || team.role === 'admin';
      if (!canManage && !machineIsInGroup(machine, team.id) && optimisticByTeamId[team.id] === undefined) {
        continue;
      }
      seenIds.add(team.id);
      entries.push({ id: team.id, name: team.name, role: team.role, canManage });
    }
    const boundIds = machine.teamIds ?? [];
    const boundNames = machine.teamNames ?? [];
    boundIds.forEach((teamId, index) => {
      if (!teamId || seenIds.has(teamId)) return;
      seenIds.add(teamId);
      const rawName = boundNames[index];
      const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : teamId;
      entries.push({ id: teamId, name, role: null, canManage: false });
    });
    return entries;
  }, [teams, machine, optimisticByTeamId]);

  const activeError = toggleError ?? loadError;

  return (
    <div
      class="ask-dialog-overlay"
      data-testid={`controlled-node-group-dialog-${machine.serverId}`}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div class="ask-dialog controlled-nodes-group-dialog" role="dialog" aria-modal="true" aria-labelledby={`group-picker-title-${machine.serverId}`}>
        <div class="controlled-nodes-group-dialog-head">
          <div>
            <h3 id={`group-picker-title-${machine.serverId}`} class="controlled-nodes-group-dialog-title">
              {t('controlled_nodes.manage_groups_title', { name: machine.displayName })}
            </h3>
            <p class="controlled-nodes-group-dialog-hint">{t('controlled_nodes.manage_groups_hint')}</p>
          </div>
          <button
            type="button"
            class="controlled-nodes-group-dialog-close"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        {loadingTeams ? (
          <p class="controlled-nodes-muted">{t('common.loading')}</p>
        ) : visibleEntries.length === 0 && !activeError ? (
          <div class="controlled-nodes-group-empty">
            <p class="controlled-nodes-muted">{t('controlled_nodes.no_groups_yet')}</p>
            <button
              type="button"
              class="controlled-nodes-action-btn"
              data-testid={`controlled-node-group-open-tab-${machine.serverId}`}
              onClick={() => {
                onClose();
                onOpenGroupsTab();
              }}
            >
              {t('controlled_nodes.manage_groups_open_tab')}
            </button>
          </div>
        ) : (
          <div class="controlled-nodes-group-list">
            {visibleEntries.map((entry) => {
              const checked = optimisticByTeamId[entry.id] ?? machineIsInGroup(machine, entry.id);
              const busy = Boolean(busyByTeamId[entry.id]);
              const canToggle = !busy && (entry.canManage || checked);
              return (
                <label
                  key={entry.id}
                  class={`controlled-nodes-group-option${checked ? ' is-checked' : ''}${busy ? ' is-busy' : ''}${!canToggle && !busy ? ' is-readonly' : ''}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!canToggle}
                    data-testid={`controlled-node-group-checkbox-${machine.serverId}-${entry.id}`}
                    onChange={(e) => {
                      void onToggleGroup(entry.id, (e.target as HTMLInputElement).checked);
                    }}
                  />
                  <span class="controlled-nodes-group-option-name">{entry.name}</span>
                  {entry.role && (
                    <span class="controlled-nodes-group-option-role">
                      {t(`controlled_nodes.team_role_${entry.role}`)}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        )}

        {activeError && (
          <p class="controlled-nodes-error" role="alert">{activeError}</p>
        )}

        <div class="controlled-nodes-group-dialog-foot">
          <button type="button" class="ask-btn-clear" onClick={onClose}>
            {t('common.close')}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ControlledNodesPanel({
  isAdmin = false,
  onOpenRemoteDesktop,
  onOpenTerminal,
  onOpenRemoteDesktopWall,
  onConnectById,
  onScanQr,
  projectKey,
  initialNodeId,
  initialAction = REMOTE_DESKTOP_LOCAL_WEB_ACTION.MANAGE,
  initialTab,
  initialTabNonce,
  remoteDesktopManager,
  companionMachines,
  primaryAccountBadge,
  onRefreshCompanionMachines,
}: ControlledNodesPanelProps) {
  const { t, i18n } = useTranslation();
  const { machines: rawMachines, loaded, loading, error, refetch } = useMachines();
  const machines = useMemo<MachineListItem[]>(() => {
    if (!companionMachines || companionMachines.length === 0) return rawMachines;
    const seenServerIds = new Set<string>();
    const seenNodeIds = new Set<string>();
    const out: MachineListItem[] = rawMachines.map((m) => {
      seenServerIds.add(m.serverId);
      if (m.nodeId) seenNodeIds.add(m.nodeId);
      if (!primaryAccountBadge || m.accountBadge) return m;
      return { ...m, accountBadge: primaryAccountBadge };
    });
    for (const m of companionMachines) {
      if (seenServerIds.has(m.serverId)) continue;
      if (m.nodeId && seenNodeIds.has(m.nodeId)) continue;
      seenServerIds.add(m.serverId);
      if (m.nodeId) seenNodeIds.add(m.nodeId);
      out.push(m);
    }
    return out;
  }, [rawMachines, companionMachines, primaryAccountBadge]);
  const machineScopeArgs = useCallback((serverId: string): [{ accountUserId: string | null }] | [] => {
    const matched = machines.find((m) => m.serverId === serverId);
    const scope = resolveExplicitTargetAccountScope(
      matched?.accountUserId,
      Boolean(companionMachines && companionMachines.length > 0),
    );
    return scope ? [scope] : [];
  }, [machines, companionMachines]);
  const onRefreshCompanionMachinesRef = useRef(onRefreshCompanionMachines);
  onRefreshCompanionMachinesRef.current = onRefreshCompanionMachines;
  const [savedRemoteDevices, setSavedRemoteDevices] = useState<SavedRemoteDesktopDevice[]>([]);
  const savedRemoteDesktopApi = useMemo(() => createRemoteDesktopAccessApi(), []);

  const [artifacts, setArtifacts] = useState<ControlledNodeArtifactMetadata[]>([]);
  const [downloadTargets, setDownloadTargets] = useState<ControlledNodeArtifactSelection[]>([]);
  const [targetGroupReady, setTargetGroupReady] = useState(true);
  const [enablingTargetGroupRollout, setEnablingTargetGroupRollout] = useState(false);
  const [targetGroupEnableError, setTargetGroupEnableError] = useState<string | null>(null);
  const [availLoading, setAvailLoading] = useState(true);
  const [availError, setAvailError] = useState<string | null>(null);

  const [downloadingKeys, setDownloadingKeys] = useState<Partial<Record<string, boolean>>>({});
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [linuxX64WithRemoteDesktop, setLinuxX64WithRemoteDesktop] = useState(false);
  // Three things that were stacked on one scrolling page: the machines you can
  // reach, the groups you share them through, and how to add a new one. Three
  // separate tasks, so three tabs.
  const [tab, setTab] = useState<ControlledNodesInitialTab>(() => initialTab ?? 'machines');
  const [presenceNow, setPresenceNow] = useState(() => Date.now());
  const presenceDateFormatter = useMemo(() => {
    const options: Intl.DateTimeFormatOptions = { dateStyle: 'short', timeStyle: 'short' };
    try {
      return new Intl.DateTimeFormat(i18n.language, options);
    } catch {
      return new Intl.DateTimeFormat(undefined, options);
    }
  }, [i18n.language]);
  useEffect(() => {
    if (tab !== 'machines') return;
    const updateWhenVisible = () => {
      if (document.visibilityState === 'visible') setPresenceNow(Date.now());
    };
    updateWhenVisible();
    const timer = window.setInterval(updateWhenVisible, PRESENCE_DURATION_REFRESH_MS);
    document.addEventListener('visibilitychange', updateWhenVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', updateWhenVisible);
    };
  }, [tab]);
  const initialTabSyncRef = useRef<{ tab: ControlledNodesInitialTab | undefined; nonce: number | undefined }>({
    tab: initialTab,
    nonce: initialTabNonce,
  });
  useEffect(() => {
    const prev = initialTabSyncRef.current;
    if (prev.tab === initialTab && prev.nonce === initialTabNonce) return;
    initialTabSyncRef.current = { tab: initialTab, nonce: initialTabNonce };
    setTab(initialTab ?? 'machines');
  }, [initialTab, initialTabNonce]);
  // Which slice of the machine list is on screen. Machines shared with you
  // individually and machines reached through a team are different things, so
  // they are not poured into one list you then have to read apart.
  const [rememberedMachineGroup, setMachineGroup] = useRememberedMachineGroup();

  const [ticketExpiryByKey, setTicketExpiryByKey] = useState<Partial<Record<string, number>>>({});
  const [linkingKeys, setLinkingKeys] = useState<Partial<Record<string, boolean>>>({});
  const [copiedKeys, setCopiedKeys] = useState<Partial<Record<string, boolean>>>({});
  const [revokingLinkKeys, setRevokingLinkKeys] = useState<Partial<Record<string, boolean>>>({});
  const [revokedLinkKeys, setRevokedLinkKeys] = useState<Partial<Record<string, boolean>>>({});
  const [commandKeys, setCommandKeys] = useState<Partial<Record<string, boolean>>>({});
  const [copiedCommandKeys, setCopiedCommandKeys] = useState<Partial<Record<string, boolean>>>({});
  const [linkExpiryByKey, setLinkExpiryByKey] = useState<Partial<Record<string, number>>>({});
  const [copiedNodeServerId, setCopiedNodeServerId] = useState<string | null>(null);
  const [copiedLinkServerId, setCopiedLinkServerId] = useState<string | null>(null);
  const copiedLinkTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const copiedCommandTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const copiedNodeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revokedLinkTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => () => {
    if (copiedNodeTimerRef.current) clearTimeout(copiedNodeTimerRef.current);
    if (copiedLinkTimerRef.current) clearTimeout(copiedLinkTimerRef.current);
  }, []);

  const [actionError, setActionError] = useState<string | null>(null);
  const [presenceRefreshFailed, setPresenceRefreshFailed] = useState(error != null);
  const [manualPresenceRefresh, setManualPresenceRefresh] = useState(false);
  const [busyServerId, setBusyServerId] = useState<string | null>(null);
  const [configuringTracking, setConfiguringTracking] = useState<ConfiguringTrackingMap>({});
  const configuringRequestSeqRef = useRef(0);
  // The typed secret lives here only until the request returns, then is cleared.
  const [autoUnlockServerId, setAutoUnlockServerId] = useState<string | null>(null);
  const [autoUnlockValue, setAutoUnlockValue] = useState('');
  const [editingServerId, setEditingServerId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [editingRemarkServerId, setEditingRemarkServerId] = useState<string | null>(null);
  const [remarkValue, setRemarkValue] = useState('');
  const [remarkError, setRemarkError] = useState<string | null>(null);
  const [sharingMachine, setSharingMachine] = useState<MachineListItem | null>(null);
  const [sharingMachineSection, setSharingMachineSection] = useState<'account' | 'remote-desktop'>('account');
  const [groupPickerServerId, setGroupPickerServerId] = useState<string | null>(null);
  const pendingMachineGroupOpsRef = useRef<Set<string>>(new Set());
  const [busyMachineGroupKeys, setBusyMachineGroupKeys] = useState<Record<string, boolean>>({});
  const [optimisticMachineGroupByKey, setOptimisticMachineGroupByKey] = useState<Record<string, boolean>>({});
  const optimisticMachineGroupRef = useRef<Record<string, boolean>>({});
  optimisticMachineGroupRef.current = optimisticMachineGroupByKey;
  const [groupErrorByServerId, setGroupErrorByServerId] = useState<Record<string, string | null>>({});

  useEffect(() => {
    setOptimisticMachineGroupByKey((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, boolean> = { ...prev };
      for (const opKey of keys) {
        if (pendingMachineGroupOpsRef.current.has(opKey)) continue;
        const sep = opKey.indexOf('\u0000');
        if (sep <= 0) {
          delete next[opKey];
          changed = true;
          continue;
        }
        const serverId = opKey.slice(0, sep);
        const teamId = opKey.slice(sep + 1);
        const matched = machines.find((item) => item.serverId === serverId);
        if (!matched || machineIsInGroup(matched, teamId) === prev[opKey]) {
          delete next[opKey];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [machines, busyMachineGroupKeys]);
  const [manualInstallDialogMachine, setManualInstallDialogMachine] = useState<MachineListItem | null>(null);
  const [mobileActions, setMobileActions] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= CONTROLLED_NODES_MOBILE_ACTIONS_MAX_WIDTH,
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [onlineOnly, setOnlineOnly] = useState(false);
  const [expandedServerId, setExpandedServerId] = useState<string | null>(null);
  const [upgradeStatusByServerId, setUpgradeStatusByServerId] = useState<Record<string, Awaited<ReturnType<typeof getMachineUpgradeStatus>>>>({});
  const [upgradeResultByServerId, setUpgradeResultByServerId] = useState<Record<string, string | undefined>>({});
  const [upgradeBusyServerId, setUpgradeBusyServerId] = useState<string | null>(null);
  const [workerRefreshByServerId, setWorkerRefreshByServerId] = useState<Record<string, NonNullable<MachineListItem['workerRefresh']>>>({});
  const upgradeBusyRef = useRef<string | null>(null);
  const [connectionSummaries, setConnectionSummaries] = useState<readonly RemoteDesktopConnectionSummary[]>([]);
  const [manageableGroups, setManageableGroups] = useState<TeamSummary[]>([]);
  const [selectedInstallTeamId, setSelectedInstallTeamId] = useState('');
  const effectiveInstallTeamId = targetGroupReady ? selectedInstallTeamId : '';
  const [remoteLinks, setRemoteLinks] = useState<ControlledNodeRemoteLinkMetadata[]>([]);
  const [revokingStaleTicketId, setRevokingStaleTicketId] = useState<string | null>(null);

  useEffect(() => {
    if (tab !== 'install') return;
    let active = true;
    void listMintableDesks().then((groups) => {
      if (!active) return;
      setManageableGroups(groups);
      setSelectedInstallTeamId((current) => (
        current && groups.some((g) => g.id === current) ? current : ''
      ));
    }).catch(() => {
      if (!active) return;
      setManageableGroups([]);
      setSelectedInstallTeamId('');
    });
    void listControlledNodeRemoteInstallLinks().then((links) => {
      if (!active) return;
      setRemoteLinks(links);
    }).catch(() => {
      if (!active) return;
      setRemoteLinks([]);
    });
    return () => { active = false; };
  }, [tab]);

  useEffect(() => {
    const onWorkerRefresh = (event: Event): void => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (!detail || typeof detail.serverId !== 'string' || typeof detail.attemptId !== 'string'
        || typeof detail.phase !== 'string' || typeof detail.recordedAt !== 'number') return;
      if (!['started', 'deferred', 'succeeded', 'failed'].includes(detail.phase)) return;
      // Ignore refresh statuses emitted by an external relay socket or another account
      // so colliding serverIds cannot overwrite primary controlled-node rows.
      if (typeof detail.externalRelayOrigin === 'string' && detail.externalRelayOrigin.trim()) return;
      const currentAccountUserId = getCurrentAuthUserId();
      if (detail.accountUserId !== undefined) {
        const incomingAccount = typeof detail.accountUserId === 'string' && detail.accountUserId.trim()
          ? detail.accountUserId.trim()
          : null;
        if (currentAccountUserId && incomingAccount !== currentAccountUserId) return;
      }
      const serverId = detail.serverId;
      const attemptId = detail.attemptId;
      const recordedAt = detail.recordedAt;
      setWorkerRefreshByServerId((previous) => {
        const incoming: NonNullable<MachineListItem['workerRefresh']> = {
          attemptId,
          phase: detail.phase as NonNullable<MachineListItem['workerRefresh']>['phase'],
          ...(typeof detail.installedVersion === 'string' ? { installedVersion: detail.installedVersion } : {}),
          ...(typeof detail.targetVersion === 'string' ? { targetVersion: detail.targetVersion } : {}),
          ...(typeof detail.artifactSha256 === 'string' ? { artifactSha256: detail.artifactSha256 } : {}),
          ...(typeof detail.reason === 'string' ? { reason: detail.reason } : {}),
          recordedAt,
        };
        return {
          ...previous,
          [serverId]: resolveControlledNodeWorkerRefresh(incoming, previous[serverId]) ?? incoming,
        };
      });
    };
    window.addEventListener('controlled-node-worker-refresh-status', onWorkerRefresh);
    return () => window.removeEventListener('controlled-node-worker-refresh-status', onWorkerRefresh);
  }, []);

  useEffect(() => {
    if (!remoteDesktopManager) return undefined;
    return remoteDesktopManager.subscribe(setConnectionSummaries);
  }, [remoteDesktopManager]);

  useEffect(() => {
    if (machines.length === 0) return undefined;
    let active = true;
    const requests = machines.map(async (machine) => {
      try {
        return [
          machine.serverId,
          await getMachineUpgradeStatus(machine.serverId, ...machineScopeArgs(machine.serverId)),
        ] as const;
      } catch {
        return null;
      }
    });
    void Promise.all(requests).then((results) => {
      if (!active) return;
      const valid = results.filter((result): result is NonNullable<typeof result> => result !== null);
      if (valid.length === 0) return;
      setUpgradeStatusByServerId((current) => {
        const next = { ...current };
        for (const [id, status] of valid) next[id] = status;
        return next;
      });
    });
    return () => { active = false; };
  }, [machines]);


  const refreshSavedRemoteDevices = useCallback(() => (
    savedRemoteDesktopApi.listSavedDevices()
      .then((devices) => { setSavedRemoteDevices(devices); })
      .catch(() => { setSavedRemoteDevices([]); })
  ), [savedRemoteDesktopApi]);

  useEffect(() => {
    let active = true;
    void savedRemoteDesktopApi.listSavedDevices().then((devices) => {
      if (active) setSavedRemoteDevices(devices);
    }).catch(() => { if (active) setSavedRemoteDevices([]); });
    return () => { active = false; };
  }, [savedRemoteDesktopApi]);

  const [renamingSavedDeviceId, setRenamingSavedDeviceId] = useState<string | null>(null);
  const [renamingSavedDeviceName, setRenamingSavedDeviceName] = useState('');
  const [renamingSavedDeviceBusy, setRenamingSavedDeviceBusy] = useState(false);

  const handleSaveSavedDeviceRename = async (device: SavedRemoteDesktopDevice) => {
    if (typeof savedRemoteDesktopApi.renameSavedDevice !== 'function') return;
    const normalized = normalizeRemoteDesktopSavedDeviceCustomName(renamingSavedDeviceName);
    if (!normalized.ok) {
      setActionError(t('remote_desktop.guest.bookmark_invalid_name', {
        max: REMOTE_DESKTOP_ACCESS_LIMITS.SAVED_DEVICE_CUSTOM_NAME_MAX_CHARS,
      }));
      return;
    }
    setRenamingSavedDeviceBusy(true);
    try {
      const updated = await savedRemoteDesktopApi.renameSavedDevice(device.id, normalized.value);
      setSavedRemoteDevices((items) => items.map((item) => (item.id === updated.id ? updated : item)));
      setRenamingSavedDeviceId(null);
      setRenamingSavedDeviceName('');
    } catch {
      setActionError(t('remote_desktop.guest.rename_error'));
    } finally {
      setRenamingSavedDeviceBusy(false);
    }
  };

  const [localGuestConnect, setLocalGuestConnect] = useState<{ publicNodeId?: string } | null>(null);
  const openSavedRemoteDevice = (device: SavedRemoteDesktopDevice) => {
    if (onConnectById) {
      onConnectById(device.publicNodeId);
      return;
    }
    setLocalGuestConnect({ publicNodeId: device.publicNodeId });
  };
  const [mobileActionMenuServerId, setMobileActionMenuServerId] = useState<string | null>(null);
  const [actionMenuPlacement, setActionMenuPlacement] = useState<{ upward: boolean; maxHeight: number }>({
    upward: false,
    maxHeight: 340,
  });
  const panelRef = useRef<HTMLDivElement | null>(null);
  const mobileActionMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileActionMenuPanelRef = useRef<HTMLDivElement | null>(null);
  const presenceMountedRef = useRef(true);
  const consumedInitialActionRef = useRef(false);

  useEffect(() => {
    if (consumedInitialActionRef.current || !loaded || !initialNodeId) return;
    consumedInitialActionRef.current = true;
    // Explicit tab selections (e.g. Enterprise Console requesting 'install') take precedence
    // over the legacy page-load node deep-link tab switch.
    if (initialTab !== undefined || (initialTabNonce ?? 0) > 0) return;
    setTab('machines');
    if (initialAction !== REMOTE_DESKTOP_LOCAL_WEB_ACTION.SHARE) return;
    const machine = machines.find((candidate) => candidate.nodeId === initialNodeId);
    if (machine && machineAccessRole(machine) === 'owner') setSharingMachine(machine);
  }, [initialAction, initialNodeId, initialTab, initialTabNonce, loaded, machines]);

  const visibleTargets = downloadTargets;
  const visibleOses = useMemo(
    () => [...new Set(visibleTargets.map((d) => d.os))],
    [visibleTargets],
  );

  const availabilitySeqRef = useRef(0);

  const refreshAvailability = useCallback(() => {
    const authEpoch = getAuthIdentityEpoch();
    const seq = ++availabilitySeqRef.current;
    setAvailLoading(true);
    setAvailError(null);
    listAvailableExecutables()
      .then((res) => {
        if (seq !== availabilitySeqRef.current || getAuthIdentityEpoch() !== authEpoch) return;
        setArtifacts(res.artifacts);
        setDownloadTargets(selectPreferredControlledNodeDownloadTargets(res));
        const ready = res.targetGroupReady !== false;
        setTargetGroupReady(ready);
        if (ready) setTargetGroupEnableError(null);
      })
      .catch(() => {
        if (seq !== availabilitySeqRef.current || getAuthIdentityEpoch() !== authEpoch) return;
        setAvailError(t('controlled_nodes.availability_error'));
      })
      .finally(() => {
        if (seq === availabilitySeqRef.current) setAvailLoading(false);
      });
  }, [t]);

  const handleEnableTargetGroupRollout = useCallback(async () => {
    if (!isAdmin || enablingTargetGroupRollout) return;
    const authEpoch = getAuthIdentityEpoch();
    setEnablingTargetGroupRollout(true);
    setTargetGroupEnableError(null);
    try {
      const outcome = await runSerializedRolloutMutation(
        () => updateControlledNodeTargetGroupRollout({ ready: true }),
        authEpoch,
      );
      if (outcome.status !== 'completed') return;
      const result = outcome.value;
      if (!result.effectiveReady) {
        setTargetGroupEnableError(t('controlled_nodes.auto_group_rollout_env_blocked'));
      }
      notifyControlledNodeTargetGroupRolloutChanged(
        {
          targetGroupRedeemReady: result.targetGroupRedeemReady,
          effectiveReady: result.effectiveReady,
          updatedAt: result.updatedAt,
          activeGroupedTickets: result.activeGroupedTickets,
        },
        authEpoch,
      );
    } catch {
      if (getAuthIdentityEpoch() === authEpoch) {
        setTargetGroupEnableError(t('controlled_nodes.auto_group_enable_error'));
      }
    } finally {
      setEnablingTargetGroupRollout(false);
    }
  }, [enablingTargetGroupRollout, isAdmin, t]);

  useEffect(() => { refreshAvailability(); }, [refreshAvailability]);

  useEffect(() => subscribeAuthIdentityChange(() => {
    availabilitySeqRef.current += 1;
    setTargetGroupEnableError(null);
    setArtifacts([]);
    setDownloadTargets([]);
    refreshAvailability();
  }), [refreshAvailability]);

  useEffect(() => subscribeControlledNodeTargetGroupRolloutChanged((status) => {
    setTargetGroupReady(status.effectiveReady);
    if (status.effectiveReady) setTargetGroupEnableError(null);
    refreshAvailability();
  }), [refreshAvailability]);


  useEffect(() => {
    const updateMobileActions = (): void => {
      const nextMobileActions = window.innerWidth <= CONTROLLED_NODES_MOBILE_ACTIONS_MAX_WIDTH;
      setMobileActions(nextMobileActions);
    };
    window.addEventListener('resize', updateMobileActions);
    return () => window.removeEventListener('resize', updateMobileActions);
  }, []);

  const computeActionMenuPlacement = useCallback((
    trigger: HTMLButtonElement,
    menuPanel?: HTMLDivElement | null,
  ): { upward: boolean; maxHeight: number } => {
    const viewportHeight = typeof window !== 'undefined'
      ? (window.visualViewport?.height ?? window.innerHeight)
      : 768;
    let visibleTop = 0;
    let visibleBottom = viewportHeight;
    let ancestor: HTMLElement | null = trigger.parentElement;
    while (ancestor && ancestor !== document.documentElement) {
      const overflowY = typeof window !== 'undefined' ? window.getComputedStyle(ancestor).overflowY : '';
      const isScrollBoundary = overflowY === 'auto'
        || overflowY === 'scroll'
        || overflowY === 'hidden'
        || overflowY === 'clip'
        || ancestor.classList.contains('controlled-nodes-panel')
        || ancestor.classList.contains('floating-panel-content');
      if (isScrollBoundary) {
        const bounds = ancestor.getBoundingClientRect();
        if (bounds.height > 0) {
          visibleTop = Math.max(visibleTop, bounds.top);
          visibleBottom = Math.min(visibleBottom, bounds.bottom);
        }
      }
      ancestor = ancestor.parentElement;
    }
    const triggerRect = trigger.getBoundingClientRect();
    const anchorEl = trigger.closest('.controlled-nodes-machine-actions') as HTMLElement | null;
    const anchorRect = anchorEl?.getBoundingClientRect();
    const referenceBottom = anchorRect && anchorRect.height > 0
      ? Math.max(triggerRect.bottom, anchorRect.bottom)
      : triggerRect.bottom;
    const referenceTop = anchorRect && anchorRect.height > 0
      ? Math.min(triggerRect.top, anchorRect.top)
      : triggerRect.top;
    const spaceBelow = Math.max(0, visibleBottom - referenceBottom - 10);
    const spaceAbove = Math.max(0, referenceTop - visibleTop - 10);
    const neededHeight = menuPanel && menuPanel.scrollHeight > 0 ? menuPanel.scrollHeight : 280;
    const upward = spaceBelow < neededHeight && spaceAbove > spaceBelow;
    const available = upward ? spaceAbove : spaceBelow;
    return {
      upward,
      maxHeight: Math.max(96, Math.floor(available)),
    };
  }, []);

  const closeMobileActionMenu = useCallback((restoreFocus = false): void => {
    setMobileActionMenuServerId(null);
    setActionMenuPlacement({ upward: false, maxHeight: 340 });
    setAutoUnlockServerId(null);
    setAutoUnlockValue('');
    if (restoreFocus) mobileActionMenuTriggerRef.current?.focus();
  }, []);

  const toggleActionMenu = useCallback((serverId: string, trigger: HTMLButtonElement): void => {
    setMobileActionMenuServerId((current) => {
      if (current === serverId) {
        setActionMenuPlacement({ upward: false, maxHeight: 340 });
        setAutoUnlockServerId(null);
        setAutoUnlockValue('');
        return null;
      }
      setActionMenuPlacement(computeActionMenuPlacement(trigger));
      setAutoUnlockServerId(null);
      setAutoUnlockValue('');
      return serverId;
    });
  }, [computeActionMenuPlacement]);

  useLayoutEffect(() => {
    if (!mobileActionMenuServerId) return undefined;
    const updatePlacement = (): void => {
      const trigger = mobileActionMenuTriggerRef.current;
      if (!trigger) return;
      const next = computeActionMenuPlacement(trigger, mobileActionMenuPanelRef.current);
      setActionMenuPlacement((prev) => (
        prev.upward === next.upward && prev.maxHeight === next.maxHeight ? prev : next
      ));
    };
    updatePlacement();
    const panelEl = panelRef.current;
    panelEl?.addEventListener('scroll', updatePlacement, { passive: true });
    window.addEventListener('resize', updatePlacement);
    return () => {
      panelEl?.removeEventListener('scroll', updatePlacement);
      window.removeEventListener('resize', updatePlacement);
    };
  }, [autoUnlockServerId, computeActionMenuPlacement, mobileActionMenuServerId, mobileActions]);

  useEffect(() => {
    if (!mobileActionMenuServerId) return undefined;
    const closeOnOutsidePointer = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target
        && !mobileActionMenuPanelRef.current?.contains(target)
        && !mobileActionMenuTriggerRef.current?.contains(target)) {
        closeMobileActionMenu();
      }
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      closeMobileActionMenu(true);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer, true);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer, true);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [closeMobileActionMenu, mobileActionMenuServerId]);

  useEffect(() => {
    presenceMountedRef.current = true;
    return () => { presenceMountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (error) setPresenceRefreshFailed(true);
  }, [error]);

  const retirePrimaryGroupOverrides = useCallback((
    primaryRows: MachineListItem[] | null | undefined,
    candidateKeys: ReadonlySet<string>,
  ): void => {
    if (!Array.isArray(primaryRows) || candidateKeys.size === 0) return;
    const primaryServerIds = new Set(primaryRows.map((item) => item.serverId));
    setOptimisticMachineGroupByKey((prev) => {
      let changed = false;
      const next: Record<string, boolean> = { ...prev };
      for (const opKey of candidateKeys) {
        if (!(opKey in next) || pendingMachineGroupOpsRef.current.has(opKey)) continue;
        const sep = opKey.indexOf('\u0000');
        const serverId = sep > 0 ? opKey.slice(0, sep) : '';
        if (serverId && primaryServerIds.has(serverId)) {
          delete next[opKey];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const refreshPresence = useCallback(async (): Promise<MachineListItem[] | null> => {
    const settledCandidates = new Set(
      Object.keys(optimisticMachineGroupRef.current).filter((k) => !pendingMachineGroupOpsRef.current.has(k)),
    );
    try {
      const [primaryRows] = await Promise.all([
        refetch(),
        Promise.resolve(onRefreshCompanionMachinesRef.current?.()).catch(() => undefined),
      ]);
      retirePrimaryGroupOverrides(primaryRows, settledCandidates);
      if (presenceMountedRef.current) setPresenceRefreshFailed(false);
      return primaryRows ?? null;
    } catch {
      // Keep the last known machine list visible and contain the rejection at
      // this boundary. A failed refresh must never become an operation error
      // or an unhandled rejection interpreted as a failed app update.
      if (presenceMountedRef.current) setPresenceRefreshFailed(true);
      return null;
    }
  }, [refetch, retirePrimaryGroupOverrides]);

  useEffect(() => {
    const refreshQuietly = (): void => {
      void refreshPresence();
    };
    const refreshWhenVisible = (): void => {
      if (document.visibilityState === 'visible') refreshQuietly();
    };
    refreshQuietly();
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      refreshQuietly();
    }, CONTROLLED_NODE_PRESENCE_REFRESH_MS);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [refreshPresence]);

  useEffect(() => {
    setConfiguringTracking((prev) => reconcileConfiguringTracking(prev, machines));
  }, [machines]);

  const hasConfiguringMachine = machines.some((machine) =>
    shouldPollConfiguringMachine(machine, configuringTracking[machine.serverId]),
  );

  useEffect(() => {
    const now = Date.now();
    const nextDeadline = nextConfiguringTrackingDeadlineMs(configuringTracking, now);
    if (nextDeadline === null) {
      setConfiguringTracking((prev) => reconcileConfiguringTracking(prev, machines, now));
      return;
    }
    const timer = window.setTimeout(() => {
      setConfiguringTracking((prev) => reconcileConfiguringTracking(prev, machines, Date.now()));
    }, Math.max(50, nextDeadline - now));
    return () => window.clearTimeout(timer);
  }, [configuringTracking, machines]);

  useEffect(() => {
    if (!hasConfiguringMachine) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshPresence();
      }
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [hasConfiguringMachine, refreshPresence]);

  const refreshPresenceManually = useCallback(async (): Promise<void> => {
    if (manualPresenceRefresh) return;
    setManualPresenceRefresh(true);
    try {
      await refreshPresence();
    } finally {
      setManualPresenceRefresh(false);
    }
  }, [manualPresenceRefresh, refreshPresence]);

  const extractActionErrorMessage = useCallback((error: unknown, fallbackKey: string): string => (
    error instanceof Error && error.message.trim() ? error.message.trim() : t(fallbackKey)
  ), [t]);

  const isOwnerForServer = useCallback((serverId: string): boolean => {
    const target = machines.find((item) => item.serverId === serverId);
    return !target || machineAccessRole(target) === 'owner';
  }, [machines]);

  const retryMachineUpgrade = useCallback(async (serverId: string) => {
    if (!isOwnerForServer(serverId)) {
      setActionError(t('controlled_nodes.upgrade_permission_required'));
      return;
    }
    if (upgradeBusyRef.current === serverId) return;
    upgradeBusyRef.current = serverId;
    setUpgradeBusyServerId(serverId);
    try {
      const result = await requestMachineUpgrade(serverId, ...machineScopeArgs(serverId));
      setUpgradeResultByServerId((current) => ({ ...current, [serverId]: result.reason ?? result.deliveryStatus }));
      setUpgradeStatusByServerId((current) => ({
        ...current,
        [serverId]: {
          currentVersion: result.currentVersion ?? null,
          latestVersion: result.latestVersion ?? null,
          ...(result.upgrade ? { upgrade: result.upgrade } : {}),
        },
      }));
      await refreshPresence();
    } catch (error) {
      setActionError(extractActionErrorMessage(error, 'controlled_nodes.upgrade_failed'));
    } finally {
      upgradeBusyRef.current = null;
      setUpgradeBusyServerId(null);
    }
  }, [extractActionErrorMessage, isOwnerForServer, machineScopeArgs, refreshPresence, t]);

  const onDownload = async (
    target: ControlledNodeArtifactSelection,
    explicitWithRemoteDesktop?: boolean,
  ) => {
    const withRemoteDesktop = isLinuxX64Target(target)
      && (explicitWithRemoteDesktop ?? linuxX64WithRemoteDesktop);
    const key = artifactEditionKey(target, withRemoteDesktop);
    if (downloadingKeys[key]) return;
    setDownloadError(null);
    setEditionFlag(setDownloadingKeys, key, true);
    let desktopWindow: Window | null = null;
    if (!isNative()) {
      try {
        desktopWindow = beginControlledNodeDesktopDownload();
      } catch (err) {
        setDownloadError(t(controlledNodeDownloadErrorKey(err)));
        setEditionFlag(setDownloadingKeys, key, false);
        return;
      }
    }
    try {
      const downloadOpts = {
        desktopWindow,
        ...(effectiveInstallTeamId ? { teamId: effectiveInstallTeamId } : {}),
        ...(withRemoteDesktop ? { withRemoteDesktop: true } : {}),
      };
      const ticket = await downloadControlledNodeExecutable(target, '', downloadOpts);
      const expiresAt = ticket.expiresAt;
      if (expiresAt !== null) {
        setTicketExpiryByKey((prev) => ({ ...prev, [key]: expiresAt }));
      }
    } catch (err) {
      setDownloadError(t(controlledNodeDownloadErrorKey(err)));
    } finally {
      setEditionFlag(setDownloadingKeys, key, false);
    }
  };

  // Clearing the "Copied" flash on unmount keeps the timer from calling
  // setState against a torn-down component when the panel closes quickly.
  useEffect(() => () => {
    for (const timer of copiedLinkTimersRef.current.values()) clearTimeout(timer);
    copiedLinkTimersRef.current.clear();
    for (const timer of copiedCommandTimersRef.current.values()) clearTimeout(timer);
    copiedCommandTimersRef.current.clear();
    for (const timer of revokedLinkTimersRef.current.values()) clearTimeout(timer);
    revokedLinkTimersRef.current.clear();
  }, []);

  /**
   * Mint a long-lived link and copy it, without navigating anywhere.
   *
   * This is the whole point of the remote-install mode: the operator is not at
   * the target machine, so the useful artifact is a string they can paste into
   * a chat and open over there. Downloading here and transferring the binary
   * would need the very remote tool they are trying to install.
   */
  /**
   * Copy the one-line install command.
   *
   * For a machine that has a terminal but no convenient browser: a headless
   * Linux box, or a Windows host reached over RDP where pasting a line into a
   * shell beats driving a browser. The command carries a short code rather than
   * the download ticket, so it can be read off a screen or dictated.
   */
  const onCopyInstallCommand = async (
    target: ControlledNodeArtifactSelection,
    explicitWithRemoteDesktop?: boolean,
  ) => {
    const withRemoteDesktop = isLinuxX64Target(target)
      && (explicitWithRemoteDesktop ?? linuxX64WithRemoteDesktop);
    const key = artifactEditionKey(target, withRemoteDesktop);
    if (commandKeys[key]) return;
    setDownloadError(null);
    setEditionFlag(setCommandKeys, key, true);
    try {
      // The clipboard is engaged BEFORE the mint is awaited. iOS only lets a
      // page write to the clipboard while the tap still counts, and awaiting
      // the network spends that -- which is why this button worked on Android
      // and told iPhone users to check permissions they never lacked.
      const pending = (withRemoteDesktop
        ? createControlledNodeInstallCommand(target, undefined, effectiveInstallTeamId || undefined, { withRemoteDesktop: true })
        : effectiveInstallTeamId
          ? createControlledNodeInstallCommand(target, undefined, effectiveInstallTeamId)
          : createControlledNodeInstallCommand(target)
      ).then((minted) => minted.command);
      const copied = new Promise<boolean>((resolve) => {
        copyToClipboardWhenReady(pending, () => resolve(true), () => resolve(false));
      });
      // Awaited first so that a mint failure is reported as a mint failure.
      await pending;
      if (!await copied) {
        setDownloadError(t('controlled_nodes.copy_install_command_clipboard_error'));
        return;
      }
      scheduleEditionFlash(setCopiedCommandKeys, copiedCommandTimersRef.current, key);
    } catch (err) {
      const errorKey = controlledNodeDownloadErrorKey(err);
      setDownloadError(t(errorKey === 'controlled_nodes.download_error'
        ? 'controlled_nodes.copy_install_command_error'
        : errorKey));
    } finally {
      setEditionFlag(setCommandKeys, key, false);
    }
  };

  const onCopyInstallLink = async (
    target: ControlledNodeArtifactSelection,
    explicitWithRemoteDesktop?: boolean,
  ) => {
    const withRemoteDesktop = isLinuxX64Target(target)
      && (explicitWithRemoteDesktop ?? linuxX64WithRemoteDesktop);
    const key = artifactEditionKey(target, withRemoteDesktop);
    if (linkingKeys[key]) return;
    setDownloadError(null);
    setEditionFlag(setLinkingKeys, key, true);
    try {
      // Same as the command button above: engage the clipboard inside the tap.
      const minting = withRemoteDesktop
        ? createControlledNodeRemoteInstallLink(target, undefined, effectiveInstallTeamId || undefined, { withRemoteDesktop: true })
        : effectiveInstallTeamId
          ? createControlledNodeRemoteInstallLink(target, undefined, effectiveInstallTeamId)
          : createControlledNodeRemoteInstallLink(target);
      const copyResult = new Promise<boolean>((resolve) => {
        copyToClipboardWhenReady(minting.then((minted) => minted.url), () => resolve(true), () => resolve(false));
      });
      // Awaited first so that a mint failure is reported as a mint failure.
      const link = await minting;
      const copied = await copyResult;
      if (!copied) {
        setDownloadError(t('controlled_nodes.copy_install_link_clipboard_error'));
        return;
      }
      // Do not retain or render the bearer URL. Stable links have no expiry;
      // clear any legacy finite-expiry label that this row previously showed.
      setLinkExpiryByKey((prev) => {
        const next = { ...prev };
        if (link.expiresAt === null) delete next[key];
        else next[key] = link.expiresAt;
        return next;
      });
      clearEditionFlash(setRevokedLinkKeys, revokedLinkTimersRef.current, key);
      scheduleEditionFlash(setCopiedKeys, copiedLinkTimersRef.current, key);
      void listControlledNodeRemoteInstallLinks().then(setRemoteLinks).catch(() => {});
    } catch (err) {
      const errorKey = controlledNodeDownloadErrorKey(err);
      setDownloadError(t(errorKey === 'controlled_nodes.download_error'
        ? 'controlled_nodes.copy_install_link_error'
        : errorKey));
    } finally {
      setEditionFlag(setLinkingKeys, key, false);
    }
  };

  const onRevokeInstallLink = async (
    target: ControlledNodeArtifactSelection,
    explicitWithRemoteDesktop?: boolean,
  ) => {
    const withRemoteDesktop = isLinuxX64Target(target)
      && (explicitWithRemoteDesktop ?? linuxX64WithRemoteDesktop);
    const key = artifactEditionKey(target, withRemoteDesktop);
    if (revokingLinkKeys[key]) return;
    setEditionFlag(setRevokingLinkKeys, key, true);
    setDownloadError(null);
    try {
      const revoked = await (withRemoteDesktop
        ? revokeControlledNodeRemoteInstallLink(
          target, undefined, effectiveInstallTeamId || undefined, undefined, { withRemoteDesktop: true },
        )
        : effectiveInstallTeamId
          ? revokeControlledNodeRemoteInstallLink(target, undefined, effectiveInstallTeamId)
          : revokeControlledNodeRemoteInstallLink(target));
      // Revocation targets the durable binding, never a bearer held in Web
      // state. Clear only non-secret presentation state for this artifact.
      setLinkExpiryByKey((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      clearEditionFlash(setCopiedKeys, copiedLinkTimersRef.current, key);
      if (!revoked) {
        clearEditionFlash(setRevokedLinkKeys, revokedLinkTimersRef.current, key);
        setDownloadError(t('controlled_nodes.revoke_install_link_none'));
      } else {
        scheduleEditionFlash(setRevokedLinkKeys, revokedLinkTimersRef.current, key);
      }
      void listControlledNodeRemoteInstallLinks().then(setRemoteLinks).catch(() => {});
    } catch {
      setDownloadError(t('controlled_nodes.revoke_install_link_error'));
    } finally {
      setEditionFlag(setRevokingLinkKeys, key, false);
    }
  };

  const staleRemoteLinks = useMemo(
    () => remoteLinks.filter((link) => (
      link.teamStatus === CONTROLLED_NODE_REMOTE_LINK_TEAM_STATUS.DELETED
      || link.teamStatus === CONTROLLED_NODE_REMOTE_LINK_TEAM_STATUS.UNAUTHORIZED
    )),
    [remoteLinks],
  );

  const onRevokeStaleInstallLink = async (link: ControlledNodeRemoteLinkMetadata) => {
    if (revokingStaleTicketId) return;
    if (!isControlledNodeOs(link.os) || !isControlledNodeArtifactArch(link.arch)) return;
    setRevokingStaleTicketId(link.ticketId);
    setDownloadError(null);
    try {
      const abi = normalizeControlledNodeAbiProfile(link.abiProfile) ?? CONTROLLED_NODE_ABI_MODERN;
      const revoked = link.withRemoteDesktop
        ? await revokeControlledNodeRemoteInstallLink(
          { os: link.os, arch: link.arch, abiProfile: abi as ControlledNodeAbiProfile },
          link.hostServerId ?? undefined,
          undefined,
          link.ticketId,
          { withRemoteDesktop: true },
        )
        : await revokeControlledNodeRemoteInstallLink(
          { os: link.os, arch: link.arch, abiProfile: abi as ControlledNodeAbiProfile },
          link.hostServerId ?? undefined,
          undefined,
          link.ticketId,
        );
      if (!revoked) {
        setDownloadError(t('controlled_nodes.revoke_install_link_none'));
      } else {
        setRemoteLinks((prev) => prev.filter((item) => item.ticketId !== link.ticketId));
      }
      void listControlledNodeRemoteInstallLinks().then(setRemoteLinks).catch(() => {});
    } catch {
      setDownloadError(t('controlled_nodes.revoke_install_link_error'));
    } finally {
      setRevokingStaleTicketId(null);
    }
  };

  const onToggleExec = async (serverId: string, next: boolean) => {
    setActionError(null);
    setBusyServerId(serverId);
    try {
      await setMachineExecEnabled(serverId, next, ...machineScopeArgs(serverId));
    } catch {
      setActionError(t('controlled_nodes.error_generic'));
      setBusyServerId(null);
      return;
    }
    await refreshPresence();
    setBusyServerId(null);
  };

  const onInstallRemoteDesktopWorker = async (machine: MachineListItem) => {
    setActionError(null);
    if (machine.capabilities?.includes(REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY)) {
      setManualInstallDialogMachine(machine);
      return;
    }
    const requestId = (configuringRequestSeqRef.current += 1);
    setConfiguringTracking((prev) => beginConfiguringRequest(prev, machine, requestId));
    setBusyServerId(machine.serverId);
    try {
      await installMachineRemoteDesktopWorker(machine.serverId, ...machineScopeArgs(machine.serverId));
    } catch {
      setConfiguringTracking((prev) => failConfiguringRequest(prev, machine.serverId, requestId));
      setActionError(t('remote_desktop.install_failed'));
      if (machine.os === 'linux') {
        setManualInstallDialogMachine(machine);
      }
      setBusyServerId(null);
      return;
    }
    setConfiguringTracking((prev) => confirmConfiguringRequestAccepted(prev, machine.serverId, requestId));
    try {
      await refreshPresence();
    } finally {
      setBusyServerId(null);
    }
  };

  const onRefreshRemoteDesktopWorker = async (serverId: string) => {
    setActionError(null);
    setBusyServerId(serverId);
    try {
      await refreshMachineRemoteDesktopWorker(serverId, ...machineScopeArgs(serverId));
      await refreshPresence();
    } catch {
      setActionError(t('remote_desktop.worker_refresh_failed'));
    } finally {
      setBusyServerId(null);
    }
  };

  const onRetryUpgrade = async (serverId: string) => {
    if (!isOwnerForServer(serverId)) {
      setActionError(t('controlled_nodes.upgrade_permission_required'));
      return;
    }
    setActionError(null);
    setBusyServerId(serverId);
    try {
      await upgradeControlledMachine(serverId, ...machineScopeArgs(serverId));
      await refreshPresence();
    } catch (error) {
      setActionError(extractActionErrorMessage(error, 'controlled_nodes.upgrade_retry_failed'));
    } finally {
      setBusyServerId(null);
    }
  };

  /**
   * Ask the machine to put its permission dialog on screen.
   *
   * Presence is not refreshed afterwards on purpose: nothing has changed yet.
   * The dialog is now waiting for a person at that Mac, and the capability
   * this button is gated on flips only after they answer -- which the ordinary
   * presence poll will pick up.
   */
  const onRequestRemoteDesktopPermissions = async (serverId: string) => {
    setActionError(null);
    setBusyServerId(serverId);
    try {
      await requestMachineRemoteDesktopPermissions(serverId, ...machineScopeArgs(serverId));
    } catch {
      setActionError(t('remote_desktop.request_permission_failed'));
    } finally {
      setBusyServerId(null);
    }
  };

  const startAutoUnlock = (serverId: string) => {
    setActionError(null);
    setAutoUnlockServerId(serverId);
    setAutoUnlockValue('');
  };

  const cancelAutoUnlock = () => {
    setAutoUnlockServerId(null);
    setAutoUnlockValue('');
  };

  const submitAutoUnlock = async (serverId: string, secret: string | null) => {
    setActionError(null);
    setBusyServerId(serverId);
    try {
      await setMachineAutoUnlock(serverId, secret, ...machineScopeArgs(serverId));
    } catch {
      setActionError(t('controlled_nodes.error_generic'));
      setBusyServerId(null);
      return;
    } finally {
      // The typed secret never stays in component state after the request.
      setAutoUnlockValue('');
    }
    setAutoUnlockServerId(null);
    closeMobileActionMenu();
    await refreshPresence();
    setBusyServerId(null);
  };

  const startRename = (serverId: string, displayName: string) => {
    setActionError(null);
    setRemarkError(null);
    setEditingRemarkServerId(null);
    setEditingServerId(serverId);
    setRenameValue(displayName);
  };

  const cancelRename = () => {
    setEditingServerId(null);
    setRenameValue('');
  };

  const startEditRemark = (serverId: string, currentRemark?: string | null) => {
    setActionError(null);
    setRemarkError(null);
    setEditingServerId(null);
    setEditingRemarkServerId(serverId);
    setRemarkValue(currentRemark ?? '');
  };

  const cancelEditRemark = () => {
    setEditingRemarkServerId(null);
    setRemarkValue('');
    setRemarkError(null);
  };

  const onSaveRemark = async (serverId: string, rawOverride?: string | null) => {
    const normalized = normalizeServerRemarkInput(rawOverride !== undefined ? rawOverride : remarkValue);
    if (!normalized.ok) {
      setRemarkError(t('controlled_nodes.remark_invalid'));
      return;
    }
    setActionError(null);
    setRemarkError(null);
    setBusyServerId(serverId);
    try {
      await updateMachineRemark(serverId, normalized.remark, ...machineScopeArgs(serverId));
      cancelEditRemark();
    } catch {
      setActionError(t('controlled_nodes.error_generic'));
      setBusyServerId(null);
      return;
    }
    await refreshPresence();
    setBusyServerId(null);
  };

  const onRename = async (serverId: string) => {
    const displayName = normalizeMachineDisplayName(renameValue);
    if (!displayName) {
      setActionError(t('controlled_nodes.rename_invalid'));
      return;
    }
    setActionError(null);
    setBusyServerId(serverId);
    try {
      await renameMachine(serverId, displayName, ...machineScopeArgs(serverId));
      cancelRename();
    } catch {
      setActionError(t('controlled_nodes.error_generic'));
      setBusyServerId(null);
      return;
    }
    await refreshPresence();
    setBusyServerId(null);
  };

  const onRevoke = async (serverId: string) => {
    setActionError(null);
    setBusyServerId(serverId);
    try {
      await revokeMachine(serverId, ...machineScopeArgs(serverId));
    } catch {
      setActionError(t('controlled_nodes.error_generic'));
      setBusyServerId(null);
      return;
    }
    await refreshPresence();
    setBusyServerId(null);
  };

  // Two routes onto a machine, and they fail in different ways: the downloaded
  // executable needs elevation from the shell that launches it, the copied
  // command needs a terminal that is ALREADY elevated. Saying only "run with
  // the required privileges" leaves the most common Windows failure -- pasting
  // into an ordinary PowerShell window -- undescribed.
  const usageOsKeys: Array<{ os: ControlledNodeOs; commandKey: string; downloadKey: string }> = [
    { os: 'win', commandKey: 'controlled_nodes.usage_win_command', downloadKey: 'controlled_nodes.usage_win_run' },
    { os: 'mac', commandKey: 'controlled_nodes.usage_mac_command', downloadKey: 'controlled_nodes.usage_mac_run' },
    { os: 'linux', commandKey: 'controlled_nodes.usage_linux_command', downloadKey: 'controlled_nodes.usage_linux_run' },
  ];

  const machineTeams = machineGroupsOf(machines);
  const machineGroup = resolveMachineGroup(rememberedMachineGroup, machines);
  const visibleMachines = machinesInGroup(machines, machineGroup);
  const trimmedSearchQuery = searchQuery.trim();
  const scopedMachines = useMemo(() => {
    const filterPanelMachines = (list: readonly MachineListItem[], q: string): MachineListItem[] =>
      list.filter((machine) => matchesMachineQuery(machine, q, [
        machine.os,
        machine.daemonVersion,
        ...(machine.teamNames ?? []),
      ]));
    return searchMachinesAcrossGroups(
      machines,
      machineGroup,
      searchQuery,
      filterPanelMachines,
      t('controlled_nodes.group_direct'),
    );
  }, [machineGroup, machines, searchQuery, t]);
  const panelStatusCounts = useMemo(
    () => countScopedMachineStatuses(scopedMachines),
    [scopedMachines],
  );
  const filteredMachines = useMemo(
    () => (onlineOnly ? scopedMachines.filter((entry) => entry.machine.online) : scopedMachines),
    [onlineOnly, scopedMachines],
  );
  const hasActiveFilter = trimmedSearchQuery.length > 0 || onlineOnly;
  const serverUpgradeSnapshots = useMemo(() => {
    const out: Record<string, { status?: string | null; updatedAt?: number | null }> = {};
    for (const [id, entry] of Object.entries(upgradeStatusByServerId)) {
      if (entry?.upgrade) out[id] = entry.upgrade;
    }
    return out;
  }, [upgradeStatusByServerId]);
  useControlledNodeUpgradingExpiryTick(filteredMachines.map((entry) => entry.machine), {
    pushedWorkerRefreshByServerId: workerRefreshByServerId,
    serverUpgradeByServerId: serverUpgradeSnapshots,
  });

  const showEmptyCatalog = !availLoading && !availError && visibleTargets.length === 0;
  const onlineMachineCount = machines.filter((machine) => machine.online).length;
  const execEnabledMachineCount = machines.filter((machine) => machine.execEnabled).length;

  const renderControlPanel = (machine: MachineListItem) => {
    const upgrade = upgradeStatusByServerId[machine.serverId];
    const workerRefresh = resolveControlledNodeWorkerRefresh(machine.workerRefresh, workerRefreshByServerId[machine.serverId]);
    const connection = connectionSummaries.find((item) => item.serverId === machine.serverId);
    const status = upgrade?.upgrade?.status;
    const role = machineAccessRole(machine);
    const isOwner = role === 'owner';
    const actionable = role !== 'viewer' && machine.online;
    const canRetryUpgrade = isOwner && machine.online;
    return (
      <div class="controlled-nodes-control-panel" data-testid={`controlled-node-panel-${machine.serverId}`}>
        <div class="controlled-nodes-upgrade-summary">
          <span><strong>{t('server.daemon_current_version')}:</strong> {upgrade?.currentVersion ?? machine.daemonVersion ?? t('controlled_nodes.version_unknown')}</span>
          <span><strong>{t('server.daemon_latest_version')}:</strong> {upgrade?.latestVersion ?? t('controlled_nodes.version_unknown')}</span>
          <span data-testid={`controlled-node-worker-version-${machine.serverId}`}><strong>{t('controlled_nodes.worker_version')}:</strong> {workerRefresh?.installedVersion ?? t('controlled_nodes.version_unknown')}</span>
          {actionable && supportsControlledNodeWorkerRefresh(machine.capabilities) && (
            <button
              type="button"
              class="controlled-nodes-worker-refresh"
              disabled={busyServerId === machine.serverId}
              onClick={() => { void onRefreshRemoteDesktopWorker(machine.serverId); }}
            >
              {busyServerId === machine.serverId
                ? t('remote_desktop.worker_refreshing')
                : t('remote_desktop.refresh_worker')}
            </button>
          )}
          {status && <span class={`controlled-nodes-upgrade-status is-${status}`} role="status">{t(`controlled_nodes.upgrade_status_${status}`, { defaultValue: status })}</span>}
          {workerRefresh && <span
            class={`controlled-nodes-worker-refresh-status is-${workerRefresh.phase}`}
            data-testid={`controlled-node-worker-refresh-${machine.serverId}`}
            role={workerRefresh.phase === 'failed' ? 'alert' : 'status'}
          >
            {t(`controlled_nodes.worker_refresh_${workerRefresh.phase}`, { defaultValue: `Worker refresh: ${workerRefresh.phase}` })}
            {workerRefresh.installedVersion ? ` (${workerRefresh.installedVersion})` : ''}
            {workerRefresh.targetVersion ? ` → ${workerRefresh.targetVersion}` : ''}
            {workerRefresh.artifactSha256 ? ` #${workerRefresh.artifactSha256.slice(0, 12)}` : ''}
            {workerRefresh.reason ? `: ${workerRefresh.reason}` : ''}
          </span>}
          {(upgrade?.upgrade?.status === 'terminal_blocked' || (machine.upgradeStatus === 'failed' && machine.upgradeReason)) && (
            <span class="controlled-nodes-upgrade-error" role="alert">
              {t('controlled_nodes.upgrade_failed_reason')}
              {(upgradeResultByServerId[machine.serverId] || machine.upgradeReason)
                ? ` (${upgradeResultByServerId[machine.serverId] || machine.upgradeReason})`
                : ''}
            </span>
          )}
          {(machine.updateAvailable || (upgrade?.latestVersion && upgrade.currentVersion && upgrade.latestVersion !== upgrade.currentVersion)) && (
            <button
              type="button"
              class="controlled-nodes-upgrade-retry"
              disabled={!canRetryUpgrade || upgradeBusyServerId === machine.serverId}
              title={!isOwner ? t('controlled_nodes.upgrade_permission_required') : undefined}
              onClick={() => { if (!canRetryUpgrade) return; void retryMachineUpgrade(machine.serverId); }}
            >{upgradeBusyServerId === machine.serverId ? t('controlled_nodes.upgrade_retrying') : t('controlled_nodes.upgrade_retry')}</button>
          )}
        </div>
        <div class="controlled-nodes-connection-controls">
          <span class="controlled-nodes-control-label">{t('controlled_nodes.connection_status')}</span>
          {connection ? (
            <>
              <span data-testid={`controlled-node-connection-${machine.serverId}`}>{connection.snapshot.state}</span>
              <button class="controlled-nodes-connection-toggle" type="button" disabled={!actionable} onClick={() => {
                if (connection.snapshot.mode === 'view') remoteDesktopManager?.resume(machine.serverId);
                else remoteDesktopManager?.pause(machine.serverId);
              }}>{connection.snapshot.mode === 'view' ? t('controlled_nodes.resume') : t('controlled_nodes.pause')}</button>
              <button class="controlled-nodes-disconnect" type="button" disabled={!actionable} onClick={() => remoteDesktopManager?.stop(machine.serverId, REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE)}>{t('controlled_nodes.disconnect')}</button>
            </>
          ) : <span class="controlled-nodes-muted">{t('controlled_nodes.not_connected')}</span>}
          {remoteDesktopManager && <button
            type="button"
            class="controlled-nodes-stop-all controlled-nodes-danger-action"
            disabled={!actionable || connectionSummaries.length === 0}
            onClick={() => remoteDesktopManager.stopAll(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE)}
          >{t('controlled_nodes.stop_all')}</button>}
        </div>
        <div class="controlled-nodes-control-links">
          <button class="controlled-nodes-control-open" type="button" onClick={() => onOpenRemoteDesktop?.(machine)} disabled={!canOpenRemoteDesktopMachine(machine)}>{t('remote_desktop.open')}</button>
          {machineAccessRole(machine) === 'owner' && <button class="controlled-nodes-control-share" type="button" onClick={() => { setSharingMachineSection('account'); setSharingMachine(machine); }}>{t('share.menu.shareTab')}</button>}
        </div>
      </div>
    );
  };

  const renderInstallAction = (machine: MachineListItem, inMobileMenu: boolean) => {
    const configuring = isRemoteDesktopConfiguringDisplay(
      machine,
      configuringTracking[machine.serverId],
    );
    if (configuring || !canInstallRemoteDesktopWorker(machine)) return null;
    const sudoRequired = Boolean(machine.capabilities?.includes(REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY));
    const label = busyServerId === machine.serverId
      ? t('remote_desktop.installing')
      : sudoRequired
        ? t('remote_desktop.linux_manual_command')
        : t('remote_desktop.install_worker');
    return (
      <button
        type="button"
        class="controlled-nodes-install-worker"
        disabled={busyServerId === machine.serverId}
        aria-label={label}
        title={label}
        onClick={() => {
          if (inMobileMenu) closeMobileActionMenu();
          void onInstallRemoteDesktopWorker(machine);
        }}
      >
        <span class="controlled-nodes-compact-label">{label}</span>
      </button>
    );
  };

  const resolveUpgradeMeta = (machine: MachineListItem): {
    status: MachineListItem['upgradeStatus'] | undefined;
    statusKey: string;
    showStatus: boolean;
    showRetry: boolean;
  } => {
    const upgradingActive = machine.upgradeStatus === 'upgrading'
      && isControlledNodeUpgrading(
        { ...machine, workerRefresh: undefined },
        { serverUpgrade: upgradeStatusByServerId[machine.serverId]?.upgrade },
      );
    const status = machine.upgradeStatus === 'upgrading' && !upgradingActive
      ? undefined
      : machine.upgradeStatus;
    const statusKey = status === 'upgrading'
      ? 'controlled_nodes.upgrade_status_upgrading'
      : status === 'deferred'
        ? 'controlled_nodes.upgrade_status_deferred'
        : status === 'failed'
          ? 'controlled_nodes.upgrade_status_failed'
          : 'controlled_nodes.upgrade_status_available';
    const isOwner = machineAccessRole(machine) === 'owner';
    const showStatus = (Boolean(machine.updateAvailable) || status === 'upgrading')
      && machineAccessRole(machine) !== 'viewer';
    const showRetry = showStatus && isOwner && status !== 'upgrading';
    return { status, statusKey, showStatus, showRetry };
  };

  const renderUpgradeAction = (machine: MachineListItem, inMobileMenu: boolean) => {
    const { showRetry } = resolveUpgradeMeta(machine);
    if (!showRetry) return null;
    const label = busyServerId === machine.serverId
      ? t('controlled_nodes.upgrade_status_upgrading')
      : t('controlled_nodes.upgrade_retry');
    return (
      <button
        type="button"
        class="controlled-nodes-upgrade"
        disabled={busyServerId === machine.serverId}
        aria-label={label}
        title={label}
        onClick={() => {
          if (inMobileMenu) closeMobileActionMenu();
          void onRetryUpgrade(machine.serverId);
        }}
      >
        <span class="controlled-nodes-compact-label">{label}</span>
      </button>
    );
  };

  const renderExecControl = (machine: MachineListItem, inMenu: boolean) => {
    if (machineAccessRole(machine) === 'owner') {
      const label = machine.execEnabled ? t('controlled_nodes.exec_on') : t('controlled_nodes.exec_off');
      return (
        <button
          type="button"
          class={`controlled-nodes-exec-toggle ${machine.execEnabled ? 'is-enabled' : 'is-disabled'}`}
          disabled={busyServerId === machine.serverId}
          aria-pressed={machine.execEnabled}
          aria-label={label}
          title={label}
          onClick={() => {
            if (inMenu) closeMobileActionMenu();
            void onToggleExec(machine.serverId, !machine.execEnabled);
          }}
        >
          <span class="controlled-nodes-toggle-track" aria-hidden="true"><i /></span>
          <span>{label}</span>
        </button>
      );
    }
    if (inMenu) return null;
    return (
      <span class="controlled-nodes-muted controlled-nodes-role-status">
        {machineAccessRole(machine) === 'participant'
          ? (machine.execEnabled ? t('controlled_nodes.exec_on') : t('controlled_nodes.exec_off'))
          : t('controlled_nodes.share.view_only')}
      </span>
    );
  };

  const renderOverflowMenuItems = (machine: MachineListItem) => {
    const role = machineAccessRole(machine);
    const renameAction = (
      <button
        type="button"
        class="controlled-nodes-rename controlled-nodes-menu-item"
        disabled={busyServerId === machine.serverId || editingServerId === machine.serverId}
        title={t('common.rename')}
        onClick={() => {
          closeMobileActionMenu();
          startRename(machine.serverId, machine.displayName);
        }}
      >
        <span class="controlled-nodes-menu-icon" aria-hidden="true">✎</span>
        <span class="controlled-nodes-mobile-action-label">{t('common.rename')}</span>
      </button>
    );
    const editRemarkAction = (
      <button
        type="button"
        class="controlled-nodes-remark-action controlled-nodes-menu-item"
        data-testid={`controlled-node-edit-remark-${machine.serverId}`}
        disabled={busyServerId === machine.serverId || editingRemarkServerId === machine.serverId}
        title={t('controlled_nodes.edit_remark')}
        onClick={() => {
          closeMobileActionMenu();
          startEditRemark(machine.serverId, machine.remark);
        }}
      >
        <span class="controlled-nodes-menu-icon" aria-hidden="true">📝</span>
        <span class="controlled-nodes-mobile-action-label">{t('controlled_nodes.edit_remark')}</span>
      </button>
    );
    const terminalAllowed = canOpenMachineTerminal(machine);
    const terminalDisabledReason = resolveMachineTerminalDisabledReason(machine, t);
    const terminalAction = onOpenTerminal ? (
      <button
        type="button"
        class={`controlled-nodes-terminal-menu controlled-nodes-menu-item${terminalAllowed ? '' : ' is-disabled'}`}
        data-testid={`controlled-node-terminal-menu-${machine.serverId}`}
        disabled={!terminalAllowed}
        aria-label={terminalAllowed
          ? t('machine_terminal.open', { defaultValue: 'Terminal' })
          : `${t('machine_terminal.open', { defaultValue: 'Terminal' })}: ${terminalDisabledReason}`}
        title={terminalAllowed
          ? t('machine_terminal.open', { defaultValue: 'Terminal' })
          : terminalDisabledReason}
        onClick={() => {
          if (!terminalAllowed) return;
          closeMobileActionMenu();
          onOpenTerminal(machine);
        }}
      >
        <span class="controlled-nodes-menu-icon" aria-hidden="true">&gt;_</span>
        <span class="controlled-nodes-mobile-action-label">
          {t('machine_terminal.open', { defaultValue: 'Terminal' })}
          {!terminalAllowed && (
            <span class="controlled-nodes-terminal-hint"> · {terminalDisabledReason}</span>
          )}
        </span>
      </button>
    ) : null;
    if (role !== 'owner') {
      return (
        <>
          {terminalAction}
          {role === 'participant' && machine.canRename === true && (
            <>
              {renameAction}
              {editRemarkAction}
            </>
          )}
        </>
      );
    }
    const canShowLinuxManualFallback = canInstallRemoteDesktopWorker(machine)
      && !isRemoteDesktopConfiguringDisplay(machine, configuringTracking[machine.serverId])
      && machine.os === 'linux'
      && !machine.capabilities?.includes(REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY);
    return (
      <>
        {canShowLinuxManualFallback && (
          <button
            type="button"
            class="controlled-nodes-install-manual-btn controlled-nodes-menu-item"
            disabled={busyServerId === machine.serverId}
            title={t('remote_desktop.linux_manual_command')}
            onClick={() => {
              closeMobileActionMenu();
              setManualInstallDialogMachine(machine);
            }}
          >
            <span class="controlled-nodes-menu-icon" aria-hidden="true">⌘</span>
            <span>{t('remote_desktop.linux_manual_command')}</span>
          </button>
        )}
        {terminalAction}
        {renameAction}
        {editRemarkAction}
        <button
          type="button"
          class="controlled-nodes-add-to-group controlled-nodes-menu-item"
          data-testid={`controlled-node-add-to-group-${machine.serverId}`}
          disabled={busyServerId === machine.serverId}
          title={t('controlled_nodes.add_to_group')}
          onClick={() => {
            closeMobileActionMenu();
            setGroupPickerServerId(machine.serverId);
          }}
        >
          <span class="controlled-nodes-menu-icon" aria-hidden="true">⊞</span>
          <span>{t('controlled_nodes.add_to_group')}</span>
        </button>
        <button
          type="button"
          class="share-revoke-btn controlled-nodes-share controlled-nodes-menu-item"
          disabled={busyServerId === machine.serverId}
          onClick={() => {
            closeMobileActionMenu();
            setSharingMachineSection('account');
            setSharingMachine(machine);
          }}
        >
          <span class="controlled-nodes-menu-icon" aria-hidden="true">⇄</span>
          <span>{t('share.menu.shareTab')}</span>
        </button>
        {machine.remoteDesktopHostId && (
          <button
            type="button"
            class="controlled-nodes-share controlled-nodes-menu-item"
            disabled={busyServerId === machine.serverId}
            onClick={() => {
              closeMobileActionMenu();
              setSharingMachineSection('remote-desktop');
              setSharingMachine(machine);
            }}
          >
            <span class="controlled-nodes-menu-icon" aria-hidden="true">🔑</span>
            <span>{t('remote_desktop.access_password')}</span>
          </button>
        )}
        {canConfigureAutoUnlock(machine) && (autoUnlockServerId === machine.serverId ? (
          <form
            class="controlled-nodes-auto-unlock-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (autoUnlockValue) void submitAutoUnlock(machine.serverId, autoUnlockValue);
            }}
          >
            <input
              type="password"
              autoComplete="new-password"
              value={autoUnlockValue}
              // The placeholder names the OS whose sign-in password this
              // actually wants -- it defaulted to "Windows ..." even for
              // a macOS machine's own account password, which risks the
              // operator saving the wrong secret from confusion about
              // what is even being asked for here.
              placeholder={t(machine.os === CONTROLLED_NODE_OS_MAC
                ? 'controlled_nodes.auto_unlock_placeholder_mac'
                : 'controlled_nodes.auto_unlock_placeholder')}
              aria-label={t(machine.os === CONTROLLED_NODE_OS_MAC
                ? 'controlled_nodes.auto_unlock_placeholder_mac'
                : 'controlled_nodes.auto_unlock_placeholder')}
              onInput={(event) => setAutoUnlockValue((event.target as HTMLInputElement).value)}
            />
            <button type="submit" disabled={!autoUnlockValue || busyServerId === machine.serverId}>
              {t('common.save')}
            </button>
            <button type="button" onClick={cancelAutoUnlock}>{t('common.cancel')}</button>
          </form>
        ) : (
          <button
            type="button"
            class="controlled-nodes-auto-unlock controlled-nodes-menu-item"
            disabled={busyServerId === machine.serverId}
            title={t('controlled_nodes.auto_unlock_hint')}
            onClick={() => {
              if (machine.autoUnlockConfigured) {
                closeMobileActionMenu();
                void submitAutoUnlock(machine.serverId, null);
              } else {
                startAutoUnlock(machine.serverId);
              }
            }}
          >
            <span class="controlled-nodes-menu-icon" aria-hidden="true">🔓</span>
            <span>{machine.autoUnlockConfigured
              ? t('controlled_nodes.auto_unlock_clear')
              : t('controlled_nodes.auto_unlock_set')}</span>
          </button>
        ))}
        <hr class="controlled-nodes-menu-divider" aria-hidden="true" />
        <ConfirmButton
          className="controlled-nodes-revoke controlled-nodes-menu-item"
          confirmClassName="controlled-nodes-revoke controlled-nodes-menu-item"
          label={(
            <>
              <span class="controlled-nodes-menu-icon" aria-hidden="true">×</span>
              <span>{t('controlled_nodes.revoke')}</span>
            </>
          )}
          confirmLabel={(
            <>
              <span class="controlled-nodes-menu-icon" aria-hidden="true">×</span>
              <span>{t('controlled_nodes.confirm_again')}</span>
            </>
          )}
          title={t('controlled_nodes.revoke')}
          confirmTitle={t('controlled_nodes.revoke_confirm')}
          ariaLabel={t('controlled_nodes.revoke')}
          confirmAriaLabel={t('controlled_nodes.revoke_confirm')}
          disabled={busyServerId === machine.serverId}
          resetKey={machine.serverId}
          onConfirm={() => {
            closeMobileActionMenu();
            void onRevoke(machine.serverId);
          }}
        />
      </>
    );
  };

  const hasOverflowActions = (machine: MachineListItem): boolean => {
    const role = machineAccessRole(machine);
    if (role === 'owner') return true;
    return role === 'participant' && machine.canRename === true;
  };

  return (
    <div ref={panelRef} class="controlled-nodes-panel">
      <div class="controlled-nodes-grid" aria-hidden="true" />

      <header class="controlled-nodes-hero">
        <div class="controlled-nodes-hero-copy">
          <span class="controlled-nodes-kicker" aria-hidden="true">
            <span class="controlled-nodes-kicker-signal" /> NODE GRID // SECURE RELAY
          </span>
          <h2>{t('controlled_nodes.title')}</h2>
        </div>
        <div class="controlled-nodes-metrics">
          <div class="controlled-nodes-metric">
            <strong>{machines.length}</strong>
            <span>{t('controlled_nodes.machines_title')}</span>
          </div>
          <div class="controlled-nodes-metric is-online">
            <strong>{onlineMachineCount}</strong>
            <span>{t('controlled_nodes.online')}</span>
          </div>
          <div class="controlled-nodes-metric is-exec">
            <strong>{execEnabledMachineCount}</strong>
            <span>{t('controlled_nodes.exec_on')}</span>
          </div>
        </div>
      </header>

      <div class="controlled-nodes-tabs" role="tablist" aria-label={t('controlled_nodes.tabs_label')}>
        {(['machines', 'teams', 'install', 'verification'] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            class={`controlled-nodes-tab${tab === id ? ' is-active' : ''}`}
            data-testid={`controlled-nodes-tab-${id}`}
            onClick={() => setTab(id)}
          >{t(`controlled_nodes.tab_${id}`)}</button>
        ))}
      </div>

      {tab === 'machines' && (
      <section class="controlled-nodes-section controlled-nodes-machines-section">
        <div class="controlled-nodes-machines-header">
          <div class="controlled-nodes-section-heading">
            <h3>{t('controlled_nodes.machines_title')}</h3>
          </div>
          <div class="controlled-nodes-machines-actions">
            {onScanQr && (
              <button
                type="button"
                class="controlled-nodes-wall"
                data-testid="controlled-nodes-scan-qr-btn"
                onClick={onScanQr}
              >
                <span aria-hidden="true">⊞</span>{t('qr_auth.scanner.trigger_label')}
              </button>
            )}
            {onConnectById && <button type="button" class="controlled-nodes-wall" onClick={() => onConnectById()}>
              <span aria-hidden="true">#</span>{t('remote_desktop.connect_by_id')}
            </button>}
            {onOpenRemoteDesktopWall && (
              <button type="button" class="controlled-nodes-wall" onClick={onOpenRemoteDesktopWall}>
                <span aria-hidden="true">▦</span>{t('remote_desktop.workspace_wall')}
              </button>
            )}
            <button
              type="button"
              class="controlled-nodes-refresh"
              onClick={() => { void refreshPresenceManually(); }}
              disabled={manualPresenceRefresh || (!loaded && loading)}
            >
              <span class={manualPresenceRefresh || (!loaded && loading) ? 'controlled-nodes-refresh-icon is-spinning' : 'controlled-nodes-refresh-icon'} aria-hidden="true">↻</span>
              {t('controlled_nodes.refresh')}
            </button>
          </div>
        </div>
        {actionError && <p class="controlled-nodes-error" role="alert">{actionError}</p>}
        {savedRemoteDevices.length > 0 && <section class="controlled-nodes-saved-remote" aria-label={t('remote_desktop.guest.saved_device')}>
          <h4>{t('remote_desktop.guest.saved_device')}</h4>
          <ul>
            {savedRemoteDevices.map((device) => {
              const isRenaming = renamingSavedDeviceId === device.id;
              const currentCustomLabel = device.customName !== undefined
                ? (device.customName ?? '')
                : (device.displayName !== device.publicNodeId ? device.displayName : '');
              return (
                <li key={device.id}>
                  {isRenaming ? (
                    <div class="controlled-nodes-saved-remote-edit">
                      <input
                        type="text"
                        aria-label={t('remote_desktop.guest.rename_placeholder')}
                        placeholder={t('remote_desktop.guest.rename_placeholder')}
                        value={renamingSavedDeviceName}
                        disabled={renamingSavedDeviceBusy}
                        onInput={(e) => setRenamingSavedDeviceName((e.target as HTMLInputElement).value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleSaveSavedDeviceRename(device);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setRenamingSavedDeviceId(null);
                            setRenamingSavedDeviceName('');
                          }
                        }}
                      />
                      <button type="button" disabled={renamingSavedDeviceBusy} onClick={() => void handleSaveSavedDeviceRename(device)}>
                        {t('remote_desktop.guest.rename_save')}
                      </button>
                      <button type="button" disabled={renamingSavedDeviceBusy} onClick={() => { setRenamingSavedDeviceId(null); setRenamingSavedDeviceName(''); }}>
                        {t('remote_desktop.guest.rename_cancel')}
                      </button>
                    </div>
                  ) : (
                    <>
                      <span><strong>{device.displayName}</strong> <small>{device.publicNodeId}</small></span>
                      <button type="button" onClick={() => openSavedRemoteDevice(device)}>{t('remote_desktop.connect_by_id')}</button>
                      {typeof savedRemoteDesktopApi.renameSavedDevice === 'function' && (
                        <button type="button" onClick={() => {
                          setRenamingSavedDeviceId(device.id);
                          setRenamingSavedDeviceName(currentCustomLabel);
                        }}>
                          {t('remote_desktop.guest.rename')}
                        </button>
                      )}
                      <button type="button" onClick={() => void savedRemoteDesktopApi.removeSavedDevice(device.id)
                        .then(() => setSavedRemoteDevices((items) => items.filter((item) => item.id !== device.id)))
                        .catch(() => setActionError(t('controlled_nodes.refresh_error')))}>
                        {t('common.remove')}
                      </button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </section>}
        {(presenceRefreshFailed || error) && (
          <p class="controlled-nodes-error controlled-nodes-presence-error" role="alert">
            {t('controlled_nodes.refresh_error')}
          </p>
        )}
        {machineTeams.length > 0 && (
          <div class="controlled-nodes-group-filter" role="tablist" aria-label={t('controlled_nodes.group_filter_label')}>
            <MachineGroupTabs machines={machines} group={machineGroup} onSelect={setMachineGroup} testIdPrefix="controlled-nodes-group" />
          </div>
        )}
        {machines.length > 0 && (
          <div class="controlled-nodes-filter-bar">
            <div class="controlled-nodes-search-wrap">
              <span class="controlled-nodes-search-icon" aria-hidden="true">⌕</span>
              <input
                type="search"
                class="controlled-nodes-search-input"
                value={searchQuery}
                placeholder={t('controlled_nodes.search_placeholder')}
                aria-label={t('controlled_nodes.search_placeholder')}
                onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && searchQuery) {
                    e.preventDefault();
                    setSearchQuery('');
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  class="controlled-nodes-search-clear"
                  aria-label={t('controlled_nodes.search_clear')}
                  title={t('controlled_nodes.search_clear')}
                  onClick={() => setSearchQuery('')}
                >×</button>
              )}
            </div>
            <div class="controlled-nodes-online-filter" role="group" aria-label={t('controlled_nodes.filter_online')}>
              <button
                type="button"
                class={`controlled-nodes-filter-pill${!onlineOnly ? ' is-active' : ''}`}
                aria-pressed={!onlineOnly}
                onClick={() => setOnlineOnly(false)}
              >
                <span class="controlled-nodes-filter-pill-label">{t('controlled_nodes.filter_all')}</span>
                <span class="controlled-nodes-filter-pill-count">{panelStatusCounts.all}</span>
              </button>
              <button
                type="button"
                class={`controlled-nodes-filter-pill${onlineOnly ? ' is-active' : ''}`}
                aria-pressed={onlineOnly}
                onClick={() => setOnlineOnly(true)}
              >
                <span class="controlled-nodes-filter-pill-label">{t('controlled_nodes.filter_online')}</span>
                <span class="controlled-nodes-filter-pill-count">{panelStatusCounts.online}</span>
              </button>
            </div>
          </div>
        )}
        {loaded && !hasActiveFilter && visibleMachines.length === 0 && (
          <div class="controlled-nodes-empty">
            <span class="controlled-nodes-empty-radar" aria-hidden="true"><i /></span>
            <p>{t('controlled_nodes.empty')}</p>
          </div>
        )}
        {loaded && hasActiveFilter && filteredMachines.length === 0 && (
          <div class="controlled-nodes-empty controlled-nodes-empty-filtered">
            <span class="controlled-nodes-empty-radar" aria-hidden="true"><i /></span>
            <p>{t('controlled_nodes.no_matching_machines')}</p>
          </div>
        )}
        <ul class="controlled-nodes-machine-list">
          {filteredMachines.map(({ machine: m, isOtherGroup, groupLabels }) => {
            const isUpgradingRestart = isControlledNodeUpgradingRestart(m, {
              pushedWorkerRefresh: workerRefreshByServerId[m.serverId],
              serverUpgrade: upgradeStatusByServerId[m.serverId]?.upgrade,
            });
            const isExpanded = expandedServerId === m.serverId;
            const isMenuOpen = mobileActionMenuServerId === m.serverId;
            const showOverflowMenu = hasOverflowActions(m);
            const upgradeMeta = resolveUpgradeMeta(m);
            const role = machineAccessRole(m);
            const canEditMachine = role === 'owner' || (role === 'participant' && m.canRename === true);
            const otherGroupLabel = isOtherGroup ? formatOtherGroupBadge(groupLabels, t) : null;
            return (
            <li
              key={m.serverId}
              class={`controlled-nodes-machine-row ${m.online ? 'is-online' : 'is-offline'}${isUpgradingRestart ? ' is-upgrading' : ''}${isMenuOpen ? ' is-menu-open' : ''}${isExpanded ? ' is-expanded' : ''}${isOtherGroup ? ' is-other-group' : ''}`}
            >
              <span class="controlled-nodes-machine-rail" aria-hidden="true" />
              <div class="controlled-nodes-machine-info">
                <div class="controlled-nodes-machine-heading">
                  {editingServerId === m.serverId ? (
                    <div class="controlled-nodes-rename-form">
                      <input
                        class="controlled-nodes-rename-input"
                        value={renameValue}
                        maxLength={120}
                        aria-label={t('controlled_nodes.rename_label')}
                        onInput={(e) => setRenameValue((e.target as HTMLInputElement).value)}
                        onKeyDown={(e) => {
                          if (isImeComposingKeyEvent(e)) return;
                          if (e.key === 'Enter') { e.preventDefault(); void onRename(m.serverId); }
                          if (e.key === 'Escape') cancelRename();
                        }}
                      />
                      <button
                        type="button"
                        class="controlled-nodes-rename-save"
                        disabled={busyServerId === m.serverId}
                        title={t('common.save')}
                        onClick={() => { void onRename(m.serverId); }}
                      >✓</button>
                      <button
                        type="button"
                        class="controlled-nodes-rename-cancel"
                        disabled={busyServerId === m.serverId}
                        title={t('common.cancel')}
                        onClick={cancelRename}
                      >×</button>
                    </div>
                  ) : (
                    <span class="controlled-nodes-machine-name-group">
                      <span class="controlled-nodes-machine-name">{m.displayName}</span>
                      {canEditMachine && (
                        <button
                          type="button"
                          class="controlled-nodes-inline-rename"
                          data-testid={`controlled-node-inline-rename-${m.serverId}`}
                          disabled={busyServerId === m.serverId}
                          aria-label={t('common.rename')}
                          title={t('common.rename')}
                          onClick={() => startRename(m.serverId, m.displayName)}
                        >
                          <span aria-hidden="true">✎</span>
                        </button>
                      )}
                    </span>
                  )}
                  {m.accountBadge && (
                    <span class="account-origin-badge" data-testid={`controlled-node-account-badge-${m.serverId}`}>
                      {m.accountBadge}
                    </span>
                  )}
                  {otherGroupLabel && (
                    <span
                      class="controlled-nodes-other-group-badge"
                      data-testid={`controlled-node-other-group-${m.serverId}`}
                      title={otherGroupLabel}
                    >
                      {otherGroupLabel}
                    </span>
                  )}
                  <span class={`controlled-nodes-status ${m.online ? 'online' : isUpgradingRestart ? 'upgrading' : 'offline'}`}>
                    <i aria-hidden="true" />
                    {m.online ? t('controlled_nodes.online') : isUpgradingRestart ? t('controlled_nodes.status_upgrading') : t('controlled_nodes.offline')}
                  </span>
                </div>
                {editingRemarkServerId === m.serverId ? (
                  <div class="controlled-nodes-remark-editor">
                    <div class="controlled-nodes-rename-form controlled-nodes-remark-form">
                      <input
                        class="controlled-nodes-rename-input controlled-nodes-remark-input"
                        value={remarkValue}
                        placeholder={t('controlled_nodes.remark_placeholder')}
                        aria-label={t('controlled_nodes.remark_label')}
                        onInput={(e) => {
                          setRemarkValue((e.target as HTMLInputElement).value);
                          setRemarkError(null);
                        }}
                        onKeyDown={(e) => {
                          if (isImeComposingKeyEvent(e)) return;
                          if (e.key === 'Enter') { e.preventDefault(); void onSaveRemark(m.serverId); }
                          if (e.key === 'Escape') cancelEditRemark();
                        }}
                      />
                      <span class="controlled-nodes-remark-count">
                        {countRemarkCodepoints(remarkValue.trim())}/{SERVER_REMARK_MAX_CHARS}
                      </span>
                      <button
                        type="button"
                        class="controlled-nodes-rename-save"
                        disabled={busyServerId === m.serverId}
                        title={t('common.save')}
                        onClick={() => { void onSaveRemark(m.serverId); }}
                      >✓</button>
                      {(m.remark || remarkValue) && (
                        <button
                          type="button"
                          class="controlled-nodes-remark-clear"
                          disabled={busyServerId === m.serverId}
                          title={t('controlled_nodes.remark_clear')}
                          aria-label={t('controlled_nodes.remark_clear')}
                          onClick={() => { void onSaveRemark(m.serverId, null); }}
                        >⌫</button>
                      )}
                      <button
                        type="button"
                        class="controlled-nodes-rename-cancel"
                        disabled={busyServerId === m.serverId}
                        title={t('common.cancel')}
                        onClick={cancelEditRemark}
                      >×</button>
                    </div>
                    {remarkError && <div class="controlled-nodes-remark-error" role="alert">{remarkError}</div>}
                  </div>
                ) : m.remark ? (
                  <div class="controlled-nodes-remark-row">
                    <div
                      class="controlled-nodes-machine-remark server-remark-subtitle"
                      data-testid={`controlled-node-remark-${m.serverId}`}
                      title={m.remark}
                    >
                      {m.remark}
                    </div>
                    {canEditMachine && (
                      <button
                        type="button"
                        class="controlled-nodes-inline-remark-btn"
                        data-testid={`controlled-node-inline-remark-${m.serverId}`}
                        disabled={busyServerId === m.serverId}
                        aria-label={t('controlled_nodes.edit_remark')}
                        title={t('controlled_nodes.edit_remark')}
                        onClick={() => startEditRemark(m.serverId, m.remark)}
                      >
                        <span aria-hidden="true">✎</span>
                      </button>
                    )}
                  </div>
                ) : canEditMachine ? (
                  <div class="controlled-nodes-remark-row is-empty">
                    <button
                      type="button"
                      class="controlled-nodes-inline-remark-btn is-add"
                      data-testid={`controlled-node-inline-remark-${m.serverId}`}
                      disabled={busyServerId === m.serverId}
                      aria-label={t('controlled_nodes.add_remark')}
                      title={t('controlled_nodes.add_remark')}
                      onClick={() => startEditRemark(m.serverId, m.remark)}
                    >
                      <span aria-hidden="true">📝</span>
                      <span>+ {t('controlled_nodes.add_remark')}</span>
                    </button>
                  </div>
                ) : null}
                <div class="controlled-nodes-machine-meta">
                  <code>{m.nodeId ?? MACHINE_IDENTITY_UNAVAILABLE}</code>
                  {m.nodeId && (() => {
                    const nodeRef = formatMachineComposerReference(m.nodeId, m.displayName, {
                      capabilities: m.capabilities,
                    });
                    const directUrl = tryBuildControlledNodeDirectLink(m.nodeId, 'remote-desktop');
                    const isNodeRefCopied = copiedNodeServerId === m.serverId;
                    const isLinkCopied = copiedLinkServerId === m.serverId;
                    const label = isNodeRefCopied ? t('common.copied') : `${t('common.copy')} ${nodeRef}`;
                    const linkLabel = isLinkCopied ? t('common.copied') : t('controlled_nodes.copy_link_action', 'Copy direct link');
                    return (
                      <>
                        <button
                          type="button"
                          class={`controlled-nodes-copy-ref-btn${isNodeRefCopied ? ' is-copied' : ''}`}
                          data-testid={`controlled-node-copy-ref-${m.serverId}`}
                          data-copy-text={nodeRef}
                          title={label}
                          aria-label={label}
                          onClick={(e) => {
                            e.stopPropagation();
                            copyToClipboard(nodeRef, () => {
                              setCopiedNodeServerId(m.serverId);
                              if (copiedNodeTimerRef.current) clearTimeout(copiedNodeTimerRef.current);
                              copiedNodeTimerRef.current = setTimeout(() => {
                                copiedNodeTimerRef.current = null;
                                setCopiedNodeServerId(null);
                              }, 2000);
                            });
                          }}
                        >
                          {isNodeRefCopied ? (
                            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          ) : (
                            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                              <rect x="9" y="9" width="11" height="11" rx="2" ry="2" />
                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                          )}
                        </button>
                        {directUrl && (
                          <button
                            type="button"
                            class={`controlled-nodes-copy-ref-btn${isLinkCopied ? ' is-copied' : ''}`}
                            data-testid={`controlled-node-copy-link-${m.serverId}`}
                            data-copy-text={directUrl}
                            title={linkLabel}
                            aria-label={linkLabel}
                            onClick={(e) => {
                              e.stopPropagation();
                              copyToClipboard(directUrl, () => {
                                setCopiedLinkServerId(m.serverId);
                                if (copiedLinkTimerRef.current) clearTimeout(copiedLinkTimerRef.current);
                                copiedLinkTimerRef.current = setTimeout(() => {
                                  copiedLinkTimerRef.current = null;
                                  setCopiedLinkServerId(null);
                                }, 2000);
                              });
                            }}
                          >
                            {isLinkCopied ? '✓' : '🔗'}
                          </button>
                        )}
                      </>
                    );
                  })()}
                  {m.os && <span class="controlled-nodes-meta-os">{m.os.toUpperCase()}</span>}
                  {m.daemonVersion
                    ? (
                      <span
                        class={m.updateAvailable ? 'controlled-nodes-version is-outdated' : 'controlled-nodes-version'}
                        title={m.updateAvailable
                          ? t('controlled_nodes.version_outdated')
                          : t('controlled_nodes.version_current')}
                      >
                        {t('controlled_nodes.version', { version: m.daemonVersion })}
                      </span>
                    )
                    : <span class="controlled-nodes-meta-version-unknown" title={t('controlled_nodes.version_unknown')}>{t('controlled_nodes.version_unknown')}</span>}
                  {upgradeMeta.showStatus && (
                    <span
                      class={`controlled-nodes-upgrade-status is-${upgradeMeta.status ?? 'available'}`}
                      title={upgradeMeta.status === 'failed' && m.upgradeReason ? m.upgradeReason : undefined}
                    >
                      {t(upgradeMeta.statusKey)}
                    </span>
                  )}
                  {upgradeMeta.status === 'failed' && m.upgradeReason && (
                    <span
                      class="controlled-nodes-upgrade-reason"
                      role="status"
                      title={m.upgradeReason}
                    >
                      {m.upgradeReason}
                    </span>
                  )}
                  <span class="controlled-nodes-meta-role">{t('controlled_nodes.access_role', { role: t(`share.role.${machineAccessRole(m)}`) })}</span>
                  {/* Which group it is filed under. Changing that lives in the
                      Teams tab, next to the people it grants -- a dropdown
                      buried in a metadata row is not where you go looking for
                      "who else can use this machine". */}
                  {(m.teamNames ?? []).map((name) => (
                    <span key={name} class="controlled-nodes-role-tag">{name}</span>
                  ))}
                  {m.autoUnlockConfigured && (
                    <span
                      class="controlled-nodes-auto-unlock-badge"
                      title={t('controlled_nodes.auto_unlock_badge_hint')}
                    >{t('controlled_nodes.auto_unlock_badge')}</span>
                  )}
                  {m.capabilities?.includes(REMOTE_DESKTOP_LOCAL_MANAGEMENT.PAUSED_CAPABILITY) && (
                    <span
                      class="controlled-nodes-remote-access-paused"
                      title={t('controlled_nodes.remote_access_paused_hint')}
                    >{t('controlled_nodes.remote_access_paused')}</span>
                  )}
                  {isRemoteDesktopConfiguringDisplay(m, configuringTracking[m.serverId]) && (
                    <span
                      class="controlled-nodes-rd-configuring"
                      role="status"
                    >{t('remote_desktop.configuring')}</span>
                  )}
                </div>
                <dl class="controlled-nodes-machine-presence">
                  <div>
                    <dt>{t('controlled_nodes.bound_time')}</dt>
                    <dd>{formatPresenceTimestamp(m.boundAtMs, presenceDateFormatter)}</dd>
                  </div>
                  <div>
                    <dt>{t('controlled_nodes.online_duration')}</dt>
                    <dd>{m.online && m.onlineSinceMs !== undefined
                      ? formatPresenceDuration(presenceNow - m.onlineSinceMs, t) : '—'}</dd>
                  </div>
                  <div>
                    <dt>{t('controlled_nodes.last_offline_time')}</dt>
                    <dd>{formatPresenceTimestamp(m.lastOfflineAtMs, presenceDateFormatter)}</dd>
                  </div>
                  <div>
                    <dt>{t('controlled_nodes.offline_duration')}</dt>
                    <dd>{!m.online && m.lastOfflineAtMs !== undefined
                      ? formatPresenceDuration(presenceNow - m.lastOfflineAtMs, t) : '—'}</dd>
                  </div>
                </dl>
                <RemoteDesktopReadiness capabilities={m.capabilities} compact />
              </div>
              <div class={`controlled-nodes-machine-actions ${mobileActions ? `is-mobile is-${machineAccessRole(m)}` : `is-desktop is-${machineAccessRole(m)}`}`}>
                {renderInstallAction(m, false)}
                {renderUpgradeAction(m, false)}
                {canOpenRemoteDesktopMachine(m) ? (
                  // Split button: the left two thirds open the remote desktop
                  // here, the right third opens it in its own browser window.
                  // A popup is useless on a phone, so mobile keeps one button.
                  mobileActions ? (
                    <button
                      type="button"
                      class="controlled-nodes-remote-desktop"
                      aria-label={t('remote_desktop.open')}
                      title={t('remote_desktop.open')}
                      onClick={() => onOpenRemoteDesktop?.(m)}
                    >
                      <RemoteDesktopGlyphIcon size={16} />
                    </button>
                  ) : (
                    <div class="controlled-nodes-rd-split">
                      <button
                        type="button"
                        class="controlled-nodes-remote-desktop controlled-nodes-rd-main"
                        title={t('remote_desktop.open')}
                        onClick={() => onOpenRemoteDesktop?.(m)}
                      >
                        <RemoteDesktopGlyphIcon size={15} />
                        {t('remote_desktop.open')}
                      </button>
                      <button
                        type="button"
                        class="controlled-nodes-rd-window"
                        aria-label={t('remote_desktop.open_new_window')}
                        title={t('remote_desktop.open_new_window')}
                        onClick={() => { openRemoteDesktopWindow(m.serverId); }}
                      >↗</button>
                    </div>
                  )
                ) : needsRemoteDesktopPermission(m) && (
                  // One grant away, not unsupported. Showing nothing here is
                  // what made a machine that needs a single click look like a
                  // machine that will never work.
                  <button
                    type="button"
                    class="controlled-nodes-remote-desktop is-permission-required"
                    disabled={busyServerId === m.serverId}
                    title={t('remote_desktop.request_permission_hint')}
                    onClick={() => { void onRequestRemoteDesktopPermissions(m.serverId); }}
                  >
                    {busyServerId === m.serverId
                      ? t('remote_desktop.requesting_permission')
                      : t('remote_desktop.request_permission')}
                  </button>
                )}
                {onOpenTerminal && (() => {
                  const terminalAllowed = canOpenMachineTerminal(m);
                  const terminalTitle = terminalAllowed
                    ? t('machine_terminal.open', { defaultValue: 'Terminal' })
                    : resolveMachineTerminalDisabledReason(m, t);
                  if (!terminalAllowed) {
                    return (
                      <button
                        type="button"
                        class="controlled-nodes-terminal is-disabled"
                        data-testid={`controlled-node-terminal-btn-${m.serverId}`}
                        disabled
                        title={terminalTitle}
                        aria-label={terminalTitle}
                      >
                        &gt;_
                      </button>
                    );
                  }
                  if (mobileActions) {
                    return (
                      <button
                        type="button"
                        class="controlled-nodes-terminal"
                        data-testid={`controlled-node-terminal-btn-${m.serverId}`}
                        aria-label={t('machine_terminal.open', { defaultValue: 'Terminal' })}
                        title={t('machine_terminal.open', { defaultValue: 'Terminal' })}
                        onClick={() => onOpenTerminal(m)}
                      >
                        &gt;_
                      </button>
                    );
                  }
                  return (
                    <div class="controlled-nodes-terminal-split">
                      <button
                        type="button"
                        class="controlled-nodes-terminal controlled-nodes-terminal-main"
                        data-testid={`controlled-node-terminal-btn-${m.serverId}`}
                        title={t('machine_terminal.open', { defaultValue: 'Terminal' })}
                        onClick={() => onOpenTerminal(m)}
                      >
                        &gt;_ {t('machine_terminal.open', { defaultValue: 'Terminal' })}
                      </button>
                      <button
                        type="button"
                        class="controlled-nodes-terminal-window"
                        data-testid={`controlled-node-terminal-window-btn-${m.serverId}`}
                        aria-label={t('machine_terminal.open_window', { defaultValue: 'Open in window' })}
                        title={t('machine_terminal.open_window', { defaultValue: 'Open in window' })}
                        onClick={() => {
                          openMachineTerminalWindow(m.serverId, {
                            accountUserId: m.accountUserId ?? null,
                          });
                        }}
                      >↗</button>
                    </div>
                  );
                })()}
                {renderExecControl(m, false)}
                <button
                  type="button"
                  class="controlled-nodes-control-toggle"
                  aria-expanded={isExpanded}
                  aria-label={isExpanded ? t('controlled_nodes.hide_controls') : t('controlled_nodes.show_controls')}
                  title={isExpanded ? t('controlled_nodes.hide_controls') : t('controlled_nodes.show_controls')}
                  onClick={() => setExpandedServerId((current) => current === m.serverId ? null : m.serverId)}
                >
                  <span class="controlled-nodes-compact-label">
                    {isExpanded ? t('controlled_nodes.hide_controls') : t('controlled_nodes.show_controls')}
                  </span>
                </button>
                {showOverflowMenu && (
                  <>
                    <button
                      ref={isMenuOpen ? mobileActionMenuTriggerRef : undefined}
                      type="button"
                      class="controlled-nodes-mobile-menu-trigger"
                      aria-haspopup="dialog"
                      aria-expanded={isMenuOpen}
                      aria-controls={`controlled-node-actions-${m.serverId}`}
                      aria-label={t('controlled_nodes.more_actions')}
                      title={t('controlled_nodes.more_actions')}
                      onClick={(event) => toggleActionMenu(m.serverId, event.currentTarget)}
                    ><span aria-hidden="true">⋯</span></button>
                    {isMenuOpen && (
                      <div
                        ref={mobileActionMenuPanelRef}
                        id={`controlled-node-actions-${m.serverId}`}
                        class={`controlled-nodes-mobile-menu-panel${mobileActions ? ' is-mobile' : ' is-desktop'}${actionMenuPlacement.upward ? ' is-upward' : ''}`}
                        style={{ '--controlled-nodes-menu-max-h': `${actionMenuPlacement.maxHeight}px` } as Record<string, string>}
                        role="dialog"
                        aria-label={t('controlled_nodes.more_actions')}
                      >
                        {renderOverflowMenuItems(m)}
                      </div>
                    )}
                  </>
                )}
              </div>
              {isExpanded && renderControlPanel(m)}
            </li>
            );
          })}
        </ul>
        <UiTreeBlocklistSection compact />
      </section>

      )}

      {tab === 'verification' && (
        <VerificationMachinesSection machines={rawMachines} projectKey={projectKey} />
      )}

      {tab === 'teams' && (
        <section class="controlled-nodes-section controlled-nodes-team-section">
          <div class="controlled-nodes-section-heading">
            <h3>{t('controlled_nodes.team_section_title')}</h3>
          </div>
          <TeamManagementPanel
            machines={rawMachines}
            onMachinesChanged={async () => {
              const settled = new Set(
                Object.keys(optimisticMachineGroupRef.current).filter((k) => !pendingMachineGroupOpsRef.current.has(k)),
              );
              const primaryRows = await refetch();
              retirePrimaryGroupOverrides(primaryRows, settled);
            }}
          />
        </section>
      )}

      {/* Download and install-instructions belong together: they are one task
          read top to bottom, not two places to look. */}
      {tab === 'install' && (
      <>
      <section class="controlled-nodes-section controlled-nodes-download-section">
        <div class="controlled-nodes-section-heading" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <h3>{t('controlled_nodes.add_title')}</h3>
          {onScanQr && (
            <button
              type="button"
              class="controlled-nodes-wall"
              data-testid="controlled-nodes-install-scan-qr-btn"
              onClick={onScanQr}
            >
              <span aria-hidden="true">⊞</span>{t('qr_auth.scanner.scan_to_claim')}
            </button>
          )}
        </div>
        {companionMachines && companionMachines.length > 0 && primaryAccountBadge && (
          <p class="controlled-nodes-muted controlled-nodes-install-account-hint" data-testid="controlled-nodes-install-account-hint">
            {t('controlled_nodes.install_primary_hint', { account: primaryAccountBadge })}
          </p>
        )}
        {manageableGroups.length > 0 && (
          <div class="controlled-nodes-auto-group">
            <label class="controlled-nodes-auto-group-label" for="controlled-nodes-auto-group-select">
              {t('controlled_nodes.auto_group_label')}
            </label>
            <select
              id="controlled-nodes-auto-group-select"
              class="controlled-nodes-auto-group-select"
              value={effectiveInstallTeamId}
              disabled={!targetGroupReady}
              title={!targetGroupReady ? t('controlled_nodes.auto_group_rollout_pending') : undefined}
              onInput={(event) => setSelectedInstallTeamId((event.target as HTMLSelectElement).value)}
              onChange={(event) => setSelectedInstallTeamId((event.target as HTMLSelectElement).value)}
            >
              <option value="">{t('controlled_nodes.auto_group_none')}</option>
              {manageableGroups.map((group) => (
                <option key={group.id} value={group.id}>{group.name}</option>
              ))}
            </select>
            <div class="controlled-nodes-auto-group-status">
              <span class={`controlled-nodes-auto-group-hint${targetGroupReady ? '' : ' is-pending'}`}>
                {t(targetGroupReady ? 'controlled_nodes.auto_group_hint' : 'controlled_nodes.auto_group_rollout_pending')}
              </span>
              {!targetGroupReady && isAdmin && (
                <button
                  type="button"
                  class="controlled-nodes-auto-group-enable"
                  data-testid="controlled-nodes-auto-group-enable-btn"
                  disabled={enablingTargetGroupRollout}
                  onClick={() => { void handleEnableTargetGroupRollout(); }}
                >
                  {t(enablingTargetGroupRollout ? 'controlled_nodes.auto_group_enabling' : 'controlled_nodes.auto_group_enable_action')}
                </button>
              )}
              {targetGroupEnableError && (
                <span class="controlled-nodes-auto-group-error" role="alert">
                  {targetGroupEnableError}
                </span>
              )}
            </div>
          </div>
        )}
        {availLoading && <p class="controlled-nodes-muted">{t('controlled_nodes.loading_availability')}</p>}
        {availError && <p class="controlled-nodes-error" role="alert">{availError}</p>}
        {showEmptyCatalog && (
          <p class="controlled-nodes-muted">
            {t('controlled_nodes.no_executables')}
          </p>
        )}
        <div class="controlled-nodes-downloads">
          {visibleTargets.map((target) => {
            const isLinuxX64 = isLinuxX64Target(target);
            const rowWithRemoteDesktop = isLinuxX64 && linuxX64WithRemoteDesktop;
            const key = artifactEditionKey(target, rowWithRemoteDesktop);
            const meta = artifactMetaLine(findArtifactForTarget(artifacts, target), t, target, rowWithRemoteDesktop);
            const expiry = ticketExpiryByKey[key];
            const isDownloading = Boolean(downloadingKeys[key]);
            const isLinking = Boolean(linkingKeys[key]);
            const isCopied = Boolean(copiedKeys[key]);
            const isRevokingLink = Boolean(revokingLinkKeys[key]);
            const isRevokedLink = Boolean(revokedLinkKeys[key]);
            const isCommanding = Boolean(commandKeys[key]);
            const isCommandCopied = Boolean(copiedCommandKeys[key]);
            const linkExpiry = linkExpiryByKey[key];
            const rowBusy = isDownloading || isLinking || isRevokingLink || isCommanding;
            const platform = PLATFORM_PRESENTATION[target.os];
            const isAikvmBoxArmv7 = target.os === CONTROLLED_NODE_OS_LINUX && target.arch === CONTROLLED_NODE_ARCH_ARMV7;
            const isAikvmArm64 = target.os === CONTROLLED_NODE_OS_LINUX && target.arch === CONTROLLED_NODE_ARCH_ARM64;
            const includesRemoteDesktop = target.os === 'win' || target.os === 'mac';
            return (
              <div key={artifactSelectionKey(target)} class={`controlled-nodes-download-item is-${target.os}`}>
                <div class="controlled-nodes-platform">
                  <span class="controlled-nodes-platform-glyph" aria-hidden="true">{platform.glyph}</span>
                  <div class="controlled-nodes-platform-copy">
                    <strong>{platform.name}</strong>
                    {meta && <span class="controlled-nodes-artifact-meta">{meta}</span>}
                    {includesRemoteDesktop && (
                      <span
                        class="controlled-nodes-edition-badge is-rd"
                        data-testid={`controlled-nodes-edition-badge-${target.os}-${target.arch}`}
                      >
                        {t('controlled_nodes.edition_rd_included')}
                      </span>
                    )}
                    {isAikvmBoxArmv7 && (
                      <>
                        <span
                          class="controlled-nodes-edition-badge is-aikvm"
                          data-testid={`controlled-nodes-edition-badge-${target.os}-${target.arch}`}
                        >
                          {t('controlled_nodes.edition_aikvmbox_armv7')}
                        </span>
                        <span
                          class="controlled-nodes-edition-hint"
                          data-testid={`controlled-nodes-edition-hint-${target.os}-${target.arch}`}
                        >
                          {t('controlled_nodes.edition_aikvmbox_armv7_desc')}
                        </span>
                      </>
                    )}
                    {isAikvmArm64 && (
                      <>
                        <span
                          class="controlled-nodes-edition-badge is-aikvm"
                          data-testid={`controlled-nodes-edition-badge-${target.os}-${target.arch}`}
                        >
                          {t('controlled_nodes.edition_aikvm_arm64')}
                        </span>
                        <span
                          class="controlled-nodes-edition-hint"
                          data-testid={`controlled-nodes-edition-hint-${target.os}-${target.arch}`}
                        >
                          {t('controlled_nodes.edition_aikvm_arm64_desc')}
                        </span>
                      </>
                    )}
                  </div>
                </div>
                {isLinuxX64 && (
                  <div class="controlled-nodes-linux-edition" data-testid="controlled-nodes-linux-edition">
                    <div
                      class="controlled-nodes-linux-edition-toggle"
                      role="radiogroup"
                      aria-label={t('controlled_nodes.linux_edition_group_label')}
                      data-testid="controlled-nodes-linux-edition-toggle"
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={!linuxX64WithRemoteDesktop}
                        class={`controlled-nodes-linux-edition-btn${!linuxX64WithRemoteDesktop ? ' is-active' : ''}`}
                        data-testid="controlled-nodes-linux-edition-headless"
                        onClick={() => {
                          setLinuxX64WithRemoteDesktop(false);
                        }}
                      >
                        {t('controlled_nodes.linux_edition_headless')}
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={linuxX64WithRemoteDesktop}
                        class={`controlled-nodes-linux-edition-btn${linuxX64WithRemoteDesktop ? ' is-active' : ''}`}
                        data-testid="controlled-nodes-linux-edition-rd"
                        onClick={() => {
                          setLinuxX64WithRemoteDesktop(true);
                        }}
                      >
                        {t('controlled_nodes.linux_edition_rd')}
                      </button>
                    </div>
                    <p class="controlled-nodes-linux-edition-desc" data-testid="controlled-nodes-linux-edition-desc">
                      {t(linuxX64WithRemoteDesktop
                        ? 'controlled_nodes.linux_edition_rd_desc'
                        : 'controlled_nodes.linux_edition_headless_desc')}
                    </p>
                  </div>
                )}
                <div class="controlled-nodes-download-actions">
                  <button
                    type="button"
                    class="controlled-nodes-download-btn"
                    disabled={rowBusy}
                    title={downloadLabel(target, t)}
                    onClick={() => onDownload(target, rowWithRemoteDesktop)}
                  >
                    <span>{isDownloading
                      ? t('controlled_nodes.loading_download')
                      : t('controlled_nodes.download_action')}</span>
                    <span class="controlled-nodes-download-arrow" aria-hidden="true">↓</span>
                  </button>
                  <button
                    type="button"
                    class="controlled-nodes-copy-link-btn"
                    disabled={rowBusy}
                    title={t('controlled_nodes.copy_install_link_hint')}
                    aria-live="polite"
                    onClick={() => void onCopyInstallLink(target, rowWithRemoteDesktop)}
                  >
                    {isLinking
                      ? t('controlled_nodes.copy_install_link_pending')
                      : isCopied
                        ? t('controlled_nodes.copy_install_link_copied')
                        : t('controlled_nodes.copy_install_link')}
                  </button>
                  <button
                    type="button"
                    class="controlled-nodes-copy-command-btn"
                    disabled={rowBusy}
                    title={t('controlled_nodes.copy_install_command_hint')}
                    aria-live="polite"
                    onClick={() => void onCopyInstallCommand(target, rowWithRemoteDesktop)}
                  >
                    {isCommanding
                      ? t('controlled_nodes.copy_install_command_pending')
                      : isCommandCopied
                        ? t('controlled_nodes.copy_install_command_copied')
                        : t('controlled_nodes.copy_install_command')}
                  </button>
                  <ConfirmButton
                    className="controlled-nodes-revoke-link-btn"
                    confirmClassName="controlled-nodes-revoke-link-btn"
                    label={isRevokingLink
                      ? t('controlled_nodes.revoke_install_link_pending')
                      : isRevokedLink
                        ? t('controlled_nodes.revoke_install_link_done')
                        : t('controlled_nodes.revoke_install_link')}
                    confirmLabel={t('controlled_nodes.confirm_again')}
                    title={t('controlled_nodes.revoke_install_link_hint')}
                    confirmTitle={t('controlled_nodes.revoke_install_link_confirm')}
                    ariaLabel={isRevokingLink
                      ? t('controlled_nodes.revoke_install_link_pending')
                      : isRevokedLink
                        ? t('controlled_nodes.revoke_install_link_done')
                        : t('controlled_nodes.revoke_install_link')}
                    confirmAriaLabel={t('controlled_nodes.revoke_install_link_confirm')}
                    disabled={rowBusy}
                    resetKey={`${key}:${effectiveInstallTeamId}`}
                    onConfirm={() => void onRevokeInstallLink(target, rowWithRemoteDesktop)}
                  />
                </div>
                {expiry != null && (
                  <span class="controlled-nodes-ticket-expiry">
                    {t('controlled_nodes.ticket_expires_at', {
                      time: formatExpiryTime(expiry, i18n.language),
                    })}
                  </span>
                )}
                {linkExpiry != null && (
                  <span class="controlled-nodes-ticket-expiry">
                    {t('controlled_nodes.copy_install_link_expires_at', {
                      time: formatExpiryTime(linkExpiry, i18n.language),
                    })}
                  </span>
                )}
              </div>
            );
          })}
        </div>
        {staleRemoteLinks.length > 0 && (
          <div class="controlled-nodes-stale-links" data-testid="controlled-nodes-stale-links">
            <p class="controlled-nodes-stale-links-title">{t('controlled_nodes.stale_links_title')}</p>
            <div class="controlled-nodes-stale-links-list">
              {staleRemoteLinks.map((link) => {
                const platformOs = isControlledNodeOs(link.os) ? link.os : null;
                const editionDetail = platformOs === 'linux' && link.arch === 'x64'
                  ? ` · ${t(link.withRemoteDesktop ? 'controlled_nodes.linux_edition_rd' : 'controlled_nodes.linux_edition_headless')}`
                  : '';
                const platformName = platformOs
                  ? `${PLATFORM_PRESENTATION[platformOs].name} (${link.arch}${editionDetail})`
                  : `${link.os} (${link.arch})`;
                const label = link.teamStatus === CONTROLLED_NODE_REMOTE_LINK_TEAM_STATUS.DELETED
                  ? t('controlled_nodes.stale_link_deleted', { platform: platformName })
                  : t('controlled_nodes.stale_link_unauthorized', { platform: platformName });
                const isBusy = revokingStaleTicketId === link.ticketId;
                return (
                  <div key={link.ticketId} class="controlled-nodes-stale-link-row">
                    <div class="controlled-nodes-stale-link-copy">
                      <strong>{label}</strong>
                      <span class="controlled-nodes-muted">{t('controlled_nodes.stale_link_hint')}</span>
                    </div>
                    <ConfirmButton
                      className="controlled-nodes-revoke-stale-link-btn"
                      confirmClassName="controlled-nodes-revoke-stale-link-btn"
                      testId={`controlled-nodes-revoke-stale-link-${link.ticketId}`}
                      label={isBusy ? t('controlled_nodes.revoke_install_link_pending') : t('controlled_nodes.revoke_install_link')}
                      confirmLabel={t('controlled_nodes.confirm_again')}
                      confirmTitle={t('controlled_nodes.revoke_install_link_confirm')}
                      ariaLabel={isBusy ? t('controlled_nodes.revoke_install_link_pending') : t('controlled_nodes.revoke_install_link')}
                      confirmAriaLabel={t('controlled_nodes.revoke_install_link_confirm')}
                      disabled={Boolean(revokingStaleTicketId)}
                      resetKey={link.ticketId}
                      onConfirm={() => void onRevokeStaleInstallLink(link)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {visibleOses.includes('win') && (
          <div class="controlled-nodes-win-notice" role="note" data-testid="controlled-nodes-win-security-notice">
            <span class="controlled-nodes-win-notice-tag">
              {t('controlled_nodes.win_security_notice_tag')}
            </span>
            <p>{t('controlled_nodes.win_security_notice')}</p>
          </div>
        )}
        {downloadError && <p class="controlled-nodes-error" role="alert">{downloadError}</p>}
      </section>

      <section class="controlled-nodes-section controlled-nodes-usage-section">
        <div class="controlled-nodes-section-heading">
          <h3>{t('controlled_nodes.usage_title')}</h3>
        </div>
        <ol class="controlled-nodes-usage">
          {[
            t('controlled_nodes.usage_step1'),
            t('controlled_nodes.usage_step2'),
            t('controlled_nodes.usage_step3'),
            t('controlled_nodes.usage_step4'),
          ]
            .map((step, index) => (
              <li key={index}>
                <span aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                <p>{step}</p>
              </li>
            ))}
        </ol>
        {visibleOses.length > 0 && (
          <ul class="controlled-nodes-usage-os">
            {usageOsKeys
              .filter(({ os }) => visibleOses.includes(os))
              .map(({ os, commandKey, downloadKey }) => (
                <li key={os}>
                  <div class="controlled-nodes-usage-os-head">
                    <span class="controlled-nodes-usage-os-glyph" aria-hidden="true">
                      {PLATFORM_PRESENTATION[os].glyph}
                    </span>
                    <strong>{PLATFORM_PRESENTATION[os].name}</strong>
                  </div>
                  {/* Two routes, each a full-width row. They used to be two
                      spans dropped into a 64px grid column, which squeezed the
                      text into a ribbon a dozen characters wide. */}
                  {([
                    ['command', commandKey],
                    ['download', downloadKey],
                  ] as const).map(([route, key]) => (
                    <div key={route} class={`controlled-nodes-usage-route is-${route}`}>
                      <span class="controlled-nodes-usage-route-tag">
                        {t(`controlled_nodes.usage_route_${route}`)}
                      </span>
                      <p>{t(key)}</p>
                    </div>
                  ))}
                </li>
              ))}
          </ul>
        )}
      </section>
      </>
      )}

      {sharingMachine && (
        <ShareSessionDialog
          variant="machine"
          fixedTarget={{ kind: 'server', serverId: sharingMachine.serverId }}
          target={{
            serverId: sharingMachine.serverId,
            serverLabel: sharingMachine.displayName,
            sessionName: '',
            tabLabel: sharingMachine.displayName,
          }}
          remoteDesktopAccess={{
            hostId: sharingMachine.remoteDesktopHostId ?? null,
            endpointLabel: sharingMachine.displayName,
          }}
          initialMachineSection={sharingMachineSection}
          onClose={() => setSharingMachine(null)}
          onSharesChanged={() => { void refreshPresence(); }}
        />
      )}

      {manualInstallDialogMachine && (
        <LinuxDesktopManualInstallDialog
          machine={manualInstallDialogMachine}
          onClose={() => setManualInstallDialogMachine(null)}
        />
      )}

      {groupPickerServerId && (() => {
        const groupPickerMachine = machines.find((item) => item.serverId === groupPickerServerId);
        if (!groupPickerMachine) return null;
        const serverPrefix = `${groupPickerMachine.serverId}\u0000`;
        const busyByTeamId: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(busyMachineGroupKeys)) {
          if (v && k.startsWith(serverPrefix)) busyByTeamId[k.slice(serverPrefix.length)] = true;
        }
        const optimisticByTeamId: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(optimisticMachineGroupByKey)) {
          if (k.startsWith(serverPrefix)) optimisticByTeamId[k.slice(serverPrefix.length)] = v;
        }
        return (
          <MachineGroupPickerDialog
            machine={groupPickerMachine}
            scopeArgs={machineScopeArgs(groupPickerMachine.serverId)}
            busyByTeamId={busyByTeamId}
            optimisticByTeamId={optimisticByTeamId}
            toggleError={groupErrorByServerId[groupPickerMachine.serverId] ?? null}
            onToggleGroup={async (teamId, nextChecked) => {
              const targetServerId = groupPickerMachine.serverId;
              const opKey = machineGroupOpKey(targetServerId, teamId);
              if (pendingMachineGroupOpsRef.current.has(opKey)) return;
              pendingMachineGroupOpsRef.current.add(opKey);
              setGroupErrorByServerId((prev) => {
                if (!prev[targetServerId]) return prev;
                const next = { ...prev };
                delete next[targetServerId];
                return next;
              });
              setBusyMachineGroupKeys((prev) => ({ ...prev, [opKey]: true }));
              try {
                await setMachineGroupMembership(
                  targetServerId,
                  teamId,
                  nextChecked,
                  ...machineScopeArgs(targetServerId),
                );
                setOptimisticMachineGroupByKey((prev) => ({ ...prev, [opKey]: nextChecked }));
                const primaryRows = await refreshPresence();
                if (Array.isArray(primaryRows) && primaryRows.some((item) => item.serverId === targetServerId)) {
                  setOptimisticMachineGroupByKey((prev) => {
                    if (!(opKey in prev)) return prev;
                    const next = { ...prev };
                    delete next[opKey];
                    return next;
                  });
                }
              } catch (cause) {
                setGroupErrorByServerId((prev) => ({
                  ...prev,
                  [targetServerId]: formatTeamApiError(cause, t),
                }));
              } finally {
                pendingMachineGroupOpsRef.current.delete(opKey);
                setBusyMachineGroupKeys((prev) => {
                  if (!prev[opKey]) return prev;
                  const next = { ...prev };
                  delete next[opKey];
                  return next;
                });
              }
            }}
            onOpenGroupsTab={() => setTab('teams')}
            onClose={() => {
              const closingServerId = groupPickerMachine.serverId;
              setGroupPickerServerId(null);
              const hasPendingForServer = Array.from(pendingMachineGroupOpsRef.current).some((k) =>
                k.startsWith(serverPrefix),
              );
              if (!hasPendingForServer) {
                setGroupErrorByServerId((prev) => {
                  if (!(closingServerId in prev)) return prev;
                  const next = { ...prev };
                  delete next[closingServerId];
                  return next;
                });
              }
            }}
          />
        );
      })()}

      {localGuestConnect && typeof document !== 'undefined' && createPortal(
        <RemoteDesktopGuestAccess
          standalone={false}
          initialPublicNodeId={localGuestConnect.publicNodeId}
          zIndex={20000}
          onExit={() => {
            setLocalGuestConnect(null);
            void refreshSavedRemoteDevices();
          }}
        />,
        document.body,
      )}
    </div>
  );
}
