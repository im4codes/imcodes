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

const DINGTALK_OPENAPI_DEFAULT = 'https://api.dingtalk.com';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const EXPIRED_CODES = new Set(['InvalidAuthentication', '40001', '40014', '88']);
const SESSION_WEBHOOK_TTL_MS = 10 * 60_000;

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

function resolveApiBase(config: Record<string, string>): string {
  const override = (config.apiBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (override && (override.startsWith('http://') || override.startsWith('https://'))) return override;
  return DINGTALK_OPENAPI_DEFAULT;
}

function redact(err: unknown, secrets: string[]): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'dingtalk_error');
  for (const s of secrets) {
    if (s && s.length >= 6 && msg.includes(s)) msg = msg.split(s).join('[redacted]');
  }
  return msg.slice(0, 300);
}

interface StreamFrame {
  specVersion?: string;
  type?: string;
  headers?: Record<string, string>;
  data?: string;
}

export const dingtalkLongConnPlugin: DaemonChannelPlugin = {
  id: CHANNEL_BUILTIN_IDS.DINGTALK,
  maxMessageLength: 4000,
  supportsApprovalCards: true,

  async start(
    bot: DaemonChannelBotRecord,
    callbacks: DaemonChannelRuntimeCallbacks,
    deps?: DaemonChannelPluginDeps,
  ): Promise<DaemonChannelInstance> {
    const clientId = (bot.config.clientId ?? bot.config.appKey ?? '').trim();
    const clientSecret = (bot.config.clientSecret ?? bot.config.appSecret ?? '').trim();
    const robotCode = (bot.config.robotCode ?? clientId).trim();
    const apiBase = resolveApiBase(bot.config);
    const secrets = [clientSecret, bot.config.webhookSecret].filter((v): v is string => Boolean(v));
    if (!clientId || !clientSecret) {
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, 'Missing DingTalk clientId/clientSecret');
      throw new Error('missing_dingtalk_credentials');
    }

    const fetchImpl = deps?.fetchImpl ?? fetch;
    const cacheKey = `${bot.botId}\0${clientId}\0${apiBase}`;
    const sessionWebhooks = new Map<string, { url: string; expiresAt: number }>();
    let stopped = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;

    const getToken = async (force = false): Promise<string> => {
      const cached = tokenCache.get(cacheKey);
      if (!force && cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) return cached.token;
      const res = await fetchImpl(`${apiBase}/v1.0/oauth2/accessToken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
        signal: AbortSignal.timeout(10_000),
      });
      const data = (await res.json().catch(() => ({}))) as { accessToken?: string; expireIn?: number; code?: string };
      if (!res.ok || !data.accessToken) throw new Error(`dingtalk_auth_failed_${data.code ?? res.status}`);
      const ttl = (typeof data.expireIn === 'number' && data.expireIn > 0 ? data.expireIn : 7200) * 1000;
      tokenCache.set(cacheKey, { token: data.accessToken, expiresAt: Date.now() + ttl });
      return data.accessToken;
    };

    const sendAck = (messageId: string | undefined, data: unknown) => {
      if (!ws || ws.readyState !== WebSocket.OPEN || !messageId) return;
      try {
        ws.send(JSON.stringify({
          code: 200,
          headers: { contentType: 'application/json', messageId },
          message: 'OK',
          data: typeof data === 'string' ? data : JSON.stringify(data),
        }));
      } catch { /* ignore */ }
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

    const connect = async () => {
      if (stopped) return;
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.CONNECTING);
      let wsUrl = deps?.gatewayUrl ?? '';
      if (!wsUrl) {
        try {
          const res = await fetchImpl(`${apiBase}/v1.0/gateway/connections/open`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              clientId,
              clientSecret,
              subscriptions: [
                { type: 'EVENT', topic: '*' },
                { type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' },
                { type: 'CALLBACK', topic: '/v1.0/card/instances/callback' },
              ],
            }),
            signal: AbortSignal.timeout(10_000),
          });
          const data = (await res.json().catch(() => ({}))) as { endpoint?: string; ticket?: string };
          if (!res.ok || !data.endpoint || !data.ticket) {
            throw new Error(`dingtalk_stream_open_failed_${res.status}`);
          }
          const sep = data.endpoint.includes('?') ? '&' : '?';
          wsUrl = `${data.endpoint}${sep}ticket=${encodeURIComponent(data.ticket)}`;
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
      });

      ws.on('message', (raw) => {
        let frame: StreamFrame;
        try {
          frame = JSON.parse(String(raw)) as StreamFrame;
        } catch {
          return;
        }
        const messageId = frame.headers?.messageId;
        const topic = frame.headers?.topic;

        if (frame.type === 'SYSTEM' && topic === 'ping') {
          sendAck(messageId, frame.data ?? '{}');
          return;
        }

        if (frame.type === 'CALLBACK' && topic === '/v1.0/im/bot/messages/get') {
          sendAck(messageId, { response: null });
          let payload: Record<string, unknown> = {};
          try {
            if (typeof frame.data === 'string') payload = JSON.parse(frame.data) as Record<string, unknown>;
          } catch { return; }
          if (payload.senderType === 'bot' || payload.isBot === true) return;
          const channelId = typeof payload.conversationId === 'string' ? payload.conversationId : '';
          const senderId = typeof payload.senderStaffId === 'string' && payload.senderStaffId
            ? payload.senderStaffId
            : (typeof payload.senderId === 'string' ? payload.senderId : '');
          const textObj = payload.text as { content?: unknown } | undefined;
          const text = typeof textObj?.content === 'string' ? textObj.content.trim() : '';
          if (typeof payload.sessionWebhook === 'string' && payload.sessionWebhook.startsWith('http') && channelId) {
            const exp = typeof payload.sessionWebhookExpiredTime === 'number' && payload.sessionWebhookExpiredTime > Date.now()
              ? payload.sessionWebhookExpiredTime
              : Date.now() + SESSION_WEBHOOK_TTL_MS;
            sessionWebhooks.set(channelId, { url: payload.sessionWebhook, expiresAt: exp });
          }
          if (!channelId || !senderId || !text) return;
          const cmd = parseChannelCommand(text);
          void callbacks.onInbound({
            pluginId: CHANNEL_BUILTIN_IDS.DINGTALK,
            botId: bot.botId,
            channelId,
            channelName: typeof payload.conversationTitle === 'string' ? payload.conversationTitle : undefined,
            senderId,
            senderName: typeof payload.senderNick === 'string' ? payload.senderNick : undefined,
            messageId: typeof payload.msgId === 'string' ? `dt:${payload.msgId}` : undefined,
            text: cmd.isCommand ? cmd.rest : text,
            isCommand: cmd.isCommand,
            command: cmd.command,
            args: cmd.args,
          }).catch(() => {});
          return;
        }

        if (frame.type === 'CALLBACK' && topic === '/v1.0/card/instances/callback') {
          sendAck(messageId, { cardData: { cardParamMap: { status: 'approved' } } });
          let payload: Record<string, unknown> = {};
          try {
            if (typeof frame.data === 'string') payload = JSON.parse(frame.data) as Record<string, unknown>;
          } catch { return; }
          const cardPrivateData = payload.cardPrivateData as { params?: Record<string, unknown> } | undefined;
          const params = cardPrivateData?.params ?? {};
          const token = typeof params.imcodesApprovalToken === 'string' ? params.imcodesApprovalToken.trim() : '';
          const optionIndex = typeof params.optionIndex === 'number' ? params.optionIndex : Number(params.optionIndex);
          const channelId = typeof payload.spaceId === 'string'
            ? payload.spaceId
            : (typeof payload.conversationId === 'string' ? payload.conversationId : '');
          const senderId = typeof payload.userId === 'string' ? payload.userId : '';
          if (token && Number.isInteger(optionIndex) && optionIndex >= 0 && channelId && senderId) {
            const action: ChannelApprovalAction = {
              pluginId: CHANNEL_BUILTIN_IDS.DINGTALK,
              botId: bot.botId,
              channelId,
              senderId,
              token,
              optionIndex,
            };
            void callbacks.onApprovalAction(action).catch(() => {});
          }
          return;
        }

        if (messageId) sendAck(messageId, { status: 'SUCCESS' });
      });

      ws.on('error', (err) => {
        if (!stopped) callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redact(err, secrets));
      });

      ws.on('close', () => {
        ws = null;
        if (!stopped) scheduleReconnect();
      });
    };

    await connect();

    const postOpenApi = async (channelId: string, msgKey: string, msgParam: Record<string, unknown>): Promise<DaemonChannelSendResult> => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const token = await getToken(attempt === 1);
          const res = await fetchImpl(`${apiBase}/v1.0/robot/groupMessages/send`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-acs-dingtalk-access-token': token,
            },
            body: JSON.stringify({
              msgKey,
              msgParam: JSON.stringify(msgParam),
              openConversationId: channelId,
              robotCode,
            }),
            signal: AbortSignal.timeout(15_000),
          });
          const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          const code = json.code !== undefined ? String(json.code) : '';
          if (attempt === 0 && (res.status === 401 || EXPIRED_CODES.has(code))) {
            tokenCache.delete(cacheKey);
            continue;
          }
          if (!res.ok || (code && code !== '0')) return { ok: false, error: `dingtalk_api_${code || res.status}` };
          return { ok: true, ...(typeof json.processQueryKey === 'string' ? { externalMessageId: json.processQueryKey } : {}) };
        } catch (err) {
          return { ok: false, error: redact(err, secrets) };
        }
      }
      return { ok: false, error: 'dingtalk_token_retry_exhausted' };
    };

    return {
      async sendOutbound(msg: ChannelOutboundMessage): Promise<DaemonChannelSendResult> {
        const lines = formatChannelAttachmentLines(msg.attachments ?? [], { serverUrl: deps?.serverUrl });
        const fullText = lines ? `${msg.text || ''}\n\n${lines}`.trim() : (msg.text || '').trim();
        if (!fullText) return { ok: false, error: 'empty_outbound_message' };
        const cachedHook = sessionWebhooks.get(msg.channelId);
        if (cachedHook && cachedHook.expiresAt > Date.now()) {
          let okAll = true;
          for (const chunk of splitChannelMessage(fullText, 4000)) {
            try {
              const res = await fetchImpl(cachedHook.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(
                  msg.markdown
                    ? { msgtype: 'markdown', markdown: { title: 'IM.codes', text: chunk } }
                    : { msgtype: 'text', text: { content: chunk } },
                ),
                signal: AbortSignal.timeout(10_000),
              });
              if (!res.ok) okAll = false;
            } catch {
              okAll = false;
            }
          }
          if (okAll) return { ok: true };
        }
        let lastRes: DaemonChannelSendResult = { ok: true };
        for (const chunk of splitChannelMessage(fullText, 4000)) {
          lastRes = await postOpenApi(msg.channelId, 'sampleMarkdown', { title: 'IM.codes', text: chunk });
          if (!lastRes.ok) return lastRes;
        }
        return lastRes;
      },

      async sendApprovalCard(card: ChannelApprovalCard): Promise<DaemonChannelSendResult> {
        const title = card.projectName ? `IM.codes 审批 · ${card.projectName}` : 'IM.codes 审批确认';
        const text = formatChannelApprovalCardText(card);
        return postOpenApi(card.channelId, 'sampleActionCard2', {
          title,
          text,
          singleTitle: '请回复选项序号确认',
          singleURL: `imcodes://approval/${encodeURIComponent(card.token)}`,
        });
      },

      async testConnection() {
        try {
          await getToken(true);
          return { ok: true, message: 'DingTalk Stream token verified' };
        } catch (err) {
          return { ok: false, message: redact(err, secrets) };
        }
      },

      async stop() {
        stopped = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (ws) {
          try { ws.close(); } catch { /* ignore */ }
          ws = null;
        }
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.STOPPED);
      },
    };
  },
};
