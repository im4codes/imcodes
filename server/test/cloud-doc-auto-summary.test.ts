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
  scheduleCloudDocAutoSummary,
} from '../src/routes/cloud-docs.js';
import { LocalCloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import { WsBridge } from '../src/ws/bridge.js';
import { signJwt, sha256Hex } from '../src/security/crypto.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { CLOUD_DOC_AUTO_SUMMARY_WS } from '../../shared/cloud-docs.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { USER_STATUS } from '../../shared/user-status.js';

const SIGNING_KEY = 'cloud-doc-auto-summary-signing-key-32';
const DAEMON_TOKEN = 'owner-daemon-secret';
const CTRL_TOKEN = 'ctrl-daemon-secret';

function createFakeCloudDocsSummaryDb(opts: { sharedHost?: boolean } = {}) {
  const docs = new Map<string, CloudDocRow>();
  const servers = new Map<string, Record<string, unknown>>([
    ['srv-1', { id: 'srv-1', name: 'Node 1', user_id: 'owner-1', team_id: null, token_hash: sha256Hex(DAEMON_TOKEN), node_role: NODE_ROLE.FULL, revoked_at: null }],
    ['srv-ctrl', { id: 'srv-ctrl', name: 'Ctrl', user_id: 'owner-1', team_id: null, token_hash: sha256Hex(CTRL_TOKEN), node_role: NODE_ROLE.CONTROLLED, revoked_at: null }],
  ]);

  const db = {
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      const s = sql.replace(/\s+/g, ' ').trim();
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
    async execute(): Promise<{ changes: number }> {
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

    // Shared-host daemon without authority requires matching signed summaryToken
    const sharedCtx = createFakeCloudDocsSummaryDb({ sharedHost: true });
    sharedCtx.docs.set('cdoc_1', makeDocRow());
    expect((await sharedCtx.app.request('/api/cloud-docs/cdoc_1/auto-summary', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, [SERVER_ID_HEADER]: 'srv-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentSha256: 'sha_v1', aiSummary: 'Forged' }),
    })).status).toBe(403);

    const summaryToken = signJwt({
      scope: 'cloud_doc_auto_summary',
      docId: 'cdoc_1',
      sub: 'owner-1',
      contentSha256: 'sha_v1',
    }, SIGNING_KEY, 300);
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

  it('scheduleCloudDocAutoSummary uses server completion hook first and falls back to online daemon WS dispatch', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
    ctx.docs.set('cdoc_1', makeDocRow({ ai_summary: 'Rule fallback' }));
    const sendDaemonSpy = vi.spyOn(WsBridge, 'sendToOneOnlineUserDaemon').mockReturnValue(true);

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
    const [serverIds, event, payload] = sendDaemonSpy.mock.calls[0]!;
    expect([...serverIds]).toEqual(['srv-1']);
    expect(event).toBe(CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST);
    expect(payload).toMatchObject({
      docId: 'cdoc_1',
      name: 'plan.md',
      contentSha256: 'sha_v1',
    });
    expect(typeof payload.summaryToken).toBe('string');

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
