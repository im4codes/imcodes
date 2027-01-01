import { Hono, type Context } from 'hono';
import {
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_LIMITS,
  clampMobileAssistantTimeoutMs,
} from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_SMS_API_PATH,
  MOBILE_ASSISTANT_SMS_LIMITS,
  MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS,
  MOBILE_ASSISTANT_SMS_READ_SOURCE,
  MOBILE_ASSISTANT_SMS_SOURCE,
  MOBILE_ASSISTANT_SMS_SUBPATH,
  normalizeSmsId,
  normalizeSmsOptionalDeviceId,
  normalizeSmsWebhookToken,
  type MobileAssistantSmsLiveSyncStatus,
} from '../../../shared/mobile-assistant-sms.js';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { invokeMobileAssistantDeviceCommand } from '../services/mobile-assistant-invoke.js';
import {
  clearSmsMessages,
  createSmsRule,
  createSmsWebhook,
  deleteSmsMessage,
  deleteSmsRule,
  deleteSmsWebhook,
  getSmsFilterSettings,
  ingestAndroidSmsBatch,
  ingestSmsItems,
  ingestSmsViaWebhookToken,
  listSmsMessages,
  listSmsRules,
  listSmsWebhooks,
  normalizeLivePulledSmsMessages,
  parseSmsReadQueryParams,
  rotateSmsWebhookToken,
  saveSmsFilterSettings,
  updateSmsRule,
  updateSmsWebhook,
} from '../services/mobile-assistant-sms.js';
import { dispatchMobileAssistantWakePush } from './push.js';

export const mobileAssistantSmsRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>();

type RouteContext = Context<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>;

async function resolveOwnerAuthority(c: RouteContext, allowOwnerDaemon: boolean) {
  const authority = await resolveDaemonCallerAuthority(
    c as unknown as Parameters<typeof resolveDaemonCallerAuthority>[0],
    { denyParticipant: true },
  );
  if (!authority.ok) return { ok: false as const, response: daemonScopeFailure(c, authority) };
  if (!allowOwnerDaemon && authority.isDaemon) {
    return {
      ok: false as const,
      response: c.json(
        { ok: false, errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN, error: 'human authentication required' },
        403,
      ),
    };
  }
  return { ok: true as const, actorUserId: authority.actorUserId };
}

function buildWebhookUrl(c: RouteContext, token: string): string {
  const url = new URL(c.req.url);
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.replace(/:$/, '');
  const host = c.req.header('x-forwarded-host')?.split(',')[0]?.trim() || url.host;
  return `${proto}://${host}${MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(token)}`;
}

// ---------------------------------------------------------------------------
// Unauthenticated token-bound webhook ingest (Apple Shortcuts / generic HTTP)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.post(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOK_INGEST, async (c) => {
  const token = normalizeSmsWebhookToken(c.req.param('token'));
  if (!token) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'webhook not found' }, 404);
  }

  const contentLengthHeader = c.req.header('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > MOBILE_ASSISTANT_SMS_LIMITS.MAX_WEBHOOK_BODY_BYTES) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'payload too large' }, 413);
    }
  }

  const rawText = await c.req.text().catch(() => null);
  if (rawText === null) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid request body' }, 400);
  }
  if (Buffer.byteLength(rawText, 'utf8') > MOBILE_ASSISTANT_SMS_LIMITS.MAX_WEBHOOK_BODY_BYTES) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'payload too large' }, 413);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await ingestSmsViaWebhookToken(c.env.DB, token, parsed);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }

  return c.json({
    ok: true,
    webhookId: result.value.webhookId,
    accepted: result.value.accepted,
    deduped: result.value.deduped,
    filteredOtp: result.value.filteredOtp,
    filteredByRule: result.value.filteredByRule,
    filteredReasons: result.value.filteredReasons,
    rulesTriggered: result.value.rulesTriggered,
    rulesDispatched: result.value.rulesDispatched,
  });
});

// ---------------------------------------------------------------------------
// Per-user SMS webhooks CRUD (human owner only)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.get(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOKS, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const webhooks = await listSmsWebhooks(c.env.DB, auth.actorUserId);
  return c.json({ ok: true, webhooks });
});

mobileAssistantSmsRoutes.post(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOKS, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await createSmsWebhook(c.env.DB, auth.actorUserId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }

  return c.json({
    ok: true,
    webhook: result.value.webhook,
    token: result.value.token,
    webhookUrl: buildWebhookUrl(c, result.value.token),
  }, 201);
});

mobileAssistantSmsRoutes.patch(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOK_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const webhookId = normalizeSmsId(c.req.param('id'));
  if (!webhookId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid webhook id' }, 400);
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await updateSmsWebhook(c.env.DB, auth.actorUserId, webhookId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, webhook: result.value });
});

mobileAssistantSmsRoutes.post(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOK_ROTATE, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const webhookId = normalizeSmsId(c.req.param('id'));
  if (!webhookId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid webhook id' }, 400);
  }

  const result = await rotateSmsWebhookToken(c.env.DB, auth.actorUserId, webhookId);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }

  return c.json({
    ok: true,
    webhook: result.value.webhook,
    token: result.value.token,
    webhookUrl: buildWebhookUrl(c, result.value.token),
  });
});

mobileAssistantSmsRoutes.delete(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOK_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const webhookId = normalizeSmsId(c.req.param('id'));
  if (!webhookId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid webhook id' }, 400);
  }

  const deleted = await deleteSmsWebhook(c.env.DB, auth.actorUserId, webhookId);
  if (!deleted) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'webhook not found' }, 404);
  }
  return c.json({ ok: true, id: webhookId });
});

// ---------------------------------------------------------------------------
// Unified SMS filter settings (default + optional per-device override)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.get(MOBILE_ASSISTANT_SMS_SUBPATH.FILTER, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const deviceField = normalizeSmsOptionalDeviceId(c.req.query('deviceId'));
  if (!deviceField.ok) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' }, 400);
  }

  const settings = await getSmsFilterSettings(c.env.DB, auth.actorUserId, deviceField.value ?? null);
  return c.json({ ok: true, ...settings });
});

mobileAssistantSmsRoutes.put(MOBILE_ASSISTANT_SMS_SUBPATH.FILTER, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await saveSmsFilterSettings(c.env.DB, auth.actorUserId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, ...result.value });
});

// ---------------------------------------------------------------------------
// Authenticated Android batch ingest (human owner only)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.post(MOBILE_ASSISTANT_SMS_SUBPATH.INGEST, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await ingestAndroidSmsBatch(c.env.DB, auth.actorUserId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }

  return c.json({
    ok: true,
    accepted: result.value.accepted,
    deduped: result.value.deduped,
    duplicates: result.value.duplicates,
    filteredOtp: result.value.filteredOtp,
    filteredByRule: result.value.filteredByRule,
    filteredByFilter: result.value.filteredByFilter,
    filteredReasons: result.value.filteredReasons,
    maxSeq: result.value.maxSeq,
    rulesTriggered: result.value.rulesTriggered,
    rulesDispatched: result.value.rulesDispatched,
  });
});

// ---------------------------------------------------------------------------
// Unified inbox read (owner human OR owner daemon) & delete (human owner only)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.get(MOBILE_ASSISTANT_SMS_SUBPATH.MESSAGES, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, true);
  if (!auth.ok) return auth.response;

  const parsedQuery = parseSmsReadQueryParams({
    source: c.req.query('source'),
    deviceId: c.req.query('deviceId'),
    sender: c.req.query('sender'),
    query: c.req.query('query'),
    sinceMs: c.req.query('sinceMs'),
    untilMs: c.req.query('untilMs'),
    afterSeq: c.req.query('afterSeq'),
    limit: c.req.query('limit'),
    includeOtp: c.req.query('includeOtp'),
  });
  if (!parsedQuery.ok) {
    return c.json({ ok: false, errorCode: parsedQuery.errorCode, error: parsedQuery.error }, parsedQuery.status);
  }

  const syncLiveParam = c.req.query('syncLive');
  const shouldSyncLive =
    syncLiveParam === '1'
    || syncLiveParam === 'true'
    || (syncLiveParam === undefined && parsedQuery.value.source === MOBILE_ASSISTANT_SMS_READ_SOURCE.DEVICE);

  let liveSyncStatus: MobileAssistantSmsLiveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.SKIPPED;
  let liveSyncError: string | undefined;
  let liveSyncedCount = 0;

  if (shouldSyncLive) {
    const rawTimeout = c.req.query('timeoutMs');
    const timeoutMs = clampMobileAssistantTimeoutMs(
      rawTimeout !== undefined && rawTimeout !== '' ? Number(rawTimeout) : MOBILE_ASSISTANT_LIMITS.DEFAULT_TIMEOUT_MS,
    );
    const livePayload: Record<string, unknown> = { limit: parsedQuery.value.limit };
    if (parsedQuery.value.sinceMs !== null) livePayload.sinceMs = parsedQuery.value.sinceMs;
    if (parsedQuery.value.untilMs !== null) livePayload.untilMs = parsedQuery.value.untilMs;
    if (parsedQuery.value.sender) livePayload.sender = parsedQuery.value.sender;
    if (parsedQuery.value.query) livePayload.query = parsedQuery.value.query;
    if (parsedQuery.value.includeOtp) livePayload.includeOtp = true;

    const invokeOutcome = await invokeMobileAssistantDeviceCommand({
      db: c.env.DB,
      env: c.env,
      userId: auth.actorUserId,
      command: MOBILE_ASSISTANT_COMMAND.SMS_LIST,
      payload: livePayload,
      deviceId: parsedQuery.value.deviceId ?? null,
      timeoutMs,
      allowCached: false,
      dispatchWakePush: dispatchMobileAssistantWakePush,
    });

    if (invokeOutcome.body.ok) {
      const items = normalizeLivePulledSmsMessages(invokeOutcome.body.data, Date.now());
      if (items.length > 0 && invokeOutcome.body.deviceId) {
        const settings = await getSmsFilterSettings(c.env.DB, auth.actorUserId, invokeOutcome.body.deviceId);
        const effectiveConfig = parsedQuery.value.includeOtp
          ? { ...settings.effectiveConfig, blockOtp: false }
          : settings.effectiveConfig;
        const backfill = await ingestSmsItems({
          db: c.env.DB,
          userId: auth.actorUserId,
          source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PULL,
          deviceId: invokeOutcome.body.deviceId,
          deviceName: invokeOutcome.body.deviceName ?? null,
          items,
          filterConfig: effectiveConfig,
          // Read-triggered backfill must not spam automation rules for historical SMS.
          dispatchRules: false,
        });
        liveSyncedCount = backfill.accepted;
      }
      liveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.SYNCED;
    } else if (invokeOutcome.body.errorCode === MOBILE_ASSISTANT_ERROR.NO_DEVICE_REGISTERED) {
      liveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.NO_DEVICE;
      liveSyncError = invokeOutcome.body.error;
    } else if (invokeOutcome.body.errorCode === MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED) {
      liveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.CAPABILITY_DISABLED;
      liveSyncError = invokeOutcome.body.error;
    } else if (invokeOutcome.body.errorCode === MOBILE_ASSISTANT_ERROR.DEVICE_TIMEOUT) {
      liveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.TIMEOUT;
      liveSyncError = invokeOutcome.body.error;
    } else {
      liveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.FAILED;
      liveSyncError = invokeOutcome.body.error;
    }
  }

  const { messages, nextAfterSeq } = await listSmsMessages(c.env.DB, auth.actorUserId, parsedQuery.value);
  return c.json({
    ok: true,
    messages,
    nextAfterSeq,
    liveSyncStatus,
    liveSyncedCount,
    ...(liveSyncError ? { liveSyncError } : {}),
  });
});

mobileAssistantSmsRoutes.delete(MOBILE_ASSISTANT_SMS_SUBPATH.MESSAGE_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const messageId = normalizeSmsId(c.req.param('id'));
  if (!messageId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid message id' }, 400);
  }

  const deleted = await deleteSmsMessage(c.env.DB, auth.actorUserId, messageId);
  if (!deleted) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'message not found' }, 404);
  }
  return c.json({ ok: true, id: messageId });
});

mobileAssistantSmsRoutes.delete(MOBILE_ASSISTANT_SMS_SUBPATH.MESSAGES, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const deviceField = normalizeSmsOptionalDeviceId(c.req.query('deviceId'));
  if (!deviceField.ok) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' }, 400);
  }
  const rawWebhookId = c.req.query('webhookId');
  const webhookId = rawWebhookId ? normalizeSmsId(rawWebhookId) : null;
  if (rawWebhookId && !webhookId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid webhookId' }, 400);
  }
  const rawBeforeMs = c.req.query('beforeMs');
  let beforeMs: number | null = null;
  if (rawBeforeMs !== undefined && rawBeforeMs !== '') {
    const num = Number(rawBeforeMs);
    if (!Number.isFinite(num) || num < 0) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid beforeMs' }, 400);
    }
    beforeMs = Math.trunc(num);
  }

  await clearSmsMessages(c.env.DB, auth.actorUserId, {
    deviceId: deviceField.value ?? null,
    webhookId,
    beforeMs,
  });
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Optional generic SMS automation rules CRUD (human owner only)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.get(MOBILE_ASSISTANT_SMS_SUBPATH.RULES, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const rules = await listSmsRules(c.env.DB, auth.actorUserId);
  return c.json({ ok: true, rules });
});

mobileAssistantSmsRoutes.post(MOBILE_ASSISTANT_SMS_SUBPATH.RULES, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await createSmsRule(c.env.DB, auth.actorUserId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, rule: result.value }, 201);
});

mobileAssistantSmsRoutes.patch(MOBILE_ASSISTANT_SMS_SUBPATH.RULE_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const ruleId = normalizeSmsId(c.req.param('id'));
  if (!ruleId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid rule id' }, 400);
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await updateSmsRule(c.env.DB, auth.actorUserId, ruleId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, rule: result.value });
});

mobileAssistantSmsRoutes.delete(MOBILE_ASSISTANT_SMS_SUBPATH.RULE_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const ruleId = normalizeSmsId(c.req.param('id'));
  if (!ruleId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid rule id' }, 400);
  }

  const deleted = await deleteSmsRule(c.env.DB, auth.actorUserId, ruleId);
  if (!deleted) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'rule not found' }, 404);
  }
  return c.json({ ok: true, id: ruleId });
});
