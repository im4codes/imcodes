import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import {
  CHANNEL_TRANSPORTS,
  CHANNEL_WS_TYPES,
  type ChannelOutboundMessage,
} from '../../../shared/channel-plugins.js';
import { decryptBotConfig } from '../security/crypto.js';
import { WsBridge } from '../ws/bridge.js';
import logger from '../util/logger.js';
import {
  listBindingsForBot,
  listBotsForNotification,
  normalizeBotTransport,
  type PlatformBotRow,
} from './db.js';
import { getChannelPlugin } from './registry.js';
import { parseJsonStringArray, parseNotifyConfig, sanitizeChannelError } from './security.js';
import type { ServerChannelPluginContext } from './types.js';

async function resolveNotifyChannelId(
  db: Database,
  botRow: PlatformBotRow,
  serverId?: string | null,
): Promise<string | null> {
  const notify = parseNotifyConfig(botRow.notify_config_json);
  if (notify.targetChannelId) return notify.targetChannelId;
  const bindings = await listBindingsForBot(db, botRow.id);
  if (serverId) {
    const match = bindings.find((b) => b.server_id === serverId);
    return match?.channel_id ?? null;
  }
  return bindings[0]?.channel_id ?? null;
}

async function sendNotificationToBots(
  db: Database,
  env: Env,
  params: {
    userId: string;
    field: 'workReports' | 'cronAlerts';
    serverId?: string | null;
    text: string;
    markdown?: string;
  },
): Promise<number> {
  if (!env.BOT_ENCRYPTION_KEY) return 0;
  const bots = await listBotsForNotification(db, params.userId, params.field, params.serverId);
  if (bots.length === 0) return 0;

  let sentCount = 0;
  for (const botRow of bots) {
    try {
      const plugin = getChannelPlugin(botRow.platform);
      if (!plugin) continue;
      const transport = normalizeBotTransport(botRow.transport);
      const targetChannelId = await resolveNotifyChannelId(db, botRow, params.serverId);
      if (!targetChannelId && transport !== CHANNEL_TRANSPORTS.OUTBOUND_ONLY) continue;
      const channelId = targetChannelId ?? 'default';
      const msg: ChannelOutboundMessage = {
        pluginId: botRow.platform,
        botId: botRow.id,
        channelId,
        text: params.text,
        markdown: params.markdown,
      };

      if (transport === CHANNEL_TRANSPORTS.LONG_CONN) {
        if (!botRow.default_server_id) continue;
        const frame = JSON.stringify({ type: CHANNEL_WS_TYPES.OUTBOUND, msg });
        const sent = await WsBridge.dispatchInboundRouteCluster(botRow.default_server_id, frame);
        if (sent) sentCount += 1;
        continue;
      }

      const config = decryptBotConfig(botRow.config_encrypted, env.BOT_ENCRYPTION_KEY);
      const ctx: ServerChannelPluginContext = {
        bot: {
          botId: botRow.id,
          userId: botRow.user_id,
          platform: botRow.platform,
          config,
          transport,
          enabled: botRow.enabled !== false,
          label: botRow.label,
          defaultServerId: botRow.default_server_id ?? null,
          defaultSessionName: botRow.default_session_name ?? null,
          allowedChannels: parseJsonStringArray(botRow.allowed_channels_json),
          allowedUsers: parseJsonStringArray(botRow.allowed_users_json),
          notifyConfig: parseNotifyConfig(botRow.notify_config_json),
        },
        serverUrl: env.SERVER_URL ?? '',
        db,
      };
      const res = await plugin.sendOutbound(msg, ctx);
      if (res.ok) sentCount += 1;
      else {
        logger.warn({ botId: botRow.id, pluginId: botRow.platform, err: res.error }, 'Channel notification send failed');
      }
    } catch (err) {
      logger.warn(
        { botId: botRow.id, pluginId: botRow.platform, field: params.field, err: sanitizeChannelError(err) },
        'Channel notification dispatch error',
      );
    }
  }
  return sentCount;
}

export async function dispatchWorkReportToChannels(
  db: Database,
  env: Env,
  params: {
    userId: string;
    serverId?: string | null;
    title: string;
    summary?: string | null;
    category?: string | null;
    outcome?: string | null;
  },
): Promise<number> {
  const header = `[IM.codes 工作汇报] ${params.title}`;
  const meta = [params.category, params.outcome].filter(Boolean).join(' · ');
  const lines = [header];
  if (meta) lines.push(meta);
  if (params.summary && params.summary.trim()) lines.push('', params.summary.trim().slice(0, 1200));
  const text = lines.join('\n');
  return sendNotificationToBots(db, env, {
    userId: params.userId,
    field: 'workReports',
    serverId: params.serverId,
    text,
    markdown: text,
  });
}

export async function dispatchCronAlertToChannels(
  db: Database,
  env: Env,
  params: {
    userId: string;
    serverId?: string | null;
    jobName: string;
    status: string;
    detail?: string | null;
  },
): Promise<number> {
  const lines = [`[IM.codes 定时任务] ${params.jobName} · ${params.status}`];
  if (params.detail && params.detail.trim()) lines.push(params.detail.trim().slice(0, 800));
  const text = lines.join('\n');
  return sendNotificationToBots(db, env, {
    userId: params.userId,
    field: 'cronAlerts',
    serverId: params.serverId,
    text,
    markdown: text,
  });
}
