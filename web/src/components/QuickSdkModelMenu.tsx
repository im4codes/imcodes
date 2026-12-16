import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import {
  CUSTOM_PROVIDER_SDK_AGENT_TYPES,
  getCcPresetEffectiveModel,
  isCodexCompatibleCcPreset,
  normalizeCcPresetName,
  type CcPreset,
} from '@shared/cc-presets.js';
import { patchSession, patchSubSession } from '../api.js';
import { saveAgyModelPreference } from '../agy-model-preference.js';
import { useAgentAvailability } from '../hooks/useAgentAvailability.js';
import { isAutoLoginCapableAgentType, type AutoLoginCapableAgentType } from '@shared/provider-auth.js';
import { AgentInstallControl } from './AgentInstallControl.js';
import { useCcPresets } from '../hooks/useCcPresets.js';
import { isShareScopedState } from '../tab-sharing-ui.js';
import {
  type AgentAvailabilityMap,
} from '@shared/agent-availability.js';
import {
  buildTransportModelCatalogIdentity,
  formatTransportModelLabel,
  supportsDynamicTransportModels,
  useTransportModels,
} from '../hooks/useTransportModels.js';
import type { SessionInfo } from '../types.js';
import type { WsClient } from '../ws-client.js';
import type { AppliedSessionRestartState } from '@shared/session-restart-contract.js';
import {
  captureSessionSwitchBaseline,
  isSessionSwitchSupersededBySync,
  type SessionSwitchBaseline,
  type SessionSwitchComparable,
} from '../session-state-updates.js';
import { getSessionAgentLabel } from './session-agent-options.js';
import {
  filterQuickSdkGroupsByok,
  findQuickSdkCatalogChoice,
  findQuickSdkChoice,
  getQuickSwitchableSdkGroups,
  pickFirstSelectableQuickSdk,
  resolveCrossSdkModelDetails,
  resolveCrossSdkModels,
  resolveEffectiveCrossSdkPreset,
} from './quick-sdk-model.js';
import { formatCodexPresetError, isCodexUnsupportedPresetError } from './cc-preset-form.js';

export interface QuickSdkSavedFields {
  type: string;
  requestedModel: string | null;
  activeModel: string | null;
  modelDisplay: string | null;
  ccPreset?: string | null;
}

export interface SameSdkModelItem {
  id: string;
  label?: string;
  title?: string;
}

export function isQuickSdkUnavailable(
  sdkId: string,
  currentSdk: string,
  availability: AgentAvailabilityMap | null | undefined,
): boolean {
  return sdkId !== currentSdk && availability?.[sdkId]?.installed === false;
}

interface CrossSdkPreviewCatalogProps {
  ws: WsClient | null;
  sessionName: string | undefined;
  targetScope: string | undefined;
  previewSdk: string;
  effectivePreset: string | null;
  effectivePresetEntry?: CcPreset | null;
  switching: boolean;
  refreshNonce: number;
  canSignIn?: boolean;
  onSignIn?: () => void;
  onDynamicStateChange?: (state: { identity: string; loading: boolean; error?: string }) => void;
  onSelectCrossModel: (modelId: string | null) => void;
}

function renderDynamicModelStatus(
  loading: boolean,
  error: string | undefined,
  loadingLabel: string,
  signInControl?: { label: string; disabled: boolean; onClick: () => void } | null,
) {
  return (
    <>
      {loading && (
        <div class="quick-sdk-status-row" data-testid="quick-sdk-loading">
          {loadingLabel}
        </div>
      )}
      {error && (
        <div class="quick-sdk-error-row" role="alert" data-testid="quick-sdk-model-error">
          {error}
        </div>
      )}
      {signInControl && (
        <button
          type="button"
          class="quick-sdk-signin-btn"
          data-testid="quick-sdk-signin-btn"
          disabled={signInControl.disabled}
          onClick={signInControl.onClick}
        >
          {signInControl.label}
        </button>
      )}
    </>
  );
}

/**
 * Keyed per `(targetScope, sessionName, previewSdk, effectivePreset)` by parent
 * so changing the previewed SDK or preset remounts cleanly with fresh
 * `useTransportModels` state and zero cross-SDK/preset stale bleed.
 */
function CrossSdkPreviewCatalog({
  ws,
  sessionName,
  targetScope,
  previewSdk,
  effectivePreset,
  effectivePresetEntry,
  switching,
  refreshNonce,
  canSignIn = false,
  onSignIn,
  onDynamicStateChange,
  onSelectCrossModel,
}: CrossSdkPreviewCatalogProps) {
  const { t } = useTranslation();
  const catalogIdentity = useMemo(
    () => buildTransportModelCatalogIdentity({
      agentType: previewSdk,
      ccPreset: effectivePreset,
      sessionName,
      targetScope,
    }),
    [previewSdk, effectivePreset, sessionName, targetScope],
  );
  const dynamicModels = useTransportModels(
    ws,
    supportsDynamicTransportModels(previewSdk) ? previewSdk : null,
    effectivePreset,
    sessionName,
    targetScope,
  );
  const lastRefreshNonceRef = useRef(refreshNonce);

  useEffect(() => {
    if (refreshNonce !== lastRefreshNonceRef.current) {
      lastRefreshNonceRef.current = refreshNonce;
      dynamicModels.refresh();
    }
  }, [refreshNonce, dynamicModels.refresh]);

  useEffect(() => {
    onDynamicStateChange?.({
      identity: catalogIdentity,
      loading: dynamicModels.loading,
      error: dynamicModels.error,
    });
  }, [catalogIdentity, dynamicModels.loading, dynamicModels.error, onDynamicStateChange]);

  const catalog = useMemo(
    () => resolveCrossSdkModels({
      sdk: previewSdk,
      sessionName,
      ccPreset: effectivePreset,
      presetEntry: effectivePresetEntry,
      targetScope,
      dynamicState: dynamicModels,
    }),
    [previewSdk, sessionName, effectivePreset, effectivePresetEntry, targetScope, dynamicModels],
  );
  const modelDetails = useMemo(
    () => resolveCrossSdkModelDetails({
      sdk: previewSdk,
      sessionName,
      ccPreset: effectivePreset,
      targetScope,
      dynamicState: dynamicModels,
    }),
    [previewSdk, sessionName, effectivePreset, targetScope, dynamicModels],
  );

  return (
    <>
      <button
        type="button"
        data-testid="quick-sdk-default-switch"
        class="menu-item quick-sdk-model-item quick-sdk-default-item"
        disabled={switching}
        onClick={() => onSelectCrossModel(catalog.defaultModel)}
        title={catalog.defaultModel
          ? `${t('session.quickSwitch.useDefaultModel')} (${catalog.defaultModel})`
          : t('session.quickSwitch.useDefaultModel')}
      >
        <span class="quick-sdk-model-item-text">↻ {t('session.quickSwitch.useDefaultModel')}</span>
        {catalog.defaultModel && (
          <span class="quick-sdk-default-tag">{catalog.defaultModel}</span>
        )}
      </button>

      {renderDynamicModelStatus(
        catalog.loading,
        dynamicModels.error,
        t('session.quickSwitch.loadingModels'),
        canSignIn && onSignIn && !catalog.loading && (Boolean(dynamicModels.error) || dynamicModels.isAuthenticated === false || catalog.models.length === 0)
          ? { label: t('provider_auth.sign_in_btn'), disabled: switching, onClick: onSignIn }
          : null,
      )}

      {catalog.models.map((modelId) => {
        const label = formatTransportModelLabel(modelDetails.get(modelId) ?? modelId);
        return (
          <button
            key={modelId}
            type="button"
            data-cross-model-id={modelId}
            class="menu-item quick-sdk-model-item"
            disabled={switching}
            onClick={() => onSelectCrossModel(modelId)}
            title={label}
          >
            <span class="quick-sdk-model-item-text">○ {label}</span>
          </button>
        );
      })}

      {!catalog.loading && catalog.models.length === 0 && (
        <div class="quick-sdk-empty-row" data-testid="quick-sdk-empty">
          {t('session.quickSwitch.noModels')}
        </div>
      )}
    </>
  );
}

interface QuickSdkModelMenuProps {
  ws: WsClient | null;
  activeSession: SessionInfo | null | undefined;
  serverId?: string | null;
  subSessionId?: string;
  modelOpen: boolean;
  splitAllowed: boolean;
  disabled?: boolean;
  switching?: boolean;
  onSwitchingChange?: (switching: boolean) => void;
  currentSdk: string;
  currentModel: string | null;
  sameSdkItems: readonly SameSdkModelItem[];
  canRefreshSameSdkModels?: boolean;
  sameSdkModelsLoading?: boolean;
  sameSdkModelsError?: string;
  sameSdkIsAuthenticated?: boolean;
  onRefreshSameSdkModels?: () => void;
  onSelectSameSdkModel: (model: string) => void;
  onClose: () => void;
  onAfterAction?: () => void;
  onSessionSaved?: (fields: QuickSdkSavedFields) => void;
  getLiveSession?: () => SessionSwitchComparable | null | undefined;
  onSessionSwitchCommit?: (
    sessionName: string,
    baseline: SessionSwitchBaseline | null,
    applied: AppliedSessionRestartState | null,
  ) => void;
  onSwitchError?: (message: string) => void;
  onOpenCcPresetManager?: () => void;
}

export function QuickSdkModelMenu({
  ws,
  activeSession,
  serverId,
  subSessionId,
  modelOpen,
  splitAllowed,
  disabled = false,
  switching: switchingProp,
  onSwitchingChange,
  currentSdk,
  currentModel,
  sameSdkItems,
  canRefreshSameSdkModels = false,
  sameSdkModelsLoading = false,
  sameSdkModelsError,
  sameSdkIsAuthenticated,
  onRefreshSameSdkModels,
  onSelectSameSdkModel,
  onClose,
  onAfterAction,
  onSessionSaved,
  getLiveSession,
  onSessionSwitchCommit,
  onSwitchError,
  onOpenCcPresetManager,
}: QuickSdkModelMenuProps) {
  const { t } = useTranslation();
  const currentPreset = activeSession?.ccPreset?.trim() ?? '';
  const [previewSdk, setPreviewSdk] = useState<string>(currentSdk);
  const [previewPreset, setPreviewPreset] = useState<string>(currentPreset);
  const [presetTouched, setPresetTouched] = useState(false);
  const [byokOnly, setByokOnly] = useState(false);
  const [internalSwitching, setInternalSwitching] = useState(false);
  const switching = switchingProp ?? internalSwitching;
  const actionDisabled = Boolean(disabled || switching);
  const switchingRef = useRef(false);
  switchingRef.current = switching;
  const mountedRef = useRef(true);
  const prevOpenRef = useRef(false);

  const {
    availability: agentAvailability,
    installStates,
    installAgent,
  } = useAgentAvailability(ws, { enabled: splitAllowed && modelOpen });
  const isShareSession = isShareScopedState(activeSession?.sharedState);
  const { presets: ccPresets } = useCcPresets(ws, { enabled: splitAllowed && modelOpen });

  const sdkGroups = useMemo(
    () => getQuickSwitchableSdkGroups(currentSdk, subSessionId ? 'sub-session' : 'new-session'),
    [currentSdk, subSessionId],
  );

  const visibleSdkGroups = useMemo(() => {
    return byokOnly ? filterQuickSdkGroupsByok(sdkGroups) : sdkGroups;
  }, [sdkGroups, byokOnly]);

  const shouldPreservePreviewPreset = presetTouched || (byokOnly && Boolean(previewPreset.trim()));

  const handleSelectPreviewPreset = (nextPreset: string) => {
    setPresetTouched(true);
    setPreviewPreset(nextPreset);
  };

  const updateSwitching = (next: boolean) => {
    switchingRef.current = next;
    onSwitchingChange?.(next);
    if (mountedRef.current) {
      setInternalSwitching(next);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Default preview column & preset to the session's current SDK/preset every time the menu opens or currentSdk changes.
  useEffect(() => {
    const justOpened = modelOpen && !prevOpenRef.current;
    prevOpenRef.current = modelOpen;
    if (justOpened || (modelOpen && prevOpenRef.current)) {
      if (justOpened) {
        setPreviewSdk(currentSdk);
        setPreviewPreset(currentPreset);
        setPresetTouched(false);
        setByokOnly(false);
      }
    }
  }, [modelOpen, currentSdk, currentPreset]);

  useEffect(() => {
    if (modelOpen) {
      setPreviewSdk(currentSdk);
      setPreviewPreset(currentPreset);
      setPresetTouched(false);
    }
  }, [currentSdk, currentPreset, modelOpen]);

  // If availability probe completes while user already clicked an uninstalled preview SDK,
  // snap the preview column cleanly back to the active SDK (or first selectable BYOK SDK when byokOnly is active)
  // so the right rail cannot PATCH it.
  useEffect(() => {
    if (!modelOpen) return;
    const isUnavailable = isQuickSdkUnavailable(previewSdk, currentSdk, agentAvailability);
    const isNonByok = byokOnly && !CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(previewSdk);
    if (isUnavailable || isNonByok) {
      if (byokOnly) {
        const fallbackSdk = pickFirstSelectableQuickSdk(visibleSdkGroups, currentSdk, agentAvailability);
        if (fallbackSdk) {
          setPreviewSdk(fallbackSdk);
          if (!shouldPreservePreviewPreset) {
            setPreviewPreset(fallbackSdk === currentSdk ? currentPreset : (resolveEffectiveCrossSdkPreset(currentSdk, fallbackSdk, currentPreset) ?? ''));
          }
          return;
        }
      }
      setPreviewSdk(currentSdk);
      if (!shouldPreservePreviewPreset) {
        setPreviewPreset(currentPreset);
      }
    }
  }, [modelOpen, previewSdk, currentSdk, currentPreset, agentAvailability, byokOnly, visibleSdkGroups, shouldPreservePreviewPreset]);

  const handleByokToggle = (e: Event) => {
    const checked = (e.target as HTMLInputElement).checked;
    setByokOnly(checked);
    if (checked) {
      const byokGroups = filterQuickSdkGroupsByok(sdkGroups);
      const isCurrentPreviewValid = CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(previewSdk)
        && !isQuickSdkUnavailable(previewSdk, currentSdk, agentAvailability);
      if (!isCurrentPreviewValid) {
        const nextSdk = pickFirstSelectableQuickSdk(byokGroups, currentSdk, agentAvailability);
        if (nextSdk) {
          setPreviewSdk(nextSdk);
          if (!shouldPreservePreviewPreset) {
            setPreviewPreset(nextSdk === currentSdk ? currentPreset : (resolveEffectiveCrossSdkPreset(currentSdk, nextSdk, currentPreset) ?? ''));
          }
        }
      }
    }
  };

  const handleSelectPreviewSdk = (nextSdk: string) => {
    if (byokOnly && !CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(nextSdk)) return;
    if (isQuickSdkUnavailable(nextSdk, currentSdk, agentAvailability)) return;
    setPreviewSdk(nextSdk);
    if (!shouldPreservePreviewPreset) {
      if (nextSdk === currentSdk) {
        setPreviewPreset(currentPreset);
      } else {
        setPreviewPreset(resolveEffectiveCrossSdkPreset(currentSdk, nextSdk, currentPreset) ?? '');
      }
    }
  };

  const effectiveTargetScope = useMemo(
    () => serverId?.trim()
      || (ws as { getServerId?: () => string } | null)?.getServerId?.()?.trim()
      || ws?.getDaemonCapabilitySnapshot?.()?.daemonId?.trim()
      || undefined,
    [serverId, ws],
  );

  const previewSupportsPreset = CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(previewSdk);
  const effectivePreviewPreset = previewSupportsPreset ? (previewPreset.trim() || null) : null;
  const matchedPreviewPreset = useMemo(
    () => (effectivePreviewPreset
      ? ccPresets.find((p) => normalizeCcPresetName(p.name) === normalizeCcPresetName(effectivePreviewPreset))
      : undefined),
    [ccPresets, effectivePreviewPreset],
  );
  const isCodexPresetIncompatible = Boolean(
    (previewSdk === 'codex' || previewSdk === 'codex-sdk')
    && matchedPreviewPreset
    && !isCodexCompatibleCcPreset(matchedPreviewPreset),
  );
  const isCrossSdkPreview = splitAllowed && previewSdk !== currentSdk;
  const isPresetSwitch = splitAllowed && previewSupportsPreset && (effectivePreviewPreset ?? '') !== currentPreset;
  const isRelaunchSwitch = isCrossSdkPreview || isPresetSwitch;

  const previewIdentityKey = useMemo(
    () => buildTransportModelCatalogIdentity({
      agentType: previewSdk,
      ccPreset: effectivePreviewPreset,
      sessionName: activeSession?.name,
      targetScope: effectiveTargetScope,
    }),
    [previewSdk, effectivePreviewPreset, activeSession?.name, effectiveTargetScope],
  );

  const catalogSurface = subSessionId ? 'sub-session' : 'new-session';
  const previewChoice = useMemo(
    () => findQuickSdkChoice(sdkGroups, previewSdk) ?? findQuickSdkCatalogChoice(previewSdk, catalogSurface),
    [catalogSurface, sdkGroups, previewSdk],
  );
  const previewSdkLabel = previewChoice
    ? getSessionAgentLabel(t, previewChoice)
    : previewSdk;

  const [crossSdkRefreshNonce, setCrossSdkRefreshNonce] = useState(0);
  const [crossSdkDynamicState, setCrossSdkDynamicState] = useState<{
    identity: string;
    loading: boolean;
    error?: string;
  }>({
    identity: '',
    loading: false,
  });

  useEffect(() => {
    setCrossSdkDynamicState({ identity: '', loading: false });
  }, [previewIdentityKey, isRelaunchSwitch, modelOpen, isCodexPresetIncompatible]);

  const wsConnected = Boolean(ws?.connected);
  const activeCanRefresh = isRelaunchSwitch
    ? supportsDynamicTransportModels(previewSdk) && !isCodexPresetIncompatible
    : Boolean(canRefreshSameSdkModels && onRefreshSameSdkModels);
  const crossStateMatchesPreview = isRelaunchSwitch
    && modelOpen
    && !isCodexPresetIncompatible
    && supportsDynamicTransportModels(previewSdk)
    && crossSdkDynamicState.identity === previewIdentityKey;
  const activeLoading = isRelaunchSwitch
    ? (crossStateMatchesPreview ? crossSdkDynamicState.loading : false)
    : sameSdkModelsLoading;
  const refreshDisabled = actionDisabled || !wsConnected || activeLoading || !activeCanRefresh;
  const refreshTitle = !wsConnected
    ? t('session.quickSwitch.refreshModelsOffline')
    : !activeCanRefresh
      ? t('session.quickSwitch.refreshModelsUnsupported')
      : activeLoading
        ? t('session.quickSwitch.refreshingModels')
        : t('session.quickSwitch.refreshModels');

  const handleRefreshModels = () => {
    if (refreshDisabled) return;
    if (isRelaunchSwitch) {
      setCrossSdkRefreshNonce((n) => n + 1);
      return;
    }
    onRefreshSameSdkModels?.();
  };

  const handleSameSdkSelect = (modelId: string) => {
    if (disabled || switchingRef.current) return;
    onSelectSameSdkModel(modelId);
  };

  const handleCrossSdkSwitch = async (nextSdk: string, nextModel: string | null, nextPreset: string | null) => {
    if (disabled || switchingRef.current || !activeSession || !serverId?.trim()) return;
    if (byokOnly && !CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(nextSdk)) return;
    if (isQuickSdkUnavailable(nextSdk, currentSdk, agentAvailability)) return;
    const nextEffectivePreset = CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(nextSdk)
      ? (nextPreset?.trim() || null)
      : null;
    const nextMatchedPreset = nextEffectivePreset
      ? ccPresets.find((p) => normalizeCcPresetName(p.name) === normalizeCcPresetName(nextEffectivePreset))
      : undefined;
    if ((nextSdk === 'codex' || nextSdk === 'codex-sdk') && nextMatchedPreset && !isCodexCompatibleCcPreset(nextMatchedPreset)) {
      onSwitchError?.(t('ccPreset.codexChatIncompatible'));
      return;
    }
    const baseline = captureSessionSwitchBaseline(activeSession);
    updateSwitching(true);
    onClose();
    try {
      const response = subSessionId
        ? await patchSubSession(serverId, subSessionId, {
            type: nextSdk,
            requestedModel: nextModel,
            activeModel: null,
            ccPresetId: nextEffectivePreset,
          })
        : await patchSession(serverId, activeSession.name, {
            agentType: nextSdk,
            requestedModel: nextModel,
            activeModel: null,
            ccPreset: nextEffectivePreset,
          });
      if (response?.pending) {
        onSwitchError?.(t('session.quickSwitch.switchPending'));
        return;
      }
      if (response?.superseded || response?.ok === false) {
        if (isCodexUnsupportedPresetError(response)) {
          onSwitchError?.(t('ccPreset.codexChatIncompatible'));
        }
        return;
      }
      const applied = response?.applied;
      const latestSession = getLiveSession?.();
      if (isSessionSwitchSupersededBySync(latestSession, baseline, applied)) {
        return;
      }
      const savedType = applied ? applied.agentType : nextSdk;
      const savedModel = applied ? applied.requestedModel : nextModel;
      const savedActiveModel = applied ? applied.activeModel : null;
      const savedModelDisplay = applied ? (applied.modelDisplay ?? applied.activeModel) : null;
      const savedPreset = applied ? applied.ccPreset : nextEffectivePreset;
      onSessionSwitchCommit?.(activeSession.name, baseline, applied ?? null);
      if (savedType === AGY_SDK_PROVIDER_ID && savedModel) {
        saveAgyModelPreference(savedModel, activeSession.name);
      }
      onSessionSaved?.({
        type: savedType,
        requestedModel: savedModel,
        activeModel: savedActiveModel,
        modelDisplay: savedModelDisplay,
        ccPreset: savedPreset,
      });
      onAfterAction?.();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      onSwitchError?.(formatCodexPresetError(err, t, t('session.quickSwitch.switchFailed', { error: detail })));
    } finally {
      updateSwitching(false);
    }
  };

  if (!splitAllowed) {
    return (
      <>
        {sameSdkItems.map((item) => (
          <button
            key={item.id}
            type="button"
            class={`menu-item ${currentModel === item.id ? 'menu-item-active' : ''}`}
            disabled={actionDisabled}
            onClick={() => handleSameSdkSelect(item.id)}
            title={item.title ?? item.id}
          >
            {currentModel === item.id ? '● ' : '○ '}{item.label ?? item.id}
          </button>
        ))}
      </>
    );
  }

  const hasSelectedPresetInList = !previewPreset
    || ccPresets.some((p) => normalizeCcPresetName(p.name) === normalizeCcPresetName(previewPreset));

  return (
    <div
      class="quick-sdk-model-split"
      data-testid="quick-sdk-model-split"
      data-preview-sdk={previewSdk}
      data-preview-preset={effectivePreviewPreset ?? ''}
      data-switching={switching ? 'true' : 'false'}
    >
      <div
        class="quick-sdk-model-sdks"
        aria-label={t('session.quickSwitch.sdkTitle')}
      >
        <div class="quick-sdk-col-header">
          <span>{t('session.quickSwitch.sdkTitle')}</span>
          <label
            class={`quick-sdk-byok-toggle${byokOnly ? ' is-active' : ''}`}
            title={t('session.quickSwitch.byokFilterHint')}
          >
            <input
              type="checkbox"
              data-testid="quick-sdk-byok-toggle"
              checked={byokOnly}
              disabled={actionDisabled}
              onChange={handleByokToggle}
              style={{ flex: '0 0 auto', width: 'auto', margin: 0 }}
            />
            <span>{t('session.quickSwitch.byokFilter')}</span>
          </label>
        </div>
        <div class="quick-sdk-col-scroll">
          {visibleSdkGroups.length === 0 ? (
            <div class="quick-sdk-empty-hint">{t('session.quickSwitch.noByokSdks')}</div>
          ) : (
            visibleSdkGroups.map((group, groupIdx) => (
              <div key={group.id} class="quick-sdk-group">
                {groupIdx > 0 && <div class="quick-sdk-group-divider" />}
                {group.items.map((choice) => {
                const isCurrent = choice.id === currentSdk;
                const isPreview = choice.id === previewSdk;
                const label = getSessionAgentLabel(t, choice);
                const availability = agentAvailability?.[choice.id];
                const isUnavailable = isQuickSdkUnavailable(choice.id, currentSdk, agentAvailability);
                const unavailableReason = availability?.reason?.trim();
                const installState = installStates[choice.id];
                const canShowInstall = isUnavailable
                  && !isShareSession
                  && availability?.installable === true;
                const tooltip = isUnavailable
                  ? `${label} — ${t('new_session.agent_not_installed_hint')}${unavailableReason ? `: ${unavailableReason}` : ''}`
                  : label;
                return (
                  <div
                    key={choice.id}
                    class={`quick-sdk-item-row${isPreview ? ' is-preview' : ''}${isCurrent ? ' is-current' : ''}${isUnavailable ? ' is-unavailable' : ''}`}
                  >
                    <button
                      type="button"
                      aria-pressed={isPreview}
                      aria-disabled={isUnavailable ? 'true' : undefined}
                      data-sdk-id={choice.id}
                      data-installed={availability ? String(availability.installed) : undefined}
                      class={`quick-sdk-item${isPreview ? ' is-preview' : ''}${isCurrent ? ' is-current' : ''}${isUnavailable ? ' is-unavailable' : ''}`}
                      disabled={actionDisabled || isUnavailable}
                      onClick={() => { if (!isUnavailable) handleSelectPreviewSdk(choice.id); }}
                      title={tooltip}
                    >
                      <span class="quick-sdk-item-icon" aria-hidden="true">{choice.icon}</span>
                      <span class="quick-sdk-item-label">{label}</span>
                      {isCurrent && (
                        <span class="quick-sdk-item-dot" aria-hidden="true">●</span>
                      )}
                    </button>
                    {canShowInstall && (
                      <AgentInstallControl
                        agentId={choice.id}
                        agentLabel={label}
                        installState={installState}
                        disabled={actionDisabled || !ws?.connected}
                        testIdPrefix="quick-sdk-install"
                        onInstall={installAgent}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>
      </div>

      <div
        class="quick-sdk-model-models"
        aria-label={t('session.quickSwitch.modelsTitle')}
      >
        <div class="quick-sdk-col-header quick-sdk-col-header-models">
          <span class="quick-sdk-col-title">{previewSdkLabel}</span>
          <div class="quick-sdk-col-header-actions">
            {isRelaunchSwitch && (
              <span
                class="quick-sdk-handoff-badge"
                title={isCrossSdkPreview ? t('session.quickSwitch.handoffHint') : t('session.quickSwitch.presetRelaunchHint')}
              >
                {isCrossSdkPreview ? t('session.quickSwitch.handoffHint') : t('session.quickSwitch.presetRelaunchHint')}
              </span>
            )}
            <button
              type="button"
              data-testid="quick-sdk-refresh-models"
              class={`quick-sdk-refresh-btn${activeLoading ? ' is-loading' : ''}`}
              disabled={refreshDisabled}
              aria-label={refreshTitle}
              aria-busy={activeLoading}
              title={refreshTitle}
              onClick={handleRefreshModels}
            >
              <svg
                class="quick-sdk-refresh-icon"
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72" />
                <path d="M13.5 2.75v2.75h-2.75" />
              </svg>
            </button>
          </div>
        </div>

        {previewSupportsPreset && (
          <div class="quick-sdk-preset-bar" data-testid="quick-sdk-preset-bar">
            <span class="quick-sdk-preset-label">{t('session.quickSwitch.presetLabel')}</span>
            <select
              data-testid="quick-sdk-preset-select"
              aria-label={t('session.quickSwitch.presetLabel')}
              class="quick-sdk-preset-select"
              value={previewPreset}
              disabled={actionDisabled}
              onInput={(e) => handleSelectPreviewPreset((e.target as HTMLSelectElement).value)}
              onChange={(e) => handleSelectPreviewPreset((e.target as HTMLSelectElement).value)}
            >
              <option value="">{t('session.quickSwitch.presetDefault')}</option>
              {!hasSelectedPresetInList && previewPreset && (
                <option value={previewPreset}>{previewPreset}</option>
              )}
              {ccPresets.map((p) => {
                const effModel = getCcPresetEffectiveModel(p);
                return (
                  <option key={p.name} value={p.name}>
                    {effModel ? `${p.name} (${effModel})` : p.name}
                  </option>
                );
              })}
            </select>
            {onOpenCcPresetManager && !isShareScopedState(activeSession?.sharedState) && (
              <button
                type="button"
                class="quick-sdk-preset-manage-btn"
                data-testid="quick-sdk-manage-presets"
                disabled={actionDisabled}
                onClick={() => {
                  onClose();
                  onOpenCcPresetManager();
                }}
                title={t('session.quickSwitch.managePresets')}
                aria-label={t('session.quickSwitch.managePresets')}
              >
                ⚙
              </button>
            )}
          </div>
        )}

        <div class="quick-sdk-col-scroll">
          {!isRelaunchSwitch ? (
            <>
              {renderDynamicModelStatus(
                sameSdkModelsLoading,
                sameSdkModelsError,
                t('session.quickSwitch.loadingModels'),
                !isShareSession
                  && wsConnected
                  && isAutoLoginCapableAgentType(currentSdk)
                  && !sameSdkModelsLoading
                  && (Boolean(sameSdkModelsError) || sameSdkIsAuthenticated === false || sameSdkItems.length === 0)
                  ? {
                      label: t('provider_auth.sign_in_btn'),
                      disabled: actionDisabled,
                      onClick: () => {
                        ws?.startProviderAuth(currentSdk as AutoLoginCapableAgentType, activeSession?.name, 'manual');
                      },
                    }
                  : null,
              )}
              {sameSdkItems.length > 0 ? (
                sameSdkItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={currentModel === item.id}
                    class={`menu-item quick-sdk-model-item${currentModel === item.id ? ' menu-item-active' : ''}`}
                    disabled={actionDisabled}
                    onClick={() => handleSameSdkSelect(item.id)}
                    title={item.title ?? item.id}
                  >
                    <span class="quick-sdk-model-item-text">
                      {currentModel === item.id ? '● ' : '○ '}{item.label ?? item.id}
                    </span>
                  </button>
                ))
              ) : (
                <div class="quick-sdk-empty-row">{t('session.quickSwitch.noModelsCurrent')}</div>
              )}
            </>
          ) : isCodexPresetIncompatible ? (
            <div role="alert" class="cc-preset-alert" style={{ margin: '6px 8px' }}>
              {t('ccPreset.codexChatIncompatible')}
            </div>
          ) : (
            modelOpen && (
              <CrossSdkPreviewCatalog
                key={previewIdentityKey}
                ws={ws}
                sessionName={activeSession?.name}
                targetScope={effectiveTargetScope}
                previewSdk={previewSdk}
                effectivePreset={effectivePreviewPreset}
                effectivePresetEntry={matchedPreviewPreset}
                switching={actionDisabled}
                refreshNonce={crossSdkRefreshNonce}
                canSignIn={!isShareSession && wsConnected && isAutoLoginCapableAgentType(previewSdk)}
                onSignIn={() => {
                  if (isAutoLoginCapableAgentType(previewSdk)) {
                    ws?.startProviderAuth(previewSdk, activeSession?.name, 'manual');
                  }
                }}
                onDynamicStateChange={setCrossSdkDynamicState}
                onSelectCrossModel={(modelId) => void handleCrossSdkSwitch(previewSdk, modelId, effectivePreviewPreset)}
              />
            )
          )}
        </div>
      </div>
    </div>
  );
}
