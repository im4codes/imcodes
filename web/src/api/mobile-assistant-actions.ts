import {
  MOBILE_ASSISTANT_ACTION_API_PATH,
  type MobileAssistantAction,
  type MobileAssistantActionDelivery,
  type MobileAssistantActionSettings,
  type MobileAssistantActionStatus,
  type MobileAssistantActionType,
} from '@shared/mobile-assistant-actions.js';
import { apiFetch } from '../api.js';

export interface ListMobileAssistantActionsParams {
  status?: MobileAssistantActionStatus;
  deviceId?: string | null;
  limit?: number;
}

export interface TriggerMobileAssistantActionInput {
  actionType: MobileAssistantActionType;
  delivery?: MobileAssistantActionDelivery;
  title: string;
  body?: string;
  payload: Record<string, unknown>;
  deviceId?: string | null;
  tag?: string | null;
  ttlSeconds?: number;
}

export async function getMobileAssistantActionSettings(
  signal?: AbortSignal,
): Promise<MobileAssistantActionSettings> {
  const res = await apiFetch<{ settings: MobileAssistantActionSettings }>(
    MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS,
    signal ? { signal } : undefined,
  );
  return res.settings;
}

export async function saveMobileAssistantActionSettings(
  settings: Partial<MobileAssistantActionSettings>,
): Promise<MobileAssistantActionSettings> {
  const res = await apiFetch<{ settings: MobileAssistantActionSettings }>(
    MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS,
    {
      method: 'PUT',
      body: JSON.stringify(settings),
    },
  );
  return res.settings;
}

export async function listMobileAssistantActions(
  params: ListMobileAssistantActionsParams = {},
  signal?: AbortSignal,
): Promise<MobileAssistantAction[]> {
  const sp = new URLSearchParams();
  if (params.status) sp.set('status', params.status);
  if (params.deviceId) sp.set('deviceId', params.deviceId);
  if (params.limit !== undefined) sp.set('limit', String(params.limit));
  const qs = sp.toString();
  const res = await apiFetch<{ actions?: MobileAssistantAction[] }>(
    `${MOBILE_ASSISTANT_ACTION_API_PATH.LIST}${qs ? `?${qs}` : ''}`,
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.actions) ? res.actions : [];
}

export async function triggerMobileAssistantAction(
  input: TriggerMobileAssistantActionInput,
): Promise<MobileAssistantAction> {
  const res = await apiFetch<{ action: MobileAssistantAction }>(
    MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.action;
}

export async function cancelMobileAssistantAction(
  id: string,
): Promise<MobileAssistantAction> {
  const res = await apiFetch<{ action: MobileAssistantAction }>(
    MOBILE_ASSISTANT_ACTION_API_PATH.cancel(id),
    {
      method: 'POST',
    },
  );
  return res.action;
}
