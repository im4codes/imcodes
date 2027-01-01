import { useEffect, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  LIVE_CONTROL_PROVIDER_TYPES,
  liveControlProfileToUpdate,
  validateLiveControlEndpointUrl,
  type LiveControlProviderType,
} from '@shared/live-control.js';
import type { LiveControlTransport } from '@shared/live-control-p2p.js';
import type { LiveControlProfileUpdate } from '../api/live-control.js';
import { liveControlFleetRegistry } from '../lib/live-control/fleet-registry.js';
import { canUseLocalLiveControl } from '../lib/live-control/capabilities.js';
import {
  liveControlSessionHub,
  useLiveControlState,
  useLiveControlTargets,
} from '../lib/live-control/session-hub.js';
import { DEFAULT_OPENAI_REALTIME_MODEL } from '../lib/live-control/providers/openai-realtime.js';
import { DEFAULT_GEMINI_LIVE_MODEL } from '../lib/live-control/providers/gemini-live.js';
import { LiveControlSetupWizard } from './LiveControlSetupWizard.js';

interface DraftProfile {
  id: string;
  name: string;
  provider: LiveControlProviderType;
  endpointUrl: string;
  model: string;
  voice: string;
  speed: string;
  apiKey: string;
  clearApiKey: boolean;
  hasApiKey: boolean;
  maskedApiKey: string | null;
  transport: LiveControlTransport;
  hostServerId: string | null;
  hostDisplayName: string | null;
  localPort: number | null;
  wsPath: string | null;
  extraConfig: Record<string, unknown> | null;
}

function defaultModelForProvider(provider: LiveControlProviderType): string {
  switch (provider) {
    case 'minicpm-o':
      return 'MiniCPM-o-5.5';
    case 'openai-realtime':
      return DEFAULT_OPENAI_REALTIME_MODEL;
    case 'gemini-live':
      return DEFAULT_GEMINI_LIVE_MODEL;
    case 'custom':
      return 'custom-live';
  }
}

function defaultEndpointForProvider(provider: LiveControlProviderType): string {
  switch (provider) {
    case 'minicpm-o':
      return 'wss://127.0.0.1:9529/v1/realtime';
    case 'openai-realtime':
      return 'wss://api.openai.com/v1/realtime';
    case 'gemini-live':
      return 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent';
    case 'custom':
      return 'wss://127.0.0.1:8080/ws';
  }
}

function createDraft(provider: LiveControlProviderType = 'minicpm-o'): DraftProfile {
  return {
    id: `lc_${Date.now().toString(36)}`,
    name: provider === 'minicpm-o' ? 'MiniCPM-o Local' : provider,
    provider,
    endpointUrl: defaultEndpointForProvider(provider),
    model: defaultModelForProvider(provider),
    voice: '',
    speed: '1',
    apiKey: '',
    clearApiKey: false,
    hasApiKey: false,
    maskedApiKey: null,
    transport: 'direct',
    hostServerId: null,
    hostDisplayName: null,
    localPort: null,
    wsPath: null,
    extraConfig: null,
  };
}

export function LiveControlSettingsModal() {
  const { t } = useTranslation();
  const state = useLiveControlState();
  const discoveredMachines = useLiveControlTargets();
  const [drafts, setDrafts] = useState<DraftProfile[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!state.settingsOpen) return;
    const mapped: DraftProfile[] = state.profiles.map((p) => ({
      id: p.id,
      name: p.name,
      provider: p.provider,
      endpointUrl: p.endpointUrl,
      model: p.model,
      voice: p.voice ?? '',
      speed: p.speed !== null ? String(p.speed) : '',
      apiKey: '',
      clearApiKey: false,
      hasApiKey: p.hasApiKey,
      maskedApiKey: p.maskedApiKey,
      transport: p.transport === 'p2p' ? 'p2p' : 'direct',
      hostServerId: p.hostServerId ?? null,
      hostDisplayName: p.hostDisplayName ?? null,
      localPort: p.localPort ?? null,
      wsPath: p.wsPath ?? null,
      extraConfig: p.extraConfig ?? null,
    }));
    setDrafts(mapped);
    const initialActive = state.activeProfileId ?? mapped[0]?.id ?? null;
    setActiveId(initialActive);
    setEditingId(initialActive);
    setError(null);
  }, [state.settingsOpen, state.profiles, state.activeProfileId]);

  if (!state.settingsOpen) return null;

  const current = drafts.find((d) => d.id === editingId) ?? drafts[0] ?? null;
  const savedProfileForCurrent = current ? state.profiles.find((p) => p.id === current.id) : undefined;
  const needsSessionApiKey = Boolean(
    current
    && current.hasApiKey
    && !current.clearApiKey
    && !current.apiKey.trim()
    && savedProfileForCurrent
    && (current.provider === 'openai-realtime' || current.provider === 'gemini-live')
    && !liveControlFleetRegistry.getEphemeralApiKey({
      id: current.id,
      provider: current.provider,
      endpointUrl: current.endpointUrl,
    }),
  );

  const updateCurrent = (patch: Partial<DraftProfile>) => {
    if (!current) return;
    setDrafts((prev) => prev.map((d) => {
      if (d.id !== current.id) return d;
      const scopeChanged = (
        (patch.provider !== undefined && patch.provider !== d.provider)
        || (patch.endpointUrl !== undefined && patch.endpointUrl.trim() !== d.endpointUrl.trim())
      );
      return {
        ...d,
        ...patch,
        // Clear pending plaintext key when switching provider or endpoint so keys never leak across scopes.
        ...(scopeChanged ? { apiKey: '', clearApiKey: false } : {}),
      };
    }));
  };

  const addProfile = () => {
    const next = createDraft('minicpm-o');
    setDrafts((prev) => [...prev, next]);
    setEditingId(next.id);
    if (!activeId) setActiveId(next.id);
  };

  const removeCurrent = () => {
    if (!current) return;
    setDrafts((prev) => {
      const next = prev.filter((d) => d.id !== current.id);
      if (editingId === current.id) setEditingId(next[0]?.id ?? null);
      if (activeId === current.id) setActiveId(next[0]?.id ?? null);
      return next;
    });
  };

  const handleSave = async () => {
    if (!state.configLoaded) return;
    setError(null);
    const payloadProfiles: LiveControlProfileUpdate[] = [];
    const pendingKeys: Array<{ id: string; apiKey?: string | null; clearApiKey?: boolean }> = [];

    for (const draft of drafts) {
      const urlCheck = validateLiveControlEndpointUrl(draft.endpointUrl);
      if (draft.transport !== 'p2p' && !urlCheck.ok) {
        setError(t('live_control.settings_invalid_url', { name: draft.name || draft.id }));
        return;
      }
      if (!draft.name.trim() || !draft.model.trim()) {
        setError(t('live_control.settings_required_fields'));
        return;
      }
      const speedNum = draft.speed.trim() ? Number(draft.speed) : null;
      if (speedNum !== null && (!Number.isFinite(speedNum) || speedNum < 0.25 || speedNum > 4)) {
        setError(t('live_control.settings_invalid_speed'));
        return;
      }
      const base = liveControlProfileToUpdate({
        id: draft.id,
        name: draft.name.trim(),
        provider: draft.provider,
        endpointUrl: urlCheck.ok ? urlCheck.url : draft.endpointUrl,
        model: draft.model.trim(),
        voice: draft.voice.trim() || null,
        speed: speedNum,
        hasApiKey: draft.hasApiKey,
        maskedApiKey: draft.maskedApiKey,
        extraConfig: draft.extraConfig,
        transport: draft.transport,
        hostServerId: draft.hostServerId,
        hostDisplayName: draft.hostDisplayName,
        localPort: draft.localPort,
        wsPath: draft.wsPath,
      });
      payloadProfiles.push({
        ...base,
        ...(draft.clearApiKey ? { clearApiKey: true } : {}),
        ...(draft.apiKey.trim() && !draft.clearApiKey ? { apiKey: draft.apiKey.trim() } : {}),
      });
      if (draft.clearApiKey || draft.apiKey.trim()) {
        pendingKeys.push({
          id: draft.id,
          clearApiKey: draft.clearApiKey,
          apiKey: draft.clearApiKey ? null : draft.apiKey.trim(),
        });
      }
    }

    setSaving(true);
    // Ephemeral API key cache updates ONLY after server save succeeds.
    const res = await liveControlSessionHub.saveConfig(
      {
        activeProfileId: activeId && payloadProfiles.some((p) => p.id === activeId)
          ? activeId
          : (payloadProfiles[0]?.id ?? null),
        profiles: payloadProfiles,
      },
      { pendingKeys },
    );
    setSaving(false);
    if (!res.ok) {
      const errKey = res.error ? `live_control.reason_${res.error}` : 'live_control.settings_save_failed';
      const translated = t(errKey);
      setError(translated === errKey ? t('live_control.settings_save_failed') : translated);
      return;
    }
    liveControlSessionHub.setSettingsOpen(false);
  };

  return (
    <div
      class="live-control-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('live_control.settings_title')}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) liveControlSessionHub.setSettingsOpen(false);
      }}
    >
      <div class="live-control-modal">
        <header class="live-control-modal-header">
          <strong>{t('live_control.settings_title')}</strong>
          <button
            type="button"
            class="live-control-icon-btn"
            aria-label={t('window.close')}
            onClick={() => liveControlSessionHub.setSettingsOpen(false)}
          >×</button>
        </header>

        <div class="live-control-modal-body">
          <LiveControlSetupWizard onBound={() => liveControlSessionHub.setSettingsOpen(false)} />

          <div class="live-control-profile-bar">
            <div class="live-control-profile-tabs" role="tablist">
              {drafts.map((draft) => (
                <button
                  key={draft.id}
                  type="button"
                  role="tab"
                  aria-selected={current?.id === draft.id}
                  class={`live-control-profile-tab${current?.id === draft.id ? ' is-active' : ''}`}
                  onClick={() => setEditingId(draft.id)}
                >
                  {draft.name || draft.provider}
                  {activeId === draft.id ? ' ★' : ''}
                </button>
              ))}
            </div>
            <button type="button" class="live-control-btn" onClick={addProfile}>
              + {t('live_control.add_profile')}
            </button>
          </div>

          {current ? (
            <div class="live-control-form">
              <label class="live-control-field">
                <span>{t('live_control.profile_name')}</span>
                <input
                  type="text"
                  value={current.name}
                  onInput={(e) => updateCurrent({ name: (e.currentTarget as HTMLInputElement).value })}
                />
              </label>

              <label class="live-control-field">
                <span>{t('live_control.provider_type')}</span>
                <select
                  value={current.provider}
                  onChange={(e) => {
                    const nextProvider = (e.currentTarget as HTMLSelectElement).value as LiveControlProviderType;
                    updateCurrent({
                      provider: nextProvider,
                      model: defaultModelForProvider(nextProvider),
                      endpointUrl: defaultEndpointForProvider(nextProvider),
                    });
                  }}
                >
                  {LIVE_CONTROL_PROVIDER_TYPES.map((type) => (
                    <option key={type} value={type}>{t(`live_control.provider_${type}`)}</option>
                  ))}
                </select>
              </label>

              <label class="live-control-field">
                <span>{t('live_control.endpoint_url')}</span>
                <input
                  type="url"
                  placeholder="wss://192.168.2.70:9529/v1/realtime"
                  value={current.endpointUrl}
                  onInput={(e) => updateCurrent({ endpointUrl: (e.currentTarget as HTMLInputElement).value })}
                />
              </label>

              <div class="live-control-form-row">
                <label class="live-control-field">
                  <span>{t('live_control.model_name')}</span>
                  <input
                    type="text"
                    value={current.model}
                    onInput={(e) => updateCurrent({ model: (e.currentTarget as HTMLInputElement).value })}
                  />
                </label>
                <label class="live-control-field">
                  <span>{t('live_control.voice_name')}</span>
                  <input
                    type="text"
                    value={current.voice}
                    onInput={(e) => updateCurrent({ voice: (e.currentTarget as HTMLInputElement).value })}
                  />
                </label>
                <label class="live-control-field is-narrow">
                  <span>{t('live_control.speed')}</span>
                  <input
                    type="number"
                    step="0.1"
                    min="0.25"
                    max="4"
                    value={current.speed}
                    onInput={(e) => updateCurrent({ speed: (e.currentTarget as HTMLInputElement).value })}
                  />
                </label>
              </div>

              <label class="live-control-field">
                <span>
                  {t('live_control.api_key')}
                  {current.hasApiKey && current.maskedApiKey ? ` (${current.maskedApiKey})` : ''}
                </span>
                <div class="live-control-inline-row">
                  <input
                    type="password"
                    autocomplete="off"
                    placeholder={current.hasApiKey ? t('live_control.api_key_saved_placeholder') : t('live_control.api_key_placeholder')}
                    value={current.apiKey}
                    disabled={current.clearApiKey}
                    onInput={(e) => updateCurrent({ apiKey: (e.currentTarget as HTMLInputElement).value })}
                  />
                  {current.hasApiKey && (
                    <button
                      type="button"
                      class={`live-control-btn${current.clearApiKey ? ' is-danger' : ''}`}
                      onClick={() => updateCurrent({ clearApiKey: !current.clearApiKey, apiKey: '' })}
                    >
                      {t(current.clearApiKey ? 'live_control.keep_api_key' : 'live_control.clear_api_key')}
                    </button>
                  )}
                </div>
                {needsSessionApiKey && (
                  <small class="live-control-muted">{t('live_control.api_key_session_required')}</small>
                )}
              </label>

              <div class="live-control-inline-row">
                <button
                  type="button"
                  class="live-control-btn"
                  disabled={activeId === current.id}
                  onClick={() => setActiveId(current.id)}
                >
                  {activeId === current.id ? t('live_control.active_profile') : t('live_control.set_active')}
                </button>
                <button type="button" class="live-control-btn is-danger" onClick={removeCurrent}>
                  {t('live_control.delete_profile')}
                </button>
              </div>
            </div>
          ) : (
            <p class="live-control-muted">{t('live_control.no_profiles_hint')}</p>
          )}

          <div class="live-control-section">
            <div class="live-control-field">
              <span>{t('live_control.audio_mode_label')}</span>
              <div class="live-control-inline-row">
                <button
                  type="button"
                  class={`live-control-btn${state.headphoneFullDuplex ? ' is-active' : ''}`}
                  aria-pressed={state.headphoneFullDuplex}
                  onClick={() => liveControlFleetRegistry.setHeadphoneFullDuplex(!state.headphoneFullDuplex)}
                >
                  {t(state.headphoneFullDuplex ? 'live_control.headphone_mode_on' : 'live_control.headphone_mode_off')}
                </button>
              </div>
              <small class="live-control-muted">{t('live_control.headphone_mode_hint')}</small>
            </div>

            <details class="live-control-advanced">
              <summary class="live-control-advanced-summary">{t('live_control.advanced_options')}</summary>
              <div class="live-control-advanced-body">
                <label class="live-control-checkbox">
                  <input
                    type="checkbox"
                    checked={state.confirmFleetBroadcast}
                    onChange={(e) => liveControlFleetRegistry.setConfirmFleetBroadcast((e.currentTarget as HTMLInputElement).checked)}
                  />
                  <span>{t('live_control.confirm_fleet_broadcast')}</span>
                </label>

                <label class="live-control-field">
                  <span>{t('live_control.carousel_interval')}</span>
                  <select
                    value={String(state.carouselIntervalMs)}
                    onChange={(e) => liveControlFleetRegistry.setCarouselIntervalMs(Number((e.currentTarget as HTMLSelectElement).value))}
                  >
                    <option value="2000">2s</option>
                    <option value="3000">3s</option>
                    <option value="5000">5s</option>
                    <option value="10000">10s</option>
                  </select>
                </label>

                {canUseLocalLiveControl() && (
                  <label class="live-control-field">
                    <span>{t('live_control.local_node_binding')}</span>
                    <select
                      value={state.manualLocalNodeId ?? ''}
                      onChange={(e) => liveControlFleetRegistry.setManualLocalNodeId((e.currentTarget as HTMLSelectElement).value || null)}
                    >
                      <option value="">{t('live_control.local_node_auto')}</option>
                      {discoveredMachines.map((m) => (
                        <option key={m.id} value={m.nodeId ?? m.serverId ?? m.id}>
                          {m.selector === '#0' && m.name === '#0' ? t('live_control.this_computer') : m.name} ({m.nodeId ?? m.serverId ?? m.id})
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            </details>
          </div>

          {error && <p class="live-control-error" role="alert">{error}</p>}
        </div>

        <footer class="live-control-modal-footer">
          <button type="button" class="live-control-btn" onClick={() => liveControlSessionHub.setSettingsOpen(false)}>
            {t('common.cancel')}
          </button>
          <button type="button" class="live-control-btn is-primary" disabled={saving || !state.configLoaded} onClick={() => { void handleSave(); }}>
            {saving ? t('common.saving') : t('common.save')}
          </button>
        </footer>
      </div>
    </div>
  );
}
