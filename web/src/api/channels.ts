import {
  CHANNEL_PLUGINS_API_PATH,
  type ChannelBindingDto,
  type ChannelBotDto,
  type ChannelNotifyConfig,
  type ChannelPluginManifest,
  type ChannelTransport,
} from '@shared/channel-plugins.js';
import {
  AUTOMATION_WEBHOOK_API_PATH,
  type AutomationWebhookDto,
  type AutomationWebhookFilters,
  type AutomationWebhookProvider,
  type AutomationWebhookProviderCatalogEntry,
  type CreateAutomationWebhookResponse,
  type RotateAutomationWebhookSecretResponse,
} from '@shared/automation-webhook-providers.js';
import { apiFetch } from '../api.js';
import type { WorkPlanSessionOption } from './work-plans.js';

export interface CreateChannelBotInput {
  pluginId: string;
  label?: string | null;
  transport: ChannelTransport;
  enabled?: boolean;
  config: Record<string, string>;
  defaultServerId?: string | null;
  defaultSessionName?: string | null;
  allowedChannels?: string[];
  allowedUsers?: string[];
  notifyConfig?: ChannelNotifyConfig;
}

export interface UpdateChannelBotInput {
  label?: string | null;
  transport?: ChannelTransport;
  enabled?: boolean;
  config?: Record<string, string>;
  defaultServerId?: string | null;
  defaultSessionName?: string | null;
  allowedChannels?: string[];
  allowedUsers?: string[];
  notifyConfig?: ChannelNotifyConfig;
}

export interface ChannelBotTestResult {
  ok: boolean;
  message?: string;
  error?: string;
}

export interface CreateChannelBotBindingInput {
  serverId: string;
  channelId: string;
  bindingType: 'session';
  target: string;
}

export interface CreateAutomationWebhookInput {
  serverId: string;
  sessionName: string;
  name: string;
  provider: AutomationWebhookProvider;
  filters?: AutomationWebhookFilters;
  promptTemplate?: string;
  enabled?: boolean;
  secret?: string;
}

export interface UpdateAutomationWebhookInput {
  sessionName?: string;
  name?: string;
  filters?: AutomationWebhookFilters;
  promptTemplate?: string;
  enabled?: boolean;
  secret?: string;
}

export interface ChannelServerSummary {
  id: string;
  name: string;
  online: boolean;
}

export async function fetchChannelCatalog(signal?: AbortSignal): Promise<ChannelPluginManifest[]> {
  const res = await apiFetch<{ plugins?: ChannelPluginManifest[] }>(
    `${CHANNEL_PLUGINS_API_PATH}/catalog`,
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.plugins) ? res.plugins : [];
}

export async function listChannelBots(signal?: AbortSignal): Promise<ChannelBotDto[]> {
  const res = await apiFetch<{ bots?: ChannelBotDto[] }>(
    `${CHANNEL_PLUGINS_API_PATH}/bots`,
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.bots) ? res.bots : [];
}

export async function createChannelBot(input: CreateChannelBotInput): Promise<ChannelBotDto> {
  const res = await apiFetch<{ bot: ChannelBotDto }>(`${CHANNEL_PLUGINS_API_PATH}/bots`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.bot;
}

export async function updateChannelBot(botId: string, input: UpdateChannelBotInput): Promise<ChannelBotDto> {
  const res = await apiFetch<{ bot: ChannelBotDto }>(
    `${CHANNEL_PLUGINS_API_PATH}/bots/${encodeURIComponent(botId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  return res.bot;
}

export async function deleteChannelBot(botId: string): Promise<void> {
  await apiFetch<{ ok: boolean }>(
    `${CHANNEL_PLUGINS_API_PATH}/bots/${encodeURIComponent(botId)}`,
    { method: 'DELETE' },
  );
}

export async function testChannelBot(botId: string): Promise<ChannelBotTestResult> {
  return apiFetch<ChannelBotTestResult>(
    `${CHANNEL_PLUGINS_API_PATH}/bots/${encodeURIComponent(botId)}/test`,
    { method: 'POST' },
  );
}

export async function listChannelBotBindings(botId: string, signal?: AbortSignal): Promise<ChannelBindingDto[]> {
  const res = await apiFetch<{ bindings?: ChannelBindingDto[] }>(
    `${CHANNEL_PLUGINS_API_PATH}/bots/${encodeURIComponent(botId)}/bindings`,
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.bindings) ? res.bindings : [];
}

export async function createChannelBotBinding(
  botId: string,
  input: CreateChannelBotBindingInput,
): Promise<ChannelBindingDto[]> {
  const res = await apiFetch<{ bindings?: ChannelBindingDto[] }>(
    `${CHANNEL_PLUGINS_API_PATH}/bots/${encodeURIComponent(botId)}/bindings`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return Array.isArray(res?.bindings) ? res.bindings : [];
}

export async function deleteChannelBotBinding(botId: string, bindingId: string): Promise<void> {
  await apiFetch<{ ok: boolean }>(
    `${CHANNEL_PLUGINS_API_PATH}/bots/${encodeURIComponent(botId)}/bindings/${encodeURIComponent(bindingId)}`,
    { method: 'DELETE' },
  );
}

export async function listAutomationWebhookProviders(
  signal?: AbortSignal,
): Promise<AutomationWebhookProviderCatalogEntry[]> {
  const res = await apiFetch<{ providers?: AutomationWebhookProviderCatalogEntry[] }>(
    `${AUTOMATION_WEBHOOK_API_PATH}/providers`,
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.providers) ? res.providers : [];
}

export async function listAutomationWebhooks(signal?: AbortSignal): Promise<AutomationWebhookDto[]> {
  const res = await apiFetch<{ triggers?: AutomationWebhookDto[] }>(
    AUTOMATION_WEBHOOK_API_PATH,
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.triggers) ? res.triggers : [];
}

export async function createAutomationWebhook(
  input: CreateAutomationWebhookInput,
): Promise<CreateAutomationWebhookResponse> {
  return apiFetch<CreateAutomationWebhookResponse>(AUTOMATION_WEBHOOK_API_PATH, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateAutomationWebhook(
  triggerId: string,
  input: UpdateAutomationWebhookInput,
): Promise<AutomationWebhookDto> {
  const res = await apiFetch<{ trigger: AutomationWebhookDto }>(
    `${AUTOMATION_WEBHOOK_API_PATH}/${encodeURIComponent(triggerId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  return res.trigger;
}

export async function deleteAutomationWebhook(triggerId: string): Promise<void> {
  await apiFetch<{ ok: boolean }>(
    `${AUTOMATION_WEBHOOK_API_PATH}/${encodeURIComponent(triggerId)}`,
    { method: 'DELETE' },
  );
}

export async function rotateAutomationWebhookSecret(
  triggerId: string,
  secret?: string,
): Promise<RotateAutomationWebhookSecretResponse> {
  const body = secret && secret.trim() ? JSON.stringify({ secret: secret.trim() }) : undefined;
  return apiFetch<RotateAutomationWebhookSecretResponse>(
    `${AUTOMATION_WEBHOOK_API_PATH}/${encodeURIComponent(triggerId)}/rotate-secret`,
    {
      method: 'POST',
      ...(body ? { body } : {}),
    },
  );
}

interface ServerListApiRow {
  id?: unknown;
  name?: unknown;
  status?: unknown;
}

interface ServerSessionApiRow {
  name?: unknown;
  label?: unknown;
  project_name?: unknown;
  projectName?: unknown;
  project_dir?: unknown;
  projectDir?: unknown;
  agent_type?: unknown;
  agentType?: unknown;
  state?: unknown;
}

interface ServerSubSessionApiRow {
  id?: unknown;
  label?: unknown;
  type?: unknown;
  state?: unknown;
  closed_at?: unknown;
  closedAt?: unknown;
}

const RAW_EXECUTOR_TYPES = new Set(['shell', 'script']);

export interface FetchChannelSessionOptionsConfig {
  /** Also include active non-raw-executor sub-sessions from `/api/server/:id/sub-sessions`. */
  includeSubSessions?: boolean;
}

export async function fetchChannelSessionOptions(
  signal?: AbortSignal,
  fallbackServerNamesById?: Record<string, string> | null,
  config?: FetchChannelSessionOptionsConfig,
): Promise<{ servers: ChannelServerSummary[]; sessions: WorkPlanSessionOption[] }> {
  const includeSubSessions = Boolean(config?.includeSubSessions);
  const serverRes = await apiFetch<{ servers?: ServerListApiRow[] }>(
    '/api/server',
    signal ? { signal } : undefined,
  );
  const rawServers = Array.isArray(serverRes?.servers) ? serverRes.servers : [];
  const servers: ChannelServerSummary[] = [];
  for (const row of rawServers) {
    const id = typeof row?.id === 'string' ? row.id.trim() : '';
    if (!id) continue;
    const rawName = typeof row?.name === 'string' ? row.name.trim() : '';
    const fallbackName = fallbackServerNamesById?.[id]?.trim() || '';
    const online = row?.status === 'online';
    servers.push({
      id,
      name: rawName || fallbackName || id,
      online,
    });
  }

  const results = await Promise.allSettled(
    servers.map(async (srv) => {
      const res = await apiFetch<{ sessions?: ServerSessionApiRow[] }>(
        `/api/server/${encodeURIComponent(srv.id)}/sessions`,
        signal ? { signal } : undefined,
      );
      const rows = Array.isArray(res?.sessions) ? res.sessions : [];
      const out: WorkPlanSessionOption[] = [];
      for (const s of rows) {
        const sessionName = typeof s?.name === 'string' ? s.name.trim() : '';
        if (!sessionName || sessionName.startsWith('deck_sub_')) continue;
        const agentType = typeof s?.agent_type === 'string'
          ? s.agent_type.trim()
          : (typeof s?.agentType === 'string' ? s.agentType.trim() : '');
        if (RAW_EXECUTOR_TYPES.has(agentType)) continue;
        const sessionLabel = typeof s?.label === 'string' && s.label.trim() ? s.label.trim() : null;
        const projectName = typeof s?.project_name === 'string' && s.project_name.trim()
          ? s.project_name.trim()
          : (typeof s?.projectName === 'string' && s.projectName.trim() ? s.projectName.trim() : null);
        const projectDir = typeof s?.project_dir === 'string' && s.project_dir.trim()
          ? s.project_dir.trim()
          : (typeof s?.projectDir === 'string' && s.projectDir.trim() ? s.projectDir.trim() : null);
        const state = typeof s?.state === 'string' ? s.state : '';
        out.push({
          serverId: srv.id,
          serverName: srv.name,
          sessionName,
          sessionLabel,
          projectName,
          projectDir,
          online: srv.online && state !== 'stopped' && state !== 'offline',
        });
      }
      if (includeSubSessions) {
        try {
          const subRes = await apiFetch<{ subSessions?: ServerSubSessionApiRow[] }>(
            `/api/server/${encodeURIComponent(srv.id)}/sub-sessions`,
            signal ? { signal } : undefined,
          );
          const subRows = Array.isArray(subRes?.subSessions) ? subRes.subSessions : [];
          for (const sub of subRows) {
            if (sub?.closed_at || sub?.closedAt) continue;
            const rawId = typeof sub?.id === 'string' ? sub.id.trim() : '';
            if (!rawId) continue;
            const subType = typeof sub?.type === 'string' ? sub.type.trim() : '';
            if (RAW_EXECUTOR_TYPES.has(subType)) continue;
            const sessionName = rawId.startsWith('deck_sub_') ? rawId : `deck_sub_${rawId}`;
            const sessionLabel = typeof sub?.label === 'string' && sub.label.trim() ? sub.label.trim() : null;
            const state = typeof sub?.state === 'string' ? sub.state : '';
            out.push({
              serverId: srv.id,
              serverName: srv.name,
              sessionName,
              sessionLabel,
              projectName: null,
              projectDir: null,
              online: srv.online && state !== 'stopped' && state !== 'offline',
            });
          }
        } catch {
          // Keep main sessions if sub-session listing fails for one server.
        }
      }
      return out;
    }),
  );

  const sessions: WorkPlanSessionOption[] = [];
  for (const r of results) {
    if (r.status === 'fulfilled') sessions.push(...r.value);
  }
  return { servers, sessions };
}
