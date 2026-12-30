import { randomUUID } from 'node:crypto';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_RUNTIME_STATUSES,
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
import { buildMatrixRelatesTo } from '../../../../shared/office-channel-helpers.js';

function redactToken(err: unknown, token: string): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'matrix_error');
  if (token && token.length >= 4 && msg.includes(token)) {
    msg = msg.split(token).join('[redacted]');
  }
  return msg.slice(0, 300);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function markdownToMatrixHtml(markdown: string): string {
  return escapeHtml(markdown)
    .replace(/```([\s\S]*?)```/g, '<pre><code>$1</code></pre>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br/>');
}

function mxcToDownloadUrl(homeserverUrl: string, mxcUrl: string | undefined): string | null {
  if (!mxcUrl || !mxcUrl.startsWith('mxc://')) return null;
  const rest = mxcUrl.slice('mxc://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  const serverName = rest.slice(0, slash);
  const mediaId = rest.slice(slash + 1);
  return `${homeserverUrl}/_matrix/media/v3/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`;
}

interface MatrixSyncEvent {
  type?: string;
  event_id?: string;
  sender?: string;
  content?: {
    msgtype?: string;
    body?: string;
    url?: string;
    info?: { mimetype?: string; size?: number };
    'm.relates_to'?: { 'm.in_reply_to'?: { event_id?: string }; rel_type?: string; event_id?: string };
  };
}

interface MatrixSyncResponse {
  next_batch?: string;
  rooms?: {
    join?: Record<string, { timeline?: { events?: MatrixSyncEvent[] } }>;
  };
}

export const matrixLongConnPlugin: DaemonChannelPlugin = {
  id: CHANNEL_BUILTIN_IDS.MATRIX,
  maxMessageLength: 16_000,
  supportsApprovalCards: false,

  async start(
    bot: DaemonChannelBotRecord,
    callbacks: DaemonChannelRuntimeCallbacks,
    deps?: DaemonChannelPluginDeps,
  ): Promise<DaemonChannelInstance> {
    const homeserverUrl = (bot.config.homeserverUrl ?? '').trim().replace(/\/+$/, '');
    const accessToken = (bot.config.accessToken ?? '').trim();
    if (!homeserverUrl || !accessToken) {
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, 'Missing Matrix homeserverUrl or accessToken');
      throw new Error('missing_matrix_credentials');
    }

    const fetchImpl = deps?.fetchImpl ?? fetch;
    let selfUserId: string | null = (bot.config.userId ?? '').trim() || null;
    let sinceToken: string | null = null;
    let stopped = false;
    let abortCtrl: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;

    const authHeaders = () => ({ Authorization: `Bearer ${accessToken}` });

    const resolveWhoami = async () => {
      if (selfUserId) return;
      try {
        const res = await fetchImpl(`${homeserverUrl}/_matrix/client/v3/account/whoami`, {
          headers: authHeaders(),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return;
        const body = await res.json().catch(() => null) as { user_id?: string } | null;
        if (typeof body?.user_id === 'string' && body.user_id) selfUserId = body.user_id;
      } catch { /* retry later */ }
    };

    const scheduleSync = (delayMs: number) => {
      if (stopped || retryTimer) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!stopped) void syncLoop();
      }, delayMs);
      retryTimer.unref?.();
    };

    const syncLoop = async () => {
      if (stopped) return;
      abortCtrl = new AbortController();
      const timeoutMs = sinceToken ? 30_000 : 0;
      const params = new URLSearchParams({ timeout: String(timeoutMs) });
      if (sinceToken) {
        params.set('since', sinceToken);
      } else {
        // History storm guard: first sync only establishes next_batch without replaying room history.
        params.set('filter', JSON.stringify({ room: { timeline: { limit: 0 } } }));
      }

      try {
        const res = await fetchImpl(`${homeserverUrl}/_matrix/client/v3/sync?${params.toString()}`, {
          headers: authHeaders(),
          redirect: 'manual',
          signal: abortCtrl.signal,
        });
        if (!res.ok) {
          throw new Error(`matrix_sync_http_${res.status}`);
        }
        const data = await res.json() as MatrixSyncResponse;
        const wasInitial = sinceToken === null;
        if (typeof data.next_batch === 'string' && data.next_batch) {
          sinceToken = data.next_batch;
        }
        backoffMs = 1000;
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);

        if (!wasInitial) {
          const joined = data.rooms?.join ?? {};
          for (const [roomId, roomData] of Object.entries(joined)) {
            const events = roomData.timeline?.events ?? [];
            for (const ev of events) {
              if (ev.type !== 'm.room.message' || !ev.content) continue;
              const sender = ev.sender?.trim() ?? '';
              if (!sender) continue;
              // Self-loop guard: ignore messages sent by this Matrix user.
              if (selfUserId && sender === selfUserId) continue;

              const msgtype = ev.content.msgtype ?? '';
              if (msgtype === 'm.notice') continue;
              const text = typeof ev.content.body === 'string' ? ev.content.body.trim() : '';
              const attachments: ChannelAttachment[] = [];
              if (msgtype === 'm.file' || msgtype === 'm.image' || msgtype === 'm.audio' || msgtype === 'm.video') {
                const dlUrl = mxcToDownloadUrl(homeserverUrl, ev.content.url);
                if (dlUrl) {
                  attachments.push({
                    name: text || 'attachment',
                    url: dlUrl,
                    mimeType: ev.content.info?.mimetype,
                    sizeBytes: ev.content.info?.size,
                    authHeader: `Bearer ${accessToken}`,
                  });
                }
              }
              if (!text && attachments.length === 0) continue;

              const relates = ev.content['m.relates_to'];
              const threadId = relates?.rel_type === 'm.thread' && relates.event_id
                ? relates.event_id
                : undefined;
              const cmd = parseChannelCommand(text);

              await callbacks.onInbound({
                pluginId: CHANNEL_BUILTIN_IDS.MATRIX,
                botId: bot.botId,
                channelId: roomId,
                senderId: sender,
                senderName: sender,
                messageId: ev.event_id ? `mx:${ev.event_id}` : undefined,
                replyToId: ev.event_id,
                threadId,
                text,
                attachments: attachments.length > 0 ? attachments : undefined,
                isCommand: cmd.isCommand,
                command: cmd.command,
                args: cmd.args,
              }).catch(() => {});
            }
          }
        }

        if (!stopped) scheduleSync(0);
      } catch (err) {
        if (stopped) return;
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redactToken(err, accessToken));
        const wait = backoffMs;
        backoffMs = Math.min(30_000, backoffMs * 2);
        scheduleSync(wait);
      }
    };

    callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.CONNECTING);
    await resolveWhoami();
    void syncLoop();

    const uploadMedia = async (name: string, bytes: Buffer, mimeType: string): Promise<string | null> => {
      const res = await fetchImpl(
        `${homeserverUrl}/_matrix/media/v3/upload?filename=${encodeURIComponent(name)}`,
        {
          method: 'POST',
          headers: { ...authHeaders(), 'Content-Type': mimeType },
          body: new Uint8Array(bytes),
          redirect: 'manual',
          signal: AbortSignal.timeout(20_000),
        },
      );
      if (!res.ok) return null;
      const body = await res.json().catch(() => null) as { content_uri?: string } | null;
      return typeof body?.content_uri === 'string' && body.content_uri.startsWith('mxc://')
        ? body.content_uri
        : null;
    };

    const sendRoomEvent = async (roomId: string, content: Record<string, unknown>): Promise<DaemonChannelSendResult> => {
      const txnId = `imcodes_${Date.now()}_${randomUUID().slice(0, 8)}`;
      const res = await fetchImpl(
        `${homeserverUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`,
        {
          method: 'PUT',
          headers: { ...authHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify(content),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) return { ok: false, error: `http_${res.status}` };
      const data = await res.json().catch(() => null) as { event_id?: string } | null;
      return { ok: true, externalMessageId: typeof data?.event_id === 'string' ? data.event_id : undefined };
    };

    const sendOutbound = async (msg: ChannelOutboundMessage): Promise<DaemonChannelSendResult> => {
      const roomId = (msg.channelId || bot.config.defaultRoomId || '').trim();
      if (!roomId) return { ok: false, error: 'missing_matrix_room_id' };
      const prepared = prepareChannelAttachments(msg.attachments);
      if (prepared.unreadable.length > 0) {
        return { ok: false, error: `unreadable_attachments:${prepared.unreadable.join(',')}` };
      }
      const linkLines = formatChannelAttachmentLines(prepared.links, { serverUrl: deps?.serverUrl });
      const fullText = linkLines ? `${msg.text}\n\n${linkLines}` : msg.text;
      const relatesTo = buildMatrixRelatesTo({ threadId: msg.threadId, replyToId: msg.replyToId });
      try {
        let lastId: string | undefined;
        for (const chunk of splitChannelMessage(fullText, 15_500)) {
          const content: Record<string, unknown> = { msgtype: 'm.text', body: chunk };
          if (msg.markdown || /[`*]/.test(chunk)) {
            content.format = 'org.matrix.custom.html';
            content.formatted_body = markdownToMatrixHtml(chunk);
          }
          if (relatesTo) {
            content['m.relates_to'] = relatesTo;
          }
          const sent = await sendRoomEvent(roomId, content);
          if (!sent.ok) return sent;
          lastId = sent.externalMessageId;
        }
        for (const up of prepared.uploads) {
          const mxc = await uploadMedia(up.name, up.bytes, up.mimeType).catch(() => null);
          if (!mxc) return { ok: false, error: `matrix_media_upload_failed:${up.name}` };
          const msgtype = up.mimeType.startsWith('image/') ? 'm.image' : 'm.file';
          const mediaContent: Record<string, unknown> = {
            msgtype,
            body: up.name,
            url: mxc,
            info: { mimetype: up.mimeType, size: up.bytes.byteLength },
          };
          if (relatesTo) {
            mediaContent['m.relates_to'] = relatesTo;
          }
          const mediaSent = await sendRoomEvent(roomId, mediaContent);
          if (!mediaSent.ok) return mediaSent;
          lastId = mediaSent.externalMessageId;
        }
        return { ok: true, externalMessageId: lastId };
      } catch (err) {
        return { ok: false, error: redactToken(err, accessToken) };
      }
    };

    const sendApprovalCard = async (card: ChannelApprovalCard): Promise<DaemonChannelSendResult> => {
      return sendOutbound({
        pluginId: CHANNEL_BUILTIN_IDS.MATRIX,
        botId: bot.botId,
        channelId: card.channelId,
        text: formatChannelApprovalCardText(card),
        replyToId: card.replyToId,
        threadId: card.threadId,
      });
    };

    return {
      sendOutbound,
      sendApprovalCard,
      async testConnection() {
        try {
          const res = await fetchImpl(`${homeserverUrl}/_matrix/client/v3/account/whoami`, {
            headers: authHeaders(),
            redirect: 'manual',
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) return { ok: false, message: `http_${res.status}` };
          const body = await res.json().catch(() => ({})) as { user_id?: string };
          return { ok: true, message: 'ok', detail: { userId: body.user_id } };
        } catch (err) {
          return { ok: false, message: redactToken(err, accessToken) };
        }
      },
      async stop() {
        stopped = true;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        abortCtrl?.abort();
        abortCtrl = null;
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.STOPPED);
      },
    };
  },
};
