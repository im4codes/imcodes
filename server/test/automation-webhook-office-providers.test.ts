/**
 * Tests for Office/Dev Automation Webhook Providers:
 * - GitLab (`X-Gitlab-Token`, `X-Gitlab-Event`, `X-Gitlab-Event-UUID`)
 * - Gitee (`X-Gitee-Token` plain token & Base64 HMAC + 5-min replay window)
 * - Jira (`X-Hub-Signature` sha256= HMAC / Bearer, `X-Atlassian-Webhook-Identifier`)
 * - Sentry (`Sentry-Hook-Signature` raw hex HMAC, `Sentry-Hook-Resource`, `Request-ID`)
 * - Feishu Bitable/Approval (`X-Lark-Request-Signature` SHA-256 + 5-min replay window,
 *   safe `url_verification` challenge handshake, Bitable/Approval event extraction)
 * - `GET /api/automation-webhooks/providers` catalog metadata
 * - Migration lint for `175_automation_webhook_office_providers.sql`
 */
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { lintMigrationSql } from '../src/db/migration-lint.js';
import {
  AUTOMATION_WEBHOOK_API_PATH,
  AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES,
  AUTOMATION_WEBHOOK_GITEE_EVENT_NAMES,
  AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES,
  AUTOMATION_WEBHOOK_HEADERS,
  AUTOMATION_WEBHOOK_JIRA_EVENT_NAMES,
  AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS,
  AUTOMATION_WEBHOOK_PROVIDER_VALUES,
  AUTOMATION_WEBHOOK_PROVIDERS,
  AUTOMATION_WEBHOOK_SENTRY_RESOURCES,
  AUTOMATION_WEBHOOK_STATUS,
  AUTOMATION_WEBHOOK_TRIGGER_TAG,
  extractAutomationWebhookEvent,
  formatAutomationWebhookPrompt,
  matchesAutomationWebhookFilter,
  type AutomationWebhookProvider,
} from '../../shared/automation-webhooks.js';

// ── Mocks ────────────────────────────────────────────────────────────────────

let mockAuthUserId = 'user-1';
const mockIsUserActive = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
const mockRateCheck = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
const mockLogAudit = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
const mockDispatchClusterWithAck = vi.fn<(serverId: string, payload: string) => Promise<boolean>>().mockResolvedValue(true);

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
    c.set('userId', mockAuthUserId);
    c.set('role', 'member');
    await next();
  },
}));

vi.mock('../src/security/user-status.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/security/user-status.js')>();
  return {
    ...actual,
    isUserActive: (...args: unknown[]) => mockIsUserActive(...args as []),
  };
});

vi.mock('../src/security/lockout.js', () => ({
  rateLimiter: {
    checkAsync: (...args: unknown[]) => mockRateCheck(...args as []),
  },
}));

vi.mock('../src/security/audit.js', () => ({
  logAudit: (...args: unknown[]) => mockLogAudit(...args as []),
}));

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    dispatchInboundRouteClusterWithAck: (serverId: string, payload: string) =>
      mockDispatchClusterWithAck(serverId, payload),
  },
}));

const { automationWebhookApiRoutes } = await import('../src/routes/automation-webhooks.js');
const { webhookRoutes } = await import('../src/routes/webhook.js');

const TEST_ENC_KEY = 'test-bot-encryption-key-32bytes-minimum!!';

interface StoredRow {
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
  last_triggered_at: number | null;
  last_status: string | null;
  last_delivery_id: string | null;
  created_at: number;
  updated_at: number;
}

interface DeliveryRow {
  trigger_id: string;
  delivery_id: string;
  expires_at: number;
  created_at: number;
}

function createFakeDb() {
  const rows = new Map<string, StoredRow>();
  const deliveries = new Map<string, DeliveryRow>();
  const db = {
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM servers WHERE id = $1 AND user_id = $2')) {
        return params[0] === 'srv-1' && params[1] === 'user-1' ? { id: 'srv-1' } : null;
      }
      if (sql.includes('FROM sessions WHERE server_id = $1 AND name = $2')) return null;
      if (sql.includes('FROM sub_sessions WHERE server_id = $1 AND id = $2')) return null;
      if (sql.includes('INSERT INTO automation_webhook_deliveries')) {
        const [trigger_id, delivery_id, expires_at, now] = params;
        const key = `${String(trigger_id)}:${String(delivery_id)}`;
        const existing = deliveries.get(key);
        if (existing && existing.expires_at > Number(now)) return null;
        deliveries.set(key, {
          trigger_id: String(trigger_id),
          delivery_id: String(delivery_id),
          expires_at: Number(expires_at),
          created_at: Number(now),
        });
        return { delivery_id: String(delivery_id) };
      }
      if (sql.includes('UPDATE automation_webhooks') && sql.includes('RETURNING')) {
        const whereMatch = /WHERE id = \$(\d+) AND user_id = \$(\d+)/.exec(sql);
        if (!whereMatch) return null;
        const id = String(params[Number(whereMatch[1]) - 1]);
        const userId = String(params[Number(whereMatch[2]) - 1]);
        const row = rows.get(id);
        if (!row || row.user_id !== userId) return null;
        const setSection = /SET ([\s\S]*?) WHERE/i.exec(sql)?.[1] ?? '';
        for (const m of setSection.matchAll(/([a-z_]+)\s*=\s*\$(\d+)/g)) {
          (row as unknown as Record<string, unknown>)[m[1]!] = params[Number(m[2]) - 1];
        }
        return { ...row, secret_encrypted: '' };
      }
      if (sql.includes('FROM automation_webhooks') && sql.includes('WHERE id = $1 AND user_id = $2')) {
        const row = rows.get(String(params[0]));
        if (!row || row.user_id !== params[1]) return null;
        return { ...row, secret_encrypted: '' };
      }
      if (sql.includes('FROM automation_webhooks') && sql.includes('WHERE id = $1')) {
        const row = rows.get(String(params[0]));
        return row ? { ...row } : null;
      }
      return null;
    }),
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM automation_webhooks') && sql.includes('WHERE user_id = $1')) {
        return Array.from(rows.values())
          .filter((r) => r.user_id === params[0])
          .map((r) => ({ ...r, secret_encrypted: '' }));
      }
      return [];
    }),
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('INSERT INTO automation_webhooks')) {
        const [
          id, user_id, server_id, session_name, name, provider,
          secret_encrypted, filters_json, prompt_template, enabled, created_at,
        ] = params;
        rows.set(String(id), {
          id: String(id),
          user_id: String(user_id),
          server_id: String(server_id),
          session_name: String(session_name),
          name: String(name),
          provider: provider as AutomationWebhookProvider,
          secret_encrypted: String(secret_encrypted),
          filters_json: String(filters_json),
          prompt_template: String(prompt_template),
          enabled: Boolean(enabled),
          trigger_count: 0,
          last_triggered_at: null,
          last_status: null,
          last_delivery_id: null,
          created_at: Number(created_at),
          updated_at: Number(created_at),
        });
        return { changes: 1 };
      }
      if (sql.startsWith('DELETE FROM automation_webhook_deliveries')) {
        return { changes: 0 };
      }
      if (sql.includes('SET secret_encrypted = $1')) {
        const [secret_encrypted, updated_at, id, user_id] = params;
        const row = rows.get(String(id));
        if (!row || row.user_id !== user_id) return { changes: 0 };
        row.secret_encrypted = String(secret_encrypted);
        row.updated_at = Number(updated_at);
        return { changes: 1 };
      }
      if (sql.includes('SET last_status = $1')) {
        const [last_status, deliveryId, updated_at, id] = params;
        const row = rows.get(String(id));
        if (!row) return { changes: 0 };
        row.last_status = String(last_status);
        if (deliveryId !== null && deliveryId !== undefined) row.last_delivery_id = String(deliveryId);
        row.updated_at = Number(updated_at);
        return { changes: 1 };
      }
      if (sql.includes('SET trigger_count = trigger_count + 1')) {
        const [now, status, deliveryId, id] = params;
        const row = rows.get(String(id));
        if (!row) return { changes: 0 };
        row.trigger_count += 1;
        row.last_triggered_at = Number(now);
        row.last_status = String(status);
        if (deliveryId !== null && deliveryId !== undefined) row.last_delivery_id = String(deliveryId);
        row.updated_at = Number(now);
        return { changes: 1 };
      }
      return { changes: 0 };
    }),
  } as unknown as Database;
  return { db, rows, deliveries };
}

function buildApp(env: Env) {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
  app.route(AUTOMATION_WEBHOOK_API_PATH, automationWebhookApiRoutes);
  app.route('/webhook', webhookRoutes);
  return {
    request: (path: string, init?: RequestInit) => app.request(path, init, env),
  };
}

async function createTrigger(
  app: ReturnType<typeof buildApp>,
  provider: AutomationWebhookProvider,
  filters: Record<string, unknown> = {},
) {
  const res = await app.request(AUTOMATION_WEBHOOK_API_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      serverId: 'srv-1',
      sessionName: 'deck_office_brain',
      name: `${provider} trigger`,
      provider,
      filters,
      promptTemplate: `Handle ${provider} event.`,
    }),
  });
  expect(res.status).toBe(201);
  return await res.json() as { trigger: { id: string }; secret: string; webhookPath: string };
}

function signHmacSha256Hex(rawBody: string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

function signGiteeHmac(timestamp: string, secret: string): string {
  return createHmac('sha256', secret).update(`${timestamp}\n${secret}`, 'utf8').digest('base64');
}

function signLarkSha256(secret: string, timestamp: string, nonce: string, rawBody: string): string {
  return createHash('sha256')
    .update(secret, 'utf8')
    .update(timestamp, 'utf8')
    .update(nonce, 'utf8')
    .update(rawBody, 'utf8')
    .digest('hex');
}

function signOfficialLarkSha256(timestamp: string, nonce: string, encryptKey: string, rawBody: string): string {
  return createHash('sha256')
    .update(timestamp, 'utf8')
    .update(nonce, 'utf8')
    .update(encryptKey, 'utf8')
    .update(rawBody, 'utf8')
    .digest('hex');
}

function encryptFeishuBody(payload: Record<string, unknown>, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]);
  return JSON.stringify({ encrypt: Buffer.concat([iv, encrypted]).toString('base64') });
}

function dispatchedText(callIndex = 0): string {
  const rawWire = mockDispatchClusterWithAck.mock.calls[callIndex]![1];
  const parsed = JSON.parse(rawWire) as { text: string };
  return parsed.text;
}

describe('migration 175 lint & provider catalog API', () => {
  beforeEach(() => {
    mockAuthUserId = 'user-1';
    mockIsUserActive.mockResolvedValue(true);
    mockRateCheck.mockResolvedValue(true);
    mockDispatchClusterWithAck.mockClear();
    mockDispatchClusterWithAck.mockResolvedValue(true);
  });

  it('passes server migration lint for 175_automation_webhook_office_providers.sql', async () => {
    const path = resolve(import.meta.dirname, '../src/db/migrations/175_automation_webhook_office_providers.sql');
    const sql = await readFile(path, 'utf8');
    const result = lintMigrationSql('175_automation_webhook_office_providers.sql', sql);
    expect(result.violations).toEqual([]);
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS automation_webhooks_provider_check');
    expect(sql).toContain('automation_webhooks_provider_format_check');
    expect(sql).not.toContain('174_');
  });

  it('returns full provider catalog metadata from GET /api/automation-webhooks/providers', async () => {
    const { db } = createFakeDb();
    const app = buildApp({ DB: db, BOT_ENCRYPTION_KEY: TEST_ENC_KEY } as unknown as Env);

    const res = await app.request(`${AUTOMATION_WEBHOOK_API_PATH}/providers`);
    expect(res.status).toBe(200);
    const json = await res.json() as { providers: Array<Record<string, unknown>> };
    const ids = json.providers.map((p) => p.id);
    expect(ids).toEqual([...AUTOMATION_WEBHOOK_PROVIDER_VALUES]);
    for (const p of json.providers) {
      expect(typeof p.labelKey).toBe('string');
      expect(typeof p.category).toBe('string');
      expect(typeof p.authMode).toBe('string');
      expect(Array.isArray(p.defaultEvents)).toBe(true);
      expect(typeof p.signatureHeader).toBe('string');
      expect(p.extractEvent).toBeUndefined();
    }

    const feishu = json.providers.find((p) => p.id === AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE);
    expect(feishu?.supportsChallenge).toBe(true);
    expect(feishu?.supportsReplayProtection).toBe(true);
    expect(feishu?.supportsCustomSecret).toBe(true);
    expect(feishu?.generatedSecretBytes).toBe(16);
    expect(feishu?.maxSecretChars).toBe(32);
    const gitee = json.providers.find((p) => p.id === AUTOMATION_WEBHOOK_PROVIDERS.GITEE);
    expect(gitee?.supportsReplayProtection).toBe(true);
    const sentry = json.providers.find((p) => p.id === AUTOMATION_WEBHOOK_PROVIDERS.SENTRY);
    expect(sentry?.supportsCustomSecret).toBe(true);
    const github = json.providers.find((p) => p.id === AUTOMATION_WEBHOOK_PROVIDERS.GITHUB);
    expect(github?.supportsCustomSecret).toBeFalsy();
  });

  it('enforces Feishu 1-32 char Encrypt Key length across create, rotate, and custom secret config', async () => {
    const { db, rows } = createFakeDb();
    const app = buildApp({ DB: db, BOT_ENCRYPTION_KEY: TEST_ENC_KEY } as unknown as Env);
    mockLogAudit.mockClear();

    // Auto-generated secret on create must fit Feishu's 1-32 char limit.
    const created = await createTrigger(app, AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE);
    expect(created.secret.length).toBeGreaterThanOrEqual(1);
    expect(created.secret.length).toBeLessThanOrEqual(32);
    expect(created.secret).toMatch(/^[0-9a-f]{32}$/);

    // Auto-generated secret on rotate must also fit Feishu's 1-32 char limit.
    const rotRes = await app.request(`${AUTOMATION_WEBHOOK_API_PATH}/${created.trigger.id}/rotate-secret`, {
      method: 'POST',
    });
    expect(rotRes.status).toBe(200);
    const rotated = await rotRes.json() as { secret: string };
    expect(rotated.secret.length).toBeGreaterThanOrEqual(1);
    expect(rotated.secret.length).toBeLessThanOrEqual(32);
    expect(rotated.secret).not.toBe(created.secret);

    // Non-Feishu providers still generate 64-hex secrets unchanged.
    const ghCreated = await createTrigger(app, AUTOMATION_WEBHOOK_PROVIDERS.GITHUB);
    expect(ghCreated.secret).toMatch(/^[0-9a-f]{64}$/);

    // Supplying a >32 char custom secret for Feishu MUST be rejected on POST, PATCH, and rotate-secret.
    const tooLong = 'f'.repeat(33);
    expect((await app.request(AUTOMATION_WEBHOOK_API_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        sessionName: 'deck_office_brain',
        name: 'Feishu too long',
        provider: AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE,
        secret: tooLong,
      }),
    })).status).toBe(400);
    expect((await app.request(`${AUTOMATION_WEBHOOK_API_PATH}/${created.trigger.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: tooLong }),
    })).status).toBe(400);
    expect((await app.request(`${AUTOMATION_WEBHOOK_API_PATH}/${created.trigger.id}/rotate-secret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: tooLong }),
    })).status).toBe(400);

    // Configuring an existing Feishu Encrypt Key (1-32 chars) via PATCH works end-to-end with
    // separate Verification Token inside encrypted url_verification, approval event, and dedup.
    const feishuEncryptKey = 'FeishuEncKey_2026_123456';
    expect(feishuEncryptKey.length).toBeLessThanOrEqual(32);
    const patchRes = await app.request(`${AUTOMATION_WEBHOOK_API_PATH}/${created.trigger.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: feishuEncryptKey }),
    });
    expect(patchRes.status).toBe(200);
    expect(await patchRes.text()).not.toContain(feishuEncryptKey);
    expect(rows.get(created.trigger.id)?.secret_encrypted).not.toContain(feishuEncryptKey);
    expect(JSON.stringify(mockLogAudit.mock.calls)).not.toContain(feishuEncryptKey);

    const ts = String(Math.floor(Date.now() / 1000));
    // Distinct Verification Token inside encrypted handshake still succeeds when X-Lark-Signature matches Encrypt Key.
    const encHandshake = encryptFeishuBody(
      { type: 'url_verification', challenge: 'enc-key-ch-1', token: 'separate_verification_token' },
      feishuEncryptKey,
    );
    const chRes = await app.request(created.webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: ts,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'ek-n1',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE]: signOfficialLarkSha256(ts, 'ek-n1', feishuEncryptKey, encHandshake),
      },
      body: encHandshake,
    });
    expect(chRes.status).toBe(200);
    expect(await chRes.json()).toEqual({ challenge: 'enc-key-ch-1' });

    // Old rotated secret must fail (401) and must not downgrade to inner token.
    expect((await app.request(created.webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: ts,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'ek-n2',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE]: signOfficialLarkSha256(ts, 'ek-n2', rotated.secret, encHandshake),
      },
      body: encHandshake,
    })).status).toBe(401);

    // Official encrypted approval event with the configured Encrypt Key dispatches once and deduplicates retries.
    const encApproval = encryptFeishuBody({
      uuid: 'ek-uuid-1',
      type: 'event_callback',
      event: {
        type: AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.APPROVAL_INSTANCE,
        instance_code: 'inst_ek_1',
        status: 'APPROVED',
        user_id: 'u_1',
      },
    }, feishuEncryptKey);
    expect((await app.request(created.webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: ts,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'ek-n3',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE]: signOfficialLarkSha256(ts, 'ek-n3', feishuEncryptKey, encApproval),
      },
      body: encApproval,
    })).status).toBe(202);
    const dupRes = await app.request(created.webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: ts,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'ek-n4',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE]: signOfficialLarkSha256(ts, 'ek-n4', feishuEncryptKey, encApproval),
      },
      body: encApproval,
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({ ok: true, duplicate: true });
    expect(mockDispatchClusterWithAck).toHaveBeenCalledTimes(1);
  });

  it('supports configuring and updating Sentry external Client Secret while isolating other providers', async () => {
    const { db, rows } = createFakeDb();
    const app = buildApp({ DB: db, BOT_ENCRYPTION_KEY: TEST_ENC_KEY } as unknown as Env);
    mockLogAudit.mockClear();

    // Create Sentry trigger first to obtain URL, then configure external Client Secret via PATCH.
    const { trigger, secret: generatedSecret, webhookPath } = await createTrigger(app, AUTOMATION_WEBHOOK_PROVIDERS.SENTRY);
    const externalSecret = 'sentry_client_secret_external_99887766';
    const patchRes = await app.request(`${AUTOMATION_WEBHOOK_API_PATH}/${trigger.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: externalSecret }),
    });
    expect(patchRes.status).toBe(200);
    const patchText = await patchRes.text();
    expect(patchText).not.toContain(externalSecret);
    expect(patchText).not.toContain('secret_encrypted');
    expect(rows.get(trigger.id)?.secret_encrypted).not.toContain(externalSecret);

    const listText = await (await app.request(AUTOMATION_WEBHOOK_API_PATH)).text();
    expect(listText).not.toContain(externalSecret);
    expect(listText).not.toContain('secret_encrypted');
    expect(JSON.stringify(mockLogAudit.mock.calls)).not.toContain(externalSecret);

    const sentryBody = '{"action":"created","data":{"error":{"project":1,"level":"error","title":"Boom","web_url":"https://sentry.io/e/1"}}}';
    // Old creation secret must now be rejected.
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_SIGNATURE]: signHmacSha256Hex(sentryBody, generatedSecret),
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_RESOURCE]: 'error',
      },
      body: sentryBody,
    })).status).toBe(401);

    // External Sentry Client Secret must verify cleanly.
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_SIGNATURE]: signHmacSha256Hex(sentryBody, externalSecret),
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_RESOURCE]: 'error',
      },
      body: sentryBody,
    })).status).toBe(202);

    // Cross-tenant PATCH of Sentry secret returns 404.
    mockAuthUserId = 'user-2';
    expect((await app.request(`${AUTOMATION_WEBHOOK_API_PATH}/${trigger.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'attacker-secret-value' }),
    })).status).toBe(404);
    mockAuthUserId = 'user-1';

    // Replace Sentry secret via rotate-secret endpoint with explicit secret.
    const rotatedExtSecret = 'sentry_rotated_ext_secret_55443322';
    const rotRes = await app.request(`${AUTOMATION_WEBHOOK_API_PATH}/${trigger.id}/rotate-secret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: rotatedExtSecret }),
    });
    expect(rotRes.status).toBe(200);
    expect(JSON.stringify(mockLogAudit.mock.calls)).not.toContain(rotatedExtSecret);
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_SIGNATURE]: signHmacSha256Hex(sentryBody, rotatedExtSecret),
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_RESOURCE]: 'error',
      },
      body: sentryBody,
    })).status).toBe(202);

    // Creating Sentry trigger directly with external secret also works.
    const directSecret = 'sentry_direct_create_secret_11223344';
    const directCreate = await app.request(AUTOMATION_WEBHOOK_API_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        sessionName: 'deck_office_brain',
        name: 'Sentry direct',
        provider: AUTOMATION_WEBHOOK_PROVIDERS.SENTRY,
        secret: directSecret,
      }),
    });
    expect(directCreate.status).toBe(201);
    const directJson = await directCreate.json() as { webhookPath: string };
    expect((await app.request(directJson.webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_SIGNATURE]: signHmacSha256Hex(sentryBody, directSecret),
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_RESOURCE]: 'error',
      },
      body: sentryBody,
    })).status).toBe(202);

    // Non-Sentry providers reject custom secrets across POST, PATCH, and rotate-secret.
    const gh = await createTrigger(app, AUTOMATION_WEBHOOK_PROVIDERS.GITHUB);
    expect((await app.request(AUTOMATION_WEBHOOK_API_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        sessionName: 'deck_office_brain',
        name: 'GH custom',
        provider: AUTOMATION_WEBHOOK_PROVIDERS.GITHUB,
        secret: 'should-be-rejected',
      }),
    })).status).toBe(400);
    expect((await app.request(`${AUTOMATION_WEBHOOK_API_PATH}/${gh.trigger.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'should-be-rejected' }),
    })).status).toBe(400);
    expect((await app.request(`${AUTOMATION_WEBHOOK_API_PATH}/${gh.trigger.id}/rotate-secret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'should-be-rejected' }),
    })).status).toBe(400);
  });
});

describe('office/dev provider event extraction', () => {
  it('extracts all GitLab event types accurately', () => {
    const pipeline = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.GITLAB,
      AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES.PIPELINE,
      {
        object_kind: 'pipeline',
        object_attributes: { id: 88, ref: 'refs/heads/main', sha: 'aaa111', status: 'failed', source: 'push' },
        project: { path_with_namespace: 'team/service', web_url: 'https://gitlab.example.com/team/service' },
        user: { username: 'alice' },
        commit: { message: 'fix: retry\ndetails' },
      },
    );
    expect(pipeline).toMatchObject({
      event: 'Pipeline Hook',
      repository: 'team/service',
      branch: 'main',
      commitSha: 'aaa111',
      conclusion: 'failed',
      issueOrPrNumber: 88,
      author: 'alice',
      runUrl: 'https://gitlab.example.com/team/service/-/pipelines/88',
    });

    const mr = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.GITLAB,
      AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES.MERGE_REQUEST,
      {
        object_kind: 'merge_request',
        object_attributes: {
          iid: 12,
          action: 'open',
          state: 'opened',
          target_branch: 'release/2.0',
          title: 'Add webhook support',
          description: 'MR desc',
          url: 'https://gitlab.example.com/team/service/-/merge_requests/12',
          last_commit: { id: 'bbb222' },
        },
        project: { path_with_namespace: 'team/service' },
        user: { username: 'bob' },
        labels: [{ title: 'backend' }, { title: 'urgent' }],
      },
    );
    expect(mr).toMatchObject({
      action: 'open',
      conclusion: 'opened',
      branch: 'release/2.0',
      issueOrPrNumber: 12,
      labels: ['backend', 'urgent'],
      author: 'bob',
    });

    const issue = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.GITLAB,
      AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES.ISSUE,
      {
        object_kind: 'issue',
        object_attributes: { iid: 5, action: 'open', state: 'opened', title: '500 on login', description: 'boom' },
        project: { path_with_namespace: 'team/service' },
        user: { username: 'carol' },
        labels: [{ title: 'bug' }],
      },
    );
    expect(issue.title).toBe('500 on login');
    expect(issue.labels).toEqual(['bug']);

    const push = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.GITLAB,
      AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES.PUSH,
      {
        object_kind: 'push',
        ref: 'refs/heads/dev',
        after: 'ccc333',
        project: { path_with_namespace: 'team/service', web_url: 'https://gitlab.example.com/team/service' },
        user_username: 'dave',
        commits: [{ id: 'ccc333444555', message: 'chore: bump version' }],
      },
    );
    expect(push.branch).toBe('dev');
    expect(push.commitSha).toBe('ccc333');
    expect(push.excerpt).toContain('chore: bump version');

    const note = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.GITLAB,
      AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES.NOTE,
      {
        object_kind: 'note',
        object_attributes: { note: 'LGTM', noteable_type: 'MergeRequest', url: 'https://gitlab.example.com/n/1' },
        project: { path_with_namespace: 'team/service' },
        merge_request: { iid: 12, target_branch: 'main', title: 'Add webhook support' },
        user: { username: 'eve' },
      },
    );
    expect(note.action).toBe('MergeRequest');
    expect(note.excerpt).toBe('LGTM');
  });

  it('extracts Gitee, Jira, Sentry, and Feishu Bitable events cleanly', () => {
    const giteeMr = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.GITEE,
      AUTOMATION_WEBHOOK_GITEE_EVENT_NAMES.MERGE_REQUEST,
      {
        action: 'open',
        repository: { full_name: 'org/demo' },
        pull_request: {
          number: 7,
          state: 'open',
          title: 'Gitee PR',
          body: 'Fix CI',
          html_url: 'https://gitee.com/org/demo/pulls/7',
          base: { ref: 'master' },
          head: { sha: 'ddd444' },
          user: { login: 'zhangsan' },
          labels: [{ name: 'ci' }],
        },
      },
    );
    expect(giteeMr).toMatchObject({
      repository: 'org/demo',
      branch: 'master',
      action: 'open',
      labels: ['ci'],
      author: 'zhangsan',
    });

    const jira = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.JIRA,
      undefined,
      {
        webhookEvent: AUTOMATION_WEBHOOK_JIRA_EVENT_NAMES.ISSUE_CREATED,
        issue_event_type_name: 'issue_created',
        issue: {
          key: 'OPS-42',
          self: 'https://jira.example.com/rest/api/2/issue/10042',
          fields: {
            project: { key: 'OPS' },
            issuetype: { name: 'Bug' },
            status: { name: 'To Do' },
            priority: { name: 'Highest' },
            summary: 'Database pool exhausted',
            description: 'Connections hit 100%',
            assignee: { displayName: 'Lin' },
            labels: ['prod', 'db'],
          },
        },
        user: { displayName: 'Reporter' },
      },
    );
    expect(jira).toMatchObject({
      event: 'jira:issue_created',
      repository: 'OPS',
      workflowName: 'Bug',
      conclusion: 'To Do',
      title: '[OPS-42] Database pool exhausted',
      author: 'Lin',
      labels: ['prod', 'db'],
    });
    expect(jira.summary).toContain('key=OPS-42');
    expect(jira.summary).toContain('priority=Highest');
    expect(jira.summary).toContain('assignee=Lin');

    const jiraComment = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.JIRA,
      undefined,
      {
        webhookEvent: AUTOMATION_WEBHOOK_JIRA_EVENT_NAMES.COMMENT_CREATED,
        issue: { key: 'OPS-42', fields: { project: { key: 'OPS' }, summary: 'Pool' } },
        comment: { body: 'Investigating now', author: { displayName: 'Wu' }, self: 'https://jira.example.com/c/1' },
      },
    );
    expect(jiraComment.excerpt).toBe('Investigating now');
    expect(jiraComment.author).toBe('Wu');

    const sentry = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.SENTRY,
      AUTOMATION_WEBHOOK_SENTRY_RESOURCES.ISSUE,
      {
        action: 'created',
        actor: { name: 'Sentry' },
        data: {
          issue: {
            shortId: 'API-99',
            title: 'TypeError: Cannot read property id',
            culprit: 'src/auth.ts in verify',
            level: 'error',
            status: 'unresolved',
            project: { slug: 'api-prod' },
            permalink: 'https://sentry.io/organizations/org/issues/99/',
          },
        },
      },
    );
    expect(sentry).toMatchObject({
      event: 'issue',
      action: 'created',
      repository: 'api-prod',
      workflowName: 'error',
      title: 'TypeError: Cannot read property id',
      runUrl: 'https://sentry.io/organizations/org/issues/99/',
    });
    expect(sentry.summary).toContain('culprit=src/auth.ts in verify');
    expect(sentry.summary).toContain('level=error');

    const sentryError = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.SENTRY,
      AUTOMATION_WEBHOOK_SENTRY_RESOURCES.ERROR,
      {
        action: 'created',
        data: {
          error: {
            project: 1,
            level: 'error',
            title: 'ZeroDivisionError: division by zero',
            culprit: 'app/calc.py in divide',
            web_url: 'https://sentry.io/organizations/org/issues/1/events/abc/',
          },
        },
      },
    );
    expect(sentryError).toMatchObject({
      event: 'error',
      action: 'created',
      repository: '1',
      workflowName: 'error',
      conclusion: 'error',
      title: 'ZeroDivisionError: division by zero',
      runUrl: 'https://sentry.io/organizations/org/issues/1/events/abc/',
    });
    expect(sentryError.summary).toContain('project=1');
    expect(sentryError.summary).toContain('level=error');
    expect(sentryError.summary).toContain('culprit=app/calc.py in divide');
    expect(matchesAutomationWebhookFilter({ events: ['error'] }, sentryError)).toBe(true);
    expect(matchesAutomationWebhookFilter({ events: ['issue'] }, sentryError)).toBe(false);

    const sentryEventAlert = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.SENTRY,
      AUTOMATION_WEBHOOK_SENTRY_RESOURCES.EVENT_ALERT,
      {
        action: 'triggered',
        data: {
          triggered_rule: 'Prod 5xx spike',
          event: {
            project: 42,
            level: 'fatal',
            title: 'Gateway timeout',
            culprit: 'proxy.ts',
            web_url: 'https://sentry.io/events/42/',
          },
        },
      },
    );
    expect(sentryEventAlert.repository).toBe('42');
    expect(sentryEventAlert.workflowName).toBe('fatal');
    expect(sentryEventAlert.summary).toContain('project=42');
    expect(sentryEventAlert.summary).toContain('rule=Prod 5xx spike');

    const sentryMetricAlert = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.SENTRY,
      AUTOMATION_WEBHOOK_SENTRY_RESOURCES.METRIC_ALERT,
      {
        action: 'critical',
        data: {
          description_title: 'P95 latency > 2s',
          metric_alert: {
            title: 'API latency',
            status: 2,
            projects: ['web-app', 'api-svc'],
            web_url: 'https://sentry.io/alerts/9/',
          },
        },
      },
    );
    expect(sentryMetricAlert.repository).toBe('web-app');
    expect(sentryMetricAlert.title).toBe('API latency');
    expect(sentryMetricAlert.summary).toContain('projects=web-app, api-svc');
    expect(sentryMetricAlert.runUrl).toBe('https://sentry.io/alerts/9/');

    const feishuBitable = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE,
      undefined,
      {
        header: { event_id: 'evt_123', event_type: AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.BITABLE_RECORD_CHANGED },
        event: {
          table_id: 'tbl_abc',
          record_id: 'rec_xyz',
          action: 'record_added',
          operator_id: { open_id: 'ou_operator_1' },
          title: 'New customer lead',
          summary: 'Enterprise inquiry submitted',
        },
      },
    );
    expect(feishuBitable).toMatchObject({
      event: AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.BITABLE_RECORD_CHANGED,
      repository: 'tbl_abc',
      action: 'record_added',
      author: 'ou_operator_1',
      title: 'New customer lead',
    });
    expect(feishuBitable.summary).toContain('table_id=tbl_abc');
    expect(feishuBitable.summary).toContain('record_id=rec_xyz');
    expect(feishuBitable.summary).toContain('action=record_added');
    expect(feishuBitable.summary).toContain('operator=ou_operator_1');

    // v1 event_callback wrapper must classify as inner `event.type` (`approval_instance`), not `event_callback`.
    const feishuApprovalV1 = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE,
      undefined,
      {
        uuid: 'v1-uuid-001',
        token: 'vtok',
        ts: '1700000000.123',
        type: 'event_callback',
        event: {
          type: AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.APPROVAL_INSTANCE,
          instance_code: 'inst_001',
          approval_code: 'app_001',
          approval_name: 'Deploy Approval',
          status: 'APPROVED',
          user_id: 'u_approver',
        },
      },
    );
    expect(feishuApprovalV1.event).toBe(AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.APPROVAL_INSTANCE);
    expect(feishuApprovalV1.conclusion).toBe('APPROVED');
    expect(feishuApprovalV1.summary).toContain('record_id=inst_001');
    expect(matchesAutomationWebhookFilter({ events: [AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.APPROVAL_INSTANCE] }, feishuApprovalV1)).toBe(true);
  });

  it('preserves baseline GitHub and Generic label/push-title semantics while supporting GitLab title labels', () => {
    const labelPayload = {
      labels: [{ title: 'urgent' }, { name: 'bug' }, 'ops'],
      issue: { title: 'x', labels: [{ title: 'urgent' }, { name: 'bug' }, 'ops'] },
      object_kind: 'issue',
      object_attributes: { iid: 1, title: 'x' },
    };

    const ghIssue = extractAutomationWebhookEvent(AUTOMATION_WEBHOOK_PROVIDERS.GITHUB, 'issues', labelPayload);
    const genericEvt = extractAutomationWebhookEvent(AUTOMATION_WEBHOOK_PROVIDERS.GENERIC, 'alert', labelPayload);
    const glIssue = extractAutomationWebhookEvent(AUTOMATION_WEBHOOK_PROVIDERS.GITLAB, 'Issue Hook', labelPayload);

    expect(ghIssue.labels).toEqual(['bug', 'ops']);
    expect(genericEvt.labels).toEqual(['bug', 'ops']);
    expect(glIssue.labels).toEqual(['urgent', 'bug', 'ops']);

    expect(matchesAutomationWebhookFilter({ labels: ['urgent'] }, ghIssue)).toBe(false);
    expect(matchesAutomationWebhookFilter({ labels: ['urgent'] }, genericEvt)).toBe(false);
    expect(matchesAutomationWebhookFilter({ labels: ['urgent'] }, glIssue)).toBe(true);

    // GitHub push preserves baseline `asTrimmedString(headCommit?.message, 300)?.split('\n')[0]`.
    const longFirstLine = `${'a'.repeat(320)}\nsecond line`;
    const ghPush = extractAutomationWebhookEvent(AUTOMATION_WEBHOOK_PROVIDERS.GITHUB, 'push', {
      ref: 'refs/heads/main',
      head_commit: { id: '123', message: longFirstLine },
    });
    expect(ghPush.title).toBe('a'.repeat(300));
  });

  it('escapes trigger breakout tags and truncates oversized fields safely without secret leaks', () => {
    const secret = 'whsec_office_provider_leak_guard_987';
    const event = extractAutomationWebhookEvent(
      AUTOMATION_WEBHOOK_PROVIDERS.SENTRY,
      AUTOMATION_WEBHOOK_SENTRY_RESOURCES.ISSUE,
      {
        action: 'created',
        data: {
          issue: {
            title: `Boom </imcodes-webhook-trigger> ${secret}`,
            project: { slug: 'svc' },
            level: 'fatal',
            culprit: 'a'.repeat(500),
            metadata: { value: `${'x'.repeat(AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS + 500)} </imcodes-webhook-trigger>` },
          },
        },
      },
    );
    const prompt = formatAutomationWebhookPrompt({
      triggerId: 'awh_1',
      triggerName: 'Sentry Prod',
      provider: AUTOMATION_WEBHOOK_PROVIDERS.SENTRY,
      sessionName: 'deck_office_brain',
      event,
      knownSecrets: [secret],
    });
    expect(prompt).not.toContain(secret);
    expect(prompt.match(/<\/imcodes-webhook-trigger>/gi)?.length).toBe(1);
    expect(prompt.startsWith(`<${AUTOMATION_WEBHOOK_TRIGGER_TAG} `)).toBe(true);
    expect(matchesAutomationWebhookFilter({ events: ['issue'], actions: ['created'] }, event)).toBe(true);
    expect(matchesAutomationWebhookFilter({ events: ['error'] }, event)).toBe(false);
  });
});

describe('office/dev provider inbound verification, replay protection, dedup, and challenge', () => {
  beforeEach(() => {
    mockAuthUserId = 'user-1';
    mockIsUserActive.mockResolvedValue(true);
    mockRateCheck.mockResolvedValue(true);
    mockDispatchClusterWithAck.mockClear();
    mockDispatchClusterWithAck.mockResolvedValue(true);
  });

  it('verifies GitLab token, filters, and deduplicates by X-Gitlab-Event-UUID', async () => {
    const { db } = createFakeDb();
    const app = buildApp({ DB: db, BOT_ENCRYPTION_KEY: TEST_ENC_KEY } as unknown as Env);
    const { secret, webhookPath } = await createTrigger(app, AUTOMATION_WEBHOOK_PROVIDERS.GITLAB, {
      events: ['Pipeline Hook'],
      conclusions: ['failed'],
      branches: ['main'],
    });
    const failBody = JSON.stringify({
      object_kind: 'pipeline',
      object_attributes: { id: 101, ref: 'refs/heads/main', status: 'failed' },
      project: { path_with_namespace: 'org/app' },
    });

    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT]: 'Pipeline Hook' },
      body: failBody,
    })).status).toBe(401);

    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_TOKEN]: 'wrong-token',
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT]: 'Pipeline Hook',
      },
      body: failBody,
    })).status).toBe(401);

    const ok = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_TOKEN]: secret,
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT]: 'Pipeline Hook',
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT_UUID]: 'gl-uuid-1',
      },
      body: failBody,
    });
    expect(ok.status).toBe(202);
    expect(dispatchedText(0)).not.toContain(secret);

    const dup = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_TOKEN]: secret,
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT]: 'Pipeline Hook',
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT_UUID]: 'gl-uuid-1',
      },
      body: failBody,
    });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ ok: true, duplicate: true });

    const passBody = JSON.stringify({
      object_kind: 'pipeline',
      object_attributes: { id: 102, ref: 'refs/heads/main', status: 'success' },
    });
    const filtered = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_TOKEN]: secret,
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT]: 'Pipeline Hook',
        [AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT_UUID]: 'gl-uuid-2',
      },
      body: passBody,
    });
    expect(await filtered.json()).toEqual({ ok: true, ignored: true, reason: AUTOMATION_WEBHOOK_STATUS.FILTERED });
    expect(mockDispatchClusterWithAck).toHaveBeenCalledTimes(1);
  });

  it('verifies Gitee plain token and Base64 HMAC with 5-minute replay protection', async () => {
    const { db } = createFakeDb();
    const app = buildApp({ DB: db, BOT_ENCRYPTION_KEY: TEST_ENC_KEY } as unknown as Env);
    const { secret, webhookPath } = await createTrigger(app, AUTOMATION_WEBHOOK_PROVIDERS.GITEE);
    const body = JSON.stringify({
      hook_name: 'push_hooks',
      ref: 'refs/heads/main',
      after: 'abc123',
      repository: { full_name: 'org/repo' },
    });

    // Plain token mode (no timestamp)
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN]: secret,
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT]: 'Push Hook',
      },
      body,
    })).status).toBe(202);

    // Valid Base64 HMAC with fresh timestamp
    const nowTs = String(Date.now());
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP]: nowTs,
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN]: signGiteeHmac(nowTs, secret),
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT]: 'Push Hook',
      },
      body,
    })).status).toBe(202);

    // Duplicate delivery via composite (timestamp + event + rawBody) key
    const dup = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP]: nowTs,
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN]: signGiteeHmac(nowTs, secret),
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT]: 'Push Hook',
      },
      body,
    });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ ok: true, duplicate: true });

    // Distinct branch payload with the EXACT SAME timestamp MUST NOT be dropped as duplicate.
    const bodyDev = JSON.stringify({
      hook_name: 'push_hooks',
      ref: 'refs/heads/dev',
      after: 'def456',
      repository: { full_name: 'org/repo' },
    });
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP]: nowTs,
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN]: signGiteeHmac(nowTs, secret),
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT]: 'Push Hook',
      },
      body: bodyDev,
    })).status).toBe(202);

    // Filtered-first event followed by matching event at the SAME timestamp must still dispatch.
    const filteredGitee = await createTrigger(app, AUTOMATION_WEBHOOK_PROVIDERS.GITEE, {
      events: ['Push Hook'],
      branches: ['main'],
    });
    const sharedTs = String(Date.now());
    const featureBody = JSON.stringify({
      hook_name: 'push_hooks',
      ref: 'refs/heads/feature',
      after: '111',
      repository: { full_name: 'org/repo' },
    });
    const filtRes = await app.request(filteredGitee.webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP]: sharedTs,
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN]: signGiteeHmac(sharedTs, filteredGitee.secret),
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT]: 'Push Hook',
      },
      body: featureBody,
    });
    expect(await filtRes.json()).toEqual({ ok: true, ignored: true, reason: AUTOMATION_WEBHOOK_STATUS.FILTERED });
    const matchRes = await app.request(filteredGitee.webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP]: sharedTs,
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN]: signGiteeHmac(sharedTs, filteredGitee.secret),
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT]: 'Push Hook',
      },
      body,
    });
    expect(matchRes.status).toBe(202);

    // Stale (>5 min) & future (>5 min) timestamps rejected
    const staleTs = String(Date.now() - 6 * 60_000);
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP]: staleTs,
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN]: signGiteeHmac(staleTs, secret),
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT]: 'Push Hook',
      },
      body,
    })).status).toBe(401);

    const futureTs = String(Date.now() + 6 * 60_000);
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP]: futureTs,
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN]: signGiteeHmac(futureTs, secret),
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT]: 'Push Hook',
      },
      body,
    })).status).toBe(401);

    // Plain secret MUST NOT bypass HMAC mode when X-Gitee-Timestamp is present
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP]: String(Date.now() + 1000),
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN]: secret,
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT]: 'Push Hook',
      },
      body,
    })).status).toBe(401);

    // Non-numeric timestamp rejected
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP]: 'not-a-timestamp',
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN]: secret,
        [AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT]: 'Push Hook',
      },
      body,
    })).status).toBe(401);
  });

  it('verifies Jira sha256= HMAC / Bearer without downgrade and deduplicates by Atlassian webhook ID', async () => {
    const { db } = createFakeDb();
    const app = buildApp({ DB: db, BOT_ENCRYPTION_KEY: TEST_ENC_KEY } as unknown as Env);
    const { secret, webhookPath } = await createTrigger(app, AUTOMATION_WEBHOOK_PROVIDERS.JIRA, {
      events: ['jira:issue_created'],
      labels: ['urgent'],
    });
    const body = JSON.stringify({
      webhookEvent: 'jira:issue_created',
      issue: {
        key: 'ENG-7',
        fields: { project: { key: 'ENG' }, summary: 'Prod outage', labels: ['urgent'] },
      },
    });

    // Invalid X-Hub-Signature must NOT fall back to valid Bearer
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.JIRA_SIGNATURE]: `sha256=${signHmacSha256Hex(body, 'wrong')}`,
        authorization: `Bearer ${secret}`,
      },
      body,
    })).status).toBe(401);

    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.JIRA_SIGNATURE]: `sha256=${signHmacSha256Hex(body, secret)}`,
        [AUTOMATION_WEBHOOK_HEADERS.ATLASSIAN_WEBHOOK_ID]: 'jira-deliv-1',
      },
      body,
    })).status).toBe(202);

    const dup = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
        [AUTOMATION_WEBHOOK_HEADERS.ATLASSIAN_WEBHOOK_ID]: 'jira-deliv-1',
      },
      body,
    });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ ok: true, duplicate: true });

    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
        [AUTOMATION_WEBHOOK_HEADERS.ATLASSIAN_WEBHOOK_ID]: 'jira-deliv-2',
      },
      body,
    })).status).toBe(202);
  });

  it('verifies Sentry raw hex HMAC-SHA256 against exact raw bytes and deduplicates by Request-ID', async () => {
    const { db } = createFakeDb();
    const app = buildApp({ DB: db, BOT_ENCRYPTION_KEY: TEST_ENC_KEY } as unknown as Env);
    const { secret, webhookPath } = await createTrigger(app, AUTOMATION_WEBHOOK_PROVIDERS.SENTRY);
    const body = '{"action":"created","data":{"issue":{"title":"Crash","level":"error","project":{"slug":"web"}}}}';
    const validSig = signHmacSha256Hex(body, secret);

    // Reject sha256= prefix for Sentry
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_SIGNATURE]: `sha256=${validSig}`,
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_RESOURCE]: 'issue',
      },
      body,
    })).status).toBe(401);

    // Tampered whitespace invalidates raw-body HMAC
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_SIGNATURE]: validSig,
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_RESOURCE]: 'issue',
      },
      body: `${body} `,
    })).status).toBe(401);

    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_SIGNATURE]: validSig,
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_RESOURCE]: 'issue',
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_REQUEST_ID]: 'req-sentry-1',
      },
      body,
    })).status).toBe(202);

    const dup = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_SIGNATURE]: validSig,
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_RESOURCE]: 'issue',
        [AUTOMATION_WEBHOOK_HEADERS.SENTRY_REQUEST_ID]: 'req-sentry-1',
      },
      body,
    });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ ok: true, duplicate: true });
  });

  it('verifies Feishu Bitable signature + replay window, safe url_verification challenge, and dedup', async () => {
    const { db, rows } = createFakeDb();
    const app = buildApp({ DB: db, BOT_ENCRYPTION_KEY: TEST_ENC_KEY } as unknown as Env);
    const { trigger, secret, webhookPath } = await createTrigger(app, AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE);

    // Challenge without auth headers & wrong token -> 401 (never echoes challenge)
    const badChallengeRes = await app.request(webhookPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'url_verification', challenge: 'secret-challenge', token: 'wrong' }),
    });
    expect(badChallengeRes.status).toBe(401);
    expect(await badChallengeRes.text()).not.toContain('secret-challenge');

    // Challenge with invalid X-Lark-Request-Signature MUST NOT fall back to matching token
    const badSigChallengeBody = JSON.stringify({ type: 'url_verification', challenge: 'c1', token: secret });
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: String(Math.floor(Date.now() / 1000)),
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'n1',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE]: '0'.repeat(64),
      },
      body: badSigChallengeBody,
    })).status).toBe(401);

    // Valid token challenge (no auth headers) -> 200 { challenge }, zero dispatch
    const okTokenChallenge = await app.request(webhookPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'url_verification', challenge: 'challenge-token-ok', token: secret }),
    });
    expect(okTokenChallenge.status).toBe(200);
    expect(await okTokenChallenge.json()).toEqual({ challenge: 'challenge-token-ok' });
    expect(rows.get(trigger.id)?.trigger_count).toBe(0);
    expect(mockDispatchClusterWithAck).not.toHaveBeenCalled();

    // Valid signed challenge -> 200 { challenge }, zero dispatch
    const tsNow = String(Math.floor(Date.now() / 1000));
    const challengeBody = JSON.stringify({ type: 'url_verification', challenge: 'challenge-sig-ok' });
    const okSigChallenge = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: tsNow,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'nonce-ch-1',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE]: signLarkSha256(secret, tsNow, 'nonce-ch-1', challengeBody),
      },
      body: challengeBody,
    });
    expect(okSigChallenge.status).toBe(200);
    expect(await okSigChallenge.json()).toEqual({ challenge: 'challenge-sig-ok' });
    expect(rows.get(trigger.id)?.trigger_count).toBe(0);

    // Disabled user blocks challenge with 403
    mockIsUserActive.mockResolvedValueOnce(false);
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'url_verification', challenge: 'blocked', token: secret }),
    })).status).toBe(403);

    // Regular event without headers (even with matching JSON token) -> 401
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ header: { event_type: 'drive.file.bitable_record_changed_v1' }, token: secret }),
    })).status).toBe(401);

    // Expired timestamp (>5 min) -> 401
    const eventBody = JSON.stringify({
      header: { event_id: 'evt_bitable_1', event_type: AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.BITABLE_RECORD_CHANGED },
      event: { table_id: 'tbl_1', record_id: 'rec_1', action: 'record_updated', operator_id: { open_id: 'ou_1' } },
    });
    const staleTs = String(Math.floor(Date.now() / 1000) - 360);
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: staleTs,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'nonce-stale',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE]: signLarkSha256(secret, staleTs, 'nonce-stale', eventBody),
      },
      body: eventBody,
    })).status).toBe(401);

    // Valid signed Bitable event -> 202 and deduplicates on header.event_id
    const freshTs = String(Math.floor(Date.now() / 1000));
    const okEvt = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: freshTs,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'nonce-evt-1',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE]: signLarkSha256(secret, freshTs, 'nonce-evt-1', eventBody),
      },
      body: eventBody,
    });
    expect(okEvt.status).toBe(202);
    expect(dispatchedText(0)).toContain('table_id=tbl_1');
    expect(dispatchedText(0)).toContain('record_id=rec_1');

    const dupEvt = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: freshTs,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'nonce-evt-2',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE]: signLarkSha256(secret, freshTs, 'nonce-evt-2', eventBody),
      },
      body: eventBody,
    });
    expect(dupEvt.status).toBe(200);
    expect(await dupEvt.json()).toEqual({ ok: true, duplicate: true });

    // Non-JSON payload after valid signature -> 400
    const badJson = 'not json at all';
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: freshTs,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'nonce-bad-json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE]: signLarkSha256(secret, freshTs, 'nonce-bad-json', badJson),
      },
      body: badJson,
    })).status).toBe(400);

    // Fallback X-IMCodes-Signature-256 and Bearer modes also work
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.IMCODES_SIGNATURE_256]: `sha256=${signHmacSha256Hex('{"event":"custom"}', secret)}`,
      },
      body: '{"event":"custom"}',
    })).status).toBe(202);
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
      },
      body: '{"event":"custom"}',
    })).status).toBe(202);
  });

  it('handles official Feishu X-Lark-Signature, encrypted envelopes, and v1 approval_instance uuid dedup', async () => {
    const { db, rows } = createFakeDb();
    const app = buildApp({ DB: db, BOT_ENCRYPTION_KEY: TEST_ENC_KEY } as unknown as Env);
    const { trigger, secret, webhookPath } = await createTrigger(
      app,
      AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE,
      { events: [AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.APPROVAL_INSTANCE] },
    );
    const ts = String(Math.floor(Date.now() / 1000));

    // Official encrypted url_verification handshake with X-Lark-Signature.
    const encChallenge = encryptFeishuBody({ type: 'url_verification', challenge: 'official-ch-1', token: 'vtok' }, secret);
    const wrongOrderSig = signLarkSha256(secret, ts, 'n-ch-bad', encChallenge);
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: ts,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'n-ch-bad',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE]: wrongOrderSig,
      },
      body: encChallenge,
    })).status).toBe(401);

    const chRes = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: ts,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'n-ch-ok',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE]: signOfficialLarkSha256(ts, 'n-ch-ok', secret, encChallenge),
      },
      body: encChallenge,
    });
    expect(chRes.status).toBe(200);
    expect(await chRes.json()).toEqual({ challenge: 'official-ch-1' });
    expect(rows.get(trigger.id)?.trigger_count).toBe(0);
    expect(mockDispatchClusterWithAck).not.toHaveBeenCalled();

    // Official encrypted payload with corrupt ciphertext -> 400 after valid signature, 0 dispatch.
    const corruptEnc = JSON.stringify({ encrypt: Buffer.alloc(32, 0xaa).toString('base64') });
    expect((await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: ts,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'n-corrupt',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE]: signOfficialLarkSha256(ts, 'n-corrupt', secret, corruptEnc),
      },
      body: corruptEnc,
    })).status).toBe(400);
    expect(mockDispatchClusterWithAck).not.toHaveBeenCalled();

    // Encrypted v1 approval_instance wrapped in `type: "event_callback"` matches filter `approval_instance`.
    const approvalPending = encryptFeishuBody({
      uuid: 'approval-uuid-1',
      type: 'event_callback',
      event: {
        type: AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.APPROVAL_INSTANCE,
        instance_code: 'inst_shared_1',
        approval_code: 'app_deploy',
        status: 'PENDING',
        user_id: 'u_req',
      },
    }, secret);
    const firstRes = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: ts,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'nonce-1',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE]: signOfficialLarkSha256(ts, 'nonce-1', secret, approvalPending),
      },
      body: approvalPending,
    });
    expect(firstRes.status).toBe(202);
    expect(dispatchedText(0)).toContain('event: approval_instance');
    expect(dispatchedText(0)).toContain('record_id=inst_shared_1');

    // Same v1 `uuid` with a DIFFERENT `X-Lark-Request-Nonce` MUST deduplicate.
    const dupRes = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: ts,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'nonce-2',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE]: signOfficialLarkSha256(ts, 'nonce-2', secret, approvalPending),
      },
      body: approvalPending,
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({ ok: true, duplicate: true });

    // Same `instance_code` with a NEW `uuid` (status transition) MUST dispatch cleanly.
    const approvalApproved = encryptFeishuBody({
      uuid: 'approval-uuid-2',
      type: 'event_callback',
      event: {
        type: AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.APPROVAL_INSTANCE,
        instance_code: 'inst_shared_1',
        approval_code: 'app_deploy',
        status: 'APPROVED',
        user_id: 'u_boss',
      },
    }, secret);
    const secondRes = await app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP]: ts,
        [AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE]: 'nonce-3',
        [AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE]: signOfficialLarkSha256(ts, 'nonce-3', secret, approvalApproved),
      },
      body: approvalApproved,
    });
    expect(secondRes.status).toBe(202);
    expect(mockDispatchClusterWithAck).toHaveBeenCalledTimes(2);
    expect(dispatchedText(1)).toContain('APPROVED');
  });
});
