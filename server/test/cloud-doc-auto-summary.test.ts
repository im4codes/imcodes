import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import {
  updateCloudDocAutoAiSummaryIfUnchanged,
  type CloudDocRow,
} from '../src/db/cloud-docs.js';
import {
  createCloudDocsRoutes,
  registerCloudDocSummaryRuntimeDeps,
  scheduleCloudDocAutoSummary,
  signCloudDocAutoSummaryToken,
} from '../src/routes/cloud-docs.js';
import { LocalCloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import { WsBridge } from '../src/ws/bridge.js';
import {
  CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL,
  DaemonPodRebalancer,
  type RebalanceBridgeTarget,
} from '../src/ws/daemon-pod-rebalance.js';
import { signJwt, sha256Hex } from '../src/security/crypto.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { CLOUD_DOC_AUTO_SUMMARY_WS } from '../../shared/cloud-docs.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { USER_STATUS } from '../../shared/user-status.js';

const SIGNING_KEY = 'cloud-doc-auto-summary-signing-key-32';
const DAEMON_TOKEN = 'owner-daemon-secret';
const CTRL_TOKEN = 'ctrl-daemon-secret';

function createFakeCloudDocsSummaryDb(opts: { sharedHost?: boolean } = {}) {
  const docs = new Map<string, CloudDocRow & { ai_summary_claimed_sha256?: string | null; ai_summary_claimed_at?: number; ai_summary_claim_token?: string | null }>();
  const servers = new Map<string, Record<string, unknown>>([
    ['srv-1', { id: 'srv-1', name: 'Node 1', user_id: 'owner-1', team_id: null, token_hash: sha256Hex(DAEMON_TOKEN), node_role: NODE_ROLE.FULL, revoked_at: null, status: 'online' }],
    ['srv-2', { id: 'srv-2', name: 'Node 2', user_id: 'owner-1', team_id: null, token_hash: sha256Hex('owner-daemon-2-secret'), node_role: NODE_ROLE.FULL, revoked_at: null, status: 'online' }],
    ['srv-ctrl', { id: 'srv-ctrl', name: 'Ctrl', user_id: 'owner-1', team_id: null, token_hash: sha256Hex(CTRL_TOKEN), node_role: NODE_ROLE.CONTROLLED, revoked_at: null, status: 'online' }],
  ]);

  const db = {
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('UPDATE cloud_docs SET ai_summary_claimed_sha256 = $3')) {
        const [id, userId, contentSha, now, expireBefore, claimToken] = params as [string, string, string, number, number, string];
        const doc = docs.get(id);
        if (
          !doc
          || doc.user_id !== userId
          || doc.ai_summary_source !== 'auto'
          || doc.content_sha256 !== contentSha
          || (doc.ai_summary_claimed_sha256 === contentSha && (doc.ai_summary_claimed_at ?? 0) >= expireBefore)
        ) {
          return null;
        }
        doc.ai_summary_claimed_sha256 = contentSha;
        doc.ai_summary_claimed_at = now;
        doc.ai_summary_claim_token = claimToken;
        return { ...doc } as unknown as T;
      }
      if (s.startsWith('UPDATE cloud_docs SET ai_summary_claimed_at = $4')) {
        const [id, userId, contentSha, now, claimToken, validSince] = params as [string, string, string, number, string, number];
        const doc = docs.get(id);
        if (
          !doc
          || doc.user_id !== userId
          || doc.ai_summary_source !== 'auto'
          || doc.content_sha256 !== contentSha
          || doc.ai_summary_claimed_sha256 !== contentSha
          || doc.ai_summary_claim_token !== claimToken
          || (doc.ai_summary_claimed_at ?? 0) < validSince
        ) {
          return null;
        }
        doc.ai_summary_claimed_at = now;
        return { id: doc.id } as unknown as T;
      }
      if (s.startsWith('UPDATE cloud_docs SET ai_summary_claimed_sha256 = NULL')) {
        const [id, contentSha, claimToken] = params as [string, string, string];
        const doc = docs.get(id);
        if (doc && doc.ai_summary_claimed_sha256 === contentSha && doc.ai_summary_claim_token === claimToken) {
          doc.ai_summary_claimed_sha256 = null;
          doc.ai_summary_claimed_at = 0;
          doc.ai_summary_claim_token = null;
          return { id: doc.id } as unknown as T;
        }
        return null;
      }
      if (s.startsWith('UPDATE cloud_docs SET ai_summary = $1 WHERE id = $2 AND user_id = $3 AND content_sha256 = $4')) {
        const [aiSummary, id, userId, expectedSha] = params as [string, string, string, string];
        const doc = docs.get(id);
        if (!doc || doc.user_id !== userId || doc.content_sha256 !== expectedSha || doc.ai_summary_source !== 'auto') {
          return null;
        }
        doc.ai_summary = aiSummary;
        return { id: doc.id } as unknown as T;
      }
      if (s.includes('FROM cloud_docs WHERE id = $1')) {
        return (docs.get(params[0] as string) ?? null) as unknown as T;
      }
      if (s.includes('FROM users WHERE id = $1')) {
        const id = params[0] as string;
        if (id === 'owner-1' || id === 'user-bob') {
          return { id, status: USER_STATUS.ACTIVE, sessions_valid_after: 0 } as unknown as T;
        }
        return null;
      }
      if (s.includes('FROM servers WHERE id = $1')) {
        const row = servers.get(params[0] as string);
        return row ? ({ ...row, owner_status: USER_STATUS.ACTIVE } as unknown as T) : null;
      }
      return null;
    },
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM servers WHERE user_id = $1')) {
        return [...servers.values()].filter((r) => r.user_id === params[0]) as unknown as T[];
      }
      if (opts.sharedHost && s.includes('FROM server_shares')) {
        return [{ shared: true }] as unknown as T[];
      }
      return [] as T[];
    },
    async execute(sql?: string, params: unknown[] = []): Promise<{ changes: number }> {
      const s = (sql ?? '').replace(/\s+/g, ' ').trim();
      if (s.startsWith('UPDATE cloud_docs SET ai_summary_claimed_sha256 = NULL')) {
        const [id, contentSha] = params as [string, string];
        const doc = docs.get(id);
        if (doc && doc.ai_summary_claimed_sha256 === contentSha) {
          doc.ai_summary_claimed_sha256 = null;
          doc.ai_summary_claimed_at = 0;
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      return { changes: 1 };
    },
    async exec(): Promise<void> {},
  } as unknown as Database;

  const env = {
    DB: db,
    JWT_SIGNING_KEY: SIGNING_KEY,
    BOT_ENCRYPTION_KEY: 'a'.repeat(32),
    TRUSTED_PROXIES: '',
    SERVER_URL: 'http://localhost',
  } as unknown as Env;

  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdoc-auto-sum-'));
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = env;
    await next();
  });
  app.route('/api', createCloudDocsRoutes(new LocalCloudDocStorage(storageDir)));

  return { app, db, env, docs, storageDir };
}

function makeDocRow(overrides: Partial<CloudDocRow> = {}): CloudDocRow {
  const now = Date.now();
  return {
    id: 'cdoc_1',
    user_id: 'owner-1',
    folder_id: null,
    name: 'plan.md',
    ext: '.md',
    mime_type: 'text/markdown',
    size_bytes: 128,
    content_sha256: 'sha_v1',
    storage_key: 'owner-1/cdoc_1/v1',
    doc_version: 1,
    save_seq: 0,
    write_lease_token: null,
    write_lease_epoch: 0,
    write_lease_expires_at: null,
    ai_index_mode: 'default',
    ai_summary: 'Initial rule summary',
    ai_summary_source: 'auto',
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function userBearer(userId = 'owner-1') {
  return signJwt({ sub: userId, role: 'owner', type: ACCOUNT_SESSION_JWT_TYPE }, SIGNING_KEY, 300);
}

describe('cloud-docs async auto-summary & CAS writeback', () => {
  beforeEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    vi.restoreAllMocks();
  });

  it('updateCloudDocAutoAiSummaryIfUnchanged enforces auto source and matching content_sha256', async () => {
    const { db, docs } = createFakeCloudDocsSummaryDb();
    docs.set('cdoc_1', makeDocRow());
    docs.set('cdoc_manual', makeDocRow({ id: 'cdoc_manual', ai_summary: 'Pinned manual note', ai_summary_source: 'manual' }));

    // Matching sha + auto updates summary (sanitizing control chars and bounding length)
    expect(await updateCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cdoc_1',
      userId: 'owner-1',
      expectedContentSha256: 'sha_v1',
      aiSummary: 'LLM refined\n<rollout> architecture summary.',
    })).toBe(true);
    expect(docs.get('cdoc_1')!.ai_summary).toBe('LLM refined rollout architecture summary.');

    // Stale sha rejected
    expect(await updateCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cdoc_1',
      userId: 'owner-1',
      expectedContentSha256: 'sha_old',
      aiSummary: 'Should not overwrite',
    })).toBe(false);
    expect(docs.get('cdoc_1')!.ai_summary).toBe('LLM refined rollout architecture summary.');

    // Manual summary untouched
    expect(await updateCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cdoc_manual',
      userId: 'owner-1',
      expectedContentSha256: 'sha_v1',
      aiSummary: 'Attempt override manual',
    })).toBe(false);
    expect(docs.get('cdoc_manual')!.ai_summary).toBe('Pinned manual note');
  });

  it('POST /api/cloud-docs/:id/auto-summary enforces ownership, body validation, CAS guard, and shared-host summaryToken', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    ctx.docs.set('cdoc_1', makeDocRow());
    ctx.docs.set('cdoc_manual', makeDocRow({ id: 'cdoc_manual', ai_summary: 'Manual', ai_summary_source: 'manual' }));

    // Non-owner forbidden
    expect((await ctx.app.request('/api/cloud-docs/cdoc_1/auto-summary', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userBearer('user-bob')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentSha256: 'sha_v1', aiSummary: 'Summary' }),
    })).status).toBe(404);

    // Controlled node blocked
    expect((await ctx.app.request('/api/cloud-docs/cdoc_1/auto-summary', {
      method: 'POST',
      headers: { Authorization: `Bearer ${CTRL_TOKEN}`, [SERVER_ID_HEADER]: 'srv-ctrl', 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentSha256: 'sha_v1', aiSummary: 'Summary' }),
    })).status).toBe(403);

    // Owner daemon writeback succeeds on matching sha + auto
    const daemonRes = await ctx.app.request('/api/cloud-docs/cdoc_1/auto-summary', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, [SERVER_ID_HEADER]: 'srv-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentSha256: 'sha_v1', aiSummary: 'Owner daemon refined summary.' }),
    });
    expect(daemonRes.status).toBe(200);
    await expect(daemonRes.json()).resolves.toEqual({ ok: true, updated: true });
    expect(ctx.docs.get('cdoc_1')!.ai_summary).toBe('Owner daemon refined summary.');

    // Shared-host daemon without authority requires matching signed summaryToken bound to selected serverId
    const sharedCtx = createFakeCloudDocsSummaryDb({ sharedHost: true });
    sharedCtx.docs.set('cdoc_1', makeDocRow());
    expect((await sharedCtx.app.request('/api/cloud-docs/cdoc_1/auto-summary', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, [SERVER_ID_HEADER]: 'srv-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentSha256: 'sha_v1', aiSummary: 'Forged' }),
    })).status).toBe(403);

    const summaryToken = signCloudDocAutoSummaryToken({
      docId: 'cdoc_1',
      userId: 'owner-1',
      serverId: 'srv-1',
      contentSha256: 'sha_v1',
    }, SIGNING_KEY);

    // Explicit invalid machine authority + valid summaryToken MUST fail closed 403!
    expect((await sharedCtx.app.request('/api/cloud-docs/cdoc_1/auto-summary', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${DAEMON_TOKEN}`,
        [SERVER_ID_HEADER]: 'srv-1',
        [SHARED_MACHINE_AUTHORITY_HEADER]: 'forged-invalid-authority',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ contentSha256: 'sha_v1', aiSummary: 'Should reject invalid authority', summaryToken }),
    })).status).toBe(403);

    // Valid summaryToken minted for srv-1 submitted by srv-2 MUST fail closed 403!
    expect((await sharedCtx.app.request('/api/cloud-docs/cdoc_1/auto-summary', {
      method: 'POST',
      headers: { Authorization: 'Bearer owner-daemon-2-secret', [SERVER_ID_HEADER]: 'srv-2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentSha256: 'sha_v1', aiSummary: 'Wrong server', summaryToken }),
    })).status).toBe(403);

    const sharedWithToken = await sharedCtx.app.request('/api/cloud-docs/cdoc_1/auto-summary', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, [SERVER_ID_HEADER]: 'srv-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentSha256: 'sha_v1', aiSummary: 'Shared daemon authorized summary.', summaryToken }),
    });
    expect(sharedWithToken.status).toBe(200);
    await expect(sharedWithToken.json()).resolves.toEqual({ ok: true, updated: true });
    expect(sharedCtx.docs.get('cdoc_1')!.ai_summary).toBe('Shared daemon authorized summary.');
    fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    fs.rmSync(sharedCtx.storageDir, { recursive: true, force: true });
  });

  it('delivers globally once across 3 pods (Pod A writes, Pod B & Pod C each hold an online FULL daemon) and skips CLOSING sockets', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const longMultibyteDoc = Buffer.from(`# 跨Pod文档\n\n${'多节点同步设计说明。'.repeat(1200)}🚀`, 'utf8');
      const writeRes = await storage.write('owner-1/cdoc_mp_v1', longMultibyteDoc);
      ctx.docs.set('cdoc_mp', makeDocRow({
        id: 'cdoc_mp',
        name: 'multipod.md',
        storage_key: 'owner-1/cdoc_mp_v1',
        content_sha256: writeRes.sha256,
        size_bytes: writeRes.sizeBytes,
        ai_summary: 'Initial rule summary',
      }));
      registerCloudDocSummaryRuntimeDeps(ctx.db, { storage, jwtSigningKey: SIGNING_KEY });

      const notifies: Array<{ channel: string; payload: string }> = [];
      const podBMessages: string[] = [];
      const podCMessages: string[] = [];
      const podBBridge: RebalanceBridgeTarget = {
        rebalanceDaemonConnection: () => false,
        isFullDaemonConnected: () => true,
        sendToDaemon: (msg: string) => {
          podBMessages.push(msg);
          return true;
        },
      };
      const podCBridge: RebalanceBridgeTarget = {
        rebalanceDaemonConnection: () => false,
        isFullDaemonConnected: () => true,
        sendToDaemon: (msg: string) => {
          podCMessages.push(msg);
          return true;
        },
      };
      const fakePgClients: Array<{ emitNotification: (ch: string, payload: string) => void }> = [];
      const makePgClient = () => {
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const client = {
          connect: async () => {},
          query: async () => ({ rows: [] }),
          end: async () => {},
          on: (ev: string, fn: (...args: unknown[]) => void) => {
            listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
          },
          emitNotification: (channel: string, payload: string) => {
            for (const fn of listeners.get('notification') ?? []) fn({ channel, payload });
          },
        };
        fakePgClients.push(client);
        return client;
      };
      const podBRebalancer = new DaemonPodRebalancer({
        podId: () => 'pod-b',
        findBridge: (id) => (id === 'srv-1' ? podBBridge : undefined),
        pgClientFactory: makePgClient,
      });
      const podCRebalancer = new DaemonPodRebalancer({
        podId: () => 'pod-c',
        findBridge: (id) => (id === 'srv-2' ? podCBridge : undefined),
        pgClientFactory: makePgClient,
      });
      const clusterDb = {
        queryOne: ctx.db.queryOne.bind(ctx.db),
        query: async (sql: string, params: unknown[] = []) => {
          if (sql.includes('SELECT pg_notify')) {
            notifies.push({ channel: String(params[0]), payload: String(params[1]) });
            for (const c of fakePgClients) c.emitNotification(String(params[0]), String(params[1]));
            return [];
          }
          return ctx.db.query(sql, params);
        },
        execute: ctx.db.execute.bind(ctx.db),
        exec: ctx.db.exec.bind(ctx.db),
      } as unknown as Database;
      registerCloudDocSummaryRuntimeDeps(clusterDb, { storage, jwtSigningKey: SIGNING_KEY });
      await podBRebalancer.start('postgres://pod-b.local/imcodes', clusterDb);
      await podCRebalancer.start('postgres://pod-c.local/imcodes', clusterDb);

      const podARebalancer = {
        isPgListening: () => true,
        publishCloudDocAutoSummaryDispatch: async (
          dbArg: Database,
          input: { docId: string; userId: string; contentSha256: string; targetServerIds: string[] },
        ) => new DaemonPodRebalancer({ podId: () => 'pod-a' }).publishCloudDocAutoSummaryDispatch(dbArg, input),
      };

      scheduleCloudDocAutoSummary({
        db: clusterDb,
        userId: 'owner-1',
        docId: 'cdoc_mp',
        name: 'multipod.md',
        ext: '.md',
        contentSha256: writeRes.sha256,
        bytes: longMultibyteDoc,
        aiSummarySource: 'auto',
        jwtSigningKey: SIGNING_KEY,
        findBridge: () => undefined, // Pod A has NO local socket
        rebalancer: podARebalancer as unknown as DaemonPodRebalancer,
      });

      await vi.waitFor(() => expect(podBMessages.length + podCMessages.length).toBe(1));
      await new Promise((r) => setTimeout(r, 25));
      expect(podBMessages.length + podCMessages.length).toBe(1);
      const summaryNotify = notifies.find((n) => n.channel === CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL);
      expect(summaryNotify).toBeDefined();
      expect(summaryNotify!.payload).not.toContain('多节点同步设计说明');
      expect(Buffer.byteLength(summaryNotify!.payload, 'utf8')).toBeLessThan(1024);

      const dispatched = JSON.parse((podBMessages[0] ?? podCMessages[0])!) as Record<string, unknown>;
      expect(dispatched.type).toBe(CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST);
      expect(dispatched.docId).toBe('cdoc_mp');
      expect(Buffer.byteLength(String(dispatched.excerpt), 'utf8')).toBeLessThanOrEqual(8192);
      expect(typeof dispatched.summaryToken).toBe('string');

      await podBRebalancer.stop();
      await podCRebalancer.stop();

      // Closing first WS socket (readyState=2) AND async write-callback error on OPEN second socket MUST skip cleanly to third healthy OPEN socket.
      WsBridge.disposeAll();
      const bClosing = WsBridge.get('srv-closing-sum');
      const closingWs = { readyState: 2, send: vi.fn() };
      (bClosing as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
      (bClosing as unknown as { daemonWs: unknown }).daemonWs = closingWs;
      (bClosing as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;

      const bAsyncErr = WsBridge.get('srv-async-err-sum');
      (bAsyncErr as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
      (bAsyncErr as unknown as { daemonWs: unknown }).daemonWs = {
        readyState: 1,
        send: (_m: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          const cb = typeof _optsOrCb === 'function' ? _optsOrCb as (err?: Error) => void : maybeCb;
          queueMicrotask(() => cb?.(new Error('async EPIPE')));
        },
      };
      (bAsyncErr as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;

      const bHealthy = WsBridge.get('srv-open-sum');
      const openFrames: string[] = [];
      (bHealthy as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
      (bHealthy as unknown as { daemonWs: unknown }).daemonWs = {
        readyState: 1,
        send: (m: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          openFrames.push(m);
          const cb = typeof _optsOrCb === 'function' ? _optsOrCb as (err?: Error) => void : maybeCb;
          queueMicrotask(() => cb?.());
        },
      };
      (bHealthy as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;

      const picked = await WsBridge.sendToOneOnlineUserDaemon(
        ['srv-closing-sum', 'srv-async-err-sum', 'srv-open-sum'],
        CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST,
        (serverId) => ({ docId: 'cdoc_mp', name: 'multipod.md', contentSha256: writeRes.sha256, excerpt: 'hi', serverId }),
      );
      expect(picked).toBe('srv-open-sum');
      expect(closingWs.send).not.toHaveBeenCalled();
      expect(openFrames).toHaveLength(1);
      WsBridge.disposeAll();
    } finally {
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('fences expired slow claim holder via claimToken and fails over cross-pod when first winner fails read/WS write', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const docBytes = Buffer.from('# Lease Fencing & Failover\n\nSingle active execution invariant.', 'utf8');
      const writeRes = await storage.write('owner-1/cdoc_fence_v1', docBytes);
      ctx.docs.set('cdoc_fence', makeDocRow({
        id: 'cdoc_fence',
        name: 'fence.md',
        storage_key: 'owner-1/cdoc_fence_v1',
        content_sha256: writeRes.sha256,
        size_bytes: writeRes.sizeBytes,
      }));

      // 1. Expired slow holder A vs new winner B (controllable clock + gated storage.read, zero 2-min sleep)
      let currentNow = 1_000_000;
      const { deliverCloudDocAutoSummaryLocally } = await import('../src/routes/cloud-docs.js');
      let unblockSlowRead!: () => void;
      const slowReadEntered = new Promise<void>((r) => {
        const realRead = storage.read.bind(storage);
        let firstRead = true;
        vi.spyOn(storage, 'read').mockImplementation(async (key: string) => {
          if (firstRead) {
            firstRead = false;
            r();
            await new Promise<void>((res) => { unblockSlowRead = res; });
          }
          return realRead(key);
        });
      });

      const podAFrames: string[] = [];
      const podBFrames: string[] = [];
      const slowPodAPromise = deliverCloudDocAutoSummaryLocally(
        ctx.db,
        storage,
        SIGNING_KEY,
        { docId: 'cdoc_fence', userId: 'owner-1', contentSha256: writeRes.sha256, targetServerIds: ['srv-1', 'srv-2'] },
        (id) => (id === 'srv-1' ? { rebalanceDaemonConnection: () => false, isFullDaemonConnected: () => true, sendToDaemon: (m) => { podAFrames.push(m); return true; } } : undefined),
        { now: () => currentNow, leaseMs: 120_000 },
      );

      await slowReadEntered;
      const tokenA = ctx.docs.get('cdoc_fence')!.ai_summary_claim_token;
      expect(typeof tokenA).toBe('string');

      // Advance controllable clock past 120s lease; Pod B takes over with new claimToken and delivers ONE frame.
      currentNow += 121_000;
      const winnerB = await deliverCloudDocAutoSummaryLocally(
        ctx.db,
        storage,
        SIGNING_KEY,
        { docId: 'cdoc_fence', userId: 'owner-1', contentSha256: writeRes.sha256, targetServerIds: ['srv-1', 'srv-2'] },
        (id) => (id === 'srv-2' ? { rebalanceDaemonConnection: () => false, isFullDaemonConnected: () => true, sendToDaemon: (m) => { podBFrames.push(m); return true; } } : undefined),
        { now: () => currentNow, leaseMs: 120_000 },
      );
      expect(winnerB).toBe('srv-2');
      expect(podBFrames).toHaveLength(1);
      const tokenB = ctx.docs.get('cdoc_fence')!.ai_summary_claim_token;
      expect(tokenB).not.toBe(tokenA);

      // Slow holder A wakes up after lease expiry -> refresh fence MUST reject A; A sends 0 frames and leaves tokenB untouched!
      unblockSlowRead();
      const slowRes = await slowPodAPromise;
      expect(slowRes).toBeNull();
      expect(podAFrames).toHaveLength(0);
      expect(ctx.docs.get('cdoc_fence')!.ai_summary_claim_token).toBe(tokenB);

      // 2. First winner fails async WS write -> releases fenced claim & notifies remaining Pods via PG NOTIFY -> Pod C succeeds!
      vi.restoreAllMocks();
      ctx.docs.get('cdoc_fence')!.ai_summary_claimed_sha256 = null;
      ctx.docs.get('cdoc_fence')!.ai_summary_claimed_at = 0;
      ctx.docs.get('cdoc_fence')!.ai_summary_claim_token = null;

      WsBridge.disposeAll();
      const bFailOpen = WsBridge.get('srv-1');
      (bFailOpen as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
      (bFailOpen as unknown as { daemonWs: unknown }).daemonWs = {
        readyState: 1,
        send: (_m: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          const cb = typeof _optsOrCb === 'function' ? _optsOrCb as (err?: Error) => void : maybeCb;
          queueMicrotask(() => cb?.(new Error('async socket EPIPE')));
        },
      };
      (bFailOpen as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;

      const podCFrames: string[] = [];
      const podCBridge: RebalanceBridgeTarget = {
        rebalanceDaemonConnection: () => false,
        isFullDaemonConnected: () => true,
        sendToDaemon: (m: string) => { podCFrames.push(m); return true; },
      };
      const fakePgClients: Array<{ emitNotification: (ch: string, payload: string) => void }> = [];
      const makePgClient = () => {
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const client = {
          connect: async () => {},
          query: async () => ({ rows: [] }),
          end: async () => {},
          on: (ev: string, fn: (...args: unknown[]) => void) => {
            listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
          },
          emitNotification: (channel: string, payload: string) => {
            for (const fn of listeners.get('notification') ?? []) fn({ channel, payload });
          },
        };
        fakePgClients.push(client);
        return client;
      };
      const clusterDb = {
        queryOne: ctx.db.queryOne.bind(ctx.db),
        query: async (sql: string, params: unknown[] = []) => {
          if (sql.includes('SELECT pg_notify')) {
            const ch = String(params[0]);
            const payload = String(params[1]);
            queueMicrotask(() => {
              for (const c of fakePgClients) c.emitNotification(ch, payload);
            });
            return [];
          }
          return ctx.db.query(sql, params);
        },
        execute: ctx.db.execute.bind(ctx.db),
        exec: ctx.db.exec.bind(ctx.db),
      } as unknown as Database;
      registerCloudDocSummaryRuntimeDeps(clusterDb, { storage, jwtSigningKey: SIGNING_KEY });

      const podBRebalancer = new DaemonPodRebalancer({
        podId: () => 'pod-b',
        findBridge: (id) => (id === 'srv-1' ? bFailOpen : undefined),
        pgClientFactory: makePgClient,
      });
      const podCRebalancer = new DaemonPodRebalancer({
        podId: () => 'pod-c',
        findBridge: (id) => (id === 'srv-2' ? podCBridge : undefined),
        pgClientFactory: makePgClient,
      });
      await podBRebalancer.start('postgres://pod-b.local/imcodes', clusterDb);
      await podCRebalancer.start('postgres://pod-c.local/imcodes', clusterDb);

      // Initial Pod A trigger sees only Pod B (`srv-1`) fail async WS write -> Pod B releases claim and fails over to Pod C (`srv-2`)!
      const podARebalancer = new DaemonPodRebalancer({ podId: () => 'pod-a' });
      await podARebalancer.publishCloudDocAutoSummaryDispatch(clusterDb, {
        docId: 'cdoc_fence',
        userId: 'owner-1',
        contentSha256: writeRes.sha256,
        targetServerIds: ['srv-1', 'srv-2'],
      });

      await vi.waitFor(() => expect(podCFrames).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 25));
      expect(podCFrames).toHaveLength(1);

      await podBRebalancer.stop();
      await podCRebalancer.stop();
      WsBridge.disposeAll();
    } finally {
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('treats WS write callback timeout as uncertain: preserves claim & rule summary and never dispatches a second daemon even after late callback completion', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const writeRes = await storage.write('owner-1/cdoc_uncertain_v1', Buffer.from('# Timeout Test\n\nRule fallback stays.', 'utf8'));
      ctx.docs.set('cdoc_uncertain', makeDocRow({
        id: 'cdoc_uncertain',
        name: 'uncertain.md',
        storage_key: 'owner-1/cdoc_uncertain_v1',
        content_sha256: writeRes.sha256,
        size_bytes: writeRes.sizeBytes,
        ai_summary: 'Immediate rule summary.',
      }));

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      WsBridge.disposeAll();

      const framesA: string[] = [];
      let delayedCbA: ((err?: Error) => void) | undefined;
      let markSendEntered!: () => void;
      const sendEntered = new Promise<void>((r) => { markSendEntered = r; });
      const bA = WsBridge.get('srv-1');
      (bA as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
      (bA as unknown as { daemonWs: unknown }).daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          framesA.push(msg);
          delayedCbA = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          markSendEntered();
        },
      };
      (bA as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;

      const framesB: string[] = [];
      const bB = WsBridge.get('srv-2');
      (bB as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
      (bB as unknown as { daemonWs: unknown }).daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          framesB.push(msg);
          const cb = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          queueMicrotask(() => cb?.());
        },
      };
      (bB as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;

      const failoverNotifies: Array<{ channel: string; payload: string }> = [];
      const fakeRebalancer = {
        isPgListening: () => true,
        publishCloudDocAutoSummaryDispatch: vi.fn(async (_db, input) => {
          failoverNotifies.push({ channel: CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL, payload: JSON.stringify(input) });
          return true;
        }),
      };

      const { deliverCloudDocAutoSummaryLocally } = await import('../src/routes/cloud-docs.js');
      const deliverPromise = deliverCloudDocAutoSummaryLocally(
        ctx.db,
        storage,
        SIGNING_KEY,
        {
          docId: 'cdoc_uncertain',
          userId: 'owner-1',
          contentSha256: writeRes.sha256,
          targetServerIds: ['srv-1', 'srv-2'],
        },
        (id) => WsBridge.find(id),
        { rebalancer: fakeRebalancer as unknown as DaemonPodRebalancer },
      );

      // Wait until A's send() has armed the bounded timer, then advance the fake timer past 5_000ms without firing delayedCbA.
      await sendEntered;
      await vi.advanceTimersByTimeAsync(5_005);
      const winner = await deliverPromise;
      expect(winner).toBeNull();
      expect(framesA).toHaveLength(1);
      // Must NOT fail over to srv-2 locally OR via cross-pod PG NOTIFY, because A already handed frame to socket!
      expect(framesB).toHaveLength(0);
      expect(failoverNotifies).toHaveLength(0);
      // Claim remains held and immediate rule summary remains intact.
      expect(ctx.docs.get('cdoc_uncertain')!.ai_summary_claimed_sha256).toBe(writeRes.sha256);
      expect(typeof ctx.docs.get('cdoc_uncertain')!.ai_summary_claim_token).toBe('string');
      expect(ctx.docs.get('cdoc_uncertain')!.ai_summary).toBe('Immediate rule summary.');

      // Even when A's buffered frame later fires its write-completion callback, B is still never invoked.
      delayedCbA?.();
      await Promise.resolve();
      expect(framesB).toHaveLength(0);
      expect(failoverNotifies).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      WsBridge.disposeAll();
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('scheduleCloudDocAutoSummary uses server completion hook first and falls back to online daemon WS dispatch', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
    ctx.docs.set('cdoc_1', makeDocRow({ ai_summary: 'Rule fallback' }));
    const sendDaemonSpy = vi.spyOn(WsBridge, 'sendToOneOnlineUserDaemon').mockResolvedValue('srv-1');

    // 1. Server plugin hook configured -> updates summary directly without hitting daemon WS
    const runServerTextCompletion = vi.fn().mockResolvedValue({
      text: 'Server-refined spec overview.',
      model: 'org-gpt-4o-mini',
    });
    __setLoadedEnterpriseServerPluginForTests({
      runServerTextCompletion,
    } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

    scheduleCloudDocAutoSummary({
      db: ctx.db,
      userId: 'owner-1',
      docId: 'cdoc_1',
      name: 'plan.md',
      ext: '.md',
      contentSha256: 'sha_v1',
      bytes: Buffer.from('# Architecture\nDetailed rollout steps and health gates.', 'utf8'),
      aiSummarySource: 'auto',
      jwtSigningKey: SIGNING_KEY,
    });

    await vi.waitFor(() => {
      expect(ctx.docs.get('cdoc_1')!.ai_summary).toBe('Server-refined spec overview.');
    });
    expect(sendDaemonSpy).not.toHaveBeenCalled();

    // 2. No plugin hook -> falls back to WsBridge.sendToOneOnlineUserDaemon
    __setLoadedEnterpriseServerPluginForTests(null);
    scheduleCloudDocAutoSummary({
      db: ctx.db,
      userId: 'owner-1',
      docId: 'cdoc_1',
      name: 'plan.md',
      ext: '.md',
      contentSha256: 'sha_v1',
      bytes: Buffer.from('# Architecture\nDetailed rollout steps and health gates.', 'utf8'),
      aiSummarySource: 'auto',
      jwtSigningKey: SIGNING_KEY,
    });

    await vi.waitFor(() => {
      expect(sendDaemonSpy).toHaveBeenCalledTimes(1);
    });
    const [serverIds, event, payloadOrBuilder] = sendDaemonSpy.mock.calls[0]!;
    expect([...serverIds]).toEqual(['srv-1', 'srv-2']);
    expect(event).toBe(CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST);
    const builtPayload = typeof payloadOrBuilder === 'function' ? payloadOrBuilder('srv-1') : payloadOrBuilder;
    expect(builtPayload).toMatchObject({
      docId: 'cdoc_1',
      name: 'plan.md',
      contentSha256: 'sha_v1',
    });
    expect(typeof builtPayload.summaryToken).toBe('string');

    // 3. Manual source skips scheduling completely
    sendDaemonSpy.mockClear();
    scheduleCloudDocAutoSummary({
      db: ctx.db,
      userId: 'owner-1',
      docId: 'cdoc_1',
      name: 'plan.md',
      ext: '.md',
      contentSha256: 'sha_v1',
      bytes: Buffer.from('body', 'utf8'),
      aiSummarySource: 'manual',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(sendDaemonSpy).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });
});
