import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_SIGNATURE_HEADER,
  CHANNEL_TRANSPORTS,
  formatChannelApprovalCardText,
  type ChannelApprovalCard,
  type ChannelOutboundMessage,
} from '../../../../shared/channel-plugins.js';
import type { ChannelSendResult, ChannelTestResult, ServerChannelPlugin, ServerChannelPluginContext } from '../types.js';
import { formatHmacSha256Header, isSafeHttpUrl, sanitizeChannelError } from '../security.js';

function parseCustomHeaders(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') continue;
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'content-length' || lower === 'content-type') continue;
      out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

async function postJsonWebhook(
  ctx: ServerChannelPluginContext,
  payload: Record<string, unknown>,
): Promise<ChannelSendResult> {
  const url = (ctx.bot.config.webhookUrl ?? '').trim();
  if (!url || !isSafeHttpUrl(url)) {
    return { ok: false, error: 'invalid_webhook_url' };
  }
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    ...parseCustomHeaders(ctx.bot.config.headersJson),
    'Content-Type': 'application/json',
  };
  const secret = (ctx.bot.config.signingSecret ?? '').trim();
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
    if (!res.ok) {
      return { ok: false, error: `http_${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: sanitizeChannelError(err, [secret]) };
  }
}

export const genericWebhookPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.GENERIC_WEBHOOK,
    name: 'Generic Webhook',
    category: CHANNEL_CATEGORIES.NOTIFY,
    transports: [CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    defaultTransport: CHANNEL_TRANSPORTS.OUTBOUND_ONLY,
    builtin: true,
    maxMessageLength: 8_000,
    supportsThreadedReplies: false,
    supportsMarkdown: true,
    supportsApprovalCards: false,
    supportsAttachments: true,
    configFields: [
      {
        key: 'webhookUrl',
        labelKey: 'channels.field_webhook_url',
        labelFallback: 'Webhook URL',
        type: CHANNEL_FIELD_TYPES.URL,
        required: true,
        placeholder: 'https://example.com/hook',
      },
      {
        key: 'signingSecret',
        labelKey: 'channels.field_signing_secret',
        labelFallback: 'HMAC Signing Secret (optional)',
        type: CHANNEL_FIELD_TYPES.SECRET,
      },
      {
        key: 'format',
        labelKey: 'channels.field_payload_format',
        labelFallback: 'Payload Format',
        type: CHANNEL_FIELD_TYPES.SELECT,
        defaultValue: 'json',
        options: [
          { value: 'json', labelKey: 'channels.format_json', labelFallback: 'JSON' },
          { value: 'markdown', labelKey: 'channels.format_markdown', labelFallback: 'Markdown' },
        ],
      },
      {
        key: 'headersJson',
        labelKey: 'channels.field_custom_headers',
        labelFallback: 'Custom Headers (JSON, optional)',
        type: CHANNEL_FIELD_TYPES.STRING,
        placeholder: '{"X-Api-Key":"..."}',
      },
    ],
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const isMarkdown = ctx.bot.config.format === 'markdown' || Boolean(msg.markdown);
    return postJsonWebhook(ctx, {
      event: 'channel.outbound',
      botId: msg.botId,
      channelId: msg.channelId,
      text: msg.text,
      ...(isMarkdown ? { markdown: msg.markdown ?? msg.text } : {}),
      ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
      ts: Date.now(),
    });
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const text = formatChannelApprovalCardText(card);
    return postJsonWebhook(ctx, {
      event: 'channel.ask_card',
      botId: card.botId,
      channelId: card.channelId,
      text,
      card: {
        token: card.token,
        question: card.question,
        options: card.options,
        recommendedIndex: card.recommendedIndex,
        sessionLabel: card.sessionLabel,
        projectName: card.projectName,
        expiresAt: card.expiresAt,
      },
      ts: Date.now(),
    });
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    const res = await postJsonWebhook(ctx, {
      event: 'channel.test',
      botId: ctx.bot.botId,
      text: 'IM.codes channel webhook test ping',
      ts: Date.now(),
    });
    return res.ok ? { ok: true, message: 'ok' } : { ok: false, message: res.error ?? 'delivery_failed' };
  },
};
