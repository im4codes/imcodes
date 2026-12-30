import WebSocket from 'ws';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_RUNTIME_STATUSES,
  formatChannelApprovalCardText,
  formatChannelAttachmentLines,
  parseChannelCommand,
  splitChannelMessage,
  type ChannelApprovalAction,
  type ChannelApprovalCard,
  type ChannelAttachment,
  type ChannelOutboundMessage,
  type DaemonChannelBotRecord,
} from '../../../../shared/channel-plugins.js';
import type {
  DaemonChannelInstance,
  DaemonChannelPlugin,
  DaemonChannelPluginDeps,
  DaemonChannelRuntimeCallbacks,
  DaemonChannelSendResult,
} from '../types.js';
import { prepareChannelAttachments } from '../upload-helper.js';

const DISCORD_API = 'https://discord.com/api/v10';
const DISCORD_GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json';
const APPROVAL_PREFIX = 'imca:';
// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15)
const DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

function redactBotToken(err: unknown, token: string): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'discord_error');
  if (token && msg.includes(token)) msg = msg.split(token).join('[redacted]');
  return msg.slice(0, 300);
}

export const discordLongConnPlugin: DaemonChannelPlugin = {
  id: CHANNEL_BUILTIN_IDS.DISCORD,
  maxMessageLength: 1950,
  supportsApprovalCards: true,

  async start(
    bot: DaemonChannelBotRecord,
    callbacks: DaemonChannelRuntimeCallbacks,
    deps?: DaemonChannelPluginDeps,
  ): Promise<DaemonChannelInstance> {
    const token = (bot.config.botToken ?? bot.config.bot_token ?? '').trim();
    if (!token) {
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, 'Missing Discord botToken');
      throw new Error('missing_discord_bot_token');
    }
    const fetchImpl = deps?.fetchImpl ?? fetch;
    let stopped = false;
    let ws: WebSocket | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let lastSeq: number | null = null;
    let backoffMs = 1000;
    let botUserId: string | null = null;

    const clearTimers = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (stopped || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!stopped) connect();
      }, backoffMs);
      reconnectTimer.unref?.();
      backoffMs = Math.min(30_000, backoffMs * 2);
    };

    const sendInteractionAck = async (interactionId: string, interactionToken: string, text: string) => {
      await fetchImpl(`${DISCORD_API}/interactions/${interactionId}/${interactionToken}/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 4,
          data: { content: text.slice(0, 1900), flags: 64 },
        }),
      }).catch(() => {});
    };

    const connect = () => {
      if (stopped) return;
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.CONNECTING);
      try {
        ws = new WebSocket(deps?.gatewayUrl ?? DISCORD_GATEWAY);
      } catch (err) {
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redactBotToken(err, token));
        scheduleReconnect();
        return;
      }

      ws.on('message', (raw) => {
        let packet: { op?: number; t?: string | null; s?: number | null; d?: unknown };
        try {
          packet = JSON.parse(String(raw)) as typeof packet;
        } catch {
          return;
        }
        if (typeof packet.s === 'number') lastSeq = packet.s;

        if (packet.op === 10) {
          // HELLO
          const interval = Number((packet.d as { heartbeat_interval?: number } | undefined)?.heartbeat_interval) || 41_250;
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          heartbeatTimer = setInterval(() => {
            try { ws?.send(JSON.stringify({ op: 1, d: lastSeq })); } catch { /* ignore */ }
          }, interval);
          heartbeatTimer.unref?.();
          try {
            ws?.send(JSON.stringify({
              op: 2,
              d: {
                token,
                intents: DISCORD_INTENTS,
                properties: { os: process.platform, browser: 'imcodes', device: 'imcodes' },
              },
            }));
          } catch { /* ignore */ }
          return;
        }

        if (packet.op === 0 && packet.t === 'READY') {
          const d = packet.d as { user?: { id?: string } } | undefined;
          botUserId = typeof d?.user?.id === 'string' ? d.user.id : null;
          backoffMs = 1000;
          callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);
          return;
        }

        if (packet.op === 0 && packet.t === 'MESSAGE_CREATE') {
          const d = packet.d as Record<string, unknown> | undefined;
          if (!d) return;
          const author = d.author as Record<string, unknown> | undefined;
          if (!author || author.bot === true) return;
          if (botUserId && author.id === botUserId) return;
          const channelId = typeof d.channel_id === 'string' ? d.channel_id : '';
          const senderId = typeof author.id === 'string' ? author.id : '';
          const rawText = typeof d.content === 'string' ? d.content : '';
          const rawAtts = Array.isArray(d.attachments) ? d.attachments as Array<Record<string, unknown>> : [];
          const attachments: ChannelAttachment[] = rawAtts
            .filter((a) => typeof a.url === 'string')
            .map((a) => ({
              name: typeof a.filename === 'string' ? a.filename : 'file',
              url: a.url as string,
              mimeType: typeof a.content_type === 'string' ? a.content_type : undefined,
              sizeBytes: typeof a.size === 'number' ? a.size : undefined,
            }));
          if (!channelId || !senderId || (!rawText.trim() && attachments.length === 0)) return;
          const cmd = parseChannelCommand(rawText);
            const messageId = typeof d.id === 'string' ? `dc:${d.id}` : undefined;
            const replyToId = typeof d.id === 'string' && /^\d{15,25}$/.test(d.id) ? d.id : undefined;
          void callbacks.onInbound({
            pluginId: CHANNEL_BUILTIN_IDS.DISCORD,
            botId: bot.botId,
            channelId,
            senderId,
            senderName: typeof author.username === 'string' ? author.username : undefined,
            messageId,
            replyToId,
            threadId: typeof d.thread_id === 'string' ? d.thread_id : undefined,
            text: rawText,
            attachments: attachments.length > 0 ? attachments : undefined,
            isCommand: cmd.isCommand,
            command: cmd.command,
            args: cmd.args,
          }).catch(() => {});
          return;
        }

        if (packet.op === 0 && packet.t === 'INTERACTION_CREATE') {
          const d = packet.d as Record<string, unknown> | undefined;
          if (!d || d.type !== 3) return;
          const data = d.data as Record<string, unknown> | undefined;
          const customId = typeof data?.custom_id === 'string' ? data.custom_id : '';
          if (!customId.startsWith(APPROVAL_PREFIX)) return;
          const parts = customId.slice(APPROVAL_PREFIX.length).split(':');
          const approvalToken = parts[0] ?? '';
          const optionIndex = parts[1] !== undefined ? Number(parts[1]) : undefined;
          const member = d.member as { user?: Record<string, unknown> } | undefined;
          const user = member?.user ?? (d.user as Record<string, unknown> | undefined);
          const channelId = typeof d.channel_id === 'string' ? d.channel_id : '';
          const senderId = typeof user?.id === 'string' ? user.id : '';
          const interactionId = typeof d.id === 'string' ? d.id : '';
          const interactionToken = typeof d.token === 'string' ? d.token : '';
          if (!approvalToken || !channelId || !senderId) return;
          const action: ChannelApprovalAction = {
            pluginId: CHANNEL_BUILTIN_IDS.DISCORD,
            botId: bot.botId,
            channelId,
            senderId,
            senderName: typeof user?.username === 'string' ? user.username : undefined,
            messageId: interactionId,
            token: approvalToken,
            optionIndex: Number.isInteger(optionIndex) ? optionIndex : undefined,
          };
          void callbacks.onApprovalAction(action)
            .then(() => {
              if (interactionId && interactionToken) {
                return sendInteractionAck(interactionId, interactionToken, '已收到确认');
              }
              return undefined;
            })
            .catch(() => {});
        }
      });

      ws.on('error', (err) => {
        if (!stopped) callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redactBotToken(err, token));
      });

      ws.on('close', () => {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        ws = null;
        if (!stopped) scheduleReconnect();
      });
    };

    connect();

    const postMessage = async (channelId: string, body: Record<string, unknown>): Promise<DaemonChannelSendResult> => {
      try {
        const res = await fetchImpl(`${DISCORD_API}/channels/${channelId}/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bot ${token}`,
          },
          body: JSON.stringify(body),
        });
        const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
        if (!res.ok) return { ok: false, error: redactBotToken(json.message ?? `http_${res.status}`, token) };
        return { ok: true, externalMessageId: json.id };
      } catch (err) {
        return { ok: false, error: redactBotToken(err, token) };
      }
    };

    return {
      async sendOutbound(msg: ChannelOutboundMessage): Promise<DaemonChannelSendResult> {
        const prepared = prepareChannelAttachments(msg.attachments);
        const attachmentLines = formatChannelAttachmentLines(prepared.links, { serverUrl: deps?.serverUrl });
        const fullText = attachmentLines ? `${msg.text || ''}\n\n${attachmentLines}`.trim() : (msg.text || '').trim();
        if (!fullText && prepared.uploads.length === 0) {
          return {
            ok: false,
            error: prepared.unreadable.length > 0 ? 'attachment_unavailable' : 'empty_outbound_message',
          };
        }
        const targetChannel = msg.threadId && /^\d{15,25}$/.test(msg.threadId) ? msg.threadId : msg.channelId;
        const validReplyTo = msg.replyToId && /^\d{15,25}$/.test(msg.replyToId) ? msg.replyToId : undefined;
        if (prepared.uploads.length > 0) {
          const chunks = fullText ? splitChannelMessage(fullText, 1950) : [];
          const form = new FormData();
          form.append('payload_json', JSON.stringify({
            ...(chunks[0] ? { content: chunks[0] } : {}),
            ...(validReplyTo ? { message_reference: { message_id: validReplyTo } } : {}),
            attachments: prepared.uploads.map((f, i) => ({ id: i, filename: f.name })),
          }));
          prepared.uploads.forEach((f, i) => {
            form.append(`files[${i}]`, new Blob([new Uint8Array(f.bytes)], { type: f.mimeType }), f.name);
          });
          let lastId: string | undefined;
          try {
            const res = await fetchImpl(`${DISCORD_API}/channels/${targetChannel}/messages`, {
              method: 'POST',
              headers: { Authorization: `Bot ${token}` },
              body: form,
              signal: AbortSignal.timeout(20_000),
            });
            const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
            if (!res.ok) return { ok: false, error: redactBotToken(json.message ?? `http_${res.status}`, token) };
            lastId = json.id;
          } catch (err) {
            return { ok: false, error: redactBotToken(err, token) };
          }
          for (const chunk of chunks.slice(1)) {
            const res = await postMessage(targetChannel, {
              content: chunk,
              ...(validReplyTo ? { message_reference: { message_id: validReplyTo } } : {}),
            });
            if (!res.ok) return res;
            lastId = res.externalMessageId;
          }
          return { ok: true, externalMessageId: lastId };
        }
        const chunks = splitChannelMessage(fullText, 1950);
        let lastId: string | undefined;
        for (const chunk of chunks) {
          const res = await postMessage(targetChannel, {
            content: chunk,
            ...(validReplyTo ? { message_reference: { message_id: validReplyTo } } : {}),
          });
          if (!res.ok) return res;
          lastId = res.externalMessageId;
        }
        return { ok: true, externalMessageId: lastId };
      },

      async sendApprovalCard(card: ChannelApprovalCard): Promise<DaemonChannelSendResult> {
        const text = formatChannelApprovalCardText(card);
        const components = card.options.length > 0
          ? [{
              type: 1,
              components: card.options.slice(0, 5).map((opt, idx) => ({
                type: 2,
                style: card.recommendedIndex === idx ? 1 : 2,
                label: opt.slice(0, 80),
                custom_id: `${APPROVAL_PREFIX}${card.token}:${idx}`.slice(0, 100),
              })),
            }]
          : [];
        return postMessage(card.channelId, {
          content: text.slice(0, 1950),
          ...(components.length > 0 ? { components } : {}),
        });
      },

      async testConnection() {
        try {
          const res = await fetchImpl(`${DISCORD_API}/users/@me`, {
            headers: { Authorization: `Bot ${token}` },
          });
          if (!res.ok) return { ok: false, message: `discord_http_${res.status}` };
          const data = (await res.json().catch(() => ({}))) as { username?: string };
          return { ok: true, message: data.username ? `@${data.username}` : 'ok' };
        } catch (err) {
          return { ok: false, message: redactBotToken(err, token) };
        }
      },

      async stop(): Promise<void> {
        stopped = true;
        clearTimers();
        try { ws?.close(1000, 'shutdown'); } catch { /* ignore */ }
        ws = null;
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.STOPPED);
      },
    };
  },
};
