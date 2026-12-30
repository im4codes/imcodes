import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_TRANSPORTS,
  formatChannelApprovalCardText,
  parseChannelCommand,
  splitChannelMessage,
  type ChannelApprovalAction,
  type ChannelApprovalCard,
  type ChannelInboundEvent,
  type ChannelOutboundMessage,
} from '../../../../shared/channel-plugins.js';
import type {
  ChannelSendResult,
  ChannelTestResult,
  ServerChannelPlugin,
  ServerChannelPluginContext,
} from '../types.js';
import { sanitizeChannelError, timingSafeStringEqual } from '../security.js';

interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  from?: { id: number; username?: string; first_name?: string };
  chat: { id: number; title?: string; type: string };
  text?: string;
  caption?: string;
}

interface TelegramCallbackQuery {
  id: string;
  from: { id: number; username?: string; first_name?: string };
  message?: TelegramMessage;
  data?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

function parseTelegramBody(rawBody: string): TelegramUpdate | null {
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' ? (parsed as TelegramUpdate) : null;
  } catch {
    return null;
  }
}

export function buildTelegramApprovalReplyMarkup(card: ChannelApprovalCard): Record<string, unknown> {
  const buttons = card.options.slice(0, 8).map((opt, idx) => {
    const label = `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`.slice(0, 60);
    return [{ text: label, callback_data: `imca:${card.token}:${idx}`.slice(0, 64) }];
  });
  return { inline_keyboard: buttons };
}

export function parseTelegramCallbackData(data: string | undefined): { token: string; optionIndex: number } | null {
  if (!data || !data.startsWith('imca:')) return null;
  const parts = data.split(':');
  if (parts.length !== 3) return null;
  const token = parts[1]!.trim();
  const optionIndex = Number(parts[2]);
  if (!token || !Number.isInteger(optionIndex) || optionIndex < 0) return null;
  return { token, optionIndex };
}

export const telegramChannelPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.TELEGRAM,
    name: 'Telegram Bot',
    category: CHANNEL_CATEGORIES.IM,
    transports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK],
    defaultTransport: CHANNEL_TRANSPORTS.LONG_CONN,
    builtin: true,
    maxMessageLength: 4096,
    supportsThreadedReplies: true,
    supportsMarkdown: true,
    supportsApprovalCards: true,
    supportsAttachments: true,
    configFields: [
      {
        key: 'botToken',
        labelKey: 'channels.field_telegram_bot_token',
        labelFallback: 'Bot Token',
        type: CHANNEL_FIELD_TYPES.SECRET,
        required: true,
        placeholder: '123456:ABC-DEF...',
      },
      {
        key: 'webhookSecret',
        labelKey: 'channels.field_webhook_secret',
        labelFallback: 'Webhook Secret Token',
        type: CHANNEL_FIELD_TYPES.SECRET,
        requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
      },
    ],
  },

  async verifyInbound(req: Request, _rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean> {
    const secret = req.headers.get('X-Telegram-Bot-Api-Secret-Token');
    const expected = ctx.bot.config.webhookSecret;
    if (!secret || !expected) return false;
    return timingSafeStringEqual(secret, expected);
  },

  async normalizeApprovalAction(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelApprovalAction | null> {
    const body = parseTelegramBody(rawBody);
    const cq = body?.callback_query;
    if (!cq?.data) return null;
    const parsed = parseTelegramCallbackData(cq.data);
    if (!parsed) return null;
    const channelId = cq.message ? String(cq.message.chat.id) : '';
    if (!channelId) return null;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.TELEGRAM,
      botId: ctx.bot.botId,
      channelId,
      senderId: String(cq.from.id),
      senderName: cq.from.username ?? cq.from.first_name,
      ...(cq.message ? { replyToId: String(cq.message.message_id) } : {}),
      token: parsed.token,
      optionIndex: parsed.optionIndex,
      raw: body,
    };
  },

  async normalizeInbound(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null> {
    const body = parseTelegramBody(rawBody);
    const message = body?.message ?? body?.edited_message ?? body?.channel_post;
    if (!message) return null;
    const text = message.text ?? message.caption ?? '';
    const cmd = parseChannelCommand(text);
    return {
      pluginId: CHANNEL_BUILTIN_IDS.TELEGRAM,
      botId: ctx.bot.botId,
      channelId: String(message.chat.id),
      ...(message.chat.title ? { channelName: message.chat.title } : {}),
      senderId: String(message.from?.id ?? message.chat.id),
      ...(message.from?.username || message.from?.first_name
        ? { senderName: message.from.username ?? message.from.first_name }
        : {}),
      messageId: String(message.message_id),
      ...(message.message_thread_id ? { threadId: String(message.message_thread_id) } : {}),
      replyToId: String(message.message_id),
      text: cmd.isCommand ? cmd.rest : text,
      isCommand: cmd.isCommand,
      ...(cmd.command ? { command: cmd.command } : {}),
      ...(cmd.args ? { args: cmd.args } : {}),
      raw: body,
    };
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    if (!botToken) return { ok: false, error: 'missing_bot_token' };
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const chunks = splitChannelMessage(msg.text, 4096);
    let lastId: string | undefined;
    try {
      for (const chunk of chunks) {
        const payload: Record<string, unknown> = {
          chat_id: msg.channelId,
          text: chunk,
        };
        if (msg.replyToId) payload.reply_to_message_id = msg.replyToId;
        if (msg.threadId) payload.message_thread_id = msg.threadId;
        const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return { ok: false, error: `telegram_http_${res.status}` };
        const json = await res.json().catch(() => null) as { result?: { message_id?: number } } | null;
        if (json?.result?.message_id !== undefined) lastId = String(json.result.message_id);
      }
      return { ok: true, ...(lastId ? { externalMessageId: lastId } : {}) };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, [botToken]) };
    }
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    if (!botToken) return { ok: false, error: 'missing_bot_token' };
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const payload: Record<string, unknown> = {
      chat_id: card.channelId,
      text: formatChannelApprovalCardText(card),
      ...(card.options.length > 0 ? { reply_markup: buildTelegramApprovalReplyMarkup(card) } : {}),
      ...(card.replyToId ? { reply_to_message_id: card.replyToId } : {}),
      ...(card.threadId ? { message_thread_id: card.threadId } : {}),
    };
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, error: `telegram_http_${res.status}` };
      const json = await res.json().catch(() => null) as { result?: { message_id?: number } } | null;
      return {
        ok: true,
        ...(json?.result?.message_id !== undefined ? { externalMessageId: String(json.result.message_id) } : {}),
      };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, [botToken]) };
    }
  },

  async acknowledgeAction(action: ChannelApprovalAction, text: string, ctx: ServerChannelPluginContext): Promise<void> {
    const cqId = (action.raw as TelegramUpdate | undefined)?.callback_query?.id;
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    if (!cqId || !botToken) return;
    const fetchImpl = ctx.fetchImpl ?? fetch;
    await fetchImpl(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: cqId, text: text.slice(0, 180) }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    if (!botToken) return { ok: false, message: 'missing_bot_token' };
    const fetchImpl = ctx.fetchImpl ?? fetch;
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/getMe`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, message: `telegram_http_${res.status}` };
      const data = await res.json().catch(() => null) as { ok?: boolean; result?: { username?: string } } | null;
      if (!data?.ok) return { ok: false, message: 'telegram_invalid_token' };
      return { ok: true, message: data.result?.username ? `@${data.result.username}` : 'ok' };
    } catch (err) {
      return { ok: false, message: sanitizeChannelError(err, [botToken]) };
    }
  },
};
