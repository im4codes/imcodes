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
import { prepareChannelAttachments } from '../upload-helper.js';
import type {
  DaemonChannelInstance,
  DaemonChannelPlugin,
  DaemonChannelPluginDeps,
  DaemonChannelRuntimeCallbacks,
  DaemonChannelSendResult,
} from '../types.js';

const DINGTALK_OPENAPI_DEFAULT = 'https://api.dingtalk.com';
const DINGTALK_OAPI_DEFAULT = 'https://oapi.dingtalk.com';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const EXPIRED_CODES = new Set(['InvalidAuthentication', '40001', '40014', '88']);
const SESSION_WEBHOOK_TTL_MS = 10 * 60_000;

interface DingTalkConvMeta {
  sessionWebhook?: string;
  sessionWebhookExpiresAt?: number;
  conversationType?: '1' | '2';
  senderUserId?: string;
}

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
    const oapiBase = bot.config.apiBaseUrl ? apiBase : DINGTALK_OAPI_DEFAULT;
    const cacheKey = `${bot.botId}\0${clientId}\0${apiBase}`;
    const convMetaMap = new Map<string, DingTalkConvMeta>();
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
          void (async () => {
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
            if (channelId) {
              const prev = convMetaMap.get(channelId) ?? {};
              convMetaMap.set(channelId, {
                sessionWebhook: typeof payload.sessionWebhook === 'string' && payload.sessionWebhook.startsWith('http')
                  ? payload.sessionWebhook
                  : prev.sessionWebhook,
                sessionWebhookExpiresAt: typeof payload.sessionWebhookExpiredTime === 'number' && payload.sessionWebhookExpiredTime > Date.now()
                  ? payload.sessionWebhookExpiredTime
                  : (typeof payload.sessionWebhook === 'string' ? Date.now() + SESSION_WEBHOOK_TTL_MS : prev.sessionWebhookExpiresAt),
                conversationType: payload.conversationType === '1' || payload.conversationType === '2'
                  ? payload.conversationType
                  : prev.conversationType,
                senderUserId: senderId || prev.senderUserId,
              });
            }
            const contentObj = payload.content as Record<string, unknown> | undefined;
            const attachments: ChannelAttachment[] = [];
            const downloadCode = contentObj && typeof contentObj.downloadCode === 'string' && contentObj.downloadCode
              ? contentObj.downloadCode
              : undefined;
            if (downloadCode && robotCode) {
              const dl = await apiJsonPost('/v1.0/robot/messageFiles/download', { downloadCode, robotCode }).catch(() => null);
              const url = dl?.ok && typeof dl.json.downloadUrl === 'string' ? dl.json.downloadUrl : undefined;
              if (url) {
                const msgtype = typeof payload.msgtype === 'string' ? payload.msgtype : '';
                const name = typeof contentObj?.fileName === 'string' && contentObj.fileName
                  ? contentObj.fileName
                  : (msgtype === 'picture' ? 'dingtalk-image.png' : 'dingtalk-file');
                attachments.push({ name, url, ...(msgtype === 'picture' ? { mimeType: 'image/png' } : {}) });
              }
            }
            if (!channelId || !senderId || (!text && attachments.length === 0)) return;
            const cmd = parseChannelCommand(text);
            await callbacks.onInbound({
              pluginId: CHANNEL_BUILTIN_IDS.DINGTALK,
              botId: bot.botId,
              channelId,
              channelName: typeof payload.conversationTitle === 'string' ? payload.conversationTitle : undefined,
              senderId,
              senderName: typeof payload.senderNick === 'string' ? payload.senderNick : undefined,
              messageId: typeof payload.msgId === 'string' ? `dt:${payload.msgId}` : undefined,
              text: cmd.isCommand ? cmd.rest : text,
              ...(attachments.length > 0 ? { attachments } : {}),
              isCommand: cmd.isCommand,
              command: cmd.command,
              args: cmd.args,
            });
          })().catch(() => {});
          return;
        }

        if (frame.type === 'CALLBACK' && topic === '/v1.0/card/instances/callback') {
          // Protocol ACK marks receipt only — authoritative status is updated by server ask-card.ts after token claim.
          sendAck(messageId, { cardData: { cardParamMap: { status: 'pending', resultText: '已接收，正在确认...' } } });
          let payload: Record<string, unknown> = {};
          try {
            if (typeof frame.data === 'string') payload = JSON.parse(frame.data) as Record<string, unknown>;
          } catch { return; }
          const cardPrivateData = payload.cardPrivateData as { params?: Record<string, unknown> } | undefined;
          const params = cardPrivateData?.params ?? {};
          const token = typeof params.imcodesApprovalToken === 'string' && params.imcodesApprovalToken.trim()
            ? params.imcodesApprovalToken.trim()
            : (typeof payload.outTrackId === 'string' ? payload.outTrackId.trim() : '');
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
              raw: payload,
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

    const apiJsonPost = async (path: string, body: Record<string, unknown>): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const token = await getToken(attempt === 1);
        const res = await fetchImpl(`${apiBase}${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-acs-dingtalk-access-token': token,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        });
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const code = json.code !== undefined ? String(json.code) : '';
        if (attempt === 0 && (res.status === 401 || EXPIRED_CODES.has(code))) {
          tokenCache.delete(cacheKey);
          continue;
        }
        return { ok: res.ok && (!code || code === '0'), status: res.status, json };
      }
      throw new Error('dingtalk_token_retry_exhausted');
    };

    const postOpenApi = async (channelId: string, msgKey: string, msgParam: Record<string, unknown>): Promise<DaemonChannelSendResult> => {
      try {
        const meta = convMetaMap.get(channelId);
        const isSingle = meta?.conversationType === '1';
        const path = isSingle ? '/v1.0/robot/oToMessages/batchSend' : '/v1.0/robot/groupMessages/send';
        const payload = isSingle
          ? { msgKey, msgParam: JSON.stringify(msgParam), userIds: [meta?.senderUserId || channelId], robotCode }
          : { msgKey, msgParam: JSON.stringify(msgParam), openConversationId: channelId, robotCode };
        const res = await apiJsonPost(path, payload);
        if (!res.ok) return { ok: false, error: `dingtalk_api_${String(res.json.code ?? res.status)}` };
        return { ok: true, ...(typeof res.json.processQueryKey === 'string' ? { externalMessageId: res.json.processQueryKey } : {}) };
      } catch (err) {
        return { ok: false, error: redact(err, secrets) };
      }
    };

    const uploadMedia = async (file: { name: string; bytes: Buffer; mimeType: string }): Promise<{ kind: 'image' | 'file'; mediaId: string } | null> => {
      const kind: 'image' | 'file' = file.mimeType.startsWith('image/') ? 'image' : 'file';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const token = await getToken(attempt === 1);
        const form = new FormData();
        form.append('media', new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.name);
        const res = await fetchImpl(`${oapiBase}/media/upload?access_token=${encodeURIComponent(token)}&type=${kind}`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(15_000),
        });
        const json = (await res.json().catch(() => ({}))) as { errcode?: number; media_id?: string };
        const code = json.errcode !== undefined ? String(json.errcode) : '';
        if (attempt === 0 && (res.status === 401 || EXPIRED_CODES.has(code))) {
          tokenCache.delete(cacheKey);
          continue;
        }
        if (!res.ok || (json.errcode !== undefined && json.errcode !== 0) || !json.media_id) return null;
        return { kind, mediaId: json.media_id };
      }
      return null;
    };

    const postSessionWebhook = async (url: string, payload: Record<string, unknown>): Promise<boolean> => {
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        });
        const data = (await res.json().catch(() => ({}))) as { errcode?: number };
        return res.ok && (data.errcode === undefined || data.errcode === 0);
      } catch {
        return false;
      }
    };

    return {
      async sendOutbound(msg: ChannelOutboundMessage): Promise<DaemonChannelSendResult> {
        const prepared = prepareChannelAttachments(msg.attachments);
        const lines = formatChannelAttachmentLines(prepared.links, { serverUrl: deps?.serverUrl });
        const fullText = lines ? `${msg.text || ''}\n\n${lines}`.trim() : (msg.text || '').trim();
        if (!fullText && prepared.uploads.length === 0) {
          return { ok: false, error: prepared.unreadable.length > 0 ? 'attachment_unavailable' : 'empty_outbound_message' };
        }
        let lastRes: DaemonChannelSendResult = { ok: true };
        for (const f of prepared.uploads) {
          try {
            const up = await uploadMedia(f);
            if (!up) return { ok: false, error: 'dingtalk_media_upload_failed' };
            const ext = f.name.includes('.') ? f.name.split('.').pop()!.slice(0, 12) : 'bin';
            lastRes = up.kind === 'image'
              ? await postOpenApi(msg.channelId, 'sampleImageMsg', { photoURL: up.mediaId })
              : await postOpenApi(msg.channelId, 'sampleFile', { mediaId: up.mediaId, fileName: f.name, fileType: ext });
            if (!lastRes.ok) return lastRes;
          } catch (err) {
            return { ok: false, error: redact(err, secrets) };
          }
        }
        if (!fullText) return lastRes;
        const chunks = splitChannelMessage(fullText, 4000);
        let startIdx = 0;
        const meta = convMetaMap.get(msg.channelId);
        if (meta?.sessionWebhook && (meta.sessionWebhookExpiresAt ?? 0) > Date.now()) {
          for (; startIdx < chunks.length; startIdx += 1) {
            const payload = msg.markdown
              ? { msgtype: 'markdown', markdown: { title: 'IM.codes', text: chunks[startIdx] } }
              : { msgtype: 'text', text: { content: chunks[startIdx] } };
            if (!await postSessionWebhook(meta.sessionWebhook, payload)) break;
          }
          if (startIdx >= chunks.length) return { ok: true };
        }
        for (let i = startIdx; i < chunks.length; i += 1) {
          lastRes = await postOpenApi(msg.channelId, 'sampleMarkdown', { title: 'IM.codes', text: chunks[i] });
          if (!lastRes.ok) return lastRes;
        }
        return lastRes;
      },

      async sendApprovalCard(card: ChannelApprovalCard): Promise<DaemonChannelSendResult> {
        const meta = convMetaMap.get(card.channelId);
        const templateId = (bot.config.cardTemplateId ?? '').trim();
        if (templateId) {
          const spaceType = meta?.conversationType === '1' ? 'IM_ROBOT' : 'IM_GROUP';
          const buttons = card.options.slice(0, 6).map((opt, idx) => ({
            text: `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`.slice(0, 40),
            index: idx,
            recommended: card.recommendedIndex === idx,
            params: { imcodesApprovalToken: card.token, optionIndex: idx },
          }));
          try {
            const res = await apiJsonPost('/v1.0/card/instances/createAndDeliver', {
              cardTemplateId: templateId,
              outTrackId: card.token,
              callbackType: 'STREAM',
              openSpaceId: `dtv1.card//${spaceType}.${card.channelId}`,
              ...(meta?.conversationType === '1'
                ? { imRobotOpenSpaceModel: { supportForward: false } }
                : { imGroupOpenSpaceModel: { supportForward: false } }),
              cardData: {
                cardParamMap: {
                  title: card.projectName ? `IM.codes 审批 · ${card.projectName}` : 'IM.codes 审批确认',
                  question: card.question,
                  buttons: JSON.stringify(buttons),
                  status: 'pending',
                },
              },
            });
            if (res.ok) return { ok: true, externalMessageId: card.token };
          } catch { /* fall through to actionCard2 fallback */ }
        }
        const title = card.projectName ? `IM.codes 审批 · ${card.projectName}` : 'IM.codes 审批确认';
        return postOpenApi(card.channelId, 'sampleActionCard2', {
          title,
          text: formatChannelApprovalCardText(card),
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
