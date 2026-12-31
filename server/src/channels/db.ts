import type { Database } from '../db/client.js';
import {
  CHANNEL_LIMITS,
  CHANNEL_RUNTIME_STATUSES,
  CHANNEL_TRANSPORTS,
  CHANNEL_WEBHOOK_SUBPATH,
  isChannelRuntimeStatus,
  isChannelTransport,
  type ChannelBindingDto,
  type ChannelBotDto,
  type ChannelNotifyConfig,
  type ChannelRuntimeStatus,
  type ChannelTransport,
  type DaemonChannelBotRecord,
} from '../../../shared/channel-plugins.js';
import { decryptBotConfig, encryptBotConfig, randomHex, sha256Hex } from '../security/crypto.js';
import { parseJsonStringArray, parseNotifyConfig, readConfiguredKeyNames } from './security.js';
import { getChannelPlugin } from './registry.js';

export interface PlatformBotRow {
  id: string;
  user_id: string;
  platform: string;
  label: string | null;
  config_encrypted: string;
  transport: string | null;
  enabled: boolean | null;
  default_server_id: string | null;
  default_session_name: string | null;
  allowed_channels_json: string | null;
  allowed_users_json: string | null;
  notify_config_json: string | null;
  runtime_status: string | null;
  runtime_error: string | null;
  last_event_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
}

export interface ChannelBindingRow {
  id: string;
  server_id: string;
  platform: string;
  channel_id: string;
  binding_type: string;
  target: string;
  bot_id: string | null;
  created_at: number | string;
}

export interface ChannelApprovalTokenRow {
  token: string;
  user_id: string;
  bot_id: string;
  server_id: string;
  session_name: string;
  tool_use_id: string | null;
  ask_question_event_id: string | null;
  channel_id: string;
  reply_to_id: string | null;
  options_json: string;
  expires_at: number | string;
  answered_at: number | string | null;
  answered_by: string | null;
  answer_text: string | null;
  created_at: number | string;
}

const BOT_SELECT_COLS = `
  id, user_id, platform, label, config_encrypted,
  transport, enabled, default_server_id, default_session_name,
  allowed_channels_json, allowed_users_json, notify_config_json,
  runtime_status, runtime_error, last_event_at, created_at, updated_at
`;

function toNum(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function normalizeBotTransport(raw: string | null | undefined): ChannelTransport {
  return isChannelTransport(raw) ? raw : CHANNEL_TRANSPORTS.WEBHOOK;
}

export function normalizeRuntimeStatus(raw: string | null | undefined): ChannelRuntimeStatus {
  return isChannelRuntimeStatus(raw) ? raw : CHANNEL_RUNTIME_STATUSES.IDLE;
}

export function buildWebhookUrl(serverUrl: string, pluginId: string, botId: string, transport: ChannelTransport): string | null {
  if (transport !== CHANNEL_TRANSPORTS.WEBHOOK) return null;
  const base = serverUrl.replace(/\/+$/, '');
  return `${base}/webhook${CHANNEL_WEBHOOK_SUBPATH}/${pluginId}/${botId}`;
}

export function rowToChannelBotDto(
  row: PlatformBotRow,
  encryptionKey: string | undefined,
  serverUrl: string,
): ChannelBotDto {
  let configuredKeys: string[] = [];
  if (encryptionKey && row.config_encrypted) {
    try {
      configuredKeys = readConfiguredKeyNames(decryptBotConfig(row.config_encrypted, encryptionKey));
    } catch {
      configuredKeys = [];
    }
  }
  const transport = normalizeBotTransport(row.transport);
  return {
    botId: row.id,
    pluginId: row.platform,
    label: row.label,
    transport,
    enabled: row.enabled !== false,
    defaultServerId: row.default_server_id ?? null,
    defaultSessionName: row.default_session_name ?? null,
    allowedChannels: parseJsonStringArray(row.allowed_channels_json),
    allowedUsers: parseJsonStringArray(row.allowed_users_json),
    notifyConfig: parseNotifyConfig(row.notify_config_json),
    configuredKeys,
    runtimeStatus: normalizeRuntimeStatus(row.runtime_status),
    runtimeError: row.runtime_error ?? null,
    lastEventAt: toNum(row.last_event_at),
    webhookUrl: buildWebhookUrl(serverUrl, row.platform, row.id, transport),
    createdAt: toNum(row.created_at) ?? 0,
    updatedAt: toNum(row.updated_at) ?? 0,
  };
}

export function rowToChannelBindingDto(row: ChannelBindingRow): ChannelBindingDto {
  return {
    id: row.id,
    serverId: row.server_id,
    platform: row.platform,
    channelId: row.channel_id,
    bindingType: row.binding_type,
    target: row.target,
    botId: row.bot_id,
    createdAt: toNum(row.created_at) ?? 0,
  };
}

export async function listUserChannelBots(db: Database, userId: string): Promise<PlatformBotRow[]> {
  return db.query<PlatformBotRow>(
    `SELECT ${BOT_SELECT_COLS} FROM platform_bots WHERE user_id = $1 ORDER BY created_at DESC`,
    [userId],
  );
}

export async function getUserChannelBot(db: Database, botId: string, userId: string): Promise<PlatformBotRow | null> {
  return db.queryOne<PlatformBotRow>(
    `SELECT ${BOT_SELECT_COLS} FROM platform_bots WHERE id = $1 AND user_id = $2`,
    [botId, userId],
  );
}

export async function getChannelBotByIdAndPlugin(
  db: Database,
  botId: string,
  pluginId: string,
): Promise<PlatformBotRow | null> {
  return db.queryOne<PlatformBotRow>(
    `SELECT ${BOT_SELECT_COLS} FROM platform_bots WHERE id = $1 AND platform = $2`,
    [botId, pluginId],
  );
}

export async function getChannelBotById(db: Database, botId: string): Promise<PlatformBotRow | null> {
  return db.queryOne<PlatformBotRow>(
    `SELECT ${BOT_SELECT_COLS} FROM platform_bots WHERE id = $1`,
    [botId],
  );
}

export async function insertChannelBot(
  db: Database,
  params: {
    userId: string;
    pluginId: string;
    label: string | null;
    transport: ChannelTransport;
    enabled: boolean;
    config: Record<string, string>;
    encryptionKey: string;
    defaultServerId: string | null;
    defaultSessionName: string | null;
    allowedChannels: string[];
    allowedUsers: string[];
    notifyConfig: ChannelNotifyConfig;
  },
): Promise<PlatformBotRow> {
  const id = randomHex(16);
  const now = Date.now();
  const configEncrypted = encryptBotConfig(params.config, params.encryptionKey);
  await db.execute(
    `INSERT INTO platform_bots (
       id, user_id, platform, label, config_encrypted,
       transport, enabled, default_server_id, default_session_name,
       allowed_channels_json, allowed_users_json, notify_config_json,
       runtime_status, runtime_error, last_event_at, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NULL,NULL,$14,$14)`,
    [
      id,
      params.userId,
      params.pluginId,
      params.label,
      configEncrypted,
      params.transport,
      params.enabled,
      params.defaultServerId,
      params.defaultSessionName,
      JSON.stringify(params.allowedChannels),
      JSON.stringify(params.allowedUsers),
      JSON.stringify(params.notifyConfig),
      CHANNEL_RUNTIME_STATUSES.IDLE,
      now,
    ],
  );
  const created = await getUserChannelBot(db, id, params.userId);
  if (!created) throw new Error('channel_bot_insert_failed');
  return created;
}

export async function updateChannelBotRow(
  db: Database,
  botId: string,
  userId: string,
  patch: {
    label?: string | null;
    transport?: ChannelTransport;
    enabled?: boolean;
    configEncrypted?: string;
    defaultServerId?: string | null;
    defaultSessionName?: string | null;
    allowedChannels?: string[];
    allowedUsers?: string[];
    notifyConfig?: ChannelNotifyConfig;
  },
): Promise<PlatformBotRow | null> {
  const existing = await getUserChannelBot(db, botId, userId);
  if (!existing) return null;
  const now = Date.now();
  await db.execute(
    `UPDATE platform_bots SET
       label = $1,
       transport = $2,
       enabled = $3,
       config_encrypted = $4,
       default_server_id = $5,
       default_session_name = $6,
       allowed_channels_json = $7,
       allowed_users_json = $8,
       notify_config_json = $9,
       updated_at = $10
     WHERE id = $11 AND user_id = $12`,
    [
      patch.label !== undefined ? patch.label : existing.label,
      patch.transport ?? normalizeBotTransport(existing.transport),
      patch.enabled !== undefined ? patch.enabled : (existing.enabled !== false),
      patch.configEncrypted ?? existing.config_encrypted,
      patch.defaultServerId !== undefined ? patch.defaultServerId : existing.default_server_id,
      patch.defaultSessionName !== undefined ? patch.defaultSessionName : existing.default_session_name,
      patch.allowedChannels !== undefined ? JSON.stringify(patch.allowedChannels) : (existing.allowed_channels_json ?? '[]'),
      patch.allowedUsers !== undefined ? JSON.stringify(patch.allowedUsers) : (existing.allowed_users_json ?? '[]'),
      patch.notifyConfig !== undefined ? JSON.stringify(patch.notifyConfig) : (existing.notify_config_json ?? '{}'),
      now,
      botId,
      userId,
    ],
  );
  return getUserChannelBot(db, botId, userId);
}

export async function updateChannelBotRuntimeStatus(
  db: Database,
  botId: string,
  status: ChannelRuntimeStatus,
  error: string | null = null,
  lastEventAt?: number,
): Promise<void> {
  const now = Date.now();
  await db.execute(
    `UPDATE platform_bots SET
       runtime_status = $1,
       runtime_error = $2,
       last_event_at = COALESCE($3, last_event_at),
       updated_at = $4
     WHERE id = $5`,
    [status, error ? error.slice(0, 500) : null, lastEventAt ?? null, now, botId],
  );
}

export async function listBindingsForBot(db: Database, botId: string): Promise<ChannelBindingRow[]> {
  return db.query<ChannelBindingRow>(
    `SELECT id, server_id, platform, channel_id, binding_type, target, bot_id, created_at
       FROM channel_bindings
      WHERE bot_id = $1
      ORDER BY created_at DESC`,
    [botId],
  );
}

export async function listDaemonLongConnBots(
  db: Database,
  encryptionKey: string,
  serverId: string,
  ownerUserId: string,
): Promise<DaemonChannelBotRecord[]> {
  const rows = await db.query<PlatformBotRow>(
    `SELECT ${BOT_SELECT_COLS}
       FROM platform_bots
      WHERE user_id = $1
        AND transport = $2
        AND enabled = TRUE
        AND default_server_id = $3
      ORDER BY created_at ASC`,
    [ownerUserId, CHANNEL_TRANSPORTS.LONG_CONN, serverId],
  );
  const out: DaemonChannelBotRecord[] = [];
  for (const row of rows) {
    let config: Record<string, string>;
    try {
      config = decryptBotConfig(row.config_encrypted, encryptionKey);
    } catch {
      continue;
    }
    const bindings = (await listBindingsForBot(db, row.id)).map(rowToChannelBindingDto);
    const allowedChannels = parseJsonStringArray(row.allowed_channels_json);
    const allowedUsers = parseJsonStringArray(row.allowed_users_json);
    const notifyConfig = parseNotifyConfig(row.notify_config_json);
    const configHash = sha256Hex(JSON.stringify({
      pluginId: row.platform,
      config,
      defaultServerId: row.default_server_id,
      defaultSessionName: row.default_session_name,
      allowedChannels,
      allowedUsers,
      notifyConfig,
      enabled: row.enabled !== false,
    }));
    out.push({
      botId: row.id,
      pluginId: row.platform,
      label: row.label,
      transport: CHANNEL_TRANSPORTS.LONG_CONN,
      enabled: row.enabled !== false,
      defaultServerId: row.default_server_id ?? null,
      defaultSessionName: row.default_session_name ?? null,
      allowedChannels,
      allowedUsers,
      notifyConfig,
      config,
      bindings,
      configHash,
      updatedAt: toNum(row.updated_at) ?? 0,
    });
  }
  return out;
}

export async function listBotsForNotification(
  db: Database,
  userId: string,
  field: 'askQuestion' | 'workReports' | 'cronAlerts',
  serverId?: string | null,
): Promise<PlatformBotRow[]> {
  const rows = await db.query<PlatformBotRow>(
    `SELECT ${BOT_SELECT_COLS}
       FROM platform_bots
      WHERE user_id = $1 AND enabled = TRUE
      ORDER BY created_at ASC`,
    [userId],
  );
  return rows.filter((row) => {
    const notify = parseNotifyConfig(row.notify_config_json);
    if (notify[field] !== true) return false;
    if (serverId && row.default_server_id && row.default_server_id !== serverId) return false;
    return Boolean(getChannelPlugin(row.platform));
  });
}

export async function createApprovalToken(
  db: Database,
  params: {
    userId: string;
    botId: string;
    serverId: string;
    sessionName: string;
    toolUseId?: string | null;
    askQuestionEventId?: string | null;
    channelId: string;
    replyToId?: string | null;
    options: string[];
    ttlMs?: number;
  },
): Promise<{ token: string; expiresAt: number }> {
  const now = Date.now();
  const token = randomHex(24);
  const expiresAt = now + (params.ttlMs ?? CHANNEL_LIMITS.APPROVAL_TOKEN_TTL_MS);
  await db.execute(
    `INSERT INTO channel_approval_tokens (
       token, user_id, bot_id, server_id, session_name,
       tool_use_id, ask_question_event_id, channel_id, reply_to_id,
       options_json, expires_at, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      token,
      params.userId,
      params.botId,
      params.serverId,
      params.sessionName,
      params.toolUseId ?? null,
      params.askQuestionEventId ?? null,
      params.channelId,
      params.replyToId ?? null,
      JSON.stringify(params.options),
      expiresAt,
      now,
    ],
  );
  return { token, expiresAt };
}

/** Atomically claim a single-use approval token. Returns null if already used, missing, or expired. */
export async function claimApprovalToken(
  db: Database,
  params: {
    token: string;
    botId?: string;
    channelId?: string;
    answeredBy: string;
    answerText: string;
    now?: number;
  },
): Promise<ChannelApprovalTokenRow | null> {
  const now = params.now ?? Date.now();
  if (params.botId && params.channelId) {
    return db.queryOne<ChannelApprovalTokenRow>(
      `UPDATE channel_approval_tokens
          SET answered_at = $1, answered_by = $2, answer_text = $3
        WHERE token = $4
          AND bot_id = $5
          AND channel_id = $6
          AND answered_at IS NULL
          AND expires_at > $1
        RETURNING *`,
      [now, params.answeredBy, params.answerText, params.token, params.botId, params.channelId],
    );
  }
  return db.queryOne<ChannelApprovalTokenRow>(
    `UPDATE channel_approval_tokens
        SET answered_at = $1, answered_by = $2, answer_text = $3
      WHERE token = $4
        AND answered_at IS NULL
        AND expires_at > $1
      RETURNING *`,
    [now, params.answeredBy, params.answerText, params.token],
  );
}

export async function findLatestActiveApprovalToken(
  db: Database,
  botId: string,
  channelId: string,
  now = Date.now(),
): Promise<ChannelApprovalTokenRow | null> {
  return db.queryOne<ChannelApprovalTokenRow>(
    `SELECT *
       FROM channel_approval_tokens
      WHERE bot_id = $1
        AND channel_id = $2
        AND answered_at IS NULL
        AND expires_at > $3
      ORDER BY created_at DESC
      LIMIT 1`,
    [botId, channelId, now],
  );
}

/** Atomically release a claimed approval token if delivery to daemon was definitively offline/failed. */
export async function releaseApprovalTokenClaim(
  db: Database,
  token: string,
  claimedAt: number,
): Promise<boolean> {
  const res = await db.execute(
    `UPDATE channel_approval_tokens
        SET answered_at = NULL, answered_by = NULL, answer_text = NULL
      WHERE token = $1
        AND answered_at = $2`,
    [token, claimedAt],
  );
  return (res?.changes ?? 0) > 0;
}

/** Atomically claim an inbound webhook messageId for multi-pod dedup, reusing expired keys. */
export async function claimInboundDedup(
  db: Database,
  botId: string,
  messageId: string,
  ttlMs = CHANNEL_LIMITS.DEDUP_TTL_MS,
  now = Date.now(),
): Promise<boolean> {
  const row = await db.queryOne<{ message_id: string }>(
    `INSERT INTO channel_inbound_dedup (bot_id, message_id, expires_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (bot_id, message_id) DO UPDATE
       SET expires_at = EXCLUDED.expires_at
       WHERE channel_inbound_dedup.expires_at <= $4
     RETURNING message_id`,
    [botId, messageId, now + ttlMs, now],
  );
  return Boolean(row);
}

export async function cleanupExpiredChannelRows(db: Database, now = Date.now()): Promise<void> {
  await db.execute('DELETE FROM channel_inbound_dedup WHERE expires_at <= $1', [now]);
  await db.execute('DELETE FROM channel_approval_tokens WHERE expires_at <= $1', [now]);
}

let cleanupTimer: ReturnType<typeof setInterval> | null = null;

export function startChannelCleanupTimer(db: Database, intervalMs = CHANNEL_LIMITS.CLEANUP_INTERVAL_MS): () => void {
  if (cleanupTimer) {
    return () => {
      if (cleanupTimer) {
        clearInterval(cleanupTimer);
        cleanupTimer = null;
      }
    };
  }
  cleanupTimer = setInterval(() => {
    void cleanupExpiredChannelRows(db).catch(() => {});
  }, intervalMs);
  cleanupTimer.unref?.();
  return () => {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  };
}
