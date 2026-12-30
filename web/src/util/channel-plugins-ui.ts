import {
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_TRANSPORTS,
  type ChannelBotDto,
  type ChannelCategory,
  type ChannelFieldSchema,
  type ChannelPluginManifest,
  type ChannelTransport,
} from '@shared/channel-plugins.js';
import type { AutomationWebhookProviderCatalogEntry } from '@shared/automation-webhook-providers.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';

export type ChannelCatalogGroupId = ChannelCategory | 'external';

export interface ChannelCatalogGroup {
  id: ChannelCatalogGroupId;
  plugins: ChannelPluginManifest[];
}

export function isFieldVisibleForTransport(field: ChannelFieldSchema, transport: ChannelTransport): boolean {
  if (!field.requiredForTransports || field.requiredForTransports.length === 0) return true;
  return field.requiredForTransports.includes(transport);
}

export function isFieldRequiredForTransport(field: ChannelFieldSchema, transport: ChannelTransport): boolean {
  if (field.required) return true;
  return Boolean(field.requiredForTransports && field.requiredForTransports.includes(transport));
}

export function buildInitialFieldDraft(
  manifest: ChannelPluginManifest,
  mode: 'create' | 'edit',
): Record<string, string> {
  const draft: Record<string, string> = {};
  for (const field of manifest.configFields) {
    if (field.type === CHANNEL_FIELD_TYPES.SECRET) {
      // Never pre-fill or echo secrets in create or edit mode.
      draft[field.key] = '';
    } else if (mode === 'create' && field.defaultValue !== undefined) {
      draft[field.key] = field.defaultValue;
    } else {
      draft[field.key] = '';
    }
  }
  return draft;
}

export function buildBotConfigPayload(
  manifest: ChannelPluginManifest,
  transport: ChannelTransport,
  draftValues: Record<string, string>,
  dirtyKeys: ReadonlySet<string>,
  mode: 'create' | 'edit',
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of manifest.configFields) {
    if (!isFieldVisibleForTransport(field, transport)) continue;
    const raw = draftValues[field.key] ?? '';
    const trimmed = field.type === CHANNEL_FIELD_TYPES.SECRET ? raw.trim() : raw.trim();
    if (mode === 'create') {
      if (trimmed !== '') out[field.key] = trimmed;
      continue;
    }
    // Edit mode: never send untouched fields, and never send empty secret strings.
    if (!dirtyKeys.has(field.key)) continue;
    if (field.type === CHANNEL_FIELD_TYPES.SECRET && trimmed === '') continue;
    out[field.key] = trimmed;
  }
  return out;
}

export function findMissingRequiredFields(
  manifest: ChannelPluginManifest,
  transport: ChannelTransport,
  draftValues: Record<string, string>,
  configuredKeys: readonly string[],
  mode: 'create' | 'edit',
): ChannelFieldSchema[] {
  const configured = new Set(configuredKeys);
  const missing: ChannelFieldSchema[] = [];
  for (const field of manifest.configFields) {
    if (!isFieldVisibleForTransport(field, transport)) continue;
    if (!isFieldRequiredForTransport(field, transport)) continue;
    const val = (draftValues[field.key] ?? '').trim();
    if (val !== '') continue;
    if (mode === 'edit' && configured.has(field.key)) continue;
    missing.push(field);
  }
  return missing;
}

export function groupManifestsByCategory(manifests: readonly ChannelPluginManifest[]): ChannelCatalogGroup[] {
  const buckets = new Map<ChannelCatalogGroupId, ChannelPluginManifest[]>();
  const order: ChannelCatalogGroupId[] = [
    CHANNEL_CATEGORIES.IM,
    CHANNEL_CATEGORIES.EMAIL,
    CHANNEL_CATEGORIES.NOTIFY,
    CHANNEL_CATEGORIES.BRIDGE,
    'external',
  ];
  for (const id of order) buckets.set(id, []);

  for (const manifest of manifests) {
    const groupId: ChannelCatalogGroupId = !manifest.builtin
      ? 'external'
      : (buckets.has(manifest.category) ? manifest.category : 'external');
    buckets.get(groupId)!.push(manifest);
  }

  return order
    .map((id) => ({ id, plugins: buckets.get(id) ?? [] }))
    .filter((group) => group.plugins.length > 0);
}

export function buildFallbackManifest(bot: ChannelBotDto): ChannelPluginManifest {
  return {
    id: bot.pluginId,
    name: bot.pluginId,
    category: CHANNEL_CATEGORIES.BRIDGE,
    transports: [bot.transport],
    defaultTransport: bot.transport,
    builtin: false,
    maxMessageLength: 4000,
    supportsThreadedReplies: false,
    supportsMarkdown: false,
    supportsApprovalCards: false,
    supportsAttachments: false,
    configFields: [],
  };
}

export function getTransportLabelKey(transport: ChannelTransport): string {
  switch (transport) {
    case CHANNEL_TRANSPORTS.LONG_CONN:
      return 'channels.transport_long_conn';
    case CHANNEL_TRANSPORTS.WEBHOOK:
      return 'channels.transport_webhook';
    case CHANNEL_TRANSPORTS.OUTBOUND_ONLY:
      return 'channels.transport_outbound_only';
  }
}

export function getTransportHintKey(transport: ChannelTransport): string {
  switch (transport) {
    case CHANNEL_TRANSPORTS.LONG_CONN:
      return 'channels.transport_long_conn_hint';
    case CHANNEL_TRANSPORTS.WEBHOOK:
      return 'channels.transport_webhook_hint';
    case CHANNEL_TRANSPORTS.OUTBOUND_ONLY:
      return 'channels.transport_outbound_only_hint';
  }
}

export function getCategoryLabelKey(groupId: ChannelCatalogGroupId): string {
  switch (groupId) {
    case CHANNEL_CATEGORIES.IM:
      return 'channels.category_im';
    case CHANNEL_CATEGORIES.EMAIL:
      return 'channels.category_email';
    case CHANNEL_CATEGORIES.NOTIFY:
      return 'channels.category_notify';
    case CHANNEL_CATEGORIES.BRIDGE:
      return 'channels.category_bridge';
    case 'external':
      return 'channels.category_external';
  }
}

export function resolveWebhookDisplayUrl(
  urlOrPath: string | null | undefined,
  serverUrl?: string | null,
): string {
  const raw = (urlOrPath ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
  const baseFromProp = (serverUrl ?? '').trim().replace(/\/+$/, '');
  const baseFromWindow = typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin.replace(/\/+$/, '')
    : '';
  const base = baseFromProp || baseFromWindow;
  if (!base) return raw;
  return `${base}${raw.startsWith('/') ? '' : '/'}${raw}`;
}

export function isHttpInsecureUrl(url: string): boolean {
  return url.trim().toLowerCase().startsWith('http://');
}

export function parseListInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]+/u)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function formatListInput(list: readonly string[] | undefined): string {
  return list && list.length > 0 ? list.join(', ') : '';
}

export function resolveSelectedSessionOption(
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
  availableSessions: readonly WorkPlanSessionOption[],
  serverNamesById?: Record<string, string> | null,
): WorkPlanSessionOption | null {
  const cleanServer = serverId?.trim() || '';
  const cleanSession = sessionName?.trim() || '';
  if (!cleanServer || !cleanSession) return null;
  const match = availableSessions.find(
    (s) => s.serverId === cleanServer && s.sessionName === cleanSession,
  );
  if (match) return match;
  return {
    serverId: cleanServer,
    serverName: serverNamesById?.[cleanServer]?.trim() || cleanServer,
    sessionName: cleanSession,
    sessionLabel: null,
    projectName: null,
    online: null,
  };
}

export function resolveLocalizedFieldText(
  t: (key: string, opts?: Record<string, unknown>) => string,
  key: string | undefined,
  fallback: string | undefined,
): string {
  if (key) {
    const translated = t(key, { defaultValue: fallback ?? key });
    if (translated && translated !== key) return translated;
  }
  return fallback ?? key ?? '';
}

export function buildWebhookCurlSnippet(
  url: string,
  provider: AutomationWebhookProviderCatalogEntry | undefined,
): string {
  const safeUrl = url || 'https://example.com/webhook/automation/<id>';
  const headers: string[] = ['-H "Content-Type: application/json"'];
  if (provider?.eventHeader) {
    const sampleEvent = provider.defaultEvents[0] ?? 'custom.event';
    headers.push(`-H "${provider.eventHeader}: ${sampleEvent}"`);
  }
  if (provider?.signatureHeader) {
    headers.push(`-H "${provider.signatureHeader}: <SECRET_OR_SIGNATURE>"`);
  }
  return `curl -X POST "${safeUrl}" \\\n  ${headers.join(' \\\n  ')} \\\n  -d '{"event":"test","summary":"hello from imcodes"}'`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below.
  }
  if (typeof document === 'undefined') return false;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function extractApiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const e = err as { message?: unknown; body?: unknown; error?: unknown };
    if (typeof e.error === 'string' && e.error.trim()) return e.error.trim();
    if (e.body && typeof e.body === 'object') {
      const b = e.body as { error?: unknown; message?: unknown; missing?: unknown; maxSecretChars?: unknown };
      if (Array.isArray(b.missing) && b.missing.length > 0) {
        return `${String(b.error ?? 'invalid_config')}: ${b.missing.join(', ')}`;
      }
      if (typeof b.message === 'string' && b.message.trim()) return b.message.trim();
      if (typeof b.error === 'string' && b.error.trim()) {
        return b.maxSecretChars !== undefined ? `${b.error} (max ${String(b.maxSecretChars)})` : b.error.trim();
      }
    }
    if (typeof e.message === 'string' && e.message.trim()) return e.message.trim();
  }
  return fallback;
}
