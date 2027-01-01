/**
 * Account-shared MiniCPM-o P2P host selector, existing-service probe/binder,
 * and detached one-click setup wizard embedded inside LiveControlSettingsModal.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  LIVE_CONTROL_P2P_DEFAULT_PORT,
  LIVE_CONTROL_P2P_DEFAULT_WS_PATH,
  type LiveControlSharedHost,
} from '@shared/live-control-p2p.js';
import { liveControlProfileToUpdate } from '@shared/live-control.js';
import {
  LIVE_CONTROL_SETUP_DEFAULT_QUANT,
  LIVE_CONTROL_SETUP_MIRRORS,
  LIVE_CONTROL_SETUP_QUANTS,
  LIVE_CONTROL_SETUP_QUANT_INFO,
  buildMiniCpmOneLineCommand,
  defaultSetupInstallDir,
  normalizeSetupOs,
  type LiveControlSetupAction,
  type LiveControlSetupMirror,
  type LiveControlSetupProbeResult,
  type LiveControlSetupQuant,
} from '@shared/live-control-setup-script.js';
import {
  controlLiveControlSetup,
  deployLiveControlSetup,
  listSharedLiveControlHosts,
  probeLiveControlSetup,
  type LiveControlProfileUpdate,
} from '../api/live-control.js';
import { liveControlFleetRegistry } from '../lib/live-control/fleet-registry.js';
import { liveControlSessionHub, useLiveControlState } from '../lib/live-control/session-hub.js';

const ACTIVE_SETUP_PHASES = new Set([
  'preflight',
  'dependencies',
  'clone',
  'build',
  'download',
  'start',
  'verify',
]);

const POLL_INTERVAL_MS = 4_000;
const MAX_TRANSIENT_POLL_FAILURES = 5;
const PENDING_DEPLOY_STORAGE_KEY = 'imcodes.liveControl.pendingDeploy';

interface PendingDeployRecord {
  serverId: string;
  displayName: string;
  port: number;
  installDir: string;
  deployKey: string;
}

function readPendingDeploy(): PendingDeployRecord | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PENDING_DEPLOY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingDeployRecord>;
    if (
      typeof parsed.serverId === 'string' && parsed.serverId
      && typeof parsed.port === 'number' && Number.isInteger(parsed.port)
      && typeof parsed.installDir === 'string' && parsed.installDir
      && typeof parsed.deployKey === 'string' && parsed.deployKey
    ) {
      return {
        serverId: parsed.serverId,
        displayName: typeof parsed.displayName === 'string' ? parsed.displayName : parsed.serverId,
        port: parsed.port,
        installDir: parsed.installDir,
        deployKey: parsed.deployKey,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writePendingDeploy(rec: PendingDeployRecord | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!rec) window.localStorage.removeItem(PENDING_DEPLOY_STORAGE_KEY);
    else window.localStorage.setItem(PENDING_DEPLOY_STORAGE_KEY, JSON.stringify(rec));
  } catch {
    // Ignore restricted storage.
  }
}

function formatBytesGiB(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '—';
  const gib = bytes / (1024 ** 3);
  return `${gib >= 100 ? Math.round(gib) : gib.toFixed(1)} GB`;
}

function defaultMirrorForLocale(lang: string | undefined): LiveControlSetupMirror {
  return (lang ?? '').toLowerCase().startsWith('zh') ? 'modelscope' : 'huggingface';
}

function makeTargetKey(serverId: string, port: number, installDir: string): string {
  return `${serverId}\0${port}\0${installDir.trim()}`;
}

export interface LiveControlSetupWizardProps {
  onBound?: () => void;
}

export function LiveControlSetupWizard({ onBound }: LiveControlSetupWizardProps = {}) {
  const { t, i18n } = useTranslation();
  const state = useLiveControlState();
  const [hosts, setHosts] = useState<LiveControlSharedHost[]>([]);
  const [hostsLoading, setHostsLoading] = useState(false);
  const [selectedHostId, setSelectedHostId] = useState<string>('');
  const [portInput, setPortInput] = useState(String(LIVE_CONTROL_P2P_DEFAULT_PORT));
  const [installDir, setInstallDir] = useState('');
  const [mirror, setMirror] = useState<LiveControlSetupMirror>(() => defaultMirrorForLocale(i18n.language));
  const [quant, setQuant] = useState<LiveControlSetupQuant>(LIVE_CONTROL_SETUP_DEFAULT_QUANT);
  const [probe, setProbe] = useState<LiveControlSetupProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [controlling, setControlling] = useState<LiveControlSetupAction | null>(null);
  const [binding, setBinding] = useState(false);
  const [copied, setCopied] = useState(false);
  const [deployOpen, setDeployOpen] = useState(false);
  const [wizardError, setWizardError] = useState<string | null>(null);
  const [wizardNotice, setWizardNotice] = useState<string | null>(null);

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const probeReqSeqRef = useRef(0);
  const activeTargetKeyRef = useRef('');
  const transientPollFailuresRef = useRef(0);
  const pendingDeployRef = useRef<PendingDeployRecord | null>(readPendingDeploy());
  const autoBoundKeysRef = useRef(new Set<string>());
  const hostsRef = useRef<LiveControlSharedHost[]>([]);
  hostsRef.current = hosts;

  const selectedHost = hosts.find((h) => h.serverId === selectedHostId) ?? null;
  const hostOs = normalizeSetupOs(selectedHost?.os);
  const effectiveDir = installDir.trim() || defaultSetupInstallDir(hostOs);
  const parsedPort = Number(portInput);
  const effectivePort = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
    ? parsedPort
    : LIVE_CONTROL_P2P_DEFAULT_PORT;
  const currentTargetKey = selectedHostId ? makeTargetKey(selectedHostId, effectivePort, effectiveDir) : '';
  activeTargetKeyRef.current = currentTargetKey;

  const oneLineCommand = (() => {
    try {
      return buildMiniCpmOneLineCommand({
        os: hostOs,
        mirror,
        quant,
        installDir: effectiveDir,
        port: effectivePort,
      });
    } catch {
      return buildMiniCpmOneLineCommand({ os: hostOs, mirror, quant, port: LIVE_CONTROL_P2P_DEFAULT_PORT });
    }
  })();

  const clearPollTimer = () => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const invalidateProbe = () => {
    probeReqSeqRef.current += 1;
    clearPollTimer();
    transientPollFailuresRef.current = 0;
    setProbe(null);
    setProbing(false);
    setWizardError(null);
    setWizardNotice(null);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      probeReqSeqRef.current += 1;
      clearPollTimer();
    };
  }, []);

  const bindHostAsSharedP2p = async (
    targetHost: Pick<LiveControlSharedHost, 'serverId' | 'displayName'>,
    port: number,
  ): Promise<boolean> => {
    const curState = liveControlFleetRegistry.getState();
    if (!curState.configLoaded) {
      setWizardError(t('live_control.settings_save_failed'));
      return false;
    }
    setBinding(true);
    setWizardError(null);
    const existing = curState.profiles.find(
      (p) => p.transport === 'p2p' && p.hostServerId === targetHost.serverId,
    );
    const profileId = existing?.id ?? `lc_p2p_${targetHost.serverId.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 32)}`;
    const nextProfile: LiveControlProfileUpdate = {
      ...(existing ? liveControlProfileToUpdate(existing) : {}),
      id: profileId,
      name: `${targetHost.displayName} (P2P)`,
      provider: 'minicpm-o',
      model: existing?.model ?? 'MiniCPM-o-5.5',
      voice: existing?.voice ?? null,
      speed: existing?.speed ?? 1,
      extraConfig: existing?.extraConfig ?? null,
      transport: 'p2p',
      hostServerId: targetHost.serverId,
      hostDisplayName: targetHost.displayName,
      localPort: port,
      wsPath: existing?.wsPath ?? LIVE_CONTROL_P2P_DEFAULT_WS_PATH,
    };
    const merged: LiveControlProfileUpdate[] = curState.profiles.map((p) => (
      p.id === profileId ? nextProfile : liveControlProfileToUpdate(p)
    ));
    if (!merged.some((p) => p.id === profileId)) {
      merged.unshift(nextProfile);
    }
    const res = await liveControlSessionHub.saveConfig({
      activeProfileId: profileId,
      profiles: merged,
    });
    if (!mountedRef.current) return false;
    setBinding(false);
    if (!res.ok) {
      setWizardError(res.error || t('live_control.settings_save_failed'));
      return false;
    }
    setWizardNotice(t('live_control.setup_bound_success', { host: targetHost.displayName }));
    onBound?.();
    return true;
  };

  const runProbe = async (
    targetId: string,
    port: number,
    dir: string,
    silent = false,
  ) => {
    if (!targetId) return;
    const myReqSeq = probeReqSeqRef.current + 1;
    probeReqSeqRef.current = myReqSeq;
    const expectedKey = makeTargetKey(targetId, port, dir);
    if (!silent) {
      setProbing(true);
      setWizardError(null);
      setWizardNotice(null);
    }
    try {
      const res = await probeLiveControlSetup(targetId, { port, installDir: dir });
      if (
        !mountedRef.current
        || myReqSeq !== probeReqSeqRef.current
        || activeTargetKeyRef.current !== expectedKey
      ) {
        return;
      }
      transientPollFailuresRef.current = 0;
      setProbe(res.probe);
      setWizardError(null);

      const pending = pendingDeployRef.current;
      const matchesPending = Boolean(
        pending
        && pending.serverId === targetId
        && pending.port === port
        && pending.installDir.trim() === dir.trim(),
      );
      const isReadyHealthy = res.probe.health.ok
        && res.probe.health.workers !== null && res.probe.health.workers >= 1
        && (!res.probe.setupState || res.probe.setupState.phase === 'ready');

      if (res.probe.setupState && ACTIVE_SETUP_PHASES.has(res.probe.setupState.phase)) {
        clearPollTimer();
        pollTimerRef.current = setTimeout(() => {
          void runProbe(targetId, port, dir, true);
        }, POLL_INTERVAL_MS);
        return;
      }

      clearPollTimer();
      // Auto-bind EXACTLY ONCE when a user-initiated pending deploy completes healthy on a P2P-capable host.
      if (matchesPending && pending && isReadyHealthy && !autoBoundKeysRef.current.has(pending.deployKey)) {
        const hostObj = hostsRef.current.find((h) => h.serverId === targetId);
        if (hostObj?.p2pSupported) {
          if (!liveControlFleetRegistry.getState().configLoaded) {
            pollTimerRef.current = setTimeout(() => {
              void runProbe(targetId, port, dir, true);
            }, POLL_INTERVAL_MS);
            return;
          }
          autoBoundKeysRef.current.add(pending.deployKey);
          const ok = await bindHostAsSharedP2p(hostObj, port);
          if (ok) {
            pendingDeployRef.current = null;
            writePendingDeploy(null);
          } else {
            autoBoundKeysRef.current.delete(pending.deployKey);
          }
        }
      } else if (matchesPending && res.probe.setupState?.phase === 'failed') {
        pendingDeployRef.current = null;
        writePendingDeploy(null);
      }
    } catch (err) {
      if (
        !mountedRef.current
        || myReqSeq !== probeReqSeqRef.current
        || activeTargetKeyRef.current !== expectedKey
      ) {
        return;
      }
      clearPollTimer();
      const msg = err instanceof Error ? err.message : t('live_control.setup_probe_failed');
      const pending = pendingDeployRef.current;
      const matchesPending = Boolean(
        pending
        && pending.serverId === targetId
        && pending.port === port
        && pending.installDir.trim() === dir.trim(),
      );
      if (silent && matchesPending && transientPollFailuresRef.current < MAX_TRANSIENT_POLL_FAILURES) {
        transientPollFailuresRef.current += 1;
        setWizardNotice(t('live_control.setup_poll_retrying', {
          defaultValue: 'Status check interrupted — retrying…',
        }));
        pollTimerRef.current = setTimeout(() => {
          void runProbe(targetId, port, dir, true);
        }, POLL_INTERVAL_MS);
      } else {
        setWizardError(msg);
      }
    } finally {
      if (mountedRef.current && !silent && myReqSeq === probeReqSeqRef.current) {
        setProbing(false);
      }
    }
  };

  const refreshHosts = async () => {
    setHostsLoading(true);
    setWizardError(null);
    try {
      const list = await listSharedLiveControlHosts();
      if (!mountedRef.current) return;
      hostsRef.current = list;
      setHosts(list);
      const pending = pendingDeployRef.current;
      const currentBound = state.profiles.find((p) => p.id === state.activeProfileId && p.transport === 'p2p')?.hostServerId;
      let nextSelected = selectedHostId;
      if (!nextSelected || !list.some((h) => h.serverId === nextSelected)) {
        if (pending && list.some((h) => h.serverId === pending.serverId)) {
          nextSelected = pending.serverId;
          setPortInput(String(pending.port));
          setInstallDir(pending.installDir);
          setDeployOpen(true);
        } else if (currentBound && list.some((h) => h.serverId === currentBound)) {
          nextSelected = currentBound;
        } else {
          const preferred = list.find((h) => h.online && h.p2pSupported) ?? list.find((h) => h.online) ?? list[0];
          nextSelected = preferred?.serverId ?? '';
        }
        setSelectedHostId(nextSelected);
      }
      // Resume polling automatically if modal was reopened while a deploy is pending.
      if (pending && pending.serverId === nextSelected) {
        activeTargetKeyRef.current = makeTargetKey(pending.serverId, pending.port, pending.installDir);
        void runProbe(pending.serverId, pending.port, pending.installDir, true);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setWizardError(err instanceof Error ? err.message : t('live_control.setup_hosts_load_failed'));
    } finally {
      if (mountedRef.current) setHostsLoading(false);
    }
  };

  useEffect(() => {
    void refreshHosts();
  }, []);

  const handleSelectHost = (serverId: string) => {
    invalidateProbe();
    setSelectedHostId(serverId);
  };

  const handlePortChange = (value: string) => {
    invalidateProbe();
    setPortInput(value);
  };

  const handleInstallDirChange = (value: string) => {
    invalidateProbe();
    setInstallDir(value);
  };

  const handleBindSharedP2p = async () => {
    if (!selectedHost) return;
    await bindHostAsSharedP2p(selectedHost, effectivePort);
  };

  const handleDeploy = async () => {
    if (!selectedHost) return;
    setDeploying(true);
    setDeployOpen(true);
    setWizardError(null);
    setWizardNotice(null);
    try {
      await deployLiveControlSetup(selectedHost.serverId, {
        mirror,
        quant,
        installDir: effectiveDir,
        port: effectivePort,
      });
      if (!mountedRef.current) return;
      const rec: PendingDeployRecord = {
        serverId: selectedHost.serverId,
        displayName: selectedHost.displayName,
        port: effectivePort,
        installDir: effectiveDir,
        deployKey: `${selectedHost.serverId}:${effectivePort}:${Date.now()}`,
      };
      pendingDeployRef.current = rec;
      writePendingDeploy(rec);
      transientPollFailuresRef.current = 0;
      setWizardNotice(t('live_control.setup_deploy_started'));
      void runProbe(selectedHost.serverId, effectivePort, effectiveDir, true);
    } catch (err) {
      if (!mountedRef.current) return;
      setWizardError(err instanceof Error ? err.message : t('live_control.setup_deploy_failed'));
    } finally {
      if (mountedRef.current) setDeploying(false);
    }
  };

  const handleControl = async (action: LiveControlSetupAction) => {
    if (!selectedHost) return;
    setControlling(action);
    setWizardError(null);
    setWizardNotice(null);
    try {
      const targetId = selectedHost.serverId;
      const targetPort = effectivePort;
      const targetDir = effectiveDir;
      const expectedKey = makeTargetKey(targetId, targetPort, targetDir);
      const res = await controlLiveControlSetup(targetId, {
        action,
        installDir: targetDir,
        port: targetPort,
      });
      if (!mountedRef.current || activeTargetKeyRef.current !== expectedKey) return;
      setProbe((prev) => (prev ? { ...prev, health: res.control.health } : prev));
      void runProbe(targetId, targetPort, targetDir, true);
    } catch (err) {
      if (!mountedRef.current) return;
      setWizardError(err instanceof Error ? err.message : t('live_control.setup_control_failed'));
    } finally {
      if (mountedRef.current) setControlling(null);
    }
  };

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(oneLineCommand);
      setCopied(true);
      setTimeout(() => {
        if (mountedRef.current) setCopied(false);
      }, 2_000);
    } catch {
      setWizardError(t('live_control.setup_copy_failed'));
    }
  };

  const setupState = probe?.setupState ?? null;
  const setupActive = Boolean(setupState && ACTIVE_SETUP_PHASES.has(setupState.phase));
  const canRemoteExec = Boolean(selectedHost?.online && selectedHost.execEnabled);
  const needsUpgrade = Boolean(selectedHost && !selectedHost.p2pSupported);

  return (
    <section class="live-control-setup-wizard" aria-label={t('live_control.setup_title')}>
      <div class="live-control-setup-header">
        <div>
          <strong class="live-control-setup-title">{t('live_control.setup_title')}</strong>
          <p class="live-control-muted">{t('live_control.setup_subtitle')}</p>
        </div>
        <button
          type="button"
          class="live-control-btn"
          disabled={hostsLoading}
          onClick={() => { void refreshHosts(); }}
        >
          {hostsLoading ? t('live_control.setup_refreshing') : t('live_control.setup_refresh_hosts')}
        </button>
      </div>

      <div class="live-control-setup-host-row">
        <label class="live-control-field live-control-setup-host-select">
          <span>{t('live_control.setup_select_host')}</span>
          <select
            value={selectedHostId}
            onChange={(e) => handleSelectHost((e.currentTarget as HTMLSelectElement).value)}
          >
            {hosts.length === 0 && (
              <option value="">{t('live_control.setup_no_hosts')}</option>
            )}
            {hosts.map((host) => (
              <option key={host.serverId} value={host.serverId}>
                {host.displayName} ({host.os || 'unknown'}) {host.online ? '●' : '○'}
              </option>
            ))}
          </select>
        </label>

        <button
          type="button"
          class="live-control-btn is-primary"
          disabled={!canRemoteExec || probing}
          onClick={() => { void runProbe(selectedHostId, effectivePort, effectiveDir); }}
        >
          {probing ? t('live_control.setup_probing') : t('live_control.setup_probe_btn')}
        </button>
      </div>

      {selectedHost && (
        <div class="live-control-setup-badges">
          <span class={`live-control-setup-badge${selectedHost.online ? ' is-ok' : ' is-warn'}`}>
            {t(selectedHost.online ? 'live_control.setup_badge_online' : 'live_control.setup_badge_offline')}
          </span>
          <span class={`live-control-setup-badge${selectedHost.p2pSupported ? ' is-ok' : ' is-warn'}`}>
            {t(selectedHost.p2pSupported ? 'live_control.setup_badge_p2p' : 'live_control.setup_badge_upgrade')}
          </span>
          <span class={`live-control-setup-badge${selectedHost.execEnabled ? ' is-ok' : ' is-warn'}`}>
            {t(selectedHost.execEnabled ? 'live_control.setup_badge_exec' : 'live_control.setup_badge_no_exec')}
          </span>
        </div>
      )}

      {needsUpgrade && (
        <p class="live-control-setup-note is-warn">{t('live_control.setup_upgrade_hint')}</p>
      )}

      {selectedHost && !selectedHost.execEnabled && (
        <p class="live-control-setup-note is-warn">{t('live_control.setup_exec_disabled_hint')}</p>
      )}

      {probe && (
        <div class="live-control-setup-probe-card">
          <div class="live-control-setup-hw-grid">
            <div>
              <span class="live-control-setup-label">{t('live_control.setup_hw_os')}</span>
              <strong>{probe.hardware.os}/{probe.hardware.arch}</strong>
            </div>
            <div>
              <span class="live-control-setup-label">{t('live_control.setup_hw_gpu')}</span>
              <strong>{probe.hardware.gpu || probe.hardware.cpu || probe.hardware.accelerator}</strong>
            </div>
            <div>
              <span class="live-control-setup-label">{t('live_control.setup_hw_ram')}</span>
              <strong>{formatBytesGiB(probe.hardware.memoryBytes)}</strong>
            </div>
            <div>
              <span class="live-control-setup-label">{t('live_control.setup_hw_disk')}</span>
              <strong>{formatBytesGiB(probe.hardware.diskFreeBytes)}</strong>
            </div>
          </div>

          <div class="live-control-setup-health-row">
            <span class={`live-control-setup-badge${probe.health.ok ? ' is-ok' : ' is-muted'}`}>
              {probe.health.ok
                ? t('live_control.setup_health_ready', {
                    port: probe.port,
                    workers: probe.health.availableWorkers ?? probe.health.workers ?? 1,
                  })
                : t('live_control.setup_health_offline', { port: probe.port })}
            </span>

            <div class="live-control-setup-health-actions">
              {probe.health.ok && selectedHost?.p2pSupported && (
                <button
                  type="button"
                  class="live-control-btn is-primary"
                  disabled={binding || !state.configLoaded}
                  onClick={() => { void handleBindSharedP2p(); }}
                >
                  {binding ? t('common.saving') : t('live_control.setup_bind_p2p_btn')}
                </button>
              )}
              {canRemoteExec && (
                <>
                  <button
                    type="button"
                    class="live-control-btn"
                    disabled={controlling !== null}
                    onClick={() => { void handleControl(probe.health.ok ? 'restart' : 'start'); }}
                  >
                    {t(probe.health.ok ? 'live_control.setup_restart' : 'live_control.setup_start')}
                  </button>
                  {probe.health.ok && (
                    <button
                      type="button"
                      class="live-control-btn"
                      disabled={controlling !== null}
                      onClick={() => { void handleControl('stop'); }}
                    >
                      {t('live_control.setup_stop')}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {setupState && (
        <div class="live-control-setup-progress" aria-live="polite">
          <div class="live-control-setup-progress-head">
            <strong>{t(`live_control.setup_phase_${setupState.phase}`, { defaultValue: setupState.phase })}</strong>
            <span>{Math.max(0, Math.min(100, setupState.percent))}%</span>
          </div>
          <div class="live-control-setup-progress-track">
            <div
              class={`live-control-setup-progress-fill${setupState.phase === 'failed' ? ' is-error' : (setupState.phase === 'ready' ? ' is-ok' : '')}`}
              style={{ transform: `scaleX(${Math.max(0, Math.min(1, setupState.percent / 100)).toFixed(3)})` }}
            />
          </div>
          <p class="live-control-muted">{setupState.error || setupState.message}</p>
          {probe?.logTail && probe.logTail.length > 0 && (
            <pre class="live-control-setup-log">{probe.logTail.slice(-12).join('\n')}</pre>
          )}
        </div>
      )}

      <details
        class="live-control-setup-deploy-details"
        open={deployOpen || setupActive}
        onToggle={(e) => setDeployOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary class="live-control-advanced-summary">{t('live_control.setup_deploy_section')}</summary>
        <div class="live-control-setup-deploy-body">
          <div class="live-control-form-row">
            <label class="live-control-field">
              <span>{t('live_control.setup_mirror')}</span>
              <select
                value={mirror}
                onChange={(e) => setMirror((e.currentTarget as HTMLSelectElement).value as LiveControlSetupMirror)}
              >
                {LIVE_CONTROL_SETUP_MIRRORS.map((m) => (
                  <option key={m} value={m}>{t(`live_control.setup_mirror_${m}`)}</option>
                ))}
              </select>
            </label>
            <label class="live-control-field">
              <span>{t('live_control.setup_quant')}</span>
              <select
                value={quant}
                onChange={(e) => setQuant((e.currentTarget as HTMLSelectElement).value as LiveControlSetupQuant)}
              >
                {LIVE_CONTROL_SETUP_QUANTS.map((q) => (
                  <option key={q} value={q}>
                    {q} (~{LIVE_CONTROL_SETUP_QUANT_INFO[q].approxGb}GB)
                  </option>
                ))}
              </select>
            </label>
            <label class="live-control-field is-narrow">
              <span>{t('live_control.setup_port')}</span>
              <input
                type="number"
                min="1"
                max="65535"
                value={portInput}
                onInput={(e) => handlePortChange((e.currentTarget as HTMLInputElement).value)}
              />
            </label>
          </div>

          <label class="live-control-field">
            <span>{t('live_control.setup_install_dir')}</span>
            <input
              type="text"
              placeholder={defaultSetupInstallDir(hostOs)}
              value={installDir}
              onInput={(e) => handleInstallDirChange((e.currentTarget as HTMLInputElement).value)}
            />
          </label>

          <div class="live-control-setup-deploy-actions">
            <button
              type="button"
              class="live-control-btn is-primary"
              disabled={!canRemoteExec || deploying || setupActive}
              onClick={() => { void handleDeploy(); }}
            >
              {deploying || setupActive
                ? t('live_control.setup_deploying')
                : t('live_control.setup_deploy_btn')}
            </button>
            <button
              type="button"
              class="live-control-btn"
              onClick={() => { void handleCopyCommand(); }}
            >
              {t(copied ? 'live_control.setup_copied' : 'live_control.setup_copy_cmd')}
            </button>
          </div>

          <code class="live-control-setup-cmd" title={oneLineCommand}>{oneLineCommand}</code>
        </div>
      </details>

      {wizardNotice && <p class="live-control-setup-notice" role="status">{wizardNotice}</p>}
      {wizardError && <p class="live-control-error" role="alert">{wizardError}</p>}
    </section>
  );
}
