import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  emptyMobileAssistantCapabilities,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT,
  mergeCachedLocationSameFix,
  normalizeCachedLocation,
  normalizeCapabilities,
  normalizeDeviceId,
  normalizeDeviceName,
  normalizePlatform,
  resolveMobileAssistantPlace,
  type MobileAssistantCachedLocation,
  type MobileAssistantDeviceSummary,
} from '@shared/mobile-assistant.js';
import {
  computeGeofenceDistanceMeters,
  formatGeofenceDistanceLabel,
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
import { ApiError } from '../api.js';
import { fetchChannelSessionOptions } from '../api/channels.js';
import {
  createMobileAssistantGeofence,
  deleteMobileAssistantGeofence,
  listMobileAssistantDevices,
  listMobileAssistantGeofences,
  updateMobileAssistantGeofence,
} from '../api/mobile-assistant.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import {
  getNativePersonalAssistantCurrentLocation,
  getNativePersonalAssistantStatus,
  hasNativePersonalAssistant,
  isNativeLocationStale,
  notifyMobileAssistantLocationUpdated,
  syncNativePersonalAssistantDevice,
  type NativePersonalAssistantStatus,
} from '../mobile-assistant-bridge.js';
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

function isGeofencesNotFoundError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 404
      || err.code === MOBILE_ASSISTANT_ERROR.NOT_FOUND
      || err.errorCode === MOBILE_ASSISTANT_ERROR.NOT_FOUND;
  }
  return false;
}

function nativeStatusToDeviceSummary(
  status: NativePersonalAssistantStatus | null,
): MobileAssistantDeviceSummary | null {
  if (!status || status.supported === false) return null;
  const deviceId = normalizeDeviceId(status.deviceId);
  const platform = normalizePlatform(status.platform);
  const deviceName = normalizeDeviceName(status.deviceName);
  if (!deviceId || !platform || !deviceName) return null;
  const capabilities = normalizeCapabilities(status.capabilities ?? {}) ?? emptyMobileAssistantCapabilities();
  const cachedLocation = status.cachedLocation ? normalizeCachedLocation(status.cachedLocation) : null;
  const now = Date.now();
  return {
    deviceId,
    platform,
    deviceName,
    osVersion: typeof status.osVersion === 'string' && status.osVersion.trim() ? status.osVersion.trim() : null,
    capabilities,
    hasPushToken: Boolean(typeof status.pushToken === 'string' && status.pushToken.trim()),
    pushBundleId: typeof status.pushBundleId === 'string' && status.pushBundleId.trim() ? status.pushBundleId.trim() : null,
    cachedLocation,
    cachedLocationAt: cachedLocation ? cachedLocation.timestampMs : null,
    lastSeenAt: now,
    updatedAt: now,
  };
}

function mergeDeviceLists(
  serverDevices: MobileAssistantDeviceSummary[],
  nativeDevice: MobileAssistantDeviceSummary | null,
): MobileAssistantDeviceSummary[] {
  const byId = new Map<string, MobileAssistantDeviceSummary>();
  for (const dev of serverDevices) {
    if (!dev?.deviceId) continue;
    byId.set(dev.deviceId, dev);
  }
  if (nativeDevice) {
    const existing = byId.get(nativeDevice.deviceId);
    if (!existing) {
      byId.set(nativeDevice.deviceId, nativeDevice);
    } else {
      const serverTs = existing.cachedLocation?.timestampMs ?? -1;
      const nativeTs = nativeDevice.cachedLocation?.timestampMs ?? -1;
      let mergedLocation = existing.cachedLocation;
      if (nativeDevice.cachedLocation) {
        if (!existing.cachedLocation || nativeTs > serverTs) {
          mergedLocation = nativeDevice.cachedLocation;
        } else if (nativeTs === serverTs) {
          mergedLocation = mergeCachedLocationSameFix(existing.cachedLocation, nativeDevice.cachedLocation);
        }
      }
      byId.set(nativeDevice.deviceId, {
        ...existing,
        deviceName: existing.deviceName || nativeDevice.deviceName,
        cachedLocation: mergedLocation,
        cachedLocationAt: mergedLocation ? mergedLocation.timestampMs : existing.cachedLocationAt,
      });
    }
  }
  return Array.from(byId.values());
}

function hasBrowserGeolocation(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.geolocation?.getCurrentPosition === 'function';
}

function mergeMonotonicLocation(
  prev: MobileAssistantCachedLocation | null | undefined,
  next: MobileAssistantCachedLocation,
): MobileAssistantCachedLocation {
  if (!prev) return next;
  if (next.timestampMs > prev.timestampMs) return next;
  if (next.timestampMs === prev.timestampMs) {
    return mergeCachedLocationSameFix(prev, next);
  }
  return prev;
}

export function MobileAssistantGeofencesCard({
  activeServerId = null,
  activeSessionName = null,
  serverNamesById = null,
}: MobileAssistantGeofencesCardProps) {
  const { t } = useTranslation();
  const [rules, setRules] = useState<MobileAssistantGeofenceRule[]>([]);
  const [devices, setDevices] = useState<MobileAssistantDeviceSummary[]>([]);
  const [localNativeDeviceId, setLocalNativeDeviceId] = useState<string | null>(null);
  const [deviceLoadError, setDeviceLoadError] = useState<string | null>(null);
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
  const [locateError, setLocateError] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const [refreshingTopLocation, setRefreshingTopLocation] = useState(false);
  const [topLocationError, setTopLocationError] = useState<string | null>(null);
  const [liveFallbackLocation, setLiveFallbackLocation] = useState<MobileAssistantCachedLocation | null>(null);

  const tRef = useRef(t);
  tRef.current = t;
  const serverNamesRef = useRef(serverNamesById);
  serverNamesRef.current = serverNamesById;
  const mountedRef = useRef(true);
  const locateSeqRef = useRef(0);
  const deviceRefreshSeqRef = useRef(0);
  const rulesReadSeqRef = useRef(0);
  const rulesMutationVersionRef = useRef(0);
  const lastAppliedServerDevicesSeqRef = useRef(0);
  const lastAppliedNativeDeviceSeqRef = useRef(0);
  const latestServerDevicesRef = useRef<MobileAssistantDeviceSummary[]>([]);
  const latestNativeDeviceRef = useRef<MobileAssistantDeviceSummary | null>(null);
  const liveFallbackLocationRef = useRef<MobileAssistantCachedLocation | null>(null);

  const updateLiveFallbackLocation = useCallback((nextLoc: MobileAssistantCachedLocation): MobileAssistantCachedLocation => {
    const merged = mergeMonotonicLocation(liveFallbackLocationRef.current, nextLoc);
    liveFallbackLocationRef.current = merged;
    setLiveFallbackLocation(merged);
    return merged;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      locateSeqRef.current += 1;
      deviceRefreshSeqRef.current += 1;
    };
  }, []);

  const applyDeviceResults = useCallback((
    seq: number,
    devicesRes: PromiseSettledResult<MobileAssistantDeviceSummary[]>,
    nativeRes: PromiseSettledResult<NativePersonalAssistantStatus | null>,
    isInitialLoad: boolean,
  ) => {
    if (!mountedRef.current) return;

    let updated = false;
    const serverSucceeded = devicesRes.status === 'fulfilled' && Array.isArray(devicesRes.value);
    if (serverSucceeded && seq > lastAppliedServerDevicesSeqRef.current) {
      lastAppliedServerDevicesSeqRef.current = seq;
      latestServerDevicesRef.current = devicesRes.value;
      updated = true;
    }

    if (nativeRes.status === 'fulfilled' && seq > lastAppliedNativeDeviceSeqRef.current) {
      // The native bridge swallows errors and returns null, so only a valid device advances the watermark or replaces state.
      const nextNative = nativeStatusToDeviceSummary(nativeRes.value);
      if (nextNative) {
        const prevNative = latestNativeDeviceRef.current;
        let mergedNative = nextNative;
        if (prevNative && prevNative.deviceId === nextNative.deviceId && prevNative.cachedLocation) {
          if (!nextNative.cachedLocation || prevNative.cachedLocation.timestampMs > nextNative.cachedLocation.timestampMs) {
            mergedNative = {
              ...nextNative,
              cachedLocation: prevNative.cachedLocation,
              cachedLocationAt: prevNative.cachedLocation.timestampMs,
            };
          } else if (prevNative.cachedLocation.timestampMs === nextNative.cachedLocation.timestampMs) {
            const mergedLoc = mergeCachedLocationSameFix(prevNative.cachedLocation, nextNative.cachedLocation);
            mergedNative = {
              ...nextNative,
              cachedLocation: mergedLoc,
              cachedLocationAt: mergedLoc.timestampMs,
            };
          }
        }
        lastAppliedNativeDeviceSeqRef.current = seq;
        latestNativeDeviceRef.current = mergedNative;
        setLocalNativeDeviceId(mergedNative.deviceId);
        updated = true;
      }
    }

    if (updated) {
      setDevices(mergeDeviceLists(latestServerDevicesRef.current, latestNativeDeviceRef.current));
    }

    if (lastAppliedServerDevicesSeqRef.current > 0 || latestNativeDeviceRef.current !== null) {
      setDeviceLoadError(null);
    } else if (isInitialLoad && devicesRes.status === 'rejected') {
      setDevices([]);
      setDeviceLoadError(
        extractApiErrorMessage(
          devicesRes.reason,
          tRef.current('mobile_assistant_geofences.error_devices_load'),
        ),
      );
    }
  }, []);

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    setDeviceLoadError(null);
    const deviceSeq = ++deviceRefreshSeqRef.current;
    const readSeq = ++rulesReadSeqRef.current;
    const mutationVer = rulesMutationVersionRef.current;

    const rulesPromise = listMobileAssistantGeofences(signal);
    const sessionsPromise = fetchChannelSessionOptions(signal, serverNamesRef.current, { includeSubSessions: true });
    const devicesPromise = listMobileAssistantDevices(signal);
    const nativePromise = getNativePersonalAssistantStatus();

    // Land device state independently so a slow/404 geofences request never blocks or overwrites fresher refreshes.
    const devicesSettledPromise = Promise.allSettled([devicesPromise, nativePromise]).then(
      ([devicesRes, nativeRes]) => {
        if (signal?.aborted) return;
        applyDeviceResults(deviceSeq, devicesRes, nativeRes, true);
      },
    );

    try {
      const [rulesRes, sessionsRes] = await Promise.allSettled([
        rulesPromise,
        sessionsPromise,
        devicesSettledPromise,
      ]);
      if (signal?.aborted) return;

      if (sessionsRes.status === 'fulfilled') {
        setAvailableSessions(sessionsRes.value.sessions);
      }

      if (readSeq === rulesReadSeqRef.current && mutationVer === rulesMutationVersionRef.current) {
        if (rulesRes.status === 'fulfilled') {
          setRules(rulesRes.value);
        } else {
          setError(
            isGeofencesNotFoundError(rulesRes.reason)
              ? tRef.current('mobile_assistant_geofences.error_server_upgrade_required')
              : extractApiErrorMessage(rulesRes.reason, tRef.current('mobile_assistant_geofences.error_load')),
          );
        }
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [applyDeviceResults]);

  const refreshDevices = useCallback(async () => {
    const seq = ++deviceRefreshSeqRef.current;
    const [devicesRes, nativeRes] = await Promise.allSettled([
      listMobileAssistantDevices(),
      getNativePersonalAssistantStatus(),
    ]);
    applyDeviceResults(seq, devicesRes, nativeRes, false);
  }, [applyDeviceResults]);

  const refreshRulesAndDevices = useCallback(async (): Promise<{ hasDeviceLocation: boolean }> => {
    const seq = ++deviceRefreshSeqRef.current;
    const readSeq = ++rulesReadSeqRef.current;
    const mutationVer = rulesMutationVersionRef.current;
    const [rulesRes, devicesRes, nativeRes] = await Promise.allSettled([
      listMobileAssistantGeofences(),
      listMobileAssistantDevices(),
      getNativePersonalAssistantStatus(),
    ]);
    if (!mountedRef.current) return { hasDeviceLocation: false };
    applyDeviceResults(seq, devicesRes, nativeRes, false);
    if (rulesRes.status === 'fulfilled'
      && readSeq === rulesReadSeqRef.current
      && mutationVer === rulesMutationVersionRef.current) {
      setRules(rulesRes.value);
      setError(null);
    }
    const mergedDevices = mergeDeviceLists(latestServerDevicesRef.current, latestNativeDeviceRef.current);
    return { hasDeviceLocation: mergedDevices.some((d) => d.cachedLocation !== null) };
  }, [applyDeviceResults]);

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onLocationUpdated = (evt: Event) => {
      const detail = (evt as CustomEvent<{ location?: MobileAssistantCachedLocation | null; deviceId?: string | null }>).detail;
      const normalizedDetail = detail?.location ? normalizeCachedLocation(detail.location) : null;
      if (normalizedDetail) {
        const detailDeviceId = typeof detail?.deviceId === 'string' && detail.deviceId.trim()
          ? detail.deviceId.trim()
          : null;
        const currentNative = latestNativeDeviceRef.current;
        if (detailDeviceId && currentNative && detailDeviceId === currentNative.deviceId) {
          const nextLoc = mergeMonotonicLocation(currentNative.cachedLocation, normalizedDetail);
          latestNativeDeviceRef.current = {
            ...currentNative,
            cachedLocation: nextLoc,
            cachedLocationAt: nextLoc.timestampMs,
          };
          setDevices(mergeDeviceLists(latestServerDevicesRef.current, latestNativeDeviceRef.current));
        } else if (detailDeviceId && latestServerDevicesRef.current.some((d) => d.deviceId === detailDeviceId)) {
          const matchedServer = latestServerDevicesRef.current.find((d) => d.deviceId === detailDeviceId);
          if (matchedServer) {
            const nextLoc = mergeMonotonicLocation(matchedServer.cachedLocation, normalizedDetail);
            latestServerDevicesRef.current = latestServerDevicesRef.current.map((d) =>
              d.deviceId === matchedServer.deviceId
                ? { ...d, cachedLocation: nextLoc, cachedLocationAt: nextLoc.timestampMs }
                : d,
            );
            setDevices(mergeDeviceLists(latestServerDevicesRef.current, latestNativeDeviceRef.current));
          }
        } else {
          // Unattributed coordinates (e.g. browser geolocation fallback) or events arriving
          // before device status loads stay in liveFallbackLocation only — never write them
          // into a confirmed device cache or display them on device-pinned rules.
          updateLiveFallbackLocation(normalizedDetail);
        }
      }
      void refreshRulesAndDevices();
    };
    window.addEventListener(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, onLocationUpdated);
    return () => window.removeEventListener(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, onLocationUpdated);
  }, [refreshRulesAndDevices, updateLiveFallbackLocation]);

  const cancelPendingLocate = useCallback(() => {
    locateSeqRef.current += 1;
    setLocating(false);
    setLocateError(null);
  }, []);

  const closeEditorModal = useCallback(() => {
    cancelPendingLocate();
    setEditorOpen(false);
  }, [cancelPendingLocate]);

  useEffect(() => {
    if (!editorOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (pickerOpen || hasOpenAgentSessionPicker()) return;
      e.preventDefault();
      closeEditorModal();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [editorOpen, pickerOpen, closeEditorModal]);

  const devicesWithLocation = useMemo(
    () => devices.filter((d) => d.cachedLocation !== null),
    [devices],
  );

  const deviceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of devices) map.set(d.deviceId, d.deviceName);
    return map;
  }, [devices]);

  const deviceById = useMemo(() => {
    const map = new Map<string, MobileAssistantDeviceSummary>();
    for (const d of devices) map.set(d.deviceId, d);
    return map;
  }, [devices]);

  const currentDeviceForBar = useMemo<MobileAssistantDeviceSummary | null>(() => {
    if (localNativeDeviceId) {
      const local = devicesWithLocation.find((d) => d.deviceId === localNativeDeviceId);
      if (local) return local;
    }
    if (devicesWithLocation.length === 0) return null;
    let newest = devicesWithLocation[0]!;
    for (const d of devicesWithLocation) {
      if ((d.cachedLocation?.timestampMs ?? -1) > (newest.cachedLocation?.timestampMs ?? -1)) {
        newest = d;
      }
    }
    return newest;
  }, [devicesWithLocation, localNativeDeviceId]);

  const activeCurrentLocation = useMemo<MobileAssistantCachedLocation | null>(() => {
    const devLoc = currentDeviceForBar?.cachedLocation ?? null;
    if (!devLoc) return liveFallbackLocation;
    if (!liveFallbackLocation) return devLoc;
    return mergeMonotonicLocation(devLoc, liveFallbackLocation);
  }, [currentDeviceForBar, liveFallbackLocation]);
  const activeCurrentDeviceName = (
    currentDeviceForBar?.cachedLocation
    && activeCurrentLocation
    && activeCurrentLocation.timestampMs === currentDeviceForBar.cachedLocation.timestampMs
    && activeCurrentLocation.latitude === currentDeviceForBar.cachedLocation.latitude
    && activeCurrentLocation.longitude === currentDeviceForBar.cachedLocation.longitude
  )
    ? currentDeviceForBar.deviceName
    : null;
  const activeCurrentPlace = resolveMobileAssistantPlace(activeCurrentLocation);
  const activeCurrentDisplay = activeCurrentPlace
    ?? (activeCurrentLocation
      ? `${activeCurrentLocation.latitude.toFixed(5)}, ${activeCurrentLocation.longitude.toFixed(5)}`
      : null);
  const activeCurrentTime = formatTimestamp(activeCurrentLocation?.timestampMs ?? null);

  const openCreateModal = () => {
    cancelPendingLocate();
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
    void refreshDevices();
  };

  const openEditModal = (rule: MobileAssistantGeofenceRule) => {
    cancelPendingLocate();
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
    void refreshDevices();
  };

  const handleManualCoordInput = (axis: 'lat' | 'lng', value: string) => {
    cancelPendingLocate();
    setFillNotice(null);
    if (axis === 'lat') {
      setLatText(value);
    } else {
      setLngText(value);
    }
  };

  const handleDeviceSelectionChange = (nextDeviceId: string) => {
    cancelPendingLocate();
    setDeviceId(nextDeviceId);
  };

  const handleQuickFillDevice = (dev: MobileAssistantDeviceSummary) => {
    cancelPendingLocate();
    applyDeviceLocation(dev);
  };

  const applyCoords = (lat: number, lng: number, notice: string): boolean => {
    const valid = normalizeCachedLocation({ latitude: lat, longitude: lng, timestampMs: Date.now() });
    if (!valid) return false;
    setLatText(formatCoord(valid.latitude));
    setLngText(formatCoord(valid.longitude));
    setEditorError(null);
    setLocateError(null);
    setFillNotice(notice);
    return true;
  };

  const formatDeviceFillNotice = (dev: MobileAssistantDeviceSummary, fallback = false): string => {
    const place = resolveMobileAssistantPlace(dev.cachedLocation);
    if (fallback) {
      return place
        ? t('mobile_assistant_geofences.filled_from_device_fallback_with_place', { name: dev.deviceName, place })
        : t('mobile_assistant_geofences.filled_from_device_fallback', { name: dev.deviceName });
    }
    return place
      ? t('mobile_assistant_geofences.filled_from_device_with_place', { name: dev.deviceName, place })
      : t('mobile_assistant_geofences.filled_from_device', { name: dev.deviceName });
  };

  const applyDeviceLocation = (dev: MobileAssistantDeviceSummary, noticeOverride?: string) => {
    if (!dev.cachedLocation) return;
    applyCoords(
      dev.cachedLocation.latitude,
      dev.cachedLocation.longitude,
      noticeOverride ?? formatDeviceFillNotice(dev),
    );
  };

  const findFallbackCachedDevice = (): MobileAssistantDeviceSummary | undefined => {
    if (deviceId) {
      const selected = devicesWithLocation.find((d) => d.deviceId === deviceId);
      if (selected) return selected;
    }
    if (localNativeDeviceId) {
      const local = devicesWithLocation.find((d) => d.deviceId === localNativeDeviceId);
      if (local) return local;
    }
    return devicesWithLocation[0];
  };

  const requestBrowserGeolocation = async (seq: number): Promise<
    | { ok: true; latitude: number; longitude: number }
    | { ok: false; permissionDenied: boolean }
    | null
  > => {
    if (!hasBrowserGeolocation()) return null;
    return new Promise((resolve) => {
      try {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            if (!mountedRef.current || seq !== locateSeqRef.current) {
              resolve(null);
              return;
            }
            const valid = normalizeCachedLocation({
              latitude: pos?.coords?.latitude,
              longitude: pos?.coords?.longitude,
              timestampMs: Date.now(),
            });
            if (!valid) {
              resolve({ ok: false, permissionDenied: false });
              return;
            }
            resolve({ ok: true, latitude: valid.latitude, longitude: valid.longitude });
          },
          (geoErr) => {
            resolve({ ok: false, permissionDenied: geoErr?.code === 1 });
          },
          { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
        );
      } catch {
        resolve({ ok: false, permissionDenied: false });
      }
    });
  };

  const handleLocateCurrentPosition = async () => {
    if (locating) return;

    // If the user explicitly selected a different remote phone with cached coordinates, use it directly.
    if (deviceId && deviceId !== localNativeDeviceId) {
      const selectedRemote = devicesWithLocation.find((d) => d.deviceId === deviceId);
      if (selectedRemote) {
        cancelPendingLocate();
        applyDeviceLocation(selectedRemote);
        return;
      }
    }

    const seq = ++locateSeqRef.current;
    setLocating(true);
    setLocateError(null);
    setFillNotice(null);

    try {
      if (hasNativePersonalAssistant()) {
        const nativeResult = await getNativePersonalAssistantCurrentLocation();
        if (!mountedRef.current || seq !== locateSeqRef.current) return;

        if (nativeResult?.ok === true) {
          const isStale = nativeResult.stale === true || isNativeLocationStale(nativeResult.location);
          if (isStale) {
            const fallbackDev = findFallbackCachedDevice();
            const fallbackTs = fallbackDev?.cachedLocation?.timestampMs ?? -1;
            const nativeTs = nativeResult.location.timestampMs ?? -1;
            if (fallbackDev?.cachedLocation && fallbackTs > nativeTs) {
              applyDeviceLocation(fallbackDev, formatDeviceFillNotice(fallbackDev, true));
              return;
            }
            const localName = localNativeDeviceId ? deviceNameById.get(localNativeDeviceId) : undefined;
            const stalePlace = resolveMobileAssistantPlace({
              address: nativeResult.address ?? nativeResult.location.address,
              locality: nativeResult.locality ?? nativeResult.location.locality,
            });
            const staleNotice = localName
              ? (stalePlace
                  ? t('mobile_assistant_geofences.filled_from_device_fallback_with_place', { name: localName, place: stalePlace })
                  : t('mobile_assistant_geofences.filled_from_device_fallback', { name: localName }))
              : (stalePlace
                  ? t('mobile_assistant_geofences.filled_from_cached_location_with_place', { place: stalePlace })
                  : t('mobile_assistant_geofences.filled_from_cached_location'));
            if (applyCoords(nativeResult.location.latitude, nativeResult.location.longitude, staleNotice)) {
              return;
            }
            setLocateError(t('mobile_assistant_geofences.error_locate_failed'));
            return;
          }

          const place = resolveMobileAssistantPlace({
            address: nativeResult.address ?? nativeResult.location.address,
            locality: nativeResult.locality ?? nativeResult.location.locality,
          });
          const notice = place
            ? t('mobile_assistant_geofences.filled_from_live_gps_with_place', { place })
            : nativeResult.location.accuracyMeters !== undefined
              ? t('mobile_assistant_geofences.filled_from_live_gps_with_accuracy', {
                accuracy: Math.round(nativeResult.location.accuracyMeters),
              })
              : t('mobile_assistant_geofences.filled_from_live_gps');
          if (applyCoords(nativeResult.location.latitude, nativeResult.location.longitude, notice)) {
            void refreshDevices();
            return;
          }
          setLocateError(t('mobile_assistant_geofences.error_locate_failed'));
          return;
        }

        if (nativeResult?.ok === false) {
          if (nativeResult.errorCode === 'permission_denied') {
            setLocateError(t('mobile_assistant_geofences.error_locate_permission'));
            return;
          }
          if (nativeResult.errorCode === MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED) {
            setLocateError(t('mobile_assistant_geofences.error_locate_disabled'));
            return;
          }
          const fallbackDev = findFallbackCachedDevice();
          if (fallbackDev) {
            applyDeviceLocation(fallbackDev, formatDeviceFillNotice(fallbackDev, true));
            return;
          }
          const browserResult = await requestBrowserGeolocation(seq);
          if (!mountedRef.current || seq !== locateSeqRef.current) return;
          if (browserResult?.ok === true) {
            applyCoords(
              browserResult.latitude,
              browserResult.longitude,
              t('mobile_assistant_geofences.filled_from_browser'),
            );
            return;
          }
          setLocateError(
            browserResult?.ok === false && browserResult.permissionDenied
              ? t('mobile_assistant_geofences.error_locate_permission')
              : t('mobile_assistant_geofences.error_locate_failed'),
          );
          return;
        }
      }

      const browserResult = await requestBrowserGeolocation(seq);
      if (!mountedRef.current || seq !== locateSeqRef.current) return;
      if (browserResult?.ok === true) {
        applyCoords(
          browserResult.latitude,
          browserResult.longitude,
          t('mobile_assistant_geofences.filled_from_browser'),
        );
        return;
      }

      const fallbackDev = findFallbackCachedDevice();
      if (fallbackDev) {
        applyDeviceLocation(fallbackDev, formatDeviceFillNotice(fallbackDev, browserResult !== null));
        return;
      }

      setLocateError(
        browserResult?.ok === false && browserResult.permissionDenied
          ? t('mobile_assistant_geofences.error_locate_permission')
          : t('mobile_assistant_geofences.error_locate_failed'),
      );
    } finally {
      if (mountedRef.current && seq === locateSeqRef.current) {
        setLocating(false);
      }
    }
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (saving) return;
    cancelPendingLocate();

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
        rulesMutationVersionRef.current += 1;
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
        rulesMutationVersionRef.current += 1;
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
      rulesMutationVersionRef.current += 1;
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
      rulesMutationVersionRef.current += 1;
      setRules((prev) => prev.filter((item) => item.id !== ruleId));
      setConfirmDeleteId(null);
    } catch (err) {
      setError(extractApiErrorMessage(err, t('mobile_assistant_geofences.error_delete')));
    } finally {
      setBusyId(null);
    }
  };

  const handleTopRefreshLocation = async () => {
    if (refreshingTopLocation) return;
    setRefreshingTopLocation(true);
    setTopLocationError(null);
    const seq = ++locateSeqRef.current;
    try {
      if (hasNativePersonalAssistant()) {
        const nativeResult = await getNativePersonalAssistantCurrentLocation();
        if (!mountedRef.current) return;
        if (nativeResult?.ok === true) {
          const nextLoc = normalizeCachedLocation({
            ...nativeResult.location,
            ...(nativeResult.address ? { address: nativeResult.address } : {}),
            ...(nativeResult.locality ? { locality: nativeResult.locality } : {}),
          });
          let mergedForEvent: MobileAssistantCachedLocation | null = nextLoc;
          let confirmedDeviceId: string | null = null;
          if (nextLoc) {
            if (latestNativeDeviceRef.current) {
              const currentNative = latestNativeDeviceRef.current;
              confirmedDeviceId = currentNative.deviceId;
              const mergedLoc = mergeMonotonicLocation(currentNative.cachedLocation, nextLoc);
              mergedForEvent = mergedLoc;
              latestNativeDeviceRef.current = {
                ...currentNative,
                cachedLocation: mergedLoc,
                cachedLocationAt: mergedLoc.timestampMs,
              };
              setDevices(mergeDeviceLists(latestServerDevicesRef.current, latestNativeDeviceRef.current));
            } else {
              // No confirmed native device identity yet: keep the live fix for the top bar
              // and unbound rules without assigning it to any pinned device rule.
              mergedForEvent = updateLiveFallbackLocation(nextLoc);
            }
          }
          await syncNativePersonalAssistantDevice().catch(() => undefined);
          await refreshRulesAndDevices();
          notifyMobileAssistantLocationUpdated(mergedForEvent, confirmedDeviceId);
          return;
        }
        if (nativeResult?.ok === false) {
          setTopLocationError(
            nativeResult.errorCode === 'permission_denied'
              ? t('mobile_assistant_geofences.error_locate_permission')
              : nativeResult.errorCode === MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED
                ? t('mobile_assistant_geofences.error_locate_disabled')
                : t('mobile_assistant_geofences.error_locate_failed'),
          );
          await refreshRulesAndDevices();
          return;
        }
      }

      // Web fallback: reload server devices + rules first, and use browser GPS if no device location exists.
      const { hasDeviceLocation } = await refreshRulesAndDevices();
      if (!mountedRef.current) return;
      if (!hasDeviceLocation) {
        const browserResult = await requestBrowserGeolocation(seq);
        if (!mountedRef.current) return;
        if (browserResult?.ok === true) {
          const browserLoc = updateLiveFallbackLocation({
            latitude: browserResult.latitude,
            longitude: browserResult.longitude,
            timestampMs: Date.now(),
          });
          notifyMobileAssistantLocationUpdated(browserLoc, null);
        } else if (browserResult?.ok === false) {
          setTopLocationError(
            browserResult.permissionDenied
              ? t('mobile_assistant_geofences.error_locate_permission')
              : t('mobile_assistant_geofences.error_locate_failed'),
          );
        }
      }
    } finally {
      if (mountedRef.current) setRefreshingTopLocation(false);
    }
  };

  const resolveRuleDistanceLabel = (rule: MobileAssistantGeofenceRule): string | null => {
    const refLocation = rule.deviceId
      ? (deviceById.get(rule.deviceId)?.cachedLocation ?? null)
      : activeCurrentLocation;
    if (!refLocation) return null;
    const meters = computeGeofenceDistanceMeters(
      rule.latitude,
      rule.longitude,
      refLocation.latitude,
      refLocation.longitude,
    );
    const formatted = formatGeofenceDistanceLabel(meters);
    return formatted || null;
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

      <div class="mag-location-bar" data-testid="mag-current-location-bar">
        <div class="mag-location-bar-main">
          <span class="mag-location-bar-label">{t('mobile_assistant_geofences.current_location_label')}</span>
          <span
            class="mag-location-bar-value"
            data-testid="mag-current-location-value"
            title={activeCurrentDisplay ?? undefined}
          >
            {activeCurrentDisplay ?? t('mobile_assistant_geofences.current_location_empty')}
          </span>
          {activeCurrentTime && (
            <span class="mag-location-bar-time" data-testid="mag-current-location-time">
              {activeCurrentDeviceName
                ? `${activeCurrentDeviceName} · ${activeCurrentTime}`
                : activeCurrentTime}
            </span>
          )}
          {topLocationError && (
            <p class="mag-location-bar-err" data-testid="mag-current-location-error">
              {topLocationError}
            </p>
          )}
        </div>
        <button
          type="button"
          class="settings-btn-secondary mag-refresh-btn"
          data-testid="mag-refresh-location-btn"
          disabled={refreshingTopLocation}
          onClick={() => void handleTopRefreshLocation()}
        >
          {refreshingTopLocation
            ? t('mobile_assistant_geofences.refreshing_location')
            : t('mobile_assistant_geofences.refresh_location')}
        </button>
      </div>

      {error && <div class="mag-banner is-err" role="alert" data-testid="mag-error-banner">{error}</div>}
      {deviceLoadError && (
        <div class="mag-banner is-warn" role="status" data-testid="mag-devices-error-banner">{deviceLoadError}</div>
      )}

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
            const distanceLabel = resolveRuleDistanceLabel(rule);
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
                    {distanceLabel && (
                      <span class="mag-rule-distance" data-testid={`mag-distance-${rule.id}`}>
                        {t('mobile_assistant_geofences.meta_distance', { distance: distanceLabel })}
                      </span>
                    )}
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
            if (e.target === e.currentTarget && !pickerOpen) closeEditorModal();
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
                onClick={closeEditorModal}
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
                    disabled={locating}
                    onClick={() => void handleLocateCurrentPosition()}
                  >
                    {locating
                      ? t('mobile_assistant_geofences.locating')
                      : t('mobile_assistant_geofences.fill_from_phone')}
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
                    onInput={(e) => handleManualCoordInput('lat', (e.currentTarget as HTMLInputElement).value)}
                  />
                  <input
                    id="mag-lng"
                    type="number"
                    step="any"
                    class="mag-input"
                    data-testid="mag-lng-input"
                    placeholder={t('mobile_assistant_geofences.field_longitude_placeholder')}
                    value={lngText}
                    onInput={(e) => handleManualCoordInput('lng', (e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
                {devicesWithLocation.length >= 1 && (
                  <div class="mag-chip-row">
                    {devicesWithLocation.map((dev) => (
                      <button
                        key={dev.deviceId}
                        type="button"
                        class="mag-chip-btn"
                        data-testid={`mag-fill-device-${dev.deviceId}`}
                        onClick={() => handleQuickFillDevice(dev)}
                      >
                        {dev.deviceName}
                      </button>
                    ))}
                  </div>
                )}
                {devicesWithLocation.length === 0 && !hasNativePersonalAssistant() && !hasBrowserGeolocation() && !locateError && !fillNotice && (
                  <p class="mag-help">{t('mobile_assistant_geofences.no_phone_location_hint')}</p>
                )}
                {locateError && (
                  <p class="mag-help is-err" role="alert" data-testid="mag-locate-error">{locateError}</p>
                )}
                {fillNotice && <p class="mag-help is-ok" data-testid="mag-fill-notice">{fillNotice}</p>}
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
                    onInput={(e) => handleDeviceSelectionChange((e.currentTarget as HTMLSelectElement).value)}
                    onChange={(e) => handleDeviceSelectionChange((e.currentTarget as HTMLSelectElement).value)}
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
                <button type="button" class="settings-btn-secondary" onClick={closeEditorModal} disabled={saving}>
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
