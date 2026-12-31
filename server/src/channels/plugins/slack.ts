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
  ChannelChallengeResult,
  ChannelSendResult,
  ChannelTestResult,
  ServerChannelPlugin,
  ServerChannelPluginContext,
} from '../types.js';
import { sanitizeChannelError, timingSafeStringEqual } from '../security.js';

const SLACK_API_DEFAULT = 'https://slack.com/api';
const SLACK_ACTION_PREFIX = 'imcodes_approve:';

function resolveApiBase(config: Record<string, string>): string {
  const override = (config.apiBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (override && (override.startsWith('http://') || override.startsWith('https://'))) return override;
  return SLACK_API_DEFAULT;
}

function getSecrets(config: Record<string, string>): string[] {
  return [config.botToken, config.appToken, config.signingSecret, config.webhookUrl].filter(
    (v): v is string => Boolean(v && v.length >= 6),
  );
}

export function computeSlackSignature(signingSecret: string, timestamp: string, rawBody: string): string {
  const digest = createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`, 'utf8').digest('hex');
  return `v0=${digest}`;
}

export function verifySlackSignature(
  timestampHeader: string | null | undefined,
  signatureHeader: string | null | undefined,
  signingSecret: string | undefined,
  rawBody: string,
  nowMs = Date.now(),
): boolean {
  if (!timestampHeader || !signatureHeader || !signingSecret) return false;
  const tsSec = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(tsSec) || Math.abs(nowMs / 1000 - tsSec) > 300) return false;
  const expected = computeSlackSignature(signingSecret, timestampHeader, rawBody);
  return timingSafeStringEqual(signatureHeader.trim(), expected);
}

export function parseSlackApprovalActionId(actionId: string | undefined): { token: string; optionIndex: number } | null {
  if (!actionId || !actionId.startsWith(SLACK_ACTION_PREFIX)) return null;
  const parts = actionId.slice(SLACK_ACTION_PREFIX.length).split(':');
  if (parts.length !== 2) return null;
  const token = parts[0]!.trim();
  const optionIndex = Number(parts[1]);
  if (!token || !Number.isInteger(optionIndex) || optionIndex < 0) return null;
  return { token, optionIndex };
}

export function buildSlackApprovalBlocks(card: ChannelApprovalCard): Array<Record<string, unknown>> {
  const header = [card.projectName, card.sessionLabel].filter(Boolean).join(' · ');
  const text = header ? `*IM.codes 审批确认 · ${header}*\n${card.question}` : `*IM.codes 审批确认*\n${card.question}`;
  const blocks: Array<Record<string, unknown>> = [
    { type: 'section', text: { type: 'mrkdwn', text } },
  ];
  if (card.options.length > 0) {
    blocks.push({
      type: 'actions',
      elements: card.options.slice(0, 5).map((opt, idx) => ({
        type: 'button',
        text: { type: 'plain_text', text: `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`.slice(0, 75) },
        action_id: `${SLACK_ACTION_PREFIX}${card.token}:${idx}`.slice(0, 255),
        value: JSON.stringify({ token: card.token, optionIndex: idx }),
        ...(card.recommendedIndex === idx ? { style: 'primary' } : {}),
      })),
    });
  }
  return blocks;
}

function parseSlackPayload(req: Request, rawBody: string): { kind: 'json' | 'form' | 'slash'; data: Record<string, unknown> } | null {
  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  const trimmed = rawBody.trim();
  if (ct.includes('application/x-www-form-urlencoded') || (!trimmed.startsWith('{') && trimmed.includes('='))) {
    const params = new URLSearchParams(rawBody);
    const payloadStr = params.get('payload');
    if (payloadStr) {
      try {
        const parsed = JSON.parse(payloadStr);
        return parsed && typeof parsed === 'object' ? { kind: 'form', data: parsed as Record<string, unknown> } : null;
      } catch {
        return null;
      }
    }
    if (params.has('command')) {
      return {
        kind: 'slash',
        data: Object.fromEntries(params.entries()),
      };
    }
    return null;
  }
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' ? { kind: 'json', data: parsed as Record<string, unknown> } : null;
  } catch {
    return null;
  }
}

export const slackChannelPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.SLACK,
    name: 'Slack',
    category: CHANNEL_CATEGORIES.IM,
    transports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK, CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    defaultTransport: CHANNEL_TRANSPORTS.LONG_CONN,
    builtin: true,
    maxMessageLength: 3900,
    supportsThreadedReplies: true,
    supportsMarkdown: true,
    supportsApprovalCards: true,
    supportsAttachments: true,
    configFields: [
      {
        key: 'botToken',
        labelKey: 'channels.field_slack_bot_token',
        labelFallback: 'Bot User OAuth Token (xoxb-...)',
        type: CHANNEL_FIELD_TYPES.SECRET,
        requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK],
      },
      {
        key: 'appToken',
        labelKey: 'channels.field_slack_app_token',
        labelFallback: 'App-Level Token (xapp-...)',
        type: CHANNEL_FIELD_TYPES.SECRET,
        requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN],
      },
      {
        key: 'signingSecret',
        labelKey: 'channels.field_slack_signing_secret',
        labelFallback: 'Signing Secret',
        type: CHANNEL_FIELD_TYPES.SECRET,
        requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
      },
      {
        key: 'webhookUrl',
        labelKey: 'channels.field_webhook_url',
        labelFallback: 'Incoming Webhook URL',
        type: CHANNEL_FIELD_TYPES.URL,
        requiredForTransports: [CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
      },
    ],
  },

  async handleChallenge(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelChallengeResult | null> {
    const parsed = parseSlackPayload(req, rawBody);
    if (!parsed || parsed.data.type !== 'url_verification') return null;
    const ok = verifySlackSignature(
      req.headers.get('X-Slack-Request-Timestamp'),
      req.headers.get('X-Slack-Signature'),
      ctx.bot.config.signingSecret,
      rawBody,
    );
    if (!ok) return { handled: true, status: 401, body: { error: 'unauthorized' } };
    const challenge = typeof parsed.data.challenge === 'string' ? parsed.data.challenge : '';
    return { handled: true, status: 200, body: { challenge } };
  },

  async verifyInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean> {
    return verifySlackSignature(
      req.headers.get('X-Slack-Request-Timestamp'),
      req.headers.get('X-Slack-Signature'),
      ctx.bot.config.signingSecret,
      rawBody,
    );
  },

  async normalizeApprovalAction(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelApprovalAction | null> {
    const parsed = parseSlackPayload(req, rawBody);
    if (!parsed || parsed.data.type !== 'block_actions') return null;
    const actions = Array.isArray(parsed.data.actions) ? parsed.data.actions : [];
    const first = actions[0] as Record<string, unknown> | undefined;
    const actionId = typeof first?.action_id === 'string' ? first.action_id : undefined;
    const info = parseSlackApprovalActionId(actionId);
    if (!info) return null;
    const channel = parsed.data.channel as { id?: string } | undefined;
    const user = parsed.data.user as { id?: string; username?: string; name?: string } | undefined;
    const message = parsed.data.message as { ts?: string; thread_ts?: string } | undefined;
    const channelId = channel?.id ?? '';
    const senderId = user?.id ?? '';
    if (!channelId || !senderId) return null;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.SLACK,
      botId: ctx.bot.botId,
      channelId,
      senderId,
      ...(user?.username || user?.name ? { senderName: user.username ?? user.name } : {}),
      ...(message?.ts ? { replyToId: message.ts } : {}),
      ...(message?.thread_ts ? { threadId: message.thread_ts } : {}),
      token: info.token,
      optionIndex: info.optionIndex,
      raw: parsed.data,
    };
  },

  async normalizeInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null> {
    const parsed = parseSlackPayload(req, rawBody);
    if (!parsed) return null;
    if (parsed.kind === 'slash') {
      const channelId = typeof parsed.data.channel_id === 'string' ? parsed.data.channel_id : '';
      const senderId = typeof parsed.data.user_id === 'string' ? parsed.data.user_id : '';
      const command = typeof parsed.data.command === 'string' ? parsed.data.command.replace(/^\//, '').toLowerCase() : '';
      const text = typeof parsed.data.text === 'string' ? parsed.data.text.trim() : '';
      if (!channelId || !senderId || !command) return null;
      return {
        pluginId: CHANNEL_BUILTIN_IDS.SLACK,
        botId: ctx.bot.botId,
        channelId,
        senderId,
        senderName: typeof parsed.data.user_name === 'string' ? parsed.data.user_name : undefined,
        text,
        isCommand: true,
        command,
        args: text ? text.split(/\s+/) : [],
        raw: parsed.data,
      };
    }
    if (parsed.data.type !== 'event_callback') return null;
    const event = parsed.data.event as Record<string, unknown> | undefined;
    if (!event) return null;
    const evType = event.type;
    if (evType !== 'message' && evType !== 'app_mention') return null;
    // Ignore bot/self messages to prevent reply loops.
    if (event.bot_id || event.subtype === 'bot_message' || event.app_id) return null;
    const channelId = typeof event.channel === 'string' ? event.channel : '';
    const senderId = typeof event.user === 'string' ? event.user : '';
    const ts = typeof event.ts === 'string' ? event.ts : '';
    if (!channelId || !senderId) return null;
    const rawText = typeof event.text === 'string' ? event.text.replace(/<@[A-Z0-9]+>\s*/g, '').trim() : '';
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    const rawFiles = Array.isArray(event.files) ? event.files as Array<Record<string, unknown>> : [];
    const attachments: ChannelAttachment[] = rawFiles
      .filter((f) => typeof f.url_private_download === 'string' || typeof f.url_private === 'string')
      .map((f) => ({
        name: typeof f.name === 'string' ? f.name : 'slack-file',
        url: (typeof f.url_private_download === 'string' ? f.url_private_download : f.url_private) as string,
        ...(typeof f.mimetype === 'string' ? { mimeType: f.mimetype } : {}),
        ...(typeof f.size === 'number' ? { sizeBytes: f.size } : {}),
        ...(botToken ? { authHeader: `Bearer ${botToken}` } : {}),
      }));
    if (!rawText && attachments.length === 0) return null;
    const cmd = parseChannelCommand(rawText);
    const threadTs = typeof event.thread_ts === 'string' && event.thread_ts ? event.thread_ts : undefined;
    return {
      pluginId: CHANNEL_BUILTIN_IDS.SLACK,
      botId: ctx.bot.botId,
      channelId,
      senderId,
      ...(ts ? { messageId: `sl:${channelId}:${ts}`, replyToId: ts } : {}),
      ...(threadTs ? { threadId: threadTs } : {}),
      text: cmd.isCommand ? cmd.rest : rawText,
      ...(attachments.length > 0 ? { attachments } : {}),
      isCommand: cmd.isCommand,
      ...(cmd.command ? { command: cmd.command } : {}),
      ...(cmd.args ? { args: cmd.args } : {}),
      raw: parsed.data,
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
      if (!fullText) return { ok: false, error: 'empty_outbound_message' };
      try {
        for (const chunk of splitChannelMessage(fullText, 3900)) {
          const res = await fetchImpl(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: chunk }),
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) return { ok: false, error: `slack_webhook_http_${res.status}` };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: sanitizeChannelError(err, secrets) };
      }
    }

    const botToken = (ctx.bot.config.botToken ?? '').trim();
    if (!botToken) return { ok: false, error: 'missing_slack_bot_token' };
    const apiBase = resolveApiBase(ctx.bot.config);
    const threadTs = msg.threadId || msg.replyToId;
    try {
      let lastId: string | undefined;
      for (const f of uploadables) {
        const params = new URLSearchParams({ filename: f.name, length: String(f.bytes.byteLength) });
        const initRes = await fetchImpl(`${apiBase}/files.getUploadURLExternal?${params.toString()}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${botToken}` },
          signal: AbortSignal.timeout(10_000),
        });
        const initJson = (await initRes.json().catch(() => ({}))) as { ok?: boolean; upload_url?: string; file_id?: string };
        if (initJson.ok && initJson.upload_url && initJson.file_id) {
          await fetchImpl(initJson.upload_url, {
            method: 'POST',
            headers: { 'Content-Type': f.mimeType },
            body: new Uint8Array(f.bytes),
            signal: AbortSignal.timeout(20_000),
          });
          await fetchImpl(`${apiBase}/files.completeUploadExternal`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              files: [{ id: initJson.file_id, title: f.name }],
              channel_id: msg.channelId,
              ...(threadTs ? { thread_ts: threadTs } : {}),
            }),
            signal: AbortSignal.timeout(10_000),
          });
          lastId = initJson.file_id;
        }
      }
      if (!fullText) return uploadables.length > 0 ? { ok: true, ...(lastId ? { externalMessageId: lastId } : {}) } : { ok: false, error: 'empty_outbound_message' };
      for (const chunk of splitChannelMessage(fullText, 3900)) {
        const res = await fetchImpl(`${apiBase}/chat.postMessage`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channel: msg.channelId,
            text: chunk,
            ...(threadTs ? { thread_ts: threadTs } : {}),
          }),
          signal: AbortSignal.timeout(10_000),
        });
        const json = (await res.json().catch(() => ({}))) as { ok?: boolean; ts?: string; error?: string };
        if (!res.ok || !json.ok) return { ok: false, error: `slack_api_${json.error ?? res.status}` };
        if (json.ts) lastId = json.ts;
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
          pluginId: CHANNEL_BUILTIN_IDS.SLACK,
          botId: card.botId,
          channelId: card.channelId,
          text: formatChannelApprovalCardText(card),
        },
        ctx,
      );
    }
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    if (!botToken) return { ok: false, error: 'missing_slack_bot_token' };
    const apiBase = resolveApiBase(ctx.bot.config);
    const fetchImpl = ctx.fetchImpl ?? fetch;
    try {
      const res = await fetchImpl(`${apiBase}/chat.postMessage`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: card.channelId,
          text: formatChannelApprovalCardText(card),
          blocks: buildSlackApprovalBlocks(card),
          ...(card.threadId || card.replyToId ? { thread_ts: card.threadId || card.replyToId } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; ts?: string; error?: string };
      if (!res.ok || !json.ok) return { ok: false, error: `slack_api_${json.error ?? res.status}` };
      return { ok: true, ...(json.ts ? { externalMessageId: json.ts } : {}) };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, getSecrets(ctx.bot.config)) };
    }
  },

  async acknowledgeAction(action: ChannelApprovalAction, text: string, ctx: ServerChannelPluginContext): Promise<void> {
    if (!text.trim()) return;
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const raw = action.raw as { response_url?: unknown } | undefined;
    const allowHttpHook = Boolean((ctx.bot.config.apiBaseUrl ?? '').startsWith('http://'));
    if (
      typeof raw?.response_url === 'string'
      && (raw.response_url.startsWith('https://') || (allowHttpHook && raw.response_url.startsWith('http://')))
    ) {
      const res = await fetchImpl(raw.response_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response_type: 'in_channel', replace_original: false, text }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (res?.ok) return;
    }
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    if (!botToken) return;
    await fetchImpl(`${resolveApiBase(ctx.bot.config)}/chat.postMessage`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: action.channelId,
        text,
        ...(action.threadId || action.replyToId ? { thread_ts: action.threadId || action.replyToId } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      return ctx.bot.config.webhookUrl
        ? { ok: true, message: 'Slack Incoming Webhook configured' }
        : { ok: false, message: 'Missing webhookUrl' };
    }
    const botToken = (ctx.bot.config.botToken ?? '').trim();
    if (!botToken) return { ok: false, message: 'Missing botToken' };
    const fetchImpl = ctx.fetchImpl ?? fetch;
    try {
      const res = await fetchImpl(`${resolveApiBase(ctx.bot.config)}/auth.test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${botToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) return { ok: false, message: `slack_auth_${json.error ?? res.status}` };
      return { ok: true, message: 'Slack auth.test verified' };
    } catch (err) {
      return { ok: false, message: sanitizeChannelError(err, getSecrets(ctx.bot.config)) };
    }
  },
};
