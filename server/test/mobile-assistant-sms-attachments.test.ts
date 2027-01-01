import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_SMS_API_PATH,
  MOBILE_ASSISTANT_SMS_CLUSTER_MAX_ENVELOPE_BYTES,
  MOBILE_ASSISTANT_SMS_LIMITS,
  MOBILE_ASSISTANT_SMS_SOURCE,
} from '../../shared/mobile-assistant-sms.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { mobileAssistantRoutes } from '../src/routes/mobile-assistant.js';
import { signJwt } from '../src/security/crypto.js';
import {
  registerMobileAssistantSmsBlobStorage,
} from '../src/services/mobile-assistant-sms-attachments.js';
import { resetSmsWebhookRateLimitsForTests } from '../src/services/mobile-assistant-sms.js';
import { createBlobStorageService } from '../src/storage/blob-storage.js';
import { WsBridge } from '../src/ws/bridge.js';

const JWT_SECRET = 'test-sms-att-jwt-secret-0123456789abcdef';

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

interface AttachmentRow {
  id: string;
  user_id: string;
  message_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  storage_backend: string;
  storage_key: string;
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

function createFakeSmsAttachmentDb() {
  const servers = new Map<string, { id: string; user_id: string }>();
  const sessions = new Map<string, { server_id: string; name: string; agent_type: string }>();
  const webhooks = new Map<string, WebhookRow>();
  const messages = new Map<string, MessageRow>();
  const attachments = new Map<string, AttachmentRow>();
  const rules = new Map<string, RuleRow>();
  const settings = new Map<string, { filter_config_json: string }>();
  let nextSeq = 1;
  let failNextAttachmentInsert = false;
  let failNextCommit = false;
  const advisoryLockChains = new Map<string, Promise<void>>();

  const acquireAdvisoryLock = async (lockKey: string, heldLocks: Array<() => void>): Promise<void> => {
    const prev = advisoryLockChains.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => next);
    advisoryLockChains.set(lockKey, chain);
    heldLocks.push(() => {
      release();
      if (advisoryLockChains.get(lockKey) === chain) {
        advisoryLockChains.delete(lockKey);
      }
    });
    await prev;
  };

  const makeHandle = (
    msgStore: Map<string, MessageRow>,
    attStore: Map<string, AttachmentRow>,
    allocSeq: () => number,
    isTx: boolean,
    heldLocks: Array<() => void> = [],
  ) => ({
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('pg_advisory_xact_lock')) {
        if (isTx) {
          const lockKey = String(params[0] ?? 'global');
          await acquireAdvisoryLock(lockKey, heldLocks);
        }
        return { pg_advisory_xact_lock: '' } as T;
      }
      if (s.includes('FROM users')) {
        return [{ id: String(params[0] ?? 'u-alice'), status: 'active', role: 'member' }] as T[];
      }
      if (s.includes('FROM mobile_assistant_sms_rules WHERE user_id = $1 AND enabled = TRUE')) {
        return Array.from(rules.values()).filter((r) => r.user_id === params[0] && r.enabled) as T[];
      }
      if (s.includes('FROM mobile_assistant_sms_attachments WHERE user_id = $1 AND message_id = ANY($2)')) {
        const userId = String(params[0]);
        const msgIds = new Set((params[1] as string[]) ?? []);
        return Array.from(attStore.values())
          .filter((a) => a.user_id === userId && msgIds.has(a.message_id))
          .sort((a, b) => (a.created_at - b.created_at) || a.id.localeCompare(b.id)) as T[];
      }
      if (s.startsWith('SELECT id FROM mobile_assistant_sms_messages WHERE user_id = $1 ORDER BY received_at DESC, seq DESC OFFSET $2')) {
        const userId = String(params[0]);
        const offset = Number(params[1]);
        return Array.from(msgStore.values())
          .filter((m) => m.user_id === userId)
          .sort((a, b) => (b.received_at - a.received_at) || (b.seq - a.seq))
          .slice(offset)
          .map((m) => ({ id: m.id })) as T[];
      }
      if (s.startsWith('SELECT id FROM mobile_assistant_sms_messages WHERE')) {
        const userId = String(params[0]);
        const rows = Array.from(msgStore.values()).filter((m) => {
          if (m.user_id !== userId) return false;
          const devMatch = /device_id = \$(\d+)/.exec(s);
          if (devMatch && m.device_id !== params[Number(devMatch[1]) - 1]) return false;
          const whMatch = /webhook_id = \$(\d+)/.exec(s);
          if (whMatch && m.webhook_id !== params[Number(whMatch[1]) - 1]) return false;
          const beforeMatch = /received_at <= \$(\d+)/.exec(s);
          if (beforeMatch && m.received_at > Number(params[Number(beforeMatch[1]) - 1])) return false;
          return true;
        });
        return rows.map((m) => ({ id: m.id })) as T[];
      }
      if (s.includes('FROM mobile_assistant_sms_messages WHERE')) {
        let rows = Array.from(msgStore.values()).filter((m) => m.user_id === params[0]);
        const seqMatch = /seq > \$(\d+)/.exec(s);
        if (seqMatch) rows = rows.filter((m) => m.seq > Number(params[Number(seqMatch[1]) - 1]));
        const descMatch = /\(received_at < \$(\d+) OR \(received_at = \$\1 AND seq < \$(\d+)\)\)/.exec(s);
        if (descMatch) {
          const rVal = Number(params[Number(descMatch[1]) - 1]);
          const sVal = Number(params[Number(descMatch[2]) - 1]);
          rows = rows.filter((m) => m.received_at < rVal || (m.received_at === rVal && m.seq < sVal));
        }
        rows.sort((a, b) => (s.includes('ORDER BY seq ASC') ? a.seq - b.seq : (b.received_at - a.received_at) || (b.seq - a.seq)));
        const limMatch = /LIMIT \$(\d+)/.exec(s);
        return rows.slice(0, limMatch ? Number(params[Number(limMatch[1]) - 1]) : 100) as T[];
      }
      return [];
    },

    async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('pg_advisory_xact_lock')) {
        if (isTx) {
          const lockKey = String(params[0] ?? 'global');
          await acquireAdvisoryLock(lockKey, heldLocks);
        }
        return { pg_advisory_xact_lock: '' } as T;
      }
      if (s.includes('FROM users')) {
        return { id: String(params[0] ?? 'u-alice'), status: 'active', role: 'member' } as T;
      }
      if (s.includes('FROM servers WHERE id = $1 AND user_id = $2')) {
        const srv = servers.get(String(params[0]));
        return (srv && srv.user_id === params[1] ? srv : null) as T | null;
      }
      if (s.includes('FROM sessions WHERE')) {
        return (sessions.get(`${params[0]}:${params[1]}`) ?? null) as T | null;
      }
      if (s.includes('FROM sub_sessions WHERE')) return null;
      if (s.includes('SELECT COUNT(*) AS cnt FROM mobile_assistant_sms_webhooks')) {
        return { cnt: Array.from(webhooks.values()).filter((w) => w.user_id === params[0]).length } as T;
      }
      if (s.includes('SELECT COUNT(*) AS cnt FROM mobile_assistant_sms_rules')) {
        return { cnt: Array.from(rules.values()).filter((r) => r.user_id === params[0]).length } as T;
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
      if (s.includes('FROM mobile_assistant_sms_attachments WHERE id = $1 AND user_id = $2')) {
        const a = attStore.get(String(params[0]));
        return (a && a.user_id === params[1] ? a : null) as T | null;
      }
      if (s.startsWith('SELECT id FROM mobile_assistant_sms_messages WHERE id = $1 AND user_id = $2')) {
        const m = msgStore.get(String(params[0]));
        return (m && m.user_id === params[1] ? { id: m.id } : null) as T | null;
      }
      if (s.startsWith('INSERT INTO mobile_assistant_sms_messages')) {
        const userId = String(params[1]);
        const dedupHash = String(params[7]);
        const dup = Array.from(msgStore.values()).find((m) => m.user_id === userId && m.dedup_hash === dedupHash);
        if (dup) return null;
        const row: MessageRow = {
          seq: allocSeq(),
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
        msgStore.set(row.id, row);
        return { ...row } as T;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_messages WHERE id = $1 AND user_id = $2')) {
        const m = msgStore.get(String(params[0]));
        if (!m || m.user_id !== params[1]) return null;
        msgStore.delete(m.id);
        for (const [aid, att] of attStore) {
          if (att.message_id === m.id) attStore.delete(aid);
        }
        return { id: m.id } as T;
      }
      if (s.includes('FROM mobile_assistant_sms_rules WHERE id = $1 AND user_id = $2')) {
        const r = rules.get(String(params[0]));
        return (r && r.user_id === params[1] ? r : null) as T | null;
      }
      return null;
    },

    async execute(sql: string, params: unknown[] = []): Promise<void> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('INSERT INTO mobile_assistant_sms_webhooks')) {
        webhooks.set(String(params[0]), {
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
        });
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
      if (s.startsWith('INSERT INTO mobile_assistant_sms_attachments')) {
        if (failNextAttachmentInsert) {
          failNextAttachmentInsert = false;
          throw new Error('simulated_db_insert_failure');
        }
        attStore.set(String(params[0]), {
          id: String(params[0]),
          user_id: String(params[1]),
          message_id: String(params[2]),
          filename: String(params[3]),
          mime_type: String(params[4]),
          size_bytes: Number(params[5]),
          sha256: String(params[6]),
          storage_backend: String(params[7]),
          storage_key: String(params[8]),
          created_at: Number(params[9]),
        });
        return;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_attachments WHERE id = $1 AND user_id = $2')) {
        const att = attStore.get(String(params[0]));
        if (att && att.user_id === params[1]) attStore.delete(att.id);
        return;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_messages WHERE id = $1 AND user_id = $2')) {
        const m = msgStore.get(String(params[0]));
        if (m && m.user_id === params[1]) {
          msgStore.delete(m.id);
          for (const [aid, att] of attStore) {
            if (att.message_id === m.id) attStore.delete(aid);
          }
        }
        return;
      }
      if (s.startsWith('DELETE FROM mobile_assistant_sms_messages WHERE user_id = $1 AND id = ANY($2)')) {
        const userId = String(params[0]);
        const ids = new Set((params[1] as string[]) ?? []);
        for (const id of ids) {
          const m = msgStore.get(id);
          if (m && m.user_id === userId) {
            msgStore.delete(id);
            for (const [aid, att] of attStore) {
              if (att.message_id === id) attStore.delete(aid);
            }
          }
        }
        return;
      }
      if (s.startsWith('INSERT INTO mobile_assistant_sms_rules')) {
        rules.set(String(params[0]), {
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
        });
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
      if (s.startsWith('INSERT INTO mobile_assistant_sms_settings')) {
        settings.set(`${params[0]}:${params[1]}`, { filter_config_json: String(params[3]) });
      }
    },

    async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      if (isTx) return fn(this as unknown as Database);
      // Snapshot-isolated staged maps emulate PostgreSQL READ COMMITTED visibility:
      // concurrent reads and deletes never see uncommitted rows until COMMIT succeeds.
      const stagedMessages = new Map(Array.from(msgStore.entries()).map(([k, v]) => [k, { ...v }]));
      const stagedAttachments = new Map(Array.from(attStore.entries()).map(([k, v]) => [k, { ...v }]));
      const insertedMsgIds: string[] = [];
      const deletedMsgIds: string[] = [];
      const insertedAttIds: string[] = [];
      const deletedAttIds: string[] = [];

      const txHeldLocks: Array<() => void> = [];
      const txHandle = makeHandle(stagedMessages, stagedAttachments, () => nextSeq++, true, txHeldLocks);
      const origQueryOne = txHandle.queryOne.bind(txHandle);
      const origExecute = txHandle.execute.bind(txHandle);
      txHandle.queryOne = async <R>(sql: string, params: unknown[] = []): Promise<R | null> => {
        const res = await origQueryOne<R>(sql, params);
        const s = sql.replace(/\s+/g, ' ').trim();
        if (res && s.startsWith('INSERT INTO mobile_assistant_sms_messages')) {
          insertedMsgIds.push(String((res as { id: string }).id));
        }
        if (res && s.startsWith('DELETE FROM mobile_assistant_sms_messages WHERE id = $1 AND user_id = $2')) {
          deletedMsgIds.push(String((res as { id: string }).id));
        }
        return res;
      };
      txHandle.execute = async (sql: string, params: unknown[] = []): Promise<void> => {
        await origExecute(sql, params);
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('INSERT INTO mobile_assistant_sms_attachments')) {
          insertedAttIds.push(String(params[0]));
        }
        if (s.startsWith('DELETE FROM mobile_assistant_sms_attachments WHERE id = $1 AND user_id = $2')) {
          deletedAttIds.push(String(params[0]));
        }
        if (s.startsWith('DELETE FROM mobile_assistant_sms_messages WHERE user_id = $1 AND id = ANY($2)')) {
          for (const id of (params[1] as string[]) ?? []) deletedMsgIds.push(id);
        }
      };

      try {
        const result = await fn(txHandle as unknown as Database);
        if (failNextCommit) {
          failNextCommit = false;
          throw new Error('simulated_db_commit_failure');
        }

        for (const id of deletedMsgIds) {
          msgStore.delete(id);
          for (const [aid, att] of attStore) {
            if (att.message_id === id) attStore.delete(aid);
          }
        }
        for (const id of deletedAttIds) attStore.delete(id);
        for (const id of insertedMsgIds) {
          const row = stagedMessages.get(id);
          if (row) msgStore.set(id, row);
        }
        for (const id of insertedAttIds) {
          const row = stagedAttachments.get(id);
          if (row) attStore.set(id, row);
        }
        return result;
      } finally {
        for (const release of txHeldLocks) release();
      }
    },
  });

  const db = {
    ...makeHandle(messages, attachments, () => nextSeq++, false),
    servers,
    sessions,
    webhooks,
    messages,
    attachments,
    rules,
    settings,
    setNextSeq(seq: number) {
      nextSeq = seq;
    },
    failNextAttachmentInsert() {
      failNextAttachmentInsert = true;
    },
    failNextCommit() {
      failNextCommit = true;
    },
  };

  return db;
}

function createTestApp(db: ReturnType<typeof createFakeSmsAttachmentDb>) {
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

function authHeader(userId: string) {
  const token = signJwt({ sub: userId, role: 'member', type: 'web' }, JWT_SECRET, 3600);
  return { Authorization: `Bearer ${token}` };
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await listFilesRecursive(full));
      else out.push(full);
    }
    return out;
  } catch {
    return [];
  }
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const PDF_BYTES_A = Buffer.from('%PDF-1.7\n1 0 obj\n(invoice A)\nendobj\n%%EOF\n');
const PDF_BYTES_B = Buffer.from('%PDF-1.7\n1 0 obj\n(invoice B)\nendobj\n%%EOF\n');
const HTML_BYTES = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>');
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

describe('mobile-assistant SMS attachments & multipart ingest', () => {
  let blobDir: string;

  beforeEach(async () => {
    resetSmsWebhookRateLimitsForTests();
    blobDir = await fs.mkdtemp(path.join(os.tmpdir(), 'imcodes-sms-att-test-'));
    // Real LocalBlobStorageDriver exercises assertValidBlobKey + 2-segment STORAGE_KEY_RE.
    registerMobileAssistantSmsBlobStorage(
      createBlobStorageService({ defaultBackend: 'local', localRootDir: blobDir }),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    registerMobileAssistantSmsBlobStorage(null);
    await fs.rm(blobDir, { recursive: true, force: true });
  });

  it('ingests standalone files (empty body) via multipart ingest & webhook, triggers filename rule, dedups properly, and hydrates reads', async () => {
    const db = createFakeSmsAttachmentDb();
    const app = createTestApp(db);
    const alice = authHeader('u-alice');
    db.servers.set('srv-1', { id: 'srv-1', user_id: 'u-alice' });
    db.sessions.set('srv-1:deck_finance_brain', { server_id: 'srv-1', name: 'deck_finance_brain', agent_type: 'codex-sdk' });

    const dispatchSpy = vi.spyOn(WsBridge, 'dispatchInboundRouteClusterWithAck').mockResolvedValue(true);

    const ruleRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.RULES, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Invoice Receiver',
        bodyContains: 'invoice',
        targetServerId: 'srv-1',
        targetSessionName: 'deck_finance_brain',
        prompt: 'Record this PDF invoice',
      }),
    });
    expect(ruleRes.status).toBe(201);

    const ts = 1_700_200_000_000;
    // 1. Multipart /ingest with empty body + PDF file named with digits (must NOT be classified as OTP).
    const formA = new FormData();
    formA.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    formA.set('sender', 'Finance Dept');
    formA.set('body', '');
    formA.set('receivedAt', String(ts));
    formA.append('attachments', new File([PDF_BYTES_A], 'invoice-654321.pdf', { type: 'application/pdf' }));
    const resA = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: alice,
      body: formA,
    });
    expect(resA.status).toBe(200);
    expect(await resA.json()).toMatchObject({
      ok: true,
      accepted: 1,
      attachmentsAccepted: 1,
      duplicates: 0,
      filteredOtp: 0,
      rulesTriggered: 1,
      rulesDispatched: 1,
    });

    // Verify rule dispatch envelope stays bounded and advertises mobile_sms_read({ attachmentId }).
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const sentPayload = dispatchSpy.mock.calls[0]![1];
    expect(Buffer.byteLength(sentPayload, 'utf8')).toBeLessThanOrEqual(MOBILE_ASSISTANT_SMS_CLUSTER_MAX_ENVELOPE_BYTES);
    expect(sentPayload).toContain('mobile_sms_read({ attachmentId:');
    expect(sentPayload).toContain('invoice-654321.pdf');

    // 2. Retrying the exact same empty-body file within the same minute MUST dedup and write 0 new blobs.
    const filesBeforeDup = await listFilesRecursive(blobDir);
    expect(filesBeforeDup).toHaveLength(1);
    const formADup = new FormData();
    formADup.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    formADup.set('sender', 'Finance Dept');
    formADup.set('body', '');
    formADup.set('receivedAt', String(ts + 5_000));
    formADup.append('file', new File([PDF_BYTES_A], 'invoice-654321.pdf', { type: 'application/pdf' }));
    const resADup = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: alice,
      body: formADup,
    });
    expect(await resADup.json()).toMatchObject({ ok: true, accepted: 0, attachmentsAccepted: 0, duplicates: 1 });
    expect(await listFilesRecursive(blobDir)).toHaveLength(1);

    // 3. Different empty-body file within the same minute MUST NOT collide on dedup!
    const formB = new FormData();
    formB.set('payload', JSON.stringify({
      source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
      messages: [{ sender: 'Finance Dept', body: '', receivedAt: ts + 10_000 }],
    }));
    formB.append('files', new File([PDF_BYTES_B], 'invoice-654322.pdf', { type: 'application/pdf' }));
    const resB = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: alice,
      body: formB,
    });
    expect(await resB.json()).toMatchObject({ ok: true, accepted: 1, attachmentsAccepted: 1, duplicates: 0 });
    expect(await listFilesRecursive(blobDir)).toHaveLength(2);

    // 4. Multipart webhook upload (empty body + PNG photo + traversal filename sanitized).
    const whCreate = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.WEBHOOKS, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Shortcut Media' }),
    });
    const whToken = (await whCreate.json() as { token: string }).token;
    const whForm = new FormData();
    whForm.set('from', 'iPhone');
    whForm.set('text', '');
    whForm.append('file', new File([PNG_BYTES], '../../etc/receipt.png', { type: 'image/png' }));
    const whRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(whToken), {
      method: 'POST',
      body: whForm,
    });
    expect(whRes.status).toBe(200);
    expect(await whRes.json()).toMatchObject({ ok: true, accepted: 1, attachmentsAccepted: 1 });

    // 5. GET /sms/messages hydrates attachments and query matches standalone filename.
    const listRes = await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?query=receipt.png`, { headers: alice });
    const listBody = await listRes.json() as {
      messages: Array<{ body: string; attachments?: Array<{ id: string; filename: string; mimeType: string; downloadPath: string }> }>;
    };
    expect(listBody.messages).toHaveLength(1);
    expect(listBody.messages[0]!.body).toBe('');
    expect(listBody.messages[0]!.attachments).toHaveLength(1);
    const pngAtt = listBody.messages[0]!.attachments![0]!;
    expect(pngAtt.filename).toBe('receipt.png');
    expect(pngAtt.mimeType).toBe('image/png');
    expect(pngAtt.downloadPath).toBe(MOBILE_ASSISTANT_SMS_API_PATH.attachmentById(pngAtt.id));

    // Verify 2-segment blob key invariant on disk (smsatt_<16hex>/<smsatt_24hex>).
    const storedAttRow = db.attachments.get(pngAtt.id)!;
    expect(storedAttRow.storage_key).toMatch(/^smsatt_[a-f0-9]{16}\/smsatt_[a-f0-9]{24}$/);
  });

  it('enforces safe attachment delivery headers, cross-user 404, size/count bounds, zero orphan blobs on filter/rollback, and delete/prune cleanup', async () => {
    const db = createFakeSmsAttachmentDb();
    const app = createTestApp(db);
    const alice = authHeader('u-alice');
    const bob = authHeader('u-bob');

    // Upload spoofed HTML (claiming image/png) + SVG + PNG.
    const form = new FormData();
    form.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    form.set('sender', 'Tester');
    form.set('body', 'Mixed uploads');
    form.append('attachments', new File([HTML_BYTES], 'page.png', { type: 'image/png' }));
    form.append('attachments', new File([SVG_BYTES], 'vector.svg', { type: 'image/svg+xml' }));
    form.append('attachments', new File([PNG_BYTES], 'photo.png', { type: 'image/png' }));
    const uploadRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: alice,
      body: form,
    });
    expect(uploadRes.status).toBe(200);
    expect(await uploadRes.json()).toMatchObject({ ok: true, accepted: 1, attachmentsAccepted: 3 });

    const allAtts = Array.from(db.attachments.values());
    const htmlAtt = allAtts.find((a) => a.filename === 'page.png')!;
    const svgAtt = allAtts.find((a) => a.filename === 'vector.svg')!;
    const pngAtt = allAtts.find((a) => a.filename === 'photo.png')!;

    // Spoofed HTML MUST sniff as text/html and force Content-Disposition: attachment + nosniff + sandbox CSP.
    const htmlDl = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.attachmentById(htmlAtt.id), { headers: alice });
    expect(htmlDl.status).toBe(200);
    expect(htmlDl.headers.get('content-type')).toBe('text/html');
    expect(htmlDl.headers.get('content-disposition')).toMatch(/^attachment;/i);
    expect(htmlDl.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlDl.headers.get('content-security-policy')).toContain('sandbox');
    expect(htmlDl.headers.get('cache-control')).toBe('private, no-store');

    const svgDl = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.attachmentById(svgAtt.id), { headers: alice });
    expect(svgDl.status).toBe(200);
    expect(svgDl.headers.get('content-type')).toBe('image/svg+xml');
    expect(svgDl.headers.get('content-disposition')).toMatch(/^attachment;/i);
    expect(svgDl.headers.get('x-content-type-options')).toBe('nosniff');

    const pngDl = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.attachmentById(pngAtt.id), { headers: alice });
    expect(pngDl.status).toBe(200);
    expect(pngDl.headers.get('content-disposition')).toMatch(/^inline;/i);
    expect(pngDl.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await pngDl.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

    // Cross-user download MUST return 404; traversal ID returns 400.
    const bobDl = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.attachmentById(pngAtt.id), { headers: bob });
    expect(bobDl.status).toBe(404);
    const traversalDl = await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES.replace('/messages', '/attachments')}/${encodeURIComponent('../etc/passwd')}`, { headers: alice });
    expect(traversalDl.status).toBe(400);

    // Empty body with 0 attachments MUST still return 400.
    const emptyJson = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT, messages: [{ sender: 'A', body: '' }] }),
    });
    expect(emptyJson.status).toBe(400);

    const filesNow = await listFilesRecursive(blobDir);
    expect(filesNow).toHaveLength(3);

    // Filtered OTP message with attachment writes 0 blobs.
    const otpForm = new FormData();
    otpForm.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    otpForm.set('sender', 'Bank');
    otpForm.set('body', '您的登录验证码为 482910，5分钟内有效');
    otpForm.append('file', new File([PDF_BYTES_A], 'otp.pdf', { type: 'application/pdf' }));
    const otpRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, { method: 'POST', headers: alice, body: otpForm });
    expect(await otpRes.json()).toMatchObject({ ok: true, accepted: 0, filteredOtp: 1, attachmentsAccepted: 0 });
    expect(await listFilesRecursive(blobDir)).toHaveLength(3);

    // >5 files rejected (400), empty file rejected (400), >1 message with files rejected (400), oversized file rejected (413).
    const sixForm = new FormData();
    sixForm.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    sixForm.set('sender', 'A');
    sixForm.set('body', 'six');
    for (let i = 0; i < MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENTS_PER_MESSAGE + 1; i += 1) {
      sixForm.append('files', new File([PDF_BYTES_A], `f${i}.pdf`, { type: 'application/pdf' }));
    }
    expect((await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, { method: 'POST', headers: alice, body: sixForm })).status).toBe(400);

    const zeroForm = new FormData();
    zeroForm.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    zeroForm.set('sender', 'A');
    zeroForm.set('body', 'zero');
    zeroForm.append('file', new File([], 'empty.pdf', { type: 'application/pdf' }));
    expect((await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, { method: 'POST', headers: alice, body: zeroForm })).status).toBe(400);

    const multiMsgForm = new FormData();
    multiMsgForm.set('payload', JSON.stringify({
      source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
      messages: [
        { sender: 'A', body: 'one' },
        { sender: 'B', body: 'two' },
      ],
    }));
    multiMsgForm.append('file', new File([PDF_BYTES_A], 'shared.pdf', { type: 'application/pdf' }));
    expect((await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, { method: 'POST', headers: alice, body: multiMsgForm })).status).toBe(400);

    const tooBigForm = new FormData();
    tooBigForm.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    tooBigForm.set('sender', 'A');
    tooBigForm.set('body', 'huge');
    tooBigForm.append('file', new File([new Uint8Array(MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENT_BYTES + 1)], 'huge.bin'));
    expect((await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, { method: 'POST', headers: alice, body: tooBigForm })).status).toBe(413);
    expect(await listFilesRecursive(blobDir)).toHaveLength(3);

    // DB insert failure rolls back written blob AND newly created message row.
    db.failNextAttachmentInsert();
    const failForm = new FormData();
    failForm.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    failForm.set('sender', 'Rollback');
    failForm.set('body', 'Will fail');
    failForm.append('file', new File([PDF_BYTES_B], 'rollback.pdf', { type: 'application/pdf' }));
    const failRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, { method: 'POST', headers: alice, body: failForm });
    expect(failRes.status).toBe(500);
    expect(await listFilesRecursive(blobDir)).toHaveLength(3);
    expect(Array.from(db.messages.values()).some((m) => m.sender === 'Rollback')).toBe(false);

    // Single delete removes all 3 blobs from disk.
    const msgId = htmlAtt.message_id;
    const delRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.messageById(msgId), { method: 'DELETE', headers: alice });
    expect(delRes.status).toBe(200);
    expect(await listFilesRecursive(blobDir)).toHaveLength(0);

    // Retention prune removes blobs from oldest evicted message beyond MAX_STORED_MESSAGES_PER_USER.
    const oldForm = new FormData();
    oldForm.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    oldForm.set('sender', 'Old');
    oldForm.set('body', 'Oldest');
    oldForm.set('receivedAt', '1700000000000');
    oldForm.append('file', new File([PDF_BYTES_A], 'old.pdf', { type: 'application/pdf' }));
    expect((await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, { method: 'POST', headers: alice, body: oldForm })).status).toBe(200);
    expect(await listFilesRecursive(blobDir)).toHaveLength(1);

    for (let i = 0; i < MOBILE_ASSISTANT_SMS_LIMITS.MAX_STORED_MESSAGES_PER_USER - 1; i += 1) {
      db.messages.set(`fill-${i}`, {
        seq: 100 + i,
        id: `fill-${i}`,
        user_id: 'u-alice',
        source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
        device_id: null,
        device_name: null,
        webhook_id: null,
        source_msg_id: null,
        dedup_hash: `fill-hash-${i}`,
        sender: 'Filler',
        body: `msg-${i}`,
        received_at: 1_700_000_001_000 + i,
        created_at: 1_700_000_001_000 + i,
      });
    }
    db.setNextSeq(100_000);
    await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
        messages: [{ sender: 'Newest', body: 'Trigger prune', receivedAt: 1_700_999_999_000 }],
      }),
    });
    expect(await listFilesRecursive(blobDir)).toHaveLength(0);

    // Bulk clear removes attachment blobs too.
    const clearForm = new FormData();
    clearForm.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    clearForm.set('sender', 'ClearMe');
    clearForm.set('body', 'Clear');
    clearForm.append('file', new File([PDF_BYTES_B], 'clear.pdf', { type: 'application/pdf' }));
    await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, { method: 'POST', headers: alice, body: clearForm });
    expect(await listFilesRecursive(blobDir)).toHaveLength(1);
    await app.request(MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES, { method: 'DELETE', headers: alice });
    expect(await listFilesRecursive(blobDir)).toHaveLength(0);
  });

  it('keeps message and attachments atomic across delayed blob write, concurrent afterSeq read, concurrent clear, and commit failure', async () => {
    const db = createFakeSmsAttachmentDb();
    const app = createTestApp(db);
    const alice = authHeader('u-alice');
    db.servers.set('srv-1', { id: 'srv-1', user_id: 'u-alice' });
    db.sessions.set('srv-1:deck_finance_brain', { server_id: 'srv-1', name: 'deck_finance_brain', agent_type: 'codex-sdk' });
    const dispatchSpy = vi.spyOn(WsBridge, 'dispatchInboundRouteClusterWithAck').mockResolvedValue(true);

    await app.request(MOBILE_ASSISTANT_SMS_API_PATH.RULES, {
      method: 'POST',
      headers: { ...alice, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Atomic Rule',
        bodyContains: 'atomic',
        targetServerId: 'srv-1',
        targetSessionName: 'deck_finance_brain',
        prompt: 'Check attachment',
      }),
    });

    // Gate the first blob write so we can probe concurrent reads & deletes mid-transaction.
    const realStorage = createBlobStorageService({ defaultBackend: 'local', localRootDir: blobDir });
    let markWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolve) => { markWriteStarted = resolve; });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let delayOnce = true;

    registerMobileAssistantSmsBlobStorage({
      defaultBackend: realStorage.defaultBackend,
      async write(input) {
        if (delayOnce) {
          delayOnce = false;
          markWriteStarted();
          await writeGate;
        }
        return realStorage.write(input);
      },
      read: (ref) => realStorage.read(ref),
      exists: (ref) => realStorage.exists(ref),
      delete: (ref) => realStorage.delete(ref),
    });

    const form = new FormData();
    form.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    form.set('sender', 'Finance');
    form.set('body', '');
    form.set('receivedAt', '1700300000000');
    form.append('file', new File([PDF_BYTES_A], 'atomic-invoice.pdf', { type: 'application/pdf' }));

    const ingestPromise = app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: alice,
      body: form,
    });

    await writeStarted;
    try {
      // While blob write is still paused inside db.transaction:
      // 1. Concurrent afterSeq cursor read MUST NOT see an uncommitted attachment-less message or advance cursor.
      const midRead = await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?afterSeq=0&limit=10`, { headers: alice });
      expect(midRead.status).toBe(200);
      expect(await midRead.json()).toMatchObject({ messages: [], nextAfterSeq: 0 });

      // 2. Concurrent clear MUST NOT delete the uncommitted row or orphan the soon-to-be-written blob.
      const midClear = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES, { method: 'DELETE', headers: alice });
      expect(midClear.status).toBe(200);

      // 3. Rule dispatch MUST NOT fire before commit.
      expect(dispatchSpy).not.toHaveBeenCalled();
    } finally {
      releaseWrite();
    }
    const ingestRes = await ingestPromise;
    expect(ingestRes.status).toBe(200);
    expect(await ingestRes.json()).toMatchObject({
      ok: true,
      accepted: 1,
      attachmentsAccepted: 1,
      rulesDispatched: 1,
    });
    expect(dispatchSpy).toHaveBeenCalledTimes(1);

    // After commit, message AND its attachment are visible together on afterSeq=0.
    const afterRead = await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?afterSeq=0&limit=10`, { headers: alice });
    const afterBody = await afterRead.json() as {
      messages: Array<{ body: string; attachments?: Array<{ id: string; filename: string }> }>;
      nextAfterSeq: number | null;
    };
    expect(afterBody.messages).toHaveLength(1);
    expect(afterBody.messages[0]!.attachments).toHaveLength(1);
    expect(afterBody.messages[0]!.attachments![0]!.filename).toBe('atomic-invoice.pdf');
    expect(typeof afterBody.nextAfterSeq).toBe('number');
    expect(await listFilesRecursive(blobDir)).toHaveLength(1);

    // Subsequent clear deletes both metadata and backing blob file.
    await app.request(MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES, { method: 'DELETE', headers: alice });
    expect(await listFilesRecursive(blobDir)).toHaveLength(0);

    // COMMIT failure cleans up written blobs outside the transaction, leaves 0 rows, and never dispatches.
    db.failNextCommit();
    const failForm = new FormData();
    failForm.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    failForm.set('sender', 'Finance');
    failForm.set('body', '');
    failForm.set('receivedAt', '1700300060000');
    failForm.append('file', new File([PDF_BYTES_B], 'atomic-fail.pdf', { type: 'application/pdf' }));
    const failRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: alice,
      body: failForm,
    });
    expect(failRes.status).toBe(500);
    expect(await listFilesRecursive(blobDir)).toHaveLength(0);
    expect(db.messages.size).toBe(0);
    expect(db.attachments.size).toBe(0);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
  });

  it('serializes same-user writes across delayed attachment upload and concurrent JSON ingest so afterSeq never skips', async () => {
    const db = createFakeSmsAttachmentDb();
    const app = createTestApp(db);
    const alice = authHeader('u-alice');
    const bob = authHeader('u-bob');

    const realStorage = createBlobStorageService({ defaultBackend: 'local', localRootDir: blobDir });
    let markWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolve) => { markWriteStarted = resolve; });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let delayOnce = true;

    registerMobileAssistantSmsBlobStorage({
      defaultBackend: realStorage.defaultBackend,
      async write(input) {
        if (delayOnce) {
          delayOnce = false;
          markWriteStarted();
          await writeGate;
        }
        return realStorage.write(input);
      },
      read: (ref) => realStorage.read(ref),
      exists: (ref) => realStorage.exists(ref),
      delete: (ref) => realStorage.delete(ref),
    });

    // Writer A (Alice): attachment upload acquires Alice's advisory lock, gets seq=1, pauses on blob write.
    const formA = new FormData();
    formA.set('source', MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT);
    formA.set('sender', 'Finance');
    formA.set('body', '');
    formA.set('receivedAt', '1700400000000');
    formA.append('file', new File([PDF_BYTES_A], 'first-attachment.pdf', { type: 'application/pdf' }));
    const writerA = app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
      method: 'POST',
      headers: alice,
      body: formA,
    });
    await writeStarted;

    let writerBSettled = false;
    let writerB!: Promise<Response>;
    try {
      // Writer B (Alice, ordinary JSON): MUST wait for Alice's lock rather than jumping ahead with seq=2.
      writerB = app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
        method: 'POST',
        headers: { ...alice, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
          messages: [{ sender: 'Bank', body: 'Second JSON message', receivedAt: 1_700_400_005_000 }],
        }),
      }).then((res) => {
        writerBSettled = true;
        return res;
      });

      // Writer C (Bob, different user): MUST NOT block on Alice's per-user advisory lock.
      const writerCRes = await app.request(MOBILE_ASSISTANT_SMS_API_PATH.INGEST, {
        method: 'POST',
        headers: { ...bob, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
          messages: [{ sender: 'BobBank', body: 'Independent user write', receivedAt: 1_700_400_006_000 }],
        }),
      });
      expect(writerCRes.status).toBe(200);
      expect(await writerCRes.json()).toMatchObject({ ok: true, accepted: 1 });

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(writerBSettled).toBe(false);

      // Concurrent incremental read for Alice sees nothing yet and keeps cursor at 0.
      const midRead = await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?afterSeq=0&limit=10`, { headers: alice });
      expect(await midRead.json()).toMatchObject({ messages: [], nextAfterSeq: 0 });
    } finally {
      releaseWrite();
    }

    const [resA, resB] = await Promise.all([writerA, writerB!]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = await resA.json() as { maxSeq: number };
    const bodyB = await resB.json() as { maxSeq: number };
    expect(bodyA.maxSeq).toBeLessThan(bodyB.maxSeq);

    // Sequential incremental reads using returned cursor MUST deliver both messages without skips or duplicates.
    const page1 = await (await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?afterSeq=0&limit=1`, { headers: alice })).json() as {
      messages: Array<{ seq: number; sender: string; attachments?: Array<{ filename: string }> }>;
      nextAfterSeq: number;
    };
    expect(page1.messages).toHaveLength(1);
    expect(page1.messages[0]!.sender).toBe('Finance');
    expect(page1.messages[0]!.attachments?.[0]?.filename).toBe('first-attachment.pdf');
    expect(page1.nextAfterSeq).toBe(bodyA.maxSeq);

    const page2 = await (await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?afterSeq=${page1.nextAfterSeq}&limit=1`, { headers: alice })).json() as {
      messages: Array<{ seq: number; sender: string; body: string }>;
      nextAfterSeq: number;
    };
    expect(page2.messages).toHaveLength(1);
    expect(page2.messages[0]!.sender).toBe('Bank');
    expect(page2.messages[0]!.body).toBe('Second JSON message');
    expect(page2.nextAfterSeq).toBe(bodyB.maxSeq);

    const page3 = await (await app.request(`${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?afterSeq=${page2.nextAfterSeq}&limit=1`, { headers: alice })).json() as {
      messages: unknown[];
      nextAfterSeq: number;
    };
    expect(page3.messages).toHaveLength(0);
    expect(page3.nextAfterSeq).toBe(bodyB.maxSeq);
  });
});
