import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_SIGNATURE_HEADER,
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
import {
  isSafeHttpUrl,
  sanitizeChannelError,
  timingSafeStringEqual,
  verifyHmacSha256Header,
} from '../security.js';

const TEAMS_ALLOWED_SERVICE_SUFFIXES = [
  'botframework.com',
  'trafficmanager.net',
  'teams.microsoft.com',
] as const;

interface TeamsActivity {
  type?: string;
  id?: string;
  replyToId?: string;
  serviceUrl?: string;
  text?: string;
  value?: Record<string, unknown>;
  from?: { id?: string; name?: string };
  recipient?: { id?: string; name?: string };
  conversation?: { id?: string; name?: string; conversationType?: string };
  attachments?: Array<{ contentType?: string; contentUrl?: string; name?: string }>;
}

/**
 * Strict SSRF guard for Bot Framework `serviceUrl`:
 * - Must use HTTPS with no embedded credentials
 * - Hostname must match or be a subdomain of official Microsoft Bot Framework / Teams domains
 */
export function isAllowedTeamsServiceUrl(raw: string | undefined): boolean {
  if (!raw || typeof raw !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local')) return false;
  return TEAMS_ALLOWED_SERVICE_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

function parseTeamsActivity(rawBody: string): TeamsActivity | null {
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as TeamsActivity)
      : null;
  } catch {
    return null;
  }
}

function stripTeamsMentions(text: string): string {
  return text.replace(/<at>[\s\S]*?<\/at>/gi, ' ').replace(/\s+/g, ' ').trim();
}

export function buildTeamsAdaptiveCard(
  title: string,
  bodyText: string,
  actions?: Array<{ title: string; style?: 'positive' | 'default'; data: Record<string, unknown> }>,
): Record<string, unknown> {
  const cardBody: Array<Record<string, unknown>> = [
    { type: 'TextBlock', text: title, weight: 'Bolder', size: 'Medium', wrap: true },
    { type: 'TextBlock', text: bodyText, wrap: true },
  ];
  const card: Record<string, unknown> = {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.4',
    body: cardBody,
  };
  if (actions && actions.length > 0) {
    card.actions = actions.map((a) => ({
      type: 'Action.Submit',
      title: a.title.slice(0, 64),
      ...(a.style ? { style: a.style } : {}),
      data: a.data,
    }));
  }
  return card;
}

function wrapWorkflowAdaptiveCard(card: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: card,
      },
    ],
  };
}

const MAX_CACHED_SERVICE_URLS = 1000;
const validatedServiceUrls = new Map<string, string>();

function serviceUrlCacheKey(botId: string, channelId: string): string {
  return `${botId}\0${channelId}`;
}

function rememberValidatedServiceUrl(botId: string, channelId: string, rawServiceUrl: string): void {
  const normalized = rawServiceUrl.trim().replace(/\/+$/, '');
  if (!botId || !channelId || !isAllowedTeamsServiceUrl(normalized)) return;
  const key = serviceUrlCacheKey(botId, channelId);
  if (validatedServiceUrls.has(key)) validatedServiceUrls.delete(key);
  validatedServiceUrls.set(key, normalized);
  while (validatedServiceUrls.size > MAX_CACHED_SERVICE_URLS) {
    const oldest = validatedServiceUrls.keys().next().value;
    if (oldest === undefined) break;
    validatedServiceUrls.delete(oldest);
  }
}

function resolveServiceUrl(ctx: ServerChannelPluginContext, channelId?: string): string | null {
  if (channelId) {
    const cached = validatedServiceUrls.get(serviceUrlCacheKey(ctx.bot.botId, channelId));
    if (cached && isAllowedTeamsServiceUrl(cached)) return cached;
  }
  const configured = (ctx.bot.config.defaultServiceUrl ?? '').trim().replace(/\/+$/, '');
  return configured && isAllowedTeamsServiceUrl(configured) ? configured : null;
}

export const teamsChannelPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.TEAMS,
    name: 'Microsoft Teams',
    category: CHANNEL_CATEGORIES.IM,
    transports: [CHANNEL_TRANSPORTS.WEBHOOK, CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    defaultTransport: CHANNEL_TRANSPORTS.WEBHOOK,
    builtin: true,
    maxMessageLength: 20_000,
    supportsThreadedReplies: true,
    supportsMarkdown: true,
    supportsApprovalCards: true,
    supportsAttachments: true,
    docsHint: 'Use Power Automate Workflows Webhook URL for outbound-only, or Azure Bot Framework Activity Webhook for bidirectional Teams chat.',
    configFields: [
      {
        key: 'webhookUrl',
        labelKey: 'channels.field_teams_webhook_url',
        labelFallback: 'Teams / Power Automate Workflow Webhook URL',
        type: CHANNEL_FIELD_TYPES.URL,
        requiredForTransports: [CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
        placeholder: 'https://prod-xx.westus.logic.azure.com/workflows/...',
      },
      {
        key: 'webhookSecret',
        labelKey: 'channels.field_teams_webhook_secret',
        labelFallback: 'Bot Webhook Secret (Bearer or HMAC-SHA256)',
        type: CHANNEL_FIELD_TYPES.SECRET,
        requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
      },
      {
        key: 'appId',
        labelKey: 'channels.field_teams_app_id',
        labelFallback: 'Bot App ID (optional)',
        type: CHANNEL_FIELD_TYPES.STRING,
      },
      {
        key: 'appPassword',
        labelKey: 'channels.field_teams_app_password',
        labelFallback: 'Bot Access Token / App Password (optional)',
        type: CHANNEL_FIELD_TYPES.SECRET,
      },
      {
        key: 'defaultServiceUrl',
        labelKey: 'channels.field_teams_service_url',
        labelFallback: 'Default Bot Framework Service URL (HTTPS official domain)',
        type: CHANNEL_FIELD_TYPES.URL,
        placeholder: 'https://smba.trafficmanager.net/amer/',
      },
    ],
  },

  async verifyInbound(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean> {
    const secret = (ctx.bot.config.webhookSecret ?? '').trim();
    if (!secret) return false;
    const authHeader = req.headers.get('authorization') ?? '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (bearerMatch && timingSafeStringEqual(bearerMatch[1]!.trim(), secret)) {
      return true;
    }
    const sigHeader = req.headers.get(CHANNEL_SIGNATURE_HEADER) ?? req.headers.get('x-hub-signature-256');
    return verifyHmacSha256Header(sigHeader, secret, rawBody);
  },

  async normalizeApprovalAction(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelApprovalAction | null> {
    const activity = parseTeamsActivity(rawBody);
    if (!activity || activity.type !== 'message' || !activity.value) return null;
    const token = typeof activity.value.imcodesApprovalToken === 'string'
      ? activity.value.imcodesApprovalToken.trim()
      : '';
    const rawIdx = activity.value.optionIndex;
    const optionIndex = typeof rawIdx === 'number' && Number.isInteger(rawIdx) && rawIdx >= 0
      ? rawIdx
      : typeof rawIdx === 'string' && /^\d+$/.test(rawIdx)
        ? Number(rawIdx)
        : undefined;
    if (!token || optionIndex === undefined) return null;
    const channelId = activity.conversation?.id?.trim() ?? '';
    const senderId = activity.from?.id?.trim() ?? '';
    if (!channelId || !senderId) return null;
    if (activity.serviceUrl) {
      if (!isAllowedTeamsServiceUrl(activity.serviceUrl)) {
        throw new Error('invalid_teams_service_url');
      }
      rememberValidatedServiceUrl(ctx.bot.botId, channelId, activity.serviceUrl);
    }
    return {
      pluginId: CHANNEL_BUILTIN_IDS.TEAMS,
      botId: ctx.bot.botId,
      channelId,
      senderId,
      senderName: activity.from?.name,
      messageId: activity.id,
      replyToId: activity.replyToId,
      token,
      optionIndex,
      raw: activity,
    };
  },

  async normalizeInbound(_req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null> {
    const activity = parseTeamsActivity(rawBody);
    if (!activity || activity.type !== 'message') return null;
    const channelId = activity.conversation?.id?.trim() ?? '';
    const senderId = activity.from?.id?.trim() ?? '';
    if (!channelId || !senderId) return null;
    if (activity.recipient?.id && senderId === activity.recipient.id) return null;

    // Validate and remember serviceUrl against strict SSRF allowlist when supplied on inbound activity.
    if (activity.serviceUrl) {
      if (!isAllowedTeamsServiceUrl(activity.serviceUrl)) {
        throw new Error('invalid_teams_service_url');
      }
      rememberValidatedServiceUrl(ctx.bot.botId, channelId, activity.serviceUrl);
    }

    const cleanedText = stripTeamsMentions(activity.text ?? '');
    const attachments: ChannelAttachment[] = (activity.attachments ?? [])
      .filter((a) => typeof a.contentUrl === 'string' && isSafeHttpUrl(a.contentUrl))
      .map((a) => ({
        name: a.name || 'attachment',
        url: a.contentUrl!,
        mimeType: a.contentType,
      }));
    if (!cleanedText && attachments.length === 0) return null;

    const cmd = parseChannelCommand(cleanedText);
    return {
      pluginId: CHANNEL_BUILTIN_IDS.TEAMS,
      botId: ctx.bot.botId,
      channelId,
      channelName: activity.conversation?.name,
      senderId,
      senderName: activity.from?.name,
      messageId: activity.id ? `teams:${activity.id}` : undefined,
      replyToId: activity.id,
      threadId: activity.replyToId ?? activity.id,
      text: cleanedText,
      attachments: attachments.length > 0 ? attachments : undefined,
      isCommand: cmd.isCommand,
      command: cmd.command,
      args: cmd.args,
      raw: activity,
    };
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const webhookUrl = (ctx.bot.config.webhookUrl ?? '').trim();
    const linkLines = formatChannelAttachmentLines(msg.attachments, { serverUrl: ctx.serverUrl });
    const fullText = linkLines ? `${msg.text}\n\n${linkLines}` : msg.text;
    const secrets = [ctx.bot.config.webhookSecret ?? '', ctx.bot.config.appPassword ?? ''];
    const serviceUrl = resolveServiceUrl(ctx, msg.channelId);

    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY || (!serviceUrl && webhookUrl)) {
      if (!webhookUrl || !isSafeHttpUrl(webhookUrl)) {
        return { ok: false, error: 'invalid_teams_webhook_url' };
      }
      const chunks = splitChannelMessage(fullText, 12_000);
      try {
        for (const chunk of chunks) {
          const card = buildTeamsAdaptiveCard('IM.codes', chunk);
          const res = await fetchImpl(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(wrapWorkflowAdaptiveCard(card)),
            redirect: 'manual',
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) return { ok: false, error: `http_${res.status}` };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: sanitizeChannelError(err, secrets) };
      }
    }

    if (!serviceUrl) {
      return { ok: false, error: 'invalid_teams_service_url' };
    }
    if (!msg.channelId) {
      return { ok: false, error: 'missing_channel_id' };
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = (ctx.bot.config.appPassword ?? '').trim();
    if (token) headers.Authorization = `Bearer ${token}`;

    try {
      let lastId: string | undefined;
      for (const chunk of splitChannelMessage(fullText, 12_000)) {
        const res = await fetchImpl(
          `${serviceUrl}/v3/conversations/${encodeURIComponent(msg.channelId)}/activities`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              type: 'message',
              text: chunk,
              textFormat: 'markdown',
              ...(msg.replyToId ? { replyToId: msg.replyToId } : {}),
            }),
            redirect: 'manual',
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (!res.ok) return { ok: false, error: `http_${res.status}` };
        const body = await res.json().catch(() => null) as { id?: string } | null;
        if (typeof body?.id === 'string') lastId = body.id;
      }
      return { ok: true, externalMessageId: lastId };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, secrets) };
    }
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const webhookUrl = (ctx.bot.config.webhookUrl ?? '').trim();
    const title = ['IM.codes 审批确认', card.projectName, card.sessionLabel].filter(Boolean).join(' · ');
    const actions = card.options.slice(0, 6).map((opt, idx) => ({
      title: `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`,
      style: card.recommendedIndex === idx ? ('positive' as const) : ('default' as const),
      data: { imcodesApprovalToken: card.token, optionIndex: idx },
    }));
    const adaptive = buildTeamsAdaptiveCard(title, card.question, actions);
    const secrets = [ctx.bot.config.webhookSecret ?? '', ctx.bot.config.appPassword ?? ''];
    const serviceUrl = resolveServiceUrl(ctx, card.channelId);

    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY || (!serviceUrl && webhookUrl)) {
      if (!webhookUrl || !isSafeHttpUrl(webhookUrl)) {
        return { ok: false, error: 'invalid_teams_webhook_url' };
      }
      try {
        const res = await fetchImpl(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(wrapWorkflowAdaptiveCard(adaptive)),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        return res.ok ? { ok: true } : { ok: false, error: `http_${res.status}` };
      } catch (err) {
        return { ok: false, error: sanitizeChannelError(err, secrets) };
      }
    }

    if (!serviceUrl) return { ok: false, error: 'invalid_teams_service_url' };
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = (ctx.bot.config.appPassword ?? '').trim();
    if (token) headers.Authorization = `Bearer ${token}`;

    try {
      const res = await fetchImpl(
        `${serviceUrl}/v3/conversations/${encodeURIComponent(card.channelId)}/activities`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            type: 'message',
            text: formatChannelApprovalCardText(card),
            ...(card.replyToId ? { replyToId: card.replyToId } : {}),
            attachments: [
              { contentType: 'application/vnd.microsoft.card.adaptive', content: adaptive },
            ],
          }),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) return { ok: false, error: `http_${res.status}` };
      const body = await res.json().catch(() => null) as { id?: string } | null;
      return { ok: true, externalMessageId: typeof body?.id === 'string' ? body.id : undefined };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, secrets) };
    }
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    if (ctx.bot.transport === CHANNEL_TRANSPORTS.OUTBOUND_ONLY) {
      const res = await this.sendOutbound({
        pluginId: CHANNEL_BUILTIN_IDS.TEAMS,
        botId: ctx.bot.botId,
        channelId: 'test',
        text: 'IM.codes Microsoft Teams webhook test ping',
      }, ctx);
      return res.ok ? { ok: true, message: 'ok' } : { ok: false, message: res.error ?? 'delivery_failed' };
    }
    const serviceUrl = (ctx.bot.config.defaultServiceUrl ?? '').trim();
    if (serviceUrl && !isAllowedTeamsServiceUrl(serviceUrl)) {
      return { ok: false, message: 'invalid_teams_service_url' };
    }
    if (!(ctx.bot.config.webhookSecret ?? '').trim()) {
      return { ok: false, message: 'missing_webhook_secret' };
    }
    return { ok: true, message: 'teams_webhook_config_ok' };
  },
};
