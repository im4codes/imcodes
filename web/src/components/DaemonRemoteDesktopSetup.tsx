import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  CONTROLLED_NODE_ARCH_ARM64,
  CONTROLLED_NODE_ARCH_ARMV7,
  CONTROLLED_NODE_OS_LINUX,
} from '@shared/controlled-node-artifacts.js';
import { MACHINE_HOST_LINK_ERROR } from '@shared/machine-reference.js';
import {
  REMOTE_DESKTOP_LOGIN_SCREEN_ERROR,
  REMOTE_DESKTOP_LOGIN_SCREEN_STATE,
  type RemoteDesktopLoginScreenState,
} from '@shared/remote-desktop-login-screen.js';
import {
  ApiError,
  controlledNodeDownloadErrorKey,
  createControlledNodeInstallCommand,
} from '../api.js';
import {
  artifactSelectionKey,
  installMachineRemoteDesktopWorker,
  listAvailableExecutables,
  requestMachineRemoteDesktopPermissions,
  selectPreferredControlledNodeDownloadTargets,
  setMachineExecEnabled,
  setMachineHostServer,
  type ControlledNodeArtifactSelection,
  type ControlledNodeOs,
  type MachineListItem,
} from '../api/machines.js';
import {
  type ConfiguringTrackingMap,
  beginConfiguringRequest,
  canInstallRemoteDesktopWorker,
  confirmConfiguringRequestAccepted,
  failConfiguringRequest,
  isConfiguringRemoteDesktopWorker,
  isControlledNodeUpgrading,
  isRemoteDesktopConfiguringDisplay,
  machineAccessRole,
  needsRemoteDesktopPermission,
  nextConfiguringTrackingDeadlineMs,
  reconcileConfiguringTracking,
  shouldPollConfiguringMachine,
  useControlledNodeUpgradingExpiryTick,
} from '../controlled-node-remote-desktop.js';
import { canOpenRemoteDesktopMachine } from '../remote-desktop-profile.js';
import { copyToClipboardWhenReady } from '../util/clipboard.js';
import './daemon-remote-desktop-setup.css';

const PLATFORM_KEY: Record<ControlledNodeOs, string> = {
  linux: 'remote_desktop.platform_linux',
  mac: 'remote_desktop.platform_mac',
  win: 'remote_desktop.platform_win',
};

/** Why an automatic install did not happen, in the reader's words. */
const AUTO_INSTALL_ERROR_KEY: Record<string, string> = {
  [REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.ADMIN_REQUIRED]: 'remote_desktop.setup_auto_error_admin_required',
  [REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.ELEVATION_DECLINED]: 'remote_desktop.setup_auto_error_elevation_declined',
  [REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.INSTALL_FAILED]: 'remote_desktop.setup_auto_error_install_failed',
  [REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.NOT_BOUND]: 'remote_desktop.setup_auto_error_not_bound',
  [REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.UNSUPPORTED_PLATFORM]: 'remote_desktop.setup_auto_error_unsupported_platform',
};

/** How long the dialog keeps looking for the freshly installed node (15 min covers enrollment). */
const FOLLOW_UP_READ_INTERVAL_MS = 3_000;
const FOLLOW_UP_MAX_READS = 300;
/** Low-frequency poll while an attached node actively reports configuring (Linux apt allows up to 30 min). */
const ACTIVE_CONFIGURING_READ_INTERVAL_MS = 10_000;

/** How to run the copied command on each system (elevation differs). */
const USAGE_KEY: Record<ControlledNodeOs, string> = {
  linux: 'controlled_nodes.usage_linux_command',
  mac: 'controlled_nodes.usage_mac_command',
  win: 'controlled_nodes.usage_win_command',
};

export interface DaemonRemoteDesktopSetupProps {
  /** The daemon whose computer this is about. */
  serverId: string;
  serverName?: string | null;
  machines: readonly MachineListItem[];
  onClose(): void;
  onOpen(machine: MachineListItem): void;
  /** Re-read the machine list after a link, unlink or install changed it. */
  onChanged(): void | Promise<unknown>;
  /**
   * Present when this daemon can install the controlled node on its own
   * computer and the viewer is its owner: one confirmation instead of a
   * command to paste into a terminal there.
   */
  installHere?: {
    state: { state: RemoteDesktopLoginScreenState; error?: string } | null;
    start(): void;
  };
}

/**
 * Remote desktop for a daemon's own computer, when the daemon does not serve
 * it itself (Linux and macOS: the IM.codes controlled node on that computer
 * does).
 *
 * With a node linked to this daemon it shows what that node still needs (a
 * permission, its remote-desktop component, or simply to come online). With
 * none it offers the two ways to get one: an install command minted for this
 * daemon, so the node links itself when it enrolls, or a one-time pick of the
 * already-installed controlled machine that is this computer.
 */
export function DaemonRemoteDesktopSetup({
  serverId,
  serverName,
  machines,
  onClose,
  onOpen,
  onChanged,
  installHere,
}: DaemonRemoteDesktopSetupProps) {
  const { t } = useTranslation();
  const linked = machines.find((machine) => machine.hostServerId === serverId) ?? null;
  useControlledNodeUpgradingExpiryTick(linked ? [linked] : []);
  // Only the owner can link a node, and a node already linked to another
  // daemon is someone else's computer until it is unlinked there.
  const candidates = machines.filter((machine) => (
    machine.nodeId !== undefined
    && machineAccessRole(machine) === 'owner'
    && !machine.hostServerId
  ));

  const [busy, setBusy] = useState<'link' | 'unlink' | 'install' | 'permission' | 'exec' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState('');
  const [targets, setTargets] = useState<ControlledNodeArtifactSelection[]>([]);
  const [targetsLoading, setTargetsLoading] = useState(true);
  const [targetsFailed, setTargetsFailed] = useState(false);
  const [copyingKey, setCopyingKey] = useState<string | null>(null);
  const [copied, setCopied] = useState<ControlledNodeArtifactSelection | null>(null);
  const [confirmingInstall, setConfirmingInstall] = useState(false);
  const [manualRequested, setManualRequested] = useState(false);
  // Set once this dialog's automatic install finished: from then on, whatever
  // the new node still needs -- its remote-desktop component, the Mac's
  // permissions -- is asked for without another click.
  const [followUp, setFollowUp] = useState(false);
  const [configuringTracking, setConfiguringTracking] = useState<ConfiguringTrackingMap>({});
  const configuringRequestSeqRef = useRef(0);
  const refreshInFlightRef = useRef<Promise<unknown> | null>(null);
  const followUpSteps = useRef(new Set<string>());
  const mountedRef = useRef(true);

  useEffect(() => () => { mountedRef.current = false; }, []);

  useEffect(() => {
    if (linked) return;
    let cancelled = false;
    setTargetsLoading(true);
    setTargetsFailed(false);
    listAvailableExecutables()
      .then((availability) => {
        if (cancelled) return;
        setTargets(selectPreferredControlledNodeDownloadTargets(availability));
      })
      .catch(() => { if (!cancelled) setTargetsFailed(true); })
      .finally(() => { if (!cancelled) setTargetsLoading(false); });
    return () => { cancelled = true; };
  }, [linked === null]);

  const autoState = installHere?.state?.state ?? null;
  useEffect(() => {
    if (autoState === REMOTE_DESKTOP_LOGIN_SCREEN_STATE.COMPLETED) setFollowUp(true);
  }, [autoState]);

  // The node enrols a moment after the installer finishes; keep re-reading the
  // list (bounded) until it is linked here and ready to open.
  const linkedReady = linked !== null && canOpenRemoteDesktopMachine(linked);
  const linkedTrackList = linked ? [linked] : [];

  useEffect(() => {
    setConfiguringTracking((prev) => reconcileConfiguringTracking(prev, linkedTrackList));
  }, [linked]);

  const refreshOnce = (): Promise<unknown> | undefined => {
    if (refreshInFlightRef.current) return refreshInFlightRef.current;
    let raw: void | Promise<unknown>;
    try {
      raw = onChanged();
    } catch {
      return undefined;
    }
    if (!raw || typeof (raw as PromiseLike<unknown>).then !== 'function') {
      return undefined;
    }
    const pending = Promise.resolve(raw)
      .catch(() => undefined)
      .finally(() => {
        if (refreshInFlightRef.current === pending) {
          refreshInFlightRef.current = null;
        }
      });
    refreshInFlightRef.current = pending;
    return pending;
  };

  const linkedTracking = linked ? configuringTracking[linked.serverId] : undefined;
  const linkedConfirmedConfiguring = linked !== null && isConfiguringRemoteDesktopWorker(linked);
  const linkedConfiguringDisplay = linked !== null && isRemoteDesktopConfiguringDisplay(linked, linkedTracking);
  const linkedConfiguringPoll = linked !== null && shouldPollConfiguringMachine(linked, linkedTracking);

  useEffect(() => {
    const now = Date.now();
    const nextDeadline = nextConfiguringTrackingDeadlineMs(configuringTracking, now);
    if (nextDeadline === null) {
      setConfiguringTracking((prev) => reconcileConfiguringTracking(prev, linkedTrackList, now));
      return;
    }
    const timer = window.setTimeout(() => {
      if (mountedRef.current) {
        setConfiguringTracking((prev) => reconcileConfiguringTracking(prev, linked ? [linked] : [], Date.now()));
      }
    }, Math.max(50, nextDeadline - now));
    return () => window.clearTimeout(timer);
  }, [configuringTracking, linked]);

  const pollingMode = linkedReady
    ? 'none'
    : linkedConfirmedConfiguring
      ? 'active_configuring'
      : (followUp || linkedConfiguringPoll)
        ? 'bounded_followup'
        : 'none';

  useEffect(() => {
    if (pollingMode === 'none') return;
    if (pollingMode === 'active_configuring') {
      const timer = setInterval(() => {
        void refreshOnce();
      }, ACTIVE_CONFIGURING_READ_INTERVAL_MS);
      return () => clearInterval(timer);
    }
    let reads = 0;
    const timer = setInterval(() => {
      reads += 1;
      if (reads > FOLLOW_UP_MAX_READS) {
        clearInterval(timer);
        return;
      }
      void refreshOnce();
    }, FOLLOW_UP_READ_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [pollingMode]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const run = async (
    kind: NonNullable<typeof busy>,
    action: () => Promise<unknown>,
    failure: (err: unknown) => string,
    targetMachine?: MachineListItem,
  ) => {
    setError(null);
    setBusy(kind);
    const requestId = kind === 'install' && targetMachine
      ? (configuringRequestSeqRef.current += 1)
      : null;
    if (requestId !== null && targetMachine) {
      setConfiguringTracking((prev) => beginConfiguringRequest(prev, targetMachine, requestId));
    }
    try {
      await action();
    } catch (err) {
      if (mountedRef.current) {
        if (requestId !== null && targetMachine) {
          setConfiguringTracking((prev) => failConfiguringRequest(prev, targetMachine.serverId, requestId));
        }
        setError(failure(err));
        setBusy(null);
      }
      return;
    }
    if (mountedRef.current && requestId !== null && targetMachine) {
      setConfiguringTracking((prev) => confirmConfiguringRequestAccepted(prev, targetMachine.serverId, requestId));
    }
    try {
      await onChanged();
    } catch {
      // Transient read failures must not overwrite an accepted install (202)
      // with install_failed; periodic polling keeps refreshing the node state.
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const copyInstallCommand = async (target: ControlledNodeArtifactSelection) => {
    if (copyingKey) return;
    setError(null);
    setCopied(null);
    setCopyingKey(artifactSelectionKey(target));
    try {
      // Engage the clipboard before awaiting the mint: iOS only allows the
      // write while the tap still counts (same as the machine list's button).
      // Minted for this daemon, so the node links itself when it enrolls.
      const pending = createControlledNodeInstallCommand(target, serverId).then((minted) => minted.command);
      const written = new Promise<boolean>((resolve) => {
        copyToClipboardWhenReady(pending, () => resolve(true), () => resolve(false));
      });
      await pending;
      if (!await written) {
        setError(t('controlled_nodes.copy_install_command_clipboard_error'));
        return;
      }
      if (mountedRef.current) setCopied(target);
    } catch (err) {
      const errorKey = controlledNodeDownloadErrorKey(err);
      setError(t(errorKey === 'controlled_nodes.download_error'
        ? 'controlled_nodes.copy_install_command_error'
        : errorKey));
    } finally {
      if (mountedRef.current) setCopyingKey(null);
    }
  };

  // Each follow-up step at most once, with the same calls the buttons below
  // (and the controlled-machine list's permission button) make.
  useEffect(() => {
    if (!followUp || !linked || busy !== null || canOpenRemoteDesktopMachine(linked) || linkedConfiguringDisplay || linkedConfiguringPoll) return;
    const node = linked;
    if (canInstallRemoteDesktopWorker(node) && !followUpSteps.current.has('install')) {
      followUpSteps.current.add('install');
      void run(
        'install',
        () => installMachineRemoteDesktopWorker(node.serverId),
        () => t('remote_desktop.install_failed'),
        node,
      );
    } else if (needsRemoteDesktopPermission(node) && !followUpSteps.current.has('permission')) {
      // Raises the Screen Recording and Accessibility prompts on that Mac.
      followUpSteps.current.add('permission');
      void run(
        'permission',
        () => requestMachineRemoteDesktopPermissions(node.serverId),
        () => t('remote_desktop.request_permission_failed'),
      );
    }
  }, [followUp, linked, busy]);

  const linkedStatus = (node: MachineListItem) => {
    if (canOpenRemoteDesktopMachine(node)) {
      return (
        <button
          type="button"
          class="daemon-rd-setup-primary"
          onClick={() => {
            onOpen(node);
            onClose();
          }}
        >{t('remote_desktop.open')}</button>
      );
    }
    if (needsRemoteDesktopPermission(node)) {
      return (
        <>
          <p class="daemon-rd-setup-note">{t('remote_desktop.macos_screen_recording_guidance')}</p>
          <button
            type="button"
            class="daemon-rd-setup-primary"
            disabled={busy !== null}
            title={t('remote_desktop.request_permission_hint')}
            onClick={() => void run(
              'permission',
              () => requestMachineRemoteDesktopPermissions(node.serverId),
              () => t('remote_desktop.request_permission_failed'),
            )}
          >{busy === 'permission'
            ? t('remote_desktop.requesting_permission')
            : t('remote_desktop.request_permission')}</button>
        </>
      );
    }
    const upgrading = isControlledNodeUpgrading(node);
    if (!node.online) {
      return (
        <p class="daemon-rd-setup-note" role={upgrading ? 'status' : undefined}>
          {t(upgrading ? 'remote_desktop.setup_node_upgrading' : 'remote_desktop.setup_node_offline')}
        </p>
      );
    }
    if (!node.execEnabled) {
      if (machineAccessRole(node) !== 'owner') {
        return <p class="daemon-rd-setup-note">{t('remote_desktop.setup_node_exec_disabled_shared')}</p>;
      }
      return (
        <>
          <p class="daemon-rd-setup-note">{t('remote_desktop.setup_node_exec_disabled')}</p>
          <button
            type="button"
            class="daemon-rd-setup-primary"
            disabled={busy !== null}
            onClick={() => void run(
              'exec',
              () => setMachineExecEnabled(node.serverId, true),
              () => t('remote_desktop.setup_enable_exec_failed'),
            )}
          >{busy === 'exec' ? t('remote_desktop.setup_enabling_exec') : t('remote_desktop.setup_enable_exec')}</button>
        </>
      );
    }
    if (upgrading) {
      return <p class="daemon-rd-setup-note" role="status">{t('remote_desktop.setup_node_upgrading')}</p>;
    }
    if (isRemoteDesktopConfiguringDisplay(node, configuringTracking[node.serverId])) {
      return <p class="daemon-rd-setup-note" role="status">{t('remote_desktop.configuring')}</p>;
    }
    if (canInstallRemoteDesktopWorker(node)) {
      return (
        <button
          type="button"
          class="daemon-rd-setup-primary"
          disabled={busy !== null}
          onClick={() => void run(
            'install',
            () => installMachineRemoteDesktopWorker(node.serverId),
            () => t('remote_desktop.install_failed'),
            node,
          )}
        >{busy === 'install' ? t('remote_desktop.installing') : t('remote_desktop.install_worker')}</button>
      );
    }
    return <p class="daemon-rd-setup-note">{t('remote_desktop.setup_node_unavailable')}</p>;
  };

  const title = t('remote_desktop.setup_title', { server: serverName || serverId });
  return createPortal((
    <div
      class="dialog-overlay daemon-rd-setup-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="daemon-rd-setup-title"
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div class="dialog daemon-rd-setup">
        <div class="dialog-header">
          <h2 id="daemon-rd-setup-title">{title}</h2>
          <button type="button" class="dialog-close" onClick={onClose} aria-label={t('common.close')}>×</button>
        </div>
        <div class="dialog-body">
          <p class="daemon-rd-setup-intro">{t('remote_desktop.setup_intro')}</p>

          {linked ? (
            <section class="daemon-rd-setup-section" data-testid="daemon-rd-setup-linked">
              <h3>{t('remote_desktop.setup_linked_heading')}</h3>
              <div class="daemon-rd-setup-machine">{linked.displayName}</div>
              {linkedStatus(linked)}
              <button
                type="button"
                class="daemon-rd-setup-secondary"
                disabled={busy !== null}
                onClick={() => void run(
                  'unlink',
                  () => setMachineHostServer(linked.serverId, null),
                  () => t('remote_desktop.setup_unlink_failed'),
                )}
              >{t('remote_desktop.setup_unlink')}</button>
            </section>
          ) : (
            <>
              {installHere && (
                <section class="daemon-rd-setup-section" data-testid="daemon-rd-setup-auto-install">
                  <h3>{t('remote_desktop.setup_auto_heading')}</h3>
                  <p class="daemon-rd-setup-note">{t('remote_desktop.setup_auto_hint')}</p>
                  {(() => {
                    const progress = installHere.state?.state;
                    if (progress === REMOTE_DESKTOP_LOGIN_SCREEN_STATE.DOWNLOADING
                      || progress === REMOTE_DESKTOP_LOGIN_SCREEN_STATE.ELEVATING
                      || progress === REMOTE_DESKTOP_LOGIN_SCREEN_STATE.COMPLETED) {
                      return (
                        <p class="daemon-rd-setup-note" role="status">
                          {t(progress === REMOTE_DESKTOP_LOGIN_SCREEN_STATE.DOWNLOADING
                            ? 'remote_desktop.setup_auto_downloading'
                            : progress === REMOTE_DESKTOP_LOGIN_SCREEN_STATE.ELEVATING
                              ? 'remote_desktop.setup_auto_elevating'
                              : 'remote_desktop.setup_auto_completed')}
                        </p>
                      );
                    }
                    if (confirmingInstall) {
                      return (
                        <div class="daemon-rd-setup-link-row">
                          <p class="daemon-rd-setup-note">
                            {t('remote_desktop.setup_auto_confirm', { server: serverName || serverId })}
                          </p>
                          <button
                            type="button"
                            class="daemon-rd-setup-primary"
                            onClick={() => {
                              setConfirmingInstall(false);
                              installHere.start();
                            }}
                          >{t('remote_desktop.setup_auto_confirm_action')}</button>
                          <button
                            type="button"
                            class="daemon-rd-setup-secondary"
                            onClick={() => setConfirmingInstall(false)}
                          >{t('common.cancel')}</button>
                        </div>
                      );
                    }
                    const failure = progress === REMOTE_DESKTOP_LOGIN_SCREEN_STATE.FAILED
                      ? t(AUTO_INSTALL_ERROR_KEY[installHere.state?.error ?? '']
                        ?? 'remote_desktop.setup_auto_error_download_failed')
                      : null;
                    return (
                      <>
                        {failure && <p class="daemon-rd-setup-error" role="alert">{failure}</p>}
                        <button
                          type="button"
                          class="daemon-rd-setup-primary"
                          onClick={() => setConfirmingInstall(true)}
                        >{t(failure ? 'remote_desktop.setup_auto_retry' : 'remote_desktop.setup_auto_action')}</button>
                      </>
                    );
                  })()}
                </section>
              )}
              {installHere && !manualRequested && autoState !== REMOTE_DESKTOP_LOGIN_SCREEN_STATE.FAILED && (
                <button
                  type="button"
                  class="daemon-rd-setup-secondary"
                  onClick={() => setManualRequested(true)}
                >{t('remote_desktop.setup_auto_manual')}</button>
              )}
              {(!installHere || manualRequested || autoState === REMOTE_DESKTOP_LOGIN_SCREEN_STATE.FAILED) && (
              <section class="daemon-rd-setup-section" data-testid="daemon-rd-setup-install">
                <h3>{t('remote_desktop.setup_install_heading')}</h3>
                <p class="daemon-rd-setup-note">{t('remote_desktop.setup_install_hint')}</p>
                {targetsLoading && <p class="daemon-rd-setup-note">{t('controlled_nodes.loading_availability')}</p>}
                {targetsFailed && <p class="daemon-rd-setup-error">{t('controlled_nodes.availability_error')}</p>}
                {targets.map((target) => {
                  const key = artifactSelectionKey(target);
                  const isCopied = copied !== null && artifactSelectionKey(copied) === key;
                  const isAikvmBox = target.os === CONTROLLED_NODE_OS_LINUX && target.arch === CONTROLLED_NODE_ARCH_ARMV7;
                  const isAikvmArm64 = target.os === CONTROLLED_NODE_OS_LINUX && target.arch === CONTROLLED_NODE_ARCH_ARM64;
                  return (
                    <div class="daemon-rd-setup-target" key={key}>
                      <span class="daemon-rd-setup-target-label">
                        <span>{t('controlled_nodes.download_target', { os: t(PLATFORM_KEY[target.os]), arch: target.arch })}</span>
                        {(isAikvmBox || isAikvmArm64) && (
                          <span
                            class="controlled-nodes-edition-badge is-aikvm"
                            data-testid={`daemon-rd-setup-edition-badge-${target.os}-${target.arch}`}
                          >
                            {t(isAikvmBox ? 'controlled_nodes.edition_aikvmbox_armv7' : 'controlled_nodes.edition_aikvm_arm64')}
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        class="daemon-rd-setup-secondary"
                        disabled={copyingKey !== null}
                        aria-live="polite"
                        onClick={() => void copyInstallCommand(target)}
                      >{copyingKey === key
                        ? t('controlled_nodes.copy_install_command_pending')
                        : isCopied
                          ? t('controlled_nodes.copy_install_command_copied')
                          : t('controlled_nodes.copy_install_command')}</button>
                    </div>
                  );
                })}
                {copied && <p class="daemon-rd-setup-note daemon-rd-setup-usage">{t(USAGE_KEY[copied.os])}</p>}
              </section>
              )}

              <section class="daemon-rd-setup-section" data-testid="daemon-rd-setup-link">
                <h3>{t('remote_desktop.setup_link_heading')}</h3>
                <p class="daemon-rd-setup-note">{t('remote_desktop.setup_link_hint')}</p>
                {candidates.length === 0 ? (
                  <p class="daemon-rd-setup-note">{t('remote_desktop.setup_link_none')}</p>
                ) : (
                  <div class="daemon-rd-setup-link-row">
                    <select
                      value={selected}
                      aria-label={t('remote_desktop.setup_link_heading')}
                      onChange={(event) => setSelected((event.currentTarget as HTMLSelectElement).value)}
                    >
                      <option value="">{t('remote_desktop.setup_link_placeholder')}</option>
                      {candidates.map((machine) => (
                        <option key={machine.serverId} value={machine.serverId}>{machine.displayName}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      class="daemon-rd-setup-primary"
                      disabled={!selected || busy !== null}
                      onClick={() => void run(
                        'link',
                        () => setMachineHostServer(selected, serverId),
                        (err) => t(err instanceof ApiError
                          && err.code === MACHINE_HOST_LINK_ERROR.HOST_CONFLICT
                          ? 'remote_desktop.setup_link_conflict'
                          : 'remote_desktop.setup_link_failed'),
                      )}
                    >{t('remote_desktop.setup_link_action')}</button>
                  </div>
                )}
              </section>
            </>
          )}

          {error && <p class="daemon-rd-setup-error" role="alert">{error}</p>}
        </div>
      </div>
    </div>
  ), document.body);
}
