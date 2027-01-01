/**
 * Persistence, allowlist enforcement, atomic `SKIP LOCKED` queue claiming,
 * cancellation, and ack lifecycle for reverse mobile assistant actions.
 */

import crypto from 'node:crypto';
import {
  MOBILE_ASSISTANT_ERROR,
  exceedsJsonByteLimit,
  normalizeDeviceId,
  sanitizeMobileAssistantErrorText,
  type MobileAssistantErrorCode,
} from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_ACTION_DELIVERY,
  MOBILE_ASSISTANT_ACTION_LIMITS,
  MOBILE_ASSISTANT_ACTION_STATUS,
  checkMobileAssistantActionPolicy,
  clampMobileAssistantActionListLimit,
  defaultMobileAssistantActionSettings,
  isMobileAssistantActionDelivery,
  isMobileAssistantActionStatus,
  isMobileAssistantActionType,
  normalizeMobileAssistantActionSettings,
  normalizeMobileAssistantActionTriggerInput,
  type MobileAssistantAction,
  type MobileAssistantActionDelivery,
  type MobileAssistantActionSettings,
  type MobileAssistantActionStatus,
  type MobileAssistantActionType,
} from '../../../shared/mobile-assistant-actions.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import {
  dispatchMobileAssistantActionPush,
  type MobileAssistantActionPushSummary,
} from './mobile-assistant-action-push.js';

export interface MobileAssistantActionRow {
  id: string;
  user_id: string;
  device_id: string | null;
  delivery: string;
  status: string;
  action_type: string;
  title: string;
  body: string;
  payload_json: string;
  tag: string | null;
  origin_server_id: string | null;
  origin_session_name: string | null;
  result_json: string | null;
  error_message: string | null;
  created_at: number | string;
  expires_at: number | string;
  claimed_at: number | string | null;
  completed_at: number | string | null;
}

export interface MobileAssistantActionSettingsRow {
  user_id: string;
  enabled: boolean;
  settings_json: string;
  updated_at: number | string;
}

export type MobileActionServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 403 | 404 | 409 | 410; errorCode: MobileAssistantErrorCode; error: string };

const ACTION_SELECT_COLUMNS = `
  id, user_id, device_id, delivery, status, action_type, title, body,
  payload_json, tag, origin_server_id, origin_session_name, result_json,
  error_message, created_at, expires_at, claimed_at, completed_at
`;

function toNum(value: number | string | null | undefined, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function toNullableNum(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function parseNullableJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function toAction(row: MobileAssistantActionRow): MobileAssistantAction | null {
  if (!isMobileAssistantActionType(row.action_type)) return null;
  if (!isMobileAssistantActionDelivery(row.delivery)) return null;
  if (!isMobileAssistantActionStatus(row.status)) return null;
  return {
    id: row.id,
    deviceId: row.device_id ?? null,
    delivery: row.delivery as MobileAssistantActionDelivery,
    status: row.status as MobileAssistantActionStatus,
    actionType: row.action_type as MobileAssistantActionType,
    title: row.title,
    body: row.body,
    payload: parseJsonObject(row.payload_json),
    tag: row.tag ?? null,
    originServerId: row.origin_server_id ?? null,
    originSessionName: row.origin_session_name ?? null,
    result: parseNullableJsonObject(row.result_json),
    errorMessage: row.error_message ?? null,
    createdAt: toNum(row.created_at),
    expiresAt: toNum(row.expires_at),
    claimedAt: toNullableNum(row.claimed_at),
    completedAt: toNullableNum(row.completed_at),
  };
}

export async function getMobileAssistantActionSettings(
  db: Database,
  userId: string,
): Promise<MobileAssistantActionSettings> {
  const row = await db.queryOne<MobileAssistantActionSettingsRow>(
    `SELECT user_id, enabled, settings_json, updated_at
       FROM mobile_assistant_action_settings
      WHERE user_id = $1`,
    [userId],
  );
  if (!row) return defaultMobileAssistantActionSettings();
  const parsed = parseJsonObject(row.settings_json);
  const normalized = normalizeMobileAssistantActionSettings({ ...parsed, enabled: Boolean(row.enabled) });
  return normalized.ok ? normalized.value : defaultMobileAssistantActionSettings();
}

export async function saveMobileAssistantActionSettings(
  db: Database,
  userId: string,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<MobileActionServiceResult<MobileAssistantActionSettings>> {
  const existing = await getMobileAssistantActionSettings(db, userId);
  const normalized = normalizeMobileAssistantActionSettings(body, existing);
  if (!normalized.ok) {
    return {
      ok: false,
      status: 400,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      error: normalized.error,
    };
  }
  const settings = normalized.value;
  await db.execute(
    `INSERT INTO mobile_assistant_action_settings (user_id, enabled, settings_json, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       settings_json = EXCLUDED.settings_json,
       updated_at = EXCLUDED.updated_at`,
    [userId, settings.enabled, JSON.stringify(settings), now],
  );
  return { ok: true, value: settings };
}

export async function expireStaleMobileAssistantActions(
  db: Database,
  userId: string,
  now = Date.now(),
): Promise<void> {
  await db.execute(
    `UPDATE mobile_assistant_actions
        SET status = $3,
            completed_at = COALESCE(completed_at, $2)
      WHERE user_id = $1
        AND status IN ($4, $5, $6)
        AND expires_at <= $2`,
    [
      userId,
      now,
      MOBILE_ASSISTANT_ACTION_STATUS.EXPIRED,
      MOBILE_ASSISTANT_ACTION_STATUS.PENDING,
      MOBILE_ASSISTANT_ACTION_STATUS.QUEUED,
      MOBILE_ASSISTANT_ACTION_STATUS.CLAIMED,
    ],
  );
}

export async function triggerMobileAssistantAction(input: {
  db: Database;
  env: Env;
  userId: string;
  body: Record<string, unknown>;
  originServerId?: string | null;
  originSessionName?: string | null;
  now?: number;
  dispatchPush?: (params: {
    db: Database;
    env: Env;
    userId: string;
    action: MobileAssistantAction;
  }) => Promise<MobileAssistantActionPushSummary>;
}): Promise<MobileActionServiceResult<{ action: MobileAssistantAction; push?: MobileAssistantActionPushSummary }>> {
  const now = input.now ?? Date.now();
  const settings = await getMobileAssistantActionSettings(input.db, input.userId);
  if (!settings.enabled) {
    return {
      ok: false,
      status: 403,
      errorCode: MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED,
      error: 'mobile actions are disabled in user settings',
    };
  }

  const parsed = normalizeMobileAssistantActionTriggerInput(input.body, settings.defaultTtlSeconds);
  if (!parsed.ok) {
    return {
      ok: false,
      status: 400,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      error: parsed.error,
    };
  }
  const req = parsed.value;

  const policy = checkMobileAssistantActionPolicy(settings, req.actionType, req.payload);
  if (!policy.ok) {
    return {
      ok: false,
      status: 403,
      errorCode: policy.disabled ? MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED : MOBILE_ASSISTANT_ERROR.FORBIDDEN,
      error: policy.error,
    };
  }

  if (req.deviceId) {
    const dev = await input.db.queryOne<{ device_id: string }>(
      'SELECT device_id FROM mobile_assistant_devices WHERE user_id = $1 AND device_id = $2',
      [input.userId, req.deviceId],
    );
    if (!dev) {
      return {
        ok: false,
        status: 404,
        errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND,
        error: 'device not registered',
      };
    }
  }

  const id = `mact_${crypto.randomBytes(12).toString('hex')}`;
  const initialStatus: MobileAssistantActionStatus =
    req.delivery === MOBILE_ASSISTANT_ACTION_DELIVERY.QUEUE
      ? MOBILE_ASSISTANT_ACTION_STATUS.QUEUED
      : MOBILE_ASSISTANT_ACTION_STATUS.PENDING;
  const expiresAt = now + req.ttlSeconds * 1_000;
  const originServerId = input.originServerId?.trim() || null;
  const originSessionName = input.originSessionName?.trim() || null;

  const inserted = await input.db.queryOne<MobileAssistantActionRow>(
    `INSERT INTO mobile_assistant_actions (
       id, user_id, device_id, delivery, status, action_type, title, body,
       payload_json, tag, origin_server_id, origin_session_name, result_json,
       error_message, created_at, expires_at, claimed_at, completed_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL, NULL, $13, $14, NULL, NULL)
     RETURNING ${ACTION_SELECT_COLUMNS}`,
    [
      id,
      input.userId,
      req.deviceId,
      req.delivery,
      initialStatus,
      req.actionType,
      req.title,
      req.body,
      JSON.stringify(req.payload),
      req.tag,
      originServerId,
      originSessionName,
      now,
      expiresAt,
    ],
  );
  const action = inserted ? toAction(inserted) : null;
  if (!action) {
    return {
      ok: false,
      status: 400,
      errorCode: MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED,
      error: 'failed to persist mobile action',
    };
  }

  if (req.delivery === MOBILE_ASSISTANT_ACTION_DELIVERY.PUSH_TAP) {
    const pushFn = input.dispatchPush ?? dispatchMobileAssistantActionPush;
    const push = await pushFn({
      db: input.db,
      env: input.env,
      userId: input.userId,
      action,
    });
    return { ok: true, value: { action, push } };
  }

  return { ok: true, value: { action } };
}

export async function listMobileAssistantActions(
  db: Database,
  userId: string,
  options?: { status?: string | null; deviceId?: string | null; limit?: number; now?: number },
): Promise<MobileAssistantAction[]> {
  const now = options?.now ?? Date.now();
  await expireStaleMobileAssistantActions(db, userId, now);

  const conditions: string[] = ['user_id = $1'];
  const values: unknown[] = [userId];
  const push = (val: unknown) => {
    values.push(val);
    return `$${values.length}`;
  };
  if (options?.status && isMobileAssistantActionStatus(options.status)) {
    conditions.push(`status = ${push(options.status)}`);
  }
  if (options?.deviceId) {
    conditions.push(`device_id = ${push(options.deviceId)}`);
  }
  const limit = clampMobileAssistantActionListLimit(options?.limit);
  const rows = await db.query<MobileAssistantActionRow>(
    `SELECT ${ACTION_SELECT_COLUMNS}
       FROM mobile_assistant_actions
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT ${push(limit)}`,
    values,
  );
  return rows.map(toAction).filter((a): a is MobileAssistantAction => a !== null);
}

export async function getMobileAssistantActionById(
  db: Database,
  userId: string,
  actionId: string,
  now = Date.now(),
): Promise<MobileAssistantAction | null> {
  await expireStaleMobileAssistantActions(db, userId, now);
  const row = await db.queryOne<MobileAssistantActionRow>(
    `SELECT ${ACTION_SELECT_COLUMNS}
       FROM mobile_assistant_actions
      WHERE id = $1 AND user_id = $2`,
    [actionId, userId],
  );
  return row ? toAction(row) : null;
}

export async function cancelMobileAssistantAction(
  db: Database,
  userId: string,
  actionId: string,
  now = Date.now(),
): Promise<MobileActionServiceResult<MobileAssistantAction>> {
  await expireStaleMobileAssistantActions(db, userId, now);
  const updated = await db.queryOne<MobileAssistantActionRow>(
    `UPDATE mobile_assistant_actions
        SET status = $3,
            completed_at = $4
      WHERE id = $1
        AND user_id = $2
        AND status IN ($5, $6, $7)
      RETURNING ${ACTION_SELECT_COLUMNS}`,
    [
      actionId,
      userId,
      MOBILE_ASSISTANT_ACTION_STATUS.CANCELLED,
      now,
      MOBILE_ASSISTANT_ACTION_STATUS.PENDING,
      MOBILE_ASSISTANT_ACTION_STATUS.QUEUED,
      MOBILE_ASSISTANT_ACTION_STATUS.CLAIMED,
    ],
  );
  if (updated) {
    const action = toAction(updated);
    if (action) return { ok: true, value: action };
  }
  const existing = await db.queryOne<{ status: string }>(
    'SELECT status FROM mobile_assistant_actions WHERE id = $1 AND user_id = $2',
    [actionId, userId],
  );
  if (!existing) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'action not found' };
  }
  return {
    ok: false,
    status: 409,
    errorCode: MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED,
    error: `action cannot be cancelled from status "${existing.status}"`,
  };
}

/**
 * Atomically claim queued unexpired actions using `FOR UPDATE SKIP LOCKED`
 * so concurrent Pull-to-Run automations never receive duplicate actions.
 *
 * Device scoping rules:
 * - No `deviceId` supplied: claims ONLY unbound actions (`device_id IS NULL`).
 * - `deviceId` supplied: verifies device ownership, claims unbound or
 *   matching-device actions, and atomically binds claimed rows to that device.
 */
export async function claimMobileAssistantActions(
  db: Database,
  userId: string,
  options?: { deviceId?: string | null; tag?: string | null; limit?: number; now?: number },
): Promise<MobileActionServiceResult<MobileAssistantAction[]>> {
  const now = options?.now ?? Date.now();
  const deviceId = options?.deviceId?.trim() || null;
  if (deviceId) {
    const dev = await db.queryOne<{ device_id: string }>(
      'SELECT device_id FROM mobile_assistant_devices WHERE user_id = $1 AND device_id = $2',
      [userId, deviceId],
    );
    if (!dev) {
      return {
        ok: false,
        status: 404,
        errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND,
        error: 'device not registered',
      };
    }
  }

  await expireStaleMobileAssistantActions(db, userId, now);

  const limit = clampMobileAssistantActionListLimit(
    options?.limit,
    MOBILE_ASSISTANT_ACTION_LIMITS.MAX_CLAIM_LIMIT,
    MOBILE_ASSISTANT_ACTION_LIMITS.DEFAULT_CLAIM_LIMIT,
  );
  const filters: string[] = [
    'user_id = $1',
    'status = $2',
    'expires_at > $3',
  ];
  const values: unknown[] = [userId, MOBILE_ASSISTANT_ACTION_STATUS.QUEUED, now];
  const push = (val: unknown) => {
    values.push(val);
    return `$${values.length}`;
  };
  let pClaimDevice: string | null = null;
  if (deviceId) {
    pClaimDevice = push(deviceId);
    filters.push(`(device_id IS NULL OR device_id = ${pClaimDevice})`);
  } else {
    filters.push('device_id IS NULL');
  }
  if (options?.tag) {
    filters.push(`tag = ${push(options.tag)}`);
  }
  const pLimit = push(limit);
  const pClaimed = push(MOBILE_ASSISTANT_ACTION_STATUS.CLAIMED);
  const bindDeviceClause = pClaimDevice ? `,\n            device_id = COALESCE(a.device_id, ${pClaimDevice})` : '';

  const rows = await db.query<MobileAssistantActionRow>(
    `WITH picked AS (
       SELECT id
         FROM mobile_assistant_actions
        WHERE ${filters.join(' AND ')}
        ORDER BY created_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${pLimit}
     )
     UPDATE mobile_assistant_actions AS a
        SET status = ${pClaimed},
            claimed_at = $3${bindDeviceClause}
       FROM picked
      WHERE a.id = picked.id
      RETURNING a.id, a.user_id, a.device_id, a.delivery, a.status, a.action_type,
                a.title, a.body, a.payload_json, a.tag, a.origin_server_id,
                a.origin_session_name, a.result_json, a.error_message, a.created_at,
                a.expires_at, a.claimed_at, a.completed_at`,
    values,
  );
  return {
    ok: true,
    value: rows.map(toAction).filter((a): a is MobileAssistantAction => a !== null),
  };
}

export async function ackMobileAssistantAction(
  db: Database,
  userId: string,
  actionId: string,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<MobileActionServiceResult<MobileAssistantAction>> {
  if (typeof body.ok !== 'boolean') {
    return {
      ok: false,
      status: 400,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      error: 'ok boolean is required',
    };
  }
  let ackDeviceId: string | null = null;
  if (body.deviceId !== undefined && body.deviceId !== null && body.deviceId !== '') {
    ackDeviceId = normalizeDeviceId(body.deviceId);
    if (!ackDeviceId) {
      return {
        ok: false,
        status: 400,
        errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
        error: 'invalid deviceId',
      };
    }
  }
  const ok = body.ok;
  let resultJson: string | null = null;
  if (body.result !== undefined && body.result !== null) {
    if (exceedsJsonByteLimit(body.result, MOBILE_ASSISTANT_ACTION_LIMITS.MAX_RESULT_BYTES)) {
      return {
        ok: false,
        status: 400,
        errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
        error: 'result exceeds maximum byte limit',
      };
    }
    resultJson = JSON.stringify(body.result);
  }
  const errorMessage = !ok
    ? (sanitizeMobileAssistantErrorText(body.error ?? body.errorMessage, MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ERROR_CHARS) ?? null)
    : null;
  const nextStatus: MobileAssistantActionStatus = ok
    ? MOBILE_ASSISTANT_ACTION_STATUS.EXECUTED
    : MOBILE_ASSISTANT_ACTION_STATUS.FAILED;

  await expireStaleMobileAssistantActions(db, userId, now);

  const deviceMatchClause = ackDeviceId
    ? 'AND (device_id IS NULL OR device_id = $9)'
    : 'AND device_id IS NULL';
  const params: unknown[] = [
    actionId,
    userId,
    nextStatus,
    resultJson,
    errorMessage,
    now,
    MOBILE_ASSISTANT_ACTION_STATUS.PENDING,
    MOBILE_ASSISTANT_ACTION_STATUS.CLAIMED,
  ];
  if (ackDeviceId) params.push(ackDeviceId);

  const updated = await db.queryOne<MobileAssistantActionRow>(
    `UPDATE mobile_assistant_actions
        SET status = $3,
            result_json = $4,
            error_message = $5,
            completed_at = $6
      WHERE id = $1
        AND user_id = $2
        AND status IN ($7, $8)
        AND expires_at > $6
        ${deviceMatchClause}
      RETURNING ${ACTION_SELECT_COLUMNS}`,
    params,
  );
  if (updated) {
    const action = toAction(updated);
    if (action) return { ok: true, value: action };
  }

  const existing = await db.queryOne<{ status: string; expires_at: number | string; device_id: string | null }>(
    'SELECT status, expires_at, device_id FROM mobile_assistant_actions WHERE id = $1 AND user_id = $2',
    [actionId, userId],
  );
  if (!existing) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'action not found' };
  }
  if (existing.device_id && existing.device_id !== ackDeviceId) {
    return {
      ok: false,
      status: 403,
      errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN,
      error: 'action is bound to a different device',
    };
  }
  if (existing.status === MOBILE_ASSISTANT_ACTION_STATUS.EXPIRED || toNum(existing.expires_at) <= now) {
    return {
      ok: false,
      status: 410,
      errorCode: MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED,
      error: 'action expired',
    };
  }
  return {
    ok: false,
    status: 409,
    errorCode: MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED,
    error: `action cannot be acknowledged from status "${existing.status}"`,
  };
}
