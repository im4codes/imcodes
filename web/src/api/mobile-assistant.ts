import {
  MOBILE_ASSISTANT_API_PATH,
  type MobileAssistantDeviceSummary,
} from '@shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_GEOFENCE_API_PATH,
  type CreateMobileAssistantGeofenceInput,
  type MobileAssistantGeofenceRule,
  type UpdateMobileAssistantGeofenceInput,
} from '@shared/mobile-assistant-geofences.js';
import { apiFetch } from '../api.js';

export async function listMobileAssistantDevices(
  signal?: AbortSignal,
): Promise<MobileAssistantDeviceSummary[]> {
  const res = await apiFetch<{ devices?: MobileAssistantDeviceSummary[] }>(
    MOBILE_ASSISTANT_API_PATH.DEVICES,
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.devices) ? res.devices : [];
}

export async function listMobileAssistantGeofences(
  signal?: AbortSignal,
): Promise<MobileAssistantGeofenceRule[]> {
  const res = await apiFetch<{ geofences?: MobileAssistantGeofenceRule[] }>(
    MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT,
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.geofences) ? res.geofences : [];
}

export async function createMobileAssistantGeofence(
  input: CreateMobileAssistantGeofenceInput,
): Promise<MobileAssistantGeofenceRule> {
  const res = await apiFetch<{ geofence: MobileAssistantGeofenceRule }>(
    MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.geofence;
}

export async function updateMobileAssistantGeofence(
  id: string,
  input: UpdateMobileAssistantGeofenceInput,
): Promise<MobileAssistantGeofenceRule> {
  const res = await apiFetch<{ geofence: MobileAssistantGeofenceRule }>(
    MOBILE_ASSISTANT_GEOFENCE_API_PATH.byId(id),
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  return res.geofence;
}

export async function deleteMobileAssistantGeofence(id: string): Promise<void> {
  await apiFetch<{ ok: boolean }>(MOBILE_ASSISTANT_GEOFENCE_API_PATH.byId(id), {
    method: 'DELETE',
  });
}
