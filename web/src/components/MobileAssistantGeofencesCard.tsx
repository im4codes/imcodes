import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { MobileAssistantDeviceSummary } from '@shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_GEOFENCE_EVENT,
  MOBILE_ASSISTANT_GEOFENCE_EVENT_LIST,
  MOBILE_ASSISTANT_GEOFENCE_LIMITS,
  MOBILE_ASSISTANT_GEOFENCE_RADIUS_PRESETS,
  MOBILE_ASSISTANT_GEOFENCE_STATE,
  MOBILE_ASSISTANT_GEOFENCE_STATUS,
  type MobileAssistantGeofenceEvent,
  type MobileAssistantGeofenceRule,
  type MobileAssistantGeofenceState,
} from '@shared/mobile-assistant-geofences.js';
import { fetchChannelSessionOptions } from '../api/channels.js';
import {
  createMobileAssistantGeofence,
  deleteMobileAssistantGeofence,
  listMobileAssistantDevices,
  listMobileAssistantGeofences,
  updateMobileAssistantGeofence,
} from '../api/mobile-assistant.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import { extractApiErrorMessage, resolveSelectedSessionOption } from '../util/channel-plugins-ui.js';
import {
  AgentSessionPickerModal,
  AgentSessionPickerTrigger,
  hasOpenAgentSessionPicker,
} from './AgentSessionPicker.js';

export interface MobileAssistantGeofencesCardProps {
  activeServerId?: string | null;
  activeSessionName?: string | null;
  serverNamesById?: Record<string, string> | null;
}

const DEFAULT_RADIUS = MOBILE_ASSISTANT_GEOFENCE_LIMITS.DEFAULT_RADIUS_METERS;
const DEFAULT_COOLDOWN_MINUTES = Math.round(MOBILE_ASSISTANT_GEOFENCE_LIMITS.DEFAULT_COOLDOWN_SECONDS / 60);
const MIN_COOLDOWN_MINUTES = Math.ceil(MOBILE_ASSISTANT_GEOFENCE_LIMITS.MIN_COOLDOWN_SECONDS / 60);
const MAX_COOLDOWN_MINUTES = Math.floor(MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_COOLDOWN_SECONDS / 60);

function formatRadiusLabel(meters: number): string {
  if (meters >= 1_000 && meters % 1_000 === 0) return `${meters / 1_000}km`;
  return `${meters}m`;
}

function formatCoord(value: number): string {
  return value.toFixed(6);
}

function formatTimestamp(ms: number | null): string {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '';
  }
}

function eventLabelKey(eventType: MobileAssistantGeofenceEvent): string {
  if (eventType === MOBILE_ASSISTANT_GEOFENCE_EVENT.ENTER) return 'mobile_assistant_geofences.event_enter';
  if (eventType === MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT) return 'mobile_assistant_geofences.event_exit';
  return 'mobile_assistant_geofences.event_both';
}

function stateLabelKey(state: MobileAssistantGeofenceState): string {
  if (state === MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE) return 'mobile_assistant_geofences.state_inside';
  if (state === MOBILE_ASSISTANT_GEOFENCE_STATE.OUTSIDE) return 'mobile_assistant_geofences.state_outside';
  return 'mobile_assistant_geofences.state_unknown';
}

function stateBadgeClass(state: MobileAssistantGeofenceState): string {
  if (state === MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE) return 'mag-pill is-inside';
  if (state === MOBILE_ASSISTANT_GEOFENCE_STATE.OUTSIDE) return 'mag-pill is-outside';
  return 'mag-pill';
}

export function MobileAssistantGeofencesCard({
  activeServerId = null,
  activeSessionName = null,
  serverNamesById = null,
}: MobileAssistantGeofencesCardProps) {
  const { t } = useTranslation();
  const [rules, setRules] = useState<MobileAssistantGeofenceRule[]>([]);
  const [devices, setDevices] = useState<MobileAssistantDeviceSummary[]>([]);
  const [availableSessions, setAvailableSessions] = useState<WorkPlanSessionOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorMode, setEditorMode] = useState<'create' | 'edit'>('create');
  const [editingRule, setEditingRule] = useState<MobileAssistantGeofenceRule | null>(null);
  const [name, setName] = useState('');
  const [latText, setLatText] = useState('');
  const [lngText, setLngText] = useState('');
  const [radiusText, setRadiusText] = useState(String(DEFAULT_RADIUS));
  const [eventType, setEventType] = useState<MobileAssistantGeofenceEvent>(MOBILE_ASSISTANT_GEOFENCE_EVENT.ENTER);
  const [selectedSession, setSelectedSession] = useState<WorkPlanSessionOption | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [cooldownMinText, setCooldownMinText] = useState(String(DEFAULT_COOLDOWN_MINUTES));
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [fillNotice, setFillNotice] = useState<string | null>(null);

  const tRef = useRef(t);
  tRef.current = t;
  const serverNamesRef = useRef(serverNamesById);
  serverNamesRef.current = serverNamesById;

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const [ruleList, deviceList, sessionResult] = await Promise.all([
        listMobileAssistantGeofences(signal),
        listMobileAssistantDevices(signal).catch(() => [] as MobileAssistantDeviceSummary[]),
        fetchChannelSessionOptions(signal, serverNamesRef.current, { includeSubSessions: true })
          .catch(() => ({ servers: [], sessions: [] })),
      ]);
      if (signal?.aborted) return;
      setRules(ruleList);
      setDevices(deviceList);
      setAvailableSessions(sessionResult.sessions);
    } catch (err) {
      if (signal?.aborted) return;
      setError(extractApiErrorMessage(err, tRef.current('mobile_assistant_geofences.error_load')));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  useEffect(() => {
    if (!editorOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (pickerOpen || hasOpenAgentSessionPicker()) return;
      e.preventDefault();
      setEditorOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [editorOpen, pickerOpen]);

  const devicesWithLocation = useMemo(
    () => devices.filter((d) => d.cachedLocation !== null),
    [devices],
  );

  const deviceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of devices) map.set(d.deviceId, d.deviceName);
    return map;
  }, [devices]);

  const openCreateModal = () => {
    setEditorMode('create');
    setEditingRule(null);
    setName('');
    setLatText('');
    setLngText('');
    setRadiusText(String(DEFAULT_RADIUS));
    setEventType(MOBILE_ASSISTANT_GEOFENCE_EVENT.ENTER);
    setSelectedSession(null);
    setPrompt('');
    setDeviceId('');
    setCooldownMinText(String(DEFAULT_COOLDOWN_MINUTES));
    setEnabled(true);
    setEditorError(null);
    setFillNotice(null);
    setEditorOpen(true);
  };

  const openEditModal = (rule: MobileAssistantGeofenceRule) => {
    setEditorMode('edit');
    setEditingRule(rule);
    setName(rule.name);
    setLatText(formatCoord(rule.latitude));
    setLngText(formatCoord(rule.longitude));
    setRadiusText(String(rule.radiusMeters));
    setEventType(rule.eventType);
    setSelectedSession(
      resolveSelectedSessionOption(
        rule.targetServerId,
        rule.targetSessionName,
        availableSessions,
        serverNamesById,
      ),
    );
    setPrompt(rule.prompt);
    setDeviceId(rule.deviceId ?? '');
    setCooldownMinText(String(Math.max(MIN_COOLDOWN_MINUTES, Math.round(rule.cooldownSeconds / 60))));
    setEnabled(rule.enabled);
    setEditorError(null);
    setFillNotice(null);
    setEditorOpen(true);
  };

  const applyDeviceLocation = (dev: MobileAssistantDeviceSummary) => {
    if (!dev.cachedLocation) return;
    setLatText(formatCoord(dev.cachedLocation.latitude));
    setLngText(formatCoord(dev.cachedLocation.longitude));
    setEditorError(null);
    setFillNotice(t('mobile_assistant_geofences.filled_from_device', { name: dev.deviceName }));
  };

  const handleOneTapFillLocation = () => {
    if (devicesWithLocation.length === 0) return;
    const preferred = deviceId
      ? devicesWithLocation.find((d) => d.deviceId === deviceId)
      : undefined;
    applyDeviceLocation(preferred ?? devicesWithLocation[0]!);
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (saving) return;

    const cleanName = name.trim();
    const lat = Number(latText.trim());
    const lng = Number(lngText.trim());
    const radiusMeters = Math.round(Number(radiusText.trim()));
    const cooldownMinutes = Number(cooldownMinText.trim());
    const cooldownSeconds = Math.round(cooldownMinutes * 60);
    const cleanPrompt = prompt.trim();

    if (!cleanName) {
      setEditorError(t('mobile_assistant_geofences.error_name_required'));
      return;
    }
    if (!latText.trim() || !lngText.trim() || !Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      setEditorError(t('mobile_assistant_geofences.error_coords_invalid'));
      return;
    }
    if (
      !Number.isFinite(radiusMeters)
      || radiusMeters < MOBILE_ASSISTANT_GEOFENCE_LIMITS.MIN_RADIUS_METERS
      || radiusMeters > MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_RADIUS_METERS
    ) {
      setEditorError(t('mobile_assistant_geofences.error_radius_invalid', {
        min: MOBILE_ASSISTANT_GEOFENCE_LIMITS.MIN_RADIUS_METERS,
        max: MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_RADIUS_METERS,
      }));
      return;
    }
    if (!selectedSession) {
      setEditorError(t('mobile_assistant_geofences.error_session_required'));
      return;
    }
    if (!cleanPrompt) {
      setEditorError(t('mobile_assistant_geofences.error_prompt_required'));
      return;
    }
    if (
      !Number.isFinite(cooldownSeconds)
      || cooldownSeconds < MOBILE_ASSISTANT_GEOFENCE_LIMITS.MIN_COOLDOWN_SECONDS
      || cooldownSeconds > MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_COOLDOWN_SECONDS
    ) {
      setEditorError(t('mobile_assistant_geofences.error_cooldown_invalid', {
        min: MIN_COOLDOWN_MINUTES,
        max: MAX_COOLDOWN_MINUTES,
      }));
      return;
    }

    setSaving(true);
    setEditorError(null);
    try {
      if (editorMode === 'create') {
        const created = await createMobileAssistantGeofence({
          name: cleanName,
          deviceId: deviceId || null,
          latitude: lat,
          longitude: lng,
          radiusMeters,
          eventType,
          targetServerId: selectedSession.serverId,
          targetSessionName: selectedSession.sessionName,
          prompt: cleanPrompt,
          cooldownSeconds,
          enabled,
        });
        setRules((prev) => [created, ...prev]);
      } else if (editingRule) {
        const updated = await updateMobileAssistantGeofence(editingRule.id, {
          name: cleanName,
          deviceId: deviceId || null,
          latitude: lat,
          longitude: lng,
          radiusMeters,
          eventType,
          targetServerId: selectedSession.serverId,
          targetSessionName: selectedSession.sessionName,
          prompt: cleanPrompt,
          cooldownSeconds,
          enabled,
        });
        setRules((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      }
      setEditorOpen(false);
    } catch (err) {
      setEditorError(extractApiErrorMessage(err, t('mobile_assistant_geofences.error_save')));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (rule: MobileAssistantGeofenceRule) => {
    setBusyId(rule.id);
    setError(null);
    try {
      const updated = await updateMobileAssistantGeofence(rule.id, { enabled: !rule.enabled });
      setRules((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch (err) {
      setError(extractApiErrorMessage(err, t('mobile_assistant_geofences.error_save')));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (ruleId: string) => {
    setBusyId(ruleId);
    setError(null);
    try {
      await deleteMobileAssistantGeofence(ruleId);
      setRules((prev) => prev.filter((item) => item.id !== ruleId));
      setConfirmDeleteId(null);
    } catch (err) {
      setError(extractApiErrorMessage(err, t('mobile_assistant_geofences.error_delete')));
    } finally {
      setBusyId(null);
    }
  };

  const resolveSessionLabel = (rule: MobileAssistantGeofenceRule): string => {
    const matched = availableSessions.find(
      (s) => s.serverId === rule.targetServerId && s.sessionName === rule.targetSessionName,
    );
    const serverName = matched?.serverName || serverNamesById?.[rule.targetServerId] || rule.targetServerId;
    const sessionLabel = matched?.sessionLabel || matched?.projectName || rule.targetSessionName;
    return `${sessionLabel} · ${serverName}`;
  };

  return (
    <div class="settings-card mag-card" data-testid="mobile-assistant-geofences-card">
      <div class="mag-head">
        <div>
          <h2 class="settings-card-heading">{t('mobile_assistant_geofences.title')}</h2>
          <p class="mag-desc">{t('mobile_assistant_geofences.desc')}</p>
        </div>
        <button
          type="button"
          class="settings-btn-primary mag-add-btn"
          data-testid="mag-add-btn"
          onClick={openCreateModal}
          disabled={rules.length >= MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_RULES_PER_USER}
        >
          {t('mobile_assistant_geofences.add_rule')}
        </button>
      </div>

      {error && <div class="mag-banner is-err" role="alert">{error}</div>}

      {loading ? (
        <p class="mag-muted">{t('mobile_assistant_geofences.loading')}</p>
      ) : rules.length === 0 ? (
        <p class="mag-muted" data-testid="mag-empty-state">{t('mobile_assistant_geofences.empty')}</p>
      ) : (
        <div class="mag-rule-list" data-testid="mag-rule-list">
          {rules.map((rule) => {
            const deviceLabel = rule.deviceId
              ? (deviceNameById.get(rule.deviceId) ?? rule.deviceId)
              : t('mobile_assistant_geofences.all_devices');
            const statusText = rule.lastStatus === MOBILE_ASSISTANT_GEOFENCE_STATUS.DISPATCHED
              ? t('mobile_assistant_geofences.status_dispatched')
              : rule.lastStatus === MOBILE_ASSISTANT_GEOFENCE_STATUS.DAEMON_OFFLINE
                ? t('mobile_assistant_geofences.status_daemon_offline')
                : null;
            return (
              <div
                key={rule.id}
                class={`mag-rule-row${rule.enabled ? '' : ' is-disabled'}`}
                data-testid={`mag-rule-row-${rule.id}`}
              >
                <div class="mag-rule-main">
                  <div class="mag-rule-title-line">
                    <span class="mag-rule-name">{rule.name}</span>
                    <span class="mag-pill is-event">{t(eventLabelKey(rule.eventType))}</span>
                    <span class={stateBadgeClass(rule.lastState)}>{t(stateLabelKey(rule.lastState))}</span>
                    {!rule.enabled && (
                      <span class="mag-pill">{t('mobile_assistant_geofences.disabled_badge')}</span>
                    )}
                  </div>
                  <div class="mag-rule-meta">
                    <span>{t('mobile_assistant_geofences.meta_radius', { radius: formatRadiusLabel(rule.radiusMeters) })}</span>
                    <span>{t('mobile_assistant_geofences.meta_device', { device: deviceLabel })}</span>
                    <span>{t('mobile_assistant_geofences.meta_cooldown', { minutes: Math.round(rule.cooldownSeconds / 60) })}</span>
                  </div>
                  <div class="mag-rule-target">
                    {t('mobile_assistant_geofences.meta_target', { target: resolveSessionLabel(rule) })}
                  </div>
                  <div class="mag-rule-prompt">{rule.prompt}</div>
                  {rule.lastTriggeredAt && (
                    <div class="mag-rule-last">
                      {t('mobile_assistant_geofences.last_triggered', {
                        time: formatTimestamp(rule.lastTriggeredAt),
                      })}
                      {statusText && <span class={`mag-status-tag ${rule.lastStatus === MOBILE_ASSISTANT_GEOFENCE_STATUS.DAEMON_OFFLINE ? 'is-warn' : 'is-ok'}`}>{statusText}</span>}
                    </div>
                  )}
                </div>

                <div class="mag-rule-actions">
                  <button
                    type="button"
                    class="settings-btn-secondary mag-action-btn"
                    data-testid={`mag-toggle-${rule.id}`}
                    disabled={busyId === rule.id}
                    onClick={() => void handleToggleEnabled(rule)}
                  >
                    {rule.enabled ? t('mobile_assistant_geofences.disable') : t('mobile_assistant_geofences.enable')}
                  </button>
                  <button
                    type="button"
                    class="settings-btn-secondary mag-action-btn"
                    data-testid={`mag-edit-${rule.id}`}
                    disabled={busyId === rule.id}
                    onClick={() => openEditModal(rule)}
                  >
                    {t('mobile_assistant_geofences.edit')}
                  </button>
                  {confirmDeleteId === rule.id ? (
                    <>
                      <button
                        type="button"
                        class="settings-btn-danger mag-action-btn"
                        data-testid={`mag-confirm-delete-${rule.id}`}
                        disabled={busyId === rule.id}
                        onClick={() => void handleDelete(rule.id)}
                      >
                        {t('common.confirm')}
                      </button>
                      <button
                        type="button"
                        class="settings-btn-secondary mag-action-btn"
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        {t('common.cancel')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      class="settings-btn-secondary mag-action-btn"
                      data-testid={`mag-delete-${rule.id}`}
                      disabled={busyId === rule.id}
                      onClick={() => setConfirmDeleteId(rule.id)}
                    >
                      {t('common.delete')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {editorOpen && createPortal(
        <div
          class="mag-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={editorMode === 'create'
            ? t('mobile_assistant_geofences.modal_create_title')
            : t('mobile_assistant_geofences.modal_edit_title')}
          data-testid="mag-editor-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !pickerOpen) setEditorOpen(false);
          }}
        >
          <div class="mag-modal-card">
            <header class="mag-modal-header">
              <h3 class="mag-modal-title">
                {editorMode === 'create'
                  ? t('mobile_assistant_geofences.modal_create_title')
                  : t('mobile_assistant_geofences.modal_edit_title')}
              </h3>
              <button
                type="button"
                class="mag-close-btn"
                aria-label={t('common.close')}
                onClick={() => setEditorOpen(false)}
              >
                ✕
              </button>
            </header>

            <form class="mag-form" onSubmit={handleSubmit}>
              <div class="mag-field">
                <label class="mag-label" for="mag-name">
                  {t('mobile_assistant_geofences.field_name')}
                  <span class="mag-required"> *</span>
                </label>
                <input
                  id="mag-name"
                  type="text"
                  class="mag-input"
                  data-testid="mag-name-input"
                  maxLength={MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_NAME_CHARS}
                  value={name}
                  placeholder={t('mobile_assistant_geofences.field_name_placeholder')}
                  onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
                />
              </div>

              <div class="mag-field">
                <div class="mag-label-row">
                  <label class="mag-label">{t('mobile_assistant_geofences.field_coords')}<span class="mag-required"> *</span></label>
                  <button
                    type="button"
                    class="mag-chip-btn is-accent"
                    data-testid="mag-fill-phone-location-btn"
                    disabled={devicesWithLocation.length === 0}
                    onClick={handleOneTapFillLocation}
                  >
                    {t('mobile_assistant_geofences.fill_from_phone')}
                  </button>
                </div>
                <div class="mag-grid-2">
                  <input
                    id="mag-lat"
                    type="number"
                    step="any"
                    class="mag-input"
                    data-testid="mag-lat-input"
                    placeholder={t('mobile_assistant_geofences.field_latitude_placeholder')}
                    value={latText}
                    onInput={(e) => setLatText((e.currentTarget as HTMLInputElement).value)}
                  />
                  <input
                    id="mag-lng"
                    type="number"
                    step="any"
                    class="mag-input"
                    data-testid="mag-lng-input"
                    placeholder={t('mobile_assistant_geofences.field_longitude_placeholder')}
                    value={lngText}
                    onInput={(e) => setLngText((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
                {devicesWithLocation.length > 1 && (
                  <div class="mag-chip-row">
                    {devicesWithLocation.map((dev) => (
                      <button
                        key={dev.deviceId}
                        type="button"
                        class="mag-chip-btn"
                        data-testid={`mag-fill-device-${dev.deviceId}`}
                        onClick={() => applyDeviceLocation(dev)}
                      >
                        {dev.deviceName}
                      </button>
                    ))}
                  </div>
                )}
                {devicesWithLocation.length === 0 && (
                  <p class="mag-help">{t('mobile_assistant_geofences.no_phone_location_hint')}</p>
                )}
                {fillNotice && <p class="mag-help is-ok">{fillNotice}</p>}
              </div>

              <div class="mag-grid-2">
                <div class="mag-field">
                  <label class="mag-label" for="mag-event">{t('mobile_assistant_geofences.field_event')}</label>
                  <select
                    id="mag-event"
                    class="mag-input"
                    data-testid="mag-event-select"
                    value={eventType}
                    onInput={(e) => setEventType((e.currentTarget as HTMLSelectElement).value as MobileAssistantGeofenceEvent)}
                    onChange={(e) => setEventType((e.currentTarget as HTMLSelectElement).value as MobileAssistantGeofenceEvent)}
                  >
                    {MOBILE_ASSISTANT_GEOFENCE_EVENT_LIST.map((ev) => (
                      <option key={ev} value={ev}>{t(eventLabelKey(ev))}</option>
                    ))}
                  </select>
                </div>

                <div class="mag-field">
                  <label class="mag-label" for="mag-radius">{t('mobile_assistant_geofences.field_radius')}</label>
                  <input
                    id="mag-radius"
                    type="number"
                    min={MOBILE_ASSISTANT_GEOFENCE_LIMITS.MIN_RADIUS_METERS}
                    max={MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_RADIUS_METERS}
                    class="mag-input"
                    data-testid="mag-radius-input"
                    value={radiusText}
                    onInput={(e) => setRadiusText((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
              </div>

              <div class="mag-chip-row">
                {MOBILE_ASSISTANT_GEOFENCE_RADIUS_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    class={`mag-chip-btn${Number(radiusText) === preset ? ' is-active' : ''}`}
                    data-testid={`mag-radius-preset-${preset}`}
                    onClick={() => setRadiusText(String(preset))}
                  >
                    {formatRadiusLabel(preset)}
                  </button>
                ))}
              </div>

              <div class="mag-field">
                <label class="mag-label">
                  {t('mobile_assistant_geofences.field_target_session')}
                  <span class="mag-required"> *</span>
                </label>
                <AgentSessionPickerTrigger
                  selected={selectedSession}
                  placeholder={t('mobile_assistant_geofences.pick_session_placeholder')}
                  allowClear
                  testId="mag-session-trigger"
                  onOpen={() => setPickerOpen(true)}
                  onClear={() => setSelectedSession(null)}
                />
              </div>

              <div class="mag-field">
                <label class="mag-label" for="mag-prompt">
                  {t('mobile_assistant_geofences.field_prompt')}
                  <span class="mag-required"> *</span>
                </label>
                <textarea
                  id="mag-prompt"
                  class="mag-textarea"
                  rows={3}
                  data-testid="mag-prompt-input"
                  maxLength={MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_PROMPT_CHARS}
                  value={prompt}
                  placeholder={t('mobile_assistant_geofences.field_prompt_placeholder')}
                  onInput={(e) => setPrompt((e.currentTarget as HTMLTextAreaElement).value)}
                />
              </div>

              <div class="mag-grid-2">
                <div class="mag-field">
                  <label class="mag-label" for="mag-device">{t('mobile_assistant_geofences.field_device')}</label>
                  <select
                    id="mag-device"
                    class="mag-input"
                    data-testid="mag-device-select"
                    value={deviceId}
                    onInput={(e) => setDeviceId((e.currentTarget as HTMLSelectElement).value)}
                    onChange={(e) => setDeviceId((e.currentTarget as HTMLSelectElement).value)}
                  >
                    <option value="">{t('mobile_assistant_geofences.all_devices')}</option>
                    {devices.map((dev) => (
                      <option key={dev.deviceId} value={dev.deviceId}>{dev.deviceName}</option>
                    ))}
                  </select>
                </div>

                <div class="mag-field">
                  <label class="mag-label" for="mag-cooldown">{t('mobile_assistant_geofences.field_cooldown')}</label>
                  <input
                    id="mag-cooldown"
                    type="number"
                    min={MIN_COOLDOWN_MINUTES}
                    max={MAX_COOLDOWN_MINUTES}
                    class="mag-input"
                    data-testid="mag-cooldown-input"
                    value={cooldownMinText}
                    onInput={(e) => setCooldownMinText((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
              </div>

              <label class="mag-checkbox-row" for="mag-enabled">
                <input
                  id="mag-enabled"
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{t('mobile_assistant_geofences.field_enabled')}</span>
              </label>

              {editorError && <div class="mag-banner is-err" role="alert">{editorError}</div>}

              <footer class="mag-modal-footer">
                <button type="button" class="settings-btn-secondary" onClick={() => setEditorOpen(false)} disabled={saving}>
                  {t('common.cancel')}
                </button>
                <button type="submit" class="settings-btn-primary" data-testid="mag-save-btn" disabled={saving}>
                  {saving ? t('mobile_assistant_geofences.saving') : t('common.save')}
                </button>
              </footer>
            </form>
          </div>

          <AgentSessionPickerModal
            open={pickerOpen}
            title={t('mobile_assistant_geofences.pick_session_title')}
            hostServerId={activeServerId}
            hostSessionKey={activeSessionName}
            availableSessions={availableSessions}
            selectedTarget={selectedSession}
            allowClear
            testIdPrefix="mag-session-picker"
            onSelect={(next) => setSelectedSession(next)}
            onClose={() => setPickerOpen(false)}
          />
        </div>,
        document.body,
      )}
    </div>
  );
}
