import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_SIGNATURE_HEADER,
  CHANNEL_TRANSPORTS,
  formatChannelApprovalCardText,
  parseChannelCommand,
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
import {
  formatHmacSha256Header,
  isSafeHttpUrl,
  sanitizeChannelError,
  verifyHmacSha256Header,
} from '../security.js';

interface CustomBridgePayload {
  type?: string;
  challenge?: string;
  channelId?: string;
  channelName?: string;
  senderId?: string;
  senderName?: string;
  messageId?: string;
  threadId?: string;
  replyToId?: string;
  text?: string;
  attachments?: ChannelAttachment[];
  token?: string;
  optionIndex?: number;
  answerText?: string;
}

function parseJson(rawBody: string): CustomBridgePayload | null {
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as CustomBridgePayload)
      : null;
  } catch {
    return null;
  }
}

async function postBridge(
  ctx: ServerChannelPluginContext,
  payload: Record<string, unknown>,
): Promise<ChannelSendResult> {
  const url = (ctx.bot.config.outboundUrl ?? '').trim();
  if (!url || !isSafeHttpUrl(url)) {
    return { ok: false, error: 'invalid_outbound_url' };
  }
  const secret = (ctx.bot.config.signingSecret ?? '').trim();
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (secret) {
    headers[CHANNEL_SIGNATURE_HEADER] = formatHmacSha256Header(secret, body);
  }
  const fetchImpl = ctx.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, error: `http_${res.status}` };
    const respText = await res.text().catch(() => '');
    let externalMessageId: string | undefined;
    try {
      const parsed = respText ? JSON.parse(respText) as { messageId?: unknown } : null;
      if (typeof parsed?.messageId === 'string' && parsed.messageId) externalMessageId = parsed.messageId;
    } catch {
      // Non-JSON 2xx responses are valid.
    }
    return { ok: true, ...(externalMessageId ? { externalMessageId } : {}) };
  } catch (err) {
    return { ok: false, error: sanitizeChannelError(err, [secret]) };
  }
}

/**
 * Standardized JSON bidirectional bridge plugin.
 * Any internal OA / custom IM script can integrate in ~30 lines by signing POST bodies
 * with HMAC-SHA256 (`X-IMCodes-Signature-256: sha256=<hex>`) and exposing `outboundUrl`.
 */
export const customBridgePlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.CUSTOM_BRIDGE,
    name: 'Custom Bridge (JSON + HMAC)',
    category: CHANNEL_CATEGORIES.BRIDGE,
    transports: [CHANNEL_TRANSPORTS.WEBHOOK, CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    defaultTransport: CHANNEL_TRANSPORTS.WEBHOOK,
    builtin: true,
    maxMessageLength: 16_000,
    supportsThreadedReplies: true,
    supportsMarkdown: true,
    supportsApprovalCards: true,
    supportsAttachments: true,
    configFields: [
      {
        key: 'outboundUrl',
        labelKey: 'channels.field_outbound_url',
        labelFallback: 'Outbound Callback URL',
        type: CHANNEL_FIELD_TYPES.URL,
        required: true,
        placeholder: 'https://bridge.internal/imcodes/outbound',
      },
      {
        key: 'signingSecret',
        labelKey: 'channels.field_signing_secret',
        labelFallback: 'HMAC-SHA256 Signing Secret',
        type: CHANNEL_FIELD_TYPES.SECRET,
        required: true,
      },
    ],
  },

  async handleChallenge(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelChallengeResult | null> {
    const body = parseJson(rawBody);
    if (!body || body.type !== 'challenge' || typeof body.challenge !== 'string') return null;
    if (!verifyHmacSha256Header(_req.headers.get(CHANNEL_SIGNATURE_HEADER), ctx.bot.config.signingSecret, rawBody)) {
      return { handled: true, status: 401, body: { error: 'unauthorized' } };
    }
    return { handled: true, status: 200, body: { challenge: body.challenge } };
  },

  async verifyInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean> {
    return verifyHmacSha256Header(req.headers.get(CHANNEL_SIGNATURE_HEADER), ctx.bot.config.signingSecret, rawBody);
  },

  async normalizeApprovalAction(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelApprovalAction | null> {
    const body = parseJson(rawBody);
    if (!body || body.type !== 'approval_action') return null;
    const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
    const senderId = typeof body.senderId === 'string' ? body.senderId.trim() : '';
    if (!channelId || !senderId) return null;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.CUSTOM_BRIDGE,
      botId: ctx.bot.botId,
      channelId,
      senderId,
      ...(typeof body.senderName === 'string' ? { senderName: body.senderName } : {}),
      ...(typeof body.messageId === 'string' ? { messageId: body.messageId } : {}),
      ...(typeof body.replyToId === 'string' ? { replyToId: body.replyToId } : (typeof body.messageId === 'string' ? { replyToId: body.messageId } : {})),
      ...(typeof body.token === 'string' ? { token: body.token } : {}),
      ...(typeof body.optionIndex === 'number' ? { optionIndex: body.optionIndex } : {}),
      ...(typeof body.answerText === 'string' ? { answerText: body.answerText } : {}),
      raw: body,
    };
  },

  async normalizeInbound(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null> {
    const body = parseJson(rawBody);
    if (!body || body.type === 'approval_action' || body.type === 'challenge') return null;
    const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
    const senderId = typeof body.senderId === 'string' ? body.senderId.trim() : '';
    const text = typeof body.text === 'string' ? body.text : '';
    if (!channelId || !senderId) return null;
    const cmd = parseChannelCommand(text);
    return {
      pluginId: CHANNEL_BUILTIN_IDS.CUSTOM_BRIDGE,
      botId: ctx.bot.botId,
      channelId,
      ...(typeof body.channelName === 'string' ? { channelName: body.channelName } : {}),
      senderId,
      ...(typeof body.senderName === 'string' ? { senderName: body.senderName } : {}),
      ...(typeof body.messageId === 'string' ? { messageId: body.messageId } : {}),
      ...(typeof body.threadId === 'string' ? { threadId: body.threadId } : {}),
      ...(typeof body.replyToId === 'string' ? { replyToId: body.replyToId } : (typeof body.messageId === 'string' ? { replyToId: body.messageId } : {})),
      text: cmd.isCommand ? cmd.rest : text,
      ...(Array.isArray(body.attachments) ? { attachments: body.attachments } : {}),
      isCommand: cmd.isCommand,
      ...(cmd.command ? { command: cmd.command } : {}),
      ...(cmd.args ? { args: cmd.args } : {}),
      raw: body,
    };
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    return postBridge(ctx, {
      type: 'outbound',
      botId: msg.botId,
      channelId: msg.channelId,
      text: msg.text,
      ...(msg.markdown ? { markdown: msg.markdown } : {}),
      ...(msg.threadId ? { threadId: msg.threadId } : {}),
      ...(msg.replyToId ? { replyToId: msg.replyToId } : {}),
      ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
      ts: Date.now(),
    });
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    return postBridge(ctx, {
      type: 'approval_card',
      botId: card.botId,
      channelId: card.channelId,
      ...(card.threadId ? { threadId: card.threadId } : {}),
      ...(card.replyToId ? { replyToId: card.replyToId } : {}),
      token: card.token,
      question: card.question,
      options: card.options,
      recommendedIndex: card.recommendedIndex,
      sessionLabel: card.sessionLabel,
      projectName: card.projectName,
      expiresAt: card.expiresAt,
      text: formatChannelApprovalCardText(card),
      ts: Date.now(),
    });
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    const res = await postBridge(ctx, {
      type: 'test',
      botId: ctx.bot.botId,
      text: 'IM.codes custom_bridge test ping',
      ts: Date.now(),
    });
    return res.ok ? { ok: true, message: 'ok' } : { ok: false, message: res.error ?? 'delivery_failed' };
  },
};
