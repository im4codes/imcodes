import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { LiveControlTargetDescriptor, LiveControlViewMode } from '@shared/live-control.js';
import { LIVE_CONTROL_P2P_ERROR } from '@shared/live-control-p2p.js';
import { getPcAppBridge, isPcAppDesktop } from '../native-platform.js';
import { canUseLocalLiveControl } from '../lib/live-control/capabilities.js';
import { liveControlFleetRegistry } from '../lib/live-control/fleet-registry.js';
import {
  liveControlSessionHub,
  useLiveControlMicLevel,
  useLiveControlState,
  useLiveControlTargets,
} from '../lib/live-control/session-hub.js';
import { LiveChatMediaButtons, LiveChatMediaPreview } from './LiveChatMediaControls.js';
import { isSameBoundChatIdentity } from '../lib/live-control/brain-bridge.js';

const WALL_VIEW_MODES: readonly LiveControlViewMode[] = ['wall_grid', 'single', 'carousel'];
const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 48;

function localizeReason(t: (key: string, params?: Record<string, string | number>) => string, raw: string): string {
  const key = `live_control.reason_${raw}`;
  const translated = t(key);
  return translated === key ? t('live_control.reason_generic', { code: raw }) : translated;
}

function formatStructuredParams(
  t: (key: string, params?: Record<string, string | number>) => string,
  params?: Record<string, string | number>,
): Record<string, string | number> | undefined {
  if (!params) return undefined;
  const next: Record<string, string | number> = { ...params };
  if (typeof next.actionKind === 'string') {
    if (next.actionKind === 'batch') {
      next.action = t('live_control.action_batch', { count: next.batchCount ?? 0 });
    } else {
      const label = t(`live_control.action_${next.actionKind}`, { defaultValue: next.actionKind });
      next.action = next.detail !== undefined && next.detail !== ''
        ? `${label}(${next.detail})`
        : label;
    }
  }
  if (typeof next.mode === 'string') {
    next.mode = t(`live_control.view_${next.mode}`, { defaultValue: next.mode });
  }
  if (typeof next.error === 'string' && next.error) {
    next.error = localizeReason(t, next.error);
  }
  return next;
}

function formatTargetOptionLabel(
  target: LiveControlTargetDescriptor,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (target.selector === '#0') {
    return target.name === '#0' ? t('live_control.this_computer') : target.name;
  }
  if (/^#\d+$/.test(target.selector)) {
    return `${target.selector} ${target.name}`;
  }
  return target.name;
}

function isScrollNearBottom(el: HTMLDivElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
}

/**
 * Isolated leaf subscriber for 10Hz mic input levels so level updates never
 * trigger LiveControlDock or App() rerenders.
 */
function LiveControlMicMeter({ muted, speaking }: { muted: boolean; speaking: boolean }) {
  const { t } = useTranslation();
  const mic = useLiveControlMicLevel();
  const active = !muted && mic.capturing;
  const scaleX = active ? Math.max(0.06, Math.min(1, mic.level)) : 0;
  const label = muted
    ? t('live_control.mic_muted')
    : (speaking ? t('live_control.mic_speaking') : t('live_control.mic_listening'));
  const stateClass = muted ? 'is-muted' : (active ? 'is-active' : 'is-gated');
  return (
    <div class={`live-control-mic-meter ${stateClass}`} aria-label={label} title={label}>
      <span class="live-control-mic-dot" aria-hidden="true" />
      <span class="live-control-mic-track" aria-hidden="true">
        <span
          class="live-control-mic-fill"
          style={{ transform: `scaleX(${scaleX.toFixed(3)}) translateZ(0)` }}
        />
      </span>
      <span class="live-control-mic-label">{label}</span>
    </div>
  );
}

export function LiveControlDock() {
  const { t } = useTranslation();
  const state = useLiveControlState();
  const targets = useLiveControlTargets();
  const [logExpanded, setLogExpanded] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const transcriptScrollRef = useRef<HTMLDivElement | null>(null);
  const actionScrollRef = useRef<HTMLDivElement | null>(null);
  const transcriptPinnedRef = useRef(true);
  const actionPinnedRef = useRef(true);
  const wasDrawerVisibleRef = useRef(false);

  const isActiveCall = state.connectionState === 'connected' || state.connectionState === 'connecting';
  const isReconnecting = state.connectionState === 'connecting' && state.connectionDetail === 'reconnecting';
  const hasLogs = state.transcript.length > 0 || state.actionLog.length > 0;
  const canShowLog = isActiveCall || hasLogs;
  const effectiveLogExpanded = logExpanded && canShowLog;
  const drawerVisible = state.open && effectiveLogExpanded;
  const lastTranscript = state.transcript.length > 0
    ? state.transcript[state.transcript.length - 1]
    : null;
  const lastTranscriptId = lastTranscript?.id ?? '';
  const lastTranscriptTextLen = lastTranscript?.text.length ?? 0;
  const lastAction = state.actionLog.length > 0
    ? state.actionLog[state.actionLog.length - 1]
    : null;
  const lastActionId = lastAction?.id ?? '';

  useEffect(() => {
    if ((!state.open || !canShowLog) && logExpanded) {
      setLogExpanded(false);
    }
  }, [state.open, canShowLog, logExpanded]);

  useEffect(() => {
    if (!state.open || effectiveLogExpanded) {
      setMobileMenuOpen(false);
    }
  }, [state.open, effectiveLogExpanded]);

  useEffect(() => {
    if (drawerVisible && !wasDrawerVisibleRef.current) {
      transcriptPinnedRef.current = true;
      actionPinnedRef.current = true;
      if (transcriptScrollRef.current) {
        transcriptScrollRef.current.scrollTop = transcriptScrollRef.current.scrollHeight;
      }
      if (actionScrollRef.current) {
        actionScrollRef.current.scrollTop = actionScrollRef.current.scrollHeight;
      }
    }
    wasDrawerVisibleRef.current = drawerVisible;
  }, [drawerVisible]);

  useEffect(() => {
    if (!drawerVisible || !transcriptPinnedRef.current) return;
    const el = transcriptScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [drawerVisible, state.transcript.length, lastTranscriptId, lastTranscriptTextLen]);

  useEffect(() => {
    if (!drawerVisible || !actionPinnedRef.current) return;
    const el = actionScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [drawerVisible, state.actionLog.length, lastActionId]);

  if (!state.open) return null;

  const canLocal = canUseLocalLiveControl();
  const isPcApp = isPcAppDesktop();
  const connected = state.connectionState === 'connected';
  const isLocalContext = canLocal && state.entryContext === 'local' && state.viewMode === 'local';
  const isWallContext = state.entryContext === 'wall';
  const isChatContext = state.entryContext === 'chat';
  const isSingleRemoteContext = !isLocalContext && !isWallContext && !isChatContext;
  const showRebindButton = isChatContext
    && Boolean(state.currentChatSessionName)
    && Boolean(state.boundChatSession)
    && !isSameBoundChatIdentity(state.boundChatSession, {
      sessionName: state.currentChatSessionName,
      serverId: state.currentChatServerId,
      externalRelayOrigin: state.currentChatExternalRelayOrigin,
      accountUserId: state.currentChatAccountUserId,
      shareTargetKey: state.currentChatShareTargetKey,
    });
  const showLogToggle = canShowLog;
  const showInterrupt = isActiveCall && state.assistantSpeaking;
  const showSettings = true;
  const hasSecondaryControls = isWallContext || showInterrupt || showLogToggle || showSettings;
  const showUnconfiguredHint = state.configLoaded && state.profiles.length === 0 && !isActiveCall;
  const showBusyTakeover = Boolean(
    state.busyTakeoverPending && state.lastError === LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY,
  );
  const routeBadgeLabel = isActiveCall && state.activeRouteKind === 'direct'
    ? t('live_control.route_p2p')
    : (isActiveCall && state.activeRouteKind === 'relay' ? t('live_control.route_relay') : null);
  const canInstallLocalNode = Boolean(
    isLocalContext
    && getPcAppBridge()?.localNode?.installThisComputer
    && state.localNodeStatus?.canInstallThisComputer
    && !state.hasLocalTarget,
  );

  const visibleTargets = canLocal
    ? targets
    : targets.filter((item) => item.selector !== '#0');

  const focusedTarget = state.focusedTargetId
    ? targets.find((item) => item.id === state.focusedTargetId)
    : undefined;
  const focusedHostLabel = isChatContext
    ? (state.boundChatSession?.label ?? null)
    : (isLocalContext
      ? t('live_control.this_computer')
      : (focusedTarget
          ? (focusedTarget.selector === '#0' && focusedTarget.name === '#0'
              ? t('live_control.this_computer')
              : focusedTarget.name)
          : null));

  const showHostBadge = (isSingleRemoteContext || isLocalContext || isChatContext) && Boolean(focusedHostLabel);

  const statusLabel = (() => {
    switch (state.connectionState) {
      case 'connecting':
        return state.connectionDetail === 'reconnecting'
          ? t('live_control.status_reconnecting')
          : t('live_control.status_connecting');
      case 'connected':
        return state.assistantSpeaking
          ? t('live_control.status_speaking')
          : t('live_control.status_connected');
      case 'error':
        return t('live_control.status_error');
      case 'disconnected':
        return t('live_control.status_disconnected');
      default:
        return t('live_control.status_idle');
    }
  })();

  const handleViewChange = (mode: LiveControlViewMode) => {
    liveControlSessionHub.switchView(mode);
  };

  return (
    <aside
      class={`live-control-dock${mobileMenuOpen && hasSecondaryControls ? ' is-mobile-menu-open' : ''}${showHostBadge ? ' has-host-badge' : ''}${isReconnecting ? ' is-reconnecting' : ''}`}
      data-state={state.connectionState}
      data-view-mode={state.viewMode}
      data-entry-context={state.entryContext}
      aria-label={t('live_control.title')}
    >
      <div class="live-control-dock-row">
        <div class="live-control-main-info">
          <div class="live-control-brand">
            <span class={`live-control-dot is-${state.connectionState}`} aria-hidden="true" />
            <strong>{t('live_control.title')}</strong>
            <span class="live-control-status-text">{statusLabel}</span>
          </div>

          {showHostBadge && focusedHostLabel && (
            <span class="live-control-host-badge" title={focusedHostLabel}>
              {focusedHostLabel}
            </span>
          )}

          {routeBadgeLabel && (
            <span
              class={`live-control-route-pill${state.activeRouteKind === 'direct' ? ' is-direct' : ' is-relay'}`}
              title={t(state.activeRouteKind === 'direct' ? 'live_control.route_p2p_hint' : 'live_control.route_relay_hint')}
            >
              {routeBadgeLabel}
            </span>
          )}

          {isChatContext && state.chatBoundSessionBusy && (
            <span class="live-chat-bound-busy-pill" data-testid="live-chat-bound-busy-pill">
              {t('live_control.chat_session_working')}
            </span>
          )}

          {showRebindButton && state.currentChatSessionName && (
            <button
              type="button"
              class="live-chat-rebind-btn"
              data-testid="live-chat-rebind-btn"
              onClick={() => {
                liveControlSessionHub.rebindChatSession(
                  state.currentChatSessionName!,
                  state.currentChatSessionLabel ?? state.currentChatSessionName!,
                  state.currentChatServerId
                    ? {
                        accountScope: liveControlFleetRegistry.getAccountScope(),
                        serverId: state.currentChatServerId,
                        externalRelayOrigin: state.currentChatExternalRelayOrigin ?? null,
                        accountUserId: state.currentChatAccountUserId ?? null,
                        shareTargetKey: state.currentChatShareTargetKey ?? 'owned',
                      }
                    : null,
                );
              }}
            >
              {t('live_control.chat_rebind_btn', {
                session: state.currentChatSessionLabel || state.currentChatSessionName,
              })}
            </button>
          )}
        </div>

        <div class="live-control-actions">
          {hasSecondaryControls && (
            <div class="live-control-secondary-controls" id="live-control-secondary-menu">
              {isWallContext && (
                <div class="live-control-wall-controls">
                  <div class="live-control-view-pills" role="tablist" aria-label={t('live_control.view_mode_label')}>
                    {WALL_VIEW_MODES.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        role="tab"
                        aria-selected={state.viewMode === mode}
                        class={`live-control-pill${state.viewMode === mode ? ' is-active' : ''}`}
                        onClick={() => handleViewChange(mode)}
                      >
                        {t(`live_control.view_${mode}`)}
                      </button>
                    ))}
                  </div>

                  <select
                    class="live-control-target-select"
                    aria-label={t('live_control.target_label')}
                    value={state.focusedTargetId ?? ''}
                    onChange={(e) => {
                      const val = (e.currentTarget as HTMLSelectElement).value;
                      if (val) liveControlSessionHub.switchView('single', val);
                    }}
                  >
                    {!(state.viewMode === 'single' && state.focusedTargetId) && (
                      <option value="">{t('live_control.target_auto')}</option>
                    )}
                    {visibleTargets.map((target) => (
                      <option key={target.id} value={target.id}>
                        {formatTargetOptionLabel(target, t)}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {showInterrupt && (
                <button
                  type="button"
                  class="live-control-btn live-control-order-secondary"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    liveControlSessionHub.interruptSpeech();
                  }}
                >
                  {t('live_control.interrupt')}
                </button>
              )}

              {showLogToggle && (
                <button
                  type="button"
                  class="live-control-btn live-control-order-secondary"
                  aria-expanded={effectiveLogExpanded}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    setLogExpanded((prev) => !prev);
                  }}
                >
                  {t('live_control.activity')}
                </button>
              )}

              {showSettings && (
                <button
                  type="button"
                  class="live-control-btn live-control-order-secondary"
                  aria-label={t('live_control.settings_title')}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    liveControlSessionHub.setSettingsOpen(true);
                  }}
                >
                  {t('live_control.settings_short')}
                </button>
              )}
            </div>
          )}

          <div class="live-control-primary-actions">
            {!isActiveCall ? (
              <button
                type="button"
                class="live-control-btn is-primary live-control-order-primary"
                onClick={() => {
                  setMobileMenuOpen(false);
                  void liveControlSessionHub.connect();
                }}
              >
                {t('live_control.connect')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  class={`live-control-btn live-control-order-primary live-control-mobile-icon-btn${state.muted ? ' is-active' : ''}`}
                  disabled={!connected}
                  aria-pressed={state.muted}
                  aria-label={t(state.muted ? 'live_control.unmute' : 'live_control.mute')}
                  title={t(state.muted ? 'live_control.unmute' : 'live_control.mute')}
                  onClick={() => liveControlSessionHub.toggleMute()}
                >
                  <span class="live-control-btn-icon" aria-hidden="true">
                    {state.muted ? (
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M2 2l12 12" />
                        <path d="M10.5 7.5V4a2.5 2.5 0 0 0-4.3-1.7" />
                        <path d="M5.5 5.6V8a2.5 2.5 0 0 0 3.7 2.2" />
                        <path d="M12.2 8a4.2 4.2 0 0 1-.8 2.4" />
                        <path d="M3.8 8a4.2 4.2 0 0 0 6.2 3.7" />
                        <path d="M8 12.2V14.5M5.5 14.5h5" />
                      </svg>
                    ) : (
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="5.5" y="1.5" width="5" height="8" rx="2.5" />
                        <path d="M3.5 8a4.5 4.5 0 0 0 9 0" />
                        <path d="M8 12.5V14.5M5.5 14.5h5" />
                      </svg>
                    )}
                  </span>
                  <span class="live-control-btn-label">{t(state.muted ? 'live_control.unmute' : 'live_control.mute')}</span>
                </button>

                {isChatContext && (
                  <LiveChatMediaButtons state={state} connected={connected} />
                )}

                <button
                  type="button"
                  class="live-control-btn is-danger live-control-order-primary live-control-mobile-icon-btn"
                  aria-label={t('live_control.stop')}
                  title={t('live_control.stop')}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    void liveControlSessionHub.emergencyStop();
                  }}
                >
                  <span class="live-control-btn-icon" aria-hidden="true">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                      <rect x="3" y="3" width="10" height="10" rx="2" />
                    </svg>
                  </span>
                  <span class="live-control-btn-label">{t('live_control.stop')}</span>
                </button>

                <button
                  type="button"
                  class="live-control-btn live-control-order-primary live-control-mobile-icon-btn"
                  aria-label={t('live_control.disconnect')}
                  title={t('live_control.disconnect')}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    void liveControlSessionHub.disconnect();
                  }}
                >
                  <span class="live-control-btn-icon" aria-hidden="true">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M1.8 9.8c3.6-3.1 8.8-3.1 12.4 0" />
                      <path d="M1.8 9.8l1.2 1.8c.3.4.9.5 1.3.2l1.2-.9a.8.8 0 0 0 .3-.7V9" />
                      <path d="M14.2 9.8L13 11.6c-.3.4-.9.5-1.3.2l-1.2-.9a.8.8 0 0 1-.3-.7V9" />
                    </svg>
                  </span>
                  <span class="live-control-btn-label">{t('live_control.disconnect')}</span>
                </button>
              </>
            )}

            {hasSecondaryControls && (
              <button
                type="button"
                class={`live-control-icon-btn live-control-mobile-more-btn${mobileMenuOpen ? ' is-active' : ''}`}
                aria-label={t('live_control.more_actions')}
                aria-expanded={mobileMenuOpen}
                aria-controls="live-control-secondary-menu"
                title={t('live_control.more_actions')}
                onClick={() => setMobileMenuOpen((prev) => !prev)}
              >⋯</button>
            )}

            <button
              type="button"
              class="live-control-icon-btn live-control-order-close"
              aria-label={t('window.close')}
              onClick={() => liveControlSessionHub.closeDock()}
            >×</button>
          </div>
        </div>
      </div>

      {showUnconfiguredHint && (
        <div class="live-control-banner is-info live-control-setup-hint" role="status">
          <span>{t('live_control.no_profile_banner')}</span>
          <div class="live-control-banner-actions">
            <button
              type="button"
              class="live-control-btn"
              onClick={() => liveControlSessionHub.setSettingsOpen(true)}
            >
              {t('live_control.no_profile_cta')}
            </button>
          </div>
        </div>
      )}

      {isLocalContext && (isPcApp ? !state.hasLocalTarget : true) && (
        <div class="live-control-banner is-info" role="status">
          <span>
            {isPcApp
              ? t('live_control.pc_local_enable_hint')
              : (!state.hasLocalTarget
                ? t('live_control.local_node_missing')
                : (state.localScreenActive
                  ? t('live_control.local_screen_active')
                  : t('live_control.local_screen_prompt')))}
          </span>
          <div class="live-control-banner-actions">
            {isPcApp ? (
              <button
                type="button"
                class="live-control-btn is-primary"
                disabled={state.localNodeInstalling || !canInstallLocalNode}
                onClick={() => {
                  if (canInstallLocalNode) {
                    void liveControlFleetRegistry.installLocalNode();
                  } else {
                    liveControlSessionHub.setSettingsOpen(true);
                  }
                }}
              >
                {state.localNodeInstalling
                  ? t('live_control.local_node_installing')
                  : t('live_control.pc_local_enable_btn')}
              </button>
            ) : (
              <>
                {!state.localScreenActive && (
                  <button
                    type="button"
                    class="live-control-btn is-primary"
                    onClick={() => { void liveControlSessionHub.requestLocalScreenShare(); }}
                  >
                    {t(state.localScreenDenied ? 'live_control.local_screen_retry' : 'live_control.local_screen_share')}
                  </button>
                )}
                {!state.hasLocalTarget && (canInstallLocalNode ? (
                  <button
                    type="button"
                    class="live-control-btn"
                    disabled={state.localNodeInstalling}
                    onClick={() => { void liveControlFleetRegistry.installLocalNode(); }}
                  >
                    {state.localNodeInstalling
                      ? t('live_control.local_node_installing')
                      : t('live_control.local_node_install')}
                  </button>
                ) : (
                  <button
                    type="button"
                    class="live-control-btn"
                    onClick={() => liveControlSessionHub.setSettingsOpen(true)}
                  >
                    {t('live_control.local_node_select')}
                  </button>
                ))}
              </>
            )}
          </div>
        </div>
      )}

      {isLocalContext && state.localNodeError && (
        <div class="live-control-banner is-warning" role="alert">
          <span>{t('live_control.local_node_install_failed', { reason: localizeReason(t, state.localNodeError) })}</span>
        </div>
      )}

      {state.pendingFleetConfirmation && (
        <div class="live-control-banner is-warning" role="alertdialog" aria-label={t('live_control.fleet_confirm_title')}>
          <div class="live-control-banner-copy">
            <strong>{t('live_control.fleet_confirm_title')}</strong>
            <span>{t(state.pendingFleetConfirmation.actionSummaryKey, formatStructuredParams(t, state.pendingFleetConfirmation.actionSummaryParams))}</span>
          </div>
          <div class="live-control-banner-actions">
            <button
              type="button"
              class="live-control-btn"
              onClick={() => liveControlSessionHub.rejectFleetBroadcast()}
            >
              {t('live_control.reject')}
            </button>
            <button
              type="button"
              class="live-control-btn is-danger"
              onClick={() => { void liveControlSessionHub.confirmFleetBroadcast(); }}
            >
              {t('live_control.confirm_execute')}
            </button>
          </div>
        </div>
      )}

      {showBusyTakeover && (
        <div class="live-control-banner is-warning" role="alert">
          <span>{t('live_control.provider_busy_banner', { host: state.busyHostName || t('live_control.title') })}</span>
          <div class="live-control-banner-actions">
            <button
              type="button"
              class="live-control-btn is-primary"
              onClick={() => { void liveControlSessionHub.takeoverConnect(); }}
            >
              {t('live_control.takeover_continue')}
            </button>
          </div>
        </div>
      )}

      {!showBusyTakeover && (state.lastError || state.lastFallbackReason) && (
        <div class="live-control-banner is-muted" role="status">
          <span>
            {state.lastError
              ? t('live_control.error_banner', { reason: localizeReason(t, state.lastError) })
              : t('live_control.fallback_banner', { reason: localizeReason(t, state.lastFallbackReason!) })}
          </span>
        </div>
      )}

      {isChatContext && state.chatMediaNotice && (
        <div class="live-control-banner is-warning" role="status">
          <span>{t(`live_control.chat_notice_${state.chatMediaNotice}`, { defaultValue: localizeReason(t, state.chatMediaNotice) })}</span>
          <div class="live-control-banner-actions">
            <button
              type="button"
              class="live-control-btn"
              onClick={() => liveControlSessionHub.dismissChatMediaNotice()}
            >
              {t('window.close')}
            </button>
          </div>
        </div>
      )}

      {connected && !effectiveLogExpanded && (
        <div class="live-control-live-strip" aria-live="polite">
          <LiveControlMicMeter muted={state.muted} speaking={state.assistantSpeaking} />
          <div class={`live-control-live-caption${lastTranscript ? ` is-${lastTranscript.role}` : ' is-empty'}`}>
            {lastTranscript ? (
              <>
                <strong class="live-control-live-role">{t(`live_control.role_${lastTranscript.role}`)}</strong>
                <span class="live-control-live-text" title={lastTranscript.text}>{lastTranscript.text}</span>
              </>
            ) : (
              <span class="live-control-live-text">{t('live_control.live_strip_listening')}</span>
            )}
          </div>
          {lastAction && (() => {
            const summary = t(lastAction.summaryKey, formatStructuredParams(t, lastAction.summaryParams));
            const toolLabel = t(`live_control.tool_${lastAction.tool}`, { defaultValue: lastAction.tool });
            return (
              <span
                class={`live-control-live-action-pill${lastAction.ok ? '' : ' is-error'}`}
                title={`${toolLabel}: ${summary}`}
              >
                <span class="live-control-live-action-tool">{toolLabel}</span>
                <span class="live-control-live-action-summary">{summary}</span>
              </span>
            );
          })()}
        </div>
      )}

      {isChatContext && connected && (
        <LiveChatMediaPreview state={state} />
      )}

      {drawerVisible && (
        <div class="live-control-drawer">
          <div class="live-control-drawer-col">
            <div class="live-control-drawer-title">{t('live_control.transcript')}</div>
            <div
              ref={transcriptScrollRef}
              class="live-control-scroll"
              onScroll={() => {
                const el = transcriptScrollRef.current;
                if (el) transcriptPinnedRef.current = isScrollNearBottom(el);
              }}
            >
              {state.transcript.length === 0 ? (
                <p class="live-control-muted">{t('live_control.empty_transcript')}</p>
              ) : (
                state.transcript.slice(-16).map((item) => (
                  <div key={item.id} class={`live-control-transcript-item is-${item.role}`}>
                    <strong>{t(`live_control.role_${item.role}`)}</strong>
                    <span>{item.text}</span>
                  </div>
                ))
              )}
            </div>
          </div>
          <div class="live-control-drawer-col">
            <div class="live-control-drawer-title">{t('live_control.action_log')}</div>
            <div
              ref={actionScrollRef}
              class="live-control-scroll"
              onScroll={() => {
                const el = actionScrollRef.current;
                if (el) actionPinnedRef.current = isScrollNearBottom(el);
              }}
            >
              {state.actionLog.length === 0 ? (
                <p class="live-control-muted">{t('live_control.empty_actions')}</p>
              ) : (
                state.actionLog.slice(-16).map((entry) => {
                  const params = formatStructuredParams(t, entry.summaryParams);
                  return (
                    <div key={entry.id} class={`live-control-action-item${entry.ok ? '' : ' is-error'}`}>
                      <span class="live-control-action-tool">{t(`live_control.tool_${entry.tool}`, { defaultValue: entry.tool })}</span>
                      <span class="live-control-action-summary">{t(entry.summaryKey, params)}</span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
