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
  type CloudDocFolderRow,
  type CloudDocRow,
  claimCloudDocAutoSummaryDispatch,
  refreshCloudDocAutoSummaryDispatchClaim,
  rowToCloudDocItem,
  updateCloudDocAutoAiSummaryIfUnchanged,
  updateCloudDocMetadata,
} from '../src/db/cloud-docs.js';
import {
  createCloudDocsRoutes,
  deliverCloudDocAutoSummaryLocally,
  registerCloudDocSummaryRuntimeDeps,
  scheduleCloudDocAutoSummary,
  signCloudDocAutoSummaryToken,
} from '../src/routes/cloud-docs.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';
import { LocalCloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import { WsBridge } from '../src/ws/bridge.js';
import {
  CLOUD_DOC_AUTO_SUMMARY_ACK_CHANNEL,
  CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL,
  DaemonPodRebalancer,
  daemonPodRebalancer,
  type RebalanceBridgeTarget,
} from '../src/ws/daemon-pod-rebalance.js';
import { signJwt, sha256Hex } from '../src/security/crypto.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import {
  CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS,
  CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS,
  CLOUD_DOC_AUTO_SUMMARY_QUEUE_TTL_MS,
  CLOUD_DOC_AUTO_SUMMARY_TOKEN_TTL_SECONDS,
  CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX,
  CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
  CLOUD_DOC_AUTO_SUMMARY_WS,
  buildCloudDocAutoSummaryPrompts,
} from '../../shared/cloud-docs.js';
import { handleCloudDocSummaryRequest } from '../../src/daemon/command-handler.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { USER_STATUS } from '../../shared/user-status.js';

const SIGNING_KEY = 'cloud-doc-auto-summary-signing-key-32';
const DAEMON_TOKEN = 'owner-daemon-secret';
const CTRL_TOKEN = 'ctrl-daemon-secret';

function createFakeCloudDocsSummaryDb(opts: { sharedHost?: boolean } = {}) {
  const docs = new Map<string, CloudDocRow & { ai_summary_claimed_sha256?: string | null; ai_summary_claimed_at?: number; ai_summary_claim_token?: string | null; ai_summary_error?: string | null }>();
  const folders = new Map<string, CloudDocFolderRow>();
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
        const allowManual = !s.includes("AND ai_summary_source = 'auto'");
        const rejectCleared = s.includes("ai_summary_error IS DISTINCT FROM 'cleared'");
        const alreadyVerified = Boolean(doc?.ai_summary?.trim()) && doc?.ai_summary_content_sha256 === contentSha;
        if (
          !doc
          || doc.user_id !== userId
          || (!allowManual && doc.ai_summary_source !== 'auto')
          || (rejectCleared && doc.ai_summary_error === 'cleared')
          || doc.content_sha256 !== contentSha
          || alreadyVerified
          || (doc.ai_summary_claimed_sha256 === contentSha && (doc.ai_summary_claimed_at ?? 0) >= expireBefore)
        ) {
          return null;
        }
        doc.ai_summary_claimed_sha256 = contentSha;
        doc.ai_summary_claimed_at = now;
        doc.ai_summary_claim_token = claimToken;
        doc.ai_summary_error = null;
        return { ...doc } as unknown as T;
      }
      if (s.startsWith('UPDATE cloud_docs SET ai_summary = $1, ai_summary_source = $2')) {
        // updateCloudDocMetadata mock for concurrent manual PATCH (with or without expectedVersion)
        const aiSummary = params[0] as string;
        const aiSource = params[1] as 'auto' | 'manual';
        const hasVersion = s.includes('AND doc_version = $');
        const docId = (hasVersion ? params[params.length - 3] : params[params.length - 2]) as string;
        const userId = (hasVersion ? params[params.length - 2] : params[params.length - 1]) as string;
        const expectedVersion = hasVersion ? Number(params[params.length - 1]) : undefined;
        const doc = docs.get(docId);
        if (!doc || doc.user_id !== userId) return null;
        if (expectedVersion !== undefined && doc.doc_version !== expectedVersion) return null;
        doc.ai_summary = aiSummary;
        doc.ai_summary_source = aiSource;
        doc.ai_summary_content_sha256 = aiSummary.trim() ? doc.content_sha256 : null;
        doc.ai_summary_claimed_sha256 = null;
        doc.ai_summary_claimed_at = 0;
        doc.ai_summary_claim_token = null;
        doc.ai_summary_error = aiSummary.trim() ? null : 'cleared';
        return { ...doc } as unknown as T;
      }
      if (s.startsWith('UPDATE cloud_docs SET ai_summary_claimed_at = $4, ai_summary_claim_token = $7')) {
        const [id, userId, contentSha, now, expireBefore, expectedClaimToken, claimToken] = params as [
          string,
          string,
          string,
          number,
          number,
          string,
          string,
        ];
        const doc = docs.get(id);
        const allowManual = !s.includes("AND ai_summary_source = 'auto'");
        const rejectCleared = s.includes("ai_summary_error IS DISTINCT FROM 'cleared'");
        const alreadyVerified = Boolean(doc?.ai_summary?.trim()) && doc?.ai_summary_content_sha256 === contentSha;
        if (
          !doc
          || doc.user_id !== userId
          || (!allowManual && doc.ai_summary_source !== 'auto')
          || (rejectCleared && doc.ai_summary_error === 'cleared')
          || doc.content_sha256 !== contentSha
          || alreadyVerified
          || doc.ai_summary_claimed_sha256 !== contentSha
          || doc.ai_summary_claim_token !== expectedClaimToken
          || (doc.ai_summary_claimed_at ?? 0) < expireBefore
        ) {
          return null;
        }
        doc.ai_summary_claimed_at = now;
        doc.ai_summary_claim_token = claimToken;
        doc.ai_summary_error = null;
        return { ...doc } as unknown as T;
      }
      if (s.startsWith('UPDATE cloud_docs SET ai_summary_claimed_at = $4')) {
        const [id, userId, contentSha, now, claimToken, validSince] = params as [string, string, string, number, string, number];
        const doc = docs.get(id);
        const allowManual = !s.includes("AND ai_summary_source = 'auto'");
        const alreadyVerified = Boolean(doc?.ai_summary?.trim()) && doc?.ai_summary_content_sha256 === contentSha;
        if (
          !doc
          || doc.user_id !== userId
          || (!allowManual && doc.ai_summary_source !== 'auto')
          || doc.content_sha256 !== contentSha
          || alreadyVerified
          || doc.ai_summary_claimed_sha256 !== contentSha
          || doc.ai_summary_claim_token !== claimToken
          || (doc.ai_summary_claimed_at ?? 0) < validSince
        ) {
          return null;
        }
        doc.ai_summary_claimed_at = now;
        return { ...doc } as unknown as T;
      }
      if (s.startsWith('UPDATE cloud_docs SET ai_summary_claimed_sha256 = NULL, ai_summary_claimed_at = 0, ai_summary_claim_token = NULL, ai_summary_error = $4')) {
        const [id, userId, contentSha, reason, claimToken] = params as [string, string, string, string, string];
        const doc = docs.get(id);
        if (
          doc
          && doc.user_id === userId
          && doc.content_sha256 === contentSha
          && doc.ai_summary_claimed_sha256 === contentSha
          && doc.ai_summary_claim_token === claimToken
        ) {
          doc.ai_summary_claimed_sha256 = null;
          doc.ai_summary_claimed_at = 0;
          doc.ai_summary_claim_token = null;
          doc.ai_summary_error = reason;
          return { id: doc.id } as unknown as T;
        }
        return null;
      }
      if (s.startsWith('UPDATE cloud_docs SET ai_summary_claimed_sha256 = NULL')) {
        const [id, contentSha, claimToken, claimLike] = params as [string, string, string, string?];
        const doc = docs.get(id);
        const tokenMatched = Boolean(
          doc && (
            doc.ai_summary_claim_token === claimToken
            || (claimLike && typeof doc.ai_summary_claim_token === 'string' && doc.ai_summary_claim_token.startsWith(claimLike.replace(/%$/, '')))
          ),
        );
        if (doc && doc.ai_summary_claimed_sha256 === contentSha && tokenMatched) {
          doc.ai_summary_claimed_sha256 = null;
          doc.ai_summary_claimed_at = 0;
          doc.ai_summary_claim_token = null;
          return { id: doc.id } as unknown as T;
        }
        return null;
      }
      if (s.startsWith("UPDATE cloud_docs SET ai_summary = $1, ai_summary_source = 'auto', ai_summary_content_sha256 = content_sha256")) {
        const [aiSummary, id, userId, expectedSha, fifthParam] = params as [string, string, string, string, (string | number)?];
        const doc = docs.get(id);
        const wherePart = s.slice(s.indexOf(' WHERE ') + 7);
        const requireAuto = wherePart.includes("ai_summary_source = 'auto'");
        const requireClaimToken = wherePart.includes('ai_summary_claim_token = $5');
        const isLegacySignedToken = !requireClaimToken && wherePart.includes('NOT LIKE');
        const claimToken = requireClaimToken ? (fifthParam as string) : undefined;
        const expireBefore = !requireClaimToken && !isLegacySignedToken ? Number(fifthParam ?? 0) : 0;
        const hasActiveClaim = Boolean(doc?.ai_summary_claim_token)
          && doc?.ai_summary_claimed_sha256 === expectedSha
          && (doc?.ai_summary_claimed_at ?? 0) >= expireBefore;
        const alreadyVerified = Boolean(doc?.ai_summary?.trim()) && doc?.ai_summary_content_sha256 === expectedSha;
        const legacySignedEligible = (
          (!doc?.ai_summary_claim_token && doc?.ai_summary_error !== 'cleared')
          || (doc?.ai_summary_claimed_sha256 === expectedSha
            && typeof doc?.ai_summary_claim_token === 'string'
            && !doc.ai_summary_claim_token.startsWith(CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX))
        );
        if (
          !doc
          || doc.user_id !== userId
          || doc.content_sha256 !== expectedSha
          || (requireAuto && doc.ai_summary_source !== 'auto')
          || (requireClaimToken
            ? (doc.ai_summary_claimed_sha256 !== expectedSha || doc.ai_summary_claim_token !== claimToken)
            : isLegacySignedToken
              ? (alreadyVerified || !legacySignedEligible)
              : (hasActiveClaim || alreadyVerified || doc.ai_summary_error === 'cleared'))
        ) {
          return null;
        }
        doc.ai_summary = aiSummary;
        doc.ai_summary_source = 'auto';
        doc.ai_summary_content_sha256 = doc.content_sha256;
        doc.ai_summary_claimed_sha256 = null;
        doc.ai_summary_claimed_at = 0;
        doc.ai_summary_claim_token = null;
        doc.ai_summary_error = null;
        return { ...doc } as unknown as T;
      }
      if (s.includes('AS skipped_unchanged FROM cloud_docs d')) {
        const userId = params[0] as string;
        const rootFolderId = s.includes('d.folder_id IN (SELECT id FROM subtree)') ? (params[1] as string) : null;
        const collectSubtree = (rootId: string): Set<string> => {
          const visited = new Set<string>([rootId]);
          const queue = [rootId];
          while (queue.length > 0) {
            const cur = queue.shift()!;
            for (const f of folders.values()) {
              if (f.user_id === userId && f.parent_id === cur && !visited.has(f.id)) {
                visited.add(f.id);
                queue.push(f.id);
              }
            }
          }
          return visited;
        };
        const subtree = rootFolderId ? collectSubtree(rootFolderId) : null;
        const scoped = [...docs.values()].filter(
          (d) => d.user_id === userId && (!subtree || (d.folder_id !== null && subtree.has(d.folder_id))),
        );
        const skipped_unchanged = scoped.filter(
          (d) => Boolean(d.ai_summary?.trim()) && d.ai_summary_content_sha256 === d.content_sha256,
        ).length;
        return { total: scoped.length, skipped_unchanged } as unknown as T;
      }
      if (s.includes('FROM cloud_doc_folders WHERE id = $1 AND user_id = $2')) {
        const [fid, uid] = params as [string, string];
        const folder = folders.get(fid);
        return (folder && folder.user_id === uid ? { ...folder } : null) as unknown as T;
      }
      if (s.includes('FROM cloud_docs WHERE id = $1 AND user_id = $2')) {
        const [id, uid] = params as [string, string];
        const doc = docs.get(id);
        return (doc && doc.user_id === uid ? { ...doc } : null) as unknown as T;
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
      if (s.includes('FROM cloud_docs d WHERE d.user_id = $1')) {
        const userId = params[0] as string;
        const hasSubtree = s.includes('d.folder_id IN (SELECT id FROM subtree)');
        const rootFolderId = hasSubtree ? (params[1] as string) : null;
        const cursor = (hasSubtree ? params[2] : params[1]) as string | null;
        const limit = Number(hasSubtree ? params[3] : params[2]);
        const collectSubtree = (rootId: string): Set<string> => {
          const visited = new Set<string>([rootId]);
          const queue = [rootId];
          while (queue.length > 0) {
            const cur = queue.shift()!;
            for (const f of folders.values()) {
              if (f.user_id === userId && f.parent_id === cur && !visited.has(f.id)) {
                visited.add(f.id);
                queue.push(f.id);
              }
            }
          }
          return visited;
        };
        const subtree = rootFolderId ? collectSubtree(rootFolderId) : null;
        return [...docs.values()]
          .filter((d) => {
            if (d.user_id !== userId) return false;
            if (subtree && (d.folder_id === null || !subtree.has(d.folder_id))) return false;
            const upToDate = Boolean(d.ai_summary?.trim()) && d.ai_summary_content_sha256 === d.content_sha256;
            if (upToDate) return false;
            if (cursor && d.id <= cursor) return false;
            return true;
          })
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, limit)
          .map((r) => ({ ...r })) as unknown as T[];
      }
      if (s.includes('FROM cloud_doc_folders WHERE user_id = $1')) {
        return [...folders.values()].filter((r) => r.user_id === params[0]).map((r) => ({ ...r })) as unknown as T[];
      }
      if (s.includes('FROM cloud_docs WHERE user_id = $1')) {
        return [...docs.values()].filter((r) => r.user_id === params[0]).map((r) => ({ ...r })) as unknown as T[];
      }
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

  return { app, db, env, docs, folders, servers, storageDir };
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

    // 2. Verified same SHA skips background scheduling (0 WS dispatches), while new content SHA falls back to WsBridge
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
    await new Promise((r) => setTimeout(r, 25));
    expect(sendDaemonSpy).not.toHaveBeenCalled();

    ctx.docs.get('cdoc_1')!.content_sha256 = 'sha_v2';
    ctx.docs.get('cdoc_1')!.ai_summary_content_sha256 = null;
    scheduleCloudDocAutoSummary({
      db: ctx.db,
      userId: 'owner-1',
      docId: 'cdoc_1',
      name: 'plan.md',
      ext: '.md',
      contentSha256: 'sha_v2',
      bytes: Buffer.from('# Architecture V2\nDetailed rollout steps and health gates.', 'utf8'),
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
      contentSha256: 'sha_v2',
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

  it('POST /api/cloud-docs/:id/generate-summary generates, skips unchanged with 0 calls, invalidates on edit, falls back to daemon, and rejects non-owners', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const v1 = await storage.write('owner-1/cdoc_1_v1', Buffer.from('# Spec V1\nDetailed rollout instructions.', 'utf8'));
      ctx.docs.set('cdoc_1', makeDocRow({
        id: 'cdoc_1',
        content_sha256: v1.sha256,
        size_bytes: v1.sizeBytes,
        storage_key: 'owner-1/cdoc_1_v1',
        ai_summary: 'Heuristic fallback line',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));

      const runServerTextCompletion = vi.fn().mockResolvedValue({
        text: 'Rollout instructions summary v1.',
        model: 'org-gpt-4o-mini',
      });
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion,
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      // 1. Heuristic fallback (ai_summary_content_sha256=null) upgrades via compression model & stamps sha
      const res1 = await ctx.app.request('/api/cloud-docs/cdoc_1/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(res1.status).toBe(200);
      const body1 = (await res1.json()) as { status: string; doc?: { aiSummary: string } };
      expect(body1.status).toBe('completed');
      expect(body1.doc?.aiSummary).toBe('Rollout instructions summary v1.');
      expect(ctx.docs.get('cdoc_1')!.ai_summary_content_sha256).toBe(v1.sha256);
      expect(runServerTextCompletion).toHaveBeenCalledTimes(1);

      // 2. Non-owner rejected (404)
      const nonOwnerRes = await ctx.app.request('/api/cloud-docs/cdoc_1/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('user-bob')}` },
      });
      expect(nonOwnerRes.status).toBe(404);
      expect(runServerTextCompletion).toHaveBeenCalledTimes(1);

      // 3. Repeat when unchanged -> skipped_unchanged with ZERO model calls!
      const sendDaemonSpy = vi.spyOn(WsBridge, 'sendToOneOnlineUserDaemon').mockResolvedValue('srv-1');
      const res2 = await ctx.app.request('/api/cloud-docs/cdoc_1/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(res2.status).toBe(200);
      expect(await res2.json()).toMatchObject({ status: 'skipped_unchanged' });
      expect(runServerTextCompletion).toHaveBeenCalledTimes(1);
      expect(sendDaemonSpy).not.toHaveBeenCalled();

      // 4. Simulate content edit (even with manual summary!) -> invalidates and regenerates
      const v2 = await storage.write('owner-1/cdoc_1_v2', Buffer.from('# Spec V2\nCompletely rewritten failover plan.', 'utf8'));
      const doc = ctx.docs.get('cdoc_1')!;
      doc.content_sha256 = v2.sha256;
      doc.storage_key = 'owner-1/cdoc_1_v2';
      doc.ai_summary = 'Old manual note for v1';
      doc.ai_summary_source = 'manual';
      doc.ai_summary_content_sha256 = v1.sha256;
      runServerTextCompletion.mockResolvedValueOnce({
        text: 'Failover plan summary v2.',
        model: 'org-gpt-4o-mini',
      });

      const res3 = await ctx.app.request('/api/cloud-docs/cdoc_1/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(res3.status).toBe(200);
      const body3 = (await res3.json()) as { status: string; doc?: { aiSummary: string; aiSummarySource: string } };
      expect(body3.status).toBe('completed');
      expect(body3.doc?.aiSummary).toBe('Failover plan summary v2.');
      expect(body3.doc?.aiSummarySource).toBe('auto');
      expect(doc.ai_summary_content_sha256).toBe(v2.sha256);

      // 5. Fallback to online daemon WS when server completion unavailable
      __setLoadedEnterpriseServerPluginForTests(null);
      const v3 = await storage.write('owner-1/cdoc_1_v3', Buffer.from('# Spec V3\nDaemon fallback path.', 'utf8'));
      doc.content_sha256 = v3.sha256;
      doc.storage_key = 'owner-1/cdoc_1_v3';
      doc.ai_summary_source = 'manual';
      const queuedRes = await ctx.app.request('/api/cloud-docs/cdoc_1/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(queuedRes.status).toBe(200);
      expect(await queuedRes.json()).toEqual({ status: 'queued' });
      expect(sendDaemonSpy).toHaveBeenCalledTimes(1);
      // Until writeback commits, ai_summary_source stays 'manual' so failed/canceled dispatches never silently downgrade it!
      expect(doc.ai_summary_source).toBe('manual');

      // 6. Daemon offline & no server compression model -> 409 compression_model_unavailable
      // AND preserves prior ai_summary_source='manual' untouched!
      doc.ai_summary = 'Curated manual note preserved across failure';
      doc.ai_summary_source = 'manual';
      doc.ai_summary_content_sha256 = 'older_sha';
      doc.ai_summary_claimed_sha256 = null;
      doc.ai_summary_claimed_at = 0;
      doc.ai_summary_claim_token = null;
      sendDaemonSpy.mockResolvedValueOnce(null);
      ctx.servers.clear();
      const unavailableRes = await ctx.app.request('/api/cloud-docs/cdoc_1/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(unavailableRes.status).toBe(409);
      expect(await unavailableRes.json()).toEqual({ error: 'compression_model_unavailable' });
      expect(doc.ai_summary_source).toBe('manual');
      expect(doc.ai_summary).toBe('Curated manual note preserved across failure');
    } finally {
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('POST /api/cloud-docs/folders/:id/generate-summaries processes nested folders safely, skips unchanged docs with 0 model calls, and isolates non-owners', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const now = Date.now();
      // Nested folders plus a cyclic edge and an unrelated sibling folder
      ctx.folders.set('fld_parent', { id: 'fld_parent', user_id: 'owner-1', parent_id: null, name: 'Engineering', created_at: now, updated_at: now });
      ctx.folders.set('fld_child', { id: 'fld_child', user_id: 'owner-1', parent_id: 'fld_parent', name: 'Specs', created_at: now, updated_at: now });
      ctx.folders.set('fld_cycle', { id: 'fld_cycle', user_id: 'owner-1', parent_id: 'fld_child', name: 'Cycle', created_at: now, updated_at: now });
      ctx.folders.get('fld_child')!.parent_id = 'fld_parent';
      // Introduce a cycle fld_parent -> fld_cycle -> fld_child -> fld_parent safely handled by visited set
      ctx.folders.set('fld_other_tree', { id: 'fld_other_tree', user_id: 'owner-1', parent_id: null, name: 'Personal', created_at: now, updated_at: now });
      ctx.folders.set('fld_bob', { id: 'fld_bob', user_id: 'user-bob', parent_id: null, name: 'Bob', created_at: now, updated_at: now });

      const fMissing = await storage.write('owner-1/d_missing_v1', Buffer.from('# Auth Flow\nToken refresh design.', 'utf8'));
      const fUpToDate = await storage.write('owner-1/d_same_v1', Buffer.from('# Unchanged\nAlready summarized.', 'utf8'));
      const fChanged = await storage.write('owner-1/d_changed_v2', Buffer.from('# Changed\nUpdated schema notes.', 'utf8'));
      const fOutside = await storage.write('owner-1/d_outside_v1', Buffer.from('# Outside\nNot in parent folder.', 'utf8'));

      ctx.docs.set('d_missing', makeDocRow({
        id: 'd_missing', folder_id: 'fld_parent', name: 'auth.md', content_sha256: fMissing.sha256,
        storage_key: 'owner-1/d_missing_v1', ai_summary: '', ai_summary_content_sha256: null,
      }));
      ctx.docs.set('d_same', makeDocRow({
        id: 'd_same', folder_id: 'fld_child', name: 'same.md', content_sha256: fUpToDate.sha256,
        storage_key: 'owner-1/d_same_v1', ai_summary: 'Existing summary', ai_summary_content_sha256: fUpToDate.sha256,
      }));
      ctx.docs.set('d_changed', makeDocRow({
        id: 'd_changed', folder_id: 'fld_cycle', name: 'changed.md', content_sha256: fChanged.sha256,
        storage_key: 'owner-1/d_changed_v2', ai_summary: 'Stale v1 summary', ai_summary_content_sha256: 'old_sha',
      }));
      ctx.docs.set('d_outside', makeDocRow({
        id: 'd_outside', folder_id: 'fld_other_tree', name: 'outside.md', content_sha256: fOutside.sha256,
        storage_key: 'owner-1/d_outside_v1', ai_summary: '', ai_summary_content_sha256: null,
      }));

      const runServerTextCompletion = vi.fn().mockImplementation(async (_db, input: { userPrompt: string }) => {
        if (input.userPrompt.includes('auth.md')) return { text: 'Auth token refresh summary.', model: 'm1' };
        if (input.userPrompt.includes('changed.md')) return { text: 'Updated schema notes summary.', model: 'm1' };
        return { text: 'Unexpected call', model: 'm1' };
      });
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion,
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      // Owner-only guard on foreign folder
      const foreignRes = await ctx.app.request('/api/cloud-docs/folders/fld_bob/generate-summaries', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(foreignRes.status).toBe(404);

      const res = await ctx.app.request('/api/cloud-docs/folders/fld_parent/generate-summaries', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        total: number;
        completed: number;
        queued: number;
        skippedUnchanged: number;
        skippedEmpty: number;
        truncated: boolean;
        updatedDocs: Array<{ id: string; aiSummary: string }>;
      };
      expect(body.total).toBe(3);
      expect(body.completed).toBe(2);
      expect(body.skippedUnchanged).toBe(1);
      expect(body.queued).toBe(0);
      expect(body.truncated).toBe(false);
      expect(body.updatedDocs.map((d) => d.id).sort()).toEqual(['d_changed', 'd_missing']);
      expect(runServerTextCompletion).toHaveBeenCalledTimes(2);
      // Outside folder doc was untouched
      expect(ctx.docs.get('d_outside')!.ai_summary).toBe('');

      // Second folder invocation skips ALL 3 with 0 model calls!
      const secondRes = await ctx.app.request('/api/cloud-docs/folders/fld_parent/generate-summaries', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(secondRes.status).toBe(200);
      expect(await secondRes.json()).toMatchObject({ total: 3, completed: 0, skippedUnchanged: 3 });
      expect(runServerTextCompletion).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('tightens summary prompt as shortest direct phrase with hard ceiling', () => {
    const prompts = buildCloudDocAutoSummaryPrompts('Runbook.md', 'Restart daemon on staging');
    expect(prompts.systemPrompt).toContain(`<= ${CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS} characters`);
    expect(prompts.systemPrompt.toLowerCase()).toContain('shortest, most direct');
    expect(prompts.systemPrompt.toLowerCase()).toContain('hard ceiling, not a length target');
    expect(prompts.systemPrompt.toLowerCase()).toContain('never pad');
  });

  it('deduplicates concurrent single + folder + auto generation via unified pre-model claim and receiver SHA check', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const v1 = await storage.write('owner-1/cdoc_race_v1', Buffer.from('# Race Spec\nEnsure single model run.', 'utf8'));
      ctx.docs.set('cdoc_race', makeDocRow({
        id: 'cdoc_race',
        folder_id: null,
        name: 'race.md',
        content_sha256: v1.sha256,
        size_bytes: v1.sizeBytes,
        storage_key: 'owner-1/cdoc_race_v1',
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));

      let modelEntered!: () => void;
      const enteredPromise = new Promise<void>((r) => { modelEntered = r; });
      let resolveModel!: (v: { text: string; model: string }) => void;
      const modelGate = new Promise<{ text: string; model: string }>((r) => { resolveModel = r; });
      const runServerTextCompletion = vi.fn().mockImplementation(async () => {
        modelEntered();
        return modelGate;
      });
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion,
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      const singlePromise = ctx.app.request('/api/cloud-docs/cdoc_race/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      await enteredPromise;

      // Overlapping folder batch + background schedule while single request holds pre-model claim
      const batchRes = await ctx.app.request('/api/cloud-docs/generate-summaries', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(batchRes.status).toBe(200);
      expect(await batchRes.json()).toMatchObject({ total: 1, completed: 0, queued: 1 });

      scheduleCloudDocAutoSummary({
        db: ctx.db,
        userId: 'owner-1',
        docId: 'cdoc_race',
        name: 'race.md',
        ext: '.md',
        contentSha256: v1.sha256,
        bytes: Buffer.from('# Race Spec\nEnsure single model run.', 'utf8'),
        aiSummarySource: 'auto',
        jwtSigningKey: SIGNING_KEY,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(runServerTextCompletion).toHaveBeenCalledTimes(1);

      resolveModel({ text: 'Single execution winner summary.', model: 'm1' });
      const singleRes = await singlePromise;
      expect(singleRes.status).toBe(200);
      expect(await singleRes.json()).toMatchObject({
        status: 'completed',
        doc: { id: 'cdoc_race', aiSummary: 'Single execution winner summary.' },
      });

      // Receiver deliverCloudDocAutoSummaryLocally rejects already-verified SHA cleanly
      const bridgeFrames: string[] = [];
      const delivered = await deliverCloudDocAutoSummaryLocally(
        ctx.db,
        storage,
        SIGNING_KEY,
        { docId: 'cdoc_race', userId: 'owner-1', contentSha256: v1.sha256, targetServerIds: ['srv-1'] },
        () => ({ rebalanceDaemonConnection: () => false, isFullDaemonConnected: () => true, sendToDaemon: (m) => { bridgeFrames.push(m); return true; } }),
      );
      expect(delivered).toBeNull();
      expect(bridgeFrames).toHaveLength(0);
    } finally {
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('protects concurrent manual PATCH and preserves manual source across failed WS dispatch, stale writeback, and emits CLOUD_DOC_UPDATED on commit', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const v1 = await storage.write('owner-1/cdoc_man_v1', Buffer.from('# Manual Guard\nContent v1.', 'utf8'));
      ctx.docs.set('cdoc_man', makeDocRow({
        id: 'cdoc_man',
        name: 'manual.md',
        content_sha256: v1.sha256,
        size_bytes: v1.sizeBytes,
        storage_key: 'owner-1/cdoc_man_v1',
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));

      // 1. Concurrent manual PATCH while server completion is in flight prevents overwrite
      let modelEntered!: () => void;
      const enteredPromise = new Promise<void>((r) => { modelEntered = r; });
      let resolveModel!: (v: { text: string; model: string }) => void;
      const runServerTextCompletion = vi.fn().mockImplementation(async () => {
        modelEntered();
        return new Promise<{ text: string; model: string }>((r) => { resolveModel = r; });
      });
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion,
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      const inFlightReq = ctx.app.request('/api/cloud-docs/cdoc_man/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      await enteredPromise;

      await updateCloudDocMetadata(ctx.db, {
        userId: 'owner-1',
        docId: 'cdoc_man',
        aiSummary: 'User handwritten summary during flight',
      });

      resolveModel({ text: 'Late server model summary', model: 'm1' });
      const res1 = await inFlightReq;
      expect(res1.status).toBe(200);
      expect(await res1.json()).toMatchObject({
        status: 'skipped_unchanged',
        doc: { aiSummary: 'User handwritten summary during flight' },
      });
      expect(ctx.docs.get('cdoc_man')!.ai_summary_source).toBe('manual');

      // 2. Definite WS failure on stale manual doc keeps ai_summary_source='manual'; subsequent valid WS commit emits CLOUD_DOC_UPDATED and rejects stale summaryToken
      __setLoadedEnterpriseServerPluginForTests(null);
      const v2 = await storage.write('owner-1/cdoc_man_v2', Buffer.from('# Manual Guard V2\nUpdated bytes.', 'utf8'));
      const doc = ctx.docs.get('cdoc_man')!;
      doc.content_sha256 = v2.sha256;
      doc.storage_key = 'owner-1/cdoc_man_v2';
      doc.ai_summary_source = 'manual';
      doc.ai_summary_content_sha256 = v1.sha256;

      const sendDaemonSpy = vi.spyOn(WsBridge, 'sendToOneOnlineUserDaemon').mockResolvedValueOnce(null);
      const failRes = await ctx.app.request('/api/cloud-docs/cdoc_man/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(failRes.status).toBe(409);
      expect(doc.ai_summary_source).toBe('manual');

      let capturedToken = '';
      sendDaemonSpy.mockImplementationOnce(async (_ids, _ev, payloadOrBuilder) => {
        const built = typeof payloadOrBuilder === 'function' ? payloadOrBuilder('srv-1') : payloadOrBuilder;
        capturedToken = String((built as { summaryToken?: string }).summaryToken ?? '');
        return 'srv-1';
      });
      const queuedRes = await ctx.app.request('/api/cloud-docs/cdoc_man/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(queuedRes.status).toBe(200);
      expect(capturedToken.length).toBeGreaterThan(10);
      // Until writeback arrives, manual source remains intact!
      expect(doc.ai_summary_source).toBe('manual');

      const notifySpy = vi.spyOn(globalTaskHub, 'notifyCloudDocUpdated').mockResolvedValue(undefined);
      const writebackRes = await ctx.app.request('/api/cloud-docs/cdoc_man/auto-summary', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${userBearer('owner-1')}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contentSha256: v2.sha256,
          aiSummary: 'Daemon generated summary v2',
          summaryToken: capturedToken,
        }),
      });
      expect(writebackRes.status).toBe(200);
      expect(await writebackRes.json()).toEqual({ ok: true, updated: true });
      expect(doc.ai_summary).toBe('Daemon generated summary v2');
      expect(doc.ai_summary_source).toBe('auto');
      expect(doc.ai_summary_content_sha256).toBe(v2.sha256);
      expect(notifySpy).toHaveBeenCalledTimes(1);

      // Replaying stale summaryToken after commit or after manual PATCH is rejected!
      const staleRes = await ctx.app.request('/api/cloud-docs/cdoc_man/auto-summary', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${userBearer('owner-1')}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contentSha256: v2.sha256,
          aiSummary: 'Stale replay should fail',
          summaryToken: capturedToken,
        }),
      });
      expect(staleRes.status).toBe(200);
      expect(await staleRes.json()).toEqual({ ok: true, updated: false });
      expect(doc.ai_summary).toBe('Daemon generated summary v2');
    } finally {
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('handles >100 docs with unchanged skip, empty prefix, cursor continuation to valid tail, concurrency peak 3, and strict 409 only when all processed are unavailable', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    let page2Request: Promise<Response> | undefined;
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((resolve) => { releaseTail = resolve; });
    let holdTail = false;
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      // 3 unchanged docs + 100 empty docs + 5 valid docs (sorted IDs: d_001..d_108)
      const emptyWrite = await storage.write('owner-1/empty_blob', Buffer.from('', 'utf8'));
      const validWrite = await storage.write('owner-1/valid_blob', Buffer.from('# Tail Doc\nValid extractable content.', 'utf8'));
      for (let i = 1; i <= 108; i += 1) {
        const id = `d_${String(i).padStart(3, '0')}`;
        if (i <= 3) {
          ctx.docs.set(id, makeDocRow({
            id,
            name: `${id}.md`,
            content_sha256: validWrite.sha256,
            storage_key: 'owner-1/valid_blob',
            ai_summary: 'Already verified',
            ai_summary_content_sha256: validWrite.sha256,
          }));
        } else if (i <= 103) {
          ctx.docs.set(id, makeDocRow({
            id,
            name: `${id}.md`,
            content_sha256: emptyWrite.sha256,
            size_bytes: 0,
            storage_key: 'owner-1/empty_blob',
            ai_summary: '',
            ai_summary_content_sha256: null,
          }));
        } else {
          ctx.docs.set(id, makeDocRow({
            id,
            name: `${id}.md`,
            content_sha256: validWrite.sha256,
            size_bytes: validWrite.sizeBytes,
            storage_key: 'owner-1/valid_blob',
            ai_summary: '',
            ai_summary_content_sha256: null,
          }));
        }
      }

      let active = 0;
      let peak = 0;
      const runServerTextCompletion = vi.fn().mockImplementation(async (_db, input: { userPrompt: string }) => {
        active += 1;
        peak = Math.max(peak, active);
        try {
          if (holdTail) await tailGate;
        } finally {
          active -= 1;
        }
        const m = /d_\d{3}/.exec(input.userPrompt)?.[0] ?? 'doc';
        return { text: `Summary for ${m}`, model: 'm1' };
      });
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion,
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      // Page 1: skips 3 unchanged in SQL, hits 100 empty docs, returns nextCursor without calling model
      const p1 = await ctx.app.request('/api/cloud-docs/generate-summaries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBearer('owner-1')}` },
        body: JSON.stringify({ folderId: null }),
      });
      expect(p1.status).toBe(200);
      const b1 = (await p1.json()) as {
        total: number;
        completed: number;
        skippedUnchanged: number;
        skippedEmpty: number;
        truncated: boolean;
        nextCursor: string | null;
      };
      expect(b1).toMatchObject({
        total: 108,
        completed: 0,
        skippedUnchanged: 3,
        skippedEmpty: 100,
        truncated: true,
        nextCursor: 'd_103',
      });
      expect(runServerTextCompletion).not.toHaveBeenCalled();

      // Page 2 with cursor advances past empty prefix and summarizes the 5 tail docs with peak concurrency 3
      // Hold the first wave at the model until all three slots are occupied.
      // Count real storage-read starts too: a fourth worker must not pass the
      // upper bound merely because its asynchronous read is still pending.
      const readStarts = vi.spyOn(LocalCloudDocStorage.prototype, 'read');
      holdTail = true;
      page2Request = Promise.resolve(ctx.app.request('/api/cloud-docs/generate-summaries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBearer('owner-1')}` },
        body: JSON.stringify({ folderId: null, cursor: b1.nextCursor }),
      }));
      // A failed assertion must not strand the in-flight request or its mock.
      void page2Request.catch(() => {});
      await vi.waitFor(() => expect(active).toBeGreaterThanOrEqual(3), { timeout: 2000 });
      expect(active).toBe(3);
      expect(readStarts).toHaveBeenCalledTimes(3);
      releaseTail();
      const p2 = await page2Request;
      readStarts.mockRestore();
      expect(p2.status).toBe(200);
      const b2 = (await p2.json()) as {
        completed: number;
        truncated: boolean;
        nextCursor: string | null;
        updatedDocs: Array<{ id: string }>;
      };
      expect(b2.completed).toBe(5);
      expect(b2.truncated).toBe(false);
      expect(b2.nextCursor).toBeNull();
      expect(b2.updatedDocs.map((d) => d.id)).toEqual(['d_104', 'd_105', 'd_106', 'd_107', 'd_108']);
      expect(peak).toBe(3);

      // Mixed empty + unavailable when no model/daemon available returns 200 (not 409) when some processed docs were empty!
      __setLoadedEnterpriseServerPluginForTests(null);
      ctx.servers.clear();
      ctx.docs.set('d_109_unavail', makeDocRow({
        id: 'd_109_unavail',
        name: 'd_109.md',
        content_sha256: validWrite.sha256,
        size_bytes: validWrite.sizeBytes,
        storage_key: 'owner-1/valid_blob',
        ai_summary: '',
        ai_summary_content_sha256: null,
      }));
      const mixedUnavail = await ctx.app.request('/api/cloud-docs/generate-summaries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBearer('owner-1')}` },
        body: JSON.stringify({ folderId: null, cursor: 'd_102' }),
      });
      expect(mixedUnavail.status).toBe(200);
      expect(await mixedUnavail.json()).toMatchObject({ skippedEmpty: 1, unavailable: 1, truncated: false });

      // When ALL processed candidates (cursor past empty docs -> only d_109_unavail) are unavailable -> 409!
      const allUnavail = await ctx.app.request('/api/cloud-docs/generate-summaries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBearer('owner-1')}` },
        body: JSON.stringify({ folderId: null, cursor: 'd_108' }),
      });
      expect(allUnavail.status).toBe(409);
      expect(await allUnavail.json()).toMatchObject({ error: 'compression_model_unavailable', unavailable: 1 });
    } finally {
      releaseTail();
      await page2Request?.catch(() => {});
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('queues multi-doc folder WS fallback requests on a single FULL daemon sequentially without dropping doc #2', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const w1 = await storage.write('owner-1/batch_ws_1', Buffer.from('# Alpha\nFirst document body.', 'utf8'));
      const w2 = await storage.write('owner-1/batch_ws_2', Buffer.from('# Beta\nSecond document body.', 'utf8'));
      ctx.docs.set('cdoc_ws_1', makeDocRow({
        id: 'cdoc_ws_1',
        name: 'alpha.md',
        storage_key: 'owner-1/batch_ws_1',
        content_sha256: w1.sha256,
        size_bytes: w1.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      ctx.docs.set('cdoc_ws_2', makeDocRow({
        id: 'cdoc_ws_2',
        name: 'beta.md',
        storage_key: 'owner-1/batch_ws_2',
        content_sha256: w2.sha256,
        size_bytes: w2.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion: vi.fn().mockResolvedValue(null),
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      WsBridge.disposeAll();
      let activeSummarize = 0;
      let peakSummarize = 0;
      let releaseFirstSummarize!: () => void;
      let firstEntered!: () => void;
      const firstEnteredPromise = new Promise<void>((r) => { firstEntered = r; });

      let summarizeSeq = 0;
      const seenTitles: string[] = [];
      const summarize = vi.fn().mockImplementation(async (input: { title: string }) => {
        summarizeSeq += 1;
        seenTitles.push(input.title);
        activeSummarize += 1;
        peakSummarize = Math.max(peakSummarize, activeSummarize);
        try {
          if (summarizeSeq === 1) {
            firstEntered();
            await new Promise<void>((r) => { releaseFirstSummarize = r; });
          }
          return { summary: `Daemon summary for ${input.title}`, model: 'haiku', backend: 'claude-code-sdk' };
        } finally {
          activeSummarize -= 1;
        }
      });
      const loadCreds = vi.fn().mockResolvedValue({
        workerUrl: 'https://cloud.example.invalid',
        serverId: 'srv-1',
        token: DAEMON_TOKEN,
      });
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        return ctx.app.request(parsed.pathname, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body,
        });
      });

      const daemonJobPromises: Promise<boolean>[] = [];
      const b1 = WsBridge.get('srv-1');
      (b1 as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string; daemonSupportsCloudDocSummaryAck: boolean }).authenticated = true;
      (b1 as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
      (b1 as unknown as { daemonSupportsCloudDocSummaryAck: boolean }).daemonSupportsCloudDocSummaryAck = true;
      const b1Internal = b1 as unknown as {
        daemonWs: unknown;
        cloudDocSummaryAckRequests: { resolve: (id: string, m: Record<string, unknown>) => boolean };
      };
      const serverLink = {
        send: (msg: Record<string, unknown>) => {
          if (msg.type === CLOUD_DOC_AUTO_SUMMARY_WS.ACK && typeof msg.requestId === 'string') {
            b1Internal.cloudDocSummaryAckRequests.resolve(msg.requestId, msg);
          }
        },
      };
      b1Internal.daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          const cb = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          queueMicrotask(() => cb?.());
          const frame = JSON.parse(msg) as { type: string } & Partial<Parameters<typeof handleCloudDocSummaryRequest>[0]>;
          if (frame.type === CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST && frame.docId && frame.name && frame.contentSha256 && frame.excerpt) {
            daemonJobPromises.push(
              handleCloudDocSummaryRequest(
                frame as Record<string, unknown>,
                {
                  summarize: summarize as never,
                  loadCreds,
                  fetchImpl: fetchImpl as unknown as typeof fetch,
                  serverLink,
                },
              ),
            );
          }
        },
      };

      const batchRes = await ctx.app.request('/api/cloud-docs/generate-summaries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBearer('owner-1')}` },
        body: JSON.stringify({ folderId: null }),
      });
      expect(batchRes.status).toBe(200);
      expect(await batchRes.json()).toMatchObject({ total: 2, completed: 0, queued: 2, unavailable: 0 });
      expect(daemonJobPromises).toHaveLength(2);

      await firstEnteredPromise;
      // Second request waits in FIFO queue rather than dropping or exceeding active concurrency=1.
      expect(summarize).toHaveBeenCalledTimes(1);
      releaseFirstSummarize();

      const outcomes = await Promise.all(daemonJobPromises);
      expect(outcomes).toEqual([true, true]);
      expect(peakSummarize).toBe(1);
      expect(summarize).toHaveBeenCalledTimes(2);
      expect(seenTitles.sort()).toEqual(['alpha.md', 'beta.md']);
      expect(ctx.docs.get('cdoc_ws_1')!.ai_summary).toBe('Daemon summary for alpha.md');
      expect(ctx.docs.get('cdoc_ws_2')!.ai_summary).toBe('Daemon summary for beta.md');
    } finally {
      WsBridge.disposeAll();
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('single generate-summary retries on concurrent SHA change and returns 500 rather than false queued when claim fails without active claim', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const w1 = await storage.write('owner-1/cdoc_sha_race_v1', Buffer.from('# V1\nOld body.', 'utf8'));
      const w2 = await storage.write('owner-1/cdoc_sha_race_v2', Buffer.from('# V2\nNew body.', 'utf8'));
      ctx.docs.set('cdoc_sha_race', makeDocRow({
        id: 'cdoc_sha_race',
        name: 'race-sha.md',
        storage_key: 'owner-1/cdoc_sha_race_v1',
        content_sha256: w1.sha256,
        size_bytes: w1.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion: vi.fn().mockResolvedValue({ text: 'Fresh V2 summary.', model: 'm1' }),
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      // Mutate doc to V2 on first pre-model claim UPDATE so attempt 1 hits SHA mismatch and attempt 2 claims V2 cleanly.
      const origQueryOne = ctx.db.queryOne.bind(ctx.db);
      let injectedShaRace = false;
      ctx.db.queryOne = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> => {
        if (!injectedShaRace && sql.replace(/\s+/g, ' ').trim().startsWith('UPDATE cloud_docs SET ai_summary_claimed_sha256 = $3')) {
          injectedShaRace = true;
          const doc = ctx.docs.get('cdoc_sha_race')!;
          doc.content_sha256 = w2.sha256;
          doc.storage_key = 'owner-1/cdoc_sha_race_v2';
          doc.size_bytes = w2.sizeBytes;
        }
        return origQueryOne<T>(sql, params);
      };

      const retryRes = await ctx.app.request('/api/cloud-docs/cdoc_sha_race/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(retryRes.status).toBe(200);
      expect(await retryRes.json()).toMatchObject({
        status: 'completed',
        doc: { id: 'cdoc_sha_race', aiSummary: 'Fresh V2 summary.' },
      });

      // Now force !claimed with NO active claim on a fresh doc -> must return 500 failed, never false queued!
      ctx.docs.set('cdoc_fail_claim', makeDocRow({
        id: 'cdoc_fail_claim',
        name: 'fail.md',
        storage_key: 'owner-1/cdoc_sha_race_v2',
        content_sha256: w2.sha256,
        size_bytes: w2.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      ctx.db.queryOne = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> => {
        if (sql.replace(/\s+/g, ' ').trim().startsWith('UPDATE cloud_docs SET ai_summary_claimed_sha256 = $3')) {
          return null;
        }
        return origQueryOne<T>(sql, params);
      };
      const failRes = await ctx.app.request('/api/cloud-docs/cdoc_fail_claim/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(failRes.status).toBe(500);
      expect(await failRes.json()).toMatchObject({ error: 'summary_generation_failed' });
    } finally {
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('keeps claim lease and WS callback token valid across long (>120s) daemon execution and extends via heartbeat', async () => {
    expect(CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS).toBeGreaterThanOrEqual(900_000);
    expect(CLOUD_DOC_AUTO_SUMMARY_TOKEN_TTL_SECONDS).toBeGreaterThanOrEqual(900);

    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const w1 = await storage.write('owner-1/cdoc_slow_v1', Buffer.from('# Slow Doc\nNeeds long compression.', 'utf8'));
      ctx.docs.set('cdoc_slow', makeDocRow({
        id: 'cdoc_slow',
        name: 'slow.md',
        storage_key: 'owner-1/cdoc_slow_v1',
        content_sha256: w1.sha256,
        size_bytes: w1.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));

      const t0 = Date.now();
      const firstClaim = await claimCloudDocAutoSummaryDispatch(ctx.db, {
        docId: 'cdoc_slow',
        userId: 'owner-1',
        contentSha256: w1.sha256,
        claimToken: 'tok-slow-1',
        now: t0,
      });
      expect(firstClaim).not.toBeNull();

      // At +250s (> old 120s lease), a second click/node must STILL be blocked while job 1 is running.
      const secondClaim = await claimCloudDocAutoSummaryDispatch(ctx.db, {
        docId: 'cdoc_slow',
        userId: 'owner-1',
        contentSha256: w1.sha256,
        claimToken: 'tok-slow-2',
        now: t0 + 250_000,
      });
      expect(secondClaim).toBeNull();

      // Heartbeat extends the active lease and callback JWT minted with default TTL remains accepted past 300s (e.g. +400s).
      const refreshed = await refreshCloudDocAutoSummaryDispatchClaim(ctx.db, {
        docId: 'cdoc_slow',
        userId: 'owner-1',
        contentSha256: w1.sha256,
        claimToken: 'tok-slow-1',
        now: t0 + 300_000,
      });
      expect(refreshed).toBe(true);

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(t0);
      const callbackToken = signCloudDocAutoSummaryToken(
        {
          docId: 'cdoc_slow',
          userId: 'owner-1',
          serverId: 'srv-1',
          contentSha256: w1.sha256,
          claimToken: 'tok-slow-1',
        },
        SIGNING_KEY,
      );
      vi.setSystemTime(t0 + 400_000);
      try {
        const res = await ctx.app.request('/api/cloud-docs/cdoc_slow/auto-summary', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${DAEMON_TOKEN}`,
            [SERVER_ID_HEADER]: 'srv-1',
          },
          body: JSON.stringify({
            contentSha256: w1.sha256,
            aiSummary: 'Completed after 400s.',
            summaryToken: callbackToken,
          }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, updated: true });
        expect(ctx.docs.get('cdoc_slow')!.ai_summary).toBe('Completed after 400s.');
      } finally {
        vi.useRealTimers();
      }
    } finally {
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('rejects stale cross-pod handoff after PATCH clear and rejects legacy callbacks without token when claim or verified summary exists', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const w1 = await storage.write('owner-1/cdoc_handoff_v1', Buffer.from('# Handoff\nCross-pod consistency.', 'utf8'));
      ctx.docs.set('cdoc_handoff', makeDocRow({
        id: 'cdoc_handoff',
        name: 'handoff.md',
        storage_key: 'owner-1/cdoc_handoff_v1',
        content_sha256: w1.sha256,
        size_bytes: w1.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));

      // Pod 1 holds initial claim token tok-pod-1 and publishes cross-pod handoff carrying tok-pod-1.
      const claimed = await claimCloudDocAutoSummaryDispatch(ctx.db, {
        docId: 'cdoc_handoff',
        userId: 'owner-1',
        contentSha256: w1.sha256,
        claimToken: 'tok-pod-1',
      });
      expect(claimed).not.toBeNull();

      // User clears summary via PATCH before Pod 2 handles delayed pg_notify -> revokes ai_summary_claim_token.
      await updateCloudDocMetadata(ctx.db, {
        docId: 'cdoc_handoff',
        userId: 'owner-1',
        aiSummary: '',
        aiSummarySource: 'auto',
      });

      WsBridge.disposeAll();
      const frames: string[] = [];
      const b2 = WsBridge.get('srv-2');
      (b2 as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
      (b2 as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
      (b2 as unknown as { daemonWs: unknown }).daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          frames.push(msg);
          const cb = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          queueMicrotask(() => cb?.());
        },
      };

      const winnerAfterClear = await deliverCloudDocAutoSummaryLocally(
        ctx.db,
        storage,
        SIGNING_KEY,
        {
          docId: 'cdoc_handoff',
          userId: 'owner-1',
          contentSha256: w1.sha256,
          targetServerIds: ['srv-2'],
          claimToken: 'tok-pod-1',
        },
        (id) => WsBridge.find(id),
      );
      expect(winnerAfterClear).toBeNull();
      expect(frames).toHaveLength(0);

      // Re-claim actively with tok-active-1 (explicit retry ignores cleared flag): legacy callback WITHOUT summaryToken must be rejected & not clobber claim!
      expect(await claimCloudDocAutoSummaryDispatch(ctx.db, {
        docId: 'cdoc_handoff',
        userId: 'owner-1',
        contentSha256: w1.sha256,
        claimToken: 'tok-active-1',
        ignoreClearedError: true,
      })).not.toBeNull();

      const legacyDuringClaim = await ctx.app.request('/api/cloud-docs/cdoc_handoff/auto-summary', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${DAEMON_TOKEN}`,
          [SERVER_ID_HEADER]: 'srv-1',
        },
        body: JSON.stringify({
          contentSha256: w1.sha256,
          aiSummary: 'Stale legacy callback',
        }),
      });
      expect(legacyDuringClaim.status).toBe(200);
      expect(await legacyDuringClaim.json()).toMatchObject({ ok: true, updated: false });
      expect(ctx.docs.get('cdoc_handoff')!.ai_summary_claim_token).toBe('tok-active-1');

      // Also reject legacy callback without summaryToken once same-SHA auto summary is already verified.
      const row = ctx.docs.get('cdoc_handoff')!;
      row.ai_summary = 'Verified auto summary';
      row.ai_summary_source = 'auto';
      row.ai_summary_content_sha256 = w1.sha256;
      row.ai_summary_claimed_sha256 = null;
      row.ai_summary_claimed_at = 0;
      row.ai_summary_claim_token = null;

      const legacyOverVerified = await ctx.app.request('/api/cloud-docs/cdoc_handoff/auto-summary', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${DAEMON_TOKEN}`,
          [SERVER_ID_HEADER]: 'srv-1',
        },
        body: JSON.stringify({
          contentSha256: w1.sha256,
          aiSummary: 'Stale legacy overwrite',
        }),
      });
      expect(legacyOverVerified.status).toBe(200);
      expect(await legacyOverVerified.json()).toMatchObject({ ok: true, updated: false });
      expect(ctx.docs.get('cdoc_handoff')!.ai_summary).toBe('Verified auto summary');
    } finally {
      WsBridge.disposeAll();
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('P0#1: propagates daemon queue_full ACK across local WS and cross-pod pg_notify without counting rejected items as queued', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    let releaseBusy: (() => void) | undefined;
    const daemonPromises: Promise<boolean>[] = [];
    let podARebalancer: DaemonPodRebalancer | undefined;
    let podBRebalancer: DaemonPodRebalancer | undefined;
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const wBusy = await storage.write('owner-1/busy_ws', Buffer.from('# Busy\nActive slot blocker.', 'utf8'));
      const w1 = await storage.write('owner-1/ack_1', Buffer.from('# One\nAccepted into daemon queue.', 'utf8'));
      const w2 = await storage.write('owner-1/ack_2', Buffer.from('# Two\nRejected by queue_full.', 'utf8'));
      const w3 = await storage.write('owner-1/ack_3', Buffer.from('# Three\nCross-pod rejected.', 'utf8'));

      ctx.folders.set('fld_local', { id: 'fld_local', user_id: 'owner-1', parent_id: null, name: 'Local', created_at: Date.now(), updated_at: Date.now() });
      ctx.folders.set('fld_remote', { id: 'fld_remote', user_id: 'owner-1', parent_id: null, name: 'Remote', created_at: Date.now(), updated_at: Date.now() });

      ctx.docs.set('cdoc_ack_1', makeDocRow({
        id: 'cdoc_ack_1',
        folder_id: 'fld_local',
        name: 'one.md',
        storage_key: 'owner-1/ack_1',
        content_sha256: w1.sha256,
        size_bytes: w1.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      ctx.docs.set('cdoc_ack_2', makeDocRow({
        id: 'cdoc_ack_2',
        folder_id: 'fld_local',
        name: 'two.md',
        storage_key: 'owner-1/ack_2',
        content_sha256: w2.sha256,
        size_bytes: w2.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      ctx.docs.set('cdoc_ack_3', makeDocRow({
        id: 'cdoc_ack_3',
        folder_id: 'fld_remote',
        name: 'three.md',
        storage_key: 'owner-1/ack_3',
        content_sha256: w3.sha256,
        size_bytes: w3.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion: vi.fn().mockResolvedValue(null),
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      WsBridge.disposeAll();
      let busyEntered!: () => void;
      const busyEnteredPromise = new Promise<void>((r) => { busyEntered = r; });

      const summarize = vi.fn().mockImplementation(async (input: { title: string }) => {
        if (input.title === 'busy.md') {
          busyEntered();
          await new Promise<void>((r) => { releaseBusy = r; });
        }
        return { summary: `ACK summary for ${input.title}`, model: 'haiku', backend: 'claude-code-sdk' };
      });
      const loadCreds = vi.fn().mockResolvedValue({
        workerUrl: 'https://cloud.example.invalid',
        serverId: 'srv-1',
        token: DAEMON_TOKEN,
      });
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        return ctx.app.request(parsed.pathname, { method: init?.method, headers: init?.headers, body: init?.body });
      });

      const b1 = WsBridge.get('srv-1');
      (b1 as unknown as { authenticated: boolean; daemonNodeRole: string; daemonSupportsCloudDocSummaryAck: boolean; cloudDocSummaryAckRequests: { resolve: (id: string, m: Record<string, unknown>) => boolean } }).authenticated = true;
      (b1 as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
      (b1 as unknown as { daemonSupportsCloudDocSummaryAck: boolean }).daemonSupportsCloudDocSummaryAck = true;
      const b1Internal = b1 as unknown as {
        daemonWs: unknown;
        cloudDocSummaryAckRequests: { resolve: (id: string, m: Record<string, unknown>) => boolean };
      };
      const serverLink = {
        send: (msg: Record<string, unknown>) => {
          if (msg.type === CLOUD_DOC_AUTO_SUMMARY_WS.ACK && typeof msg.requestId === 'string') {
            b1Internal.cloudDocSummaryAckRequests.resolve(msg.requestId, msg);
          }
        },
      };
      b1Internal.daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          const cb = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          queueMicrotask(() => cb?.());
          const frame = JSON.parse(msg) as Record<string, unknown>;
          if (frame.type === CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST) {
            daemonPromises.push(
              handleCloudDocSummaryRequest(frame, {
                summarize: summarize as never,
                loadCreds,
                fetchImpl: fetchImpl as unknown as typeof fetch,
                maxQueueSize: 1,
                serverLink,
              }),
            );
          }
        },
      };

      // Pre-occupy the single running slot on srv-1 (leaves room for exactly 1 queued item at maxQueueSize=1).
      daemonPromises.push(
        handleCloudDocSummaryRequest(
          { docId: 'cdoc_busy', name: 'busy.md', contentSha256: wBusy.sha256, excerpt: 'Busy body' },
          { summarize: summarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 1, serverLink },
        ),
      );
      await busyEnteredPromise;

      // Batch folder request with 2 docs hits srv-1 directly: 1st accepted into queue (queued: 1), 2nd gets queue_full ACK (failed: 1, claim released!).
      const batchRes = await ctx.app.request('/api/cloud-docs/folders/fld_local/generate-summaries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBearer('owner-1')}` },
        body: JSON.stringify({}),
      });
      expect(batchRes.status).toBe(200);
      const batchBody = await batchRes.json() as {
        total: number;
        completed: number;
        queued: number;
        failed: number;
        unavailable: number;
        queuedDocIds?: string[];
      };
      expect(batchBody).toMatchObject({ total: 2, completed: 0, queued: 1, failed: 1, unavailable: 0 });
      expect(batchBody.queuedDocIds).toHaveLength(1);
      const acceptedId = batchBody.queuedDocIds![0]!;
      const rejectedId = acceptedId === 'cdoc_ack_1' ? 'cdoc_ack_2' : 'cdoc_ack_1';
      expect(ctx.docs.get(rejectedId)!.ai_summary_claim_token).toBeNull();

      // Single-doc request while full returns 429 summary_queue_full cleanly!
      const singleFull = await ctx.app.request(`/api/cloud-docs/${rejectedId}/generate-summary`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(singleFull.status).toBe(429);
      expect(await singleFull.json()).toMatchObject({ error: 'summary_queue_full' });

      // Cross-pod pg_notify dispatch from Pod A -> Pod B (holding srv-1) also propagates queue_full ACK back cleanly!
      ctx.servers.delete('srv-2');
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
        query: async (sql: string, queryParams: unknown[] = []) => {
          if (sql.includes('SELECT pg_notify')) {
            const ch = String(queryParams[0]);
            const payload = String(queryParams[1]);
            queueMicrotask(() => {
              for (const c of fakePgClients) c.emitNotification(ch, payload);
            });
            return [];
          }
          return ctx.db.query(sql, queryParams);
        },
        execute: ctx.db.execute.bind(ctx.db),
        exec: ctx.db.exec.bind(ctx.db),
      } as unknown as Database;
      registerCloudDocSummaryRuntimeDeps(clusterDb, { storage, jwtSigningKey: SIGNING_KEY });

      podARebalancer = new DaemonPodRebalancer({ podId: () => 'pod-a', pgClientFactory: makePgClient });
      podBRebalancer = new DaemonPodRebalancer({
        podId: () => 'pod-b',
        findBridge: (id) => (id === 'srv-1' ? (b1 as unknown as RebalanceBridgeTarget) : undefined),
        pgClientFactory: makePgClient,
      });
      await podARebalancer.start('postgres://pod-a.local/imcodes', clusterDb);
      await podBRebalancer.start('postgres://pod-b.local/imcodes', clusterDb);

      const remoteAck = await podARebalancer.publishAndAwaitCloudDocAutoSummaryDispatch(clusterDb, {
        docId: 'cdoc_ack_3',
        userId: 'owner-1',
        contentSha256: w3.sha256,
        targetServerIds: ['srv-1'],
        allowManualOverride: true,
      }, 1_000);
      expect(remoteAck.published).toBe(true);
      expect(remoteAck.ack).toMatchObject({ status: 'rejected', reason: 'queue_full' });
      expect(ctx.docs.get('cdoc_ack_3')!.ai_summary_claim_token).toBeNull();

      // Release busy job: accepted doc finishes and writes back its summary cleanly!
      releaseBusy?.();
      await Promise.all(daemonPromises);
      expect(ctx.docs.get(acceptedId)!.ai_summary).toBe(
        acceptedId === 'cdoc_ack_1' ? 'ACK summary for one.md' : 'ACK summary for two.md',
      );
      expect(ctx.docs.get(rejectedId)!.ai_summary).toBe('');
    } finally {
      releaseBusy?.();
      await Promise.allSettled(daemonPromises);
      await podARebalancer?.stop();
      await podBRebalancer?.stop();
      WsBridge.disposeAll();
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('P0#2: verifies claim/SHA via /auto-summary/start across >900s queue (920s), skips manual-saved doc without model calls, and reports expired deadline timeouts', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    let releaseStep: (() => void) | undefined;
    const daemonPromises: Promise<boolean>[] = [];
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const blobs = await Promise.all([
        storage.write('owner-1/q_1', Buffer.from('# Doc 1\nSlow step 1.', 'utf8')),
        storage.write('owner-1/q_2', Buffer.from('# Doc 2\nSlow step 2.', 'utf8')),
        storage.write('owner-1/q_3', Buffer.from('# Doc 3\nEdited manually while queued.', 'utf8')),
        storage.write('owner-1/q_4', Buffer.from('# Doc 4\nCompletes past 900s at 920s.', 'utf8')),
      ]);
      ctx.folders.set('fld_slow', { id: 'fld_slow', user_id: 'owner-1', parent_id: null, name: 'Slow4', created_at: Date.now(), updated_at: Date.now() });
      for (let i = 0; i < 4; i += 1) {
        const id = `cdoc_slow_q_${i + 1}`;
        ctx.docs.set(id, makeDocRow({
          id,
          folder_id: 'fld_slow',
          name: `slow_${i + 1}.md`,
          storage_key: `owner-1/q_${i + 1}`,
          content_sha256: blobs[i]!.sha256,
          size_bytes: blobs[i]!.sizeBytes,
          ai_summary: '',
          ai_summary_source: 'auto',
          ai_summary_content_sha256: null,
        }));
      }
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion: vi.fn().mockResolvedValue(null),
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      const baseNow = 1_800_000_000_000;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(baseNow);

      WsBridge.disposeAll();
      const loadCreds = vi.fn().mockResolvedValue({
        workerUrl: 'https://cloud.example.invalid',
        serverId: 'srv-1',
        token: DAEMON_TOKEN,
      });
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        return ctx.app.request(parsed.pathname, { method: init?.method, headers: init?.headers, body: init?.body });
      });

      const modelCalls: string[] = [];
      let stepEntered!: () => void;
      const summarize = vi.fn().mockImplementation(async (input: { title: string }) => {
        modelCalls.push(input.title);
        stepEntered();
        await new Promise<void>((r) => { releaseStep = r; });
        return { summary: `Fresh summary for ${input.title}`, model: 'haiku', backend: 'claude-code-sdk' };
      });

      const b1 = WsBridge.get('srv-1');
      (b1 as unknown as { authenticated: boolean; daemonNodeRole: string; daemonSupportsCloudDocSummaryAck: boolean }).authenticated = true;
      (b1 as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
      (b1 as unknown as { daemonSupportsCloudDocSummaryAck: boolean }).daemonSupportsCloudDocSummaryAck = true;
      const b1Internal = b1 as unknown as {
        daemonWs: unknown;
        cloudDocSummaryAckRequests: { resolve: (id: string, m: Record<string, unknown>) => boolean };
      };
      const serverLink = {
        send: (msg: Record<string, unknown>) => {
          if (msg.type === CLOUD_DOC_AUTO_SUMMARY_WS.ACK && typeof msg.requestId === 'string') {
            b1Internal.cloudDocSummaryAckRequests.resolve(msg.requestId, msg);
          }
        },
      };
      const dispatchedDocIds: string[] = [];
      b1Internal.daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          const cb = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          queueMicrotask(() => cb?.());
          const frame = JSON.parse(msg) as Record<string, unknown>;
          if (frame.type === CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST) {
            dispatchedDocIds.push(String(frame.docId));
            daemonPromises.push(
              handleCloudDocSummaryRequest(frame, {
                summarize: summarize as never,
                loadCreds,
                fetchImpl: fetchImpl as unknown as typeof fetch,
                now: () => Date.now(),
                serverLink,
              }),
            );
          }
        },
      };

      const step1Entered = new Promise<void>((r) => { stepEntered = r; });
      const batchRes = await ctx.app.request('/api/cloud-docs/folders/fld_slow/generate-summaries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBearer('owner-1')}` },
        body: JSON.stringify({}),
      });
      expect(batchRes.status).toBe(200);
      expect(await batchRes.json()).toMatchObject({ queued: 4 });
      expect(daemonPromises).toHaveLength(4);
      expect(dispatchedDocIds).toHaveLength(4);
      const firstDocId = dispatchedDocIds[0]!;
      const secondDocId = dispatchedDocIds[1]!;
      const manualDocId = dispatchedDocIds[2]!;
      const lateDocId = dispatchedDocIds[3]!;
      const lateDocRow = ctx.docs.get(lateDocId)!;

      // Step 1 executes for 230s while duplicate click on lateDocId mid-queue does NOT re-dispatch!
      await step1Entered;
      const dupMidQueue = await ctx.app.request(`/api/cloud-docs/${lateDocId}/generate-summary`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(dupMidQueue.status).toBe(200);
      expect(await dupMidQueue.json()).toMatchObject({ status: 'queued' });
      expect(daemonPromises).toHaveLength(4);

      // User manually saves manualDocId while waiting in queue -> /auto-summary/start MUST abort manualDocId with 0 model calls!
      await updateCloudDocMetadata(ctx.db, {
        docId: manualDocId,
        userId: 'owner-1',
        aiSummary: 'User curated manual summary',
        aiSummarySource: 'manual',
      });

      vi.setSystemTime(baseNow + 230_000);
      const step2Entered = new Promise<void>((r) => { stepEntered = r; });
      releaseStep?.();
      await step2Entered;

      // Heartbeat keeps queued lateDocId alive across 460s -> 690s
      vi.setSystemTime(baseNow + 460_000);
      const hbRes = await ctx.app.request('/api/cloud-docs/auto-summary/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${DAEMON_TOKEN}`, [SERVER_ID_HEADER]: 'srv-1' },
        body: JSON.stringify({
          items: [{
            docId: lateDocId,
            contentSha256: lateDocRow.content_sha256,
            summaryToken: signCloudDocAutoSummaryToken(
              {
                docId: lateDocId,
                userId: 'owner-1',
                serverId: 'srv-1',
                contentSha256: lateDocRow.content_sha256,
                claimToken: lateDocRow.ai_summary_claim_token!,
                overrideManual: true,
              },
              SIGNING_KEY,
            ),
          }],
        }),
      });
      expect(hbRes.status).toBe(200);
      expect(await hbRes.json()).toMatchObject({ ok: true, results: [{ docId: lateDocId, alive: true }] });

      // Step 2 completes -> manualDocId is skipped by /auto-summary/start (0 model calls!), Step 3 runs lateDocId at t=+690s and finishes at +920s (>900s!)
      const step4Entered = new Promise<void>((r) => { stepEntered = r; });
      releaseStep?.();
      await step4Entered;
      vi.setSystemTime(baseNow + 920_000);
      releaseStep?.();

      const outcomes = await Promise.all(daemonPromises);
      expect(outcomes).toEqual([true, true, false, true]);
      expect(modelCalls).toEqual([
        ctx.docs.get(firstDocId)!.name,
        ctx.docs.get(secondDocId)!.name,
        lateDocRow.name,
      ]);
      expect(ctx.docs.get(manualDocId)!.ai_summary).toBe('User curated manual summary');
      expect(ctx.docs.get(lateDocId)!.ai_summary).toBe(`Fresh summary for ${lateDocRow.name}`);

      // Also assert /auto-summary/fail marks timeout authoritatively on rowToCloudDocItem
      ctx.docs.set('cdoc_timeout_item', makeDocRow({
        id: 'cdoc_timeout_item',
        name: 'timeout.md',
        storage_key: 'owner-1/q_1',
        content_sha256: blobs[0]!.sha256,
        size_bytes: blobs[0]!.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
        ai_summary_claimed_sha256: blobs[0]!.sha256,
        ai_summary_claimed_at: baseNow + 920_000,
        ai_summary_claim_token: `${CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX}tok-exp-1`,
      }));
      const failTok = signCloudDocAutoSummaryToken(
        {
          docId: 'cdoc_timeout_item',
          userId: 'owner-1',
          serverId: 'srv-1',
          contentSha256: blobs[0]!.sha256,
          claimToken: `${CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX}tok-exp-1`,
          ttlSeconds: CLOUD_DOC_AUTO_SUMMARY_QUEUE_TTL_MS / 1000,
        },
        SIGNING_KEY,
      );
      const failRes = await ctx.app.request('/api/cloud-docs/cdoc_timeout_item/auto-summary/fail', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${DAEMON_TOKEN}`, [SERVER_ID_HEADER]: 'srv-1' },
        body: JSON.stringify({ contentSha256: blobs[0]!.sha256, summaryToken: failTok, reason: 'timeout' }),
      });
      expect(failRes.status).toBe(200);
      expect(rowToCloudDocItem(ctx.docs.get('cdoc_timeout_item')!, baseNow + 920_000)).toMatchObject({
        aiSummaryPending: false,
        aiSummaryError: 'timeout',
      });
    } finally {
      releaseStep?.();
      await Promise.allSettled(daemonPromises);
      vi.useRealTimers();
      WsBridge.disposeAll();
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('P0#3: supports bidirectional rolling upgrade with baseline 7699a5fe5 pods (new->old pg_notify and old->new writeback)', async () => {
    const ctx = createFakeCloudDocsSummaryDb({ sharedHost: true });
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const w1 = await storage.write('owner-1/roll_1', Buffer.from('# Rolling 1\nOld pod only holds daemon.', 'utf8'));
      const w2 = await storage.write('owner-1/roll_2', Buffer.from('# Rolling 2\nOld pod dispatches to new pod.', 'utf8'));
      ctx.docs.set('cdoc_roll_1', makeDocRow({
        id: 'cdoc_roll_1',
        name: 'roll1.md',
        storage_key: 'owner-1/roll_1',
        content_sha256: w1.sha256,
        size_bytes: w1.sizeBytes,
        ai_summary: 'Immediate rule summary',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      ctx.docs.set('cdoc_roll_2', makeDocRow({
        id: 'cdoc_roll_2',
        name: 'roll2.md',
        storage_key: 'owner-1/roll_2',
        content_sha256: w2.sha256,
        size_bytes: w2.sizeBytes,
        ai_summary: 'Immediate rule summary',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion: vi.fn().mockResolvedValue(null),
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      // 1. Direction A (New Pod -> Old Pod 7699a5fe5 holding user's only daemon):
      // Simulate baseline 7699a5fe5 pod receiver: ignores notification.claimToken, attempts plain-UUID DB claim (no expectedClaimToken!), sends WS without V2 ACK.
      WsBridge.disposeAll();
      const oldPodFrames: string[] = [];
      const baselineNotifyHandler = async (payloadRaw: string) => {
        const note = JSON.parse(payloadRaw) as { docId: string; userId: string; contentSha256: string };
        // Exact 7699a5fe5 claimCloudDocAutoSummaryDispatch call: NO expectedClaimToken!
        const claimedByOldPod = await claimCloudDocAutoSummaryDispatch(ctx.db, {
          docId: note.docId,
          userId: note.userId,
          contentSha256: note.contentSha256,
          claimToken: 'old-baseline-uuid-1',
        });
        if (claimedByOldPod) {
          oldPodFrames.push(note.docId);
        }
      };

      const fakeNotifyDb = {
        queryOne: ctx.db.queryOne.bind(ctx.db),
        query: async (sql: string, queryParams: unknown[] = []) => {
          if (sql.includes('SELECT pg_notify') && String(queryParams[0]) === CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL) {
            await baselineNotifyHandler(String(queryParams[1]));
            return [];
          }
          return ctx.db.query(sql, queryParams);
        },
        execute: ctx.db.execute.bind(ctx.db),
        exec: ctx.db.exec.bind(ctx.db),
      } as unknown as Database;

      scheduleCloudDocAutoSummary({
        db: fakeNotifyDb,
        userId: 'owner-1',
        docId: 'cdoc_roll_1',
        name: 'roll1.md',
        ext: '.md',
        contentSha256: w1.sha256,
        bytes: Buffer.from('# Rolling 1\nOld pod only holds daemon.', 'utf8'),
        aiSummarySource: 'auto',
        jwtSigningKey: SIGNING_KEY,
        findBridge: () => undefined, // New Pod has no local daemon
        rebalancer: {
          isPgListening: () => true,
          publishCloudDocAutoSummaryDispatch: (dbArg, input) =>
            new DaemonPodRebalancer({ podId: () => 'pod-new' }).publishCloudDocAutoSummaryDispatch(dbArg, input),
        },
      });
      await vi.waitFor(() => expect(oldPodFrames).toEqual(['cdoc_roll_1']));

      // 2. Direction B (Old Pod 7699a5fe5 claimed with plain UUID & minted summaryToken WITHOUT claimToken -> New Pod /auto-summary writeback):
      const claimedOld = await claimCloudDocAutoSummaryDispatch(ctx.db, {
        docId: 'cdoc_roll_2',
        userId: 'owner-1',
        contentSha256: w2.sha256,
        claimToken: 'old-baseline-uuid-2',
      });
      expect(claimedOld).not.toBeNull();
      const oldPodJwtWithoutClaimToken = signJwt(
        {
          scope: 'cloud_doc_auto_summary',
          docId: 'cdoc_roll_2',
          sub: 'owner-1',
          serverId: 'srv-1',
          contentSha256: w2.sha256,
        },
        SIGNING_KEY,
        300,
      );
      const writebackRes = await ctx.app.request('/api/cloud-docs/cdoc_roll_2/auto-summary', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${DAEMON_TOKEN}`,
          [SERVER_ID_HEADER]: 'srv-1',
        },
        body: JSON.stringify({
          contentSha256: w2.sha256,
          aiSummary: 'Summary completed on old pod dispatch',
          summaryToken: oldPodJwtWithoutClaimToken,
        }),
      });
      expect(writebackRes.status).toBe(200);
      expect(await writebackRes.json()).toMatchObject({ ok: true, updated: true });
      expect(ctx.docs.get('cdoc_roll_2')!.ai_summary).toBe('Summary completed on old pod dispatch');

      // Meanwhile an active v2 claim on cdoc_roll_2 (after edit) MUST still reject an old-pod legacy JWT lacking claimToken!
      const w2v2 = await storage.write('owner-1/roll_2_v2', Buffer.from('# Rolling 2 v2', 'utf8'));
      const row2 = ctx.docs.get('cdoc_roll_2')!;
      row2.content_sha256 = w2v2.sha256;
      row2.ai_summary = '';
      row2.ai_summary_content_sha256 = null;
      await claimCloudDocAutoSummaryDispatch(ctx.db, {
        docId: 'cdoc_roll_2',
        userId: 'owner-1',
        contentSha256: w2v2.sha256,
        claimToken: `${CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX}new-active-claim`,
      });
      const legacyVsV2Jwt = signJwt(
        {
          scope: 'cloud_doc_auto_summary',
          docId: 'cdoc_roll_2',
          sub: 'owner-1',
          serverId: 'srv-1',
          contentSha256: w2v2.sha256,
        },
        SIGNING_KEY,
        300,
      );
      const blockedRes = await ctx.app.request('/api/cloud-docs/cdoc_roll_2/auto-summary', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${DAEMON_TOKEN}`,
          [SERVER_ID_HEADER]: 'srv-1',
        },
        body: JSON.stringify({
          contentSha256: w2v2.sha256,
          aiSummary: 'Must not clobber v2 active claim',
          summaryToken: legacyVsV2Jwt,
        }),
      });
      expect(blockedRes.status).toBe(200);
      expect(await blockedRes.json()).toMatchObject({ ok: true, updated: false });
      expect(row2.ai_summary_claim_token).toBe(`${CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX}new-active-claim`);
    } finally {
      WsBridge.disposeAll();
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('Round 4 P0#1 (E2E): revoked in-flight claim A does not swallow new same-SHA claim B ACK or execution', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    let releaseA: (() => void) | undefined;
    const daemonPromises: Promise<boolean>[] = [];
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const w = await storage.write('owner-1/e2e_gen', Buffer.from('# Gen Race\nSame SHA across A and B.', 'utf8'));
      ctx.docs.set('cdoc_e2e_gen', makeDocRow({
        id: 'cdoc_e2e_gen',
        name: 'gen-race.md',
        storage_key: 'owner-1/e2e_gen',
        content_sha256: w.sha256,
        size_bytes: w.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion: vi.fn().mockResolvedValue(null),
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      const loadCreds = vi.fn().mockResolvedValue({
        workerUrl: 'https://cloud.example.invalid',
        serverId: 'srv-1',
        token: DAEMON_TOKEN,
      });
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        return ctx.app.request(parsed.pathname, { method: init?.method, headers: init?.headers, body: init?.body });
      });

      let callNum = 0;
      let aEntered!: () => void;
      const aEnteredPromise = new Promise<void>((r) => { aEntered = r; });
      const summarize = vi.fn().mockImplementation(async () => {
        callNum += 1;
        if (callNum === 1) {
          aEntered();
          await new Promise<void>((r) => { releaseA = r; });
          return { summary: 'Stale A summary must NOT land', model: 'haiku', backend: 'claude-code-sdk' };
        }
        return { summary: 'Authoritative B summary landed', model: 'haiku', backend: 'claude-code-sdk' };
      });

      WsBridge.disposeAll();
      const acks: Array<{ requestId?: string; accepted?: boolean; reason?: string }> = [];
      const b1 = WsBridge.get('srv-1');
      (b1 as unknown as { authenticated: boolean; daemonNodeRole: string; daemonSupportsCloudDocSummaryAck: boolean }).authenticated = true;
      (b1 as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
      (b1 as unknown as { daemonSupportsCloudDocSummaryAck: boolean }).daemonSupportsCloudDocSummaryAck = true;
      const b1Internal = b1 as unknown as {
        daemonWs: unknown;
        cloudDocSummaryAckRequests: { resolve: (id: string, m: Record<string, unknown>) => boolean };
      };
      const serverLink = {
        send: (msg: Record<string, unknown>) => {
          if (msg.type === CLOUD_DOC_AUTO_SUMMARY_WS.ACK && typeof msg.requestId === 'string') {
            acks.push({
              requestId: msg.requestId,
              accepted: msg.accepted as boolean | undefined,
              reason: msg.reason as string | undefined,
            });
            b1Internal.cloudDocSummaryAckRequests.resolve(msg.requestId, msg);
          }
        },
      };
      b1Internal.daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          const cb = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          queueMicrotask(() => cb?.());
          const frame = JSON.parse(msg) as Record<string, unknown>;
          if (frame.type === CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST) {
            daemonPromises.push(
              handleCloudDocSummaryRequest(frame, {
                summarize: summarize as never,
                loadCreds,
                fetchImpl: fetchImpl as unknown as typeof fetch,
                serverLink,
              }),
            );
          }
        },
      };

      // 1. Dispatch generation A and wait until A holds active model slot
      const resA = await ctx.app.request('/api/cloud-docs/cdoc_e2e_gen/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(resA.status).toBe(200);
      expect(await resA.json()).toMatchObject({ status: 'queued' });
      await aEnteredPromise;

      // 2. User clears summary -> revokes A's claim and marks cleared
      const clearRes = await ctx.app.request('/api/cloud-docs/cdoc_e2e_gen', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBearer('owner-1')}` },
        body: JSON.stringify({ aiSummary: '' }),
      });
      expect(clearRes.status).toBe(200);

      // 3. User clicks generate again (B) with SAME SHA -> MUST get real accepted ACK (NOT duplicate) and execute!
      const resB = await ctx.app.request('/api/cloud-docs/cdoc_e2e_gen/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(resB.status).toBe(200);
      expect(await resB.json()).toMatchObject({ status: 'queued' });
      expect(daemonPromises).toHaveLength(2);
      expect(acks[1]?.accepted).toBe(true);
      expect(acks[1]?.reason).toBeUndefined();

      // Release A -> A fails CAS; B executes and commits!
      releaseA?.();
      await Promise.all(daemonPromises);
      expect(ctx.docs.get('cdoc_e2e_gen')!.ai_summary).toBe('Authoritative B summary landed');
      expect(ctx.docs.get('cdoc_e2e_gen')!.ai_summary_content_sha256).toBe(w.sha256);
    } finally {
      releaseA?.();
      await Promise.allSettled(daemonPromises);
      WsBridge.disposeAll();
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('Round 4 P0#3 (E2E): preserves claim generation across real publishAndAwait and blocks delayed delivery after manual clear', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    let podARebalancer: DaemonPodRebalancer | undefined;
    let podBRebalancer: DaemonPodRebalancer | undefined;
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const w = await storage.write('owner-1/p0_3_e2e', Buffer.from('# P0#3 Clear Race\nCross-pod pause test.', 'utf8'));
      ctx.docs.set('cdoc_p03', makeDocRow({
        id: 'cdoc_p03',
        name: 'p03.md',
        storage_key: 'owner-1/p0_3_e2e',
        content_sha256: w.sha256,
        size_bytes: w.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion: vi.fn().mockResolvedValue(null),
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      WsBridge.disposeAll();
      const wsFrames: string[] = [];
      const b2 = WsBridge.get('srv-2');
      (b2 as unknown as { authenticated: boolean; daemonNodeRole: string; daemonSupportsCloudDocSummaryAck: boolean }).authenticated = true;
      (b2 as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
      (b2 as unknown as { daemonSupportsCloudDocSummaryAck: boolean }).daemonSupportsCloudDocSummaryAck = true;
      (b2 as unknown as { daemonWs: unknown }).daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          wsFrames.push(msg);
          const cb = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          queueMicrotask(() => cb?.());
        },
      };
      ctx.servers.clear();
      ctx.servers.set('srv-2', { id: 'srv-2', user_id: 'owner-1', node_role: NODE_ROLE.FULL, status: 'online' });

      // Pause Pod B notification delivery until after user manually clears via PATCH!
      let resumeDelivery!: () => void;
      const pauseGate = new Promise<void>((r) => { resumeDelivery = r; });
      const deliveredNotifications: Array<{ ch: string; payload: string }> = [];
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
        query: async (sql: string, queryParams: unknown[] = []) => {
          if (sql.includes('SELECT pg_notify')) {
            const ch = String(queryParams[0]);
            const payload = String(queryParams[1]);
            if (ch === CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL) {
              deliveredNotifications.push({ ch, payload });
              void pauseGate.then(() => {
                for (const c of fakePgClients) c.emitNotification(ch, payload);
              });
              return [];
            }
            queueMicrotask(() => {
              for (const c of fakePgClients) c.emitNotification(ch, payload);
            });
            return [];
          }
          return ctx.db.query(sql, queryParams);
        },
        execute: ctx.db.execute.bind(ctx.db),
        exec: ctx.db.exec.bind(ctx.db),
      } as unknown as Database;

      const app = new Hono<{ Bindings: Env }>();
      app.use('*', async (c, next) => {
        c.env = { ...ctx.env, DB: clusterDb } as unknown as Env;
        await next();
      });
      app.route('/api', createCloudDocsRoutes(storage));
      const readSpy = vi.spyOn(storage, 'read');
      registerCloudDocSummaryRuntimeDeps(clusterDb, { storage, jwtSigningKey: SIGNING_KEY });
      // Note: production app uses global daemonPodRebalancer; test via direct publishAndAwait + deliverCloudDocAutoSummaryLocally
      podARebalancer = new DaemonPodRebalancer({ podId: () => 'pod-a', pgClientFactory: makePgClient });
      podBRebalancer = new DaemonPodRebalancer({
        podId: () => 'pod-b',
        findBridge: (id) => (id === 'srv-2' ? (b2 as unknown as RebalanceBridgeTarget) : undefined),
        pgClientFactory: makePgClient,
      });
      await podARebalancer.start('postgres://pod-a.local/imcodes', clusterDb);
      await podBRebalancer.start('postgres://pod-b.local/imcodes', clusterDb);

      // Step 1: Initial click claims doc with ignoreClearedError=true
      const claimed = await claimCloudDocAutoSummaryDispatch(clusterDb, {
        docId: 'cdoc_p03',
        userId: 'owner-1',
        contentSha256: w.sha256,
        claimToken: 'v2:click-root:0',
        allowManualOverride: true,
        ignoreClearedError: true,
      });
      expect(claimed).not.toBeNull();

      // Step 2: Pod A publishes real publishAndAwait WITH claimToken (and NO ignoreClearedError!) while paused before Pod B handles it
      const awaitPromise = podARebalancer.publishAndAwaitCloudDocAutoSummaryDispatch(clusterDb, {
        docId: 'cdoc_p03',
        userId: 'owner-1',
        contentSha256: w.sha256,
        targetServerIds: ['srv-2'],
        claimToken: 'v2:click-root:0',
        allowManualOverride: true,
        requireSummaryAck: true,
      }, 200);
      await vi.waitFor(() => expect(deliveredNotifications).toHaveLength(1));
      expect(JSON.parse(deliveredNotifications[0]!.payload)).not.toHaveProperty('ignoreClearedError');
      expect(JSON.parse(deliveredNotifications[0]!.payload).claimToken).toBe('v2:click-root:0');

      // Step 3: User manually clears summary BEFORE Pod B receives notification!
      const clearRes = await app.request('/api/cloud-docs/cdoc_p03', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBearer('owner-1')}` },
        body: JSON.stringify({ aiSummary: '' }),
      });
      expect(clearRes.status).toBe(200);
      expect(ctx.docs.get('cdoc_p03')!.ai_summary_error).toBe('cleared');

      // Step 4: Resume Pod B delivery -> MUST block (0 storage reads, 0 WS sends, 0 summary writes, error stays 'cleared')!
      readSpy.mockClear();
      resumeDelivery();
      await awaitPromise;
      await new Promise((r) => setTimeout(r, 25));

      expect(readSpy).not.toHaveBeenCalled();
      expect(wsFrames).toHaveLength(0);
      expect(ctx.docs.get('cdoc_p03')!.ai_summary).toBe('');
      expect(ctx.docs.get('cdoc_p03')!.ai_summary_error).toBe('cleared');
    } finally {
      await podARebalancer?.stop();
      await podBRebalancer?.stop();
      WsBridge.disposeAll();
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('Round 4 P0#4 (E2E): rejects v2 on-demand when only legacy daemon is online and picks ACK daemon when mixed', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const w = await storage.write('owner-1/p04_old_daemon', Buffer.from('# Legacy Daemon Check\nNeeds ACK.', 'utf8'));
      ctx.docs.set('cdoc_old_d', makeDocRow({
        id: 'cdoc_old_d',
        name: 'old-daemon.md',
        storage_key: 'owner-1/p04_old_daemon',
        content_sha256: w.sha256,
        size_bytes: w.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion: vi.fn().mockResolvedValue(null),
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      // 1. ONLY legacy daemon without ACK is online -> MUST NOT pretend queued; returns retryable 409 & releases claim!
      WsBridge.disposeAll();
      const oldFrames: string[] = [];
      const bOld = WsBridge.get('srv-1');
      (bOld as unknown as { authenticated: boolean; daemonNodeRole: string; daemonSupportsCloudDocSummaryAck: boolean }).authenticated = true;
      (bOld as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
      (bOld as unknown as { daemonSupportsCloudDocSummaryAck: boolean }).daemonSupportsCloudDocSummaryAck = false;
      (bOld as unknown as { daemonWs: unknown }).daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          oldFrames.push(msg);
          const cb = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          queueMicrotask(() => cb?.());
        },
      };

      const onlyOldRes = await ctx.app.request('/api/cloud-docs/cdoc_old_d/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(onlyOldRes.status).toBe(409);
      expect(await onlyOldRes.json()).toMatchObject({ error: 'compression_model_unavailable' });
      expect(oldFrames).toHaveLength(0);
      expect(ctx.docs.get('cdoc_old_d')!.ai_summary_claim_token).toBeNull();

      // 2. Mixed daemons (srv-1 old without ACK, srv-2 new with ACK): MUST skip srv-1 and pick srv-2!
      const bNew = WsBridge.get('srv-2');
      (bNew as unknown as { authenticated: boolean; daemonNodeRole: string; daemonSupportsCloudDocSummaryAck: boolean }).authenticated = true;
      (bNew as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
      (bNew as unknown as { daemonSupportsCloudDocSummaryAck: boolean }).daemonSupportsCloudDocSummaryAck = true;
      const bNewInternal = bNew as unknown as {
        daemonWs: unknown;
        cloudDocSummaryAckRequests: { resolve: (id: string, m: Record<string, unknown>) => boolean };
      };
      const newFrames: string[] = [];
      bNewInternal.daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          newFrames.push(msg);
          const cb = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          queueMicrotask(() => cb?.());
          const frame = JSON.parse(msg) as Record<string, unknown>;
          if (frame.type === CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST && typeof frame.requestId === 'string') {
            queueMicrotask(() => {
              bNewInternal.cloudDocSummaryAckRequests.resolve(frame.requestId as string, {
                type: CLOUD_DOC_AUTO_SUMMARY_WS.ACK,
                requestId: frame.requestId,
                docId: frame.docId,
                accepted: true,
              });
            });
          }
        },
      };
      ctx.servers.set('srv-2', { id: 'srv-2', user_id: 'owner-1', node_role: NODE_ROLE.FULL, status: 'online' });

      const mixedRes = await ctx.app.request('/api/cloud-docs/cdoc_old_d/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(mixedRes.status).toBe(200);
      expect(await mixedRes.json()).toMatchObject({ status: 'queued' });
      expect(oldFrames).toHaveLength(0);
      expect(newFrames).toHaveLength(1);
      expect(JSON.parse(newFrames[0]!).protocolVersion).toBe(CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL);
    } finally {
      WsBridge.disposeAll();
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });

  it('Round 5 P0#1 & P0#2 (E2E): preserves claim when cross-pod 1.5s ACK wait times out after remote start, blocks duplicate click, and commits via v2 /auto-summary/start', async () => {
    const ctx = createFakeCloudDocsSummaryDb();
    let releaseJob: (() => void) | undefined;
    const daemonPromises: Promise<boolean>[] = [];
    let podARebalancer: DaemonPodRebalancer | undefined;
    let podBRebalancer: DaemonPodRebalancer | undefined;
    try {
      const storage = new LocalCloudDocStorage(ctx.storageDir);
      const w = await storage.write('owner-1/r5_uncert', Buffer.from('# R5 Late ACK\nDelayed >1.5s ACK.', 'utf8'));
      ctx.docs.set('cdoc_r5_uncert', makeDocRow({
        id: 'cdoc_r5_uncert',
        name: 'r5-late-ack.md',
        storage_key: 'owner-1/r5_uncert',
        content_sha256: w.sha256,
        size_bytes: w.sizeBytes,
        ai_summary: '',
        ai_summary_source: 'auto',
        ai_summary_content_sha256: null,
      }));
      __setLoadedEnterpriseServerPluginForTests({
        runServerTextCompletion: vi.fn().mockResolvedValue(null),
      } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

      const loadCreds = vi.fn().mockResolvedValue({
        workerUrl: 'https://cloud.example.invalid',
        serverId: 'srv-2',
        token: DAEMON_TOKEN,
      });
      const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        fetchCalls.push({ url: parsed.pathname, body });
        return ctx.app.request(parsed.pathname, { method: init?.method, headers: init?.headers, body: init?.body });
      });

      let jobEntered!: () => void;
      const jobEnteredPromise = new Promise<void>((r) => { jobEntered = r; });
      const summarize = vi.fn().mockImplementation(async () => {
        jobEntered();
        await new Promise<void>((r) => { releaseJob = r; });
        return { summary: 'R5 late-ACK atomic summary', model: 'haiku', backend: 'claude-code-sdk' };
      });

      WsBridge.disposeAll();
      const b2 = WsBridge.get('srv-2');
      (b2 as unknown as { authenticated: boolean; daemonNodeRole: string; daemonSupportsCloudDocSummaryAck: boolean }).authenticated = true;
      (b2 as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
      (b2 as unknown as { daemonSupportsCloudDocSummaryAck: boolean }).daemonSupportsCloudDocSummaryAck = true;
      const b2Internal = b2 as unknown as {
        daemonWs: unknown;
        cloudDocSummaryAckRequests: { resolve: (id: string, m: Record<string, unknown>) => boolean };
      };
      const serverLink = {
        send: (msg: Record<string, unknown>) => {
          if (msg.type === CLOUD_DOC_AUTO_SUMMARY_WS.ACK && typeof msg.requestId === 'string') {
            b2Internal.cloudDocSummaryAckRequests.resolve(msg.requestId, msg);
          }
        },
      };
      b2Internal.daemonWs = {
        readyState: 1,
        send: (msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
          const cb = typeof _optsOrCb === 'function' ? (_optsOrCb as (err?: Error) => void) : maybeCb;
          queueMicrotask(() => cb?.());
          const frame = JSON.parse(msg) as Record<string, unknown>;
          if (frame.type === CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST) {
            daemonPromises.push(
              handleCloudDocSummaryRequest(frame, {
                summarize: summarize as never,
                loadCreds,
                fetchImpl: fetchImpl as unknown as typeof fetch,
                serverLink,
              }),
            );
          }
        },
      };

      // Configure srv-2 on Pod B (not locally on Pod A's WsBridge lookup via server list -> srv-2 only!)
      ctx.servers.clear();
      ctx.servers.set('srv-2', {
        id: 'srv-2',
        name: 'Node 2',
        user_id: 'owner-1',
        team_id: null,
        token_hash: sha256Hex(DAEMON_TOKEN),
        node_role: NODE_ROLE.FULL,
        revoked_at: null,
        status: 'online',
      });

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
        query: async (sql: string, queryParams: unknown[] = []) => {
          if (sql.includes('SELECT pg_notify')) {
            const ch = String(queryParams[0]);
            const payload = String(queryParams[1]);
            // Delay Pod B's ACK past 1.5s ACK timeout so source Pod A sees published=true, ack=null!
            if (ch === CLOUD_DOC_AUTO_SUMMARY_ACK_CHANNEL) {
              return [];
            }
            queueMicrotask(() => {
              for (const c of fakePgClients) c.emitNotification(ch, payload);
            });
            return [];
          }
          return ctx.db.query(sql, queryParams);
        },
        execute: ctx.db.execute.bind(ctx.db),
        exec: ctx.db.exec.bind(ctx.db),
      } as unknown as Database;
      registerCloudDocSummaryRuntimeDeps(clusterDb, { storage, jwtSigningKey: SIGNING_KEY });

      podARebalancer = new DaemonPodRebalancer({ podId: () => 'pod-a', pgClientFactory: makePgClient });
      podBRebalancer = new DaemonPodRebalancer({
        podId: () => 'pod-b',
        findBridge: (id) => (id === 'srv-2' ? (b2 as unknown as RebalanceBridgeTarget) : undefined),
        pgClientFactory: makePgClient,
      });
      await podARebalancer.start('postgres://pod-a.local/imcodes', clusterDb);
      await podBRebalancer.start('postgres://pod-b.local/imcodes', clusterDb);

      // Source Pod A app has NO local srv-2 (only Pod B has srv-2!), and routes cross-pod through podARebalancer
      vi.spyOn(WsBridge, 'find').mockReturnValue(undefined);
      vi.spyOn(daemonPodRebalancer, 'isPgListening').mockReturnValue(true);
      vi.spyOn(daemonPodRebalancer, 'publishAndAwaitCloudDocAutoSummaryDispatch').mockImplementation(
        async (_dbArg, input, timeoutMs) =>
          podARebalancer!.publishAndAwaitCloudDocAutoSummaryDispatch(clusterDb, input, timeoutMs),
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const reqPromise = ctx.app.request('/api/cloud-docs/cdoc_r5_uncert/generate-summary', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
        });
        await jobEnteredPromise;

        // Advance source Pod A past the 1,500ms ACK wait timeout AFTER Pod B rotated claim & started model!
        await vi.advanceTimersByTimeAsync(1_600);
        const firstRes = await reqPromise;
        expect(firstRes.status).toBe(200);
        expect(await firstRes.json()).toMatchObject({ status: 'queued' });
      } finally {
        vi.useRealTimers();
      }

      // Rotated claim on Pod B is PRESERVED cleanly (not wiped by 1.5s ACK timeout)!
      const activeClaimAfterTimeout = ctx.docs.get('cdoc_r5_uncert')!.ai_summary_claim_token;
      expect(typeof activeClaimAfterTimeout).toBe('string');
      expect(activeClaimAfterTimeout).toMatch(/^v2:/);

      // Duplicate user click sees active rotated claim, returns queued, triggers ZERO extra model calls or WS dispatches!
      const dupClick = await ctx.app.request('/api/cloud-docs/cdoc_r5_uncert/generate-summary', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
      });
      expect(dupClick.status).toBe(200);
      expect(await dupClick.json()).toMatchObject({ status: 'queued' });
      expect(summarize).toHaveBeenCalledTimes(1);
      expect(daemonPromises).toHaveLength(1);

      // First daemon completes cleanly via v2 /auto-summary/start, committing BOTH ai_summary AND ai_summary_content_sha256!
      releaseJob?.();
      expect(await Promise.all(daemonPromises)).toEqual([true]);
      expect(ctx.docs.get('cdoc_r5_uncert')!.ai_summary).toBe('R5 late-ACK atomic summary');
      expect(ctx.docs.get('cdoc_r5_uncert')!.ai_summary_content_sha256).toBe(w.sha256);
      expect(ctx.docs.get('cdoc_r5_uncert')!.ai_summary_claim_token).toBeNull();
      expect(fetchCalls.some((c) => c.url === '/api/cloud-docs/cdoc_r5_uncert/auto-summary/start' && typeof c.body.aiSummary === 'string')).toBe(true);
      expect(fetchCalls.some((c) => c.url === '/api/cloud-docs/cdoc_r5_uncert/auto-summary')).toBe(false);
    } finally {
      vi.useRealTimers();
      releaseJob?.();
      await Promise.allSettled(daemonPromises);
      await podARebalancer?.stop();
      await podBRebalancer?.stop();
      WsBridge.disposeAll();
      fs.rmSync(ctx.storageDir, { recursive: true, force: true });
    }
  });
});
