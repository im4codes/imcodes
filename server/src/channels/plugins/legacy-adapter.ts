import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_TRANSPORTS,
  type ChannelInboundEvent,
  type ChannelOutboundMessage,
} from '../../../../shared/channel-plugins.js';
import { FeishuHandler } from '../../platform/handlers/feishu/index.js';
import type {
  ChannelChallengeResult,
  ChannelSendResult,
  ServerChannelPlugin,
  ServerChannelPluginContext,
} from '../types.js';
import { sanitizeChannelError } from '../security.js';

const legacyFeishu = new FeishuHandler();

function makeReplayRequest(req: Request, rawBody: string): Request {
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
    ...(req.method !== 'GET' && req.method !== 'HEAD' ? { body: rawBody } : {}),
  });
}

/**
 * Backwards-compatible adapter wrapping the legacy Feishu webhook handler inside
 * the unified plugin registry until Phase 2A ships the full WebSocket/card plugin.
 */
export const feishuLegacyAdapterPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.FEISHU,
    name: 'Feishu / Lark (Legacy Webhook)',
    category: CHANNEL_CATEGORIES.IM,
    transports: [CHANNEL_TRANSPORTS.WEBHOOK],
    defaultTransport: CHANNEL_TRANSPORTS.WEBHOOK,
    builtin: true,
    maxMessageLength: 4000,
    supportsThreadedReplies: true,
    supportsMarkdown: true,
    supportsApprovalCards: false,
    supportsAttachments: false,
    configFields: [
      {
        key: 'appId',
        labelKey: 'channels.field_app_id',
        labelFallback: 'App ID',
        type: CHANNEL_FIELD_TYPES.STRING,
        required: true,
      },
      {
        key: 'appSecret',
        labelKey: 'channels.field_app_secret',
        labelFallback: 'App Secret',
        type: CHANNEL_FIELD_TYPES.SECRET,
        required: true,
      },
      {
        key: 'encryptKey',
        labelKey: 'channels.field_encrypt_key',
        labelFallback: 'Encrypt Key',
        type: CHANNEL_FIELD_TYPES.SECRET,
      },
      {
        key: 'verificationToken',
        labelKey: 'channels.field_verification_token',
        labelFallback: 'Verification Token',
        type: CHANNEL_FIELD_TYPES.SECRET,
      },
    ],
  },

  async handleChallenge(req: Request, rawBody: string): Promise<ChannelChallengeResult | null> {
    try {
      const body = JSON.parse(rawBody) as { type?: string; challenge?: unknown };
      if (body.type === 'url_verification' && typeof body.challenge === 'string') {
        return { handled: true, status: 200, body: { challenge: body.challenge } };
      }
      void req;
      return null;
    } catch {
      return null;
    }
  },

  async verifyInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean> {
    return legacyFeishu.verifyInbound(makeReplayRequest(req, rawBody), ctx.bot);
  },

  async normalizeInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null> {
    const msg = await legacyFeishu.normalizeInbound(makeReplayRequest(req, rawBody), ctx.bot);
    if (msg.channelId === 'challenge') return null;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.FEISHU,
      botId: ctx.bot.botId,
      channelId: msg.channelId,
      senderId: msg.userId,
      ...(msg.messageId ? { messageId: msg.messageId } : {}),
      text: msg.content,
      isCommand: msg.isCommand,
      ...(msg.command ? { command: msg.command } : {}),
      ...(msg.args ? { args: msg.args } : {}),
      raw: msg.raw,
    };
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    try {
      await legacyFeishu.sendOutbound(
        {
          platform: CHANNEL_BUILTIN_IDS.FEISHU,
          botId: msg.botId,
          channelId: msg.channelId,
          content: msg.text,
          ...(msg.replyToId ? { replyToId: msg.replyToId } : {}),
          ...(msg.markdown ? { formatting: 'markdown' } : {}),
        },
        ctx.bot,
      );
      return { ok: true };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, [ctx.bot.config.appSecret ?? '']) };
    }
  },
};
