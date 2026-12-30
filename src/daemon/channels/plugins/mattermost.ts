import WebSocket from 'ws';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_RUNTIME_STATUSES,
  CHANNEL_WEBHOOK_SUBPATH,
  formatChannelApprovalCardText,
  formatChannelAttachmentLines,
  parseChannelCommand,
  splitChannelMessage,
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
import {
  resolveMattermostApprovalSecret,
  signMattermostApprovalContext,
} from '../../../../shared/office-channel-helpers.js';

function redactSecret(err: unknown, secret: string): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'mattermost_error');
  if (secret && secret.length >= 4 && msg.includes(secret)) {
    msg = msg.split(secret).join('[redacted]');
  }
  return msg.slice(0, 300);
}

function toMattermostWsUrl(serverUrl: string): string {
  const u = new URL(serverUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/api/v4/websocket`;
  return u.toString();
}

export const mattermostLongConnPlugin: DaemonChannelPlugin = {
  id: CHANNEL_BUILTIN_IDS.MATTERMOST,
  maxMessageLength: 16_000,
  supportsApprovalCards: true,

  async start(
    bot: DaemonChannelBotRecord,
    callbacks: DaemonChannelRuntimeCallbacks,
    deps?: DaemonChannelPluginDeps,
  ): Promise<DaemonChannelInstance> {
    const serverUrl = (bot.config.serverUrl ?? '').trim().replace(/\/+$/, '');
    const botToken = (bot.config.botToken ?? '').trim();
    if (!serverUrl || !botToken) {
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, 'Missing Mattermost serverUrl or botToken');
      throw new Error('missing_mattermost_credentials');
    }

    const fetchImpl = deps?.fetchImpl ?? fetch;
    let botUserId: string | null = (bot.config.botUserId ?? '').trim() || null;
    let stopped = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;
    let seq = 1;

    const resolveSelfUserId = async () => {
      if (botUserId) return;
      try {
        const res = await fetchImpl(`${serverUrl}/api/v4/users/me`, {
          headers: { Authorization: `Bearer ${botToken}` },
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return;
        const me = await res.json().catch(() => null) as { id?: string } | null;
        if (typeof me?.id === 'string' && me.id) botUserId = me.id;
      } catch { /* retry later */ }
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

    const uploadFile = async (channelId: string, name: string, bytes: Buffer, mimeType: string): Promise<string | null> => {
      const form = new FormData();
      form.append('channel_id', channelId);
      form.append('files', new Blob([new Uint8Array(bytes)], { type: mimeType }), name);
      const res = await fetchImpl(`${serverUrl}/api/v4/files`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${botToken}` },
        body: form,
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) return null;
      const body = await res.json().catch(() => null) as { file_infos?: Array<{ id?: string }> } | null;
      const id = body?.file_infos?.[0]?.id;
      return typeof id === 'string' && id ? id : null;
    };

    const connect = () => {
      if (stopped) return;
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.CONNECTING);
      let targetWsUrl: string;
      try {
        targetWsUrl = deps?.gatewayUrl ?? toMattermostWsUrl(serverUrl);
      } catch (err) {
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redactSecret(err, botToken));
        return;
      }

      try {
        ws = new WebSocket(targetWsUrl);
      } catch (err) {
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redactSecret(err, botToken));
        scheduleReconnect();
        return;
      }

      ws.on('open', () => {
        try {
          ws?.send(JSON.stringify({
            seq: seq++,
            action: 'authentication_challenge',
            data: { token: botToken },
          }));
        } catch { /* ignore */ }
      });

      ws.on('message', (raw) => {
        let packet: { event?: string; status?: string; seq_reply?: number; data?: Record<string, unknown> };
        try {
          packet = JSON.parse(String(raw)) as typeof packet;
        } catch {
          return;
        }

        if (packet.status === 'OK' && packet.seq_reply !== undefined) {
          backoffMs = 1000;
          void resolveSelfUserId();
          callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);
          return;
        }

        if (packet.event === 'hello') {
          backoffMs = 1000;
          void resolveSelfUserId();
          callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);
          return;
        }

        if (packet.event === 'posted' && typeof packet.data?.post === 'string') {
          let post: {
            id?: string;
            channel_id?: string;
            user_id?: string;
            root_id?: string;
            message?: string;
            file_ids?: string[];
            props?: Record<string, unknown>;
          };
          try {
            post = JSON.parse(packet.data.post) as typeof post;
          } catch {
            return;
          }
          const channelId = post.channel_id?.trim() ?? '';
          const senderId = post.user_id?.trim() ?? '';
          if (!channelId || !senderId) return;
          // Self-loop guard: ignore posts authored by this bot or marked from_bot.
          if (botUserId && senderId === botUserId) return;
          if (post.props?.from_bot === 'true' || post.props?.from_bot === true) return;

          const text = (post.message ?? '').trim();
          const attachments: ChannelAttachment[] = (post.file_ids ?? []).map((fid) => ({
            name: `file-${fid}`,
            url: `${serverUrl}/api/v4/files/${encodeURIComponent(fid)}`,
            authHeader: `Bearer ${botToken}`,
          }));
          if (!text && attachments.length === 0) return;

          const cmd = parseChannelCommand(text);
          const rootId = post.root_id && post.root_id.length > 0 ? post.root_id : post.id;
          void callbacks.onInbound({
            pluginId: CHANNEL_BUILTIN_IDS.MATTERMOST,
            botId: bot.botId,
            channelId,
            channelName: typeof packet.data.channel_name === 'string' ? packet.data.channel_name : undefined,
            senderId,
            senderName: typeof packet.data.sender_name === 'string' ? packet.data.sender_name : undefined,
            messageId: post.id ? `mm:${post.id}` : undefined,
            replyToId: post.id,
            threadId: rootId,
            text,
            attachments: attachments.length > 0 ? attachments : undefined,
            isCommand: cmd.isCommand,
            command: cmd.command,
            args: cmd.args,
          }).catch(() => {});
        }
      });

      ws.on('error', (err) => {
        if (!stopped) callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redactSecret(err, botToken));
      });

      ws.on('close', () => {
        ws = null;
        if (!stopped) scheduleReconnect();
      });
    };

    await resolveSelfUserId();
    connect();

    const sendOutbound = async (msg: ChannelOutboundMessage): Promise<DaemonChannelSendResult> => {
      const prepared = prepareChannelAttachments(msg.attachments);
      if (prepared.unreadable.length > 0) {
        return { ok: false, error: `unreadable_attachments:${prepared.unreadable.join(',')}` };
      }
      const fileIds: string[] = [];
      for (const up of prepared.uploads) {
        const fid = await uploadFile(msg.channelId, up.name, up.bytes, up.mimeType).catch(() => null);
        if (fid) fileIds.push(fid);
      }
      const linkLines = formatChannelAttachmentLines(prepared.links, { serverUrl: deps?.serverUrl });
      const fullText = linkLines ? `${msg.text}\n\n${linkLines}` : msg.text;
      try {
        let lastId: string | undefined;
        const chunks = splitChannelMessage(fullText, 15_500);
        for (let i = 0; i < chunks.length; i += 1) {
          const res = await fetchImpl(`${serverUrl}/api/v4/posts`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${botToken}`,
            },
            body: JSON.stringify({
              channel_id: msg.channelId,
              message: chunks[i],
              ...(msg.threadId || msg.replyToId ? { root_id: msg.threadId ?? msg.replyToId } : {}),
              ...(i === chunks.length - 1 && fileIds.length > 0 ? { file_ids: fileIds } : {}),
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
        return { ok: false, error: redactSecret(err, botToken) };
      }
    };

    const sendApprovalCard = async (card: ChannelApprovalCard): Promise<DaemonChannelSendResult> => {
      const actionUrl = deps?.serverUrl
        ? `${deps.serverUrl.replace(/\/+$/, '')}/webhook${CHANNEL_WEBHOOK_SUBPATH}/${CHANNEL_BUILTIN_IDS.MATTERMOST}/${encodeURIComponent(bot.botId)}`
        : undefined;
      const signingSecret = resolveMattermostApprovalSecret(bot.config);
      const actions = await Promise.all(card.options.slice(0, 8).map(async (opt, idx) => {
        const context: Record<string, unknown> = { imcodesApprovalToken: card.token, optionIndex: idx };
        if (signingSecret) {
          context.imcodesApprovalSig = await signMattermostApprovalContext({
            secret: signingSecret,
            botId: bot.botId,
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
            ...(actionUrl ? { url: actionUrl } : {}),
            context,
          },
        };
      }));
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
            props: {
              attachments: [{
                fallback: formatChannelApprovalCardText(card),
                title: ['IM.codes 审批确认', card.projectName, card.sessionLabel].filter(Boolean).join(' · '),
                text: card.question,
                actions,
              }],
            },
          }),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return { ok: false, error: `http_${res.status}` };
        const data = await res.json().catch(() => null) as { id?: string } | null;
        return { ok: true, externalMessageId: typeof data?.id === 'string' ? data.id : undefined };
      } catch (err) {
        return { ok: false, error: redactSecret(err, botToken) };
      }
    };

    return {
      sendOutbound,
      sendApprovalCard,
      async testConnection() {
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
          return { ok: false, message: redactSecret(err, botToken) };
        }
      },
      async stop() {
        stopped = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        try { ws?.close(); } catch { /* ignore */ }
        ws = null;
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.STOPPED);
      },
    };
  },
};
