/**
 * Inbound Automation Webhook Triggers.
 *
 * - Authenticated owner-scoped CRUD & secret rotation: `/api/automation-webhooks`
 * - Public signature-verified inbound endpoint: `POST /webhook/automation/:triggerId`
 */
import { createHash, createHmac, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { isUserActive } from '../security/user-status.js';
import { decryptSecret, encryptSecret, randomHex, sha256Hex } from '../security/crypto.js';
import { rateLimiter } from '../security/lockout.js';
import { logAudit } from '../security/audit.js';
import { WsBridge } from '../ws/bridge.js';
import { AUTH_ERROR_CODES } from '../../../shared/auth-error-codes.js';
import { AUTHORIZATION_HEADER } from '../../../shared/http-header-names.js';
import {
  AUTOMATION_WEBHOOK_AUDIT_ACTIONS,
  AUTOMATION_WEBHOOK_HEADERS,
  AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
  AUTOMATION_WEBHOOK_MAX_DELIVERY_ID_CHARS,
  AUTOMATION_WEBHOOK_MAX_FILTER_ITEM_CHARS,
  AUTOMATION_WEBHOOK_MAX_FILTER_ITEMS,
  AUTOMATION_WEBHOOK_MAX_NAME_CHARS,
  AUTOMATION_WEBHOOK_MAX_TEMPLATE_CHARS,
  AUTOMATION_WEBHOOK_PROVIDER_VALUES,
  AUTOMATION_WEBHOOK_PROVIDERS,
  AUTOMATION_WEBHOOK_RATE_LIMIT_MAX,
  AUTOMATION_WEBHOOK_RATE_LIMIT_WINDOW_MS,
  AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN,
  AUTOMATION_WEBHOOK_SIGNATURE_PREFIX,
  AUTOMATION_WEBHOOK_STATUS,
  buildAutomationWebhookPath,
  extractAutomationWebhookEvent,
  formatAutomationWebhookPrompt,
  matchesAutomationWebhookFilter,
  normalizeAutomationWebhookFilters,
  type AutomationWebhookDto,
  type AutomationWebhookFilters,
  type AutomationWebhookProvider,
} from '../../../shared/automation-webhooks.js';
import logger from '../util/logger.js';

interface AutomationWebhookRow {
  id: string;
  user_id: string;
  server_id: string;
  session_name: string;
  name: string;
  provider: AutomationWebhookProvider;
  secret_encrypted: string;
  filters_json: string;
  prompt_template: string;
  enabled: boolean;
  trigger_count: number;
  last_triggered_at: number | string | null;
  last_status: string | null;
  last_delivery_id: string | null;
  created_at: number | string;
  updated_at: number | string;
}

const filterListSchema = z
  .array(z.string().trim().min(1).max(AUTOMATION_WEBHOOK_MAX_FILTER_ITEM_CHARS))
  .max(AUTOMATION_WEBHOOK_MAX_FILTER_ITEMS);

const filtersSchema = z.object({
  events: filterListSchema.optional(),
  branches: filterListSchema.optional(),
  conclusions: filterListSchema.optional(),
  actions: filterListSchema.optional(),
  labels: filterListSchema.optional(),
}).strict();

const createWebhookSchema = z.object({
  serverId: z.string().trim().min(1).max(128),
  sessionName: z.string().trim().regex(AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN),
  name: z.string().trim().min(1).max(AUTOMATION_WEBHOOK_MAX_NAME_CHARS),
  provider: z.enum(AUTOMATION_WEBHOOK_PROVIDER_VALUES),
  filters: filtersSchema.optional(),
  promptTemplate: z.string().max(AUTOMATION_WEBHOOK_MAX_TEMPLATE_CHARS).optional(),
  enabled: z.boolean().optional(),
}).strict();

const updateWebhookSchema = z.object({
  sessionName: z.string().trim().regex(AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN).optional(),
  name: z.string().trim().min(1).max(AUTOMATION_WEBHOOK_MAX_NAME_CHARS).optional(),
  filters: filtersSchema.optional(),
  promptTemplate: z.string().max(AUTOMATION_WEBHOOK_MAX_TEMPLATE_CHARS).optional(),
  enabled: z.boolean().optional(),
}).strict();

function automationWebhookSecretAad(userId: string, triggerId: string): string {
  return `automation_webhooks:v1:${userId}:${triggerId}`;
}

function parseFiltersJson(raw: string): AutomationWebhookFilters {
  try {
    return normalizeAutomationWebhookFilters(JSON.parse(raw));
  } catch {
    return {};
  }
}

function toNullableNumber(value: number | string | null): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toDto(row: AutomationWebhookRow): AutomationWebhookDto {
  return {
    id: row.id,
    serverId: row.server_id,
    sessionName: row.session_name,
    name: row.name,
    provider: row.provider,
    filters: parseFiltersJson(row.filters_json),
    promptTemplate: row.prompt_template ?? '',
    enabled: Boolean(row.enabled),
    webhookPath: buildAutomationWebhookPath(row.id),
    triggerCount: Number(row.trigger_count ?? 0),
    lastTriggeredAt: toNullableNumber(row.last_triggered_at),
    lastStatus: row.last_status ?? null,
    lastDeliveryId: row.last_delivery_id ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

// ── Bounded in-memory recent-delivery dedup cache (for concurrent duplicates) ──
const RECENT_DELIVERY_TTL_MS = 10 * 60_000;
const RECENT_DELIVERY_MAX_ENTRIES = 10_000;
const recentDeliveries = new Map<string, number>();

function pruneRecentDeliveries(now: number): void {
  if (recentDeliveries.size < RECENT_DELIVERY_MAX_ENTRIES) return;
  for (const [key, expiresAt] of recentDeliveries) {
    if (expiresAt <= now) {
      recentDeliveries.delete(key);
    }
  }
  while (recentDeliveries.size >= RECENT_DELIVERY_MAX_ENTRIES) {
    const oldestKey = recentDeliveries.keys().next().value;
    if (oldestKey === undefined) break;
    recentDeliveries.delete(oldestKey);
  }
}

function claimRecentDelivery(triggerId: string, deliveryId: string, now: number): boolean {
  const key = `${triggerId}:${deliveryId}`;
  const existing = recentDeliveries.get(key);
  if (existing !== undefined && existing > now) {
    return false;
  }
  pruneRecentDeliveries(now);
  recentDeliveries.set(key, now + RECENT_DELIVERY_TTL_MS);
  return true;
}

/** Test-only helper to clear the in-memory recent delivery cache. */
export function _resetAutomationWebhookDeliveryCacheForTests(): void {
  recentDeliveries.clear();
}

// ── Raw body reader with strict byte ceiling ──────────────────────────────────
async function readBoundedBodyBytes(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; body: Buffer } | { ok: false }> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false };
    }
  }

  if (!req.body) {
    return { ok: true, body: Buffer.alloc(0) };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, body: Buffer.concat(chunks, total) };
}

// ── Constant-time HMAC-SHA256 & Bearer verification ───────────────────────────
function verifyHmacSha256Signature(
  rawBody: Buffer,
  secret: string,
  headerValue: string | undefined,
): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (!trimmed.toLowerCase().startsWith(AUTOMATION_WEBHOOK_SIGNATURE_PREFIX)) {
    return false;
  }
  const hex = trimmed.slice(AUTOMATION_WEBHOOK_SIGNATURE_PREFIX.length);
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    return false;
  }
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const actual = Buffer.from(hex, 'hex');
  if (expected.length !== actual.length) return false;
  return nodeTimingSafeEqual(expected, actual);
}

function verifyBearerSecret(secret: string, authHeader: string | undefined): boolean {
  if (!authHeader) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const token = match[1] ?? '';
  if (!token) return false;
  // Hash both sides to fixed 32-byte digests before timingSafeEqual so lengths never leak.
  const expectedDigest = createHash('sha256').update(secret, 'utf8').digest();
  const actualDigest = createHash('sha256').update(token, 'utf8').digest();
  return nodeTimingSafeEqual(expectedDigest, actualDigest);
}

function verifyInboundSignature(
  provider: AutomationWebhookProvider,
  rawBody: Buffer,
  secret: string,
  headers: Headers,
): boolean {
  if (provider === AUTOMATION_WEBHOOK_PROVIDERS.GITHUB) {
    return verifyHmacSha256Signature(
      rawBody,
      secret,
      headers.get(AUTOMATION_WEBHOOK_HEADERS.GITHUB_SIGNATURE_256) ?? undefined,
    );
  }
  const sigHeader = headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_SIGNATURE_256) ?? undefined;
  if (sigHeader !== undefined) {
    return verifyHmacSha256Signature(rawBody, secret, sigHeader);
  }
  return verifyBearerSecret(secret, headers.get(AUTHORIZATION_HEADER) ?? undefined);
}

// ── Authenticated Management API (`/api/automation-webhooks`) ─────────────────
export const automationWebhookApiRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string };
}>();

automationWebhookApiRoutes.use('*', requireAuth());

automationWebhookApiRoutes.post('/', async (c) => {
  const userId = c.get('userId');
  const encryptionKey = c.env.BOT_ENCRYPTION_KEY;
  if (!encryptionKey || !encryptionKey.trim()) {
    return c.json({ error: 'server_misconfigured' }, 500);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const parsed = createWebhookSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'invalid_payload', details: parsed.error.flatten() }, 400);
  }

  const { serverId, sessionName, name, provider, promptTemplate, enabled } = parsed.data;
  const filters = normalizeAutomationWebhookFilters(parsed.data.filters ?? {});

  // Owner check: prevent binding triggers to another user's server.
  const serverRow = await c.env.DB.queryOne<{ id: string }>(
    'SELECT id FROM servers WHERE id = $1 AND user_id = $2',
    [serverId, userId],
  );
  if (!serverRow) {
    return c.json({ error: 'server_not_found' }, 404);
  }

  const id = `awh_${randomHex(16)}`;
  const secret = randomHex(32);
  const secretEncrypted = encryptSecret(secret, encryptionKey, automationWebhookSecretAad(userId, id));
  const now = Date.now();
  const isEnabled = enabled ?? true;
  const templateText = promptTemplate ?? '';
  const filtersJson = JSON.stringify(filters);

  await c.env.DB.execute(
    `INSERT INTO automation_webhooks (
       id, user_id, server_id, session_name, name, provider,
       secret_encrypted, filters_json, prompt_template, enabled,
       trigger_count, last_triggered_at, last_status, last_delivery_id,
       created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, NULL, NULL, NULL, $11, $11)`,
    [id, userId, serverId, sessionName, name, provider, secretEncrypted, filtersJson, templateText, isEnabled, now],
  );

  await logAudit(
    {
      userId,
      serverId,
      action: AUTOMATION_WEBHOOK_AUDIT_ACTIONS.CREATE,
      details: { triggerId: id, provider, sessionName, enabled: isEnabled },
    },
    c.env.DB,
  );

  const row: AutomationWebhookRow = {
    id,
    user_id: userId,
    server_id: serverId,
    session_name: sessionName,
    name,
    provider,
    secret_encrypted: secretEncrypted,
    filters_json: filtersJson,
    prompt_template: templateText,
    enabled: isEnabled,
    trigger_count: 0,
    last_triggered_at: null,
    last_status: null,
    last_delivery_id: null,
    created_at: now,
    updated_at: now,
  };
  const dto = toDto(row);
  return c.json({ trigger: dto, secret, webhookPath: dto.webhookPath }, 201);
});

automationWebhookApiRoutes.get('/', async (c) => {
  const userId = c.get('userId');
  const rows = await c.env.DB.query<AutomationWebhookRow>(
    `SELECT id, user_id, server_id, session_name, name, provider,
            '' AS secret_encrypted, filters_json, prompt_template, enabled,
            trigger_count, last_triggered_at, last_status, last_delivery_id,
            created_at, updated_at
       FROM automation_webhooks
      WHERE user_id = $1
      ORDER BY created_at DESC`,
    [userId],
  );
  return c.json({ triggers: rows.map(toDto) });
});

automationWebhookApiRoutes.patch('/:id', async (c) => {
  const userId = c.get('userId');
  const triggerId = c.req.param('id');

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const parsed = updateWebhookSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'invalid_payload', details: parsed.error.flatten() }, 400);
  }

  const existing = await c.env.DB.queryOne<AutomationWebhookRow>(
    `SELECT id, user_id, server_id, session_name, name, provider,
            '' AS secret_encrypted, filters_json, prompt_template, enabled,
            trigger_count, last_triggered_at, last_status, last_delivery_id,
            created_at, updated_at
       FROM automation_webhooks
      WHERE id = $1 AND user_id = $2`,
    [triggerId, userId],
  );
  if (!existing) {
    return c.json({ error: 'webhook_not_found' }, 404);
  }

  const nextSessionName = parsed.data.sessionName ?? existing.session_name;
  const nextName = parsed.data.name ?? existing.name;
  const nextFiltersJson = parsed.data.filters !== undefined
    ? JSON.stringify(normalizeAutomationWebhookFilters(parsed.data.filters))
    : existing.filters_json;
  const nextPromptTemplate = parsed.data.promptTemplate ?? existing.prompt_template;
  const nextEnabled = parsed.data.enabled ?? Boolean(existing.enabled);
  const now = Date.now();

  await c.env.DB.execute(
    `UPDATE automation_webhooks
        SET session_name = $1,
            name = $2,
            filters_json = $3,
            prompt_template = $4,
            enabled = $5,
            updated_at = $6
      WHERE id = $7 AND user_id = $8`,
    [nextSessionName, nextName, nextFiltersJson, nextPromptTemplate, nextEnabled, now, triggerId, userId],
  );

  await logAudit(
    {
      userId,
      serverId: existing.server_id,
      action: AUTOMATION_WEBHOOK_AUDIT_ACTIONS.UPDATE,
      details: { triggerId, sessionName: nextSessionName, enabled: nextEnabled },
    },
    c.env.DB,
  );

  const updated: AutomationWebhookRow = {
    ...existing,
    session_name: nextSessionName,
    name: nextName,
    filters_json: nextFiltersJson,
    prompt_template: nextPromptTemplate,
    enabled: nextEnabled,
    updated_at: now,
  };
  return c.json({ trigger: toDto(updated) });
});

automationWebhookApiRoutes.post('/:id/rotate-secret', async (c) => {
  const userId = c.get('userId');
  const triggerId = c.req.param('id');
  const encryptionKey = c.env.BOT_ENCRYPTION_KEY;
  if (!encryptionKey || !encryptionKey.trim()) {
    return c.json({ error: 'server_misconfigured' }, 500);
  }

  const existing = await c.env.DB.queryOne<{ id: string; server_id: string }>(
    'SELECT id, server_id FROM automation_webhooks WHERE id = $1 AND user_id = $2',
    [triggerId, userId],
  );
  if (!existing) {
    return c.json({ error: 'webhook_not_found' }, 404);
  }

  const newSecret = randomHex(32);
  const encrypted = encryptSecret(newSecret, encryptionKey, automationWebhookSecretAad(userId, triggerId));
  const now = Date.now();

  await c.env.DB.execute(
    'UPDATE automation_webhooks SET secret_encrypted = $1, updated_at = $2 WHERE id = $3 AND user_id = $4',
    [encrypted, now, triggerId, userId],
  );

  await logAudit(
    {
      userId,
      serverId: existing.server_id,
      action: AUTOMATION_WEBHOOK_AUDIT_ACTIONS.ROTATE_SECRET,
      details: { triggerId },
    },
    c.env.DB,
  );

  return c.json({ id: triggerId, secret: newSecret, updatedAt: now });
});

automationWebhookApiRoutes.delete('/:id', async (c) => {
  const userId = c.get('userId');
  const triggerId = c.req.param('id');

  const existing = await c.env.DB.queryOne<{ id: string; server_id: string }>(
    'SELECT id, server_id FROM automation_webhooks WHERE id = $1 AND user_id = $2',
    [triggerId, userId],
  );
  if (!existing) {
    return c.json({ error: 'webhook_not_found' }, 404);
  }

  await c.env.DB.execute(
    'DELETE FROM automation_webhooks WHERE id = $1 AND user_id = $2',
    [triggerId, userId],
  );

  await logAudit(
    {
      userId,
      serverId: existing.server_id,
      action: AUTOMATION_WEBHOOK_AUDIT_ACTIONS.DELETE,
      details: { triggerId },
    },
    c.env.DB,
  );

  return c.json({ ok: true, id: triggerId });
});

// ── Public Inbound Endpoint (`POST /webhook/automation/:triggerId`) ───────────
export const automationWebhookInboundRoutes = new Hono<{ Bindings: Env }>();

automationWebhookInboundRoutes.post('/:triggerId', async (c) => {
  const triggerId = c.req.param('triggerId');
  const encryptionKey = c.env.BOT_ENCRYPTION_KEY;
  if (!encryptionKey || !encryptionKey.trim()) {
    logger.error({}, 'BOT_ENCRYPTION_KEY is not configured');
    return c.json({ error: 'server_misconfigured' }, 500);
  }

  const bounded = await readBoundedBodyBytes(c.req.raw, AUTOMATION_WEBHOOK_MAX_BODY_BYTES);
  if (!bounded.ok) {
    return c.json({ error: 'payload_too_large' }, 413);
  }
  const rawBody = bounded.body;

  const row = await c.env.DB.queryOne<AutomationWebhookRow>(
    `SELECT id, user_id, server_id, session_name, name, provider,
            secret_encrypted, filters_json, prompt_template, enabled,
            trigger_count, last_triggered_at, last_status, last_delivery_id,
            created_at, updated_at
       FROM automation_webhooks
      WHERE id = $1`,
    [triggerId],
  );
  if (!row) {
    return c.json({ error: 'webhook_not_found' }, 404);
  }

  let secret: string;
  try {
    secret = decryptSecret(row.secret_encrypted, encryptionKey, automationWebhookSecretAad(row.user_id, row.id));
  } catch (err) {
    logger.error({ triggerId, err }, 'Failed to decrypt automation webhook secret');
    return c.json({ error: 'server_error' }, 500);
  }

  // Always verify signature against exact raw bytes BEFORE leaking disabled/filtered/duplicate/user status.
  if (!verifyInboundSignature(row.provider, rawBody, secret, c.req.raw.headers)) {
    logger.warn({ triggerId, provider: row.provider }, 'Automation webhook signature verification failed');
    return c.json({ error: 'unauthorized' }, 401);
  }

  if (!await isUserActive(c.env.DB, row.user_id)) {
    return c.json({ error: AUTH_ERROR_CODES.ACCOUNT_DISABLED }, 403);
  }

  if (!row.enabled) {
    return c.json({ ok: true, ignored: true, reason: AUTOMATION_WEBHOOK_STATUS.DISABLED });
  }

  const rateLimitKey = `auto_wh:${row.id}`;
  const allowed = await rateLimiter.checkAsync(
    rateLimitKey,
    AUTOMATION_WEBHOOK_RATE_LIMIT_MAX,
    AUTOMATION_WEBHOOK_RATE_LIMIT_WINDOW_MS,
  );
  if (!allowed) {
    return c.json({ error: 'rate_limited', retryAfter: 60 }, 429);
  }

  const eventHeader = row.provider === AUTOMATION_WEBHOOK_PROVIDERS.GITHUB
    ? (c.req.header(AUTOMATION_WEBHOOK_HEADERS.GITHUB_EVENT) ?? undefined)
    : (c.req.header(AUTOMATION_WEBHOOK_HEADERS.IMCODES_EVENT) ?? undefined);

  if (row.provider === AUTOMATION_WEBHOOK_PROVIDERS.GITHUB && eventHeader === 'ping') {
    return c.json({ ok: true, pong: true });
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return c.json({ error: 'invalid_json' }, 400);
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const rawDeliveryId = row.provider === AUTOMATION_WEBHOOK_PROVIDERS.GITHUB
    ? c.req.header(AUTOMATION_WEBHOOK_HEADERS.GITHUB_DELIVERY)
    : (c.req.header(AUTOMATION_WEBHOOK_HEADERS.IMCODES_DELIVERY)
      ?? c.req.header(AUTOMATION_WEBHOOK_HEADERS.GITHUB_DELIVERY));
  const deliveryId = rawDeliveryId && rawDeliveryId.trim()
    ? rawDeliveryId.trim().slice(0, AUTOMATION_WEBHOOK_MAX_DELIVERY_ID_CHARS)
    : undefined;

  const now = Date.now();
  if (deliveryId) {
    if (row.last_delivery_id === deliveryId || !claimRecentDelivery(row.id, deliveryId, now)) {
      return c.json({ ok: true, duplicate: true });
    }
  }

  const extracted = extractAutomationWebhookEvent(row.provider, eventHeader, payload);
  const filters = parseFiltersJson(row.filters_json);

  if (!matchesAutomationWebhookFilter(filters, extracted)) {
    await c.env.DB.execute(
      `UPDATE automation_webhooks
          SET last_status = $1,
              last_delivery_id = COALESCE($2, last_delivery_id),
              updated_at = $3
        WHERE id = $4`,
      [AUTOMATION_WEBHOOK_STATUS.FILTERED, deliveryId ?? null, now, row.id],
    );
    return c.json({ ok: true, ignored: true, reason: AUTOMATION_WEBHOOK_STATUS.FILTERED });
  }

  const text = formatAutomationWebhookPrompt({
    triggerId: row.id,
    triggerName: row.name,
    provider: row.provider,
    sessionName: row.session_name,
    promptTemplate: row.prompt_template,
    deliveryId,
    event: extracted,
  });

  const commandId = `auto_wh_${row.id}_${deliveryId ? sha256Hex(deliveryId).slice(0, 16) : randomHex(8)}`;
  const daemonPayload = JSON.stringify({
    type: 'session.send',
    session: row.session_name,
    sessionName: row.session_name,
    text,
    commandId,
  });

  let dispatched = false;
  try {
    dispatched = await WsBridge.dispatchInboundRouteCluster(row.server_id, daemonPayload);
  } catch (err) {
    logger.error({ triggerId: row.id, serverId: row.server_id, err }, 'Failed to dispatch automation webhook');
    dispatched = false;
  }

  const status = dispatched
    ? AUTOMATION_WEBHOOK_STATUS.DISPATCHED
    : AUTOMATION_WEBHOOK_STATUS.DAEMON_OFFLINE;

  await c.env.DB.execute(
    `UPDATE automation_webhooks
        SET trigger_count = trigger_count + 1,
            last_triggered_at = $1,
            last_status = $2,
            last_delivery_id = COALESCE($3, last_delivery_id),
            updated_at = $1
      WHERE id = $4`,
    [now, status, deliveryId ?? null, row.id],
  );

  return c.json({ ok: true, dispatched, status }, 202);
});
