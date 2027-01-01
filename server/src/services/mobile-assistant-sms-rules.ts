import crypto from 'node:crypto';
import {
  MOBILE_ASSISTANT_ERROR,
  type MobileAssistantErrorCode,
} from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_SMS_LIMITS,
  MOBILE_ASSISTANT_SMS_RULE_STATUS,
  buildBoundedSmsRuleDaemonPayload,
  isLikelyOtpSms,
  matchSmsDispatchRules,
  normalizeSmsOptionalDeviceId,
  normalizeSmsRequiredText,
  normalizeSmsRuleCategories,
  normalizeSmsServerId,
  normalizeSmsSessionName,
  validateSmsOptionalText,
  type MobileAssistantEventCategory,
  type MobileAssistantSmsMessage,
  type MobileAssistantSmsRule,
  type MobileAssistantSmsRuleStatus,
} from '../../../shared/mobile-assistant-sms.js';
import type { Database } from '../db/client.js';
import { isUnsupportedRawExecutorTarget } from '../security/target-session.js';
import logger from '../util/logger.js';
import { WsBridge } from '../ws/bridge.js';

export interface MobileAssistantSmsRuleRow {
  id: string;
  user_id: string;
  name: string;
  enabled: boolean;
  device_id: string | null;
  webhook_id: string | null;
  categories_json?: string | null;
  title_contains?: string | null;
  app_contains?: string | null;
  sender_contains: string | null;
  body_contains: string | null;
  skip_otp: boolean;
  target_server_id: string;
  target_session_name: string;
  prompt: string;
  last_triggered_at: number | string | null;
  last_status: string | null;
  trigger_count: number | string;
  created_at: number | string;
  updated_at: number | string;
}

export type SmsRuleServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 403 | 404 | 413 | 429; errorCode: MobileAssistantErrorCode; error: string };

const RULE_SELECT_COLUMNS = `
  id, user_id, name, enabled, device_id, webhook_id,
  categories_json, title_contains, app_contains,
  sender_contains, body_contains, skip_otp, target_server_id, target_session_name,
  prompt, last_triggered_at, last_status, trigger_count, created_at, updated_at
`;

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

function parseCategoriesJson(raw: string | null | undefined): MobileAssistantEventCategory[] | null {
  if (!raw) return null;
  try {
    const parsed = normalizeSmsRuleCategories(JSON.parse(raw));
    return parsed.ok ? parsed.value : null;
  } catch {
    return null;
  }
}

function toSmsRule(row: MobileAssistantSmsRuleRow): MobileAssistantSmsRule {
  const categories = parseCategoriesJson(row.categories_json);
  return {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    deviceId: row.device_id ?? null,
    webhookId: row.webhook_id ?? null,
    ...(categories ? { categories } : {}),
    ...(row.title_contains ? { titleContains: row.title_contains } : {}),
    ...(row.app_contains ? { appContains: row.app_contains } : {}),
    senderContains: row.sender_contains ?? null,
    bodyContains: row.body_contains ?? null,
    skipOtp: Boolean(row.skip_otp),
    targetServerId: row.target_server_id,
    targetSessionName: row.target_session_name,
    prompt: row.prompt,
    lastTriggeredAt: toNullableNumber(row.last_triggered_at),
    lastStatus: row.last_status ?? null,
    triggerCount: Math.round(toFiniteNumber(row.trigger_count, 0)),
    createdAt: Math.round(toFiniteNumber(row.created_at, 0)),
    updatedAt: Math.round(toFiniteNumber(row.updated_at, 0)),
  };
}

async function isOwnedServer(db: Database, userId: string, serverId: string): Promise<boolean> {
  const row = await db.queryOne<{ id: string }>(
    'SELECT id FROM servers WHERE id = $1 AND user_id = $2',
    [serverId, userId],
  );
  return Boolean(row);
}

export async function isSmsOwnedDevice(db: Database, userId: string, deviceId: string): Promise<boolean> {
  const row = await db.queryOne<{ device_id: string }>(
    'SELECT device_id FROM mobile_assistant_devices WHERE user_id = $1 AND device_id = $2',
    [userId, deviceId],
  );
  return Boolean(row);
}

async function isOwnedWebhook(db: Database, userId: string, webhookId: string): Promise<boolean> {
  const row = await db.queryOne<{ id: string }>(
    'SELECT id FROM mobile_assistant_sms_webhooks WHERE id = $1 AND user_id = $2',
    [webhookId, userId],
  );
  return Boolean(row);
}

async function validateRuleTargetSession(
  db: Database,
  userId: string,
  targetServerId: string,
  targetSessionName: string,
): Promise<SmsRuleServiceResult<true>> {
  if (!(await isOwnedServer(db, userId, targetServerId))) {
    return {
      ok: false,
      status: 403,
      errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN,
      error: 'target server not owned by user',
    };
  }
  if (await isUnsupportedRawExecutorTarget(db, targetServerId, targetSessionName)) {
    return {
      ok: false,
      status: 400,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      error: 'unsupported_target_session',
    };
  }
  return { ok: true, value: true };
}

export async function dispatchMatchingSmsRules(
  db: Database,
  userId: string,
  messages: readonly MobileAssistantSmsMessage[],
  now: number,
): Promise<{ triggered: number; dispatched: number }> {
  if (messages.length === 0) return { triggered: 0, dispatched: 0 };

  const ruleRows = await db.query<MobileAssistantSmsRuleRow>(
    `SELECT ${RULE_SELECT_COLUMNS}
       FROM mobile_assistant_sms_rules
      WHERE user_id = $1 AND enabled = TRUE`,
    [userId],
  );
  if (ruleRows.length === 0) return { triggered: 0, dispatched: 0 };

  let triggered = 0;
  let dispatched = 0;

  for (const row of ruleRows) {
    const rule = toSmsRule(row);
    const matching = messages.filter(
      (msg) => matchSmsDispatchRules([rule], msg, { enforceSkipOtp: false }).length > 0,
    );
    if (matching.length === 0) continue;

    for (const msg of matching) {
      const otpBody = msg.title ? `${msg.title}\n${msg.body}` : msg.body;
      if (rule.skipOtp && isLikelyOtpSms(msg.sender, otpBody)) {
        await db.execute(
          `UPDATE mobile_assistant_sms_rules
              SET last_status = $3, updated_at = $4
            WHERE id = $1 AND user_id = $2`,
          [rule.id, userId, MOBILE_ASSISTANT_SMS_RULE_STATUS.SKIPPED_OTP, now],
        ).catch(() => undefined);
        continue;
      }

      const targetCheck = await validateRuleTargetSession(
        db,
        userId,
        rule.targetServerId,
        rule.targetSessionName,
      );
      if (!targetCheck.ok) {
        await db.execute(
          `UPDATE mobile_assistant_sms_rules
              SET last_status = $3, updated_at = $4
            WHERE id = $1 AND user_id = $2`,
          [rule.id, userId, MOBILE_ASSISTANT_SMS_RULE_STATUS.INVALID_TARGET, now],
        ).catch(() => undefined);
        continue;
      }

      triggered += 1;
      const commandId = `msms_${rule.id}_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const { payload } = buildBoundedSmsRuleDaemonPayload({
        serverId: rule.targetServerId,
        sessionName: rule.targetSessionName,
        commandId,
        message: {
          ruleName: rule.name,
          source: msg.source,
          category: msg.category ?? null,
          title: msg.title ?? null,
          appName: msg.appName ?? null,
          packageName: msg.packageName ?? null,
          deviceName: msg.deviceName,
          sender: msg.sender,
          body: msg.body,
          receivedAt: msg.receivedAt,
          prompt: rule.prompt,
          ...(msg.attachments && msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
        },
      });

      let sent = false;
      try {
        sent = await WsBridge.dispatchInboundRouteClusterWithAck(rule.targetServerId, payload);
      } catch (err) {
        logger.error(
          { smsRuleId: rule.id, serverId: rule.targetServerId, err },
          'Failed to dispatch mobile assistant SMS rule trigger',
        );
        sent = false;
      }
      if (sent) dispatched += 1;

      const status: MobileAssistantSmsRuleStatus = sent
        ? MOBILE_ASSISTANT_SMS_RULE_STATUS.DISPATCHED
        : MOBILE_ASSISTANT_SMS_RULE_STATUS.DAEMON_OFFLINE;

      await db.execute(
        `UPDATE mobile_assistant_sms_rules
            SET trigger_count = trigger_count + 1,
                last_triggered_at = $3,
                last_status = $4,
                updated_at = $3
          WHERE id = $1 AND user_id = $2`,
        [rule.id, userId, now, status],
      ).catch(() => undefined);
    }
  }

  return { triggered, dispatched };
}

export async function listSmsRules(
  db: Database,
  userId: string,
): Promise<MobileAssistantSmsRule[]> {
  const rows = await db.query<MobileAssistantSmsRuleRow>(
    `SELECT ${RULE_SELECT_COLUMNS}
       FROM mobile_assistant_sms_rules
      WHERE user_id = $1
      ORDER BY created_at DESC, id DESC`,
    [userId],
  );
  return rows.map(toSmsRule);
}

export async function createSmsRule(
  db: Database,
  userId: string,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<SmsRuleServiceResult<MobileAssistantSmsRule>> {
  const name = normalizeSmsRequiredText(body.name, MOBILE_ASSISTANT_SMS_LIMITS.MAX_RULE_NAME_CHARS);
  const targetServerId = normalizeSmsServerId(body.targetServerId);
  const targetSessionName = normalizeSmsSessionName(body.targetSessionName);
  const prompt = normalizeSmsRequiredText(body.prompt, MOBILE_ASSISTANT_SMS_LIMITS.MAX_PROMPT_CHARS);
  const enabled = body.enabled === undefined ? true : body.enabled;
  const skipOtp = body.skipOtp === undefined ? true : body.skipOtp;
  const deviceField = normalizeSmsOptionalDeviceId(body.deviceId);
  const webhookId = body.webhookId !== undefined && body.webhookId !== null && body.webhookId !== ''
    ? normalizeSmsRequiredText(body.webhookId, MOBILE_ASSISTANT_SMS_LIMITS.MAX_ID_CHARS)
    : null;
  const categoriesCheck = normalizeSmsRuleCategories(body.categories);
  if (!categoriesCheck.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: categoriesCheck.error };
  }
  const titleContainsCheck = validateSmsOptionalText(body.titleContains, 'titleContains', MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS);
  if (!titleContainsCheck.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: titleContainsCheck.error };
  }
  const appContainsCheck = validateSmsOptionalText(body.appContains, 'appContains', MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS);
  if (!appContainsCheck.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: appContainsCheck.error };
  }
  const senderContainsCheck = validateSmsOptionalText(body.senderContains, 'senderContains', MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS);
  if (!senderContainsCheck.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: senderContainsCheck.error };
  }
  const bodyContainsCheck = validateSmsOptionalText(body.bodyContains, 'bodyContains', MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS);
  if (!bodyContainsCheck.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: bodyContainsCheck.error };
  }
  const titleContains = titleContainsCheck.value;
  const appContains = appContainsCheck.value;
  const senderContains = senderContainsCheck.value;
  const bodyContains = bodyContainsCheck.value;

  if (!name) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'valid name is required' };
  if (!targetServerId || !targetSessionName) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'valid targetServerId and targetSessionName are required' };
  }
  if (!prompt) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'valid prompt is required' };
  if (typeof enabled !== 'boolean') return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'enabled must be a boolean' };
  if (typeof skipOtp !== 'boolean') return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'skipOtp must be a boolean' };
  if (!deviceField.ok) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' };
  if (body.webhookId !== undefined && body.webhookId !== null && body.webhookId !== '' && !webhookId) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid webhookId' };
  }

  const deviceId = deviceField.value ?? null;
  if (deviceId && !(await isSmsOwnedDevice(db, userId, deviceId))) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'device not registered' };
  }
  if (webhookId && !(await isOwnedWebhook(db, userId, webhookId))) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'webhook not found' };
  }

  const targetCheck = await validateRuleTargetSession(db, userId, targetServerId, targetSessionName);
  if (!targetCheck.ok) return targetCheck;

  const countRow = await db.queryOne<{ cnt: number | string }>(
    'SELECT COUNT(*) AS cnt FROM mobile_assistant_sms_rules WHERE user_id = $1',
    [userId],
  );
  if (toFiniteNumber(countRow?.cnt, 0) >= MOBILE_ASSISTANT_SMS_LIMITS.MAX_RULES_PER_USER) {
    return {
      ok: false,
      status: 429,
      errorCode: MOBILE_ASSISTANT_ERROR.LIMIT_REACHED,
      error: `maximum ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_RULES_PER_USER} SMS rules reached`,
    };
  }

  const id = `msrl_${crypto.randomBytes(12).toString('hex')}`;
  await db.execute(
    `INSERT INTO mobile_assistant_sms_rules (
       id, user_id, name, enabled, device_id, webhook_id, sender_contains,
       body_contains, skip_otp, target_server_id, target_session_name, prompt,
       last_triggered_at, last_status, trigger_count, created_at, updated_at,
       categories_json, title_contains, app_contains
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL, NULL, 0, $13, $13, $14, $15, $16)`,
    [
      id,
      userId,
      name,
      enabled,
      deviceId,
      webhookId,
      senderContains ?? null,
      bodyContains ?? null,
      skipOtp,
      targetServerId,
      targetSessionName,
      prompt,
      now,
      categoriesCheck.value ? JSON.stringify(categoriesCheck.value) : null,
      titleContains ?? null,
      appContains ?? null,
    ],
  );

  const row = await db.queryOne<MobileAssistantSmsRuleRow>(
    `SELECT ${RULE_SELECT_COLUMNS}
       FROM mobile_assistant_sms_rules
      WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  if (!row) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED, error: 'failed to load created rule' };
  }
  return { ok: true, value: toSmsRule(row) };
}

export async function updateSmsRule(
  db: Database,
  userId: string,
  ruleId: string,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<SmsRuleServiceResult<MobileAssistantSmsRule>> {
  const existing = await db.queryOne<MobileAssistantSmsRuleRow>(
    `SELECT ${RULE_SELECT_COLUMNS}
       FROM mobile_assistant_sms_rules
      WHERE id = $1 AND user_id = $2`,
    [ruleId, userId],
  );
  if (!existing) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'rule not found' };
  }

  let nextName = existing.name;
  let nextEnabled = Boolean(existing.enabled);
  let nextDeviceId = existing.device_id ?? null;
  let nextWebhookId = existing.webhook_id ?? null;
  let nextCategoriesJson = existing.categories_json ?? null;
  let nextTitleContains = existing.title_contains ?? null;
  let nextAppContains = existing.app_contains ?? null;
  let nextSenderContains = existing.sender_contains ?? null;
  let nextBodyContains = existing.body_contains ?? null;
  let nextSkipOtp = Boolean(existing.skip_otp);
  let nextServerId = existing.target_server_id;
  let nextSessionName = existing.target_session_name;
  let nextPrompt = existing.prompt;
  let targetChanged = false;

  if (body.name !== undefined) {
    const val = normalizeSmsRequiredText(body.name, MOBILE_ASSISTANT_SMS_LIMITS.MAX_RULE_NAME_CHARS);
    if (!val) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid name' };
    nextName = val;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'enabled must be a boolean' };
    nextEnabled = body.enabled;
  }
  if (body.skipOtp !== undefined) {
    if (typeof body.skipOtp !== 'boolean') return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'skipOtp must be a boolean' };
    nextSkipOtp = body.skipOtp;
  }
  if (body.deviceId !== undefined) {
    const parsed = normalizeSmsOptionalDeviceId(body.deviceId);
    if (!parsed.ok) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' };
    const val = parsed.value ?? null;
    if (val && !(await isSmsOwnedDevice(db, userId, val))) {
      return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'device not registered' };
    }
    nextDeviceId = val;
  }
  if (body.webhookId !== undefined) {
    if (body.webhookId === null || body.webhookId === '') {
      nextWebhookId = null;
    } else {
      const val = normalizeSmsRequiredText(body.webhookId, MOBILE_ASSISTANT_SMS_LIMITS.MAX_ID_CHARS);
      if (!val) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid webhookId' };
      if (!(await isOwnedWebhook(db, userId, val))) {
        return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'webhook not found' };
      }
      nextWebhookId = val;
    }
  }
  if (body.categories !== undefined) {
    const parsedCats = normalizeSmsRuleCategories(body.categories);
    if (!parsedCats.ok) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: parsedCats.error };
    }
    nextCategoriesJson = parsedCats.value ? JSON.stringify(parsedCats.value) : null;
  }
  if (body.titleContains !== undefined) {
    const parsedTitle = validateSmsOptionalText(body.titleContains, 'titleContains', MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS);
    if (!parsedTitle.ok) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: parsedTitle.error };
    }
    nextTitleContains = parsedTitle.value ?? null;
  }
  if (body.appContains !== undefined) {
    const parsedApp = validateSmsOptionalText(body.appContains, 'appContains', MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS);
    if (!parsedApp.ok) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: parsedApp.error };
    }
    nextAppContains = parsedApp.value ?? null;
  }
  if (body.senderContains !== undefined) {
    const parsedSender = validateSmsOptionalText(body.senderContains, 'senderContains', MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS);
    if (!parsedSender.ok) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: parsedSender.error };
    }
    nextSenderContains = parsedSender.value ?? null;
  }
  if (body.bodyContains !== undefined) {
    const parsedBody = validateSmsOptionalText(body.bodyContains, 'bodyContains', MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS);
    if (!parsedBody.ok) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: parsedBody.error };
    }
    nextBodyContains = parsedBody.value ?? null;
  }
  if (body.targetServerId !== undefined) {
    const val = normalizeSmsServerId(body.targetServerId);
    if (!val) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid targetServerId' };
    if (val !== nextServerId) targetChanged = true;
    nextServerId = val;
  }
  if (body.targetSessionName !== undefined) {
    const val = normalizeSmsSessionName(body.targetSessionName);
    if (!val) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid targetSessionName' };
    if (val !== nextSessionName) targetChanged = true;
    nextSessionName = val;
  }
  if (body.prompt !== undefined) {
    const val = normalizeSmsRequiredText(body.prompt, MOBILE_ASSISTANT_SMS_LIMITS.MAX_PROMPT_CHARS);
    if (!val) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid prompt' };
    nextPrompt = val;
  }

  if (targetChanged) {
    const targetCheck = await validateRuleTargetSession(db, userId, nextServerId, nextSessionName);
    if (!targetCheck.ok) return targetCheck;
  }

  const updated = await db.queryOne<MobileAssistantSmsRuleRow>(
    `UPDATE mobile_assistant_sms_rules
        SET name = $3,
            enabled = $4,
            device_id = $5,
            webhook_id = $6,
            sender_contains = $7,
            body_contains = $8,
            skip_otp = $9,
            target_server_id = $10,
            target_session_name = $11,
            prompt = $12,
            updated_at = $13,
            categories_json = $14,
            title_contains = $15,
            app_contains = $16
      WHERE id = $1 AND user_id = $2
      RETURNING ${RULE_SELECT_COLUMNS}`,
    [
      ruleId,
      userId,
      nextName,
      nextEnabled,
      nextDeviceId,
      nextWebhookId,
      nextSenderContains,
      nextBodyContains,
      nextSkipOtp,
      nextServerId,
      nextSessionName,
      nextPrompt,
      now,
      nextCategoriesJson,
      nextTitleContains,
      nextAppContains,
    ],
  );
  if (!updated) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'rule not found' };
  }
  return { ok: true, value: toSmsRule(updated) };
}

export async function deleteSmsRule(
  db: Database,
  userId: string,
  ruleId: string,
): Promise<boolean> {
  const deleted = await db.queryOne<{ id: string }>(
    'DELETE FROM mobile_assistant_sms_rules WHERE id = $1 AND user_id = $2 RETURNING id',
    [ruleId, userId],
  );
  return Boolean(deleted);
}
