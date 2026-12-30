import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_TRANSPORTS,
  formatChannelApprovalCardText,
  splitChannelMessage,
  type ChannelApprovalAction,
  type ChannelApprovalCard,
  type ChannelInboundEvent,
  type ChannelOutboundMessage,
} from '../../../../shared/channel-plugins.js';
import type {
  ChannelChallengeResult,
  ChannelSendResult,
  ChannelTestResult,
  ServerChannelPlugin,
  ServerChannelPluginContext,
} from '../types.js';
import { sanitizeChannelError } from '../security.js';

const DISCORD_PING = 1;
const DISCORD_APPLICATION_COMMAND = 2;
const DISCORD_MESSAGE_COMPONENT = 3;

interface DiscordInteraction {
  id: string;
  type: number;
  guild_id?: string;
  channel_id?: string;
  channel?: { id: string; name?: string };
  member?: { user?: { id: string; username?: string } };
  user?: { id: string; username?: string };
  message?: { id?: string; content: string };
  data?: {
    name?: string;
    custom_id?: string;
    options?: Array<{ name: string; value: unknown }>;
  };
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function parseDiscordBody(rawBody: string): DiscordInteraction | null {
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' ? (parsed as DiscordInteraction) : null;
  } catch {
    return null;
  }
}

export function buildDiscordApprovalComponents(card: ChannelApprovalCard): Array<Record<string, unknown>> {
  const buttons = card.options.slice(0, 5).map((opt, idx) => ({
    type: 2, // Button
    style: card.recommendedIndex === idx ? 3 : 1, // Success (green) or Primary (blue)
    label: opt.slice(0, 80),
    custom_id: `imca:${card.token}:${idx}`.slice(0, 100),
  }));
  return buttons.length > 0 ? [{ type: 1, components: buttons }] : [];
}

export function parseDiscordCustomId(customId: string | undefined): { token: string; optionIndex: number } | null {
  if (!customId || !customId.startsWith('imca:')) return null;
  const parts = customId.split(':');
  if (parts.length !== 3) return null;
  const token = parts[1]!.trim();
  const optionIndex = Number(parts[2]);
  if (!token || !Number.isInteger(optionIndex) || optionIndex < 0) return null;
  return { token, optionIndex };
}

function extractSnowflakeChannelId(compoundId: string): string | null {
  const parts = compoundId.split(':');
  const ch = parts.length === 2 ? parts[1]! : compoundId;
  return /^\d{15,25}$/.test(ch) ? ch : null;
}

async function verifyDiscordEd25519(req: Request, rawBody: string, publicKey: string | undefined): Promise<boolean> {
  const signature = req.headers.get('X-Signature-Ed25519');
  const timestamp = req.headers.get('X-Signature-Timestamp');
  if (!signature || !timestamp || !publicKey) return false;
  const tsSeconds = parseInt(timestamp, 10);
  if (isNaN(tsSeconds) || Math.abs(Date.now() / 1000 - tsSeconds) > 300) return false;
  try {
    const publicKeyBytes = hexToBytes(publicKey);
    const signatureBytes = hexToBytes(signature);
    const messageBytes = new TextEncoder().encode(timestamp + rawBody);
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      publicKeyBytes as unknown as ArrayBuffer,
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      'Ed25519',
      cryptoKey,
      signatureBytes as unknown as ArrayBuffer,
      messageBytes as unknown as ArrayBuffer,
    );
  } catch {
    return false;
  }
}

export const discordChannelPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.DISCORD,
    name: 'Discord Bot',
    category: CHANNEL_CATEGORIES.IM,
    transports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK],
    defaultTransport: CHANNEL_TRANSPORTS.LONG_CONN,
    builtin: true,
    maxMessageLength: 2000,
    supportsThreadedReplies: true,
    supportsMarkdown: true,
    supportsApprovalCards: true,
    supportsAttachments: true,
    configFields: [
      {
        key: 'botToken',
        labelKey: 'channels.field_discord_bot_token',
        labelFallback: 'Bot Token',
        type: CHANNEL_FIELD_TYPES.SECRET,
        required: true,
      },
      {
        key: 'publicKey',
        labelKey: 'channels.field_discord_public_key',
        labelFallback: 'Application Public Key (Ed25519)',
        type: CHANNEL_FIELD_TYPES.STRING,
        requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
      },
    ],
  },

  async handleChallenge(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelChallengeResult | null> {
    const body = parseDiscordBody(rawBody);
    if (!body || body.type !== DISCORD_PING) return null;
    const ok = await verifyDiscordEd25519(req, rawBody, ctx.bot.config.publicKey);
    if (!ok) return { handled: true, status: 401, body: { error: 'unauthorized' } };
    return { handled: true, status: 200, body: { type: 1 } };
  },

  async verifyInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean> {
    return verifyDiscordEd25519(req, rawBody, ctx.bot.config.publicKey);
  },

  async normalizeApprovalAction(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelApprovalAction | null> {
    const body = parseDiscordBody(rawBody);
    if (!body || body.type !== DISCORD_MESSAGE_COMPONENT) return null;
    const parsed = parseDiscordCustomId(body.data?.custom_id);
    if (!parsed) return null;
    const rawChannel = body.channel_id ?? body.channel?.id ?? '';
    const senderId = body.member?.user?.id ?? body.user?.id ?? '';
    if (!rawChannel || !senderId) return null;
    const channelId = body.guild_id ? `${body.guild_id}:${rawChannel}` : rawChannel;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.DISCORD,
      botId: ctx.bot.botId,
      channelId,
      senderId,
      senderName: body.member?.user?.username ?? body.user?.username,
      messageId: body.id,
      ...(body.message?.id ? { replyToId: body.message.id } : {}),
      token: parsed.token,
      optionIndex: parsed.optionIndex,
      raw: body,
    };
  },

  async normalizeInbound(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null> {
    const body = parseDiscordBody(rawBody);
    if (!body || body.type === DISCORD_PING || body.type === DISCORD_MESSAGE_COMPONENT) return null;
    const rawChannel = body.channel_id ?? body.channel?.id ?? '';
    const senderId = body.member?.user?.id ?? body.user?.id ?? '';
    if (!rawChannel || !senderId) return null;
    const channelId = body.guild_id ? `${body.guild_id}:${rawChannel}` : rawChannel;
    if (body.type === DISCORD_APPLICATION_COMMAND) {
      const cmdName = (body.data?.name ?? '').toLowerCase();
      const args = (body.data?.options ?? []).map((o) => String(o.value));
      return {
        pluginId: CHANNEL_BUILTIN_IDS.DISCORD,
        botId: ctx.bot.botId,
        channelId,
        ...(body.channel?.name ? { channelName: body.channel.name } : {}),
        senderId,
        senderName: body.member?.user?.username ?? body.user?.username,
        messageId: body.id,
        text: args.join(' '),
        isCommand: true,
        command: cmdName,
        args,
        raw: body,
      };
    }
    return {
      pluginId: CHANNEL_BUILTIN_IDS.DISCORD,
      botId: ctx.bot.botId,
      channelId,
      ...(body.channel?.name ? { channelName: body.channel.name } : {}),
      senderId,
      senderName: body.member?.user?.username ?? body.user?.username,
      messageId: body.id,
      text: body.message?.content ?? '',
      isCommand: false,
      raw: body,
    };
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    const channelId = extractSnowflakeChannelId(msg.channelId);
    if (!botToken) return { ok: false, error: 'missing_bot_token' };
    if (!channelId) return { ok: false, error: 'invalid_discord_channel_id' };
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const chunks = splitChannelMessage(msg.text, 2000);
    let lastId: string | undefined;
    try {
      for (const chunk of chunks) {
        const payload: Record<string, unknown> = { content: chunk };
        if (msg.replyToId) payload.message_reference = { message_id: msg.replyToId };
        const res = await fetchImpl(`https://discord.com/api/v10/channels/${channelId}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bot ${botToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return { ok: false, error: `discord_http_${res.status}` };
        const data = await res.json().catch(() => null) as { id?: string } | null;
        if (typeof data?.id === 'string') lastId = data.id;
      }
      return { ok: true, ...(lastId ? { externalMessageId: lastId } : {}) };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, [botToken]) };
    }
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    const channelId = extractSnowflakeChannelId(card.channelId);
    if (!botToken) return { ok: false, error: 'missing_bot_token' };
    if (!channelId) return { ok: false, error: 'invalid_discord_channel_id' };
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const components = buildDiscordApprovalComponents(card);
    try {
      const res = await fetchImpl(`https://discord.com/api/v10/channels/${channelId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: formatChannelApprovalCardText(card),
          ...(components.length > 0 ? { components } : {}),
          ...(card.replyToId ? { message_reference: { message_id: card.replyToId } } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, error: `discord_http_${res.status}` };
      const data = await res.json().catch(() => null) as { id?: string } | null;
      return { ok: true, ...(typeof data?.id === 'string' ? { externalMessageId: data.id } : {}) };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, [botToken]) };
    }
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    if (!botToken) return { ok: false, message: 'missing_bot_token' };
    const fetchImpl = ctx.fetchImpl ?? fetch;
    try {
      const res = await fetchImpl('https://discord.com/api/v10/users/@me', {
        headers: { Authorization: `Bot ${botToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, message: `discord_http_${res.status}` };
      const data = await res.json().catch(() => null) as { username?: string } | null;
      return { ok: true, message: data?.username ? `@${data.username}` : 'ok' };
    } catch (err) {
      return { ok: false, message: sanitizeChannelError(err, [botToken]) };
    }
  },
};
