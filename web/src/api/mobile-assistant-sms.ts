import {
  MOBILE_ASSISTANT_SMS_API_PATH,
  normalizeSmsAttachmentId,
  type MobileAssistantEventCategory,
  type MobileAssistantSmsAttachment,
  type MobileAssistantSmsFilterConfig,
  type MobileAssistantSmsFilterReason,
  type MobileAssistantSmsLiveSyncStatus,
  type MobileAssistantSmsMessage,
  type MobileAssistantSmsRule,
  type MobileAssistantSmsWebhook,
} from '@shared/mobile-assistant-sms.js';
import { sanitizeUploadFilename } from '@shared/upload-filename.js';
import { ApiError, apiFetch, getApiBaseUrl, getApiKey } from '../api.js';

export type { MobileAssistantSmsAttachment };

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
  category?: MobileAssistantEventCategory;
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
  categories?: MobileAssistantEventCategory[] | null;
  titleContains?: string | null;
  appContains?: string | null;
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
  categories?: MobileAssistantEventCategory[] | null;
  titleContains?: string | null;
  appContains?: string | null;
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
    ...(Array.isArray(config.allowApps) ? { allowApps: config.allowApps.map(quoteSmsMatchToken) } : {}),
    ...(Array.isArray(config.denyApps) ? { denyApps: config.denyApps.map(quoteSmsMatchToken) } : {}),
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
  if (params.category) sp.set('category', params.category);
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

/** Format attachment byte count in human-readable B / KB / MB units (never raw multi-digit bytes). */
export function formatSmsAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseAttachmentFilenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"(.*)"$/, '$1'));
    } catch {
      // Fall through to plain filename parameter.
    }
  }
  const plainMatch = /filename\s*=\s*"((?:\\.|[^"\\])*)"|filename\s*=\s*([^;\s]+)/i.exec(header);
  const raw = plainMatch?.[1]?.replace(/\\(.)/g, '$1') ?? plainMatch?.[2];
  return raw && raw.trim() ? raw.trim() : fallback;
}

/**
 * Authenticated SMS attachment download: sends Bearer auth on API-key/native
 * runtimes or session cookies on web (never puts tokens in URLs), reads a Blob,
 * and saves it via a short-lived revoked object URL.
 */
export async function downloadMobileAssistantSmsAttachment(
  attachmentId: string,
  filename: string,
  signal?: AbortSignal,
): Promise<{ filename: string; sizeBytes: number; mimeType: string }> {
  const validId = normalizeSmsAttachmentId(attachmentId);
  if (!validId) {
    throw new ApiError(400, 'invalid_attachment_id');
  }
  const url = `${getApiBaseUrl()}${MOBILE_ASSISTANT_SMS_API_PATH.attachmentById(validId)}`;
  const bearer = getApiKey()?.trim() || '';
  const headers = new Headers();
  if (bearer) {
    headers.set('Authorization', `Bearer ${bearer}`);
  }
  const response = await fetch(url, {
    method: 'GET',
    headers,
    ...(signal ? { signal } : {}),
    credentials: bearer ? 'omit' : 'include',
    cache: 'no-store',
  });
  if (!response.ok) {
    const errBody = await response.json().catch(() => null) as { errorCode?: string; error?: string } | null;
    throw new ApiError(response.status, errBody?.errorCode || errBody?.error || `HTTP ${response.status}`);
  }
  const blob = await response.blob();
  const safeName = sanitizeUploadFilename(
    parseAttachmentFilenameFromDisposition(response.headers.get('Content-Disposition'), filename),
  );
  if (
    typeof document !== 'undefined'
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function'
  ) {
    const { saveBlobViaDownloadAnchor } = await import('../browser-download.js');
    saveBlobViaDownloadAnchor(blob, safeName);
  }
  return {
    filename: safeName,
    sizeBytes: blob.size,
    mimeType: blob.type || response.headers.get('Content-Type') || 'application/octet-stream',
  };
}
