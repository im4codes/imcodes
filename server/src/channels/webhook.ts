import { Hono, type Context } from 'hono';
import type { Env } from '../env.js';
import {
  CHANNEL_LIMITS,
  CHANNEL_WEBHOOK_SUBPATH,
  CHANNEL_WS_TYPES,
} from '../../../shared/channel-plugins.js';
import { AUTH_ERROR_CODES } from '../../../shared/auth-error-codes.js';
import { decryptBotConfig } from '../security/crypto.js';
import { isUserActive } from '../security/user-status.js';
import { rateLimiter } from '../security/lockout.js';
import { findChannelBindingByPlatformChannel } from '../db/queries.js';
import { WsBridge } from '../ws/bridge.js';
import logger from '../util/logger.js';
import {
  claimInboundDedup,
  getChannelBotByIdAndPlugin,
  normalizeBotTransport,
  updateChannelBotRuntimeStatus,
} from './db.js';
import { getChannelPlugin } from './registry.js';
import {
  isAllowedByAllowlist,
  parseJsonStringArray,
  parseNotifyConfig,
  sanitizeChannelError,
} from './security.js';
import { handleChannelApprovalAction } from './ask-card.js';
import type { ServerChannelPluginContext } from './types.js';

export const channelWebhookRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

async function readBoundedRawBody(req: Request, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  const clHeader = req.headers.get('content-length');
  if (clHeader) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) return { ok: false };
  }
  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) return { ok: false };
  return { ok: true, text: new TextDecoder('utf-8').decode(buf) };
}

function respondChallenge(
  c: Context,
  result: { status?: number; headers?: Record<string, string>; body?: string | Record<string, unknown> },
): Response {
  const status = (result.status ?? 200) as 200;
  if (result.headers) {
    for (const [k, v] of Object.entries(result.headers)) {
      c.header(k, v);
    }
  }
  if (typeof result.body === 'string') {
    return c.text(result.body, status);
  }
  return c.json(result.body ?? { ok: true }, status);
}

async function handleChannelWebhook(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
): Promise<Response> {
  const pluginId = (c.req.param('pluginId') ?? '').toLowerCase();
  const botId = c.req.param('botId') ?? '';

  const plugin = getChannelPlugin(pluginId);
  if (!plugin) return c.json({ error: 'unknown_plugin' }, 404);
  if (!c.env.BOT_ENCRYPTION_KEY) return c.json({ error: 'server_misconfigured' }, 500);

  let rawBody = '';
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const bounded = await readBoundedRawBody(c.req.raw, CHANNEL_LIMITS.MAX_WEBHOOK_BODY_BYTES);
    if (!bounded.ok) return c.json({ error: 'payload_too_large' }, 413);
    rawBody = bounded.text;
  }

  const row = await getChannelBotByIdAndPlugin(c.env.DB, botId, pluginId);
  if (!row) return c.json({ error: 'bot_not_found' }, 404);
  if (row.enabled === false) return c.json({ error: 'bot_disabled' }, 403);
  if (!await isUserActive(c.env.DB, row.user_id)) {
    return c.json({ error: AUTH_ERROR_CODES.ACCOUNT_DISABLED }, 403);
  }

  let decryptedConfig: Record<string, string>;
  try {
    decryptedConfig = decryptBotConfig(row.config_encrypted, c.env.BOT_ENCRYPTION_KEY);
  } catch (err) {
    logger.error({ botId, pluginId, err: sanitizeChannelError(err) }, 'Channel webhook decrypt failed');
    return c.json({ error: 'server_error' }, 500);
  }

  const allowedChannels = parseJsonStringArray(row.allowed_channels_json);
  const allowedUsers = parseJsonStringArray(row.allowed_users_json);
  const ctx: ServerChannelPluginContext = {
    bot: {
      botId: row.id,
      userId: row.user_id,
      platform: row.platform,
      config: decryptedConfig,
      transport: normalizeBotTransport(row.transport),
      enabled: true,
      label: row.label,
      defaultServerId: row.default_server_id ?? null,
      defaultSessionName: row.default_session_name ?? null,
      allowedChannels,
      allowedUsers,
      notifyConfig: parseNotifyConfig(row.notify_config_json),
    },
    serverUrl: c.env.SERVER_URL ?? '',
    db: c.env.DB,
  };

  // Challenge handling (GET verification or POST handshake such as Discord PING / challenge JSON)
  if (plugin.handleChallenge) {
    const challenge = await plugin.handleChallenge(c.req.raw, rawBody, ctx);
    if (challenge?.handled) {
      return respondChallenge(c, challenge);
    }
  }
  if (c.req.method === 'GET') {
    return c.json({ error: 'method_not_allowed' }, 405);
  }

  // Fail closed when plugin lacks verification or verification rejects.
  if (!plugin.verifyInbound) {
    return c.json({ error: 'inbound_not_supported' }, 404);
  }
  let verified = false;
  try {
    verified = await plugin.verifyInbound(c.req.raw, rawBody, ctx);
  } catch (err) {
    logger.warn({ botId, pluginId, err: sanitizeChannelError(err) }, 'Channel verifyInbound threw');
    return c.json({ error: 'verification_error' }, 500);
  }
  if (!verified) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  // Rate limit per bot
  const rateAllowed = await rateLimiter.checkAsync(`chan:${pluginId}:${botId}`, CHANNEL_LIMITS.RATE_LIMIT_PER_MIN, 60_000);
  if (!rateAllowed) {
    return c.json({ error: 'rate_limited', retryAfter: 60 }, 429);
  }

  // Interactive approval button / card action
  if (plugin.normalizeApprovalAction) {
    const action = await plugin.normalizeApprovalAction(c.req.raw, rawBody, ctx);
    if (action) {
      const res = await handleChannelApprovalAction(c.env.DB, c.env, row, action);
      void updateChannelBotRuntimeStatus(c.env.DB, row.id, 'online', null, Date.now()).catch(() => {});
      return c.json({ ok: res.ok, handled: res.handled, reason: res.reason });
    }
  }

  if (!plugin.normalizeInbound) {
    return c.json({ ok: true, ignored: true });
  }
  let event;
  try {
    event = await plugin.normalizeInbound(c.req.raw, rawBody, ctx);
  } catch (err) {
    logger.warn({ botId, pluginId, err: sanitizeChannelError(err) }, 'Channel normalizeInbound threw');
    return c.json({ error: 'normalization_error' }, 400);
  }
  if (!event) {
    return c.json({ ok: true, ignored: true });
  }

  if (event.messageId) {
    const firstSeen = await claimInboundDedup(c.env.DB, row.id, event.messageId);
    if (!firstSeen) {
      return c.json({ ok: true, duplicate: true });
    }
  }

  if (!isAllowedByAllowlist(allowedChannels, event.channelId)) {
    return c.json({ ok: true, ignored: true, reason: 'channel_not_allowed' });
  }
  if (!isAllowedByAllowlist(allowedUsers, event.senderId)) {
    return c.json({ ok: true, ignored: true, reason: 'sender_not_allowed' });
  }

  // Plain numeric reply shortcut for the latest active approval card on this channel
  if (!event.isCommand && event.text) {
    const approvalTry = await handleChannelApprovalAction(c.env.DB, c.env, row, {
      pluginId: event.pluginId,
      botId: event.botId,
      channelId: event.channelId,
      senderId: event.senderId,
      senderName: event.senderName,
      messageId: event.messageId,
      replyToId: event.replyToId,
      answerText: event.text,
    });
    if (approvalTry.handled) {
      void updateChannelBotRuntimeStatus(c.env.DB, row.id, 'online', null, Date.now()).catch(() => {});
      return c.json({ ok: approvalTry.ok, approvalHandled: true, reason: approvalTry.reason });
    }
  }

  const binding = await findChannelBindingByPlatformChannel(c.env.DB, event.pluginId, event.channelId, row.id);
  const targetServerId = binding?.server_id ?? row.default_server_id;
  if (!targetServerId) {
    return c.json({ ok: true, ignored: true, reason: 'no_target_server' });
  }

  const payload = JSON.stringify({
    type: CHANNEL_WS_TYPES.INBOUND,
    event,
    defaultSessionName: binding?.target ?? row.default_session_name ?? null,
    bindingType: binding?.binding_type ?? null,
    allowedChannels,
    allowedUsers,
  });
  const routed = await WsBridge.dispatchInboundRouteCluster(targetServerId, payload);
  void updateChannelBotRuntimeStatus(c.env.DB, row.id, routed ? 'online' : 'idle', null, Date.now()).catch(() => {});

  return c.json({ ok: true, routed });
}

channelWebhookRoutes.get(`${CHANNEL_WEBHOOK_SUBPATH}/:pluginId/:botId`, handleChannelWebhook);
channelWebhookRoutes.post(`${CHANNEL_WEBHOOK_SUBPATH}/:pluginId/:botId`, handleChannelWebhook);
