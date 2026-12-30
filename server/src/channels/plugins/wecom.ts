import { createHash } from 'node:crypto';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_LIMITS,
  CHANNEL_TRANSPORTS,
  formatChannelApprovalCardText,
  formatChannelAttachmentLines,
  parseChannelCommand,
  splitChannelMessage,
  type ChannelApprovalAction,
  type ChannelApprovalCard,
  type ChannelAttachment,
  type ChannelInboundEvent,
  type ChannelOutboundMessage,
} from '../../../../shared/channel-plugins.js';
import type {
  ChannelChallengeResult,
  ChannelSendResult,
  ChannelTestResult,
  ServerChannelPlugin,
  ServerChannelPluginContext,
} from '../types.js';
import { sanitizeChannelError } from '../security.js';
import {
  decryptWeComMessage,
  parseDecryptedWeComPayload,
  parseWeComEncryptedEnvelope,
  verifyWeComSignature,
  type WeComMessageFields,
} from './wecom-crypt.js';

const WECOM_API_DEFAULT = 'https://qyapi.weixin.qq.com';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const EXPIRED_ERRCODES = new Set([40001, 40014, 42001]);

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

export function resetWeComTokenCacheForTests(): void {
  tokenCache.clear();
}

function resolveApiBase(config: Record<string, string>): string {
  const override = (config.apiBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (override && (override.startsWith('http://') || override.startsWith('https://'))) return override;
  return WECOM_API_DEFAULT;
}

function getSecrets(config: Record<string, string>): string[] {
  return [config.corpSecret, config.token, config.encodingAesKey, config.webhookUrl].filter((v): v is string => Boolean(v && v.length >= 6));
}

function parseQueryParams(req: Request): URLSearchParams {
  try {
    return new URL(req.url).searchParams;
  } catch {
    return new URLSearchParams();
  }
}

export function parseWeComButtonKey(eventKey: string | undefined): { token: string; optionIndex: number } | null {
  if (!eventKey || !eventKey.startsWith('imca:')) return null;
  const parts = eventKey.split(':');
  if (parts.length !== 3) return null;
  const token = parts[1]!.trim();
  const optionIndex = Number(parts[2]);
  if (!token || !Number.isInteger(optionIndex) || optionIndex < 0) return null;
  return { token, optionIndex };
}

export function buildWeComApprovalTemplateCard(card: ChannelApprovalCard): Record<string, unknown> {
  const buttons = card.options.slice(0, 6).map((opt, idx) => ({
    text: `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`.slice(0, 20),
    style: card.recommendedIndex === idx ? 1 : 2,
    key: `imca:${card.token}:${idx}`.slice(0, 128),
  }));
  return {
    card_type: 'button_interaction',
    main_title: {
      title: 'IM.codes 审批确认',
      desc: [card.projectName, card.sessionLabel].filter(Boolean).join(' · ') || '请选择操作',
    },
    sub_title_text: card.question.slice(0, 160),
    button_list: buttons,
  };
}

async function getAccessToken(ctx: ServerChannelPluginContext, forceRefresh = false): Promise<string> {
  const corpId = (ctx.bot.config.corpId ?? '').trim();
  const corpSecret = (ctx.bot.config.corpSecret ?? '').trim();
  if (!corpId || !corpSecret) throw new Error('missing_wecom_credentials');
  const apiBase = resolveApiBase(ctx.bot.config);
  const secretHash = createHash('sha256').update(corpSecret).digest('hex').slice(0, 12);
  const cacheKey = `${ctx.bot.botId}\0${corpId}\0${secretHash}\0${apiBase}`;
  const cached = tokenCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) {
    return cached.token;
  }
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const res = await fetchImpl(
    `${apiBase}/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(corpSecret)}`,
    { method: 'GET', signal: AbortSignal.timeout(10_000) },
  );
  const data = (await res.json().catch(() => ({}))) as { errcode?: number; access_token?: string; expires_in?: number };
  if (!res.ok || (data.errcode !== undefined && data.errcode !== 0) || !data.access_token) {
    throw new Error(`wecom_auth_failed_${data.errcode ?? res.status}`);
  }
  const ttlMs = (typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 7200) * 1000;
  tokenCache.set(cacheKey, { token: data.access_token, expiresAt: Date.now() + ttlMs });
  return data.access_token;
}

async function wecomAuthorizedRequest(
  ctx: ServerChannelPluginContext,
  pathWithLeadingSlash: string,
  init: RequestInit,
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  const apiBase = resolveApiBase(ctx.bot.config);
  const corpId = (ctx.bot.config.corpId ?? '').trim();
  const corpSecret = (ctx.bot.config.corpSecret ?? '').trim();
  const secretHash = createHash('sha256').update(corpSecret).digest('hex').slice(0, 12);
  const fetchImpl = ctx.fetchImpl ?? fetch;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getAccessToken(ctx, attempt === 1);
    const sep = pathWithLeadingSlash.includes('?') ? '&' : '?';
    const res = await fetchImpl(`${apiBase}${pathWithLeadingSlash}${sep}access_token=${encodeURIComponent(token)}`, {
      ...init,
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const errcode = typeof json.errcode === 'number' ? json.errcode : undefined;
    if (attempt === 0 && (res.status === 401 || (errcode !== undefined && EXPIRED_ERRCODES.has(errcode)))) {
      tokenCache.delete(`${ctx.bot.botId}\0${corpId}\0${secretHash}\0${apiBase}`);
      continue;
    }
    return { ok: res.ok && (errcode === undefined || errcode === 0), status: res.status, json };
  }
  throw new Error('wecom_token_retry_exhausted');
}

function decryptInboundFields(rawBody: string, ctx: ServerChannelPluginContext): WeComMessageFields | null {
  const encrypt = parseWeComEncryptedEnvelope(rawBody);
  const aesKey = (ctx.bot.config.encodingAesKey ?? '').trim();
  const corpId = (ctx.bot.config.corpId ?? '').trim();
  if (!encrypt || !aesKey) return null;
  try {
    const plain = decryptWeComMessage(encrypt, aesKey, corpId);
    return parseDecryptedWeComPayload(plain);
  } catch {
    return null;
  }
}

export const wecomChannelPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.WECOM,
    name: 'WeCom (Enterprise WeChat)',
    category: CHANNEL_CATEGORIES.IM,
    transports: [CHANNEL_TRANSPORTS.WEBHOOK, CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    defaultTransport: CHANNEL_TRANSPORTS.WEBHOOK,
    builtin: true,
    maxMessageLength: 2048,
    supportsThreadedReplies: false,
    supportsMarkdown: true,
    supportsApprovalCards: true,
    supportsAttachments: true,
    configFields: [
      {
        key: 'corpId',
        labelKey: 'channels.field_wecom_corp_id',
        labelFallback: 'Corp ID',
        type: CHANNEL_FIELD_TYPES.STRING,
        requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
      },
      {
        key: 'agentId',
        labelKey: 'channels.field_wecom_agent_id',
        labelFallback: 'Agent ID',
        type: CHANNEL_FIELD_TYPES.STRING,
        requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
      },
      {
        key: 'corpSecret',
        labelKey: 'channels.field_wecom_corp_secret',
        labelFallback: 'App Secret',
        type: CHANNEL_FIELD_TYPES.SECRET,
        requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
      },
      {
        key: 'token',
        labelKey: 'channels.field_wecom_token',
        labelFallback: 'Callback Token',
        type: CHANNEL_FIELD_TYPES.SECRET,
        requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
      },
      {
        key: 'encodingAesKey',
        labelKey: 'channels.field_wecom_aes_key',
        labelFallback: 'EncodingAESKey',
        type: CHANNEL_FIELD_TYPES.SECRET,
        requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
      },
      {
        key: 'webhookUrl',
        labelKey: 'channels.field_webhook_url',
        labelFallback: 'Group Robot Webhook URL',
        type: CHANNEL_FIELD_TYPES.URL,
        requiredForTransports: [CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
      },
    ],
  },

  async handleChallenge(req: Request, _rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelChallengeResult | null> {
    if (req.method !== 'GET') return null;
    const qs = parseQueryParams(req);
    const echostr = qs.get('echostr');
    if (!echostr) return null;
    const signature = qs.get('msg_signature');
    const timestamp = qs.get('timestamp');
    const nonce = qs.get('nonce');
    const token = (ctx.bot.config.token ?? '').trim();
    const aesKey = (ctx.bot.config.encodingAesKey ?? '').trim();
    const corpId = (ctx.bot.config.corpId ?? '').trim();
    if (!verifyWeComSignature(token, timestamp, nonce, echostr, signature)) {
      return { handled: true, status: 401, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'invalid signature' };
    }
    try {
      const plain = decryptWeComMessage(echostr, aesKey, corpId);
      // Official WeCom callback requires raw plain-text echostr (NOT JSON).
      return {
        handled: true,
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: plain,
      };
    } catch {
      return { handled: true, status: 401, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'decrypt failed' };
    }
  },

  async verifyInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean> {
    const qs = parseQueryParams(req);
    const signature = qs.get('msg_signature');
    const timestamp = qs.get('timestamp');
    const nonce = qs.get('nonce');
    const encrypt = parseWeComEncryptedEnvelope(rawBody);
    const token = (ctx.bot.config.token ?? '').trim();
    if (!timestamp || !nonce || !encrypt || !token || !signature) return false;
    const tsSec = Number.parseInt(timestamp, 10);
    if (!Number.isFinite(tsSec) || Math.abs(Date.now() / 1000 - tsSec) > 300) return false;
    return verifyWeComSignature(token, timestamp, nonce, encrypt, signature);
  },

  async normalizeApprovalAction(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelApprovalAction | null> {
    const fields = decryptInboundFields(rawBody, ctx);
    if (!fields) return null;
    const msgType = fields.msgType?.toLowerCase();
    const event = fields.event?.toLowerCase();
    if (msgType !== 'event' || event !== 'template_card_event') return null;
    const eventKey = fields.eventKey ?? fields.optionId;
    const parsed = parseWeComButtonKey(eventKey);
    if (!parsed) return null;
    const senderId = fields.fromUserName ?? '';
    if (!senderId) return null;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.WECOM,
      botId: ctx.bot.botId,
      channelId: senderId,
      senderId,
      ...(fields.msgId ? { messageId: `wc:${fields.msgId}` } : {}),
      token: parsed.token,
      optionIndex: parsed.optionIndex,
      raw: fields.raw,
    };
  },

  async normalizeInbound(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null> {
    const fields = decryptInboundFields(rawBody, ctx);
    if (!fields) return null;
    const msgType = (fields.msgType ?? '').toLowerCase();
    if (msgType === 'event') return null;
    const senderId = fields.fromUserName ?? '';
    if (!senderId) return null;
    const attachments: ChannelAttachment[] = [];
    let text = '';
    if (msgType === 'text') {
      text = fields.content ?? '';
    } else if (msgType === 'image' || msgType === 'file' || msgType === 'voice') {
      const mediaId = fields.mediaId;
      const picUrl = fields.picUrl;
      const apiBase = resolveApiBase(ctx.bot.config);
      const tokenHint = mediaId && ctx.bot.config.corpId && ctx.bot.config.corpSecret
        ? await getAccessToken(ctx).catch(() => undefined)
        : undefined;
      attachments.push({
        name: fields.fileName ?? (msgType === 'image' ? 'wecom-image.jpg' : (msgType === 'voice' ? 'wecom-voice.amr' : 'wecom-file')),
        ...(picUrl
          ? { url: picUrl }
          : (mediaId && tokenHint
              ? { url: `${apiBase}/cgi-bin/media/get?access_token=${encodeURIComponent(tokenHint)}&media_id=${encodeURIComponent(mediaId)}` }
              : {})),
      });
    }
    if (!text.trim() && attachments.length === 0) return null;
    const cmd = parseChannelCommand(text);
    return {
      pluginId: CHANNEL_BUILTIN_IDS.WECOM,
      botId: ctx.bot.botId,
      channelId: senderId,
      senderId,
      ...(fields.msgId ? { messageId: `wc:${fields.msgId}` } : {}),
      text: cmd.isCommand ? cmd.rest : text,
      ...(attachments.length > 0 ? { attachments } : {}),
      isCommand: cmd.isCommand,
      ...(cmd.command ? { command: cmd.command } : {}),
      ...(cmd.args ? { args: cmd.args } : {}),
      raw: fields.raw,
    };
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const secrets = getSecrets(ctx.bot.config);
    const fetchImpl = ctx.fetchImpl ?? fetch;

    const uploadables: Array<{ name: string; bytes: Buffer; mimeType: string }> = [];
    const linkable: ChannelAttachment[] = [];
    for (const att of (msg.attachments ?? []).slice(0, CHANNEL_LIMITS.MAX_ATTACHMENTS)) {
      if (att.contentBase64) {
        const bytes = Buffer.from(att.contentBase64, 'base64');
        if (bytes.byteLength > 0 && bytes.byteLength <= CHANNEL_LIMITS.MAX_ATTACHMENT_BYTES) {
          uploadables.push({ name: att.name || 'attachment', bytes, mimeType: att.mimeType || 'application/octet-stream' });
        }
      } else if (att.url || att.cloudDocId) {
        linkable.push(att);
      }
    }
    const lines = formatChannelAttachmentLines(linkable, { serverUrl: ctx.serverUrl });
    const fullText = lines ? `${msg.text || ''}\n\n${lines}`.trim() : (msg.text || '').trim();

    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      const webhookUrl = (ctx.bot.config.webhookUrl ?? '').trim();
      if (!webhookUrl) return { ok: false, error: 'missing_webhook_url' };
      try {
        for (const f of uploadables) {
          const keyMatch = webhookUrl.match(/[?&]key=([^&]+)/);
          if (keyMatch) {
            const uploadUrl = `${resolveApiBase(ctx.bot.config)}/cgi-bin/webhook/upload_media?key=${keyMatch[1]}&type=file`;
            const form = new FormData();
            form.append('media', new Blob([new Uint8Array(f.bytes)], { type: f.mimeType }), f.name);
            const upRes = await fetchImpl(uploadUrl, { method: 'POST', body: form, signal: AbortSignal.timeout(15_000) });
            const upJson = (await upRes.json().catch(() => ({}))) as { errcode?: number; media_id?: string };
            if (upRes.ok && upJson.media_id) {
              await fetchImpl(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ msgtype: 'file', file: { media_id: upJson.media_id } }),
                signal: AbortSignal.timeout(10_000),
              });
            }
          }
        }
        if (!fullText) return uploadables.length > 0 ? { ok: true } : { ok: false, error: 'empty_outbound_message' };
        for (const chunk of splitChannelMessage(fullText, 2048)) {
          const payload = msg.markdown
            ? { msgtype: 'markdown', markdown: { content: chunk } }
            : { msgtype: 'text', text: { content: chunk } };
          const res = await fetchImpl(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10_000),
          });
          const data = (await res.json().catch(() => ({}))) as { errcode?: number };
          if (!res.ok || (data.errcode !== undefined && data.errcode !== 0)) {
            return { ok: false, error: `wecom_webhook_${data.errcode ?? res.status}` };
          }
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: sanitizeChannelError(err, secrets) };
      }
    }

    const agentId = Number.parseInt((ctx.bot.config.agentId ?? '').trim(), 10);
    if (!Number.isFinite(agentId)) return { ok: false, error: 'missing_wecom_agent_id' };
    try {
      let lastId: string | undefined;
      for (const f of uploadables) {
        const mediaType = f.mimeType.startsWith('image/') ? 'image' : 'file';
        const form = new FormData();
        form.append('media', new Blob([new Uint8Array(f.bytes)], { type: f.mimeType }), f.name);
        const up = await wecomAuthorizedRequest(ctx, `/cgi-bin/media/upload?type=${mediaType}`, {
          method: 'POST',
          body: form,
        });
        const mediaId = typeof up.json.media_id === 'string' ? up.json.media_id : '';
        if (up.ok && mediaId) {
          const sendMedia = await wecomAuthorizedRequest(ctx, '/cgi-bin/message/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              touser: msg.channelId,
              msgtype: mediaType,
              agentid: agentId,
              [mediaType]: { media_id: mediaId },
            }),
          });
          if (!sendMedia.ok) return { ok: false, error: `wecom_api_${String(sendMedia.json.errcode ?? sendMedia.status)}` };
          if (typeof sendMedia.json.msgid === 'string') lastId = sendMedia.json.msgid;
        }
      }
      if (!fullText) return uploadables.length > 0 ? { ok: true, ...(lastId ? { externalMessageId: lastId } : {}) } : { ok: false, error: 'empty_outbound_message' };
      for (const chunk of splitChannelMessage(fullText, 2048)) {
        const body = msg.markdown
          ? { touser: msg.channelId, msgtype: 'markdown', agentid: agentId, markdown: { content: chunk } }
          : { touser: msg.channelId, msgtype: 'text', agentid: agentId, text: { content: chunk } };
        const res = await wecomAuthorizedRequest(ctx, '/cgi-bin/message/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) return { ok: false, error: `wecom_api_${String(res.json.errcode ?? res.status)}` };
        if (typeof res.json.msgid === 'string') lastId = res.json.msgid;
      }
      return { ok: true, ...(lastId ? { externalMessageId: lastId } : {}) };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, secrets) };
    }
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      return this.sendOutbound(
        {
          pluginId: CHANNEL_BUILTIN_IDS.WECOM,
          botId: card.botId,
          channelId: card.channelId,
          text: formatChannelApprovalCardText(card),
        },
        ctx,
      );
    }
    const agentId = Number.parseInt((ctx.bot.config.agentId ?? '').trim(), 10);
    if (!Number.isFinite(agentId)) return { ok: false, error: 'missing_wecom_agent_id' };
    try {
      const res = await wecomAuthorizedRequest(ctx, '/cgi-bin/message/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          touser: card.channelId,
          msgtype: 'template_card',
          agentid: agentId,
          template_card: buildWeComApprovalTemplateCard(card),
        }),
      });
      if (!res.ok) return { ok: false, error: `wecom_api_${String(res.json.errcode ?? res.status)}` };
      return { ok: true, ...(typeof res.json.msgid === 'string' ? { externalMessageId: res.json.msgid } : {}) };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, getSecrets(ctx.bot.config)) };
    }
  },

  async acknowledgeAction(action: ChannelApprovalAction, text: string, ctx: ServerChannelPluginContext): Promise<void> {
    if (!text.trim()) return;
    await this.sendOutbound(
      {
        pluginId: CHANNEL_BUILTIN_IDS.WECOM,
        botId: ctx.bot.botId,
        channelId: action.channelId,
        text,
      },
      ctx,
    );
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      return ctx.bot.config.webhookUrl
        ? { ok: true, message: 'WeCom group robot webhook configured' }
        : { ok: false, message: 'Missing webhookUrl' };
    }
    try {
      await getAccessToken(ctx, true);
      return { ok: true, message: 'WeCom access_token verified' };
    } catch (err) {
      return { ok: false, message: sanitizeChannelError(err, getSecrets(ctx.bot.config)) };
    }
  },
};
