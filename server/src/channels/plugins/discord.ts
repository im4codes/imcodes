import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_LIMITS,
  CHANNEL_TRANSPORTS,
  formatChannelApprovalCardText,
  formatChannelAttachmentLines,
  splitChannelMessage,
  type ChannelApprovalAction,
  type ChannelApprovalCard,
  type ChannelAttachment,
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

interface DiscordRawAttachment {
  id?: string;
  filename?: string;
  url?: string;
  content_type?: string;
  size?: number;
}

interface DiscordInteraction {
  id: string;
  type: number;
  guild_id?: string;
  channel_id?: string;
  thread_id?: string;
  channel?: { id: string; name?: string; type?: number };
  member?: { user?: { id: string; username?: string } };
  user?: { id: string; username?: string };
  message?: { id?: string; content: string; attachments?: DiscordRawAttachment[] };
  data?: {
    name?: string;
    custom_id?: string;
    options?: Array<{ name: string; value: unknown }>;
    resolved?: { attachments?: Record<string, DiscordRawAttachment> };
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
    const isThreadChannel = body.channel?.type === 10 || body.channel?.type === 11 || body.channel?.type === 12;
    const threadId = body.thread_id || (isThreadChannel ? rawChannel : undefined);
    const rawAttachments: DiscordRawAttachment[] = [
      ...(Array.isArray(body.message?.attachments) ? body.message.attachments : []),
      ...(body.data?.resolved?.attachments ? Object.values(body.data.resolved.attachments) : []),
    ];
    const attachments: ChannelAttachment[] = rawAttachments
      .filter((a) => typeof a.url === 'string' && a.url.length > 0)
      .map((a) => ({
        name: a.filename || 'attachment',
        url: a.url,
        ...(a.content_type ? { mimeType: a.content_type } : {}),
        ...(typeof a.size === 'number' ? { sizeBytes: a.size } : {}),
      }));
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
        messageId: `dc:${body.id}`,
        ...(threadId ? { threadId } : {}),
        text: args.join(' '),
        ...(attachments.length > 0 ? { attachments } : {}),
        isCommand: true,
        command: cmdName,
        args,
        raw: body,
      };
    }
    const text = body.message?.content ?? '';
    if (!text.trim() && attachments.length === 0) return null;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.DISCORD,
      botId: ctx.bot.botId,
      channelId,
      ...(body.channel?.name ? { channelName: body.channel.name } : {}),
      senderId,
      senderName: body.member?.user?.username ?? body.user?.username,
      messageId: `dc:${body.id}`,
      ...(threadId ? { threadId } : {}),
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      isCommand: false,
      raw: body,
    };
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    const targetRaw = msg.threadId && /^\d{15,25}$/.test(msg.threadId) ? msg.threadId : msg.channelId;
    const channelId = extractSnowflakeChannelId(targetRaw);
    if (!botToken) return { ok: false, error: 'missing_bot_token' };
    if (!channelId) return { ok: false, error: 'invalid_discord_channel_id' };
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const uploadables: Array<{ name: string; bytes: Buffer; mimeType: string }> = [];
    const linkable: ChannelAttachment[] = [];
    let hadUnreadableLocal = false;
    for (const att of (msg.attachments ?? []).slice(0, CHANNEL_LIMITS.MAX_ATTACHMENTS)) {
      if (att.contentBase64) {
        const bytes = Buffer.from(att.contentBase64, 'base64');
        if (bytes.byteLength > 0 && bytes.byteLength <= CHANNEL_LIMITS.MAX_ATTACHMENT_BYTES) {
          uploadables.push({ name: att.name || 'attachment', bytes, mimeType: att.mimeType || 'application/octet-stream' });
          continue;
        }
        hadUnreadableLocal = true;
      } else if (att.url && (att.url.startsWith('http://') || att.url.startsWith('https://'))) {
        linkable.push(att);
      } else if (att.cloudDocId && ctx.serverUrl) {
        linkable.push(att);
      } else if (att.localPath) {
        hadUnreadableLocal = true;
      }
    }
    const attachmentLines = formatChannelAttachmentLines(linkable, { serverUrl: ctx.serverUrl });
    const fullText = attachmentLines ? `${msg.text || ''}\n\n${attachmentLines}`.trim() : (msg.text || '').trim();
    if (!fullText && uploadables.length === 0) {
      return { ok: false, error: hadUnreadableLocal ? 'attachment_unavailable' : 'empty_outbound_message' };
    }
    const validReplyTo = msg.replyToId && /^\d{15,25}$/.test(msg.replyToId) ? msg.replyToId : undefined;
    try {
      if (uploadables.length > 0) {
        const chunks = fullText ? splitChannelMessage(fullText, 2000) : [];
        const form = new FormData();
        form.append('payload_json', JSON.stringify({
          ...(chunks[0] ? { content: chunks[0] } : {}),
          ...(validReplyTo ? { message_reference: { message_id: validReplyTo } } : {}),
          attachments: uploadables.map((f, i) => ({ id: i, filename: f.name })),
        }));
        uploadables.forEach((f, i) => {
          form.append(`files[${i}]`, new Blob([new Uint8Array(f.bytes)], { type: f.mimeType }), f.name);
        });
        const res = await fetchImpl(`https://discord.com/api/v10/channels/${channelId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${botToken}` },
          body: form,
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) return { ok: false, error: `discord_http_${res.status}` };
        const data = await res.json().catch(() => null) as { id?: string } | null;
        let lastId = typeof data?.id === 'string' ? data.id : undefined;
        for (const chunk of chunks.slice(1)) {
          const nextPayload: Record<string, unknown> = { content: chunk };
          if (validReplyTo) nextPayload.message_reference = { message_id: validReplyTo };
          const nextRes = await fetchImpl(`https://discord.com/api/v10/channels/${channelId}/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bot ${botToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(nextPayload),
            signal: AbortSignal.timeout(10_000),
          });
          if (!nextRes.ok) return { ok: false, error: `discord_http_${nextRes.status}` };
          const nextData = await nextRes.json().catch(() => null) as { id?: string } | null;
          if (typeof nextData?.id === 'string') lastId = nextData.id;
        }
        return { ok: true, ...(lastId ? { externalMessageId: lastId } : {}) };
      }
      const chunks = splitChannelMessage(fullText, 2000);
      let lastId: string | undefined;
      for (const chunk of chunks) {
        const payload: Record<string, unknown> = { content: chunk };
        if (validReplyTo) payload.message_reference = { message_id: validReplyTo };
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
    const validCardReplyTo = card.replyToId && /^\d{15,25}$/.test(card.replyToId) ? card.replyToId : undefined;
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
          ...(validCardReplyTo ? { message_reference: { message_id: validCardReplyTo } } : {}),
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
