import { CHANNEL_LIMITS, CHANNEL_TRANSPORTS } from '../../../shared/channel-plugins.js';
import type {
  BotConfig,
  InboundMessage,
  OutboundMessage,
  PlatformCapabilities,
  PlatformHandler,
} from './types.js';
import { getChannelPlugin, listChannelPlugins } from '../channels/registry.js';
import type { ServerChannelPlugin, ServerChannelPluginContext } from '../channels/types.js';
import { DiscordHandler } from './handlers/discord/index.js';
import { TelegramHandler } from './handlers/telegram/index.js';
import { FeishuHandler } from './handlers/feishu/index.js';

// Legacy protocol adapters retained strictly to preserve legacy /webhook/:platform/:botId
// response shapes (e.g. Discord __ping__ sentinel, Telegram MarkdownV2 escaping, Feishu challenge).
const LEGACY_ADAPTERS: Record<string, PlatformHandler> = {
  discord: new DiscordHandler(),
  telegram: new TelegramHandler(),
  feishu: new FeishuHandler(),
};

function toPluginContext(config: BotConfig, plugin: ServerChannelPlugin): ServerChannelPluginContext {
  return {
    bot: {
      ...config,
      transport: plugin.manifest.defaultTransport ?? CHANNEL_TRANSPORTS.WEBHOOK,
      enabled: true,
      label: null,
      defaultServerId: null,
      defaultSessionName: null,
      allowedChannels: [],
      allowedUsers: [],
      notifyConfig: {},
    },
    serverUrl: '',
  };
}

function adaptPluginToLegacyHandler(plugin: ServerChannelPlugin): PlatformHandler {
  return {
    getCapabilities(): PlatformCapabilities {
      const requiredConfigKeys = plugin.manifest.configFields
        .filter((f) => f.required || f.requiredForTransports?.includes(CHANNEL_TRANSPORTS.WEBHOOK))
        .map((f) => f.key);
      return {
        maxMessageLength: plugin.manifest.maxMessageLength,
        supportsThreadedReplies: plugin.manifest.supportsThreadedReplies,
        supportsMarkdown: plugin.manifest.supportsMarkdown,
        supportsCodeBlocks: plugin.manifest.supportsMarkdown,
        rateLimitPerMin: CHANNEL_LIMITS.RATE_LIMIT_PER_MIN,
        requiredConfigKeys,
      };
    },
    async verifyInbound(req: Request, config: BotConfig): Promise<boolean> {
      if (!plugin.verifyInbound) return false;
      const rawBody = await req.clone().text();
      return plugin.verifyInbound(req, rawBody, toPluginContext(config, plugin));
    },
    async normalizeInbound(req: Request, config: BotConfig): Promise<InboundMessage> {
      if (!plugin.normalizeInbound) {
        return {
          platform: config.platform,
          botId: config.botId,
          channelId: 'unknown',
          userId: 'unknown',
          content: '',
          isCommand: false,
          raw: null,
        };
      }
      const rawBody = await req.clone().text();
      const ev = await plugin.normalizeInbound(req, rawBody, toPluginContext(config, plugin));
      if (!ev) {
        return {
          platform: config.platform,
          botId: config.botId,
          channelId: 'unknown',
          userId: 'unknown',
          content: '',
          isCommand: false,
          raw: null,
        };
      }
      return {
        platform: ev.pluginId,
        botId: ev.botId,
        channelId: ev.channelId,
        userId: ev.senderId,
        content: ev.text,
        messageId: ev.messageId,
        isCommand: ev.isCommand,
        command: ev.command,
        args: ev.args,
        raw: ev.raw,
      };
    },
    async sendOutbound(msg: OutboundMessage, config: BotConfig): Promise<void> {
      const res = await plugin.sendOutbound({
        pluginId: msg.platform,
        botId: msg.botId,
        channelId: msg.channelId,
        text: msg.content,
        replyToId: msg.replyToId,
      }, toPluginContext(config, plugin));
      if (!res.ok) {
        throw new Error(res.error ?? 'channel_send_failed');
      }
    },
  };
}

/**
 * Resolve a legacy PlatformHandler from the unified channel plugin registry.
 * Preserves legacy wire-format handlers for telegram/discord/feishu when registered in the unified registry,
 * and dynamically adapts any additional builtin or external plugins.
 */
export function getHandler(platform: string): PlatformHandler | undefined {
  const key = platform.toLowerCase();
  const plugin = getChannelPlugin(key);
  if (!plugin) return undefined;
  return LEGACY_ADAPTERS[key] ?? adaptPluginToLegacyHandler(plugin);
}

/**
 * Returns all platform IDs currently registered in the unified channel plugin registry.
 */
export function listPlatforms(): string[] {
  return listChannelPlugins().map((p) => p.manifest.id);
}
