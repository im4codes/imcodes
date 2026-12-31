import { randomUUID } from 'node:crypto';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_TRANSPORTS,
  formatChannelApprovalCardText,
  formatChannelAttachmentLines,
  splitChannelMessage,
  type ChannelApprovalCard,
  type ChannelOutboundMessage,
} from '../../../../shared/channel-plugins.js';
import type {
  ChannelSendResult,
  ChannelTestResult,
  ServerChannelPlugin,
  ServerChannelPluginContext,
} from '../types.js';
import { isSafeHttpUrl, sanitizeChannelError } from '../security.js';
import { buildMatrixRelatesTo } from '../../../../shared/office-channel-helpers.js';

function normalizeBaseUrl(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/\/+$/, '');
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function simpleMarkdownToMatrixHtml(markdown: string): string {
  const escaped = escapeHtml(markdown);
  return escaped
    .replace(/```([\s\S]*?)```/g, '<pre><code>$1</code></pre>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br/>');
}

async function sendMatrixText(
  ctx: ServerChannelPluginContext,
  roomId: string,
  text: string,
  opts?: { markdown?: string; replyToId?: string; threadId?: string },
): Promise<ChannelSendResult> {
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const homeserverUrl = normalizeBaseUrl(ctx.bot.config.homeserverUrl);
  const accessToken = (ctx.bot.config.accessToken ?? '').trim();
  if (!homeserverUrl || !isSafeHttpUrl(homeserverUrl) || !accessToken) {
    return { ok: false, error: 'missing_matrix_credentials' };
  }
  const targetRoom = (roomId || ctx.bot.config.defaultRoomId || '').trim();
  if (!targetRoom) {
    return { ok: false, error: 'missing_matrix_room_id' };
  }
  try {
    let lastEventId: string | undefined;
    for (const chunk of splitChannelMessage(text, 16_000)) {
      const txnId = `imcodes_${Date.now()}_${randomUUID().slice(0, 8)}`;
      const content: Record<string, unknown> = {
        msgtype: 'm.text',
        body: chunk,
      };
      if (opts?.markdown || /[`*]/.test(chunk)) {
        content.format = 'org.matrix.custom.html';
        content.formatted_body = simpleMarkdownToMatrixHtml(chunk);
      }
      const relatesTo = buildMatrixRelatesTo({ threadId: opts?.threadId, replyToId: opts?.replyToId });
      if (relatesTo) {
        content['m.relates_to'] = relatesTo;
      }
      const res = await fetchImpl(
        `${homeserverUrl}/_matrix/client/v3/rooms/${encodeURIComponent(targetRoom)}/send/m.room.message/${encodeURIComponent(txnId)}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify(content),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) return { ok: false, error: `http_${res.status}` };
      const body = await res.json().catch(() => null) as { event_id?: string } | null;
      if (typeof body?.event_id === 'string') lastEventId = body.event_id;
    }
    return { ok: true, externalMessageId: lastEventId };
  } catch (err) {
    return { ok: false, error: sanitizeChannelError(err, [accessToken]) };
  }
}

export const matrixChannelPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.MATRIX,
    name: 'Matrix',
    category: CHANNEL_CATEGORIES.IM,
    transports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    defaultTransport: CHANNEL_TRANSPORTS.LONG_CONN,
    builtin: true,
    maxMessageLength: 16_000,
    supportsThreadedReplies: true,
    supportsMarkdown: true,
    supportsApprovalCards: false,
    supportsAttachments: true,
    docsHint: 'Compatible with Synapse, Dendrite, Conduit, and Element private deployments via /_matrix/client/v3/sync.',
    configFields: [
      {
        key: 'homeserverUrl',
        labelKey: 'channels.field_matrix_homeserver_url',
        labelFallback: 'Matrix Homeserver URL',
        type: CHANNEL_FIELD_TYPES.URL,
        required: true,
        placeholder: 'https://matrix.company.internal',
      },
      {
        key: 'accessToken',
        labelKey: 'channels.field_matrix_access_token',
        labelFallback: 'Access Token',
        type: CHANNEL_FIELD_TYPES.SECRET,
        required: true,
      },
      {
        key: 'userId',
        labelKey: 'channels.field_matrix_user_id',
        labelFallback: 'Bot User ID (optional, auto-detected via whoami)',
        type: CHANNEL_FIELD_TYPES.STRING,
        placeholder: '@imcodes:matrix.company.internal',
      },
      {
        key: 'defaultRoomId',
        labelKey: 'channels.field_matrix_default_room',
        labelFallback: 'Default Room ID (for outbound notifications)',
        type: CHANNEL_FIELD_TYPES.STRING,
        requiredForTransports: [CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
        placeholder: '!roomid:matrix.company.internal',
      },
    ],
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const linkLines = formatChannelAttachmentLines(msg.attachments, { serverUrl: ctx.serverUrl });
    const text = linkLines ? `${msg.text}\n\n${linkLines}` : msg.text;
    return sendMatrixText(ctx, msg.channelId, text, {
      markdown: msg.markdown,
      replyToId: msg.replyToId,
      threadId: msg.threadId,
    });
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    return sendMatrixText(ctx, card.channelId, formatChannelApprovalCardText(card), {
      replyToId: card.replyToId,
      threadId: card.threadId,
    });
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const homeserverUrl = normalizeBaseUrl(ctx.bot.config.homeserverUrl);
    const accessToken = (ctx.bot.config.accessToken ?? '').trim();
    if (!homeserverUrl || !isSafeHttpUrl(homeserverUrl) || !accessToken) {
      return { ok: false, message: 'missing_matrix_credentials' };
    }
    try {
      const res = await fetchImpl(`${homeserverUrl}/_matrix/client/v3/account/whoami`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, message: `http_${res.status}` };
      const body = await res.json().catch(() => ({})) as { user_id?: string };
      return { ok: true, message: 'ok', detail: { userId: body.user_id } };
    } catch (err) {
      return { ok: false, message: sanitizeChannelError(err, [accessToken]) };
    }
  },
};
