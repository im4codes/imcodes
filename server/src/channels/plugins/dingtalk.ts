import { createHmac } from 'node:crypto';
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
  ChannelSendResult,
  ChannelTestResult,
  ServerChannelPlugin,
  ServerChannelPluginContext,
} from '../types.js';
import { sanitizeChannelError, timingSafeStringEqual } from '../security.js';

const DINGTALK_OPENAPI_DEFAULT = 'https://api.dingtalk.com';
const DINGTALK_OAPI_DEFAULT = 'https://oapi.dingtalk.com';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const SESSION_WEBHOOK_TTL_MS = 10 * 60_000;
const EXPIRED_ERROR_CODES = new Set(['InvalidAuthentication', '40001', '40014', '88']);

interface DingTalkConversationMeta {
  sessionWebhook?: string;
  sessionWebhookExpiresAt?: number;
  conversationType?: '1' | '2';
  senderUserId?: string;
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();
const conversationCache = new Map<string, DingTalkConversationMeta>();

export function resetDingTalkTokenCacheForTests(): void {
  tokenCache.clear();
  conversationCache.clear();
}

export function resolveDingTalkApiBase(config: Record<string, string>): string {
  const override = (config.apiBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (override && (override.startsWith('http://') || override.startsWith('https://'))) return override;
  return DINGTALK_OPENAPI_DEFAULT;
}

function resolveDingTalkOapiBase(config: Record<string, string>): string {
  const override = (config.apiBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (override && (override.startsWith('http://') || override.startsWith('https://'))) return override;
  return DINGTALK_OAPI_DEFAULT;
}

export function signDingTalkTimestamp(secret: string, timestampMs: string): string {
  return createHmac('sha256', secret).update(`${timestampMs}\n${secret}`, 'utf8').digest('base64');
}

export function verifyDingTalkSignature(
  timestampHeader: string | null | undefined,
  signHeader: string | null | undefined,
  secret: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!timestampHeader || !signHeader || !secret) return false;
  const tsMs = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > 5 * 60_000) return false;
  const expected = signDingTalkTimestamp(secret, timestampHeader);
  return timingSafeStringEqual(signHeader.trim(), expected);
}

export function appendDingTalkWebhookSign(webhookUrl: string, secret?: string, nowMs = Date.now()): string {
  const trimmedSecret = (secret ?? '').trim();
  if (!trimmedSecret) return webhookUrl;
  const ts = String(nowMs);
  const sign = encodeURIComponent(signDingTalkTimestamp(trimmedSecret, ts));
  const sep = webhookUrl.includes('?') ? '&' : '?';
  return `${webhookUrl}${sep}timestamp=${ts}&sign=${sign}`;
}

export function buildDingTalkApprovalCardPayload(card: ChannelApprovalCard): Record<string, unknown> {
  const title = card.projectName ? `IM.codes 审批 · ${card.projectName}` : 'IM.codes 审批确认';
  const lines = [
    `### ${title}`,
    '',
    card.question,
    '',
    ...card.options.map((opt, idx) => {
      const mark = card.recommendedIndex === idx ? ' **(推荐)**' : '';
      return `${idx + 1}. ${opt}${mark}`;
    }),
    '',
    '> 回复选项序号（如 `1`）或点击按钮完成确认。',
  ];
  const btns = card.options.slice(0, 6).map((opt, idx) => ({
    title: `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`.slice(0, 40),
    actionURL: `imcodes://approval/${encodeURIComponent(card.token)}/${idx}`,
  }));
  return {
    msgtype: 'actionCard',
    actionCard: {
      title,
      text: lines.join('\n'),
      btnOrientation: '0',
      btns,
    },
  };
}

export function buildDingTalkInteractiveCardPayload(
  card: ChannelApprovalCard,
  opts: { callbackType: 'STREAM' | 'HTTP'; conversationType?: '1' | '2'; templateId: string },
): Record<string, unknown> {
  const spaceType = opts.conversationType === '1' ? 'IM_ROBOT' : 'IM_GROUP';
  const buttons = card.options.slice(0, 6).map((opt, idx) => ({
    text: `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`.slice(0, 40),
    index: idx,
    recommended: card.recommendedIndex === idx,
    params: { imcodesApprovalToken: card.token, optionIndex: idx },
  }));
  return {
    cardTemplateId: opts.templateId,
    outTrackId: card.token,
    callbackType: opts.callbackType,
    openSpaceId: `dtv1.card//${spaceType}.${card.channelId}`,
    ...(opts.conversationType === '1'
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
  };
}

async function resolveDingTalkDownloadUrl(
  ctx: ServerChannelPluginContext,
  downloadCode: string,
  robotCode: string,
): Promise<string | undefined> {
  if (!downloadCode || !robotCode) return undefined;
  try {
    const res = await dingtalkAuthorizedRequest(ctx, '/v1.0/robot/messageFiles/download', { downloadCode, robotCode });
    return res.ok && typeof res.json.downloadUrl === 'string' && res.json.downloadUrl
      ? res.json.downloadUrl
      : undefined;
  } catch {
    return undefined;
  }
}

async function uploadDingTalkMedia(
  ctx: ServerChannelPluginContext,
  file: { name: string; bytes: Buffer; mimeType: string },
): Promise<{ kind: 'image' | 'file'; mediaId: string } | null> {
  const oapiBase = resolveDingTalkOapiBase(ctx.bot.config);
  const apiBase = resolveDingTalkApiBase(ctx.bot.config);
  const clientId = (ctx.bot.config.clientId ?? ctx.bot.config.appKey ?? '').trim();
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const kind: 'image' | 'file' = file.mimeType.startsWith('image/') ? 'image' : 'file';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getAccessToken(ctx, attempt === 1);
    const form = new FormData();
    form.append('media', new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.name);
    const res = await fetchImpl(`${oapiBase}/media/upload?access_token=${encodeURIComponent(token)}&type=${kind}`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as { errcode?: number; media_id?: string };
    const code = json.errcode !== undefined ? String(json.errcode) : '';
    if (attempt === 0 && (res.status === 401 || EXPIRED_ERROR_CODES.has(code))) {
      tokenCache.delete(`${ctx.bot.botId}\0${clientId}\0${apiBase}`);
      continue;
    }
    if (!res.ok || (json.errcode !== undefined && json.errcode !== 0) || !json.media_id) return null;
    return { kind, mediaId: json.media_id };
  }
  return null;
}

async function sendDingTalkOpenApiMessage(
  ctx: ServerChannelPluginContext,
  channelId: string,
  msgKey: string,
  msgParam: Record<string, unknown>,
  meta?: DingTalkConversationMeta,
): Promise<ChannelSendResult> {
  const robotCode = (ctx.bot.config.robotCode ?? ctx.bot.config.clientId ?? ctx.bot.config.appKey ?? '').trim();
  if (!robotCode) return { ok: false, error: 'missing_dingtalk_robot_code' };
  const isSingleChat = meta?.conversationType === '1';
  const path = isSingleChat ? '/v1.0/robot/oToMessages/batchSend' : '/v1.0/robot/groupMessages/send';
  const body = isSingleChat
    ? { robotCode, userIds: [meta?.senderUserId || channelId], msgKey, msgParam: JSON.stringify(msgParam) }
    : { robotCode, openConversationId: channelId, msgKey, msgParam: JSON.stringify(msgParam) };
  const res = await dingtalkAuthorizedRequest(ctx, path, body);
  if (!res.ok) return { ok: false, error: `dingtalk_api_${String(res.json.code ?? res.status)}` };
  return { ok: true, ...(typeof res.json.processQueryKey === 'string' ? { externalMessageId: res.json.processQueryKey } : {}) };
}

async function postSessionWebhook(
  fetchImpl: typeof fetch,
  url: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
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
}

function getSecrets(config: Record<string, string>): string[] {
  return [config.clientSecret, config.appSecret, config.webhookSecret, config.webhookUrl].filter((v): v is string => Boolean(v && v.length >= 6));
}

async function getAccessToken(ctx: ServerChannelPluginContext, forceRefresh = false): Promise<string> {
  const clientId = (ctx.bot.config.clientId ?? ctx.bot.config.appKey ?? '').trim();
  const clientSecret = (ctx.bot.config.clientSecret ?? ctx.bot.config.appSecret ?? '').trim();
  if (!clientId || !clientSecret) throw new Error('missing_dingtalk_credentials');
  const apiBase = resolveDingTalkApiBase(ctx.bot.config);
  const cacheKey = `${ctx.bot.botId}\0${clientId}\0${apiBase}`;
  const cached = tokenCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) {
    return cached.token;
  }
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const res = await fetchImpl(`${apiBase}/v1.0/oauth2/accessToken`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as {
    accessToken?: string;
    expireIn?: number;
    code?: string;
  };
  if (!res.ok || !data.accessToken) {
    throw new Error(`dingtalk_auth_failed_${data.code ?? res.status}`);
  }
  const ttlMs = (typeof data.expireIn === 'number' && data.expireIn > 0 ? data.expireIn : 7200) * 1000;
  tokenCache.set(cacheKey, { token: data.accessToken, expiresAt: Date.now() + ttlMs });
  return data.accessToken;
}

async function dingtalkAuthorizedRequest(
  ctx: ServerChannelPluginContext,
  path: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  const apiBase = resolveDingTalkApiBase(ctx.bot.config);
  const clientId = (ctx.bot.config.clientId ?? ctx.bot.config.appKey ?? '').trim();
  const fetchImpl = ctx.fetchImpl ?? fetch;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getAccessToken(ctx, attempt === 1);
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
    if (attempt === 0 && (res.status === 401 || EXPIRED_ERROR_CODES.has(code))) {
      tokenCache.delete(`${ctx.bot.botId}\0${clientId}\0${apiBase}`);
      continue;
    }
    return { ok: res.ok && (!code || code === '0'), status: res.status, json };
  }
  throw new Error('dingtalk_token_retry_exhausted');
}

function parseJsonBody(rawBody: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export const dingtalkChannelPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.DINGTALK,
    name: 'DingTalk',
    category: CHANNEL_CATEGORIES.IM,
    transports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK, CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    defaultTransport: CHANNEL_TRANSPORTS.LONG_CONN,
    builtin: true,
    maxMessageLength: 4000,
    supportsThreadedReplies: false,
    supportsMarkdown: true,
    supportsApprovalCards: true,
    supportsAttachments: true,
    configFields: [
      { key: 'clientId', labelKey: 'channels.field_dingtalk_client_id', labelFallback: 'Client ID (AppKey)', type: CHANNEL_FIELD_TYPES.STRING, requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK] },
      { key: 'clientSecret', labelKey: 'channels.field_dingtalk_client_secret', labelFallback: 'Client Secret (AppSecret)', type: CHANNEL_FIELD_TYPES.SECRET, requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK] },
      { key: 'robotCode', labelKey: 'channels.field_dingtalk_robot_code', labelFallback: 'Robot Code', type: CHANNEL_FIELD_TYPES.STRING },
      { key: 'cardTemplateId', labelKey: 'channels.field_dingtalk_card_template_id', labelFallback: 'Interactive Card Template ID', type: CHANNEL_FIELD_TYPES.STRING, helpKey: 'channels.help_dingtalk_card_template_id', helpFallback: 'Optional published interactive card template ID expecting cardParamMap {title, question, buttons, status, resultText} and button callback params {imcodesApprovalToken, optionIndex}. Leave empty to use numbered reply cards.' },
      { key: 'webhookUrl', labelKey: 'channels.field_webhook_url', labelFallback: 'Custom Group Robot Webhook URL', type: CHANNEL_FIELD_TYPES.URL, requiredForTransports: [CHANNEL_TRANSPORTS.OUTBOUND_ONLY] },
      { key: 'webhookSecret', labelKey: 'channels.field_webhook_secret', labelFallback: 'Custom Robot Signing Secret', type: CHANNEL_FIELD_TYPES.SECRET },
    ],
  },

  async verifyInbound(req: Request, _rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean> {
    const secret = (ctx.bot.config.clientSecret ?? ctx.bot.config.appSecret ?? ctx.bot.config.webhookSecret ?? '').trim();
    const ts = req.headers.get('timestamp');
    const sign = req.headers.get('sign');
    return verifyDingTalkSignature(ts, sign, secret);
  },

  async normalizeApprovalAction(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelApprovalAction | null> {
    const body = parseJsonBody(rawBody);
    if (!body) return null;
    const cardData = body.cardPrivateData as { params?: Record<string, unknown> } | undefined;
    const params = cardData?.params ?? (body.actionValue as Record<string, unknown> | undefined);
    if (!params) return null;
    const token = (
      typeof params.imcodesApprovalToken === 'string' && params.imcodesApprovalToken.trim()
        ? params.imcodesApprovalToken.trim()
        : (typeof body.outTrackId === 'string' ? body.outTrackId.trim() : '')
    );
    const optionIndex = typeof params.optionIndex === 'number' ? params.optionIndex : Number(params.optionIndex);
    const channelId = typeof body.spaceId === 'string'
      ? body.spaceId
      : (typeof body.conversationId === 'string' ? body.conversationId : '');
    const senderId = typeof body.userId === 'string'
      ? body.userId
      : (typeof body.senderStaffId === 'string' ? body.senderStaffId : '');
    if (!token || !Number.isInteger(optionIndex) || optionIndex < 0 || !channelId || !senderId) return null;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.DINGTALK,
      botId: ctx.bot.botId,
      channelId,
      senderId,
      token,
      optionIndex,
      raw: body,
    };
  },

  async normalizeInbound(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null> {
    const body = parseJsonBody(rawBody);
    if (!body) return null;
    if (body.senderType === 'bot' || body.isBot === true) return null;
    const channelId = typeof body.conversationId === 'string' ? body.conversationId : '';
    const senderId = typeof body.senderStaffId === 'string' && body.senderStaffId
      ? body.senderStaffId
      : (typeof body.senderId === 'string' ? body.senderId : '');
    if (!channelId || !senderId) return null;

    const convKey = `${ctx.bot.botId}\0${channelId}`;
    const prevMeta = conversationCache.get(convKey) ?? {};
    const convType = body.conversationType === '1' || body.conversationType === '2'
      ? body.conversationType
      : prevMeta.conversationType;
    const sessionWebhook = typeof body.sessionWebhook === 'string' && body.sessionWebhook.startsWith('http')
      ? body.sessionWebhook
      : prevMeta.sessionWebhook;
    const sessionWebhookExpiresAt = typeof body.sessionWebhookExpiredTime === 'number' && body.sessionWebhookExpiredTime > Date.now()
      ? body.sessionWebhookExpiredTime
      : (typeof body.sessionWebhook === 'string' ? Date.now() + SESSION_WEBHOOK_TTL_MS : prevMeta.sessionWebhookExpiresAt);
    conversationCache.set(convKey, {
      sessionWebhook,
      sessionWebhookExpiresAt,
      conversationType: convType,
      senderUserId: senderId,
    });

    const textObj = body.text as { content?: unknown } | undefined;
    const contentObj = body.content as Record<string, unknown> | undefined;
    const text = typeof textObj?.content === 'string' ? textObj.content.trim() : '';
    const attachments: ChannelAttachment[] = [];
    const downloadCode = contentObj && typeof contentObj.downloadCode === 'string' && contentObj.downloadCode
      ? contentObj.downloadCode
      : undefined;
    if (downloadCode) {
      const robotCode = (ctx.bot.config.robotCode ?? ctx.bot.config.clientId ?? ctx.bot.config.appKey ?? '').trim();
      const url = await resolveDingTalkDownloadUrl(ctx, downloadCode, robotCode);
      const msgtype = typeof body.msgtype === 'string' ? body.msgtype : '';
      const name = typeof contentObj?.fileName === 'string' && contentObj.fileName
        ? contentObj.fileName
        : (msgtype === 'picture' ? 'dingtalk-image.png' : 'dingtalk-file');
      if (url) {
        attachments.push({ name, url, ...(msgtype === 'picture' ? { mimeType: 'image/png' } : {}) });
      }
    }
    if (!text && attachments.length === 0) return null;
    const cmd = parseChannelCommand(text);
    const msgId = typeof body.msgId === 'string' ? `dt:${body.msgId}` : undefined;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.DINGTALK,
      botId: ctx.bot.botId,
      channelId,
      ...(typeof body.conversationTitle === 'string' ? { channelName: body.conversationTitle } : {}),
      senderId,
      ...(typeof body.senderNick === 'string' ? { senderName: body.senderNick } : {}),
      ...(msgId ? { messageId: msgId } : {}),
      text: cmd.isCommand ? cmd.rest : text,
      ...(attachments.length > 0 ? { attachments } : {}),
      isCommand: cmd.isCommand,
      ...(cmd.command ? { command: cmd.command } : {}),
      ...(cmd.args ? { args: cmd.args } : {}),
      raw: body,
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
    if (!fullText && uploadables.length === 0) {
      return { ok: false, error: msg.attachments?.length ? 'attachment_unavailable' : 'empty_outbound_message' };
    }

    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      if (uploadables.length > 0 && !fullText) return { ok: false, error: 'attachment_unavailable' };
      const baseWebhook = (ctx.bot.config.webhookUrl ?? '').trim();
      if (!baseWebhook) return { ok: false, error: 'missing_webhook_url' };
      const signedUrl = appendDingTalkWebhookSign(baseWebhook, ctx.bot.config.webhookSecret);
      try {
        for (const chunk of splitChannelMessage(fullText, 4000)) {
          const payload = msg.markdown
            ? { msgtype: 'markdown', markdown: { title: 'IM.codes', text: chunk } }
            : { msgtype: 'text', text: { content: chunk } };
          if (!await postSessionWebhook(fetchImpl, signedUrl, payload)) {
            return { ok: false, error: 'dingtalk_webhook_failed' };
          }
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: sanitizeChannelError(err, secrets) };
      }
    }

    const meta = conversationCache.get(`${ctx.bot.botId}\0${msg.channelId}`);
    try {
      let lastRes: ChannelSendResult = { ok: true };
      for (const file of uploadables) {
        const up = await uploadDingTalkMedia(ctx, file);
        if (!up) return { ok: false, error: 'dingtalk_media_upload_failed' };
        const ext = file.name.includes('.') ? file.name.split('.').pop()!.slice(0, 12) : 'bin';
        lastRes = up.kind === 'image'
          ? await sendDingTalkOpenApiMessage(ctx, msg.channelId, 'sampleImageMsg', { photoURL: up.mediaId }, meta)
          : await sendDingTalkOpenApiMessage(ctx, msg.channelId, 'sampleFile', { mediaId: up.mediaId, fileName: file.name, fileType: ext }, meta);
        if (!lastRes.ok) return lastRes;
      }
      if (!fullText) return lastRes;

      // Prefer live sessionWebhook; on first HTTP/business failure, fall back sequentially from the failed chunk only.
      const chunks = splitChannelMessage(fullText, 4000);
      let startIdx = 0;
      if (meta?.sessionWebhook && (meta.sessionWebhookExpiresAt ?? 0) > Date.now()) {
        for (; startIdx < chunks.length; startIdx += 1) {
          const payload = msg.markdown
            ? { msgtype: 'markdown', markdown: { title: 'IM.codes', text: chunks[startIdx] } }
            : { msgtype: 'text', text: { content: chunks[startIdx] } };
          if (!await postSessionWebhook(fetchImpl, meta.sessionWebhook, payload)) break;
        }
        if (startIdx >= chunks.length) return { ok: true };
      }

      for (let i = startIdx; i < chunks.length; i += 1) {
        lastRes = await sendDingTalkOpenApiMessage(ctx, msg.channelId, 'sampleMarkdown', { title: 'IM.codes', text: chunks[i] }, meta);
        if (!lastRes.ok) return lastRes;
      }
      return lastRes;
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, secrets) };
    }
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      const baseWebhook = (ctx.bot.config.webhookUrl ?? '').trim();
      if (!baseWebhook) return { ok: false, error: 'missing_webhook_url' };
      const signedUrl = appendDingTalkWebhookSign(baseWebhook, ctx.bot.config.webhookSecret);
      const fetchImpl = ctx.fetchImpl ?? fetch;
      try {
        const ok = await postSessionWebhook(fetchImpl, signedUrl, buildDingTalkApprovalCardPayload(card));
        return ok ? { ok: true } : { ok: false, error: 'dingtalk_webhook_failed' };
      } catch (err) {
        return { ok: false, error: sanitizeChannelError(err, getSecrets(ctx.bot.config)) };
      }
    }
    const meta = conversationCache.get(`${ctx.bot.botId}\0${card.channelId}`);
    const templateId = (ctx.bot.config.cardTemplateId ?? '').trim();
    try {
      if (templateId) {
        const cardPayload = buildDingTalkInteractiveCardPayload(card, {
          callbackType: ctx.bot.transport === CHANNEL_TRANSPORTS.LONG_CONN ? 'STREAM' : 'HTTP',
          conversationType: meta?.conversationType,
          templateId,
        });
        const res = await dingtalkAuthorizedRequest(ctx, '/v1.0/card/instances/createAndDeliver', cardPayload);
        if (res.ok) return { ok: true, externalMessageId: card.token };
      }
      // Numbered actionCard fallback when no published interactive cardTemplateId is configured (or create fails).
      return sendDingTalkOpenApiMessage(ctx, card.channelId, 'sampleActionCard2', {
        title: card.projectName ? `IM.codes 审批 · ${card.projectName}` : 'IM.codes 审批确认',
        text: formatChannelApprovalCardText(card),
        singleTitle: '请回复选项序号确认',
        singleURL: `imcodes://approval/${encodeURIComponent(card.token)}`,
      }, meta);
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, getSecrets(ctx.bot.config)) };
    }
  },

  async acknowledgeAction(action: ChannelApprovalAction, text: string, ctx: ServerChannelPluginContext): Promise<void> {
    if (!text.trim()) return;
    if (action.token && ctx.bot.config.clientId && ctx.bot.config.clientSecret) {
      const isConfirmed = text.startsWith('已确认');
      const res = await dingtalkAuthorizedRequest(ctx, '/v1.0/card/instances', {
        outTrackId: action.token,
        cardData: { cardParamMap: { status: isConfirmed ? 'approved' : 'resolved', resultText: text } },
      }).catch(() => null);
      if (res?.ok) return;
    }
    await this.sendOutbound(
      { pluginId: CHANNEL_BUILTIN_IDS.DINGTALK, botId: ctx.bot.botId, channelId: action.channelId, text },
      ctx,
    );
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      return ctx.bot.config.webhookUrl
        ? { ok: true, message: 'DingTalk custom robot webhook configured' }
        : { ok: false, message: 'Missing webhookUrl' };
    }
    try {
      await getAccessToken(ctx, true);
      return { ok: true, message: 'DingTalk access_token verified' };
    } catch (err) {
      return { ok: false, message: sanitizeChannelError(err, getSecrets(ctx.bot.config)) };
    }
  },
};
