import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../env.js';
import {
  CHANNEL_DAEMON_BOTS_SUBPATH,
  CHANNEL_RUNTIME_STATUSES,
  CHANNEL_TRANSPORTS,
  CHANNEL_WS_TYPES,
  isChannelRuntimeStatus,
  isChannelTransport,
} from '../../../shared/channel-plugins.js';
import { requireAuth } from '../security/authorization.js';
import { authenticateDaemonServer, daemonAuthFailure } from '../security/daemon-auth.js';
import { checkDaemonSelfAccess } from '../routes/server.js';
import { decryptBotConfig, encryptBotConfig, randomHex } from '../security/crypto.js';
import { logAudit } from '../security/audit.js';
import { upsertChannelBinding } from '../db/queries.js';
import { WsBridge } from '../ws/bridge.js';
import {
  getChannelBotById,
  getUserChannelBot,
  insertChannelBot,
  listBindingsForBot,
  listDaemonLongConnBots,
  listUserChannelBots,
  normalizeBotTransport,
  rowToChannelBindingDto,
  rowToChannelBotDto,
  updateChannelBotRow,
  updateChannelBotRuntimeStatus,
} from './db.js';
import { getChannelPlugin, listChannelManifests } from './registry.js';
import {
  mergeBotConfigKeepingSecrets,
  normalizeStringList,
  parseJsonStringArray,
  parseNotifyConfig,
  sanitizeChannelError,
  validateBotConfigAgainstManifest,
} from './security.js';
import { dispatchDaemonBotTestCluster } from './cluster.js';
import type { ServerChannelPluginContext } from './types.js';

export const channelPluginRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
export const channelDaemonRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

channelPluginRoutes.use('/*', requireAuth());

const notifyConfigSchema = z.object({
  askQuestion: z.boolean().optional(),
  workReports: z.boolean().optional(),
  cronAlerts: z.boolean().optional(),
  targetChannelId: z.string().max(255).optional(),
}).optional();

const createBotSchema = z.object({
  pluginId: z.string().min(2).max(64),
  label: z.string().max(120).nullable().optional(),
  transport: z.string().optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.string()).default({}),
  defaultServerId: z.string().max(128).nullable().optional(),
  defaultSessionName: z.string().max(200).nullable().optional(),
  allowedChannels: z.array(z.string()).optional(),
  allowedUsers: z.array(z.string()).optional(),
  notifyConfig: notifyConfigSchema,
});

const patchBotSchema = z.object({
  label: z.string().max(120).nullable().optional(),
  transport: z.string().optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.string()).optional(),
  defaultServerId: z.string().max(128).nullable().optional(),
  defaultSessionName: z.string().max(200).nullable().optional(),
  allowedChannels: z.array(z.string()).optional(),
  allowedUsers: z.array(z.string()).optional(),
  notifyConfig: notifyConfigSchema,
});

const createBindingSchema = z.object({
  serverId: z.string().min(1).max(128),
  channelId: z.string().min(1).max(255),
  bindingType: z.string().min(1).max(32).default('session'),
  target: z.string().min(1).max(255),
});

async function userOwnsServer(db: Env['DB'], serverId: string, userId: string): Promise<boolean> {
  const row = await db.queryOne<{ user_id: string }>('SELECT user_id FROM servers WHERE id = $1', [serverId]);
  return Boolean(row && row.user_id === userId);
}

function notifyDaemonBotsSync(serverIds: Iterable<string | null | undefined>): void {
  const seen = new Set<string>();
  for (const id of serverIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const frame = JSON.stringify({ type: CHANNEL_WS_TYPES.BOTS_SYNC });
    void WsBridge.dispatchInboundRouteCluster(id, frame).catch(() => {});
  }
}

channelPluginRoutes.get('/catalog', (c) => {
  return c.json({ plugins: listChannelManifests() });
});

channelPluginRoutes.get('/bots', async (c) => {
  const userId = c.get('userId');
  const rows = await listUserChannelBots(c.env.DB, userId);
  return c.json({
    bots: rows.map((r) => rowToChannelBotDto(r, c.env.BOT_ENCRYPTION_KEY, c.env.SERVER_URL ?? '')),
  });
});

channelPluginRoutes.post('/bots', async (c) => {
  const userId = c.get('userId');
  if (!c.env.BOT_ENCRYPTION_KEY) return c.json({ error: 'server_misconfigured' }, 500);

  const body = await c.req.json().catch(() => null);
  const parsed = createBotSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body', detail: parsed.error.flatten() }, 400);

  const pluginId = parsed.data.pluginId.toLowerCase();
  const plugin = getChannelPlugin(pluginId);
  if (!plugin) return c.json({ error: 'unknown_plugin' }, 400);

  const transport = parsed.data.transport ?? plugin.manifest.defaultTransport;
  if (!isChannelTransport(transport) || !plugin.manifest.transports.includes(transport)) {
    return c.json({ error: 'unsupported_transport' }, 400);
  }

  const allowedChannels = normalizeStringList(parsed.data.allowedChannels);
  const allowedUsers = normalizeStringList(parsed.data.allowedUsers);
  if (!allowedChannels || !allowedUsers) return c.json({ error: 'invalid_allowlist' }, 400);

  const defaultServerId = parsed.data.defaultServerId?.trim() || null;
  if (defaultServerId && !await userOwnsServer(c.env.DB, defaultServerId, userId)) {
    return c.json({ error: 'forbidden' }, 403);
  }

  const validation = validateBotConfigAgainstManifest(plugin.manifest, transport, parsed.data.config);
  if (!validation.ok) {
    return c.json({ error: 'invalid_config', missing: validation.missing, invalid: validation.invalid }, 400);
  }

  const row = await insertChannelBot(c.env.DB, {
    userId,
    pluginId,
    label: parsed.data.label ?? null,
    transport,
    enabled: parsed.data.enabled ?? true,
    config: parsed.data.config,
    encryptionKey: c.env.BOT_ENCRYPTION_KEY,
    defaultServerId,
    defaultSessionName: parsed.data.defaultSessionName?.trim() || null,
    allowedChannels,
    allowedUsers,
    notifyConfig: parsed.data.notifyConfig ?? {},
  });

  await logAudit({ userId, action: 'channel_bot.create', details: { botId: row.id, pluginId, transport } }, c.env.DB);
  if (transport === CHANNEL_TRANSPORTS.LONG_CONN && defaultServerId) {
    notifyDaemonBotsSync([defaultServerId]);
  }
  return c.json({
    bot: rowToChannelBotDto(row, c.env.BOT_ENCRYPTION_KEY, c.env.SERVER_URL ?? ''),
  }, 201);
});

channelPluginRoutes.patch('/bots/:botId', async (c) => {
  const userId = c.get('userId');
  const botId = c.req.param('botId');
  if (!c.env.BOT_ENCRYPTION_KEY) return c.json({ error: 'server_misconfigured' }, 500);

  const existing = await getUserChannelBot(c.env.DB, botId, userId);
  if (!existing) return c.json({ error: 'not_found' }, 404);

  const plugin = getChannelPlugin(existing.platform);
  if (!plugin) return c.json({ error: 'unknown_plugin' }, 400);

  const body = await c.req.json().catch(() => null);
  const parsed = patchBotSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body', detail: parsed.error.flatten() }, 400);

  const nextTransport = parsed.data.transport !== undefined
    ? parsed.data.transport
    : normalizeBotTransport(existing.transport);
  if (!isChannelTransport(nextTransport) || !plugin.manifest.transports.includes(nextTransport)) {
    return c.json({ error: 'unsupported_transport' }, 400);
  }

  let nextAllowedChannels: string[] | undefined;
  if (parsed.data.allowedChannels !== undefined) {
    const normalized = normalizeStringList(parsed.data.allowedChannels);
    if (!normalized) return c.json({ error: 'invalid_allowlist' }, 400);
    nextAllowedChannels = normalized;
  }
  let nextAllowedUsers: string[] | undefined;
  if (parsed.data.allowedUsers !== undefined) {
    const normalized = normalizeStringList(parsed.data.allowedUsers);
    if (!normalized) return c.json({ error: 'invalid_allowlist' }, 400);
    nextAllowedUsers = normalized;
  }

  let nextDefaultServerId = existing.default_server_id;
  if (parsed.data.defaultServerId !== undefined) {
    nextDefaultServerId = parsed.data.defaultServerId?.trim() || null;
    if (nextDefaultServerId && !await userOwnsServer(c.env.DB, nextDefaultServerId, userId)) {
      return c.json({ error: 'forbidden' }, 403);
    }
  }

  let nextConfigEncrypted = existing.config_encrypted;
  const currentConfig = decryptBotConfig(existing.config_encrypted, c.env.BOT_ENCRYPTION_KEY);
  const mergedConfig = parsed.data.config
    ? mergeBotConfigKeepingSecrets(currentConfig, parsed.data.config, plugin.manifest)
    : currentConfig;

  const validation = validateBotConfigAgainstManifest(plugin.manifest, nextTransport, mergedConfig);
  if (!validation.ok) {
    return c.json({ error: 'invalid_config', missing: validation.missing, invalid: validation.invalid }, 400);
  }
  if (parsed.data.config) {
    nextConfigEncrypted = encryptBotConfig(mergedConfig, c.env.BOT_ENCRYPTION_KEY);
  }

  const updated = await updateChannelBotRow(c.env.DB, botId, userId, {
    label: parsed.data.label,
    transport: nextTransport,
    enabled: parsed.data.enabled,
    configEncrypted: nextConfigEncrypted,
    defaultServerId: parsed.data.defaultServerId !== undefined ? nextDefaultServerId : undefined,
    defaultSessionName: parsed.data.defaultSessionName !== undefined
      ? (parsed.data.defaultSessionName?.trim() || null)
      : undefined,
    allowedChannels: nextAllowedChannels,
    allowedUsers: nextAllowedUsers,
    notifyConfig: parsed.data.notifyConfig,
  });
  if (!updated) return c.json({ error: 'not_found' }, 404);

  if (
    normalizeBotTransport(existing.transport) === CHANNEL_TRANSPORTS.LONG_CONN
    || nextTransport === CHANNEL_TRANSPORTS.LONG_CONN
  ) {
    notifyDaemonBotsSync([existing.default_server_id, updated.default_server_id]);
  }
  return c.json({
    bot: rowToChannelBotDto(updated, c.env.BOT_ENCRYPTION_KEY, c.env.SERVER_URL ?? ''),
  });
});

channelPluginRoutes.delete('/bots/:botId', async (c) => {
  const userId = c.get('userId');
  const botId = c.req.param('botId');
  const existing = await getUserChannelBot(c.env.DB, botId, userId);
  if (!existing) return c.json({ error: 'not_found' }, 404);

  await c.env.DB.execute('DELETE FROM channel_bindings WHERE bot_id = $1', [botId]);
  await c.env.DB.execute('DELETE FROM platform_bots WHERE id = $1 AND user_id = $2', [botId, userId]);
  await logAudit({ userId, action: 'channel_bot.delete', details: { botId } }, c.env.DB);
  if (normalizeBotTransport(existing.transport) === CHANNEL_TRANSPORTS.LONG_CONN) {
    notifyDaemonBotsSync([existing.default_server_id]);
  }
  return c.json({ ok: true });
});

channelPluginRoutes.post('/bots/:botId/test', async (c) => {
  const userId = c.get('userId');
  const botId = c.req.param('botId');
  if (!c.env.BOT_ENCRYPTION_KEY) return c.json({ error: 'server_misconfigured' }, 500);

  const row = await getUserChannelBot(c.env.DB, botId, userId);
  if (!row) return c.json({ error: 'not_found' }, 404);
  const plugin = getChannelPlugin(row.platform);
  if (!plugin) return c.json({ error: 'unknown_plugin' }, 400);

  if (normalizeBotTransport(row.transport) === CHANNEL_TRANSPORTS.LONG_CONN) {
    if (!row.default_server_id) {
      return c.json({ ok: false, message: 'no_target_server' }, 400);
    }
    const res = await dispatchDaemonBotTestCluster(row.default_server_id, row.id);
    return c.json(res, res.ok ? 200 : 502);
  }

  if (!plugin.testConnection) {
    return c.json({ ok: true, message: 'Plugin does not define a remote connectivity test.' });
  }

  let config: Record<string, string>;
  try {
    config = decryptBotConfig(row.config_encrypted, c.env.BOT_ENCRYPTION_KEY);
  } catch (err) {
    return c.json({ ok: false, error: sanitizeChannelError(err) }, 500);
  }

  const ctx: ServerChannelPluginContext = {
    bot: {
      botId: row.id,
      userId: row.user_id,
      platform: row.platform,
      config,
      transport: normalizeBotTransport(row.transport),
      enabled: row.enabled !== false,
      label: row.label,
      defaultServerId: row.default_server_id ?? null,
      defaultSessionName: row.default_session_name ?? null,
      allowedChannels: parseJsonStringArray(row.allowed_channels_json),
      allowedUsers: parseJsonStringArray(row.allowed_users_json),
      notifyConfig: parseNotifyConfig(row.notify_config_json),
    },
    serverUrl: c.env.SERVER_URL ?? '',
    db: c.env.DB,
  };

  try {
    const res = await plugin.testConnection(ctx);
    return c.json(res, res.ok ? 200 : 502);
  } catch (err) {
    return c.json({ ok: false, error: sanitizeChannelError(err, Object.values(config)) }, 502);
  }
});

channelPluginRoutes.get('/bots/:botId/bindings', async (c) => {
  const userId = c.get('userId');
  const botId = c.req.param('botId');
  const row = await getUserChannelBot(c.env.DB, botId, userId);
  if (!row) return c.json({ error: 'not_found' }, 404);
  const bindings = await listBindingsForBot(c.env.DB, botId);
  return c.json({ bindings: bindings.map(rowToChannelBindingDto) });
});

channelPluginRoutes.post('/bots/:botId/bindings', async (c) => {
  const userId = c.get('userId');
  const botId = c.req.param('botId');
  const row = await getUserChannelBot(c.env.DB, botId, userId);
  if (!row) return c.json({ error: 'not_found' }, 404);

  const body = await c.req.json().catch(() => null);
  const parsed = createBindingSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body', detail: parsed.error.flatten() }, 400);

  if (!await userOwnsServer(c.env.DB, parsed.data.serverId, userId)) {
    return c.json({ error: 'forbidden' }, 403);
  }
  const id = randomHex(16);
  await upsertChannelBinding(
    c.env.DB,
    id,
    parsed.data.serverId,
    row.platform,
    parsed.data.channelId,
    parsed.data.bindingType,
    parsed.data.target,
    row.id,
  );
  if (normalizeBotTransport(row.transport) === CHANNEL_TRANSPORTS.LONG_CONN) {
    notifyDaemonBotsSync([row.default_server_id, parsed.data.serverId]);
  }
  const bindings = await listBindingsForBot(c.env.DB, botId);
  return c.json({ ok: true, bindings: bindings.map(rowToChannelBindingDto) }, 201);
});

channelPluginRoutes.delete('/bots/:botId/bindings/:bindingId', async (c) => {
  const userId = c.get('userId');
  const botId = c.req.param('botId');
  const bindingId = c.req.param('bindingId');
  const row = await getUserChannelBot(c.env.DB, botId, userId);
  if (!row) return c.json({ error: 'not_found' }, 404);

  await c.env.DB.execute('DELETE FROM channel_bindings WHERE id = $1 AND bot_id = $2', [bindingId, botId]);
  if (normalizeBotTransport(row.transport) === CHANNEL_TRANSPORTS.LONG_CONN) {
    notifyDaemonBotsSync([row.default_server_id]);
  }
  return c.json({ ok: true });
});

// ── Daemon-facing routes mounted under /api/server ───────────────────────────

channelDaemonRoutes.get(`/:id${CHANNEL_DAEMON_BOTS_SUBPATH}`, async (c) => {
  const authed = await authenticateDaemonServer(c, c.req.param('id') ?? null);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const denied = await checkDaemonSelfAccess(c, authed.auth, { blockSharedHost: true, denyParticipant: true });
  if (denied) return denied;
  if (!c.env.BOT_ENCRYPTION_KEY) return c.json({ error: 'server_misconfigured' }, 500);

  const bots = await listDaemonLongConnBots(
    c.env.DB,
    c.env.BOT_ENCRYPTION_KEY,
    authed.auth.serverId,
    authed.auth.userId,
  );
  return c.json({ bots });
});

channelDaemonRoutes.post(`/:id${CHANNEL_DAEMON_BOTS_SUBPATH}/:botId/status`, async (c) => {
  const authed = await authenticateDaemonServer(c, c.req.param('id') ?? null);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const denied = await checkDaemonSelfAccess(c, authed.auth, { blockSharedHost: true, denyParticipant: true });
  if (denied) return denied;

  const botId = c.req.param('botId');
  const botRow = await getChannelBotById(c.env.DB, botId);
  if (!botRow) return c.json({ error: 'not_found' }, 404);
  if (botRow.user_id !== authed.auth.userId) return c.json({ error: 'forbidden' }, 403);

  const body = await c.req.json().catch(() => null);
  const status = typeof body?.status === 'string' && isChannelRuntimeStatus(body.status)
    ? body.status
    : CHANNEL_RUNTIME_STATUSES.ERROR;
  const errMsg = typeof body?.error === 'string' ? sanitizeChannelError(body.error) : null;
  const lastEventAt = typeof body?.lastEventAt === 'number' && Number.isFinite(body.lastEventAt)
    ? body.lastEventAt
    : undefined;
  await updateChannelBotRuntimeStatus(c.env.DB, botId, status, errMsg, lastEventAt);
  return c.json({ ok: true });
});

channelDaemonRoutes.post(`/:id${CHANNEL_DAEMON_BOTS_SUBPATH}/:botId/outbound`, async (c) => {
  const authed = await authenticateDaemonServer(c, c.req.param('id') ?? null);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const denied = await checkDaemonSelfAccess(c, authed.auth, { blockSharedHost: true, denyParticipant: true });
  if (denied) return denied;
  if (!c.env.BOT_ENCRYPTION_KEY) return c.json({ error: 'server_misconfigured' }, 500);

  const botId = c.req.param('botId');
  const row = await getChannelBotById(c.env.DB, botId);
  if (!row) return c.json({ error: 'not_found' }, 404);
  if (row.user_id !== authed.auth.userId) return c.json({ error: 'forbidden' }, 403);
  if (row.enabled === false) return c.json({ error: 'bot_disabled' }, 403);

  const plugin = getChannelPlugin(row.platform);
  if (!plugin) return c.json({ error: 'unknown_plugin' }, 404);

  const body = await c.req.json().catch(() => null);
  const channelId = typeof body?.channelId === 'string' ? body.channelId.trim() : '';
  const text = typeof body?.text === 'string' ? body.text : '';
  const attachments = Array.isArray(body?.attachments) ? body.attachments : undefined;
  if (!channelId || (!text && (!attachments || attachments.length === 0))) {
    return c.json({ error: 'invalid_payload' }, 400);
  }

  let config: Record<string, string>;
  try {
    config = decryptBotConfig(row.config_encrypted, c.env.BOT_ENCRYPTION_KEY);
  } catch (err) {
    return c.json({ ok: false, error: sanitizeChannelError(err) }, 500);
  }

  const ctx: ServerChannelPluginContext = {
    bot: {
      botId: row.id,
      userId: row.user_id,
      platform: row.platform,
      config,
      transport: normalizeBotTransport(row.transport),
      enabled: true,
      label: row.label,
      defaultServerId: row.default_server_id ?? null,
      defaultSessionName: row.default_session_name ?? null,
      allowedChannels: parseJsonStringArray(row.allowed_channels_json),
      allowedUsers: parseJsonStringArray(row.allowed_users_json),
      notifyConfig: parseNotifyConfig(row.notify_config_json),
    },
    serverUrl: c.env.SERVER_URL ?? '',
    db: c.env.DB,
  };

  try {
    const res = await plugin.sendOutbound({
      pluginId: row.platform,
      botId: row.id,
      channelId,
      text,
      markdown: typeof body?.markdown === 'string' ? body.markdown : undefined,
      threadId: typeof body?.threadId === 'string' ? body.threadId : undefined,
      replyToId: typeof body?.replyToId === 'string' ? body.replyToId : undefined,
      ...(attachments ? { attachments } : {}),
    }, ctx);
    return c.json(res, res.ok ? 200 : 502);
  } catch (err) {
    return c.json({ ok: false, error: sanitizeChannelError(err, Object.values(config)) }, 502);
  }
});
