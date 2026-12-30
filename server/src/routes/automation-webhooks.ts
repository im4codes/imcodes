/**
 * Inbound Automation Webhook Triggers.
 *
 * - Authenticated owner-scoped CRUD & secret rotation: `/api/automation-webhooks`
 * - Public signature-verified inbound endpoint: `POST /webhook/automation/:triggerId`
 */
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
import {
  AUTOMATION_WEBHOOK_AUDIT_ACTIONS,
  AUTOMATION_WEBHOOK_DELIVERY_TTL_MS,
  AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES,
  AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
  AUTOMATION_WEBHOOK_MAX_FILTER_ITEM_CHARS,
  AUTOMATION_WEBHOOK_MAX_FILTER_ITEMS,
  AUTOMATION_WEBHOOK_MAX_NAME_CHARS,
  AUTOMATION_WEBHOOK_MAX_TEMPLATE_CHARS,
  AUTOMATION_WEBHOOK_PROVIDER_VALUES,
  AUTOMATION_WEBHOOK_PROVIDERS,
  AUTOMATION_WEBHOOK_RATE_LIMIT_MAX,
  AUTOMATION_WEBHOOK_RATE_LIMIT_WINDOW_MS,
  AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN,
  AUTOMATION_WEBHOOK_STATUS,
  buildAutomationWebhookPath,
  buildBoundedAutomationWebhookDaemonPayload,
  extractAutomationWebhookEvent,
  getAutomationWebhookProviderSpec,
  listAutomationWebhookProviderCatalog,
  matchesAutomationWebhookFilter,
  normalizeAutomationWebhookFilters,
  type AutomationWebhookDto,
  type AutomationWebhookFilters,
  type AutomationWebhookProvider,
} from '../../../shared/automation-webhooks.js';
import {
  extractFeishuChallenge,
  extractInboundDeliveryId,
  extractInboundEventName,
  hasExplicitFeishuAuthHeader,
  unwrapFeishuEncryptedPayload,
  verifyFeishuChallengeToken,
  verifyInboundSignature,
} from './automation-webhook-verify.js';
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

const AUTOMATION_WEBHOOK_MAX_SESSION_NAME_CHARS = 128;
const AUTOMATION_WEBHOOK_MAX_CUSTOM_SECRET_CHARS = 512;

const customSecretSchema = z.string().trim().min(1).max(AUTOMATION_WEBHOOK_MAX_CUSTOM_SECRET_CHARS);

const DEFAULT_GENERATED_SECRET_BYTES = 32;

function generateProviderSecret(provider: AutomationWebhookProvider): string {
  const bytes = getAutomationWebhookProviderSpec(provider).generatedSecretBytes ?? DEFAULT_GENERATED_SECRET_BYTES;
  return randomHex(bytes);
}

function validateCustomSecretForProvider(
  provider: AutomationWebhookProvider,
  secret: string,
): { ok: true } | { ok: false; error: string; maxSecretChars?: number } {
  const spec = getAutomationWebhookProviderSpec(provider);
  if (!spec.supportsCustomSecret) {
    return { ok: false, error: 'custom_secret_not_supported' };
  }
  if (spec.maxSecretChars !== undefined && secret.length > spec.maxSecretChars) {
    return { ok: false, error: 'secret_too_long', maxSecretChars: spec.maxSecretChars };
  }
  return { ok: true };
}

const createWebhookSchema = z.object({
  serverId: z.string().trim().min(1).max(128),
  sessionName: z.string().trim().max(AUTOMATION_WEBHOOK_MAX_SESSION_NAME_CHARS).regex(AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN),
  name: z.string().trim().min(1).max(AUTOMATION_WEBHOOK_MAX_NAME_CHARS),
  provider: z.enum(AUTOMATION_WEBHOOK_PROVIDER_VALUES),
  filters: filtersSchema.optional(),
  promptTemplate: z.string().max(AUTOMATION_WEBHOOK_MAX_TEMPLATE_CHARS).optional(),
  enabled: z.boolean().optional(),
  secret: customSecretSchema.optional(),
}).strict();

const updateWebhookSchema = z.object({
  sessionName: z.string().trim().max(AUTOMATION_WEBHOOK_MAX_SESSION_NAME_CHARS).regex(AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN).optional(),
  name: z.string().trim().min(1).max(AUTOMATION_WEBHOOK_MAX_NAME_CHARS).optional(),
  filters: filtersSchema.optional(),
  promptTemplate: z.string().max(AUTOMATION_WEBHOOK_MAX_TEMPLATE_CHARS).optional(),
  enabled: z.boolean().optional(),
  secret: customSecretSchema.optional(),
}).strict();

const rotateSecretSchema = z.object({
  secret: customSecretSchema.optional(),
}).strict();

const RAW_EXECUTOR_AGENT_TYPES = new Set(['shell', 'script']);

async function isUnsupportedRawExecutorTarget(
  db: Env['DB'],
  serverId: string,
  sessionName: string,
): Promise<boolean> {
  if (sessionName.startsWith('deck_sub_')) {
    const subId = sessionName.slice('deck_sub_'.length);
    const subRow = await db.queryOne<{ type: string }>(
      'SELECT type FROM sub_sessions WHERE server_id = $1 AND id = $2',
      [serverId, subId],
    );
    if (subRow && RAW_EXECUTOR_AGENT_TYPES.has(subRow.type)) return true;
  }
  const row = await db.queryOne<{ agent_type: string }>(
    'SELECT agent_type FROM sessions WHERE server_id = $1 AND name = $2',
    [serverId, sessionName],
  );
  return Boolean(row && RAW_EXECUTOR_AGENT_TYPES.has(row.agent_type));
}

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

// ── Atomic shared-DB delivery deduplication claim ─────────────────────────────
async function claimDeliveryAtomically(
  db: Env['DB'],
  triggerId: string,
  deliveryId: string,
  now: number,
): Promise<boolean> {
  const expiresAt = now + AUTOMATION_WEBHOOK_DELIVERY_TTL_MS;
  const claimed = await db.queryOne<{ delivery_id: string }>(
    `INSERT INTO automation_webhook_deliveries (trigger_id, delivery_id, expires_at, created_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (trigger_id, delivery_id) DO UPDATE
       SET expires_at = EXCLUDED.expires_at,
           created_at = EXCLUDED.created_at
     WHERE automation_webhook_deliveries.expires_at <= $4
     RETURNING delivery_id`,
    [triggerId, deliveryId, expiresAt, now],
  );
  if (claimed) {
    // Best-effort cleanup of expired claims for this trigger (non-blocking).
    void db.execute(
      'DELETE FROM automation_webhook_deliveries WHERE trigger_id = $1 AND expires_at <= $2',
      [triggerId, now],
    ).catch(() => {});
  }
  return claimed !== null;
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

// ── Authenticated Management API (`/api/automation-webhooks`) ─────────────────
export const automationWebhookApiRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string };
}>();

automationWebhookApiRoutes.use('*', requireAuth());

automationWebhookApiRoutes.get('/providers', (c) => {
  return c.json({ providers: listAutomationWebhookProviderCatalog() });
});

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

  const { serverId, sessionName, name, provider, promptTemplate, enabled, secret: suppliedSecret } = parsed.data;
  if (suppliedSecret !== undefined) {
    const secretCheck = validateCustomSecretForProvider(provider, suppliedSecret);
    if (!secretCheck.ok) {
      return c.json(
        secretCheck.maxSecretChars !== undefined
          ? { error: secretCheck.error, maxSecretChars: secretCheck.maxSecretChars }
          : { error: secretCheck.error },
        400,
      );
    }
  }
  const filters = normalizeAutomationWebhookFilters(parsed.data.filters ?? {});

  // Owner check: prevent binding triggers to another user's server.
  const serverRow = await c.env.DB.queryOne<{ id: string }>(
    'SELECT id FROM servers WHERE id = $1 AND user_id = $2',
    [serverId, userId],
  );
  if (!serverRow) {
    return c.json({ error: 'server_not_found' }, 404);
  }
  if (await isUnsupportedRawExecutorTarget(c.env.DB, serverId, sessionName)) {
    return c.json({ error: 'unsupported_target_session' }, 400);
  }

  const id = `awh_${randomHex(16)}`;
  const secret = suppliedSecret ?? generateProviderSecret(provider);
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

  // Atomic owner-scoped partial UPDATE: only provided fields are written,
  // avoiding lost-update races across concurrent PATCH requests.
  const setClauses: string[] = [];
  const params: unknown[] = [];
  const pushParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  let owned: { server_id: string; provider: AutomationWebhookProvider } | null = null;
  if (parsed.data.sessionName !== undefined || parsed.data.secret !== undefined) {
    owned = await c.env.DB.queryOne<{ server_id: string; provider: AutomationWebhookProvider }>(
      'SELECT server_id, provider FROM automation_webhooks WHERE id = $1 AND user_id = $2',
      [triggerId, userId],
    );
    if (!owned) {
      return c.json({ error: 'webhook_not_found' }, 404);
    }
  }

  if (parsed.data.sessionName !== undefined) {
    if (await isUnsupportedRawExecutorTarget(c.env.DB, owned!.server_id, parsed.data.sessionName)) {
      return c.json({ error: 'unsupported_target_session' }, 400);
    }
    setClauses.push(`session_name = ${pushParam(parsed.data.sessionName)}`);
  }
  if (parsed.data.secret !== undefined) {
    const encryptionKey = c.env.BOT_ENCRYPTION_KEY;
    if (!encryptionKey || !encryptionKey.trim()) {
      return c.json({ error: 'server_misconfigured' }, 500);
    }
    const secretCheck = validateCustomSecretForProvider(owned!.provider, parsed.data.secret);
    if (!secretCheck.ok) {
      return c.json(
        secretCheck.maxSecretChars !== undefined
          ? { error: secretCheck.error, maxSecretChars: secretCheck.maxSecretChars }
          : { error: secretCheck.error },
        400,
      );
    }
    const encrypted = encryptSecret(
      parsed.data.secret,
      encryptionKey,
      automationWebhookSecretAad(userId, triggerId),
    );
    setClauses.push(`secret_encrypted = ${pushParam(encrypted)}`);
  }
  if (parsed.data.name !== undefined) {
    setClauses.push(`name = ${pushParam(parsed.data.name)}`);
  }
  if (parsed.data.filters !== undefined) {
    setClauses.push(`filters_json = ${pushParam(JSON.stringify(normalizeAutomationWebhookFilters(parsed.data.filters)))}`);
  }
  if (parsed.data.promptTemplate !== undefined) {
    setClauses.push(`prompt_template = ${pushParam(parsed.data.promptTemplate)}`);
  }
  if (parsed.data.enabled !== undefined) {
    setClauses.push(`enabled = ${pushParam(parsed.data.enabled)}`);
  }
  const now = Date.now();
  setClauses.push(`updated_at = ${pushParam(now)}`);

  const idPlaceholder = pushParam(triggerId);
  const userPlaceholder = pushParam(userId);

  const updated = await c.env.DB.queryOne<AutomationWebhookRow>(
    `UPDATE automation_webhooks
        SET ${setClauses.join(', ')}
      WHERE id = ${idPlaceholder} AND user_id = ${userPlaceholder}
      RETURNING id, user_id, server_id, session_name, name, provider,
                '' AS secret_encrypted, filters_json, prompt_template, enabled,
                trigger_count, last_triggered_at, last_status, last_delivery_id,
                created_at, updated_at`,
    params,
  );
  if (!updated) {
    return c.json({ error: 'webhook_not_found' }, 404);
  }

  await logAudit(
    {
      userId,
      serverId: updated.server_id,
      action: AUTOMATION_WEBHOOK_AUDIT_ACTIONS.UPDATE,
      details: {
        triggerId,
        updatedFields: Object.keys(parsed.data),
        sessionName: updated.session_name,
        enabled: Boolean(updated.enabled),
      },
    },
    c.env.DB,
  );

  return c.json({ trigger: toDto(updated) });
});

automationWebhookApiRoutes.post('/:id/rotate-secret', async (c) => {
  const userId = c.get('userId');
  const triggerId = c.req.param('id');
  const encryptionKey = c.env.BOT_ENCRYPTION_KEY;
  if (!encryptionKey || !encryptionKey.trim()) {
    return c.json({ error: 'server_misconfigured' }, 500);
  }

  const existing = await c.env.DB.queryOne<{ id: string; server_id: string; provider: AutomationWebhookProvider }>(
    'SELECT id, server_id, provider FROM automation_webhooks WHERE id = $1 AND user_id = $2',
    [triggerId, userId],
  );
  if (!existing) {
    return c.json({ error: 'webhook_not_found' }, 404);
  }

  let suppliedSecret: string | undefined;
  const rawBodyText = await c.req.text();
  if (rawBodyText.trim().length > 0) {
    let body: unknown;
    try {
      body = JSON.parse(rawBodyText);
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const parsed = rotateSecretSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_payload', details: parsed.error.flatten() }, 400);
    }
    if (parsed.data.secret !== undefined) {
      const secretCheck = validateCustomSecretForProvider(existing.provider, parsed.data.secret);
      if (!secretCheck.ok) {
        return c.json(
          secretCheck.maxSecretChars !== undefined
            ? { error: secretCheck.error, maxSecretChars: secretCheck.maxSecretChars }
            : { error: secretCheck.error },
          400,
        );
      }
    }
    suppliedSecret = parsed.data.secret;
  }

  const newSecret = suppliedSecret ?? generateProviderSecret(existing.provider);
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
  const isSignatureValid = verifyInboundSignature(row.provider, rawBody, secret, c.req.raw.headers);
  let verifiedChallenge: string | null = null;
  if (!isSignatureValid) {
    if (
      row.provider === AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE
      && !hasExplicitFeishuAuthHeader(c.req.raw.headers)
    ) {
      verifiedChallenge = verifyFeishuChallengeToken(rawBody, secret);
    }
    if (!verifiedChallenge) {
      logger.warn({ triggerId, provider: row.provider }, 'Automation webhook signature verification failed');
      return c.json({ error: 'unauthorized' }, 401);
    }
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

  if (verifiedChallenge !== null) {
    return c.json({ challenge: verifiedChallenge });
  }

  const eventHeader = extractInboundEventName(row.provider, c.req.raw.headers);

  if (row.provider === AUTOMATION_WEBHOOK_PROVIDERS.GITHUB && eventHeader === AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.PING) {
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

  if (row.provider === AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE) {
    const unwrapped = unwrapFeishuEncryptedPayload(payload, secret);
    if (!unwrapped.ok) {
      logger.warn({ triggerId, provider: row.provider }, 'Failed to unwrap encrypted Feishu webhook payload');
      return c.json({ error: 'invalid_encrypted_payload' }, 400);
    }
    payload = unwrapped.payload;
    const challenge = extractFeishuChallenge(payload);
    if (challenge !== null) {
      return c.json({ challenge });
    }
  }

  const deliveryId = extractInboundDeliveryId(row.provider, c.req.raw.headers, payload, rawBody, eventHeader);

  const now = Date.now();
  if (deliveryId) {
    // Keep persisted last_delivery_id deduplicating even after the short-term
    // delivery row expires, while the atomic claim table handles concurrent pods.
    if (row.last_delivery_id === deliveryId) {
      return c.json({ ok: true, duplicate: true });
    }
    const claimed = await claimDeliveryAtomically(c.env.DB, row.id, deliveryId, now);
    if (!claimed) {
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

  if (await isUnsupportedRawExecutorTarget(c.env.DB, row.server_id, row.session_name)) {
    return c.json({ error: 'unsupported_target_session' }, 400);
  }

  const commandId = `auto_wh_${row.id}_${deliveryId ? sha256Hex(deliveryId).slice(0, 16) : randomHex(8)}`;
  const { payload: daemonPayload } = buildBoundedAutomationWebhookDaemonPayload({
    serverId: row.server_id,
    sessionName: row.session_name,
    commandId,
    prompt: {
      triggerId: row.id,
      triggerName: row.name,
      provider: row.provider,
      sessionName: row.session_name,
      promptTemplate: row.prompt_template,
      deliveryId,
      event: extracted,
      knownSecrets: [secret],
    },
  });

  let dispatched = false;
  try {
    dispatched = await WsBridge.dispatchInboundRouteClusterWithAck(row.server_id, daemonPayload);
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
