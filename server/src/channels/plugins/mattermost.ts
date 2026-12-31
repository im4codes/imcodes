import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_SIGNATURE_HEADER,
  CHANNEL_TRANSPORTS,
  CHANNEL_WEBHOOK_SUBPATH,
  formatChannelApprovalCardText,
  formatChannelAttachmentLines,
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
import {
  isSafeHttpUrl,
  sanitizeChannelError,
  timingSafeStringEqual,
  verifyHmacSha256Header,
} from '../security.js';
import {
  resolveMattermostApprovalSecret,
  signMattermostApprovalContext,
  verifyMattermostApprovalContext,
} from '../../../../shared/office-channel-helpers.js';

function normalizeBaseUrl(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/\/+$/, '');
}

function parseMattermostPayload(req: Request, rawBody: string): Record<string, unknown> | null {
  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  if (ct.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(rawBody);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
  }
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function buildMattermostApprovalAttachment(
  card: ChannelApprovalCard,
  opts?: { actionUrl?: string; signingSecret?: string; botId?: string },
): Promise<Record<string, unknown>> {
  const actions = await Promise.all(card.options.slice(0, 8).map(async (opt, idx) => {
    const context: Record<string, unknown> = {
      imcodesApprovalToken: card.token,
      optionIndex: idx,
    };
    if (opts?.signingSecret && opts.botId) {
      context.imcodesApprovalSig = await signMattermostApprovalContext({
        secret: opts.signingSecret,
        botId: opts.botId,
        channelId: card.channelId,
        token: card.token,
        optionIndex: idx,
      });
    }
    return {
      id: `opt_${idx}`,
      name: `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`.slice(0, 64),
      type: 'button',
      style: card.recommendedIndex === idx ? 'good' : 'default',
      integration: {
        ...(opts?.actionUrl ? { url: opts.actionUrl } : {}),
        context,
      },
    };
  }));
  return {
    fallback: formatChannelApprovalCardText(card),
    title: ['IM.codes 审批确认', card.projectName, card.sessionLabel].filter(Boolean).join(' · '),
    text: card.question,
    actions,
  };
}

export const mattermostChannelPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.MATTERMOST,
    name: 'Mattermost',
    category: CHANNEL_CATEGORIES.IM,
    transports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK, CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    defaultTransport: CHANNEL_TRANSPORTS.LONG_CONN,
    builtin: true,
    maxMessageLength: 16_000,
    supportsThreadedReplies: true,
    supportsMarkdown: true,
    supportsApprovalCards: true,
    supportsAttachments: true,
    docsHint: 'Connect via Bot Token WebSocket (zero public URL required), Outgoing Webhook, or Incoming Webhook.',
    configFields: [
      {
        key: 'serverUrl',
        labelKey: 'channels.field_mattermost_server_url',
        labelFallback: 'Mattermost Server URL',
        type: CHANNEL_FIELD_TYPES.URL,
        requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK],
        placeholder: 'https://chat.company.internal',
      },
      {
        key: 'botToken',
        labelKey: 'channels.field_mattermost_bot_token',
        labelFallback: 'Bot Personal Access Token',
        type: CHANNEL_FIELD_TYPES.SECRET,
        requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK],
      },
      {
        key: 'botUserId',
        labelKey: 'channels.field_mattermost_bot_user_id',
        labelFallback: 'Bot User ID (optional, auto-detected in long_conn)',
        type: CHANNEL_FIELD_TYPES.STRING,
      },
      {
        key: 'webhookSecret',
        labelKey: 'channels.field_mattermost_webhook_token',
        labelFallback: 'Outgoing Webhook Token / Secret',
        type: CHANNEL_FIELD_TYPES.SECRET,
        requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
      },
      {
        key: 'incomingWebhookUrl',
        labelKey: 'channels.field_mattermost_incoming_webhook',
        labelFallback: 'Incoming Webhook URL',
        type: CHANNEL_FIELD_TYPES.URL,
        requiredForTransports: [CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
        placeholder: 'https://chat.company.internal/hooks/...',
      },
    ],
  },

  async verifyInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean> {
    const payload = parseMattermostPayload(req, rawBody);
    const context = payload?.context as Record<string, unknown> | undefined;
    const isApprovalCallback = Boolean(
      context
      && typeof context === 'object'
      && typeof context.imcodesApprovalToken === 'string'
      && context.imcodesApprovalToken.trim(),
    );
    if (isApprovalCallback && context) {
      const approvalSecret = resolveMattermostApprovalSecret(ctx.bot.config);
      const token = String(context.imcodesApprovalToken).trim();
      const rawIdx = context.optionIndex;
      const optionIndex = typeof rawIdx === 'number' && Number.isInteger(rawIdx) && rawIdx >= 0
        ? rawIdx
        : typeof rawIdx === 'string' && /^\d+$/.test(rawIdx)
          ? Number(rawIdx)
          : -1;
      const signature = typeof context.imcodesApprovalSig === 'string' ? context.imcodesApprovalSig : '';
      const channelId = typeof payload?.channel_id === 'string' ? payload.channel_id.trim() : '';
      if (!approvalSecret || optionIndex < 0 || !channelId || !signature) return false;
      return verifyMattermostApprovalContext({
        secret: approvalSecret,
        botId: ctx.bot.botId,
        channelId,
        token,
        optionIndex,
        signature,
      });
    }

    const secret = (ctx.bot.config.webhookSecret ?? '').trim();
    if (!secret) return false;
    const bodyToken = typeof payload?.token === 'string' ? payload.token.trim() : '';
    if (bodyToken && timingSafeStringEqual(bodyToken, secret)) return true;
    const authHeader = req.headers.get('authorization') ?? '';
    const bearer = authHeader.match(/^Bearer\s+(.+)$/i);
    if (bearer && timingSafeStringEqual(bearer[1]!.trim(), secret)) return true;
    return verifyHmacSha256Header(req.headers.get(CHANNEL_SIGNATURE_HEADER), secret, rawBody);
  },

  async normalizeApprovalAction(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelApprovalAction | null> {
    const payload = parseMattermostPayload(req, rawBody);
    const context = payload?.context as Record<string, unknown> | undefined;
    if (!context || typeof context !== 'object') return null;
    const token = typeof context.imcodesApprovalToken === 'string' ? context.imcodesApprovalToken.trim() : '';
    const rawIdx = context.optionIndex;
    const optionIndex = typeof rawIdx === 'number' && Number.isInteger(rawIdx) && rawIdx >= 0
      ? rawIdx
      : typeof rawIdx === 'string' && /^\d+$/.test(rawIdx)
        ? Number(rawIdx)
        : undefined;
    if (!token || optionIndex === undefined) return null;
    const channelId = typeof payload?.channel_id === 'string' ? payload.channel_id : '';
    const senderId = typeof payload?.user_id === 'string' ? payload.user_id : '';
    if (!channelId || !senderId) return null;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.MATTERMOST,
      botId: ctx.bot.botId,
      channelId,
      senderId,
      senderName: typeof payload?.user_name === 'string' ? payload.user_name : undefined,
      messageId: typeof payload?.post_id === 'string' ? payload.post_id : undefined,
      token,
      optionIndex,
      raw: payload,
    };
  },

  async normalizeInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null> {
    const payload = parseMattermostPayload(req, rawBody);
    if (!payload) return null;
    const channelId = typeof payload.channel_id === 'string' ? payload.channel_id.trim() : '';
    const senderId = typeof payload.user_id === 'string' ? payload.user_id.trim() : '';
    const botUserId = (ctx.bot.config.botUserId ?? '').trim();
    if (!channelId || !senderId) return null;
    if (botUserId && senderId === botUserId) return null;
    if (typeof payload.bot_id === 'string' && payload.bot_id) return null;
    const rawText = typeof payload.text === 'string' ? payload.text : '';
    const text = rawText.trim();
    if (!text) return null;
    const postId = typeof payload.post_id === 'string' ? payload.post_id : undefined;
    const rootId = typeof payload.root_id === 'string' && payload.root_id ? payload.root_id : postId;
    const cmd = parseChannelCommand(text);
    return {
      pluginId: CHANNEL_BUILTIN_IDS.MATTERMOST,
      botId: ctx.bot.botId,
      channelId,
      channelName: typeof payload.channel_name === 'string' ? payload.channel_name : undefined,
      senderId,
      senderName: typeof payload.user_name === 'string' ? payload.user_name : undefined,
      messageId: postId ? `mm:${postId}` : undefined,
      replyToId: postId,
      threadId: rootId,
      text,
      isCommand: cmd.isCommand,
      command: cmd.command,
      args: cmd.args,
      raw: payload,
    };
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const linkLines = formatChannelAttachmentLines(msg.attachments, { serverUrl: ctx.serverUrl });
    const fullText = linkLines ? `${msg.text}\n\n${linkLines}` : msg.text;
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    const serverUrl = normalizeBaseUrl(ctx.bot.config.serverUrl);
    const incomingUrl = (ctx.bot.config.incomingWebhookUrl ?? '').trim();

    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      if (!incomingUrl || !isSafeHttpUrl(incomingUrl)) {
        return { ok: false, error: 'invalid_incoming_webhook_url' };
      }
      try {
        for (const chunk of splitChannelMessage(fullText, 15_500)) {
          const res = await fetchImpl(incomingUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: chunk,
              ...(msg.channelId && msg.channelId !== 'default' ? { channel: msg.channelId } : {}),
            }),
            redirect: 'manual',
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) return { ok: false, error: `http_${res.status}` };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: sanitizeChannelError(err, [botToken]) };
      }
    }

    if (!serverUrl || !isSafeHttpUrl(serverUrl) || !botToken) {
      return { ok: false, error: 'missing_mattermost_credentials' };
    }
    try {
      let lastId: string | undefined;
      for (const chunk of splitChannelMessage(fullText, 15_500)) {
        const res = await fetchImpl(`${serverUrl}/api/v4/posts`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${botToken}`,
          },
          body: JSON.stringify({
            channel_id: msg.channelId,
            message: chunk,
            ...(msg.threadId || msg.replyToId ? { root_id: msg.threadId ?? msg.replyToId } : {}),
          }),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return { ok: false, error: `http_${res.status}` };
        const data = await res.json().catch(() => null) as { id?: string } | null;
        if (typeof data?.id === 'string') lastId = data.id;
      }
      return { ok: true, externalMessageId: lastId };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, [botToken]) };
    }
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    const serverUrl = normalizeBaseUrl(ctx.bot.config.serverUrl);
    const incomingUrl = (ctx.bot.config.incomingWebhookUrl ?? '').trim();
    const actionUrl = ctx.serverUrl
      ? `${ctx.serverUrl.replace(/\/+$/, '')}/webhook${CHANNEL_WEBHOOK_SUBPATH}/${CHANNEL_BUILTIN_IDS.MATTERMOST}/${encodeURIComponent(ctx.bot.botId)}`
      : undefined;
    const signingSecret = resolveMattermostApprovalSecret(ctx.bot.config);
    const attachment = await buildMattermostApprovalAttachment(card, {
      actionUrl,
      signingSecret: signingSecret || undefined,
      botId: ctx.bot.botId,
    });

    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      if (!incomingUrl || !isSafeHttpUrl(incomingUrl)) return { ok: false, error: 'invalid_incoming_webhook_url' };
      try {
        const res = await fetchImpl(incomingUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: formatChannelApprovalCardText(card), attachments: [attachment] }),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        return res.ok ? { ok: true } : { ok: false, error: `http_${res.status}` };
      } catch (err) {
        return { ok: false, error: sanitizeChannelError(err, [botToken]) };
      }
    }

    if (!serverUrl || !isSafeHttpUrl(serverUrl) || !botToken) {
      return { ok: false, error: 'missing_mattermost_credentials' };
    }
    try {
      const res = await fetchImpl(`${serverUrl}/api/v4/posts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${botToken}`,
        },
        body: JSON.stringify({
          channel_id: card.channelId,
          message: formatChannelApprovalCardText(card),
          ...(card.threadId || card.replyToId ? { root_id: card.threadId ?? card.replyToId } : {}),
          props: { attachments: [attachment] },
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, error: `http_${res.status}` };
      const data = await res.json().catch(() => null) as { id?: string } | null;
      return { ok: true, externalMessageId: typeof data?.id === 'string' ? data.id : undefined };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, [botToken]) };
    }
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    const fetchImpl = ctx.fetchImpl ?? fetch;
    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      const res = await this.sendOutbound({
        pluginId: CHANNEL_BUILTIN_IDS.MATTERMOST,
        botId: ctx.bot.botId,
        channelId: 'default',
        text: 'IM.codes Mattermost webhook test ping',
      }, ctx);
      return res.ok ? { ok: true, message: 'ok' } : { ok: false, message: res.error ?? 'delivery_failed' };
    }
    const serverUrl = normalizeBaseUrl(ctx.bot.config.serverUrl);
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    if (!serverUrl || !isSafeHttpUrl(serverUrl) || !botToken) {
      return { ok: false, message: 'missing_mattermost_credentials' };
    }
    try {
      const res = await fetchImpl(`${serverUrl}/api/v4/users/me`, {
        headers: { Authorization: `Bearer ${botToken}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, message: `http_${res.status}` };
      const me = await res.json().catch(() => ({})) as { id?: string; username?: string };
      return { ok: true, message: 'ok', detail: { userId: me.id, username: me.username } };
    } catch (err) {
      return { ok: false, message: sanitizeChannelError(err, [botToken]) };
    }
  },
};
