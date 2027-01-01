import {
  MOBILE_ASSISTANT_SMS_API_PATH,
  type MobileAssistantSmsFilterConfig,
  type MobileAssistantSmsFilterReason,
  type MobileAssistantSmsLiveSyncStatus,
  type MobileAssistantSmsMessage,
  type MobileAssistantSmsRule,
  type MobileAssistantSmsWebhook,
} from '@shared/mobile-assistant-sms.js';
import { apiFetch } from '../api.js';

export interface SmsFilterSettingsResponse {
  defaultConfig: MobileAssistantSmsFilterConfig;
  deviceConfig: MobileAssistantSmsFilterConfig | null;
  effectiveConfig: MobileAssistantSmsFilterConfig;
  deviceId: string | null;
}

export interface CreateSmsWebhookInput {
  name: string;
  deviceLabel?: string | null;
  blockOtp?: boolean;
  filterConfig?: MobileAssistantSmsFilterConfig | null;
}

export interface UpdateSmsWebhookInput {
  name?: string;
  deviceLabel?: string | null;
  enabled?: boolean;
  blockOtp?: boolean;
  filterConfig?: MobileAssistantSmsFilterConfig | null;
}

export interface SmsWebhookSecretResponse {
  webhook: MobileAssistantSmsWebhook;
  token: string;
  webhookUrl: string;
}

export interface SmsWebhookTestResult {
  ok: boolean;
  accepted?: number;
  deduped?: number;
  filteredOtp?: number;
  filteredByRule?: number;
  filteredReasons?: Partial<Record<Exclude<MobileAssistantSmsFilterReason, 'ok'>, number>>;
  rulesTriggered?: number;
  rulesDispatched?: number;
  error?: string;
}

export interface ListSmsMessagesParams {
  source?: string;
  deviceId?: string;
  sender?: string;
  query?: string;
  afterSeq?: number;
  limit?: number;
  includeOtp?: boolean;
  syncLive?: boolean;
}

export interface ListSmsMessagesResponse {
  messages: MobileAssistantSmsMessage[];
  nextAfterSeq: number | null;
  liveSyncStatus?: MobileAssistantSmsLiveSyncStatus;
  liveSyncedCount?: number;
  liveSyncError?: string;
}

export interface CreateSmsRuleInput {
  name: string;
  enabled?: boolean;
  deviceId?: string | null;
  webhookId?: string | null;
  senderContains?: string | null;
  bodyContains?: string | null;
  skipOtp?: boolean;
  targetServerId: string;
  targetSessionName: string;
  prompt: string;
}

export interface UpdateSmsRuleInput {
  name?: string;
  enabled?: boolean;
  deviceId?: string | null;
  webhookId?: string | null;
  senderContains?: string | null;
  bodyContains?: string | null;
  skipOtp?: boolean;
  targetServerId?: string;
  targetSessionName?: string;
  prompt?: string;
}

export async function getSmsFilter(
  deviceId?: string | null,
  signal?: AbortSignal,
): Promise<SmsFilterSettingsResponse> {
  const qs = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
  return apiFetch<SmsFilterSettingsResponse>(
    `${MOBILE_ASSISTANT_SMS_API_PATH.FILTER}${qs}`,
    signal ? { signal } : undefined,
  );
}

export function quoteSmsMatchToken(token: string): string {
  if (!/[,，;；\s]/.test(token)) return token;
  if (!token.includes('"')) return `"${token}"`;
  if (!token.includes("'")) return `'${token}'`;
  return token;
}

export function formatSmsTokensForInput(tokens: readonly string[]): string {
  return tokens.map(quoteSmsMatchToken).join(', ');
}

/**
 * Reversibly quote tokens containing separators/whitespace before sending to
 * server write routes that call normalizeSmsFilterConfig without
 * preserveArrayEntries, keeping multi-word phrases intact across save/reload.
 */
export function encodeSmsFilterForWire(
  config: MobileAssistantSmsFilterConfig,
): MobileAssistantSmsFilterConfig {
  return {
    filterMode: config.filterMode,
    blockOtp: config.blockOtp,
    allowSenders: config.allowSenders.map(quoteSmsMatchToken),
    allowKeywords: config.allowKeywords.map(quoteSmsMatchToken),
    denySenders: config.denySenders.map(quoteSmsMatchToken),
    denyKeywords: config.denyKeywords.map(quoteSmsMatchToken),
  };
}

export async function saveSmsFilter(input: {
  filterConfig?: MobileAssistantSmsFilterConfig;
  deviceId?: string | null;
  inheritDefault?: boolean;
}): Promise<SmsFilterSettingsResponse> {
  const payload = input.filterConfig
    ? { ...input, filterConfig: encodeSmsFilterForWire(input.filterConfig) }
    : input;
  return apiFetch<SmsFilterSettingsResponse>(MOBILE_ASSISTANT_SMS_API_PATH.FILTER, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function listSmsWebhooks(
  signal?: AbortSignal,
): Promise<MobileAssistantSmsWebhook[]> {
  const res = await apiFetch<{ webhooks?: MobileAssistantSmsWebhook[] }>(
    MOBILE_ASSISTANT_SMS_API_PATH.WEBHOOKS,
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.webhooks) ? res.webhooks : [];
}

export async function createSmsWebhook(
  input: CreateSmsWebhookInput,
): Promise<SmsWebhookSecretResponse> {
  const payload = input.filterConfig
    ? { ...input, filterConfig: encodeSmsFilterForWire(input.filterConfig) }
    : input;
  const res = await apiFetch<SmsWebhookSecretResponse>(
    MOBILE_ASSISTANT_SMS_API_PATH.WEBHOOKS,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
  return {
    webhook: res.webhook,
    token: res.token,
    webhookUrl: res.webhookUrl,
  };
}

export async function updateSmsWebhook(
  id: string,
  input: UpdateSmsWebhookInput,
): Promise<MobileAssistantSmsWebhook> {
  const payload = input.filterConfig
    ? { ...input, filterConfig: encodeSmsFilterForWire(input.filterConfig) }
    : input;
  const res = await apiFetch<{ webhook: MobileAssistantSmsWebhook }>(
    MOBILE_ASSISTANT_SMS_API_PATH.webhookById(id),
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
  return res.webhook;
}

export async function rotateSmsWebhook(id: string): Promise<SmsWebhookSecretResponse> {
  const res = await apiFetch<SmsWebhookSecretResponse>(
    MOBILE_ASSISTANT_SMS_API_PATH.webhookRotate(id),
    {
      method: 'POST',
    },
  );
  return {
    webhook: res.webhook,
    token: res.token,
    webhookUrl: res.webhookUrl,
  };
}

export async function deleteSmsWebhook(id: string): Promise<void> {
  await apiFetch<{ ok: boolean }>(MOBILE_ASSISTANT_SMS_API_PATH.webhookById(id), {
    method: 'DELETE',
  });
}

export async function sendSmsWebhookTest(
  webhookUrl: string,
  payload: { sender: string; body: string; receivedAt?: number },
): Promise<SmsWebhookTestResult> {
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null) as SmsWebhookTestResult | null;
  if (!res.ok) {
    return {
      ok: false,
      error: data?.error || `HTTP ${res.status}`,
    };
  }
  return data ?? { ok: true };
}

export async function listSmsMessages(
  params: ListSmsMessagesParams = {},
  signal?: AbortSignal,
): Promise<ListSmsMessagesResponse> {
  const sp = new URLSearchParams();
  if (params.source) sp.set('source', params.source);
  if (params.deviceId) sp.set('deviceId', params.deviceId);
  if (params.sender) sp.set('sender', params.sender);
  if (params.query) sp.set('query', params.query);
  if (params.afterSeq !== undefined) sp.set('afterSeq', String(params.afterSeq));
  if (params.limit !== undefined) sp.set('limit', String(params.limit));
  if (params.includeOtp) sp.set('includeOtp', 'true');
  if (params.syncLive) sp.set('syncLive', 'true');
  const qs = sp.toString();
  const res = await apiFetch<Partial<ListSmsMessagesResponse>>(
    `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}${qs ? `?${qs}` : ''}`,
    signal ? { signal } : undefined,
  );
  return {
    messages: Array.isArray(res?.messages) ? res.messages : [],
    nextAfterSeq: typeof res?.nextAfterSeq === 'number' ? res.nextAfterSeq : null,
    ...(res?.liveSyncStatus ? { liveSyncStatus: res.liveSyncStatus } : {}),
    ...(typeof res?.liveSyncedCount === 'number' ? { liveSyncedCount: res.liveSyncedCount } : {}),
    ...(res?.liveSyncError ? { liveSyncError: res.liveSyncError } : {}),
  };
}

export async function deleteSmsMessage(id: string): Promise<void> {
  await apiFetch<{ ok: boolean }>(MOBILE_ASSISTANT_SMS_API_PATH.messageById(id), {
    method: 'DELETE',
  });
}

export async function clearSmsMessages(params: {
  deviceId?: string | null;
  webhookId?: string | null;
  beforeMs?: number | null;
} = {}): Promise<void> {
  const sp = new URLSearchParams();
  if (params.deviceId) sp.set('deviceId', params.deviceId);
  if (params.webhookId) sp.set('webhookId', params.webhookId);
  if (params.beforeMs !== undefined && params.beforeMs !== null) sp.set('beforeMs', String(params.beforeMs));
  const qs = sp.toString();
  await apiFetch<{ ok: boolean }>(
    `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}${qs ? `?${qs}` : ''}`,
    { method: 'DELETE' },
  );
}

export async function listSmsRules(signal?: AbortSignal): Promise<MobileAssistantSmsRule[]> {
  const res = await apiFetch<{ rules?: MobileAssistantSmsRule[] }>(
    MOBILE_ASSISTANT_SMS_API_PATH.RULES,
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.rules) ? res.rules : [];
}

export async function createSmsRule(
  input: CreateSmsRuleInput,
): Promise<MobileAssistantSmsRule> {
  const res = await apiFetch<{ rule: MobileAssistantSmsRule }>(
    MOBILE_ASSISTANT_SMS_API_PATH.RULES,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.rule;
}

export async function updateSmsRule(
  id: string,
  input: UpdateSmsRuleInput,
): Promise<MobileAssistantSmsRule> {
  const res = await apiFetch<{ rule: MobileAssistantSmsRule }>(
    MOBILE_ASSISTANT_SMS_API_PATH.ruleById(id),
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  return res.rule;
}

export async function deleteSmsRule(id: string): Promise<void> {
  await apiFetch<{ ok: boolean }>(MOBILE_ASSISTANT_SMS_API_PATH.ruleById(id), {
    method: 'DELETE',
  });
}
