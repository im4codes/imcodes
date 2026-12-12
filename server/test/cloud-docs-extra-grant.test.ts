import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import {
  listSharedCloudItemsForUser,
  resolveCloudDocAccess,
  type CloudDocFolderRow,
  type CloudDocRow,
  type CloudDocShareRow,
} from '../src/db/cloud-docs.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { buildEnterpriseHostDeps } from '../src/index.js';

function createExtraGrantTestDb() {
  const users = [
    { id: 'u-owner', status: 'active', username: 'alice', display_name: 'Alice' },
    { id: 'u-bob', status: 'active', username: 'bob', display_name: 'Bob' },
  ];
  const folders: CloudDocFolderRow[] = [
    {
      id: 'fld_1',
      user_id: 'u-owner',
      parent_id: null,
      name: 'Specs',
      ai_index_mode: 'default',
      created_at: 1000,
      updated_at: 1000,
    },
  ];
  const docs: CloudDocRow[] = [
    {
      id: 'doc_extra',
      user_id: 'u-owner',
      folder_id: 'fld_1',
      name: 'BoardSpec.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: 512,
      content_sha256: 'abc',
      storage_key: 'u-owner/doc_extra.docx',
      doc_version: 2,
      ai_index_mode: 'default',
      ai_summary: '',
      ai_summary_source: 'none',
      created_at: 1000,
      updated_at: 2000,
      last_opened_at: null,
    },
    {
      id: 'doc_explicit',
      user_id: 'u-owner',
      folder_id: null,
      name: 'MergedDoc.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: 256,
      content_sha256: 'def',
      storage_key: 'u-owner/doc_explicit.docx',
      doc_version: 1,
      ai_index_mode: 'default',
      ai_summary: '',
      ai_summary_source: 'none',
      created_at: 1000,
      updated_at: 1500,
      last_opened_at: null,
    },
  ];
  const shares: CloudDocShareRow[] = [];

  const db = {
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM cloud_doc_shares') && s.includes('target_kind = $1 AND target_id = $2')) {
        const [kind, targetId] = params as [string, string];
        return shares.filter((r) => r.revoked_at === null && r.target_kind === kind && r.target_id === targetId) as unknown as T[];
      }
      if (s.includes('FROM cloud_doc_shares') && s.includes("share_mode = 'user'")) {
        const [userId] = params as [string];
        return shares.filter((r) => r.revoked_at === null && r.share_mode === 'user' && r.target_user_id === userId) as unknown as T[];
      }
      if (s.includes('FROM team_members')) return [] as T[];
      if (s.includes('SELECT DISTINCT user_id FROM cloud_doc_folders')) {
        const [ids] = params as [string[]];
        return folders.filter((f) => ids.includes(f.id)).map((f) => ({ user_id: f.user_id })) as unknown as T[];
      }
      if (s.includes('SELECT DISTINCT user_id FROM cloud_docs')) {
        const [ids] = params as [string[]];
        return docs.filter((d) => ids.includes(d.id)).map((d) => ({ user_id: d.user_id })) as unknown as T[];
      }
      if (s.includes('FROM users WHERE id = ANY')) {
        const [ids] = params as [string[]];
        return users.filter((u) => ids.includes(u.id)) as unknown as T[];
      }
      if (s.includes('FROM cloud_doc_folders') && s.includes('WHERE user_id = ANY')) {
        const [ownerIds] = params as [string[]];
        return folders.filter((f) => ownerIds.includes(f.user_id)) as unknown as T[];
      }
      if (s.includes('FROM cloud_docs') && s.includes('WHERE user_id = ANY')) {
        const [ownerIds] = params as [string[]];
        return docs.filter((d) => ownerIds.includes(d.user_id)) as unknown as T[];
      }
      return [] as T[];
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM cloud_docs') && s.includes('WHERE id = $1')) {
        return (docs.find((d) => d.id === params[0]) ?? null) as unknown as T | null;
      }
      if (s.includes('FROM users WHERE id = $1')) {
        return (users.find((u) => u.id === params[0]) ?? null) as unknown as T | null;
      }
      if (s.includes('FROM cloud_doc_folders') && s.includes('WHERE user_id = $1 AND id = $2')) {
        return (folders.find((f) => f.user_id === params[0] && f.id === params[1]) ?? null) as unknown as T | null;
      }
      return null;
    },
    async execute(): Promise<{ changes: number }> {
      return { changes: 0 };
    },
  } as unknown as Database;

  return { db, shares };
}

const tempDirs: string[] = [];

beforeEach(() => {
  __setLoadedEnterpriseServerPluginForTests(null);
});

afterEach(() => {
  __setLoadedEnterpriseServerPluginForTests(null);
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CloudDoc enterprise extra-grant hooks & host deps', () => {
  it('preserves exact OSS behavior when no enterprise plugin is loaded', async () => {
    const { db } = createExtraGrantTestDb();
    const denied = await resolveCloudDocAccess(db, 'doc_extra', 'u-bob');
    expect(denied).toEqual({ allowed: false, reason: 'access_denied' });

    const shared = await listSharedCloudItemsForUser(db, 'u-bob', { allFolders: true });
    expect(shared.sharedFolders).toEqual([]);
    expect(shared.sharedDocs).toEqual([]);
  });

  it('merges resolveCloudDocExtraGrant & listCloudDocExtraGrants without ever granting canManageShare to non-owners', async () => {
    const { db, shares } = createExtraGrantTestDb();
    // Explicit viewer share on doc_explicit, while no explicit share exists on doc_extra
    shares.push({
      id: 'cs_1',
      target_kind: 'doc',
      target_id: 'doc_explicit',
      share_mode: 'user',
      target_team_id: null,
      target_user_id: 'u-bob',
      role: 'viewer',
      allow_download: false,
      created_by: 'u-owner',
      created_at: 1000,
      updated_at: 1000,
      revoked_at: null,
    });

    const plugin: EnterpriseServerPlugin = {
      enterprisePluginApiVersion: 1,
      minEeSchemaVersion: 1,
      resolveCloudDocExtraGrant: vi.fn(async (_db, { docId, userId }) => {
        if (userId !== 'u-bob') return null;
        if (docId === 'doc_extra') {
          return { role: 'editor', allowDownload: true, sharedTeamName: 'Project Alpha' };
        }
        if (docId === 'doc_explicit') {
          return { role: 'editor', allowDownload: true, sharedTeamName: 'Project Alpha' };
        }
        return null;
      }),
      listCloudDocExtraGrants: vi.fn(async (_db, userId) => {
        if (userId !== 'u-bob') return [];
        return [
          { docId: 'doc_extra', role: 'viewer', allowDownload: true, sharedTeamName: 'Project Alpha' },
          { docId: 'doc_extra', role: 'editor', allowDownload: true, sharedTeamName: 'Project Alpha' },
          { docId: 'doc_explicit', role: 'editor', allowDownload: true, sharedTeamName: 'Project Alpha' },
        ];
      }),
      registerRoutes: vi.fn(),
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const accExtra = await resolveCloudDocAccess(db, 'doc_extra', 'u-bob');
    expect(accExtra.allowed).toBe(true);
    if (accExtra.allowed) {
      expect(accExtra.isOwner).toBe(false);
      expect(accExtra.canManageShare).toBe(false);
      expect(accExtra.role).toBe('editor');
      expect(accExtra.allowDownload).toBe(true);
      expect(accExtra.sharedTeamName).toBe('Project Alpha');
    }

    const accMerged = await resolveCloudDocAccess(db, 'doc_explicit', 'u-bob');
    expect(accMerged.allowed).toBe(true);
    if (accMerged.allowed) {
      expect(accMerged.canManageShare).toBe(false);
      expect(accMerged.role).toBe('editor');
      expect(accMerged.allowDownload).toBe(true);
    }

    const shared = await listSharedCloudItemsForUser(db, 'u-bob', { allFolders: true });
    expect(shared.sharedDocs.map((d) => d.id).sort()).toEqual(['doc_explicit', 'doc_extra']);
    const listedExtra = shared.sharedDocs.find((d) => d.id === 'doc_extra')!;
    expect(listedExtra.role).toBe('editor');
    expect(listedExtra.sharedTeamName).toBe('Project Alpha');
  });

  it('exposes blobStorage, encryptSecret/decryptSecret, and notifyCloudDocAccessChanged on buildEnterpriseHostDeps', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-blob-'));
    tempDirs.push(dir);
    const deps = buildEnterpriseHostDeps({
      env: {
        IMCODES_BLOB_DIR: dir,
        BOT_ENCRYPTION_KEY: 'enterprise-host-deps-test-key-32b!',
      },
    });
    expect(deps.blobStorage.defaultBackend).toBe('local');
    const saved = await deps.blobStorage.write({ key: 'team_1/spec.txt', bytes: Buffer.from('payload') });
    expect(saved.backend).toBe('local');
    expect((await deps.blobStorage.read(saved)).toString('utf8')).toBe('payload');

    const sealed = deps.encryptSecret('webhook-secret', 'ctx-1');
    expect(deps.decryptSecret(sealed, 'ctx-1')).toBe('webhook-secret');
    expect(typeof deps.notifyCloudDocAccessChanged).toBe('function');
  });
});
