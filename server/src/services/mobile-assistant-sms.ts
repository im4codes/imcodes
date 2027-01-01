import crypto from 'node:crypto';
import { MOBILE_ASSISTANT_ERROR } from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_EVENT_CATEGORY,
  MOBILE_ASSISTANT_SMS_DEFAULT_FILTER_SCOPE,
  MOBILE_ASSISTANT_SMS_FILTER_REASON,
  MOBILE_ASSISTANT_SMS_LIMITS,
  MOBILE_ASSISTANT_SMS_READ_SOURCE,
  MOBILE_ASSISTANT_SMS_SOURCE,
  clampSmsListLimit,
  computeSmsDedupKey,
  defaultMobileAssistantSmsFilterConfig,
  evaluateSmsFilter,
  isLikelyOtpSms,
  matchesSmsRuleFilter,
  normalizeEventMetadata,
  normalizeMobileAssistantEventCategory,
  normalizeSmsBatchItem,
  normalizeSmsFilterConfig,
  normalizeSmsOptionalDeviceId,
  normalizeSmsOptionalText,
  normalizeSmsReadSource,
  normalizeSmsRequiredText,
  normalizeSmsSource,
  normalizeSmsTimestampMs,
  normalizeSmsWebhookPayload,
  type MobileAssistantEventCategory,
  type MobileAssistantSmsFilterConfig,
  type MobileAssistantSmsFilterReason,
  type MobileAssistantSmsMessage,
  type MobileAssistantSmsReadSource,
  type MobileAssistantSmsSource,
  type MobileAssistantSmsWebhook,
  type NormalizedSmsIngestItem,
} from '../../../shared/mobile-assistant-sms.js';
import type { Database } from '../db/client.js';
import type { BlobRef, BlobStorageService } from '../storage/blob-storage.js';
import logger from '../util/logger.js';
import {
  deleteAttachmentBlobsBestEffort,
  hydrateMessagesAttachments,
  listAttachmentBlobRefsByMessageIds,
  persistMessageAttachments,
  resolveMobileAssistantSmsBlobStorage,
  type PendingSmsAttachment,
} from './mobile-assistant-sms-attachments.js';
import {
  dispatchMatchingSmsRules,
  isSmsOwnedDevice as isOwnedDevice,
  type SmsRuleServiceResult,
} from './mobile-assistant-sms-rules.js';

export {
  createSmsRule,
  deleteSmsRule,
  listSmsRules,
  updateSmsRule,
  type MobileAssistantSmsRuleRow,
} from './mobile-assistant-sms-rules.js';

export interface MobileAssistantSmsWebhookRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  device_label: string | null;
  block_otp: boolean;
  filter_config_json: string | null;
  enabled: boolean;
  last_received_at: number | string | null;
  receive_count: number | string;
  created_at: number | string;
  updated_at: number | string;
}

export interface MobileAssistantSmsSettingsRow {
  user_id: string;
  scope_key: string;
  device_id: string | null;
  filter_config_json: string;
  updated_at: number | string;
}

export interface MobileAssistantSmsMessageRow {
  seq: number | string;
  id: string;
  user_id: string;
  source: string;
  category?: string | null;
  title?: string | null;
  app_name?: string | null;
  package_name?: string | null;
  metadata_json?: string | null;
  device_id: string | null;
  device_name: string | null;
  webhook_id: string | null;
  source_msg_id: string | null;
  dedup_hash: string;
  sender: string;
  body: string;
  received_at: number | string;
  created_at: number | string;
}

export type SmsServiceResult<T> = SmsRuleServiceResult<T>;

export interface SmsIngestSummary {
  accepted: number;
  attachmentsAccepted: number;
  deduped: number;
  duplicates: number;
  filteredOtp: number;
  filteredByRule: number;
  filteredByFilter: number;
  filteredReasons: Record<Exclude<MobileAssistantSmsFilterReason, 'ok'>, number>;
  maxSeq: number | null;
  insertedMessages: MobileAssistantSmsMessage[];
  rulesTriggered: number;
  rulesDispatched: number;
}

const WEBHOOK_SELECT_COLUMNS = `
  id, user_id, name, token_hash, token_prefix, device_label,
  block_otp, filter_config_json, enabled, last_received_at, receive_count,
  created_at, updated_at
`;

const MESSAGE_SELECT_COLUMNS = `
  seq, id, user_id, source, category, title, app_name, package_name, metadata_json,
  device_id, device_name, webhook_id, source_msg_id, dedup_hash, sender, body,
  received_at, created_at
`;

// Bounded in-memory per-token-hash fixed-window rate limiter (60 req/min).
const WEBHOOK_RATE_WINDOW_MS = 60_000;
const WEBHOOK_RATE_MAX_BUCKETS = 10_000;
const webhookRateBuckets = new Map<string, { windowStartMs: number; count: number }>();

export function resetSmsWebhookRateLimitsForTests(): void {
  webhookRateBuckets.clear();
}

export function consumeSmsWebhookRateLimit(tokenHash: string, now = Date.now()): boolean {
  const existing = webhookRateBuckets.get(tokenHash);
  if (!existing || now - existing.windowStartMs >= WEBHOOK_RATE_WINDOW_MS) {
    if (webhookRateBuckets.size >= WEBHOOK_RATE_MAX_BUCKETS) {
      for (const [key, bucket] of webhookRateBuckets) {
        if (now - bucket.windowStartMs >= WEBHOOK_RATE_WINDOW_MS) {
          webhookRateBuckets.delete(key);
        }
      }
      if (webhookRateBuckets.size >= WEBHOOK_RATE_MAX_BUCKETS) {
        const oldestKey = webhookRateBuckets.keys().next().value;
        if (oldestKey) webhookRateBuckets.delete(oldestKey);
      }
    }
    webhookRateBuckets.set(tokenHash, { windowStartMs: now, count: 1 });
    return true;
  }
  if (existing.count >= MOBILE_ASSISTANT_SMS_LIMITS.WEBHOOK_RATE_LIMIT_PER_MIN) {
    return false;
  }
  existing.count += 1;
  return true;
}

export function generateSmsWebhookToken(): string {
  return `${MOBILE_ASSISTANT_SMS_LIMITS.WEBHOOK_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashSmsWebhookToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function hashSmsDedupKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function toFiniteNumber(value: number | string | null | undefined, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function toNullableNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function deviceFilterScopeKey(deviceId: string): string {
  return `device:${deviceId}`;
}

function parseFilterConfigJson(raw: string | null | undefined): MobileAssistantSmsFilterConfig | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    // Persisted JSON arrays are already tokenized; preserve complete phrases without re-splitting.
    const normalized = normalizeSmsFilterConfig(parsed, { preserveArrayEntries: true });
    return normalized.ok ? normalized.value : null;
  } catch {
    return null;
  }
}

function toWebhookSummary(row: MobileAssistantSmsWebhookRow): MobileAssistantSmsWebhook {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    deviceLabel: row.device_label ?? null,
    blockOtp: Boolean(row.block_otp),
    filterConfig: parseFilterConfigJson(row.filter_config_json),
    enabled: Boolean(row.enabled),
    lastReceivedAt: toNullableNumber(row.last_received_at),
    receiveCount: Math.round(toFiniteNumber(row.receive_count, 0)),
    createdAt: Math.round(toFiniteNumber(row.created_at, 0)),
    updatedAt: Math.round(toFiniteNumber(row.updated_at, 0)),
  };
}

function parseMetadataJson(
  raw: string | null | undefined,
): Record<string, string | number | boolean | null> | null {
  if (!raw) return null;
  const parsed = normalizeEventMetadata(raw);
  return parsed.ok ? parsed.value : null;
}

function toSmsMessage(row: MobileAssistantSmsMessageRow): MobileAssistantSmsMessage {
  const source: MobileAssistantSmsSource =
    normalizeSmsSource(row.source) ?? MOBILE_ASSISTANT_SMS_SOURCE.WEBHOOK;
  const category: MobileAssistantEventCategory =
    normalizeMobileAssistantEventCategory(row.category) ?? MOBILE_ASSISTANT_EVENT_CATEGORY.SMS;
  const metadata = parseMetadataJson(row.metadata_json);
  return {
    seq: Math.round(toFiniteNumber(row.seq, 0)),
    id: row.id,
    source,
    category,
    ...(row.title ? { title: row.title } : {}),
    ...(row.app_name ? { appName: row.app_name } : {}),
    ...(row.package_name ? { packageName: row.package_name } : {}),
    ...(metadata ? { metadata } : {}),
    deviceId: row.device_id ?? null,
    deviceName: row.device_name ?? null,
    webhookId: row.webhook_id ?? null,
    sourceMsgId: row.source_msg_id ?? null,
    sender: row.sender,
    body: row.body,
    receivedAt: Math.round(toFiniteNumber(row.received_at, 0)),
    createdAt: Math.round(toFiniteNumber(row.created_at, 0)),
  };
}

// ---------------------------------------------------------------------------
// Filter settings (user default + per-device override)
// ---------------------------------------------------------------------------

export async function getSmsFilterSettings(
  db: Database,
  userId: string,
  deviceId?: string | null,
): Promise<{
  defaultConfig: MobileAssistantSmsFilterConfig;
  deviceConfig: MobileAssistantSmsFilterConfig | null;
  effectiveConfig: MobileAssistantSmsFilterConfig;
  deviceId: string | null;
}> {
  const defaultRow = await db.queryOne<MobileAssistantSmsSettingsRow>(
    `SELECT user_id, scope_key, device_id, filter_config_json, updated_at
       FROM mobile_assistant_sms_settings
      WHERE user_id = $1 AND scope_key = $2`,
    [userId, MOBILE_ASSISTANT_SMS_DEFAULT_FILTER_SCOPE],
  );
  const defaultConfig = parseFilterConfigJson(defaultRow?.filter_config_json)
    ?? defaultMobileAssistantSmsFilterConfig();

  let deviceConfig: MobileAssistantSmsFilterConfig | null = null;
  if (deviceId) {
    const devRow = await db.queryOne<MobileAssistantSmsSettingsRow>(
      `SELECT user_id, scope_key, device_id, filter_config_json, updated_at
         FROM mobile_assistant_sms_settings
        WHERE user_id = $1 AND scope_key = $2`,
      [userId, deviceFilterScopeKey(deviceId)],
    );
    deviceConfig = parseFilterConfigJson(devRow?.filter_config_json);
  }

  return {
    defaultConfig,
    deviceConfig,
    effectiveConfig: deviceConfig ?? defaultConfig,
    deviceId: deviceId ?? null,
  };
}

export async function saveSmsFilterSettings(
  db: Database,
  userId: string,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<SmsServiceResult<{
  defaultConfig: MobileAssistantSmsFilterConfig;
  deviceConfig: MobileAssistantSmsFilterConfig | null;
  effectiveConfig: MobileAssistantSmsFilterConfig;
  deviceId: string | null;
}>> {
  const deviceField = normalizeSmsOptionalDeviceId(body.deviceId);
  if (!deviceField.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' };
  }
  const deviceId = deviceField.value ?? null;
  if (deviceId && !(await isOwnedDevice(db, userId, deviceId))) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'device not registered' };
  }

  if (body.inheritDefault === true) {
    if (!deviceId) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'deviceId required for inheritDefault' };
    }
    await db.execute(
      `DELETE FROM mobile_assistant_sms_settings WHERE user_id = $1 AND scope_key = $2`,
      [userId, deviceFilterScopeKey(deviceId)],
    );
    return { ok: true, value: await getSmsFilterSettings(db, userId, deviceId) };
  }

  const candidate = body.filterConfig !== undefined ? body.filterConfig : body;
  const normalized = normalizeSmsFilterConfig(candidate);
  if (!normalized.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: normalized.error };
  }

  const scopeKey = deviceId ? deviceFilterScopeKey(deviceId) : MOBILE_ASSISTANT_SMS_DEFAULT_FILTER_SCOPE;
  await db.execute(
    `INSERT INTO mobile_assistant_sms_settings (
       user_id, scope_key, device_id, filter_config_json, updated_at
     ) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, scope_key) DO UPDATE SET
       device_id = EXCLUDED.device_id,
       filter_config_json = EXCLUDED.filter_config_json,
       updated_at = EXCLUDED.updated_at`,
    [userId, scopeKey, deviceId, JSON.stringify(normalized.value), now],
  );

  return { ok: true, value: await getSmsFilterSettings(db, userId, deviceId) };
}

// ---------------------------------------------------------------------------
// Per-user SMS webhooks (hashed token only; plaintext returned on create/rotate)
// ---------------------------------------------------------------------------

export async function listSmsWebhooks(
  db: Database,
  userId: string,
): Promise<MobileAssistantSmsWebhook[]> {
  const rows = await db.query<MobileAssistantSmsWebhookRow>(
    `SELECT ${WEBHOOK_SELECT_COLUMNS}
       FROM mobile_assistant_sms_webhooks
      WHERE user_id = $1
      ORDER BY created_at DESC, id DESC`,
    [userId],
  );
  return rows.map(toWebhookSummary);
}

export async function createSmsWebhook(
  db: Database,
  userId: string,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<SmsServiceResult<{ webhook: MobileAssistantSmsWebhook; token: string }>> {
  const name = normalizeSmsRequiredText(body.name, MOBILE_ASSISTANT_SMS_LIMITS.MAX_WEBHOOK_NAME_CHARS);
  if (!name) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'valid name is required' };
  }
  const rawDeviceLabel = body.deviceLabel;
  if (
    rawDeviceLabel !== undefined
    && rawDeviceLabel !== null
    && typeof rawDeviceLabel !== 'string'
  ) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceLabel' };
  }
  const deviceLabelRaw = normalizeSmsOptionalText(rawDeviceLabel, MOBILE_ASSISTANT_SMS_LIMITS.MAX_DEVICE_LABEL_CHARS);
  if (deviceLabelRaw === null && rawDeviceLabel !== null && typeof rawDeviceLabel === 'string' && rawDeviceLabel.trim() !== '') {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceLabel' };
  }
  const enabled = body.enabled === undefined ? true : body.enabled;
  if (typeof enabled !== 'boolean') {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'enabled must be a boolean' };
  }

  let filterConfig: MobileAssistantSmsFilterConfig | null = null;
  let blockOtp = true;
  if (body.filterConfig !== undefined && body.filterConfig !== null) {
    const parsed = normalizeSmsFilterConfig(body.filterConfig);
    if (!parsed.ok) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: parsed.error };
    }
    filterConfig = parsed.value;
    blockOtp = parsed.value.blockOtp;
  } else if (body.blockOtp !== undefined) {
    if (typeof body.blockOtp !== 'boolean') {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'blockOtp must be a boolean' };
    }
    blockOtp = body.blockOtp;
  }

  const countRow = await db.queryOne<{ cnt: number | string }>(
    'SELECT COUNT(*) AS cnt FROM mobile_assistant_sms_webhooks WHERE user_id = $1',
    [userId],
  );
  if (toFiniteNumber(countRow?.cnt, 0) >= MOBILE_ASSISTANT_SMS_LIMITS.MAX_WEBHOOKS_PER_USER) {
    return {
      ok: false,
      status: 429,
      errorCode: MOBILE_ASSISTANT_ERROR.LIMIT_REACHED,
      error: `maximum ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_WEBHOOKS_PER_USER} SMS webhooks reached`,
    };
  }

  const id = `mswh_${crypto.randomBytes(12).toString('hex')}`;
  const token = generateSmsWebhookToken();
  const tokenHash = hashSmsWebhookToken(token);
  const tokenPrefix = token.slice(0, MOBILE_ASSISTANT_SMS_LIMITS.WEBHOOK_TOKEN_DISPLAY_LEN);

  await db.execute(
    `INSERT INTO mobile_assistant_sms_webhooks (
       id, user_id, name, token_hash, token_prefix, device_label,
       block_otp, filter_config_json, enabled, last_received_at, receive_count,
       created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, 0, $10, $10)`,
    [
      id,
      userId,
      name,
      tokenHash,
      tokenPrefix,
      deviceLabelRaw ?? null,
      blockOtp,
      filterConfig ? JSON.stringify(filterConfig) : null,
      enabled,
      now,
    ],
  );

  const row = await db.queryOne<MobileAssistantSmsWebhookRow>(
    `SELECT ${WEBHOOK_SELECT_COLUMNS}
       FROM mobile_assistant_sms_webhooks
      WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  if (!row) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED, error: 'failed to load created webhook' };
  }
  return { ok: true, value: { webhook: toWebhookSummary(row), token } };
}

export async function updateSmsWebhook(
  db: Database,
  userId: string,
  webhookId: string,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<SmsServiceResult<MobileAssistantSmsWebhook>> {
  const existing = await db.queryOne<MobileAssistantSmsWebhookRow>(
    `SELECT ${WEBHOOK_SELECT_COLUMNS}
       FROM mobile_assistant_sms_webhooks
      WHERE id = $1 AND user_id = $2`,
    [webhookId, userId],
  );
  if (!existing) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'webhook not found' };
  }

  let nextName = existing.name;
  let nextDeviceLabel = existing.device_label ?? null;
  let nextEnabled = Boolean(existing.enabled);
  let nextBlockOtp = Boolean(existing.block_otp);
  let nextFilterConfigJson = existing.filter_config_json;

  if (body.name !== undefined) {
    const val = normalizeSmsRequiredText(body.name, MOBILE_ASSISTANT_SMS_LIMITS.MAX_WEBHOOK_NAME_CHARS);
    if (!val) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid name' };
    }
    nextName = val;
  }
  if (body.deviceLabel !== undefined) {
    if (body.deviceLabel === null || body.deviceLabel === '') {
      nextDeviceLabel = null;
    } else {
      const val = normalizeSmsRequiredText(body.deviceLabel, MOBILE_ASSISTANT_SMS_LIMITS.MAX_DEVICE_LABEL_CHARS);
      if (!val) {
        return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceLabel' };
      }
      nextDeviceLabel = val;
    }
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'enabled must be a boolean' };
    }
    nextEnabled = body.enabled;
  }
  if (body.filterConfig !== undefined) {
    if (body.filterConfig === null) {
      nextFilterConfigJson = null;
    } else {
      const parsed = normalizeSmsFilterConfig(body.filterConfig);
      if (!parsed.ok) {
        return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: parsed.error };
      }
      nextFilterConfigJson = JSON.stringify(parsed.value);
      nextBlockOtp = parsed.value.blockOtp;
    }
  }
  if (body.blockOtp !== undefined) {
    if (typeof body.blockOtp !== 'boolean') {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'blockOtp must be a boolean' };
    }
    nextBlockOtp = body.blockOtp;
    // Keep embedded filterConfig.blockOtp aligned when webhook has its own override.
    const existingFilter = parseFilterConfigJson(nextFilterConfigJson);
    if (existingFilter) {
      nextFilterConfigJson = JSON.stringify({ ...existingFilter, blockOtp: body.blockOtp });
    }
  }

  const updated = await db.queryOne<MobileAssistantSmsWebhookRow>(
    `UPDATE mobile_assistant_sms_webhooks
        SET name = $3,
            device_label = $4,
            block_otp = $5,
            filter_config_json = $6,
            enabled = $7,
            updated_at = $8
      WHERE id = $1 AND user_id = $2
      RETURNING ${WEBHOOK_SELECT_COLUMNS}`,
    [webhookId, userId, nextName, nextDeviceLabel, nextBlockOtp, nextFilterConfigJson, nextEnabled, now],
  );
  if (!updated) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'webhook not found' };
  }
  return { ok: true, value: toWebhookSummary(updated) };
}

export async function rotateSmsWebhookToken(
  db: Database,
  userId: string,
  webhookId: string,
  now = Date.now(),
): Promise<SmsServiceResult<{ webhook: MobileAssistantSmsWebhook; token: string }>> {
  const token = generateSmsWebhookToken();
  const tokenHash = hashSmsWebhookToken(token);
  const tokenPrefix = token.slice(0, MOBILE_ASSISTANT_SMS_LIMITS.WEBHOOK_TOKEN_DISPLAY_LEN);

  const updated = await db.queryOne<MobileAssistantSmsWebhookRow>(
    `UPDATE mobile_assistant_sms_webhooks
        SET token_hash = $3,
            token_prefix = $4,
            updated_at = $5
      WHERE id = $1 AND user_id = $2
      RETURNING ${WEBHOOK_SELECT_COLUMNS}`,
    [webhookId, userId, tokenHash, tokenPrefix, now],
  );
  if (!updated) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'webhook not found' };
  }
  return { ok: true, value: { webhook: toWebhookSummary(updated), token } };
}

export async function deleteSmsWebhook(
  db: Database,
  userId: string,
  webhookId: string,
): Promise<boolean> {
  const deleted = await db.queryOne<{ id: string }>(
    'DELETE FROM mobile_assistant_sms_webhooks WHERE id = $1 AND user_id = $2 RETURNING id',
    [webhookId, userId],
  );
  return Boolean(deleted);
}

// ---------------------------------------------------------------------------
// Core ingest + dedup + pruning + rule dispatch
// ---------------------------------------------------------------------------

const SMS_USER_WRITE_LOCK_PREFIX = 'imcodes:mobile-sms-write:';

export function withSmsTransaction<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  return typeof db.transaction === 'function' ? db.transaction(fn) : fn(db);
}

/**
 * Serialize per-user SMS inserts until COMMIT so BIGSERIAL `seq` allocation order
 * always matches visibility order across concurrent attachment uploads, JSON batches,
 * webhooks, and live sync backfills (prevents `afterSeq` cursor skips).
 */
export async function acquireUserSmsWriteLock(tx: Database, userId: string): Promise<void> {
  await tx.queryOne(
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`${SMS_USER_WRITE_LOCK_PREFIX}${userId}`],
  );
}

async function pruneOldSmsMessages(
  db: Database,
  userId: string,
  blobStorage?: BlobStorageService,
): Promise<void> {
  try {
    const blobRefs = await withSmsTransaction(db, async (tx) => {
      const staleRows = await tx.query<{ id: string }>(
        `SELECT id
           FROM mobile_assistant_sms_messages
          WHERE user_id = $1
          ORDER BY received_at DESC, seq DESC
          OFFSET $2
          FOR UPDATE`,
        [userId, MOBILE_ASSISTANT_SMS_LIMITS.MAX_STORED_MESSAGES_PER_USER],
      );
      const staleIds = staleRows.map((row) => row.id);
      if (staleIds.length === 0) return [];

      const refs = await listAttachmentBlobRefsByMessageIds(tx, userId, staleIds);
      await tx.execute(
        `DELETE FROM mobile_assistant_sms_messages
          WHERE user_id = $1 AND id = ANY($2)`,
        [userId, staleIds],
      );
      return refs;
    });
    if (blobRefs.length > 0) {
      await deleteAttachmentBlobsBestEffort(
        blobStorage ?? resolveMobileAssistantSmsBlobStorage(),
        blobRefs,
      );
    }
  } catch (err) {
    logger.debug({ userId, err }, 'SMS retention prune skipped');
  }
}

export async function ingestSmsItems(input: {
  db: Database;
  userId: string;
  source: MobileAssistantSmsSource;
  deviceId?: string | null;
  deviceName?: string | null;
  webhookId?: string | null;
  items: readonly NormalizedSmsIngestItem[];
  attachments?: readonly PendingSmsAttachment[];
  blobStorage?: BlobStorageService;
  filterConfig: MobileAssistantSmsFilterConfig;
  dispatchRules?: boolean;
  now?: number;
}): Promise<SmsIngestSummary> {
  const now = input.now ?? Date.now();
  const filteredReasons: Record<Exclude<MobileAssistantSmsFilterReason, 'ok'>, number> = {
    otp: 0,
    deny_sender: 0,
    deny_keyword: 0,
    deny_app: 0,
    whitelist_miss: 0,
  };
  const attachedFiles = input.items.length === 1 ? (input.attachments ?? []) : [];
  const attachmentFilenames = attachedFiles.map((att) => att.filename);
  const attachmentSha256s = attachedFiles.map((att) => att.sha256);
  const allowedItems: NormalizedSmsIngestItem[] = [];
  let attachmentsAccepted = 0;
  let deduped = 0;
  let filteredOtp = 0;
  let filteredByRule = 0;

  for (const item of input.items) {
    const decision = evaluateSmsFilter(
      input.filterConfig,
      item.sender,
      item.body,
      attachmentFilenames,
      {
        appName: item.appName ?? null,
        packageName: item.packageName ?? null,
        title: item.title ?? null,
      },
    );
    if (!decision.allow) {
      if (decision.reason === MOBILE_ASSISTANT_SMS_FILTER_REASON.OTP) {
        filteredOtp += 1;
        filteredReasons.otp += 1;
      } else {
        filteredByRule += 1;
        if (decision.reason !== MOBILE_ASSISTANT_SMS_FILTER_REASON.OK) {
          filteredReasons[decision.reason] += 1;
        }
      }
      continue;
    }
    allowedItems.push(item);
  }

  const insertedMessages: MobileAssistantSmsMessage[] = [];
  if (allowedItems.length > 0) {
    const storage = attachedFiles.length > 0
      ? (input.blobStorage ?? resolveMobileAssistantSmsBlobStorage())
      : null;
    const writtenRefs: BlobRef[] = [];
    let txResult: { inserted: MobileAssistantSmsMessage[]; deduped: number };

    try {
      txResult = await withSmsTransaction(input.db, async (tx) => {
        // Acquire per-user transaction-scoped lock BEFORE allocating BIGSERIAL `seq`
        // across ALL write paths (ordinary JSON, webhook, backfill, and attachments).
        await acquireUserSmsWriteLock(tx, input.userId);

        const localInserted: MobileAssistantSmsMessage[] = [];
        let localDeduped = 0;

        for (const item of allowedItems) {
          const itemCategory: MobileAssistantEventCategory =
            item.category
            ?? (input.source === MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION
              ? MOBILE_ASSISTANT_EVENT_CATEGORY.APP_NOTIFICATION
              : MOBILE_ASSISTANT_EVENT_CATEGORY.SMS);
          const dedupKey = computeSmsDedupKey({
            source: input.source,
            category: itemCategory,
            deviceId: input.deviceId ?? null,
            webhookId: input.webhookId ?? null,
            sourceMsgId: item.sourceMsgId,
            sender: item.sender,
            body: item.body,
            title: item.title ?? null,
            appName: item.appName ?? null,
            packageName: item.packageName ?? null,
            metadata: item.metadata ?? null,
            receivedAt: item.receivedAt,
            ...(attachmentSha256s.length > 0 ? { attachmentSha256s } : {}),
          });
          const dedupHash = hashSmsDedupKey(dedupKey);
          const id = `msg_${crypto.randomBytes(12).toString('hex')}`;
          const resolvedDeviceName = item.deviceName ?? input.deviceName ?? null;
          const inserted = await tx.queryOne<MobileAssistantSmsMessageRow>(
            `INSERT INTO mobile_assistant_sms_messages (
               id, user_id, source, device_id, device_name, webhook_id,
               source_msg_id, dedup_hash, sender, body, received_at, created_at,
               category, title, app_name, package_name, metadata_json
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
             ON CONFLICT (user_id, dedup_hash) DO NOTHING
             RETURNING ${MESSAGE_SELECT_COLUMNS}`,
            [
              id,
              input.userId,
              input.source,
              input.deviceId ?? null,
              resolvedDeviceName,
              input.webhookId ?? null,
              item.sourceMsgId,
              dedupHash,
              item.sender,
              item.body,
              item.receivedAt,
              now,
              itemCategory,
              item.title ?? null,
              item.appName ?? null,
              item.packageName ?? null,
              item.metadata ? JSON.stringify(item.metadata) : null,
            ],
          );
          if (!inserted) {
            localDeduped += 1;
            continue;
          }

          const msg = toSmsMessage(inserted);
          if (attachedFiles.length > 0 && storage) {
            const saved = await persistMessageAttachments({
              db: tx,
              blobStorage: storage,
              userId: input.userId,
              messageId: msg.id,
              attachments: attachedFiles,
              now,
              writtenRefs,
              cleanupOnError: false,
            });
            msg.attachments = saved;
          }
          localInserted.push(msg);
        }

        return { inserted: localInserted, deduped: localDeduped };
      });
    } catch (err) {
      // Clean up blobs strictly outside the transaction after rollback (including COMMIT failure).
      if (storage && writtenRefs.length > 0) {
        await deleteAttachmentBlobsBestEffort(storage, writtenRefs);
      }
      throw err;
    }

    deduped += txResult.deduped;
    for (const msg of txResult.inserted) {
      attachmentsAccepted += msg.attachments?.length ?? 0;
      insertedMessages.push(msg);
    }
  }

  if (insertedMessages.length > 0) {
    await pruneOldSmsMessages(input.db, input.userId, input.blobStorage);
  }

  let rulesTriggered = 0;
  let rulesDispatched = 0;
  if (input.dispatchRules !== false && insertedMessages.length > 0) {
    const dispatched = await dispatchMatchingSmsRules(input.db, input.userId, insertedMessages, now);
    rulesTriggered = dispatched.triggered;
    rulesDispatched = dispatched.dispatched;
  }

  let maxSeq: number | null = null;
  for (const msg of insertedMessages) {
    if (maxSeq === null || msg.seq > maxSeq) maxSeq = msg.seq;
  }

  return {
    accepted: insertedMessages.length,
    attachmentsAccepted,
    deduped,
    duplicates: deduped,
    filteredOtp,
    filteredByRule,
    filteredByFilter: filteredByRule,
    filteredReasons,
    maxSeq,
    insertedMessages,
    rulesTriggered,
    rulesDispatched,
  };
}

export async function resolveEnabledSmsWebhookByToken(
  db: Database,
  rawToken: string,
  now = Date.now(),
): Promise<SmsServiceResult<MobileAssistantSmsWebhookRow>> {
  const tokenHash = hashSmsWebhookToken(rawToken);
  const webhook = await db.queryOne<MobileAssistantSmsWebhookRow>(
    `SELECT ${WEBHOOK_SELECT_COLUMNS}
       FROM mobile_assistant_sms_webhooks
      WHERE token_hash = $1`,
    [tokenHash],
  );
  if (!webhook) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'webhook not found' };
  }
  if (!webhook.enabled) {
    return { ok: false, status: 403, errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN, error: 'webhook is disabled' };
  }
  if (!consumeSmsWebhookRateLimit(tokenHash, now)) {
    return { ok: false, status: 429, errorCode: MOBILE_ASSISTANT_ERROR.LIMIT_REACHED, error: 'rate limit exceeded' };
  }
  return { ok: true, value: webhook };
}

export async function ingestSmsViaWebhookToken(
  db: Database,
  rawToken: string,
  rawPayload: unknown,
  now = Date.now(),
  options?: {
    attachments?: readonly PendingSmsAttachment[];
    blobStorage?: BlobStorageService;
    preResolvedWebhook?: MobileAssistantSmsWebhookRow;
  },
): Promise<SmsServiceResult<SmsIngestSummary & { webhookId: string }>> {
  let webhook: MobileAssistantSmsWebhookRow;
  if (options?.preResolvedWebhook) {
    webhook = options.preResolvedWebhook;
  } else {
    const resolved = await resolveEnabledSmsWebhookByToken(db, rawToken, now);
    if (!resolved.ok) return resolved;
    webhook = resolved.value;
  }

  const hasAttachments = (options?.attachments?.length ?? 0) > 0;
  const parsed = normalizeSmsWebhookPayload(rawPayload, now, { allowEmptyBody: hasAttachments });
  if (!parsed.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: parsed.error };
  }

  const ownConfig = parseFilterConfigJson(webhook.filter_config_json);
  let effectiveConfig: MobileAssistantSmsFilterConfig;
  if (ownConfig) {
    effectiveConfig = ownConfig;
  } else {
    const settings = await getSmsFilterSettings(db, webhook.user_id, null);
    effectiveConfig = {
      ...settings.defaultConfig,
      blockOtp: Boolean(webhook.block_otp),
    };
  }

  const source: MobileAssistantSmsSource =
    (typeof (rawPayload as Record<string, unknown>)?.source === 'string'
      && normalizeSmsSource((rawPayload as Record<string, unknown>).source))
      || MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT;

  const summary = await ingestSmsItems({
    db,
    userId: webhook.user_id,
    source: source === MOBILE_ASSISTANT_SMS_SOURCE.WEBHOOK ? MOBILE_ASSISTANT_SMS_SOURCE.WEBHOOK : MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
    webhookId: webhook.id,
    deviceName: parsed.item.deviceName ?? webhook.device_label ?? webhook.name,
    items: [parsed.item],
    attachments: options?.attachments,
    blobStorage: options?.blobStorage,
    filterConfig: effectiveConfig,
    dispatchRules: true,
    now,
  });

  await db.execute(
    `UPDATE mobile_assistant_sms_webhooks
        SET last_received_at = $2,
            receive_count = receive_count + 1,
            updated_at = $2
      WHERE id = $1`,
    [webhook.id, now],
  ).catch(() => undefined);

  return { ok: true, value: { ...summary, webhookId: webhook.id } };
}

export async function ingestAndroidSmsBatch(
  db: Database,
  userId: string,
  body: Record<string, unknown>,
  now = Date.now(),
  options?: {
    attachments?: readonly PendingSmsAttachment[];
    blobStorage?: BlobStorageService;
  },
): Promise<SmsServiceResult<SmsIngestSummary>> {
  const rawSource = body.source !== undefined ? normalizeSmsSource(body.source) : MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH;
  if (
    !rawSource
    || (rawSource !== MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH
      && rawSource !== MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PULL
      && rawSource !== MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION
      && rawSource !== MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT)
  ) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'source must be android_push, android_pull, android_notification, or ios_shortcut' };
  }

  const deviceField = normalizeSmsOptionalDeviceId(body.deviceId);
  if (!deviceField.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' };
  }
  const deviceId = deviceField.value ?? null;
  // Android push/pull requires a registered deviceId; iOS AppIntent may omit it.
  if (!deviceId && rawSource !== MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'deviceId is required' };
  }

  let resolvedDeviceId: string | null = null;
  let resolvedDeviceName: string | null = null;
  if (deviceId) {
    const devRow = await db.queryOne<{ device_id: string; device_name: string }>(
      'SELECT device_id, device_name FROM mobile_assistant_devices WHERE user_id = $1 AND device_id = $2',
      [userId, deviceId],
    );
    if (!devRow) {
      return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'device not registered' };
    }
    resolvedDeviceId = devRow.device_id;
    resolvedDeviceName = devRow.device_name;
  }

  if (!Array.isArray(body.messages)) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'messages array is required' };
  }
  if (body.messages.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_INGEST_BATCH) {
    return {
      ok: false,
      status: 400,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      error: `messages batch exceeds max ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_INGEST_BATCH}`,
    };
  }

  const hasAttachments = (options?.attachments?.length ?? 0) > 0;
  if (hasAttachments && body.messages.length !== 1) {
    return {
      ok: false,
      status: 400,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      error: 'multipart attachments require exactly one message per request',
    };
  }

  const items: NormalizedSmsIngestItem[] = [];
  for (let i = 0; i < body.messages.length; i += 1) {
    const parsed = normalizeSmsBatchItem(body.messages[i], now, { allowEmptyBody: hasAttachments });
    if (!parsed.ok) {
      return {
        ok: false,
        status: 400,
        errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
        error: `messages[${i}]: ${parsed.error}`,
      };
    }
    items.push(parsed.item);
  }

  const settings = await getSmsFilterSettings(db, userId, resolvedDeviceId);
  const effectiveConfig: MobileAssistantSmsFilterConfig = typeof body.blockOtp === 'boolean'
    ? { ...settings.effectiveConfig, blockOtp: body.blockOtp }
    : settings.effectiveConfig;

  const summary = await ingestSmsItems({
    db,
    userId,
    source: rawSource,
    deviceId: resolvedDeviceId,
    deviceName: resolvedDeviceName,
    items,
    attachments: options?.attachments,
    blobStorage: options?.blobStorage,
    filterConfig: effectiveConfig,
    dispatchRules: true,
    now,
  });

  return { ok: true, value: summary };
}

// ---------------------------------------------------------------------------
// Unified inbox query & delete
// ---------------------------------------------------------------------------

export interface ListSmsMessagesQuery {
  source: MobileAssistantSmsReadSource;
  category?: MobileAssistantEventCategory | null;
  deviceId?: string | null;
  sender?: string | null;
  query?: string | null;
  sinceMs?: number | null;
  untilMs?: number | null;
  afterSeq?: number | null;
  limit: number;
  includeOtp: boolean;
}

export async function listSmsMessages(
  db: Database,
  userId: string,
  params: ListSmsMessagesQuery,
): Promise<{ messages: MobileAssistantSmsMessage[]; nextAfterSeq: number | null }> {
  const conditions: string[] = ['user_id = $1'];
  const values: unknown[] = [userId];
  const pushParam = (val: unknown): string => {
    values.push(val);
    return `$${values.length}`;
  };

  if (params.source === MOBILE_ASSISTANT_SMS_READ_SOURCE.DEVICE) {
    const p1 = pushParam(MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH);
    const p2 = pushParam(MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PULL);
    const p3 = pushParam(MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION);
    conditions.push(`source IN (${p1}, ${p2}, ${p3})`);
  } else if (params.source === MOBILE_ASSISTANT_SMS_READ_SOURCE.CLOUD) {
    const p1 = pushParam(MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    const p2 = pushParam(MOBILE_ASSISTANT_SMS_SOURCE.WEBHOOK);
    conditions.push(`source IN (${p1}, ${p2})`);
  }
  if (params.category) {
    const p = pushParam(params.category);
    conditions.push(`category = ${p}`);
  }

  if (params.deviceId) {
    const p = pushParam(params.deviceId);
    conditions.push(`device_id = ${p}`);
  }
  if (typeof params.sinceMs === 'number' && Number.isFinite(params.sinceMs)) {
    const p = pushParam(Math.trunc(params.sinceMs));
    conditions.push(`received_at >= ${p}`);
  }
  if (typeof params.untilMs === 'number' && Number.isFinite(params.untilMs)) {
    const p = pushParam(Math.trunc(params.untilMs));
    conditions.push(`received_at <= ${p}`);
  }

  const useCursorAsc = typeof params.afterSeq === 'number' && Number.isFinite(params.afterSeq);
  const limit = clampSmsListLimit(params.limit);
  // Scan in bounded keyset batches up to per-user retention cap so sparse OTP/sender/query
  // filtering never misses matching messages or stalls the ascending sync cursor.
  const batchSize = Math.min(Math.max(limit * 3, 50), 200);
  const maxScan = MOBILE_ASSISTANT_SMS_LIMITS.MAX_STORED_MESSAGES_PER_USER;

  const filtered: MobileAssistantSmsMessage[] = [];
  let scanned = 0;
  let scanAfterSeq: number | null = useCursorAsc ? Math.trunc(params.afterSeq!) : null;
  let scanBeforeReceivedAt: number | null = null;
  let scanBeforeSeq: number | null = null;
  let lastScannedSeq: number | null = scanAfterSeq;
  let reachedLimit = false;

  while (scanned < maxScan && filtered.length < limit) {
    const batchConditions = [...conditions];
    const batchValues = [...values];
    const pushBatchParam = (val: unknown): string => {
      batchValues.push(val);
      return `$${batchValues.length}`;
    };

    if (useCursorAsc && scanAfterSeq !== null) {
      batchConditions.push(`seq > ${pushBatchParam(scanAfterSeq)}`);
    } else if (!useCursorAsc && scanBeforeReceivedAt !== null && scanBeforeSeq !== null) {
      const pR = pushBatchParam(scanBeforeReceivedAt);
      const pS = pushBatchParam(scanBeforeSeq);
      batchConditions.push(`(received_at < ${pR} OR (received_at = ${pR} AND seq < ${pS}))`);
    }

    const pLimit = pushBatchParam(batchSize);
    const rows = await db.query<MobileAssistantSmsMessageRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
         FROM mobile_assistant_sms_messages
        WHERE ${batchConditions.join(' AND ')}
        ORDER BY ${useCursorAsc ? 'seq ASC' : 'received_at DESC, seq DESC'}
        LIMIT ${pLimit}`,
      batchValues,
    );
    if (rows.length === 0) break;

    const batchMessages = await hydrateMessagesAttachments(db, userId, rows.map(toSmsMessage));
    for (const msg of batchMessages) {
      scanned += 1;
      if (useCursorAsc) {
        scanAfterSeq = msg.seq;
        lastScannedSeq = msg.seq;
      } else {
        scanBeforeReceivedAt = msg.receivedAt;
        scanBeforeSeq = msg.seq;
      }

      if (!params.includeOtp && isLikelyOtpSms(msg.sender, msg.title ? `${msg.title}\n${msg.body}` : msg.body)) continue;
      if (
        params.sender
        && !matchesSmsRuleFilter(
          {
            deviceId: null,
            webhookId: null,
            senderContains: params.sender,
            bodyContains: null,
            skipOtp: false,
          },
          msg,
        )
      ) {
        continue;
      }
      if (params.query) {
        const q = params.query.toLowerCase();
        const attMatch = (msg.attachments ?? []).some((att) => att.filename.toLowerCase().includes(q));
        if (
          !msg.sender.toLowerCase().includes(q)
          && !msg.body.toLowerCase().includes(q)
          && !(msg.title ?? '').toLowerCase().includes(q)
          && !(msg.appName ?? '').toLowerCase().includes(q)
          && !attMatch
        ) continue;
      }

      filtered.push(msg);
      if (filtered.length >= limit) {
        reachedLimit = true;
        break;
      }
    }

    if (reachedLimit || rows.length < batchSize) break;
  }

  let nextAfterSeq: number | null;
  if (useCursorAsc) {
    // When hitting `limit`, advance strictly to the last returned match so no unreturned
    // match is skipped; when exhausted or capped, advance to the last scanned row.
    nextAfterSeq = reachedLimit
      ? (filtered[filtered.length - 1]?.seq ?? Math.trunc(params.afterSeq!))
      : lastScannedSeq;
  } else {
    nextAfterSeq = null;
    for (const msg of filtered) {
      if (nextAfterSeq === null || msg.seq > nextAfterSeq) nextAfterSeq = msg.seq;
    }
  }

  return { messages: filtered, nextAfterSeq };
}

export async function deleteSmsMessage(
  db: Database,
  userId: string,
  messageId: string,
  blobStorage?: BlobStorageService,
): Promise<boolean> {
  const result = await withSmsTransaction(db, async (tx) => {
    const locked = await tx.queryOne<{ id: string }>(
      'SELECT id FROM mobile_assistant_sms_messages WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [messageId, userId],
    );
    if (!locked) return { deleted: false, blobRefs: [] as BlobRef[] };
    const refs = await listAttachmentBlobRefsByMessageIds(tx, userId, [messageId]);
    const deleted = await tx.queryOne<{ id: string }>(
      'DELETE FROM mobile_assistant_sms_messages WHERE id = $1 AND user_id = $2 RETURNING id',
      [messageId, userId],
    );
    return { deleted: Boolean(deleted), blobRefs: refs };
  });
  if (!result.deleted) return false;
  if (result.blobRefs.length > 0) {
    await deleteAttachmentBlobsBestEffort(
      blobStorage ?? resolveMobileAssistantSmsBlobStorage(),
      result.blobRefs,
    );
  }
  return true;
}

export async function clearSmsMessages(
  db: Database,
  userId: string,
  filter: { deviceId?: string | null; webhookId?: string | null; beforeMs?: number | null },
  blobStorage?: BlobStorageService,
): Promise<void> {
  const conditions: string[] = ['user_id = $1'];
  const values: unknown[] = [userId];
  const pushParam = (val: unknown): string => {
    values.push(val);
    return `$${values.length}`;
  };
  if (filter.deviceId) {
    conditions.push(`device_id = ${pushParam(filter.deviceId)}`);
  }
  if (filter.webhookId) {
    conditions.push(`webhook_id = ${pushParam(filter.webhookId)}`);
  }
  if (typeof filter.beforeMs === 'number' && Number.isFinite(filter.beforeMs)) {
    conditions.push(`received_at <= ${pushParam(Math.trunc(filter.beforeMs))}`);
  }
  const blobRefs = await withSmsTransaction(db, async (tx) => {
    const matched = await tx.query<{ id: string }>(
      `SELECT id FROM mobile_assistant_sms_messages WHERE ${conditions.join(' AND ')} FOR UPDATE`,
      values,
    );
    const messageIds = matched.map((row) => row.id);
    if (messageIds.length === 0) return [];

    const refs = await listAttachmentBlobRefsByMessageIds(tx, userId, messageIds);
    await tx.execute(
      `DELETE FROM mobile_assistant_sms_messages WHERE user_id = $1 AND id = ANY($2)`,
      [userId, messageIds],
    );
    return refs;
  });
  if (blobRefs.length > 0) {
    await deleteAttachmentBlobsBestEffort(
      blobStorage ?? resolveMobileAssistantSmsBlobStorage(),
      blobRefs,
    );
  }
}

export function normalizeLivePulledSmsMessages(
  rawData: unknown,
  fallbackNowMs: number,
): NormalizedSmsIngestItem[] {
  const rawList = Array.isArray(rawData)
    ? rawData
    : (rawData && typeof rawData === 'object' && Array.isArray((rawData as Record<string, unknown>).messages))
      ? (rawData as Record<string, unknown>).messages as unknown[]
      : [];
  const items: NormalizedSmsIngestItem[] = [];
  for (const entry of rawList.slice(0, MOBILE_ASSISTANT_SMS_LIMITS.MAX_INGEST_BATCH)) {
    const parsed = normalizeSmsBatchItem(entry, fallbackNowMs);
    if (parsed.ok) items.push(parsed.item);
  }
  return items;
}

export function parseSmsReadQueryParams(q: {
  source?: string;
  category?: string;
  deviceId?: string;
  sender?: string;
  query?: string;
  sinceMs?: string;
  untilMs?: string;
  afterSeq?: string;
  limit?: string;
  includeOtp?: string;
}): SmsServiceResult<ListSmsMessagesQuery> {
  const source = normalizeSmsReadSource(q.source);
  let category: MobileAssistantEventCategory | null = null;
  if (q.category !== undefined && q.category !== '') {
    const parsedCat = normalizeMobileAssistantEventCategory(q.category);
    if (!parsedCat) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid category' };
    }
    category = parsedCat;
  }
  const deviceField = normalizeSmsOptionalDeviceId(q.deviceId);
  if (!deviceField.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' };
  }
  const sender = q.sender !== undefined
    ? normalizeSmsOptionalText(q.sender, MOBILE_ASSISTANT_SMS_LIMITS.MAX_SENDER_CHARS)
    : undefined;
  const query = q.query !== undefined
    ? normalizeSmsOptionalText(q.query, MOBILE_ASSISTANT_SMS_LIMITS.MAX_QUERY_CHARS)
    : undefined;
  let sinceMs: number | null = null;
  if (q.sinceMs !== undefined && q.sinceMs !== '') {
    const parsed = Number(q.sinceMs);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid sinceMs' };
    }
    sinceMs = normalizeSmsTimestampMs(parsed, Date.now());
  }
  let untilMs: number | null = null;
  if (q.untilMs !== undefined && q.untilMs !== '') {
    const parsed = Number(q.untilMs);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid untilMs' };
    }
    untilMs = normalizeSmsTimestampMs(parsed, Date.now());
  }
  if (sinceMs !== null && untilMs !== null && untilMs < sinceMs) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'untilMs must not be before sinceMs' };
  }
  let afterSeq: number | null = null;
  if (q.afterSeq !== undefined && q.afterSeq !== '') {
    const parsed = Number(q.afterSeq);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid afterSeq' };
    }
    afterSeq = parsed;
  }
  const limit = clampSmsListLimit(q.limit !== undefined && q.limit !== '' ? Number(q.limit) : undefined);
  const includeOtp = q.includeOtp === '1' || q.includeOtp === 'true';

  return {
    ok: true,
    value: {
      source,
      category,
      deviceId: deviceField.value ?? null,
      sender: sender ?? null,
      query: query ?? null,
      sinceMs,
      untilMs,
      afterSeq,
      limit,
      includeOtp,
    },
  };
}
