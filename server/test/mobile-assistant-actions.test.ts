import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_ERROR,
} from '../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_ACTION_API_PATH,
  MOBILE_ASSISTANT_ACTION_DELIVERY,
  MOBILE_ASSISTANT_ACTION_LIMITS,
  MOBILE_ASSISTANT_ACTION_PUSH_TYPE,
  MOBILE_ASSISTANT_ACTION_STATUS,
  MOBILE_ASSISTANT_ACTION_TYPE,
  buildShortcutDispatchPayload,
  type MobileAssistantAction,
} from '../../shared/mobile-assistant-actions.js';
import { MOBILE_ASSISTANT_SMS_LIMITS } from '../../shared/mobile-assistant-sms.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { mobileAssistantRoutes } from '../src/routes/mobile-assistant.js';
import * as pushModule from '../src/routes/push.js';
import { signJwt } from '../src/security/crypto.js';
import { globalTaskHub, GlobalTaskHub } from '../src/services/global-task-hub.js';
import { dispatchMobileAssistantActionPush } from '../src/services/mobile-assistant-action-push.js';
import { PushStreamHub, pushStreamHub } from '../src/services/push-stream-hub.js';
import { ingestSmsItems } from '../src/services/mobile-assistant-sms.js';
import { createSmsRule, updateSmsRule } from '../src/services/mobile-assistant-sms-rules.js';
import { registerMobileAssistantSmsBlobStorage } from '../src/services/mobile-assistant-sms-attachments.js';
import type { BlobRef, BlobStorageService } from '../src/storage/blob-storage.js';
import { WsBridge } from '../src/ws/bridge.js';
import { PostgresClusterPubSubBus } from '../src/ws/pg-cluster-pubsub-bus.js';
import { exportPKCS8, generateKeyPair } from 'jose';

const JWT_SECRET = 'test-actions-jwt-secret-0123456789abcdef';

interface ActionRow {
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
  created_at: number;
  expires_at: number;
  claimed_at: number | null;
  completed_at: number | null;
}

function createFakeBlobStorage() {
  const blobs = new Map<string, Buffer>();
  const storage: BlobStorageService = {
    backend: 'local',
    async write({ key, bytes }) {
      blobs.set(key, Buffer.from(bytes));
      return { backend: 'local', key, sizeBytes: bytes.byteLength, sha256: 'deadbeef' };
    },
    async read({ key }) {
      const b = blobs.get(key);
      if (!b) throw new Error('not found');
      return Buffer.from(b);
    },
    async delete(ref: BlobRef) {
      blobs.delete(ref.key);
    },
    async exists() {
      return true;
    },
  };
  return { storage, blobs };
}

function createMockDb() {
  const actionSettings = new Map<string, { user_id: string; enabled: boolean; settings_json: string; updated_at: number }>();
  const actions: ActionRow[] = [];
  const devices = new Map<string, { user_id: string; device_id: string; platform: string; push_token: string | null; push_bundle_id: string | null }>();
  const pushTokens: Array<{ user_id: string; token: string; platform: string }> = [];
  const servers = new Map<string, { id: string; user_id: string; name: string; status: string; node_role: string; last_heartbeat_at: number }>();
  const sessions: Array<{ server_id: string; name: string; project_name: string; label: string | null; role: string; state: string; updated_at: number; agent_type?: string }> = [];
  const subSessions: Array<{ id: string; server_id: string; type: string; label: string | null; parent_session: string | null; closed_at: number | null; updated_at: number }> = [];
  const smsRules: Array<Record<string, unknown>> = [];
  const workReports: Array<{ id: string; user_id: string; title: string; summary: string; category: string; outcome: string; review_status: string; reported_at: number }> = [];
  const taskPairs: Array<{ server_id: string; task_id: string; status: string }> = [];
  const approvals: Array<{ user_id: string; status: string; expires_at: number }> = [];
  const smsMessages: Array<Record<string, unknown>> = [];
  const smsAttachments: Array<Record<string, unknown>> = [];
  const sqlLog: string[] = [];

  // Serialize claim transactions to emulate PostgreSQL row-level `FOR UPDATE SKIP LOCKED`.
  let claimLocked = false;
  let smsWriteLockHeld = false;
  const smsWriteWaiters: Array<() => void> = [];
  let nextSmsSeq = 1;
  let failAttachmentInsert = false;
  const pendingLockReleases: Array<() => void> = [];

  const acquireAdvisoryLock = async () => {
    if (!smsWriteLockHeld) {
      smsWriteLockHeld = true;
      return;
    }
    await new Promise<void>((resolve) => smsWriteWaiters.push(resolve));
    smsWriteLockHeld = true;
  };
  const releaseAdvisoryLock = () => {
    smsWriteLockHeld = false;
    const next = smsWriteWaiters.shift();
    if (next) next();
  };

  const db = {
    actions,
    devices,
    pushTokens,
    servers,
    sessions,
    subSessions,
    smsRules,
    workReports,
    taskPairs,
    approvals,
    smsMessages,
    smsAttachments,
    sqlLog,
    setFailAttachmentInsert(flag: boolean) {
      failAttachmentInsert = flag;
    },
    async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      const txLocks: Array<() => void> = [];
      const tx = {
        ...db,
        async queryOne<TR = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<TR | null> {
          if (sql.includes('pg_advisory_xact_lock')) {
            sqlLog.push(sql);
            await acquireAdvisoryLock();
            txLocks.push(releaseAdvisoryLock);
            pendingLockReleases.push(releaseAdvisoryLock);
            return {} as TR;
          }
          return db.queryOne<TR>(sql, params);
        },
      };
      try {
        return await fn(tx as unknown as Database);
      } finally {
        for (const rel of txLocks) rel();
      }
    },
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      sqlLog.push(sql);
      if (sql.includes('WITH picked AS') && sql.includes('FOR UPDATE SKIP LOCKED')) {
        while (claimLocked) {
          await new Promise((r) => setTimeout(r, 1));
        }
        claimLocked = true;
        try {
          const userId = String(params[0]);
          const status = String(params[1]);
          const now = Number(params[2]);
          const hasDeviceFilter = sql.includes('device_id IS NULL OR device_id =');
          const deviceId = hasDeviceFilter ? String(params[3]) : null;
          const limit = Number(params[params.length - 2]);
          const claimedStatus = String(params[params.length - 1]);
          const candidates = actions
            .filter((a) => {
              if (a.user_id !== userId || a.status !== status || a.expires_at <= now) return false;
              if (deviceId) return a.device_id === null || a.device_id === deviceId;
              return a.device_id === null;
            })
            .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
            .slice(0, limit);
          for (const row of candidates) {
            row.status = claimedStatus;
            row.claimed_at = now;
            if (deviceId && row.device_id === null) {
              row.device_id = deviceId;
            }
          }
          return candidates.map((r) => ({ ...r })) as T[];
        } finally {
          claimLocked = false;
        }
      }
      if (sql.includes('FROM push_tokens')) {
        const userId = String(params[0]);
        return pushTokens.filter((p) => p.user_id === userId).map((p) => ({ token: p.token, platform: p.platform })) as T[];
      }
      if (sql.includes('FROM mobile_assistant_actions') && sql.includes('ORDER BY created_at DESC')) {
        const userId = String(params[0]);
        return actions.filter((a) => a.user_id === userId).map((a) => ({ ...a })) as T[];
      }
      if (sql.includes('FROM servers') && sql.includes('WHERE user_id = $1')) {
        const userId = String(params[0]);
        return [...servers.values()].filter((s) => s.user_id === userId).map((s) => ({ ...s })) as T[];
      }
      if (sql.includes('FROM sessions s') && sql.includes('JOIN servers srv')) {
        const userId = String(params[0]);
        return sessions
          .map((sess) => {
            const srv = servers.get(sess.server_id);
            if (!srv || srv.user_id !== userId || srv.node_role !== 'full') return null;
            const agentType = sess.agent_type ?? 'codex-sdk';
            if (sess.state === 'stopped' || sess.state === 'closed') return null;
            if (agentType === 'shell' || agentType === 'script') return null;
            return {
              server_id: sess.server_id,
              server_name: srv.name,
              server_status: srv.status,
              name: sess.name,
              project_name: sess.project_name,
              label: sess.label,
              role: sess.role,
              state: sess.state,
              agent_type: agentType,
              org_unit_name: null,
            };
          })
          .filter(Boolean) as T[];
      }
      if (sql.includes('FROM sub_sessions ss') && sql.includes('JOIN servers srv')) {
        const userId = String(params[0]);
        return subSessions
          .map((sub) => {
            const srv = servers.get(sub.server_id);
            if (!srv || srv.user_id !== userId || srv.node_role !== 'full') return null;
            if (sub.closed_at !== null) return null;
            if (sub.type === 'shell' || sub.type === 'script') return null;
            return {
              id: sub.id,
              server_id: sub.server_id,
              server_name: srv.name,
              server_status: srv.status,
              type: sub.type,
              label: sub.label,
              parent_session: sub.parent_session,
              closed_at: sub.closed_at,
              updated_at: sub.updated_at,
            };
          })
          .filter(Boolean) as T[];
      }
      if (sql.includes('FROM mobile_assistant_sms_rules')) {
        const userId = String(params[0]);
        return smsRules.filter((r) => r.user_id === userId && r.enabled) as T[];
      }
      if (sql.includes('FROM mobile_assistant_sms_messages')) {
        const userId = String(params[0]);
        let rows = smsMessages.filter((m) => m.user_id === userId);
        if (sql.includes('seq >')) {
          const afterSeq = Number(params[params.length - 2]);
          rows = rows.filter((m) => Number(m.seq) > afterSeq).sort((a, b) => Number(a.seq) - Number(b.seq));
        }
        return rows.map((r) => ({ ...r })) as T[];
      }
      if (sql.includes('FROM mobile_assistant_sms_attachments')) {
        return [] as T[];
      }
      if (sql.includes('FROM work_reports') && sql.includes('ORDER BY reported_at DESC')) {
        const userId = String(params[0]);
        return workReports
          .filter((r) => r.user_id === userId)
          .sort((a, b) => b.reported_at - a.reported_at)
          .slice(0, Number(params[1])) as T[];
      }
      return [];
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      sqlLog.push(sql);
      if (sql.includes('pg_advisory_xact_lock')) {
        return {} as T;
      }
      if (sql.includes('FROM users') && sql.includes('WHERE id = $1')) {
        return { id: String(params[0]), status: 'active', role: 'user', email: `${params[0]}@example.test` } as T;
      }
      if (sql.includes('FROM mobile_assistant_action_settings')) {
        const row = actionSettings.get(String(params[0]));
        return (row ? { ...row } : null) as T | null;
      }
      if (sql.includes('INSERT INTO mobile_assistant_actions')) {
        const row: ActionRow = {
          id: String(params[0]),
          user_id: String(params[1]),
          device_id: (params[2] as string | null) ?? null,
          delivery: String(params[3]),
          status: String(params[4]),
          action_type: String(params[5]),
          title: String(params[6]),
          body: String(params[7]),
          payload_json: String(params[8]),
          tag: (params[9] as string | null) ?? null,
          origin_server_id: (params[10] as string | null) ?? null,
          origin_session_name: (params[11] as string | null) ?? null,
          result_json: null,
          error_message: null,
          created_at: Number(params[12]),
          expires_at: Number(params[13]),
          claimed_at: null,
          completed_at: null,
        };
        actions.push(row);
        return { ...row } as T;
      }
      if (sql.includes('INSERT INTO mobile_assistant_sms_messages')) {
        const userId = String(params[1]);
        const dedupHash = String(params[7]);
        if (smsMessages.some((m) => m.user_id === userId && m.dedup_hash === dedupHash)) {
          return null;
        }
        const row = {
          id: String(params[0]),
          seq: nextSmsSeq++,
          user_id: userId,
          source: String(params[2]),
          device_id: (params[3] as string | null) ?? null,
          device_name: (params[4] as string | null) ?? null,
          webhook_id: (params[5] as string | null) ?? null,
          source_msg_id: (params[6] as string | null) ?? null,
          dedup_hash: dedupHash,
          sender: String(params[8]),
          body: String(params[9]),
          received_at: Number(params[10]),
          created_at: Number(params[11]),
          category: String(params[12]),
          title: (params[13] as string | null) ?? null,
          app_name: (params[14] as string | null) ?? null,
          package_name: (params[15] as string | null) ?? null,
          metadata_json: (params[16] as string | null) ?? null,
        };
        smsMessages.push(row);
        return { ...row } as T;
      }
      if (sql.includes('FROM mobile_assistant_devices')) {
        const key = `${params[0]}:${params[1]}`;
        const dev = devices.get(key);
        return (dev ? { ...dev } : null) as T | null;
      }
      if (sql.includes('UPDATE mobile_assistant_actions') && sql.includes('result_json = $4')) {
        const id = String(params[0]);
        const userId = String(params[1]);
        const nextStatus = String(params[2]);
        const resultJson = (params[3] as string | null) ?? null;
        const errMsg = (params[4] as string | null) ?? null;
        const now = Number(params[5]);
        const allowed = new Set([String(params[6]), String(params[7])]);
        const ackDeviceId = params.length >= 9 ? String(params[8]) : null;
        const row = actions.find((a) => {
          if (a.id !== id || a.user_id !== userId || !allowed.has(a.status) || a.expires_at <= now) return false;
          if (ackDeviceId) return a.device_id === null || a.device_id === ackDeviceId;
          return a.device_id === null;
        });
        if (!row) return null;
        row.status = nextStatus;
        row.result_json = resultJson;
        row.error_message = errMsg;
        row.completed_at = now;
        return { ...row } as T;
      }
      if (sql.includes('UPDATE mobile_assistant_actions') && sql.includes('SET status = $3')) {
        const id = String(params[0]);
        const userId = String(params[1]);
        const nextStatus = String(params[2]);
        const now = Number(params[3]);
        const allowed = new Set([String(params[4]), String(params[5]), String(params[6])]);
        const row = actions.find((a) => a.id === id && a.user_id === userId && allowed.has(a.status));
        if (!row) return null;
        row.status = nextStatus;
        row.completed_at = now;
        return { ...row } as T;
      }
      if (sql.includes('FROM mobile_assistant_actions') && sql.includes('WHERE id = $1 AND user_id = $2')) {
        const row = actions.find((a) => a.id === String(params[0]) && a.user_id === String(params[1]));
        return (row ? { ...row } : null) as T | null;
      }
      if (sql.includes('FROM servers') && sql.includes('WHERE id = $1 AND user_id = $2')) {
        const srv = servers.get(String(params[0]));
        if (!srv || srv.user_id !== String(params[1])) return null;
        return { id: srv.id, node_role: srv.node_role } as T;
      }
      if (sql.includes('FROM sessions s') && sql.includes('LIMIT 1')) {
        const userId = String(params[0]);
        const hit = sessions.find((s) => {
          const srv = servers.get(s.server_id);
          const agentType = s.agent_type ?? 'codex-sdk';
          return srv?.user_id === userId
            && srv.node_role === 'full'
            && s.state !== 'stopped'
            && s.state !== 'closed'
            && agentType !== 'shell'
            && agentType !== 'script';
        });
        return (hit ? { server_id: hit.server_id, name: hit.name, agent_type: hit.agent_type ?? 'codex-sdk', state: hit.state } : null) as T | null;
      }
      if (sql.includes('FROM sub_sessions') && sql.includes('WHERE server_id = $1 AND id = $2')) {
        const srvId = String(params[0]);
        const subId = String(params[1]);
        const hit = subSessions.find((s) => s.server_id === srvId && s.id === subId);
        return (hit ? { id: hit.id, type: hit.type, closed_at: hit.closed_at } : null) as T | null;
      }
      if (sql.includes('FROM sessions') && sql.includes('WHERE server_id = $1 AND name = $2')) {
        const srvId = String(params[0]);
        const name = String(params[1]);
        const hit = sessions.find((s) => s.server_id === srvId && s.name === name);
        return (hit ? { name: hit.name, agent_type: hit.agent_type ?? 'codex-sdk', state: hit.state } : null) as T | null;
      }
      if (sql.includes('FROM global_task_pair_summaries')) {
        const userId = String(params[0]);
        const cnt = taskPairs.filter((t) => servers.get(t.server_id)?.user_id === userId && ['queued', 'working', 'in_audit', 'awaiting_audit', 'rework'].includes(t.status)).length;
        return { cnt } as T;
      }
      if (sql.includes('FROM quick_collab_add_approvals')) {
        const userId = String(params[0]);
        const now = Number(params[1]);
        const cnt = approvals.filter((a) => a.user_id === userId && a.status === 'pending' && a.expires_at > now).length;
        return { cnt } as T;
      }
      if (sql.includes('FROM work_reports') && sql.includes('COUNT(*)')) {
        const cnt = workReports.filter((r) => r.user_id === String(params[0]) && r.review_status === 'unread').length;
        return { cnt } as T;
      }
      return null;
    },
    async execute(sql: string, params: unknown[] = []): Promise<void> {
      sqlLog.push(sql);
      if (sql.includes('INSERT INTO mobile_assistant_action_settings')) {
        actionSettings.set(String(params[0]), {
          user_id: String(params[0]),
          enabled: Boolean(params[1]),
          settings_json: String(params[2]),
          updated_at: Number(params[3]),
        });
        return;
      }
      if (sql.includes('UPDATE mobile_assistant_actions') && sql.includes('expires_at <= $2')) {
        const userId = String(params[0]);
        const now = Number(params[1]);
        for (const a of actions) {
          if (a.user_id === userId && ['pending', 'queued', 'claimed'].includes(a.status) && a.expires_at <= now) {
            a.status = 'expired';
            a.completed_at = a.completed_at ?? now;
          }
        }
        return;
      }
      if (sql.includes('INSERT INTO mobile_assistant_sms_messages')) {
        if (sql.includes('SHORTCUT_EVENT') || String(params[3]) === 'shortcut_event') {
          smsMessages.push({
            id: params[0],
            seq: nextSmsSeq++,
            user_id: params[1],
            source: params[2],
            category: params[3],
            title: params[4],
            device_id: null,
            device_name: 'Shortcuts',
            webhook_id: null,
            source_msg_id: params[0],
            dedup_hash: params[5],
            sender: 'Shortcuts',
            body: params[6],
            received_at: params[7],
            created_at: params[7],
          });
          return;
        }
        smsMessages.push({
          id: params[0],
          seq: nextSmsSeq++,
          user_id: params[1],
          source: params[2],
          device_id: params[3],
          device_name: params[4],
          webhook_id: params[5],
          source_msg_id: params[6],
          dedup_hash: params[7],
          sender: params[8],
          body: params[9],
          received_at: params[10],
          created_at: params[11],
          category: params[12],
          title: params[13],
          app_name: params[14],
          package_name: params[15],
          metadata_json: params[16],
        });
        return;
      }
      if (sql.includes('INSERT INTO mobile_assistant_sms_attachments')) {
        if (failAttachmentInsert) throw new Error('simulated DB failure');
        smsAttachments.push({ id: params[0], user_id: params[1], message_id: params[2] });
        return;
      }
    },
  };

  return db;
}

function makeApp(db: ReturnType<typeof createMockDb>) {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string; authServerId?: string } }>();
  app.use('*', async (c, next) => {
    c.env = {
      DB: db as unknown as Database,
      JWT_SIGNING_KEY: JWT_SECRET,
      APNS_KEY: 'key',
      APNS_KEY_ID: 'kid',
      APNS_TEAM_ID: 'team',
      APNS_BUNDLE_ID: 'app.imcodes',
      FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: 'p', client_email: 'e', private_key: 'k' }),
      JPUSH_APP_KEY: 'jk',
      JPUSH_MASTER_SECRET: 'js',
    } as unknown as Env;
    await next();
  });
  app.route('/api/mobile-assistant', mobileAssistantRoutes);
  return app;
}

describe('Super-Assistant reverse actions & shortcuts API', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    registerMobileAssistantSmsBlobStorage(null);
  });

  it('enforces default-OFF settings, allowlists, URL sanitization, push_tap dispatch, and owner isolation', async () => {
    const db = createMockDb();
    db.pushTokens.push(
      { user_id: 'u1', token: 'a'.repeat(64), platform: 'ios' },
      { user_id: 'u1', token: 'fcm-tok-1', platform: 'android' },
      { user_id: 'u1', token: 'jpush-tok-1', platform: 'android-jpush' },
    );
    const app = makeApp(db);
    const u1Tok = await signJwt({ sub: 'u1', role: 'user' }, JWT_SECRET);
    const u2Tok = await signJwt({ sub: 'u2', role: 'user' }, JWT_SECRET);

    const sseSpy = vi.spyOn(globalTaskHub, 'notifyPushStream').mockResolvedValue(undefined);
    const apnsSpy = vi.spyOn(pushModule, 'sendApnsAlertPayload').mockResolvedValue(undefined);
    const fcmDataSpy = vi.spyOn(pushModule, 'sendFcmDataOnly').mockResolvedValue(undefined);
    const fcmSpy = vi.spyOn(pushModule, 'sendFcm').mockResolvedValue(undefined);
    const jpushSpy = vi.spyOn(pushModule, 'sendJpush').mockResolvedValue(undefined);

    // Default settings are OFF -> trigger rejected with CAPABILITY_DISABLED.
    const disabledRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actionType: MOBILE_ASSISTANT_ACTION_TYPE.OPEN_URL,
        title: 'Open Doc',
        payload: { url: 'https://im.codes' },
      }),
    });
    expect(disabledRes.status).toBe(403);
    expect(await disabledRes.json()).toMatchObject({ errorCode: MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED });

    // Enable actions with strict shortcut & broadcast allowlists.
    const putRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        allowedShortcuts: ['Morning Brief'],
        allowUnlistedShortcuts: false,
        allowedBroadcastActions: ['com.example.RUN'],
      }),
    });
    expect(putRes.status).toBe(200);

    // Reject unlisted shortcut & javascript: URL.
    const badShortcut = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actionType: 'run_shortcut',
        title: 'Bad',
        payload: { shortcutName: 'Evil Shortcut' },
      }),
    });
    expect(badShortcut.status).toBe(403);

    const badUrl = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actionType: 'open_url',
        title: 'XSS',
        payload: { url: 'javascript:alert(1)' },
      }),
    });
    expect(badUrl.status).toBe(400);

    // Valid push_tap triggers SSE, APNs, FCM, and JPush.
    const okRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actionType: 'run_shortcut',
        delivery: MOBILE_ASSISTANT_ACTION_DELIVERY.PUSH_TAP,
        title: 'Run Morning Brief',
        body: 'Tap to run',
        payload: { shortcutName: 'Morning Brief' },
      }),
    });
    expect(okRes.status).toBe(201);
    const created = await okRes.json() as { action: { id: string; status: string }; push: { sseSent: boolean; apnsSent: number; fcmSent: number; jpushSent: number } };
    expect(created.action.status).toBe(MOBILE_ASSISTANT_ACTION_STATUS.PENDING);
    expect(created.push).toMatchObject({ sseSent: true, apnsSent: 1, fcmSent: 1, jpushSent: 1 });
    expect(sseSpy).toHaveBeenCalledTimes(1);
    expect(apnsSpy).toHaveBeenCalledTimes(1);
    expect(fcmDataSpy).toHaveBeenCalledTimes(1);
    expect(fcmSpy).not.toHaveBeenCalled();
    expect(jpushSpy).toHaveBeenCalledTimes(1);

    // Cross-user isolation: u2 cannot read, cancel, or ack u1's action.
    const u2Get = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.byId(created.action.id), {
      headers: { Authorization: `Bearer ${u2Tok}` },
    });
    expect(u2Get.status).toBe(404);
    const u2Ack = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.ack(created.action.id), {
      method: 'POST',
      headers: { Authorization: `Bearer ${u2Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });
    expect(u2Ack.status).toBe(404);
  });

  it('claims queued actions atomically with SKIP LOCKED, skips expired rows, and rejects double-ack', async () => {
    const db = createMockDb();
    const app = makeApp(db);
    const u1Tok = await signJwt({ sub: 'u1', role: 'user' }, JWT_SECRET);

    await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, allowUnlistedShortcuts: false }),
    });

    const trig = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actionType: 'copy_clipboard',
        delivery: 'queue',
        title: 'Copy code',
        payload: { text: 'ABC-123' },
      }),
    });
    expect(trig.status).toBe(201);
    const { action } = await trig.json() as { action: { id: string } };

    // Insert an already-expired queued action that must never be claimed.
    db.actions.push({
      id: 'mact_expired_1',
      user_id: 'u1',
      device_id: null,
      delivery: 'queue',
      status: 'queued',
      action_type: 'copy_clipboard',
      title: 'Expired',
      body: '',
      payload_json: JSON.stringify({ text: 'old' }),
      tag: null,
      origin_server_id: null,
      origin_session_name: null,
      result_json: null,
      error_message: null,
      created_at: Date.now() - 10_000,
      expires_at: Date.now() - 1_000,
      claimed_at: null,
      completed_at: null,
    });

    const [claim1, claim2] = await Promise.all([
      app.request(MOBILE_ASSISTANT_ACTION_API_PATH.CLAIM, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 5 }),
      }),
      app.request(MOBILE_ASSISTANT_ACTION_API_PATH.CLAIM, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 5 }),
      }),
    ]);
    const body1 = await claim1.json() as { actions: Array<{ id: string }> };
    const body2 = await claim2.json() as { actions: Array<{ id: string }> };
    const allClaimed = [...body1.actions, ...body2.actions];
    expect(allClaimed).toHaveLength(1);
    expect(allClaimed[0]?.id).toBe(action.id);
    expect(db.sqlLog.some((s) => s.includes('FOR UPDATE SKIP LOCKED'))).toBe(true);

    const ack1 = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.ack(action.id), {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true, result: { copied: true } }),
    });
    expect(ack1.status).toBe(200);
    expect((await ack1.json() as { action: { status: string } }).action.status).toBe('executed');

    const ack2 = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.ack(action.id), {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: 'late' }),
    });
    expect(ack2.status).toBe(409);
  });

  it('serves dynamic Shortcuts targets, multipart send with rollback blob cleanup, and brief', async () => {
    const db = createMockDb();
    const { storage, blobs } = createFakeBlobStorage();
    registerMobileAssistantSmsBlobStorage(storage);
    db.servers.set('srv-1', { id: 'srv-1', user_id: 'u1', name: 'Mac Mini', status: 'online', node_role: 'full', last_heartbeat_at: 100 });
    db.servers.set('node-1', { id: 'node-1', user_id: 'u1', name: 'Office Win', status: 'online', node_role: 'controlled', last_heartbeat_at: 90 });
    db.sessions.push({ server_id: 'srv-1', name: 'deck_app_brain', project_name: 'app', label: 'Brain', role: 'brain', state: 'idle', updated_at: 200 });
    db.taskPairs.push({ server_id: 'srv-1', task_id: 't1', status: 'working' });
    db.approvals.push({ user_id: 'u1', status: 'pending', expires_at: Date.now() + 60_000 });
    db.workReports.push({
      id: 'wr-1',
      user_id: 'u1',
      title: 'Release 1.6.5 Ready',
      summary: 'All checks passed',
      category: 'task_result',
      outcome: 'success',
      review_status: 'unread',
      reported_at: 1_700_000_000_000,
    });

    const dispatchSpy = vi.spyOn(WsBridge, 'dispatchInboundRouteClusterWithAck').mockResolvedValue(true);
    const app = makeApp(db);
    const u1Tok = await signJwt({ sub: 'u1', role: 'user' }, JWT_SECRET);

    // Targets
    const targetsRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_TARGETS, {
      headers: { Authorization: `Bearer ${u1Tok}` },
    });
    expect(targetsRes.status).toBe(200);
    const targets = await targetsRes.json() as {
      servers: Array<{ serverId: string }>;
      sessions: Array<{ sessionName: string; isDefault: boolean }>;
      remoteDesktops: Array<{ nodeId: string }>;
    };
    expect(targets.servers.map((s) => s.serverId)).toEqual(['srv-1']);
    expect(targets.sessions[0]).toMatchObject({ sessionName: 'deck_app_brain', isDefault: true });
    expect(targets.remoteDesktops.map((d) => d.nodeId)).toEqual(['node-1']);

    // Multipart send with attachment (omits serverId/sessionName to exercise default fallback)
    const fd = new FormData();
    fd.set('text', 'Check this receipt');
    fd.append('file', new File(['hello receipt'], 'receipt.txt', { type: 'text/plain' }));
    const sendRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_SEND, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}` },
      body: fd,
    });
    expect(sendRes.status).toBe(200);
    const sendBody = await sendRes.json() as { dispatched: boolean; attachmentsAccepted: number; targetSessionName: string };
    expect(sendBody).toMatchObject({ dispatched: true, attachmentsAccepted: 1, targetSessionName: 'deck_app_brain' });
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(blobs.size).toBe(1);

    // Simulated DB attachment insert failure cleans up written blobs.
    db.setFailAttachmentInsert(true);
    const fd2 = new FormData();
    fd2.set('text', 'Will fail');
    fd2.append('file', new File(['cleanup me'], 'tmp.txt', { type: 'text/plain' }));
    const failRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_SEND, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}` },
      body: fd2,
    });
    expect(failRes.status).toBe(500);
    expect(blobs.size).toBe(1); // Only the first successful attachment remains.

    // Also verify participant/cross-user rejection on Shortcuts endpoints.
    const u2Targets = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_TARGETS, {
      headers: { Authorization: `Bearer ${await signJwt({ sub: 'u2', role: 'user' }, JWT_SECRET)}` },
    });
    expect(u2Targets.status).toBe(200);
    expect((await u2Targets.json() as { sessions: unknown[] }).sessions).toEqual([]);

    // Verify invalid >5 files multipart limit is rejected before writing any blob.
    const tooMany = new FormData();
    tooMany.set('text', 'too many');
    for (let i = 0; i < 6; i += 1) {
      tooMany.append('file', new File([`f${i}`], `f${i}.txt`, { type: 'text/plain' }));
    }
    const tooManyRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_SEND, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}` },
      body: tooMany,
    });
    expect(tooManyRes.status).toBe(400);
    expect(blobs.size).toBe(1);

    // Brief
    const briefRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_BRIEF, {
      headers: { Authorization: `Bearer ${u1Tok}` },
    });
    expect(briefRes.status).toBe(200);
    const brief = await briefRes.json() as {
      activeTasksCount: number;
      pendingApprovalsCount: number;
      unreadReportsCount: number;
      summary: string;
    };
    expect(brief.activeTasksCount).toBe(1);
    expect(brief.pendingApprovalsCount).toBe(1);
    expect(brief.unreadReportsCount).toBe(1);
    expect(brief.summary).toContain('Release 1.6.5 Ready');
  });

  it('keeps migration 193 idempotent with dynamic pg_constraint replacement and CONCURRENTLY indexes', async () => {
    const sqlPath = fileURLToPath(new URL('../src/db/migrations/193_mobile_assistant_super_assistant.sql', import.meta.url));
    const sql = await fs.readFile(sqlPath, 'utf8');
    expect(sql).toContain('-- imcodes:no-transaction');
    expect(sql).toContain('pg_constraint');
    expect(sql).toContain('android_notification');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT \'sms\'');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS mobile_assistant_action_settings');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS mobile_assistant_actions');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_actions_user_status_expires');
  });

  it('preserves validated action fields through the real GlobalTaskHub SSE push stream sanitizer', async () => {
    const streamHub = new PushStreamHub();
    const hub = new GlobalTaskHub({ pushStreamHub: streamHub });
    const received: string[] = [];
    const unboundReceived: string[] = [];
    const unsubscribe = streamHub.subscribe('u1', {
      credential: { kind: 'api_key', keyId: 'key-1' },
      deviceId: 'dev-1',
      send: (chunk) => {
        received.push(chunk);
        return true;
      },
      close: () => {},
    });
    const unsubscribeUnbound = streamHub.subscribe('u1', {
      credential: { kind: 'api_key', keyId: 'key-2' },
      send: (chunk) => {
        unboundReceived.push(chunk);
        return true;
      },
      close: () => {},
    });
    const expiresAt = String(Date.now() + 60_000);
    try {
      await hub.notifyPushStream(null, {
        userId: 'u1',
        eventId: 'maact_mact_real_1',
        title: 'Run Morning Brief',
        body: 'Tap to run',
        data: {
          type: 'mobile_assistant.action',
          actionId: 'mact_real_1',
          actionType: 'run_shortcut',
          deviceId: 'dev-1',
          expiresAt,
          tag: 'morning',
          serverOrigin: 'https://im.codes',
          untrustedExtra: 'must-be-dropped',
        },
      });
    } finally {
      unsubscribe();
      unsubscribeUnbound();
    }
    expect(unboundReceived).toEqual([]);
    expect(received).toHaveLength(1);
    const dataLine = received[0]!.split('\n').find((line) => line.startsWith('data: '));
    expect(dataLine).toBeTruthy();
    const parsed = JSON.parse(dataLine!.slice('data: '.length)) as { data?: Record<string, string> };
    expect(parsed.data).toEqual({
      type: 'mobile_assistant.action',
      actionId: 'mact_real_1',
      actionType: 'run_shortcut',
      deviceId: 'dev-1',
      expiresAt,
      tag: 'morning',
      serverOrigin: 'https://im.codes',
    });
  });

  it('isolates device-bound claim, ack, and targeted push without broadcasting to other devices', async () => {
    const db = createMockDb();
    db.devices.set('u1:dev-1', { user_id: 'u1', device_id: 'dev-1', platform: 'ios', push_token: null, push_bundle_id: null });
    db.devices.set('u1:dev-2', { user_id: 'u1', device_id: 'dev-2', platform: 'ios', push_token: 'b'.repeat(64), push_bundle_id: null });
    db.pushTokens.push({ user_id: 'u1', token: 'b'.repeat(64), platform: 'ios' });

    const apnsSpy = vi.spyOn(pushModule, 'sendApnsAlertPayload').mockResolvedValue(undefined);
    const dev1Frames: string[] = [];
    const dev2Frames: string[] = [];
    const unboundFrames: string[] = [];
    const unsubDev2 = pushStreamHub.subscribe('u1', {
      deviceId: 'dev-2',
      send: (frame) => { dev2Frames.push(frame); return true; },
      close: () => {},
    });
    const unsubUnbound = pushStreamHub.subscribe('u1', {
      send: (frame) => { unboundFrames.push(frame); return true; },
      close: () => {},
    });

    try {
      const app = makeApp(db);
      const u1Tok = await signJwt({ sub: 'u1', role: 'user' }, JWT_SECRET);
      await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });

      // Targeted push_tap to dev-1 (no token, no dev-1 SSE subscription) MUST NOT broadcast
      // to dev-2's token or to dev-2 / unbound SSE subscriptions.
      const targetedPushRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actionType: 'copy_clipboard',
          delivery: 'push_tap',
          deviceId: 'dev-1',
          title: 'Only dev-1',
          payload: { text: 'secret' },
        }),
      });
      expect(targetedPushRes.status).toBe(201);
      const targetedPushBody = await targetedPushRes.json() as { push: { sseSent: boolean; apnsSent: number; targetedDeviceMissingToken?: boolean } };
      expect(targetedPushBody.push.apnsSent).toBe(0);
      expect(targetedPushBody.push.sseSent).toBe(false);
      expect(targetedPushBody.push.targetedDeviceMissingToken).toBe(true);
      expect(apnsSpy).not.toHaveBeenCalled();
      expect(dev2Frames).toEqual([]);
      expect(unboundFrames).toEqual([]);

      // Binding dev-1's SSE subscription delivers ONLY to dev-1, never dev-2 or unbound.
      const unsubDev1 = pushStreamHub.subscribe('u1', {
        deviceId: 'dev-1',
        send: (frame) => { dev1Frames.push(frame); return true; },
        close: () => {},
      });
      try {
        const targetedWithSseRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
          method: 'POST',
          headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            actionType: 'copy_clipboard',
            delivery: 'push_tap',
            deviceId: 'dev-1',
            title: 'Only dev-1 SSE',
            payload: { text: 'secret-2' },
          }),
        });
        expect(targetedWithSseRes.status).toBe(201);
        const targetedWithSseBody = await targetedWithSseRes.json() as { push: { sseSent: boolean; apnsSent: number; targetedDeviceMissingToken?: boolean } };
        expect(targetedWithSseBody.push.sseSent).toBe(true);
        expect(targetedWithSseBody.push.apnsSent).toBe(0);
        expect(targetedWithSseBody.push.targetedDeviceMissingToken).toBe(true);
        expect(dev1Frames).toHaveLength(1);
        expect(dev1Frames[0]).toContain('"deviceId":"dev-1"');
        expect(dev2Frames).toEqual([]);
        expect(unboundFrames).toEqual([]);

        // Unbound push_tap still broadcasts to ALL account tokens and SSE subscriptions.
        const broadcastRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
          method: 'POST',
          headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            actionType: 'copy_clipboard',
            delivery: 'push_tap',
            title: 'Any device',
            payload: { text: 'hello' },
          }),
        });
        expect(broadcastRes.status).toBe(201);
        expect(apnsSpy).toHaveBeenCalledTimes(1);
        expect(dev1Frames).toHaveLength(2);
        expect(dev2Frames).toHaveLength(1);
        expect(unboundFrames).toHaveLength(1);
      } finally {
        unsubDev1();
      }

      // Queue one action bound to dev-1 and one unbound action.
      const boundQ = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionType: 'copy_clipboard', delivery: 'queue', deviceId: 'dev-1', title: 'Bound dev-1', payload: { text: '1' } }),
      });
      const unboundQ = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionType: 'copy_clipboard', delivery: 'queue', title: 'Unbound', payload: { text: '2' } }),
      });
      const boundId = (await boundQ.json() as { action: { id: string } }).action.id;
      const unboundId = (await unboundQ.json() as { action: { id: string } }).action.id;

      // Claim with unregistered deviceId -> 404.
      const unregClaim = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.CLAIM, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: 'ghost-dev' }),
      });
      expect(unregClaim.status).toBe(404);

      // Claim without deviceId -> claims ONLY the unbound action, NOT dev-1's bound action.
      const anonClaim = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.CLAIM, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 5 }),
      });
      expect(((await anonClaim.json()) as { actions: Array<{ id: string }> }).actions.map((a) => a.id)).toEqual([unboundId]);

      // dev-2 cannot claim dev-1's bound action.
      const dev2Claim = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.CLAIM, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: 'dev-2', limit: 5 }),
      });
      expect(((await dev2Claim.json()) as { actions: Array<{ id: string }> }).actions).toEqual([]);

      // dev-1 claims its bound action.
      const dev1Claim = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.CLAIM, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: 'dev-1', limit: 5 }),
      });
      expect(((await dev1Claim.json()) as { actions: Array<{ id: string }> }).actions.map((a) => a.id)).toEqual([boundId]);

      // dev-2 and omitted deviceId cannot ack dev-1's bound action (403); dev-1 succeeds (200).
      const ackNoDev = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.ack(boundId), {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });
      expect(ackNoDev.status).toBe(403);
      const ackWrongDev = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.ack(boundId), {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: true, deviceId: 'dev-2' }),
      });
      expect(ackWrongDev.status).toBe(403);
      const ackRightDev = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.ack(boundId), {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: true, deviceId: 'dev-1' }),
      });
      expect(ackRightDev.status).toBe(200);
    } finally {
      unsubDev2();
      unsubUnbound();
    }
  });

  it('validates Shortcuts targets (main + open sub-sessions, rejecting unknown/closed/raw/half-specified), enforces PG envelope limit, serializes attachment lock, and localizes brief', async () => {
    const db = createMockDb();
    let releaseFirstBlob!: () => void;
    let firstBlobStarted!: () => void;
    const firstBlobStartedPromise = new Promise<void>((r) => { firstBlobStarted = r; });
    const firstBlobGate = new Promise<void>((r) => { releaseFirstBlob = r; });
    let holdFirstBlob = true;
    const blobs = new Map<string, Buffer>();
    registerMobileAssistantSmsBlobStorage({
      backend: 'local',
      async write({ key, bytes }) {
        if (holdFirstBlob) {
          holdFirstBlob = false;
          firstBlobStarted();
          await firstBlobGate;
        }
        blobs.set(key, Buffer.from(bytes));
        return { backend: 'local', key, sizeBytes: bytes.byteLength, sha256: 'deadbeef' };
      },
      async read({ key }) { return Buffer.from(blobs.get(key) ?? []); },
      async delete(ref) { blobs.delete(ref.key); },
      async exists() { return true; },
    });

    db.servers.set('srv-1', { id: 'srv-1', user_id: 'u1', name: 'Mac Mini', status: 'online', node_role: 'full', last_heartbeat_at: 100 });
    db.sessions.push(
      { server_id: 'srv-1', name: 'deck_app_brain', project_name: 'app', label: 'Brain', role: 'brain', state: 'idle', updated_at: 300, agent_type: 'codex-sdk' },
      { server_id: 'srv-1', name: 'deck_app_stopped', project_name: 'app', label: 'Stopped', role: 'w1', state: 'stopped', updated_at: 250, agent_type: 'codex-sdk' },
      { server_id: 'srv-1', name: 'deck_app_shell', project_name: 'app', label: 'Shell', role: 'w2', state: 'idle', updated_at: 200, agent_type: 'shell' },
    );
    db.subSessions.push(
      { id: 'sub_open', server_id: 'srv-1', type: 'codex-sdk', label: 'Open Sub', parent_session: 'deck_app_brain', closed_at: null, updated_at: 220 },
      { id: 'sub_closed', server_id: 'srv-1', type: 'codex-sdk', label: 'Closed Sub', parent_session: 'deck_app_brain', closed_at: 1000, updated_at: 210 },
      { id: 'sub_shell', server_id: 'srv-1', type: 'shell', label: 'Raw Sub', parent_session: 'deck_app_brain', closed_at: null, updated_at: 205 },
    );
    db.workReports.push({
      id: 'wr-zh',
      user_id: 'u1',
      title: '1.6.5 就绪',
      summary: '通过',
      category: 'task_result',
      outcome: 'success',
      review_status: 'unread',
      reported_at: 1_700_000_000_000,
    });

    const publishedEnvelopes: string[] = [];
    const bus = new PostgresClusterPubSubBus(
      { execute: async (_sql: string, params?: unknown[]) => { publishedEnvelopes.push(String(params?.[1] ?? '')); } },
      'postgres://unused',
    );
    const dispatchSpy = vi.spyOn(WsBridge, 'dispatchInboundRouteClusterWithAck').mockImplementation(async (serverId, payload) => {
      await bus.publish('bot_inbound_route', JSON.stringify({
        originPodId: 'x'.repeat(64),
        serverId,
        requestId: '0'.repeat(36),
        payload,
      }));
      return true;
    });

    const app = makeApp(db);
    const u1Tok = await signJwt({ sub: 'u1', role: 'user' }, JWT_SECRET);

    // Discovery returns active non-raw main + open non-raw sub only.
    const targetsRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_TARGETS, {
      headers: { Authorization: `Bearer ${u1Tok}` },
    });
    const targets = await targetsRes.json() as { sessions: Array<{ sessionName: string }> };
    expect(targets.sessions.map((s) => s.sessionName)).toEqual(['deck_app_brain', 'deck_sub_sub_open']);

    // Reject half-specified, unknown, stopped, raw, and closed sub-session targets.
    const sendJson = (body: Record<string, unknown>) => app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_SEND, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect((await sendJson({ text: 'hi', serverId: 'srv-1' })).status).toBe(400);
    expect((await sendJson({ text: 'hi', sessionName: 'deck_app_brain' })).status).toBe(400);
    expect((await sendJson({ text: 'hi', serverId: 'srv-1', sessionName: 'deck_missing' })).status).toBe(404);
    expect((await sendJson({ text: 'hi', serverId: 'srv-1', sessionName: 'deck_app_stopped' })).status).toBe(400);
    expect((await sendJson({ text: 'hi', serverId: 'srv-1', sessionName: 'deck_app_shell' })).status).toBe(400);
    expect((await sendJson({ text: 'hi', serverId: 'srv-1', sessionName: 'deck_sub_sub_closed' })).status).toBe(404);
    expect((await sendJson({ text: 'hi', serverId: 'srv-1', sessionName: 'deck_sub_sub_shell' })).status).toBe(400);
    expect((await sendJson({ text: 'hi', serverId: 'srv-1', sessionName: 'deck_sub_sub_open' })).status).toBe(200);

    // Oversized Chinese prompt is rejected with 413 BEFORE writing any blob/row.
    const fdOversized = new FormData();
    fdOversized.set('text', '中'.repeat(2_600)); // ~7,800 UTF-8 bytes > 7,600 envelope limit
    fdOversized.append('file', new File(['skip'], 'skip.txt', { type: 'text/plain' }));
    const overRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_SEND, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}` },
      body: fdOversized,
    });
    expect(overRes.status).toBe(413);
    expect(blobs.size).toBe(0);
    expect(db.smsMessages.length).toBe(0);

    // Paused blob upload holds the shared per-user SMS write lock so concurrent SMS waits
    // and never jumps ahead of the Shortcuts row's `afterSeq` cursor.
    const fdValid = new FormData();
    fdValid.set('text', '中'.repeat(2_000)); // ~6,000 UTF-8 bytes + attachment manifest fits < 7,600
    fdValid.append('file', new File(['ok'], 'note.txt', { type: 'text/plain' }));
    const shortcutPromise = app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_SEND, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}` },
      body: fdValid,
    });
    await firstBlobStartedPromise;

    let smsFinishedWhileBlobPaused = false;
    const smsPromise = ingestSmsItems({
      db: db as unknown as Database,
      userId: 'u1',
      source: 'android_push',
      sender: '95555',
      items: [{
        sourceMsgId: 's1',
        sender: '95555',
        body: 'Inflow 100',
        receivedAt: Date.now(),
        deviceName: null,
        category: 'sms',
        title: null,
        appName: null,
        packageName: null,
        metadata: null,
      }],
      filterConfig: { filterMode: 'all', blockOtp: false, allowSenders: [], allowKeywords: [], denySenders: [], denyKeywords: [], allowApps: [], denyApps: [] },
      dispatchRules: false,
    }).then((res) => {
      smsFinishedWhileBlobPaused = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(smsFinishedWhileBlobPaused).toBe(false);
    releaseFirstBlob();
    const [shortcutRes] = await Promise.all([shortcutPromise, smsPromise]);
    expect(shortcutRes.status).toBe(200);
    expect(publishedEnvelopes.length).toBe(2); // sub-session send + long Chinese + attachment send
    expect(Buffer.byteLength(publishedEnvelopes[1]!, 'utf8')).toBeLessThanOrEqual(7900);
    expect(dispatchSpy).toHaveBeenCalledTimes(2);
    expect(db.smsMessages.map((m) => Number(m.seq))).toEqual([1, 2]);
    expect(db.sqlLog.some((s) => s.includes('pg_advisory_xact_lock'))).toBe(true);

    // Distinct transaction events (same sender/body/bucket, different title/metadata) BOTH persist and trigger rules.
    db.smsRules.push({
      id: 'rule_tx_1',
      user_id: 'u1',
      name: 'Tx Ledger',
      enabled: true,
      device_id: null,
      webhook_id: null,
      categories_json: JSON.stringify(['transaction']),
      title_contains: null,
      app_contains: 'Alipay',
      sender_contains: null,
      body_contains: null,
      skip_otp: false,
      target_server_id: 'srv-1',
      target_session_name: 'deck_app_brain',
      prompt: 'Record tx',
      last_triggered_at: null,
      last_status: null,
      trigger_count: 0,
      created_at: 1,
      updated_at: 1,
    });
    const txBase = {
      sourceMsgId: null,
      sender: 'Alipay',
      body: 'Payment completed',
      receivedAt: 1_700_000_000_000,
      deviceName: 'Pixel',
      category: 'transaction' as const,
      appName: 'Alipay',
      packageName: 'com.eg.android.AlipayGphone',
    };
    const txRes = await ingestSmsItems({
      db: db as unknown as Database,
      userId: 'u1',
      source: 'android_notification',
      deviceId: 'dev-1',
      items: [
        { ...txBase, title: 'Received 100 CNY', metadata: { amount: 100 } },
        { ...txBase, title: 'Received 200 CNY', metadata: { amount: 200 } },
        { ...txBase, title: 'Received 100 CNY', metadata: { amount: 100 } }, // exact retry -> deduped
      ],
      filterConfig: { filterMode: 'all', blockOtp: false, allowSenders: [], allowKeywords: [], denySenders: [], denyKeywords: [], allowApps: [], denyApps: [] },
      dispatchRules: true,
    });
    expect(txRes.accepted).toBe(2);
    expect(txRes.deduped).toBe(1);
    expect(txRes.rulesTriggered).toBe(2);
    expect(txRes.rulesDispatched).toBe(2);

    // Localized voice brief (zh-CN and en).
    const zhBrief = await app.request(`${MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_BRIEF}?lang=zh-CN`, {
      headers: { Authorization: `Bearer ${u1Tok}` },
    });
    expect(((await zhBrief.json()) as { summary: string }).summary).toContain('当前有 0 个进行中任务');
    const enBrief = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_BRIEF, {
      headers: { Authorization: `Bearer ${u1Tok}`, 'Accept-Language': 'en-US' },
    });
    expect(((await enBrief.json()) as { summary: string }).summary).toContain('0 active tasks');
  });

  it('closes round 2 P0s: exact smsatt_ envelope boundary, reused sourceMsgId dedup, strict rule text validation, strict claim parsing, and expired approval count', async () => {
    // 1. Exact attachment ID preflight check (5 × smsatt_<24> = 15 bytes longer than att_<24>).
    const db = createMockDb();
    const { storage, blobs } = createFakeBlobStorage();
    registerMobileAssistantSmsBlobStorage(storage);
    db.servers.set('srv-1', { id: 'srv-1', user_id: 'u1', name: 'Mac Mini', status: 'online', node_role: 'full', last_heartbeat_at: 100 });
    db.sessions.push({ server_id: 'srv-1', name: 'deck_app_brain', project_name: 'app', label: 'Brain', role: 'brain', state: 'idle', updated_at: 300, agent_type: 'codex-sdk' });
    vi.spyOn(WsBridge, 'dispatchInboundRouteClusterWithAck').mockResolvedValue(true);
    const app = makeApp(db);
    const u1Tok = await signJwt({ sub: 'u1', role: 'user' }, JWT_SECRET);

    const sampleRealAttachments = Array.from({ length: 5 }, (_, i) => ({
      id: `smsatt_${String(i).padStart(24, '0')}`,
      filename: `f${i}.txt`,
      mimeType: 'text/plain',
      sizeBytes: 1,
    }));
    const baseBytes = buildShortcutDispatchPayload({
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      commandId: 'msc_1700000000000_0123456789ab',
      prompt: '',
      title: null,
      attachments: sampleRealAttachments,
    }).envelopeBytes;
    const exactFitLen = 7_600 - baseBytes;
    expect(exactFitLen).toBeGreaterThan(100);

    // 7,601 bytes with real `smsatt_` IDs (would pass if underestimated with `att_`): MUST reject 413 with zero writes.
    const fdOver1 = new FormData();
    fdOver1.set('text', 'a'.repeat(exactFitLen + 1));
    for (let i = 0; i < 5; i += 1) {
      fdOver1.append('file', new File(['x'], `f${i}.txt`, { type: 'text/plain' }));
    }
    const over1Res = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_SEND, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}` },
      body: fdOver1,
    });
    expect(over1Res.status).toBe(413);
    expect(blobs.size).toBe(0);
    expect(db.smsMessages.length).toBe(0);

    // Exactly 7,600 bytes with real `smsatt_` IDs: MUST succeed 200 and persist all 5 attachments.
    const fdExact = new FormData();
    fdExact.set('text', 'a'.repeat(exactFitLen));
    for (let i = 0; i < 5; i += 1) {
      fdExact.append('file', new File(['x'], `f${i}.txt`, { type: 'text/plain' }));
    }
    const exactRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_SEND, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}` },
      body: fdExact,
    });
    expect(exactRes.status).toBe(200);
    const exactBody = await exactRes.json() as { attachmentsAccepted: number; attachments: Array<{ id: string }> };
    expect(exactBody.attachmentsAccepted).toBe(5);
    expect(exactBody.attachments.every((a) => a.id.startsWith('smsatt_'))).toBe(true);
    expect(blobs.size).toBe(5);

    // 2. Reused sourceMsgId=42 for distinct transaction notifications persists & triggers both; reordered metadata retry deduplicates.
    db.smsRules.push({
      id: 'rule_tx_id',
      user_id: 'u1',
      name: 'Tx Reused ID',
      enabled: true,
      device_id: null,
      webhook_id: null,
      categories_json: JSON.stringify(['transaction']),
      title_contains: null,
      app_contains: 'Alipay',
      sender_contains: null,
      body_contains: null,
      skip_otp: false,
      target_server_id: 'srv-1',
      target_session_name: 'deck_app_brain',
      prompt: 'Record reused tx',
      last_triggered_at: null,
      last_status: null,
      trigger_count: 0,
      created_at: 1,
      updated_at: 1,
    });
    const reusedTx = await ingestSmsItems({
      db: db as unknown as Database,
      userId: 'u1',
      source: 'android_notification',
      deviceId: 'dev-1',
      items: [
        { sourceMsgId: '42', sender: 'Alipay', title: 'Paid', body: 'Order paid', receivedAt: 1_700_000_000_000, deviceName: 'Pixel', category: 'transaction', appName: 'Alipay', packageName: 'com.eg.android.AlipayGphone', metadata: { amount: 100, merchant: 'A' } },
        { sourceMsgId: '42', sender: 'Alipay', title: 'Paid', body: 'Order paid', receivedAt: 1_700_000_000_100, deviceName: 'Pixel', category: 'transaction', appName: 'Alipay', packageName: 'com.eg.android.AlipayGphone', metadata: { amount: 200, merchant: 'A' } },
        { sourceMsgId: '42', sender: 'Alipay', title: 'Paid', body: 'Order paid', receivedAt: 1_700_000_000_200, deviceName: 'Pixel', category: 'transaction', appName: 'Alipay', packageName: 'com.eg.android.AlipayGphone', metadata: { merchant: 'A', amount: 100 } },
      ],
      filterConfig: { filterMode: 'all', blockOtp: false, allowSenders: [], allowKeywords: [], denySenders: [], denyKeywords: [], allowApps: [], denyApps: [] },
      dispatchRules: true,
    });
    expect(reusedTx.accepted).toBe(2);
    expect(reusedTx.deduped).toBe(1);
    expect(reusedTx.rulesTriggered).toBe(2);

    // 3. Strict validation for titleContains, appContains, senderContains, bodyContains on create and PATCH.
    const ruleStore = new Map<string, Record<string, unknown>>();
    const ruleDb = {
      async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
        if (sql.includes('FROM servers')) return { id: String(params[0]) } as T;
        if (sql.includes('FROM sessions') && sql.includes('agent_type')) return null;
        if (sql.includes('FROM sub_sessions')) return null;
        if (sql.includes('COUNT(*)')) return { cnt: ruleStore.size } as T;
        if (sql.includes('FROM mobile_assistant_sms_rules') && sql.includes('WHERE id = $1')) {
          return (ruleStore.get(String(params[0])) ?? null) as T | null;
        }
        if (sql.startsWith('UPDATE mobile_assistant_sms_rules')) {
          const existing = ruleStore.get(String(params[0]));
          if (!existing) return null;
          const updated = {
            ...existing,
            name: params[2],
            enabled: params[3],
            device_id: params[4],
            webhook_id: params[5],
            sender_contains: params[6],
            body_contains: params[7],
            skip_otp: params[8],
            target_server_id: params[9],
            target_session_name: params[10],
            prompt: params[11],
            updated_at: params[12],
            categories_json: params[13],
            title_contains: params[14],
            app_contains: params[15],
          };
          ruleStore.set(String(params[0]), updated);
          return updated as T;
        }
        return null;
      },
      async query<T>(): Promise<T[]> { return []; },
      async execute(sql: string, params: unknown[] = []): Promise<void> {
        if (sql.startsWith('INSERT INTO mobile_assistant_sms_rules')) {
          ruleStore.set(String(params[0]), {
            id: params[0],
            user_id: params[1],
            name: params[2],
            enabled: params[3],
            device_id: params[4],
            webhook_id: params[5],
            sender_contains: params[6],
            body_contains: params[7],
            skip_otp: params[8],
            target_server_id: params[9],
            target_session_name: params[10],
            prompt: params[11],
            last_triggered_at: null,
            last_status: null,
            trigger_count: 0,
            created_at: params[12],
            updated_at: params[12],
            categories_json: params[13],
            title_contains: params[14],
            app_contains: params[15],
          });
        }
      },
    } as unknown as Database;

    const tooLong = 'x'.repeat(MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS + 1);
    for (const field of ['titleContains', 'appContains', 'senderContains', 'bodyContains'] as const) {
      const badLen = await createSmsRule(ruleDb, 'u1', {
        name: 'Bad',
        targetServerId: 'srv-1',
        targetSessionName: 'deck_app_brain',
        prompt: 'Go',
        [field]: tooLong,
      });
      expect(badLen.ok).toBe(false);
      if (!badLen.ok) expect(badLen.status).toBe(400);

      const badType = await createSmsRule(ruleDb, 'u1', {
        name: 'Bad',
        targetServerId: 'srv-1',
        targetSessionName: 'deck_app_brain',
        prompt: 'Go',
        [field]: 12345,
      });
      expect(badType.ok).toBe(false);
      if (!badType.ok) expect(badType.status).toBe(400);
    }
    expect(ruleStore.size).toBe(0);

    const createdRule = await createSmsRule(ruleDb, 'u1', {
      name: 'Valid',
      targetServerId: 'srv-1',
      targetSessionName: 'deck_app_brain',
      prompt: 'Go',
      titleContains: 'Invoice',
      appContains: 'Mail',
      senderContains: 'billing@',
      bodyContains: 'total',
    });
    expect(createdRule.ok).toBe(true);
    if (createdRule.ok) {
      for (const field of ['titleContains', 'appContains', 'senderContains', 'bodyContains'] as const) {
        const badPatchLen = await updateSmsRule(ruleDb, 'u1', createdRule.value.id, { [field]: tooLong });
        expect(badPatchLen.ok).toBe(false);
        if (!badPatchLen.ok) expect(badPatchLen.status).toBe(400);

        const badPatchType = await updateSmsRule(ruleDb, 'u1', createdRule.value.id, { [field]: { bad: true } });
        expect(badPatchType.ok).toBe(false);
        if (!badPatchType.ok) expect(badPatchType.status).toBe(400);
      }
      // Existing restrictions MUST remain intact after rejected PATCHes.
      const storedAfterReject = ruleStore.get(createdRule.value.id)!;
      expect(storedAfterReject.title_contains).toBe('Invoice');
      expect(storedAfterReject.app_contains).toBe('Mail');
      expect(storedAfterReject.sender_contains).toBe('billing@');
      expect(storedAfterReject.body_contains).toBe('total');

      // Explicit empty string or null clears cleanly.
      const cleared = await updateSmsRule(ruleDb, 'u1', createdRule.value.id, {
        titleContains: '',
        appContains: null,
      });
      expect(cleared.ok).toBe(true);
      expect(ruleStore.get(createdRule.value.id)!.title_contains).toBeNull();
      expect(ruleStore.get(createdRule.value.id)!.app_contains).toBeNull();
    }

    // 4. POST /actions/claim strictly rejects malformed JSON, non-objects, bad tags, and invalid limits without consuming queued actions.
    await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    const queuedRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionType: 'copy_clipboard', delivery: 'queue', title: 'Stay queued', payload: { text: 'ok' } }),
    });
    const queuedId = (await queuedRes.json() as { action: { id: string } }).action.id;

    const badClaims: Array<string> = [
      '{not-json',
      '[]',
      'null',
      '"str"',
      JSON.stringify({ tag: 123 }),
      JSON.stringify({ tag: 't'.repeat(MOBILE_ASSISTANT_ACTION_LIMITS.MAX_TAG_CHARS + 1) }),
      JSON.stringify({ limit: 0 }),
      JSON.stringify({ limit: MOBILE_ASSISTANT_ACTION_LIMITS.MAX_CLAIM_LIMIT + 1 }),
      JSON.stringify({ limit: 1.5 }),
      JSON.stringify({ limit: '5' }),
    ];
    for (const raw of badClaims) {
      const res = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.CLAIM, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u1Tok}`, 'Content-Type': 'application/json' },
        body: raw,
      });
      expect(res.status, `claim body=${raw}`).toBe(400);
    }

    // Original queued action MUST still be claimable via empty body default.
    const goodClaim = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.CLAIM, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u1Tok}` },
    });
    expect(goodClaim.status).toBe(200);
    expect(((await goodClaim.json()) as { actions: Array<{ id: string }> }).actions.map((a) => a.id)).toEqual([queuedId]);

    // 5. GET /shortcuts/brief excludes expired and exactly-at-now pending approvals.
    const now = Date.now();
    db.approvals.push(
      { user_id: 'u1', status: 'pending', expires_at: now - 10_000 },
      { user_id: 'u1', status: 'pending', expires_at: now },
      { user_id: 'u1', status: 'pending', expires_at: now + 60_000 },
    );
    const zhBriefRes = await app.request(`${MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_BRIEF}?lang=zh-CN`, {
      headers: { Authorization: `Bearer ${u1Tok}` },
    });
    const zhBriefBody = await zhBriefRes.json() as { pendingApprovalsCount: number; summary: string };
    expect(zhBriefBody.pendingApprovalsCount).toBe(1);
    expect(zhBriefBody.summary).toContain('1 项待审批');
    const enBriefRes = await app.request(MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_BRIEF, {
      headers: { Authorization: `Bearer ${u1Tok}`, 'Accept-Language': 'en-US' },
    });
    const enBriefBody = await enBriefRes.json() as { pendingApprovalsCount: number; summary: string };
    expect(enBriefBody.pendingApprovalsCount).toBe(1);
    expect(enBriefBody.summary).toContain('1 pending approval');
  });

  it('dispatches Android reverse actions as high-priority data-only FCM with bounded TTL and unregistered cleanup', async () => {
    pushModule.resetFcmAuthCacheForTesting();
    const pair = await generateKeyPair('RS256', { extractable: true });
    const privateKeyPem = await exportPKCS8(pair.privateKey);
    const fcmServiceAccount = JSON.stringify({
      project_id: 'actions-fcm-proj',
      client_email: 'fcm@actions-fcm-proj.iam.gserviceaccount.com',
      private_key: privateKeyPem,
    });

    const fcmRequests: Array<{ message: Record<string, unknown> }> = [];
    let nextFcmStatus = 200;
    let nextFcmBody: Record<string, unknown> = { name: 'projects/actions-fcm-proj/messages/1' };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'tok-actions-1', expires_in: 3600 }), { status: 200 });
      }
      fcmRequests.push(JSON.parse(String(init?.body ?? '{}')) as { message: Record<string, unknown> });
      return new Response(JSON.stringify(nextFcmBody), { status: nextFcmStatus });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(globalTaskHub, 'notifyPushStream').mockResolvedValue(undefined);
    vi.spyOn(globalTaskHub, 'hasPushStreamTargetForDevice').mockReturnValue(false);

    const db = createMockDb();
    const deletedTokens: string[] = [];
    const origExecute = db.execute.bind(db);
    db.execute = async (sql: string, params: unknown[] = []) => {
      if (sql.includes('DELETE FROM push_tokens')) {
        const tok = String(params[0]);
        deletedTokens.push(tok);
        const idx = db.pushTokens.findIndex((row) => row.token === tok);
        if (idx >= 0) db.pushTokens.splice(idx, 1);
        return;
      }
      return origExecute(sql, params);
    };

    const env = {
      DB: db as unknown as Database,
      JWT_SIGNING_KEY: JWT_SECRET,
      SERVER_URL: 'https://im.example.test',
      FCM_SERVICE_ACCOUNT_JSON: fcmServiceAccount,
    } as unknown as Env;

    const baseAction: MobileAssistantAction = {
      id: 'mact_fcm_data_1',
      deviceId: 'android-1',
      delivery: MOBILE_ASSISTANT_ACTION_DELIVERY.PUSH_TAP,
      status: MOBILE_ASSISTANT_ACTION_STATUS.PENDING,
      actionType: MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST,
      title: 'Run Broadcast',
      body: 'Trigger automation',
      payload: { broadcastAction: 'com.example.RUN' },
      tag: 'ops-alert',
      originServerId: 'srv-1',
      originSessionName: 'deck_app_brain',
      result: null,
      errorMessage: null,
      createdAt: 1_700_000_000_000,
      expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
      claimedAt: null,
      completedAt: null,
    };

    db.devices.set('u1:android-1', {
      user_id: 'u1',
      device_id: 'android-1',
      platform: 'android',
      push_token: 'fcm-tok-wire-1',
      push_bundle_id: null,
    });
    db.pushTokens.push(
      { user_id: 'u1', token: 'fcm-tok-wire-1', platform: 'android' },
      { user_id: 'u1', token: 'fcm-tok-other', platform: 'android' },
    );

    try {
      // 1. 7-day action sends strictly data-only FCM to ONLY the targeted token.
      const summary = await dispatchMobileAssistantActionPush({
        db: db as unknown as Database,
        env,
        userId: 'u1',
        action: baseAction,
      });
      expect(summary).toMatchObject({ sseSent: false, apnsSent: 0, fcmSent: 1, jpushSent: 0, errors: 0 });
      expect(fcmRequests).toHaveLength(1);
      const msg = fcmRequests[0]!.message;
      const android = msg.android as Record<string, unknown>;
      expect(msg.token).toBe('fcm-tok-wire-1');
      expect(msg.notification).toBeUndefined();
      expect('notification' in msg).toBe(false);
      expect(android.notification).toBeUndefined();
      expect('notification' in android).toBe(false);
      expect(android.priority).toBe('HIGH');
      const ttlMatch = /^(\d+)s$/.exec(String(android.ttl));
      expect(ttlMatch).not.toBeNull();
      const ttlSec = Number(ttlMatch![1]);
      expect(ttlSec).toBeGreaterThanOrEqual(604_700);
      expect(ttlSec).toBeLessThanOrEqual(2_419_200);
      expect(msg.data).toMatchObject({
        type: MOBILE_ASSISTANT_ACTION_PUSH_TYPE,
        actionId: 'mact_fcm_data_1',
        actionType: MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST,
        title: 'Run Broadcast',
        body: 'Trigger automation',
        expiresAt: String(Math.trunc(baseAction.expiresAt)),
        deviceId: 'android-1',
        tag: 'ops-alert',
        serverOrigin: 'https://im.example.test',
      });

      // 2. Expired and sub-second expiresAt clamp cleanly to >= 10s; huge TTL clamps to 2,419,200s.
      for (const expiresAt of [Date.now() - 60_000, Date.now() + 200, Number.NaN]) {
        fcmRequests.length = 0;
        await dispatchMobileAssistantActionPush({
          db: db as unknown as Database,
          env,
          userId: 'u1',
          action: { ...baseAction, expiresAt },
        });
        expect((fcmRequests[0]!.message.android as Record<string, unknown>).ttl).toBe('10s');
      }

      fcmRequests.length = 0;
      await pushModule.sendFcmDataOnly('fcm-tok-cap', { type: 'test' }, 9_999_999, fcmServiceAccount);
      expect((fcmRequests[0]!.message.android as Record<string, unknown>).ttl).toBe('2419200s');

      // 3. Unregistered FCM token (404 UNREGISTERED and 410) is deleted from push_tokens cleanly.
      nextFcmStatus = 404;
      nextFcmBody = { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } };
      const err404Summary = await dispatchMobileAssistantActionPush({
        db: db as unknown as Database,
        env,
        userId: 'u1',
        action: baseAction,
      });
      expect(err404Summary).toMatchObject({ fcmSent: 0, errors: 1 });
      expect(deletedTokens).toEqual(['fcm-tok-wire-1']);
      expect(db.pushTokens.map((t) => t.token)).toEqual(['fcm-tok-other']);

      db.pushTokens.push({ user_id: 'u1', token: 'fcm-tok-wire-410', platform: 'android' });
      db.devices.set('u1:android-1', {
        user_id: 'u1',
        device_id: 'android-1',
        platform: 'android',
        push_token: 'fcm-tok-wire-410',
        push_bundle_id: null,
      });
      nextFcmStatus = 410;
      nextFcmBody = { error: { status: 'GONE' } };
      const err410Summary = await dispatchMobileAssistantActionPush({
        db: db as unknown as Database,
        env,
        userId: 'u1',
        action: baseAction,
      });
      expect(err410Summary).toMatchObject({ fcmSent: 0, errors: 1 });
      expect(deletedTokens).toEqual(['fcm-tok-wire-1', 'fcm-tok-wire-410']);
      expect(db.pushTokens.map((t) => t.token)).toEqual(['fcm-tok-other']);
    } finally {
      pushModule.resetFcmAuthCacheForTesting();
      vi.unstubAllGlobals();
    }
  });
});
