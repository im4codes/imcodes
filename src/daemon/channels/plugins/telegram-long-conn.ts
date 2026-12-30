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

const TELEGRAM_API = 'https://api.telegram.org';
const APPROVAL_PREFIX = 'imca:';

function redactToken(err: unknown, token: string): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'telegram_error');
  if (token && msg.includes(token)) msg = msg.split(token).join('[redacted]');
  msg = msg.replace(/\/bot\d{5,}:[A-Za-z0-9_-]{10,}/g, '/bot[redacted]');
  return msg.slice(0, 300);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function callTelegram(
  token: string,
  method: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ ok: boolean; result?: unknown; description?: string }> {
  const res = await fetchImpl(`${TELEGRAM_API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  return (await res.json().catch(() => ({ ok: false, description: `http_${res.status}` }))) as {
    ok: boolean;
    result?: unknown;
    description?: string;
  };
}

export const telegramLongConnPlugin: DaemonChannelPlugin = {
  id: CHANNEL_BUILTIN_IDS.TELEGRAM,
  maxMessageLength: 4000,
  supportsApprovalCards: true,

  async start(
    bot: DaemonChannelBotRecord,
    callbacks: DaemonChannelRuntimeCallbacks,
    deps?: DaemonChannelPluginDeps,
  ): Promise<DaemonChannelInstance> {
    const token = (bot.config.botToken ?? bot.config.bot_token ?? '').trim();
    if (!token) {
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, 'Missing Telegram botToken');
      throw new Error('missing_telegram_bot_token');
    }
    const fetchImpl = deps?.fetchImpl ?? fetch;
    const abort = new AbortController();
    let stopped = false;
    let offset = 0;

    callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.CONNECTING);

    const resolveAttachment = async (fileId: string, name: string, mimeType?: string): Promise<ChannelAttachment | null> => {
      try {
        const info = await callTelegram(token, 'getFile', { file_id: fileId }, fetchImpl, abort.signal);
        const filePath = (info.result as { file_path?: string } | undefined)?.file_path;
        if (!info.ok || !filePath) return null;
        return {
          name,
          url: `${TELEGRAM_API}/file/bot${token}/${filePath}`,
          mimeType,
        };
      } catch {
        return null;
      }
    };

    const pollLoop = async () => {
      let backoffMs = 1000;
      let onlineAnnounced = false;
      while (!stopped && !abort.signal.aborted) {
        try {
          const data = await callTelegram(
            token,
            'getUpdates',
            { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] },
            fetchImpl,
            abort.signal,
          );
          if (!data.ok) {
            throw new Error(data.description ?? 'getUpdates_failed');
          }
          if (!onlineAnnounced) {
            onlineAnnounced = true;
            callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);
          }
          backoffMs = 1000;

          const updates = Array.isArray(data.result) ? data.result as Array<Record<string, unknown>> : [];
          for (const upd of updates) {
            const updateId = typeof upd.update_id === 'number' ? upd.update_id : undefined;
            if (updateId !== undefined && updateId >= offset) offset = updateId + 1;

            const cb = upd.callback_query as Record<string, unknown> | undefined;
            if (cb && typeof cb.data === 'string' && cb.data.startsWith(APPROVAL_PREFIX)) {
              const rest = cb.data.slice(APPROVAL_PREFIX.length);
              const parts = rest.split(':');
              const approvalToken = parts[0] ?? '';
              const optionIndex = parts[1] !== undefined ? Number(parts[1]) : undefined;
              const msg = cb.message as Record<string, unknown> | undefined;
              const chat = msg?.chat as Record<string, unknown> | undefined;
              const from = cb.from as Record<string, unknown> | undefined;
              const cbId = typeof cb.id === 'string' ? cb.id : undefined;
              if (approvalToken && chat?.id !== undefined && from?.id !== undefined) {
                const action: ChannelApprovalAction = {
                  pluginId: CHANNEL_BUILTIN_IDS.TELEGRAM,
                  botId: bot.botId,
                  channelId: String(chat.id),
                  senderId: String(from.id),
                  senderName: typeof from.username === 'string' ? from.username : (typeof from.first_name === 'string' ? from.first_name : undefined),
                  messageId: cbId,
                  replyToId: msg?.message_id !== undefined ? String(msg.message_id) : undefined,
                  token: approvalToken,
                  optionIndex: Number.isInteger(optionIndex) ? optionIndex : undefined,
                };
                await callbacks.onApprovalAction(action);
                if (cbId) {
                  void callTelegram(token, 'answerCallbackQuery', { callback_query_id: cbId, text: '已收到确认' }, fetchImpl).catch(() => {});
                }
              }
              continue;
            }

            const message = upd.message as Record<string, unknown> | undefined;
            if (!message) continue;
            const chat = message.chat as Record<string, unknown> | undefined;
            const from = message.from as Record<string, unknown> | undefined;
            if (chat?.id === undefined || from?.id === undefined) continue;

            const rawText = typeof message.text === 'string'
              ? message.text
              : (typeof message.caption === 'string' ? message.caption : '');
            const attachments: ChannelAttachment[] = [];
            const doc = message.document as Record<string, unknown> | undefined;
            if (doc && typeof doc.file_id === 'string') {
              const att = await resolveAttachment(
                doc.file_id,
                typeof doc.file_name === 'string' ? doc.file_name : 'document',
                typeof doc.mime_type === 'string' ? doc.mime_type : undefined,
              );
              if (att) attachments.push(att);
            }
            const photos = Array.isArray(message.photo) ? message.photo as Array<Record<string, unknown>> : [];
            if (photos.length > 0) {
              const largest = photos[photos.length - 1]!;
              if (typeof largest.file_id === 'string') {
                const att = await resolveAttachment(largest.file_id, 'photo.jpg', 'image/jpeg');
                if (att) attachments.push(att);
              }
            }
            if (message.audio && typeof (message.audio as Record<string, unknown>).file_id === 'string') {
              const a = message.audio as Record<string, unknown>;
              const att = await resolveAttachment(a.file_id as string, typeof a.file_name === 'string' ? a.file_name : 'audio.mp3', typeof a.mime_type === 'string' ? a.mime_type : 'audio/mpeg');
              if (att) attachments.push(att);
            }
            if (!rawText.trim() && attachments.length === 0) continue;

            const cmd = parseChannelCommand(rawText);
            await callbacks.onInbound({
              pluginId: CHANNEL_BUILTIN_IDS.TELEGRAM,
              botId: bot.botId,
              channelId: String(chat.id),
              channelName: typeof chat.title === 'string' ? chat.title : undefined,
              senderId: String(from.id),
              senderName: typeof from.username === 'string' ? from.username : (typeof from.first_name === 'string' ? from.first_name : undefined),
              messageId: updateId !== undefined ? `tg:upd:${updateId}` : (message.message_id !== undefined ? `tg:${chat.id}:${message.message_id}` : undefined),
              threadId: typeof message.message_thread_id === 'number' ? String(message.message_thread_id) : undefined,
              replyToId: message.message_id !== undefined ? String(message.message_id) : undefined,
              text: rawText,
              attachments: attachments.length > 0 ? attachments : undefined,
              isCommand: cmd.isCommand,
              command: cmd.command,
              args: cmd.args,
            });
          }
        } catch (err) {
          if (stopped || abort.signal.aborted) break;
          onlineAnnounced = false;
          callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redactToken(err, token));
          await sleepAbortable(backoffMs, abort.signal);
          backoffMs = Math.min(30_000, backoffMs * 2);
        }
      }
    };

    const loopPromise = pollLoop();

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
        let lastId: string | undefined;
        if (prepared.uploads.length > 0) {
          const inlineCaption = fullText.length > 0 && fullText.length <= 1024 ? fullText : '';
          for (let i = 0; i < prepared.uploads.length; i++) {
            const file = prepared.uploads[i]!;
            const form = new FormData();
            form.append('chat_id', msg.channelId);
            if (i === 0 && inlineCaption) form.append('caption', inlineCaption);
            if (msg.replyToId && /^\d+$/.test(msg.replyToId)) form.append('reply_to_message_id', msg.replyToId);
            if (msg.threadId && /^\d+$/.test(msg.threadId)) form.append('message_thread_id', msg.threadId);
            form.append('document', new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.name);
            try {
              const res = await fetchImpl(`${TELEGRAM_API}/bot${token}/sendDocument`, {
                method: 'POST',
                body: form,
                signal: AbortSignal.timeout(20_000),
              });
              const data = (await res.json().catch(() => ({ ok: false, description: `http_${res.status}` }))) as {
                ok: boolean;
                result?: { message_id?: number };
                description?: string;
              };
              if (!data.ok) return { ok: false, error: redactToken(data.description ?? 'send_document_failed', token) };
              if (data.result?.message_id !== undefined) lastId = String(data.result.message_id);
            } catch (err) {
              return { ok: false, error: redactToken(err, token) };
            }
          }
          if (fullText.length > 1024) {
            for (const chunk of splitChannelMessage(fullText, 4000)) {
              try {
                const data = await callTelegram(token, 'sendMessage', {
                  chat_id: msg.channelId,
                  text: chunk,
                  ...(msg.replyToId && /^\d+$/.test(msg.replyToId) ? { reply_to_message_id: Number(msg.replyToId) } : {}),
                  ...(msg.threadId && /^\d+$/.test(msg.threadId) ? { message_thread_id: Number(msg.threadId) } : {}),
                }, fetchImpl);
                if (!data.ok) return { ok: false, error: redactToken(data.description ?? 'send_failed', token) };
                const resObj = data.result as { message_id?: number } | undefined;
                if (resObj?.message_id !== undefined) lastId = String(resObj.message_id);
              } catch (err) {
                return { ok: false, error: redactToken(err, token) };
              }
            }
          }
          return { ok: true, externalMessageId: lastId };
        }
        const chunks = splitChannelMessage(fullText, 4000);
        for (const chunk of chunks) {
          try {
            const data = await callTelegram(token, 'sendMessage', {
              chat_id: msg.channelId,
              text: chunk,
              ...(msg.replyToId && /^\d+$/.test(msg.replyToId) ? { reply_to_message_id: Number(msg.replyToId) } : {}),
              ...(msg.threadId && /^\d+$/.test(msg.threadId) ? { message_thread_id: Number(msg.threadId) } : {}),
            }, fetchImpl);
            if (!data.ok) return { ok: false, error: redactToken(data.description ?? 'send_failed', token) };
            const resObj = data.result as { message_id?: number } | undefined;
            if (resObj?.message_id !== undefined) lastId = String(resObj.message_id);
          } catch (err) {
            return { ok: false, error: redactToken(err, token) };
          }
        }
        return { ok: true, externalMessageId: lastId };
      },

      async sendApprovalCard(card: ChannelApprovalCard): Promise<DaemonChannelSendResult> {
        const text = formatChannelApprovalCardText(card);
        const inlineKeyboard = card.options.map((opt, idx) => [{
          text: opt.slice(0, 64),
          callback_data: `${APPROVAL_PREFIX}${card.token}:${idx}`.slice(0, 64),
        }]);
        try {
          const data = await callTelegram(token, 'sendMessage', {
            chat_id: card.channelId,
            text,
            ...(inlineKeyboard.length > 0 ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
          }, fetchImpl);
          if (!data.ok) return { ok: false, error: redactToken(data.description ?? 'send_card_failed', token) };
          const resObj = data.result as { message_id?: number } | undefined;
          return { ok: true, externalMessageId: resObj?.message_id !== undefined ? String(resObj.message_id) : undefined };
        } catch (err) {
          return { ok: false, error: redactToken(err, token) };
        }
      },

      async acknowledgeAction(action: ChannelApprovalAction, text: string): Promise<void> {
        if (!action.messageId) return;
        await callTelegram(token, 'answerCallbackQuery', {
          callback_query_id: action.messageId,
          text: text.slice(0, 180),
        }, fetchImpl).catch(() => {});
      },

      async testConnection() {
        try {
          const data = await callTelegram(token, 'getMe', {}, fetchImpl);
          if (!data.ok) return { ok: false, message: redactToken(data.description ?? 'getMe_failed', token) };
          const username = (data.result as { username?: string } | undefined)?.username;
          return { ok: true, message: username ? `@${username}` : 'ok' };
        } catch (err) {
          return { ok: false, message: redactToken(err, token) };
        }
      },

      async stop(): Promise<void> {
        stopped = true;
        abort.abort();
        await loopPromise.catch(() => {});
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.STOPPED);
      },
    };
  },
};
