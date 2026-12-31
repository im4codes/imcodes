import { createDecipheriv, createHash, createHmac } from 'node:crypto';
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
import { sanitizeChannelError, timingSafeStringEqual } from '../security.js';

const FEISHU_DOMAIN_CN = 'https://open.feishu.cn';
const FEISHU_DOMAIN_LARK = 'https://open.larksuite.com';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const EXPIRED_TOKEN_CODES = new Set([99991661, 99991663, 99991664, 99991668]);

interface CachedToken {
  token: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

export function resetFeishuTokenCacheForTests(): void {
  tokenCache.clear();
}

export function resolveFeishuBaseUrl(config: Record<string, string>): string {
  const override = (config.apiBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (override && (override.startsWith('http://') || override.startsWith('https://'))) {
    return override;
  }
  return config.domain === 'lark' ? FEISHU_DOMAIN_LARK : FEISHU_DOMAIN_CN;
}

export function decryptFeishuPayload(encryptBase64: string, encryptKey: string): string {
  if (!encryptKey) throw new Error('feishu_missing_encrypt_key');
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const raw = Buffer.from(encryptBase64.trim(), 'base64');
  if (raw.length <= 16 || raw.length % 16 !== 0) {
    throw new Error('feishu_invalid_encrypted_payload');
  }
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function verifyFeishuSignature(
  timestamp: string | null | undefined,
  nonce: string | null | undefined,
  signature: string | null | undefined,
  encryptKey: string | undefined,
  rawBody: string,
  nowMs = Date.now(),
): boolean {
  if (!timestamp || !nonce || !signature || !encryptKey) return false;
  const tsSec = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(tsSec) || Math.abs(nowMs / 1000 - tsSec) > 300) return false;
  const provided = signature.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(provided)) return false;
  // Official Feishu v2 signature order: SHA-256(timestamp + nonce + encryptKey + body)
  const expected = createHash('sha256')
    .update(timestamp + nonce + encryptKey + rawBody, 'utf8')
    .digest('hex');
  return timingSafeStringEqual(provided, expected);
}

export function signFeishuCustomWebhook(secret: string, timestampSec: number): string {
  const stringToSign = `${timestampSec}\n${secret}`;
  return createHmac('sha256', stringToSign).digest('base64');
}

function parseFeishuEventBody(rawBody: string, encryptKey?: string): Record<string, unknown> | null {
  let outer: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    outer = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof outer.encrypt === 'string' && outer.encrypt.trim()) {
    if (!encryptKey) return null;
    try {
      const decrypted = decryptFeishuPayload(outer.encrypt, encryptKey);
      const inner = JSON.parse(decrypted);
      return inner && typeof inner === 'object' && !Array.isArray(inner)
        ? (inner as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return outer;
}

export function buildFeishuApprovalCard(card: ChannelApprovalCard): Record<string, unknown> {
  const headerSubtitle = [card.projectName, card.sessionLabel].filter(Boolean).join(' · ');
  const buttons = card.options.slice(0, 8).map((opt, idx) => ({
    tag: 'button',
    text: {
      tag: 'plain_text',
      content: `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`.slice(0, 60),
    },
    type: card.recommendedIndex === idx ? 'primary' : 'default',
    value: {
      imcodesApprovalToken: card.token,
      optionIndex: idx,
    },
  }));
  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'indigo',
      title: {
        tag: 'plain_text',
        content: headerSubtitle ? `IM.codes 审批确认 · ${headerSubtitle}` : 'IM.codes 审批确认',
      },
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: card.question } },
      ...(buttons.length > 0 ? [{ tag: 'action', actions: buttons }] : []),
    ],
  };
}

function getFeishuSecrets(config: Record<string, string>): string[] {
  return [config.appSecret, config.encryptKey, config.verificationToken, config.webhookSecret, config.webhookUrl].filter(
    (v): v is string => Boolean(v && v.length >= 6),
  );
}

async function getTenantAccessToken(
  ctx: ServerChannelPluginContext,
  forceRefresh = false,
): Promise<string> {
  const appId = (ctx.bot.config.appId ?? '').trim();
  const appSecret = (ctx.bot.config.appSecret ?? '').trim();
  if (!appId || !appSecret) throw new Error('missing_feishu_credentials');
  const baseUrl = resolveFeishuBaseUrl(ctx.bot.config);
  const cacheKey = `${ctx.bot.botId}\0${appId}\0${baseUrl}`;
  const cached = tokenCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) {
    return cached.token;
  }
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const res = await fetchImpl(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as {
    code?: number;
    msg?: string;
    tenant_access_token?: string;
    expire?: number;
  };
  if (!res.ok || (data.code !== undefined && data.code !== 0) || !data.tenant_access_token) {
    throw new Error(`feishu_auth_failed_${data.code ?? res.status}`);
  }
  const ttlMs = (typeof data.expire === 'number' && data.expire > 0 ? data.expire : 7200) * 1000;
  tokenCache.set(cacheKey, {
    token: data.tenant_access_token,
    expiresAt: Date.now() + ttlMs,
  });
  return data.tenant_access_token;
}

async function feishuAuthorizedRequest(
  ctx: ServerChannelPluginContext,
  path: string,
  init: RequestInit,
): Promise<{ status: number; ok: boolean; json: Record<string, unknown> }> {
  const baseUrl = resolveFeishuBaseUrl(ctx.bot.config);
  const fetchImpl = ctx.fetchImpl ?? fetch;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getTenantAccessToken(ctx, attempt === 1);
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    const res = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const code = typeof json.code === 'number' ? json.code : undefined;
    if (attempt === 0 && (res.status === 401 || (code !== undefined && EXPIRED_TOKEN_CODES.has(code)))) {
      const appId = (ctx.bot.config.appId ?? '').trim();
      tokenCache.delete(`${ctx.bot.botId}\0${appId}\0${baseUrl}`);
      continue;
    }
    return { status: res.status, ok: res.ok && (code === undefined || code === 0), json };
  }
  throw new Error('feishu_token_retry_exhausted');
}

function extractFeishuTextAndAttachments(
  message: Record<string, unknown>,
  baseUrl: string,
  messageId: string,
  tokenHint?: string,
): { text: string; attachments: ChannelAttachment[] } {
  const msgType = typeof message.message_type === 'string' ? message.message_type : 'text';
  const rawContent = typeof message.content === 'string' ? message.content : '{}';
  let content: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(rawContent);
    if (parsed && typeof parsed === 'object') content = parsed as Record<string, unknown>;
  } catch {
    return { text: rawContent, attachments: [] };
  }
  const attachments: ChannelAttachment[] = [];
  const authHeader = tokenHint ? `Bearer ${tokenHint}` : undefined;
  if (msgType === 'text') {
    const text = typeof content.text === 'string' ? content.text.replace(/@_user_\d+\s*/g, '').trim() : '';
    return { text, attachments };
  }
  if (msgType === 'post') {
    const blocks = Array.isArray(content.content) ? content.content : [];
    const lines: string[] = [];
    if (typeof content.title === 'string' && content.title.trim()) lines.push(content.title.trim());
    for (const row of blocks) {
      if (!Array.isArray(row)) continue;
      const line = row
        .map((el) => {
          const item = el as Record<string, unknown>;
          if (item.tag === 'text' && typeof item.text === 'string') return item.text;
          if (item.tag === 'a' && typeof item.href === 'string') return `${String(item.text ?? '')} (${item.href})`;
          return '';
        })
        .join('');
      if (line.trim()) lines.push(line.trim());
    }
    return { text: lines.join('\n'), attachments };
  }
  if (msgType === 'image' && typeof content.image_key === 'string' && messageId) {
    attachments.push({
      name: `${content.image_key}.png`,
      url: `${baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(content.image_key)}?type=image`,
      mimeType: 'image/png',
      ...(authHeader ? { authHeader } : {}),
    });
    return { text: '', attachments };
  }
  if ((msgType === 'file' || msgType === 'audio' || msgType === 'media') && typeof content.file_key === 'string' && messageId) {
    attachments.push({
      name: typeof content.file_name === 'string' && content.file_name ? content.file_name : content.file_key,
      url: `${baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(content.file_key)}?type=file`,
      ...(authHeader ? { authHeader } : {}),
    });
    return { text: '', attachments };
  }
  return { text: '', attachments };
}

async function uploadFeishuAttachment(
  ctx: ServerChannelPluginContext,
  file: { name: string; bytes: Buffer; mimeType: string },
): Promise<{ kind: 'image' | 'file'; key: string } | null> {
  const isImage = file.mimeType.startsWith('image/');
  const form = new FormData();
  if (isImage) {
    form.append('image_type', 'message');
    form.append('image', new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.name);
    const res = await feishuAuthorizedRequest(ctx, '/open-apis/im/v1/images', { method: 'POST', body: form });
    const data = res.json.data as { image_key?: string } | undefined;
    return res.ok && data?.image_key ? { kind: 'image', key: data.image_key } : null;
  }
  form.append('file_type', 'stream');
  form.append('file_name', file.name);
  form.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.name);
  const res = await feishuAuthorizedRequest(ctx, '/open-apis/im/v1/files', { method: 'POST', body: form });
  const data = res.json.data as { file_key?: string } | undefined;
  return res.ok && data?.file_key ? { kind: 'file', key: data.file_key } : null;
}

async function sendFeishuMessageApi(
  ctx: ServerChannelPluginContext,
  msg: { channelId: string; replyToId?: string; msgType: string; contentJson: string },
): Promise<ChannelSendResult> {
  const path = msg.replyToId
    ? `/open-apis/im/v1/messages/${encodeURIComponent(msg.replyToId)}/reply`
    : '/open-apis/im/v1/messages?receive_id_type=chat_id';
  const payload = msg.replyToId
    ? { msg_type: msg.msgType, content: msg.contentJson }
    : { receive_id: msg.channelId, msg_type: msg.msgType, content: msg.contentJson };
  const res = await feishuAuthorizedRequest(ctx, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const code = typeof res.json.code === 'number' ? res.json.code : res.status;
    return { ok: false, error: `feishu_api_${code}` };
  }
  const data = res.json.data as { message_id?: string } | undefined;
  return { ok: true, ...(data?.message_id ? { externalMessageId: data.message_id } : {}) };
}

export const feishuChannelPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.FEISHU,
    name: 'Feishu / Lark',
    category: CHANNEL_CATEGORIES.IM,
    transports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK, CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    defaultTransport: CHANNEL_TRANSPORTS.LONG_CONN,
    builtin: true,
    maxMessageLength: 4000,
    supportsThreadedReplies: true,
    supportsMarkdown: true,
    supportsApprovalCards: true,
    supportsAttachments: true,
    configFields: [
      { key: 'domain', labelKey: 'channels.field_feishu_domain', labelFallback: 'Region / Domain', type: CHANNEL_FIELD_TYPES.SELECT, defaultValue: 'feishu', options: [
        { value: 'feishu', labelKey: 'channels.feishu_cn', labelFallback: 'Feishu (China)' },
        { value: 'lark', labelKey: 'channels.feishu_lark', labelFallback: 'Lark (Global)' },
      ] },
      { key: 'appId', labelKey: 'channels.field_app_id', labelFallback: 'App ID', type: CHANNEL_FIELD_TYPES.STRING, requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK] },
      { key: 'appSecret', labelKey: 'channels.field_app_secret', labelFallback: 'App Secret', type: CHANNEL_FIELD_TYPES.SECRET, requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK] },
      { key: 'encryptKey', labelKey: 'channels.field_encrypt_key', labelFallback: 'Encrypt Key', type: CHANNEL_FIELD_TYPES.SECRET, requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK] },
      { key: 'verificationToken', labelKey: 'channels.field_verification_token', labelFallback: 'Verification Token', type: CHANNEL_FIELD_TYPES.SECRET },
      { key: 'webhookUrl', labelKey: 'channels.field_webhook_url', labelFallback: 'Custom Group Robot Webhook URL', type: CHANNEL_FIELD_TYPES.URL, requiredForTransports: [CHANNEL_TRANSPORTS.OUTBOUND_ONLY] },
      { key: 'webhookSecret', labelKey: 'channels.field_webhook_secret', labelFallback: 'Custom Robot Signing Secret', type: CHANNEL_FIELD_TYPES.SECRET },
    ],
  },

  async handleChallenge(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelChallengeResult | null> {
    const body = parseFeishuEventBody(rawBody, ctx.bot.config.encryptKey);
    if (!body) return null;
    if (body.type === 'url_verification' && typeof body.challenge === 'string') {
      return { handled: true, status: 200, body: { challenge: body.challenge } };
    }
    return null;
  },

  async verifyInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean> {
    const encryptKey = ctx.bot.config.encryptKey;
    const verificationToken = ctx.bot.config.verificationToken;
    const sig = req.headers.get('X-Lark-Signature');
    if (sig && encryptKey) {
      return verifyFeishuSignature(
        req.headers.get('X-Lark-Request-Timestamp'),
        req.headers.get('X-Lark-Request-Nonce'),
        sig,
        encryptKey,
        rawBody,
      );
    }
    // Encrypted payloads must pass header signature verification when encryptKey is configured.
    if (encryptKey) return false;
    // Fallback token check only when encryptKey is unset.
    if (!verificationToken) return false;
    const body = parseFeishuEventBody(rawBody);
    const header = body?.header as Record<string, unknown> | undefined;
    const token = typeof header?.token === 'string' ? header.token : (typeof body?.token === 'string' ? body.token : '');
    return Boolean(token && timingSafeStringEqual(token, verificationToken));
  },

  async normalizeApprovalAction(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelApprovalAction | null> {
    const body = parseFeishuEventBody(rawBody, ctx.bot.config.encryptKey);
    if (!body) return null;
    const header = body.header as Record<string, unknown> | undefined;
    const event = body.event as Record<string, unknown> | undefined;
    const isCardAction = header?.event_type === 'card.action.trigger' || Boolean(body.action && typeof body.action === 'object');
    if (!isCardAction) return null;
    const actionObj = (event?.action ?? body.action) as Record<string, unknown> | undefined;
    const value = actionObj?.value as Record<string, unknown> | undefined;
    const token = typeof value?.imcodesApprovalToken === 'string' ? value.imcodesApprovalToken.trim() : '';
    const optionIndex = typeof value?.optionIndex === 'number' ? value.optionIndex : Number(value?.optionIndex);
    if (!token || !Number.isInteger(optionIndex) || optionIndex < 0) return null;
    const operator = (event?.operator ?? body) as Record<string, unknown> | undefined;
    const opId = (operator?.operator_id ?? operator) as Record<string, unknown> | undefined;
    const context = (event?.context ?? {}) as Record<string, unknown>;
    const senderId = typeof opId?.open_id === 'string'
      ? opId.open_id
      : (typeof body.open_id === 'string' ? body.open_id : '');
    const channelId = typeof context.open_chat_id === 'string'
      ? context.open_chat_id
      : (typeof body.open_chat_id === 'string' ? body.open_chat_id : '');
    if (!senderId || !channelId) return null;
    const replyToId = typeof context.open_message_id === 'string'
      ? context.open_message_id
      : (typeof body.open_message_id === 'string' ? body.open_message_id : undefined);
    return {
      pluginId: CHANNEL_BUILTIN_IDS.FEISHU,
      botId: ctx.bot.botId,
      channelId,
      senderId,
      ...(replyToId ? { replyToId } : {}),
      token,
      optionIndex,
      raw: body,
    };
  },

  async normalizeInbound(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null> {
    const body = parseFeishuEventBody(rawBody, ctx.bot.config.encryptKey);
    if (!body || body.type === 'url_verification') return null;
    const header = body.header as Record<string, unknown> | undefined;
    if (header?.event_type && header.event_type !== 'im.message.receive_v1') return null;
    const event = body.event as Record<string, unknown> | undefined;
    const sender = event?.sender as Record<string, unknown> | undefined;
    // Ignore bot/app self-messages to prevent reply loops.
    if (sender?.sender_type === 'app' || sender?.sender_type === 'bot') return null;
    const message = event?.message as Record<string, unknown> | undefined;
    if (!message) return null;
    const channelId = typeof message.chat_id === 'string' ? message.chat_id : '';
    const senderIdObj = sender?.sender_id as Record<string, unknown> | undefined;
    const senderId = typeof senderIdObj?.open_id === 'string'
      ? senderIdObj.open_id
      : (typeof senderIdObj?.user_id === 'string' ? senderIdObj.user_id : '');
    const messageId = typeof message.message_id === 'string' ? message.message_id : '';
    if (!channelId || !senderId) return null;
    const baseUrl = resolveFeishuBaseUrl(ctx.bot.config);
    let tokenHint: string | undefined;
    if (ctx.bot.config.appId && ctx.bot.config.appSecret && (message.message_type === 'image' || message.message_type === 'file')) {
      tokenHint = await getTenantAccessToken(ctx).catch(() => undefined);
    }
    const { text, attachments } = extractFeishuTextAndAttachments(message, baseUrl, messageId, tokenHint);
    if (!text.trim() && attachments.length === 0) return null;
    const cmd = parseChannelCommand(text);
    const threadId = typeof message.thread_id === 'string' && message.thread_id
      ? message.thread_id
      : (typeof message.root_id === 'string' && message.root_id ? message.root_id : undefined);
    return {
      pluginId: CHANNEL_BUILTIN_IDS.FEISHU,
      botId: ctx.bot.botId,
      channelId,
      senderId,
      ...(messageId ? { messageId: `fs:${messageId}`, replyToId: messageId } : {}),
      ...(threadId ? { threadId } : {}),
      text: cmd.isCommand ? cmd.rest : text,
      ...(attachments.length > 0 ? { attachments } : {}),
      isCommand: cmd.isCommand,
      ...(cmd.command ? { command: cmd.command } : {}),
      ...(cmd.args ? { args: cmd.args } : {}),
      raw: body,
    };
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const secrets = getFeishuSecrets(ctx.bot.config);
    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      const webhookUrl = (ctx.bot.config.webhookUrl ?? '').trim();
      if (!webhookUrl) return { ok: false, error: 'missing_webhook_url' };
      const fetchImpl = ctx.fetchImpl ?? fetch;
      const lines = formatChannelAttachmentLines(msg.attachments ?? [], { serverUrl: ctx.serverUrl });
      const text = lines ? `${msg.text || ''}\n\n${lines}`.trim() : (msg.text || '').trim();
      if (!text) return { ok: false, error: 'empty_outbound_message' };
      const tsSec = Math.floor(Date.now() / 1000);
      const webhookSecret = (ctx.bot.config.webhookSecret ?? '').trim();
      try {
        let lastId: string | undefined;
        for (const chunk of splitChannelMessage(text, 4000)) {
          const payload: Record<string, unknown> = {
            msg_type: 'text',
            content: { text: chunk },
            ...(webhookSecret ? { timestamp: String(tsSec), sign: signFeishuCustomWebhook(webhookSecret, tsSec) } : {}),
          };
          const res = await fetchImpl(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10_000),
          });
          const data = (await res.json().catch(() => ({}))) as { code?: number; StatusCode?: number; msg?: string };
          const code = data.code ?? data.StatusCode ?? 0;
          if (!res.ok || code !== 0) return { ok: false, error: `feishu_webhook_${code || res.status}` };
          lastId = String(tsSec);
        }
        return { ok: true, ...(lastId ? { externalMessageId: lastId } : {}) };
      } catch (err) {
        return { ok: false, error: sanitizeChannelError(err, secrets) };
      }
    }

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
    const attachmentLines = formatChannelAttachmentLines(linkable, { serverUrl: ctx.serverUrl });
    const fullText = attachmentLines ? `${msg.text || ''}\n\n${attachmentLines}`.trim() : (msg.text || '').trim();
    try {
      let lastRes: ChannelSendResult = { ok: true };
      const replyToId = msg.replyToId || msg.threadId;
      for (const file of uploadables) {
        const uploaded = await uploadFeishuAttachment(ctx, file);
        if (uploaded) {
          lastRes = await sendFeishuMessageApi(ctx, {
            channelId: msg.channelId,
            replyToId,
            msgType: uploaded.kind,
            contentJson: JSON.stringify(uploaded.kind === 'image' ? { image_key: uploaded.key } : { file_key: uploaded.key }),
          });
          if (!lastRes.ok) return lastRes;
        }
      }
      if (!fullText) {
        return uploadables.length > 0 ? lastRes : { ok: false, error: 'empty_outbound_message' };
      }
      const chunks = splitChannelMessage(fullText, 4000);
      for (const chunk of chunks) {
        lastRes = await sendFeishuMessageApi(ctx, {
          channelId: msg.channelId,
          replyToId,
          msgType: 'text',
          contentJson: JSON.stringify({ text: chunk }),
        });
        if (!lastRes.ok) return lastRes;
      }
      return lastRes;
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, secrets) };
    }
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      return this.sendOutbound(
        {
          pluginId: CHANNEL_BUILTIN_IDS.FEISHU,
          botId: card.botId,
          channelId: card.channelId,
          text: formatChannelApprovalCardText(card),
        },
        ctx,
      );
    }
    try {
      return await sendFeishuMessageApi(ctx, {
        channelId: card.channelId,
        replyToId: card.replyToId || card.threadId,
        msgType: 'interactive',
        contentJson: JSON.stringify(buildFeishuApprovalCard(card)),
      });
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, getFeishuSecrets(ctx.bot.config)) };
    }
  },

  async acknowledgeAction(action: ChannelApprovalAction, text: string, ctx: ServerChannelPluginContext): Promise<void> {
    if (!text.trim()) return;
    const isOk = text.startsWith('已确认');
    const cardJson = {
      config: { wide_screen_mode: true },
      header: { template: isOk ? 'green' : 'orange', title: { tag: 'plain_text', content: isOk ? 'IM.codes · 已确认' : 'IM.codes · 审批状态' } },
      elements: [{ tag: 'div', text: { tag: 'lark_md', content: text } }],
    };
    if (action.replyToId) {
      const patched = await feishuAuthorizedRequest(ctx, `/open-apis/im/v1/messages/${encodeURIComponent(action.replyToId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: JSON.stringify(cardJson) }),
      }).catch(() => null);
      if (patched?.ok) return;
    }
    await sendFeishuMessageApi(ctx, { channelId: action.channelId, replyToId: action.replyToId, msgType: 'text', contentJson: JSON.stringify({ text }) }).catch(() => {});
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      const url = (ctx.bot.config.webhookUrl ?? '').trim();
      if (!url) return { ok: false, message: 'Missing webhookUrl' };
      return { ok: true, message: 'Custom robot webhook configured' };
    }
    try {
      await getTenantAccessToken(ctx, true);
      return { ok: true, message: 'Feishu tenant_access_token verified' };
    } catch (err) {
      return { ok: false, message: sanitizeChannelError(err, getFeishuSecrets(ctx.bot.config)) };
    }
  },
};
