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
import {
  FEISHU_FRAME_METHOD,
  decodeFeishuFrame,
  encodeFeishuFrame,
  getFeishuHeader,
  type FeishuFrame,
} from './feishu-frame-codec.js';

const FEISHU_DOMAIN_CN = 'https://open.feishu.cn';
const FEISHU_DOMAIN_LARK = 'https://open.larksuite.com';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const EXPIRED_TOKEN_CODES = new Set([99991661, 99991663, 99991664, 99991668]);

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

function resolveBaseUrl(config: Record<string, string>): string {
  const override = (config.apiBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (override && (override.startsWith('http://') || override.startsWith('https://'))) return override;
  return config.domain === 'lark' ? FEISHU_DOMAIN_LARK : FEISHU_DOMAIN_CN;
}

function redact(err: unknown, secrets: string[]): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'feishu_error');
  for (const s of secrets) {
    if (s && s.length >= 6 && msg.includes(s)) msg = msg.split(s).join('[redacted]');
  }
  return msg.slice(0, 300);
}

function buildApprovalCardJson(card: ChannelApprovalCard): Record<string, unknown> {
  const subtitle = [card.projectName, card.sessionLabel].filter(Boolean).join(' · ');
  const buttons = card.options.slice(0, 8).map((opt, idx) => ({
    tag: 'button',
    text: { tag: 'plain_text', content: `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`.slice(0, 60) },
    type: card.recommendedIndex === idx ? 'primary' : 'default',
    value: { imcodesApprovalToken: card.token, optionIndex: idx },
  }));
  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'indigo',
      title: { tag: 'plain_text', content: subtitle ? `IM.codes 审批确认 · ${subtitle}` : 'IM.codes 审批确认' },
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: card.question } },
      ...(buttons.length > 0 ? [{ tag: 'action', actions: buttons }] : []),
    ],
  };
}

export const feishuLongConnPlugin: DaemonChannelPlugin = {
  id: CHANNEL_BUILTIN_IDS.FEISHU,
  maxMessageLength: 4000,
  supportsApprovalCards: true,

  async start(
    bot: DaemonChannelBotRecord,
    callbacks: DaemonChannelRuntimeCallbacks,
    deps?: DaemonChannelPluginDeps,
  ): Promise<DaemonChannelInstance> {
    const appId = (bot.config.appId ?? '').trim();
    const appSecret = (bot.config.appSecret ?? '').trim();
    const baseUrl = resolveBaseUrl(bot.config);
    const secrets = [appSecret, bot.config.encryptKey, bot.config.verificationToken].filter(
      (v): v is string => Boolean(v),
    );
    if (!appId || !appSecret) {
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, 'Missing Feishu appId/appSecret');
      throw new Error('missing_feishu_credentials');
    }
    const fetchImpl = deps?.fetchImpl ?? fetch;
    const cacheKey = `${bot.botId}\0${appId}\0${baseUrl}`;

    let stopped = false;
    let ws: WebSocket | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;
    let seq = 1n;

    const getToken = async (force = false): Promise<string> => {
      const cached = tokenCache.get(cacheKey);
      if (!force && cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) return cached.token;
      const res = await fetchImpl(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => ({}))) as { code?: number; tenant_access_token?: string; expire?: number };
      if (!res.ok || (json.code !== undefined && json.code !== 0) || !json.tenant_access_token) {
        throw new Error(`feishu_auth_failed_${json.code ?? res.status}`);
      }
      const ttl = (typeof json.expire === 'number' && json.expire > 0 ? json.expire : 7200) * 1000;
      tokenCache.set(cacheKey, { token: json.tenant_access_token, expiresAt: Date.now() + ttl });
      return json.tenant_access_token;
    };

    const apiRequest = async (path: string, init: RequestInit): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const token = await getToken(attempt === 1);
        const headers = new Headers(init.headers);
        headers.set('Authorization', `Bearer ${token}`);
        const res = await fetchImpl(`${baseUrl}${path}`, { ...init, headers, signal: AbortSignal.timeout(15_000) });
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const code = typeof json.code === 'number' ? json.code : undefined;
        if (attempt === 0 && (res.status === 401 || (code !== undefined && EXPIRED_TOKEN_CODES.has(code)))) {
          tokenCache.delete(cacheKey);
          continue;
        }
        return { ok: res.ok && (code === undefined || code === 0), status: res.status, json };
      }
      throw new Error('feishu_token_retry_exhausted');
    };

    const clearTimers = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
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
        if (!stopped) void connect();
      }, backoffMs);
      reconnectTimer.unref?.();
      backoffMs = Math.min(30_000, backoffMs * 2);
    };

    const sendFrame = (frame: FeishuFrame) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(encodeFeishuFrame(frame));
      } catch { /* ignore send errors on closing socket */ }
    };

    const handleDataFrame = async (frame: FeishuFrame) => {
      const startMs = Date.now();
      const rawPayload = frame.payload?.toString('utf8') ?? '';
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = rawPayload ? (JSON.parse(rawPayload) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }
      let responseBody: Record<string, unknown> = { code: 200 };
      const header = parsed?.header as Record<string, unknown> | undefined;
      const eventType = typeof header?.event_type === 'string' ? header.event_type : getFeishuHeader(frame, 'type');

      if (parsed && eventType === 'im.message.receive_v1') {
        const event = parsed.event as Record<string, unknown> | undefined;
        const sender = event?.sender as Record<string, unknown> | undefined;
        if (sender?.sender_type !== 'app' && sender?.sender_type !== 'bot') {
          const message = event?.message as Record<string, unknown> | undefined;
          const chatId = typeof message?.chat_id === 'string' ? message.chat_id : '';
          const senderIdObj = sender?.sender_id as Record<string, unknown> | undefined;
          const senderId = typeof senderIdObj?.open_id === 'string'
            ? senderIdObj.open_id
            : (typeof senderIdObj?.user_id === 'string' ? senderIdObj.user_id : '');
          const messageId = typeof message?.message_id === 'string' ? message.message_id : '';
          const msgType = typeof message?.message_type === 'string' ? message.message_type : 'text';
          let content: Record<string, unknown> = {};
          try {
            if (typeof message?.content === 'string') content = JSON.parse(message.content) as Record<string, unknown>;
          } catch { /* ignore */ }
          let text = '';
          const attachments: ChannelAttachment[] = [];
          const tokenHint = (msgType === 'image' || msgType === 'file')
            ? await getToken().catch(() => undefined)
            : undefined;
          const authHeader = tokenHint ? `Bearer ${tokenHint}` : undefined;
          if (msgType === 'text' && typeof content.text === 'string') {
            text = content.text.replace(/@_user_\d+\s*/g, '').trim();
          } else if (msgType === 'image' && typeof content.image_key === 'string' && messageId) {
            attachments.push({
              name: `${content.image_key}.png`,
              url: `${baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(content.image_key)}?type=image`,
              mimeType: 'image/png',
              ...(authHeader ? { authHeader } : {}),
            });
          } else if (msgType === 'file' && typeof content.file_key === 'string' && messageId) {
            attachments.push({
              name: typeof content.file_name === 'string' && content.file_name ? content.file_name : content.file_key,
              url: `${baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(content.file_key)}?type=file`,
              ...(authHeader ? { authHeader } : {}),
            });
          }
          if (chatId && senderId && (text || attachments.length > 0)) {
            const cmd = parseChannelCommand(text);
            const threadId = typeof message?.thread_id === 'string' && message.thread_id
              ? message.thread_id
              : (typeof message?.root_id === 'string' && message.root_id ? message.root_id : undefined);
            void callbacks.onInbound({
              pluginId: CHANNEL_BUILTIN_IDS.FEISHU,
              botId: bot.botId,
              channelId: chatId,
              senderId,
              ...(messageId ? { messageId: `fs:${messageId}`, replyToId: messageId } : {}),
              ...(threadId ? { threadId } : {}),
              text: cmd.isCommand ? cmd.rest : text,
              ...(attachments.length > 0 ? { attachments } : {}),
              isCommand: cmd.isCommand,
              command: cmd.command,
              args: cmd.args,
            }).catch(() => {});
          }
        }
      } else if (parsed && eventType === 'card.action.trigger') {
        const event = parsed.event as Record<string, unknown> | undefined;
        const actionObj = (event?.action ?? parsed.action) as Record<string, unknown> | undefined;
        const value = actionObj?.value as Record<string, unknown> | undefined;
        const approvalToken = typeof value?.imcodesApprovalToken === 'string' ? value.imcodesApprovalToken.trim() : '';
        const optionIndex = typeof value?.optionIndex === 'number' ? value.optionIndex : Number(value?.optionIndex);
        const context = (event?.context ?? {}) as Record<string, unknown>;
        const operator = (event?.operator ?? parsed) as Record<string, unknown> | undefined;
        const opId = (operator?.operator_id ?? operator) as Record<string, unknown> | undefined;
        const senderId = typeof opId?.open_id === 'string' ? opId.open_id : '';
        const channelId = typeof context.open_chat_id === 'string' ? context.open_chat_id : '';
        if (approvalToken && Number.isInteger(optionIndex) && optionIndex >= 0 && senderId && channelId) {
          const action: ChannelApprovalAction = {
            pluginId: CHANNEL_BUILTIN_IDS.FEISHU,
            botId: bot.botId,
            channelId,
            senderId,
            ...(typeof context.open_message_id === 'string' ? { replyToId: context.open_message_id } : {}),
            token: approvalToken,
            optionIndex,
          };
          void callbacks.onApprovalAction(action).catch(() => {});
          // Protocol ACK marks receipt only — authoritative status is updated by server ask-card.ts after token claim.
          responseBody = {
            code: 200,
            data: Buffer.from(JSON.stringify({
              toast: { type: 'info', content: '已接收，正在确认...' },
              card: {
                type: 'raw',
                data: {
                  header: { template: 'blue', title: { tag: 'plain_text', content: 'IM.codes · 处理中' } },
                  elements: [{ tag: 'div', text: { tag: 'lark_md', content: `已收到第 ${optionIndex + 1} 项选择，正在等待服务端确认...` } }],
                },
              },
            }), 'utf8').toString('base64'),
          };
        }
      }

      // Send immediate ACK frame with biz_rt timing header.
      const ackHeaders = [
        ...frame.headers.filter((h) => h.key !== 'biz_rt'),
        { key: 'biz_rt', value: String(Math.max(0, Date.now() - startMs)) },
      ];
      sendFrame({
        seqId: frame.seqId,
        logId: frame.logId,
        service: frame.service,
        method: FEISHU_FRAME_METHOD.DATA,
        headers: ackHeaders,
        payload: Buffer.from(JSON.stringify(responseBody), 'utf8'),
      });
    };

    const connect = async () => {
      if (stopped) return;
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.CONNECTING);
      let wsUrl = deps?.gatewayUrl ?? '';
      let pingIntervalSec = 90;
      if (!wsUrl) {
        try {
          const res = await fetchImpl(`${baseUrl}/callback/ws/endpoint`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
            signal: AbortSignal.timeout(10_000),
          });
          const data = (await res.json().catch(() => ({}))) as {
            code?: number;
            data?: { URL?: string; ClientConfig?: { PingInterval?: number } };
          };
          if (!res.ok || data.code !== 0 || !data.data?.URL) {
            throw new Error(`feishu_ws_endpoint_failed_${data.code ?? res.status}`);
          }
          wsUrl = data.data.URL;
          if (typeof data.data.ClientConfig?.PingInterval === 'number' && data.data.ClientConfig.PingInterval >= 5) {
            pingIntervalSec = data.data.ClientConfig.PingInterval;
          }
        } catch (err) {
          callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redact(err, secrets));
          scheduleReconnect();
          return;
        }
      }

      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redact(err, secrets));
        scheduleReconnect();
        return;
      }

      ws.on('open', () => {
        if (stopped) return;
        backoffMs = 1000;
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          seq += 1n;
          sendFrame({
            seqId: seq,
            logId: 0n,
            service: 0,
            method: FEISHU_FRAME_METHOD.CONTROL,
            headers: [{ key: 'type', value: 'ping' }],
          });
        }, pingIntervalSec * 1000);
        pingTimer.unref?.();
      });

      ws.on('message', (raw) => {
        let frame: FeishuFrame;
        try {
          frame = decodeFeishuFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        } catch {
          return;
        }
        if (frame.method === FEISHU_FRAME_METHOD.CONTROL) {
          if (getFeishuHeader(frame, 'type') === 'ping') {
            sendFrame({
              seqId: frame.seqId,
              logId: frame.logId,
              service: frame.service,
              method: FEISHU_FRAME_METHOD.CONTROL,
              headers: [{ key: 'type', value: 'pong' }],
              payload: frame.payload,
            });
          }
          return;
        }
        if (frame.method === FEISHU_FRAME_METHOD.DATA) {
          void handleDataFrame(frame);
        }
      });

      ws.on('error', (err) => {
        if (!stopped) callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redact(err, secrets));
      });

      ws.on('close', () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        ws = null;
        if (!stopped) scheduleReconnect();
      });
    };

    await connect();

    const sendMsg = async (channelId: string, msgType: string, contentJson: string, replyToId?: string): Promise<DaemonChannelSendResult> => {
      try {
        const path = replyToId
          ? `/open-apis/im/v1/messages/${encodeURIComponent(replyToId)}/reply`
          : '/open-apis/im/v1/messages?receive_id_type=chat_id';
        const body = replyToId
          ? { msg_type: msgType, content: contentJson }
          : { receive_id: channelId, msg_type: msgType, content: contentJson };
        const res = await apiRequest(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) return { ok: false, error: `feishu_api_${typeof res.json.code === 'number' ? res.json.code : res.status}` };
        const data = res.json.data as { message_id?: string } | undefined;
        return { ok: true, ...(data?.message_id ? { externalMessageId: data.message_id } : {}) };
      } catch (err) {
        return { ok: false, error: redact(err, secrets) };
      }
    };

    return {
      async sendOutbound(msg: ChannelOutboundMessage): Promise<DaemonChannelSendResult> {
        const prepared = prepareChannelAttachments(msg.attachments);
        const lines = formatChannelAttachmentLines(prepared.links, { serverUrl: deps?.serverUrl });
        const fullText = lines ? `${msg.text || ''}\n\n${lines}`.trim() : (msg.text || '').trim();
        let lastRes: DaemonChannelSendResult = { ok: true };
        const replyToId = msg.replyToId || msg.threadId;
        for (const f of prepared.uploads) {
          try {
            const isImage = f.mimeType.startsWith('image/');
            const form = new FormData();
            if (isImage) {
              form.append('image_type', 'message');
              form.append('image', new Blob([new Uint8Array(f.bytes)], { type: f.mimeType }), f.name);
              const up = await apiRequest('/open-apis/im/v1/images', { method: 'POST', body: form });
              const key = (up.json.data as { image_key?: string } | undefined)?.image_key;
              if (up.ok && key) lastRes = await sendMsg(msg.channelId, 'image', JSON.stringify({ image_key: key }), replyToId);
            } else {
              form.append('file_type', 'stream');
              form.append('file_name', f.name);
              form.append('file', new Blob([new Uint8Array(f.bytes)], { type: f.mimeType }), f.name);
              const up = await apiRequest('/open-apis/im/v1/files', { method: 'POST', body: form });
              const key = (up.json.data as { file_key?: string } | undefined)?.file_key;
              if (up.ok && key) lastRes = await sendMsg(msg.channelId, 'file', JSON.stringify({ file_key: key }), replyToId);
            }
          } catch (err) {
            return { ok: false, error: redact(err, secrets) };
          }
        }
        if (!fullText) return prepared.uploads.length > 0 ? lastRes : { ok: false, error: 'empty_outbound_message' };
        for (const chunk of splitChannelMessage(fullText, 4000)) {
          lastRes = await sendMsg(msg.channelId, 'text', JSON.stringify({ text: chunk }), replyToId);
          if (!lastRes.ok) return lastRes;
        }
        return lastRes;
      },

      async sendApprovalCard(card: ChannelApprovalCard): Promise<DaemonChannelSendResult> {
        const res = await sendMsg(
          card.channelId,
          'interactive',
          JSON.stringify(buildApprovalCardJson(card)),
          card.replyToId || card.threadId,
        );
        if (!res.ok) {
          return sendMsg(card.channelId, 'text', JSON.stringify({ text: formatChannelApprovalCardText(card) }), card.replyToId || card.threadId);
        }
        return res;
      },

      async testConnection() {
        try {
          await getToken(true);
          return { ok: true, message: 'Feishu long_conn token verified' };
        } catch (err) {
          return { ok: false, message: redact(err, secrets) };
        }
      },

      async stop() {
        stopped = true;
        clearTimers();
        if (ws) {
          try { ws.close(); } catch { /* ignore */ }
          ws = null;
        }
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.STOPPED);
      },
    };
  },
};
