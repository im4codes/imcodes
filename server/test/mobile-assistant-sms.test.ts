import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_ERROR,
} from '../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_SMS_API_PATH,
  MOBILE_ASSISTANT_SMS_LIMITS,
  MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS,
  MOBILE_ASSISTANT_SMS_RULE_STATUS,
  MOBILE_ASSISTANT_SMS_SOURCE,
} from '../../shared/mobile-assistant-sms.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { mobileAssistantRoutes } from '../src/routes/mobile-assistant.js';
import { signJwt } from '../src/security/crypto.js';
import { publishMobileAssistantCommandResult } from '../src/services/mobile-assistant-hub.js';
import { resetSmsWebhookRateLimitsForTests } from '../src/services/mobile-assistant-sms.js';
import { WsBridge } from '../src/ws/bridge.js';

const JWT_SECRET = 'test-sms-jwt-secret-0123456789abcdef';

interface WebhookRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  device_label: string | null;
  block_otp: boolean;
  filter_config_json: string | null;
  enabled: boolean;
  last_received_at: number | null;
  receive_count: number;
  created_at: number;
  updated_at: number;
}

interface SettingsRow {
  user_id: string;
  scope_key: string;
  device_id: string | null;
  filter_config_json: string;
  updated_at: number;
}

interface MessageRow {
  seq: number;
  id: string;
  user_id: string;
  source: string;
  device_id: string | null;
  device_name: string | null;
  webhook_id: string | null;
  source_msg_id: string | null;
  dedup_hash: string;
  sender: string;
  body: string;
  received_at: number;
  created_at: number;
}

interface RuleRow {
  id: string;
  user_id: string;
  name: string;
  enabled: boolean;
  device_id: string | null;
  webhook_id: string | null;
  sender_contains: string | null;
  body_contains: string | null;
  skip_otp: boolean;
  target_server_id: string;
  target_session_name: string;
  prompt: string;
  last_triggered_at: number | null;
  last_status: string | null;
  trigger_count: number;
  created_at: number;
  updated_at: number;
}

interface DeviceRow {
  user_id: string;
  device_id: string;
  platform: string;
  device_name: string;
  os_version: string | null;
  capabilities_json: string;
  push_token: string | null;
  push_bundle_id: string | null;
  cached_location_json: string | null;
  cached_location_at: number | null;
  last_seen_at: number;
  created_at: number;
  updated_at: number;
}

function createFakeSmsDb() {
  const servers = new Map<string, { id: string; user_id: string }>();
  const sessions = new Map<string, { server_id: string; name: string; agent_type: string }>();
  const devices = new Map<string, DeviceRow>();
  const commands = new Map<string, Record<string, unknown>>();
  const webhooks = new Map<string, WebhookRow>();
  const settings = new Map<string, SettingsRow>();
  const messages = new Map<string, MessageRow>();
  const rules = new Map<string, RuleRow>();
  let nextSeq = 1;

  const db = {
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM users')) {
        return [{ id: String(params[0] ?? 'u-alice'), status: 'active', role: 'member' }] as T[];
      }
      if (s.includes('FROM mobile_assistant_devices WHERE user_id = $1 AND device_id = $2')) {
        const d = devices.get(`${params[0]}:${params[1]}`);
        return (d ? [d] : []) as T[];
      }
      if (s.includes('FROM mobile_assistant_devices WHERE user_id = $1')) {
        return Array.from(devices.values())
          .filter((d) => d.user_id === params[0])
          .sort((a, b) => b.last_seen_at - a.last_seen_at) as T[];
      }
      if (s.includes('FROM mobile_assistant_sms_webhooks WHERE user_id = $1')) {
        return Array.from(webhooks.values())
          .filter((w) => w.user_id === params[0])
          .sort((a, b) => b.created_at - a.created_at) as T[];
      }
      if (s.includes('FROM mobile_assistant_sms_rules WHERE user_id = $1 AND enabled = TRUE')) {
        return Array.from(rules.values())
          .filter((r) => r.user_id === params[0] && r.enabled) as T[];
      }
      if (s.includes('FROM mobile_assistant_sms_rules WHERE user_id = $1')) {
        return Array.from(rules.values())
          .filter((r) => r.user_id === params[0])
          .sort((a, b) => b.created_at - a.created_at) as T[];
      }
      if (s.startsWith('SELECT id FROM mobile_assistant_sms_messages WHERE user_id = $1 ORDER BY received_at DESC, seq DESC OFFSET $2')) {
        const userId = String(params[0]);
        const offset = Number(params[1]);
        return Array.from(messages.values())
          .filter((m) => m.user_id === userId)
          .sort((a, b) => (b.received_at - a.received_at) || (b.seq - a.seq))
          .slice(offset)
          .map((m) => ({ id: m.id })) as T[];
      }
      if (s.startsWith('SELECT id FROM mobile_assistant_sms_messages WHERE')) {
        const userId = String(params[0]);
        return Array.from(messages.values())
          .filter((m) => {
            if (m.user_id !== userId) return false;
            const devMatch = /device_id = \$(\d+)/.exec(s);
            if (devMatch && m.device_id !== params[Number(devMatch[1]) - 1]) return false;
            const whMatch = /webhook_id = \$(\d+)/.exec(s);
            if (whMatch && m.webhook_id !== params[Number(whMatch[1]) - 1]) return false;
            const beforeMatch = /received_at <= \$(\d+)/.exec(s);
            if (beforeMatch && m.received_at > Number(params[Number(beforeMatch[1]) - 1])) return false;
            return true;
          })
          .map((m) => ({ id: m.id })) as T[];
      }
      if (s.includes('FROM mobile_assistant_sms_messages WHERE')) {
        let rows = Array.from(messages.values()).filter((m) => m.user_id === params[0]);
        if (s.includes('source IN ($2, $3)')) {
          const allowed = new Set([params[1], params[2]]);
          rows = rows.filter((m) => allowed.has(m.source));
        }
        const devMatch = /device_id = \$(\d+)/.exec(s);
        if (devMatch) {
          const val = params[Number(devMatch[1]) - 1];
          rows = rows.filter((m) => m.device_id === val);
        }
        const sinceMatch = /received_at >= \$(\d+)/.exec(s);
        if (sinceMatch) {
          const val = Number(params[Number(sinceMatch[1]) - 1]);
          rows = rows.filter((m) => m.received_at >= val);
        }
        const untilMatch = /received_at <= \$(\d+)/.exec(s);
        if (untilMatch) {
          const val = Number(params[Number(untilMatch[1]) - 1]);
          rows = rows.filter((m) => m.received_at <= val);
        }
        const seqMatch = /seq > \$(\d+)/.exec(s);
        if (seqMatch) {
          const val = Number(params[Number(seqMatch[1]) - 1]);
          rows = rows.filter((m) => m.seq > val);
        }
        const descKeysetMatch = /\(received_at < \$(\d+) OR \(received_at = \$\1 AND seq < \$(\d+)\)\)/.exec(s);
        if (descKeysetMatch) {
          const rVal = Number(params[Number(descKeysetMatch[1]) - 1]);
          const sVal = Number(params[Number(descKeysetMatch[2]) - 1]);
          rows = rows.filter((m) => m.received_at < rVal || (m.received_at === rVal && m.seq < sVal));
        }
        if (s.includes('ORDER BY seq ASC')) {
          rows.sort((a, b) => a.seq - b.seq);
        } else {
          rows.sort((a, b) => (b.received_at - a.received_at) || (b.seq - a.seq));
        }
        const limMatch = /LIMIT \$(\d+)/.exec(s);
        const limit = limMatch ? Number(params[Number(limMatch[1]) - 1]) : 100;
        return rows.slice(0, limit) as T[];
      }
      return [];
    },

    async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM users')) {
        return { id: String(params[0] ?? 'u-alice'), status: 'active', role: 'member' } as T;
      }
      if (s.includes('FROM servers WHERE id = $1 AND user_id = $2')) {
        const srv = servers.get(String(params[0]));
        return (srv && srv.user_id === params[1] ? srv : null) as T | null;
      }
      if (s.includes('FROM sessions WHERE')) {
        const srvId = String(params[0]);
        const name = String(params[1]);
        return (sessions.get(`${srvId}:${name}`) ?? null) as T | null;
      }
      if (s.includes('FROM sub_sessions WHERE')) {
        return null;
      }
      if (s.includes('FROM mobile_assistant_devices WHERE user_id = $1 AND device_id = $2')) {
        return (devices.get(`${params[0]}:${params[1]}`) ?? null) as T | null;
      }
      if (s.includes('SELECT COUNT(*) AS cnt FROM mobile_assistant_sms_webhooks')) {
        const cnt = Array.from(webhooks.values()).filter((w) => w.user_id === params[0]).length;
        return { cnt } as T;
      }
      if (s.includes('SELECT COUNT(*) AS cnt FROM mobile_assistant_sms_rules')) {
        const cnt = Array.from(rules.values()).filter((r) => r.user_id === params[0]).length;
        return { cnt } as T;
      }
      if (s.includes('FROM mobile_assistant_sms_settings WHERE user_id = $1 AND scope_key = $2')) {
        return (settings.get(`${params[0]}:${params[1]}`) ?? null) as T | null;
      }
      if (s.includes('FROM mobile_assistant_sms_webhooks WHERE token_hash = $1')) {
        return (Array.from(webhooks.values()).find((w) => w.token_hash === params[0]) ?? null) as T | null;
      }
      if (s.includes('FROM mobile_assistant_sms_webhooks WHERE id = $1 AND user_id = $2')) {
        const w = webhooks.get(String(params[0]));
        return (w && w.user_id === params[1] ? w : null) as T | null;
      }
      if (s.startsWith('UPDATE mobile_assistant_sms_webhooks SET name = $3')) {
        const w = webhooks.get(String(params[0]));
        if (!w || w.user_id !== params[1]) return null;
        w.name = String(params[2]);
        w.device_label = params[3] as string | null;
        w.block_otp = Boolean(params[4]);
        w.filter_config_json = params[5] as string | null;
        w.enabled = Boolean(params[6]);
        w.updated_at = Number(params[7]);
        return { ...w } as T;
      }
      if (s.startsWith('UPDATE mobile_assistant_sms_webhooks SET token_hash = $3')) {
        const w = webhooks.get(String(params[0]));
        if (!w || w.user_id !== params[1]) return null;
        w.token_hash = String(params[2]);
        w.token_prefix = String(params[3]);
        w.updated_at = Number(params[4]);
        return { ...w } as T;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_webhooks WHERE id = $1 AND user_id = $2')) {
        const w = webhooks.get(String(params[0]));
        if (!w || w.user_id !== params[1]) return null;
        webhooks.delete(w.id);
        return { id: w.id } as T;
      }
      if (s.startsWith('INSERT INTO mobile_assistant_sms_messages')) {
        const userId = String(params[1]);
        const dedupHash = String(params[7]);
        const dup = Array.from(messages.values()).find((m) => m.user_id === userId && m.dedup_hash === dedupHash);
        if (dup) return null;
        const row: MessageRow = {
          seq: nextSeq++,
          id: String(params[0]),
          user_id: userId,
          source: String(params[2]),
          device_id: params[3] as string | null,
          device_name: params[4] as string | null,
          webhook_id: params[5] as string | null,
          source_msg_id: params[6] as string | null,
          dedup_hash: dedupHash,
          sender: String(params[8]),
          body: String(params[9]),
          received_at: Number(params[10]),
          created_at: Number(params[11]),
        };
        messages.set(row.id, row);
        return { ...row } as T;
      }
      if (s.startsWith('SELECT id FROM mobile_assistant_sms_messages WHERE id = $1 AND user_id = $2')) {
        const m = messages.get(String(params[0]));
        return (m && m.user_id === params[1] ? { id: m.id } : null) as T | null;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_messages WHERE id = $1 AND user_id = $2')) {
        const m = messages.get(String(params[0]));
        if (!m || m.user_id !== params[1]) return null;
        messages.delete(m.id);
        return { id: m.id } as T;
      }
      if (s.includes('FROM mobile_assistant_sms_rules WHERE id = $1 AND user_id = $2')) {
        const r = rules.get(String(params[0]));
        return (r && r.user_id === params[1] ? r : null) as T | null;
      }
      if (s.startsWith('UPDATE mobile_assistant_sms_rules SET name = $3')) {
        const r = rules.get(String(params[0]));
        if (!r || r.user_id !== params[1]) return null;
        r.name = String(params[2]);
        r.enabled = Boolean(params[3]);
        r.device_id = params[4] as string | null;
        r.webhook_id = params[5] as string | null;
        r.sender_contains = params[6] as string | null;
        r.body_contains = params[7] as string | null;
        r.skip_otp = Boolean(params[8]);
        r.target_server_id = String(params[9]);
        r.target_session_name = String(params[10]);
        r.prompt = String(params[11]);
        r.updated_at = Number(params[12]);
        return { ...r } as T;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_rules WHERE id = $1 AND user_id = $2')) {
        const r = rules.get(String(params[0]));
        if (!r || r.user_id !== params[1]) return null;
        rules.delete(r.id);
        return { id: r.id } as T;
      }
      if (s.startsWith('UPDATE mobile_assistant_commands SET status = $3')) {
        const cmd = commands.get(String(params[0]));
        if (!cmd || cmd.user_id !== params[1]) return null;
        if (s.includes('AND expires_at > $9')) {
          if (cmd.status !== params[7] || Number(cmd.expires_at) <= Number(params[8])) return null;
          cmd.status = params[2];
          cmd.result_json = params[3];
          cmd.error_code = params[4];
          cmd.error_message = params[5];
          cmd.completed_at = params[6];
          return { id: cmd.id, device_id: cmd.device_id, command: cmd.command } as T;
        }
        if (cmd.status !== params[4]) return null;
        cmd.status = params[2];
        cmd.completed_at = params[3];
        return { id: cmd.id } as T;
      }
      if (s.includes('FROM mobile_assistant_commands WHERE id = $1 AND user_id = $2')) {
        const cmd = commands.get(String(params[0]));
        return (cmd && cmd.user_id === params[1] ? cmd : null) as T | null;
      }
      return null;
    },

    async execute(sql: string, params: unknown[] = []): Promise<void> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('INSERT INTO mobile_assistant_sms_webhooks')) {
        const row: WebhookRow = {
          id: String(params[0]),
          user_id: String(params[1]),
          name: String(params[2]),
          token_hash: String(params[3]),
          token_prefix: String(params[4]),
          device_label: params[5] as string | null,
          block_otp: Boolean(params[6]),
          filter_config_json: params[7] as string | null,
          enabled: Boolean(params[8]),
          last_received_at: null,
          receive_count: 0,
          created_at: Number(params[9]),
          updated_at: Number(params[9]),
        };
        webhooks.set(row.id, row);
        return;
      }
      if (s.startsWith('UPDATE mobile_assistant_sms_webhooks SET last_received_at = $2')) {
        const w = webhooks.get(String(params[0]));
        if (w) {
          w.last_received_at = Number(params[1]);
          w.receive_count += 1;
          w.updated_at = Number(params[1]);
        }
        return;
      }
      if (s.startsWith('INSERT INTO mobile_assistant_sms_settings')) {
        const key = `${params[0]}:${params[1]}`;
        settings.set(key, {
          user_id: String(params[0]),
          scope_key: String(params[1]),
          device_id: params[2] as string | null,
          filter_config_json: String(params[3]),
          updated_at: Number(params[4]),
        });
        return;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_settings')) {
        settings.delete(`${params[0]}:${params[1]}`);
        return;
      }
      if (s.startsWith('INSERT INTO mobile_assistant_sms_rules')) {
        const row: RuleRow = {
          id: String(params[0]),
          user_id: String(params[1]),
          name: String(params[2]),
          enabled: Boolean(params[3]),
          device_id: params[4] as string | null,
          webhook_id: params[5] as string | null,
          sender_contains: params[6] as string | null,
          body_contains: params[7] as string | null,
          skip_otp: Boolean(params[8]),
          target_server_id: String(params[9]),
          target_session_name: String(params[10]),
          prompt: String(params[11]),
          last_triggered_at: null,
          last_status: null,
          trigger_count: 0,
          created_at: Number(params[12]),
          updated_at: Number(params[12]),
        };
        rules.set(row.id, row);
        return;
      }
      if (s.startsWith('UPDATE mobile_assistant_sms_rules SET trigger_count = trigger_count + 1')) {
        const r = rules.get(String(params[0]));
        if (r && r.user_id === params[1]) {
          r.trigger_count += 1;
          r.last_triggered_at = Number(params[2]);
          r.last_status = String(params[3]);
          r.updated_at = Number(params[2]);
        }
        return;
      }
      if (s.startsWith('UPDATE mobile_assistant_sms_rules SET last_status = $3')) {
        const r = rules.get(String(params[0]));
        if (r && r.user_id === params[1]) {
          r.last_status = String(params[2]);
          r.updated_at = Number(params[3]);
        }
        return;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_messages WHERE user_id = $1 AND id = ANY($2)')) {
        const userId = String(params[0]);
        const ids = new Set((params[1] as string[]) ?? []);
        for (const id of ids) {
          const m = messages.get(id);
          if (m && m.user_id === userId) messages.delete(id);
        }
        return;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_messages WHERE user_id = $1 AND id IN')) {
        const userId = String(params[0]);
        const offset = Number(params[1]);
        const rows = Array.from(messages.values())
          .filter((m) => m.user_id === userId)
          .sort((a, b) => (b.received_at - a.received_at) || (b.seq - a.seq));
        for (const old of rows.slice(offset)) messages.delete(old.id);
        return;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_messages WHERE')) {
        const userId = String(params[0]);
        for (const [id, m] of messages) {
          if (m.user_id !== userId) continue;
          const devMatch = /device_id = \$(\d+)/.exec(s);
          if (devMatch && m.device_id !== params[Number(devMatch[1]) - 1]) continue;
          const whMatch = /webhook_id = \$(\d+)/.exec(s);
          if (whMatch && m.webhook_id !== params[Number(whMatch[1]) - 1]) continue;
          const beforeMatch = /received_at <= \$(\d+)/.exec(s);
          if (beforeMatch && m.received_at > Number(params[Number(beforeMatch[1]) - 1])) continue;
          messages.delete(id);
        }
        return;
      }
      if (s.startsWith('INSERT INTO mobile_assistant_commands')) {
        commands.set(String(params[0]), {
          id: String(params[0]),
          user_id: String(params[1]),
          device_id: String(params[2]),
          command: String(params[3]),
          payload_json: String(params[4]),
          status: String(params[5]),
          result_json: null,
          error_code: null,
          error_message: null,
          created_at: Number(params[6]),
          expires_at: Number(params[7]),
          completed_at: null,
        });
        return;
      }
      if (s.startsWith('UPDATE mobile_assistant_devices SET last_seen_at = $3')) {
        const d = devices.get(`${params[0]}:${params[1]}`);
        if (d) {
          d.last_seen_at = Number(params[2]);
          d.updated_at = Number(params[2]);
        }
      }
    },

    servers,
    sessions,
    devices,
    commands,
    webhooks,
    settings,
    messages,
    rules,
  };

  return db;
}

function createTestApp(db: ReturnType<typeof createFakeSmsDb>) {
  const app = new Hono<{
    Bindings: Env;
    Variables: { userId: string; role: string; authServerId?: string };
  }>();
  app.use('*', async (c, next) => {
    (c.env as unknown as Record<string, unknown>) = {
      DB: db as unknown as Database,
      JWT_SIGNING_KEY: JWT_SECRET,
      ENVIRONMENT: 'test',
    };
    await next();
  });
  app.route('/api/mobile-assistant', mobileAssistantRoutes);
  return app;
}

async function authHeader(userId: string) {
  const token = signJwt({ sub: userId, role: 'member', type: 'web' }, JWT_SECRET, 3600);
  return { Authorization: `Bearer ${token}` };
}

describe('mobile-assistant SMS routes & service', () => {
  beforeEach(() => {
    resetSmsWebhookRateLimitsForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('manages hashed webhooks, enforces 16KiB cap & rate limits, and isolates users', async () => {
    const db = createFakeSmsDb();
    const app = createTestApp(db);
    const alice = await authHeader('u-alice');
    const bob = await authHeader('u-bob');

    // Create webhook -> returns plaintext token once, stores only SHA-256 hash.
    const createRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.WEBHOOKS, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'iPhone Main', deviceLabel: 'iPhone 16' }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as {
      ok: boolean;
      webhook: { id: string; tokenPrefix: string; blockOtp: boolean };
      token: string;
      webhookUrl: string;
    };
    expect(created.ok).toBe(true);
    expect(created.token.startsWith('imsms_')).toBe(true);
    expect(created.webhookUrl).toContain(created.token);

    const stored = db.webhooks.get(created.webhook.id)!;
    expect(stored.token_hash).not.toBe(created.token);
    expect(stored.token_hash).toHaveLength(64);

    // List never returns plaintext token or hash.
    const listRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.WEBHOOKS, { headers: alice });
    const listBody = await listRes.text();
    expect(listBody).not.toContain(created.token);
    expect(listBody).not.toContain(stored.token_hash);

    // Cross-user access denied (404).
    const bobDel = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookById(created.webhook.id), {
      method: 'DELETE',
      headers: bob,
    });
    expect(bobDel.status).toBe(404);

    // Unauthenticated webhook ingest accepts bank SMS, filters OTP, dedups retry.
    const ts = 1_700_000_000_000;
    const bankRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(created.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: '95555', text: '【招商银行】入账50000.00元，余额120000.00元', receivedAt: ts }),
    });
    expect(bankRes.status).toBe(200);
    expect(await bankRes.json()).toMatchObject({ ok: true, accepted: 1, deduped: 0, filteredOtp: 0 });

    const dupRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(created.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '95555', body: '【招商银行】入账50000.00元，余额120000.00元', receivedAt: ts + 5_000 }),
    });
    expect(await dupRes.json()).toMatchObject({ ok: true, accepted: 0, deduped: 1 });

    const otpRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(created.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '95555', body: '您的登录验证码为 482910，5分钟内有效', receivedAt: ts + 10_000 }),
    });
    expect(await otpRes.json()).toMatchObject({ ok: true, accepted: 0, filteredOtp: 1 });

    // Oversized body (> 16 KiB) rejected with 413.
    const bigRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(created.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '95555', body: 'x'.repeat(MOBILE_ASSISTANT_SMS_LIMITS.MAX_WEBHOOK_BODY_BYTES + 10) }),
    });
    expect(bigRes.status).toBe(413);

    // Rotate invalidates old token.
    const rotRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookRotate(created.webhook.id), {
      method: 'POST',
      headers: alice,
    });
    expect(rotRes.status).toBe(200);
    const rotated = await rotRes.json() as { token: string };
    expect(rotated.token).not.toBe(created.token);

    const oldTokenRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(created.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '95555', body: '入账100元' }),
    });
    expect(oldTokenRes.status).toBe(404);

    // Disable blocks ingest (403).
    const disableRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookById(created.webhook.id), {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    const disabledIngest = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(rotated.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '95555', body: '入账100元' }),
    });
    expect(disabledIngest.status).toBe(403);

    // Re-enable and verify 60 req/min rate limit returns 429 on 61st request.
    await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookById(created.webhook.id), {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    resetSmsWebhookRateLimitsForTests();
    let lastStatus = 200;
    for (let i = 0; i < 61; i += 1) {
      const r = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(rotated.token), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sender: '95555', body: `msg-${i}` }),
      });
      lastStatus = r.status;
    }
    expect(lastStatus).toBe(429);
  });

  it('applies unified default, per-device, and webhook filter configs across ingest paths', async () => {
    const db = createFakeSmsDb();
    const app = createTestApp(db);
    const alice = await authHeader('u-alice');
    db.devices.set('u-alice:dev-1', {
      user_id: 'u-alice',
      device_id: 'dev-1',
      platform: 'android',
      device_name: 'Pixel 9',
      os_version: '16',
      capabilities_json: JSON.stringify({ sms: true }),
      push_token: null,
      push_bundle_id: null,
      cached_location_json: null,
      cached_location_at: null,
      last_seen_at: Date.now(),
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    // Set default user policy to whitelist (only 95555 or 取件码, deny 广告).
    const putDefault = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.FILTER, {
      method: 'PUT',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filterMode: 'whitelist',
        blockOtp: true,
        allowSenders: ['95555'],
        allowKeywords: ['取件码'],
        denySenders: [],
        denyKeywords: ['广告'],
      }),
    });
    expect(putDefault.status).toBe(200);

    // Webhook inheriting default enforces whitelist (+86 normalized) and deny keyword.
    const whCreate = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.WEBHOOKS, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Shortcut Default' }),
    });
    const wh = await whCreate.json() as { webhook: { id: string }; token: string };

    const whDrop = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(wh.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '10690000', body: '双十一促销优惠券' }),
    });
    expect(await whDrop.json()).toMatchObject({
      ok: true,
      accepted: 0,
      filteredByRule: 1,
      filteredReasons: { otp: 0, deny_sender: 0, deny_keyword: 0, whitelist_miss: 1 },
    });

    const whAllow = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(wh.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '+86 95555', body: '【招商银行】入账1000元' }),
    });
    expect(await whAllow.json()).toMatchObject({ ok: true, accepted: 1 });

    // Override webhook filter independently to blacklist denying sender 10086.
    const patchWh = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookById(wh.webhook.id), {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filterConfig: {
          filterMode: 'blacklist',
          blockOtp: true,
          allowSenders: [],
          allowKeywords: [],
          denySenders: ['10086'],
          denyKeywords: [],
        },
      }),
    });
    expect(patchWh.status).toBe(200);
    const whOverrideAllow = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(wh.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '10690000', body: '普通通知' }),
    });
    expect(await whOverrideAllow.json()).toMatchObject({ ok: true, accepted: 1 });
    const whOverrideDeny = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(wh.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '+86 10086', body: '话费提示' }),
    });
    expect(await whOverrideDeny.json()).toMatchObject({
      ok: true,
      accepted: 0,
      filteredByRule: 1,
      filteredReasons: { deny_sender: 1 },
    });

    // Re-set webhook filterConfig back to null -> inherits default whitelist again.
    const resetWhFilter = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookById(wh.webhook.id), {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filterConfig: null }),
    });
    expect(resetWhFilter.status).toBe(200);
    expect((await resetWhFilter.json() as { webhook: { filterConfig: unknown } }).webhook.filterConfig).toBeNull();
    const whInheritedDrop = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(wh.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '10690000', body: '普通通知2' }),
    });
    expect(await whInheritedDrop.json()).toMatchObject({
      ok: true,
      accepted: 0,
      filteredByRule: 1,
      filteredReasons: { whitelist_miss: 1 },
    });

    // Android batch ingest respects default whitelist & dedups push/pull.
    const ingestRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'dev-1',
        source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH,
        messages: [
          { sourceMsgId: 'm1', sender: '菜鸟驿站', body: '凭取件码 8-2-3041 取件' },
          { sourceMsgId: 'm2', sender: '95555', body: '取件码 1111 广告推送' },
          { sourceMsgId: 'm3', sender: '10691111', body: '无关短信' },
          { sourceMsgId: 'm4', sender: '95555', body: '您的登录验证码为 123456' },
        ],
      }),
    });
    expect(ingestRes.status).toBe(200);
    expect(await ingestRes.json()).toMatchObject({
      ok: true,
      accepted: 1,
      deduped: 0,
      filteredOtp: 1,
      filteredByRule: 2,
      filteredReasons: { otp: 1, deny_sender: 0, deny_keyword: 1, whitelist_miss: 1 },
    });

    // Pulling the exact same sourceMsgId dedups cleanly.
    const pullDup = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'dev-1',
        source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PULL,
        messages: [{ sourceMsgId: 'm1', sender: '菜鸟驿站', body: '凭取件码 8-2-3041 取件' }],
      }),
    });
    expect(await pullDup.json()).toMatchObject({ ok: true, accepted: 0, deduped: 1 });

    // Oversized batch > 100 rejected cleanly.
    const tooMany = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'dev-1',
        messages: Array.from({ length: 101 }, (_, i) => ({ sender: '95555', body: `b-${i}` })),
      }),
    });
    expect(tooMany.status).toBe(400);

    // Per-device override + inheritDefault reset.
    const putDev = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.FILTER, {
      method: 'PUT',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-1', filterMode: 'blacklist', blockOtp: false }),
    });
    expect(putDev.status).toBe(200);
    const devData = await putDev.json() as { deviceConfig: { filterMode: string }; effectiveConfig: { blockOtp: boolean } };
    expect(devData.deviceConfig.filterMode).toBe('blacklist');
    expect(devData.effectiveConfig.blockOtp).toBe(false);

    const resetDev = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.FILTER, {
      method: 'PUT',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-1', inheritDefault: true }),
    });
    expect(resetDev.status).toBe(200);
    const resetData = await resetDev.json() as { deviceConfig: unknown; effectiveConfig: { filterMode: string } };
    expect(resetData.deviceConfig).toBeNull();
    expect(resetData.effectiveConfig.filterMode).toBe('whitelist');

    // Authenticated iOS AppIntent ingest supports source='ios_shortcut' without deviceId or sourceMsgId,
    // dedups via normalized sender + minute bucket + body, and returns duplicates/filteredByFilter/maxSeq.
    const iosTs = 1_700_000_500_000;
    const iosFirst = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
        messages: [
          { sender: '+86 95555', body: '【招商银行】入账8800元', receivedAt: iosTs, deviceName: 'iPhone 16 Pro' },
          { sender: '10699999', body: '推广短信', receivedAt: iosTs },
        ],
      }),
    });
    expect(iosFirst.status).toBe(200);
    const iosFirstBody = await iosFirst.json() as {
      ok: boolean;
      accepted: number;
      duplicates: number;
      filteredOtp: number;
      filteredByFilter: number;
      maxSeq: number | null;
    };
    expect(iosFirstBody).toMatchObject({
      ok: true,
      accepted: 1,
      duplicates: 0,
      filteredOtp: 0,
      filteredByFilter: 1,
    });
    expect(typeof iosFirstBody.maxSeq).toBe('number');

    const iosDup = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
        messages: [
          { sender: '+86 95555', body: '【招商银行】入账8800元', receivedAt: iosTs + 5_000, deviceName: 'iPhone 16 Pro' },
        ],
      }),
    });
    expect(await iosDup.json()).toMatchObject({
      ok: true,
      accepted: 0,
      duplicates: 1,
      deduped: 1,
      filteredOtp: 0,
      filteredByFilter: 0,
      maxSeq: null,
    });
  });

  it('supports unified reads with cursor, live Android sync timeout fallback, delete, and rule dispatch', async () => {
    const db = createFakeSmsDb();
    const app = createTestApp(db);
    const alice = await authHeader('u-alice');
    db.servers.set('srv-1', { id: 'srv-1', user_id: 'u-alice' });
    db.sessions.set('srv-1:deck_finance_brain', { server_id: 'srv-1', name: 'deck_finance_brain', agent_type: 'codex-sdk' });
    db.sessions.set('srv-1:deck_shell', { server_id: 'srv-1', name: 'deck_shell', agent_type: 'shell' });
    db.devices.set('u-alice:dev-1', {
      user_id: 'u-alice',
      device_id: 'dev-1',
      platform: 'android',
      device_name: 'Pixel 9',
      os_version: '16',
      capabilities_json: JSON.stringify({ sms: true }),
      push_token: null,
      push_bundle_id: null,
      cached_location_json: null,
      cached_location_at: null,
      last_seen_at: Date.now(),
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    // Reject unsupported shell session target on SMS rules.
    const badRule = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.RULES, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Shell Rule',
        targetServerId: 'srv-1',
        targetSessionName: 'deck_shell',
        prompt: 'Do something',
      }),
    });
    expect(badRule.status).toBe(400);
    expect(await badRule.json()).toMatchObject({ errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST });

    // Create valid SMS rule targeting owned session.
    const dispatchSpy = vi.spyOn(WsBridge, 'dispatchInboundRouteClusterWithAck').mockResolvedValue(true);
    const ruleRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.RULES, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bank Cashflow',
        senderContains: '95555 95588',
        bodyContains: '入账 支出，转入\n转出,余额',
        targetServerId: 'srv-1',
        targetSessionName: 'deck_finance_brain',
        prompt: 'Log this inflow',
      }),
    });
    expect(ruleRes.status).toBe(201);
    const rule = (await ruleRes.json() as { rule: { id: string } }).rule;

    // Create webhook & ingest matching bank SMS twice -> dispatches ONCE.
    const whRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.WEBHOOKS, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bank Hook' }),
    });
    const whToken = (await whRes.json() as { token: string }).token;

    await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(whToken), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '+86 95555', body: '入账50000元', receivedAt: 1_700_000_000_000 }),
    });
    await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(whToken), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: '+86 95555', body: '入账50000元', receivedAt: 1_700_000_010_000 }),
    });
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(db.rules.get(rule.id)?.trigger_count).toBe(1);
    expect(db.rules.get(rule.id)?.last_status).toBe(MOBILE_ASSISTANT_SMS_RULE_STATUS.DISPATCHED);

    // Unified read + cursor pagination.
    const read1 = await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?source=all&limit=10`, { headers: alice });
    expect(read1.status).toBe(200);
    const body1 = await read1.json() as {
      messages: Array<{ id: string; seq: number }>;
      nextAfterSeq: number | null;
      liveSyncStatus: string;
    };
    expect(body1.messages).toHaveLength(1);
    expect(body1.liveSyncStatus).toBe(MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.SKIPPED);

    const readAfter = await app.request(
      `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?afterSeq=${body1.nextAfterSeq}`,
      { headers: alice },
    );
    expect((await readAfter.json() as { messages: unknown[] }).messages).toHaveLength(0);

    // Live sync with Android timeout gracefully falls back to stored messages.
    const liveTimeout = await app.request(
      `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?syncLive=1&timeoutMs=2000`,
      { headers: alice },
    );
    const liveBody = await liveTimeout.json() as { liveSyncStatus: string; messages: unknown[] };
    expect(liveBody.liveSyncStatus).toBe(MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.TIMEOUT);
    expect(liveBody.messages).toHaveLength(1);

    // Confirm command was queued with SMS_LIST.
    const queuedCommands = Array.from(db.commands.values()).map((c) => c.command);
    expect(queuedCommands).toContain(MOBILE_ASSISTANT_COMMAND.SMS_LIST);

    // Live sync with Android returning SMS messages backfills them into unified inbox.
    const liveSuccessPromise = app.request(
      `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?syncLive=1&deviceId=dev-1&timeoutMs=5000`,
      { headers: alice },
    );
    await vi.waitFor(() => {
      expect(Array.from(db.commands.values()).filter((c) => c.status === 'pending').length).toBeGreaterThanOrEqual(1);
    });
    const pendingCmd = Array.from(db.commands.values()).find((c) => c.status === 'pending')!;
    await publishMobileAssistantCommandResult({
      commandId: String(pendingCmd.id),
      userId: 'u-alice',
      deviceId: 'dev-1',
      ok: true,
      data: {
        messages: [
          { sourceMsgId: 'live-1', sender: '菜鸟驿站', body: '凭取件码 6-1-1002 取件', receivedAt: 1_700_000_200_000 },
          { sourceMsgId: 'live-otp', sender: '95555', body: '您的验证码是 654321，5分钟内有效', receivedAt: 1_700_000_205_000 },
        ],
      },
      completedAt: Date.now(),
    });
    const liveSuccessRes = await liveSuccessPromise;
    expect(liveSuccessRes.status).toBe(200);
    const liveSuccessBody = await liveSuccessRes.json() as {
      liveSyncStatus: string;
      liveSyncedCount: number;
      messages: Array<{ sourceMsgId: string | null; sender: string }>;
    };
    expect(liveSuccessBody.liveSyncStatus).toBe(MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.SYNCED);
    expect(liveSuccessBody.liveSyncedCount).toBe(1);
    expect(liveSuccessBody.messages.some((m) => m.sourceMsgId === 'live-1')).toBe(true);
    expect(liveSuccessBody.messages.some((m) => m.sourceMsgId === 'live-otp')).toBe(false);

    // Single delete removes the original webhook message and verify remaining count.
    const delRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.messageById(body1.messages[0]!.id), {
      method: 'DELETE',
      headers: alice,
    });
    expect(delRes.status).toBe(200);
    const readAfterDel = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES, { headers: alice });
    const afterDelMsgs = (await readAfterDel.json() as { messages: Array<{ id: string }> }).messages;
    expect(afterDelMsgs.some((m) => m.id === body1.messages[0]!.id)).toBe(false);
    expect(afterDelMsgs).toHaveLength(1);

    // Bulk clear removes the remaining backfilled message.
    const clearRes = await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?deviceId=dev-1`, {
      method: 'DELETE',
      headers: alice,
    });
    expect(clearRes.status).toBe(200);
    const readEmpty = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES, { headers: alice });
    expect((await readEmpty.json() as { messages: unknown[] }).messages).toHaveLength(0);

    // Keep unused import check satisfied by exercising devices path cleanly.
    const devsRes = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES, { headers: alice });
    expect(devsRes.status).toBe(200);
  });

  it('scans past sparse OTP/non-matching batches in both ascending cursor and descending reads', async () => {
    const db = createFakeSmsDb();
    const app = createTestApp(db);
    const alice = await authHeader('u-alice');

    // Insert 60 OTP messages followed by 2 matching bank messages (and 5 more OTPs after).
    const baseTs = 1_700_100_000_000;
    const insertMsg = async (seq: number, sender: string, body: string, receivedAt: number) => {
      db.messages.set(`sparse-${seq}`, {
        seq,
        id: `sparse-${seq}`,
        user_id: 'u-alice',
        source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
        device_id: null,
        device_name: 'iPhone',
        webhook_id: 'wh-1',
        source_msg_id: null,
        dedup_hash: `hash-${seq}`,
        sender,
        body,
        received_at: receivedAt,
        created_at: receivedAt,
      });
    };

    // First 3 messages are OTPs / non-matching, 4th and 5th match (reproduces Round 1 auditor counterexample).
    for (let i = 1; i <= 55; i += 1) {
      await insertMsg(i, 'Service', `Your verification code is ${String(100000 + i)}`, baseTs + i * 1_000);
    }
    await insertMsg(56, '95555', '【招商银行】入账100.00元', baseTs + 56_000);
    await insertMsg(57, '95555', '【招商银行】入账200.00元', baseTs + 57_000);
    for (let i = 58; i <= 120; i += 1) {
      await insertMsg(i, 'Pay', `Your payment verification code is ${String(10 + (i % 89))}X4A9`, baseTs + i * 1_000);
    }

    // Ascending cursor sync (afterSeq=0, limit=1) MUST scan past 55 OTPs, return seq=56 with nextAfterSeq=56.
    const asc1 = await app.request(
      `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?afterSeq=0&limit=1&sender=95555&query=${encodeURIComponent('入账')}`,
      { headers: alice },
    );
    expect(asc1.status).toBe(200);
    const asc1Body = await asc1.json() as { messages: Array<{ seq: number; body: string }>; nextAfterSeq: number | null };
    expect(asc1Body.messages.map((m) => m.seq)).toEqual([56]);
    expect(asc1Body.nextAfterSeq).toBe(56);

    // Retry from nextAfterSeq=56 MUST return seq=57 (never skips match 2).
    const asc2 = await app.request(
      `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?afterSeq=56&limit=1&sender=95555&query=${encodeURIComponent('入账')}`,
      { headers: alice },
    );
    const asc2Body = await asc2.json() as { messages: Array<{ seq: number }>; nextAfterSeq: number | null };
    expect(asc2Body.messages.map((m) => m.seq)).toEqual([57]);
    expect(asc2Body.nextAfterSeq).toBe(57);

    // Tail full of OTPs exhausts table and advances cursor cleanly to 120 without infinite re-scan.
    const asc3 = await app.request(
      `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?afterSeq=57&limit=1&sender=95555&query=${encodeURIComponent('入账')}`,
      { headers: alice },
    );
    const asc3Body = await asc3.json() as { messages: Array<{ seq: number }>; nextAfterSeq: number | null };
    expect(asc3Body.messages).toHaveLength(0);
    expect(asc3Body.nextAfterSeq).toBe(120);

    // Descending (no afterSeq) read MUST scan past the 63 newer OTPs and still return seq=57, 56.
    const desc = await app.request(
      `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?limit=2&sender=95555&query=${encodeURIComponent('入账')}`,
      { headers: alice },
    );
    expect(desc.status).toBe(200);
    const descBody = await desc.json() as { messages: Array<{ seq: number }>; nextAfterSeq: number | null };
    expect(descBody.messages.map((m) => m.seq)).toEqual([57, 56]);
    expect(descBody.nextAfterSeq).toBe(57);

    // Explicit includeOtp=true returns newest OTPs including alphanumeric payment code.
    const withOtp = await app.request(
      `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?limit=2&includeOtp=true`,
      { headers: alice },
    );
    const withOtpBody = await withOtp.json() as { messages: Array<{ seq: number }> };
    expect(withOtpBody.messages.map((m) => m.seq)).toEqual([120, 119]);
  });

  it('preserves quoted multi-word phrases across DB save/reload for default, device, and webhook filters', async () => {
    const db = createFakeSmsDb();
    const app = createTestApp(db);
    const alice = await authHeader('u-alice');
    db.devices.set('u-alice:dev-q', {
      user_id: 'u-alice',
      device_id: 'dev-q',
      platform: 'android',
      device_name: 'Pixel Q',
      os_version: '16',
      capabilities_json: JSON.stringify({ sms: true }),
      push_token: null,
      push_bundle_id: null,
      cached_location_json: null,
      cached_location_at: null,
      last_seen_at: Date.now(),
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    // 1. Default whitelist filter with quoted phrase "bank alert".
    const putDef = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.FILTER, {
      method: 'PUT',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filterMode: 'whitelist',
        blockOtp: true,
        allowKeywords: '"bank alert"',
      }),
    });
    expect(putDef.status).toBe(200);
    const getDef = await (await app.request(MOBILE_ASSISTANT_SMS_API_PATH.FILTER, { headers: alice })).json() as {
      defaultConfig: { allowKeywords: string[] };
    };
    expect(getDef.defaultConfig.allowKeywords).toEqual(['bank alert']);

    // Default inherited webhook rejects single word "sale alert", accepts full phrase "bank alert".
    const whCreate = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.WEBHOOKS, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Phrase Inherit' }),
    });
    const wh = await whCreate.json() as { webhook: { id: string }; token: string };

    expect(await (await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(wh.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: 'Shop', body: 'sale alert today' }),
    })).json()).toMatchObject({ ok: true, accepted: 0, filteredReasons: { whitelist_miss: 1 } });

    expect(await (await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(wh.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: 'Bank', body: 'Your bank alert arrived' }),
    })).json()).toMatchObject({ ok: true, accepted: 1 });

    // 2. Per-device blacklist override with quoted phrase "free gift".
    const putDev = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.FILTER, {
      method: 'PUT',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'dev-q',
        filterMode: 'blacklist',
        blockOtp: true,
        denyKeywords: '"free gift"',
      }),
    });
    expect(putDev.status).toBe(200);
    const getDev = await (await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.FILTER}?deviceId=dev-q`, { headers: alice })).json() as {
      deviceConfig: { denyKeywords: string[] };
    };
    expect(getDev.deviceConfig.denyKeywords).toEqual(['free gift']);

    const devIngest = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'dev-q',
        source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH,
        messages: [
          { sourceMsgId: 'q1', sender: 'Shop', body: 'gift box delivered' },
          { sourceMsgId: 'q2', sender: 'Promo', body: 'claim free gift now' },
        ],
      }),
    });
    expect(await devIngest.json()).toMatchObject({
      ok: true,
      accepted: 1,
      filteredByFilter: 1,
      filteredReasons: { deny_keyword: 1 },
    });

    // 3. Webhook-specific whitelist override with quoted phrase + blockOtp-only PATCH must preserve phrase.
    const patchWh = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookById(wh.webhook.id), {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filterConfig: {
          filterMode: 'whitelist',
          blockOtp: true,
          allowKeywords: '"wire transfer"',
        },
      }),
    });
    expect(patchWh.status).toBe(200);
    await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookById(wh.webhook.id), {
      method: 'PATCH',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockOtp: false }),
    });
    const listWh = await (await app.request(MOBILE_ASSISTANT_SMS_API_PATH.WEBHOOKS, { headers: alice })).json() as {
      webhooks: Array<{ id: string; filterConfig: { allowKeywords: string[]; blockOtp: boolean } }>;
    };
    const updatedWh = listWh.webhooks.find((w) => w.id === wh.webhook.id)!;
    expect(updatedWh.filterConfig.allowKeywords).toEqual(['wire transfer']);
    expect(updatedWh.filterConfig.blockOtp).toBe(false);

    expect(await (await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(wh.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: 'Shop', body: 'transfer complete' }),
    })).json()).toMatchObject({ ok: true, accepted: 0, filteredReasons: { whitelist_miss: 1 } });

    expect(await (await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(wh.token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: 'Bank', body: 'Incoming wire transfer received' }),
    })).json()).toMatchObject({ ok: true, accepted: 1 });
  });
});
