import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import {
  applyKnowledgeMountsToLegacySkillIndex,
  buildKnowledgeMountOverview,
  expandOrgUnitAncestorChain,
  filterLegacySkillCandidates,
  resolveScopedKnowledgeL0,
  searchScopedKnowledge,
} from '../src/cloud-docs/scoped-knowledge-resolver.js';
import { collectCommonCloudSkillDocsCandidates, packMatchedSkillCandidates } from '../src/db/cloud-docs.js';
import { knowledgeMountsRoutes } from '../src/routes/knowledge-mounts.js';
import { signJwt } from '../src/security/crypto.js';
import { Hono } from 'hono';
import { buildFolderOutlineReadOnly } from '../src/cloud-docs/wiki-index.js';
import {
  deleteKnowledgeMountById,
  migrateLegacyPinToScope,
  setKnowledgeScopeInheritUserMounts,
  upsertKnowledgeMount,
} from '../src/db/knowledge-mounts.js';
import {
  KNOWLEDGE_MOUNT_INLINE_DOC_LIMIT,
  KNOWLEDGE_MOUNT_MODES,
  KNOWLEDGE_MOUNT_SCOPE_TYPES,
  KNOWLEDGE_MOUNT_TARGET_TYPES,
} from '../../shared/knowledge-mounts.js';

type FakeFolder = {
  id: string;
  user_id: string;
  parent_id: string | null;
  name: string;
  ai_index_mode: 'auto' | 'pin' | 'exclude';
  created_at: number;
  updated_at: number;
};

type FakeDoc = {
  id: string;
  user_id: string;
  folder_id: string | null;
  name: string;
  ext: string;
  mime_type: string;
  size_bytes: number;
  content_sha256: string;
  storage_key: string;
  doc_version: number;
  ai_index_mode: 'auto' | 'pin' | 'exclude';
  ai_summary: string;
  ai_summary_source: string;
  ai_summary_content_sha256: string | null;
  vector_index_sha256: string | null;
  vector_index_status: string | null;
  vector_indexed_chunks: number;
  created_at: number;
  updated_at: number;
  last_opened_at: number | null;
};

type FakeChunk = {
  doc_id: string;
  chunk_index: number;
  heading_path: string;
  location_label: string;
  chunk_text: string;
  content_sha256: string;
};

type FakeMount = {
  id: string;
  user_id: string;
  scope_type: 'user' | 'org_unit' | 'project';
  scope_id: string;
  target_type: 'cloud_doc' | 'cloud_folder';
  target_id: string;
  mount_mode: 'active' | 'exclude';
  note: string;
  created_at: number;
  updated_at: number;
};

type FakePref = {
  user_id: string;
  scope_type: 'user' | 'org_unit' | 'project';
  scope_id: string;
  inherit_user_mounts: boolean;
  updated_at: number;
};

type FakeShare = {
  id: string;
  target_kind: 'doc' | 'folder';
  target_id: string;
  share_mode: 'user' | 'team';
  target_user_id: string | null;
  target_team_id: string | null;
  owner_user_id: string;
  role: 'viewer' | 'editor';
  allow_download: boolean;
};

function createInMemoryKnowledgeDb() {
  const users = new Map<string, { id: string; status: string; username: string; display_name: string }>([
    ['u_owner', { id: 'u_owner', status: 'active', username: 'owner', display_name: 'Owner' }],
    ['u_alice', { id: 'u_alice', status: 'active', username: 'alice', display_name: 'Alice' }],
    ['u_bob', { id: 'u_bob', status: 'active', username: 'bob', display_name: 'Bob' }],
  ]);
  const orgUnits = new Map<string, { id: string; user_id: string; parent_id: string | null }>([
    ['ou_root', { id: 'ou_root', user_id: 'u_owner', parent_id: null }],
    ['ou_infra', { id: 'ou_infra', user_id: 'u_owner', parent_id: 'ou_root' }],
    ['ou_foreign', { id: 'ou_foreign', user_id: 'u_bob', parent_id: null }],
  ]);
  const folders: FakeFolder[] = [];
  const docs: FakeDoc[] = [];
  const chunks: FakeChunk[] = [];
  const mounts: FakeMount[] = [];
  const prefs: FakePref[] = [];
  const shares: FakeShare[] = [];

  const handleQuery = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (s.includes('FROM org_units WHERE user_id = $1')) {
      return [...orgUnits.values()].filter((o) => o.user_id === params[0]) as T[];
    }
    if (s.includes('FROM knowledge_mounts WHERE user_id = $1 AND id = $2')) {
      return mounts.filter((m) => m.user_id === params[0] && m.id === params[1]) as T[];
    }
    if (s.includes('FROM knowledge_mounts WHERE user_id = $1')) {
      return mounts.filter((m) => m.user_id === params[0]) as T[];
    }
    if (s.startsWith('INSERT INTO knowledge_mounts')) {
      const hasLiteralActive = s.includes("'active'");
      const id = params[0] as string;
      const user_id = params[1] as string;
      const scope_type = params[2] as FakeMount['scope_type'];
      const scope_id = params[3] as string;
      const target_type = params[4] as FakeMount['target_type'];
      const target_id = params[5] as string;
      const mount_mode: FakeMount['mount_mode'] = hasLiteralActive ? 'active' : (params[6] as FakeMount['mount_mode']);
      const note = (hasLiteralActive ? params[6] : params[7]) as string;
      const created_at = (hasLiteralActive ? params[7] : params[8]) as number;
      const updated_at = (hasLiteralActive ? params[8] : params[9]) as number;
      const existing = mounts.find((m) => (
        m.user_id === user_id
        && m.scope_type === scope_type
        && m.scope_id === scope_id
        && m.target_type === target_type
        && m.target_id === target_id
      ));
      if (existing) {
        existing.mount_mode = mount_mode;
        if (note) existing.note = note;
        existing.updated_at = updated_at;
        return [existing] as T[];
      }
      const row: FakeMount = { id, user_id, scope_type, scope_id, target_type, target_id, mount_mode, note, created_at, updated_at };
      mounts.push(row);
      return [row] as T[];
    }
    if (s.startsWith('DELETE FROM knowledge_mounts')) {
      const [user_id, id] = params as [string, string];
      const idx = mounts.findIndex((m) => m.user_id === user_id && m.id === id);
      if (idx < 0) return [];
      const [removed] = mounts.splice(idx, 1);
      return [removed] as T[];
    }
    if (s.includes('FROM knowledge_scope_prefs WHERE user_id = $1')) {
      return prefs.filter((p) => p.user_id === params[0]) as T[];
    }
    if (s.startsWith('INSERT INTO knowledge_scope_prefs')) {
      const [user_id, scope_type, scope_id, inherit_user_mounts, updated_at] = params as [
        string, FakePref['scope_type'], string, boolean, number,
      ];
      const existing = prefs.find((p) => p.user_id === user_id && p.scope_type === scope_type && p.scope_id === scope_id);
      if (existing) {
        existing.inherit_user_mounts = inherit_user_mounts;
        existing.updated_at = updated_at;
        return [existing] as T[];
      }
      const row: FakePref = { user_id, scope_type, scope_id, inherit_user_mounts, updated_at };
      prefs.push(row);
      return [row] as T[];
    }
    if (s.includes("FROM cloud_docs WHERE user_id = $1 AND ai_index_mode = 'pin'")) {
      return docs.filter((d) => d.user_id === params[0] && d.ai_index_mode === 'pin') as T[];
    }
    if (s.includes("FROM cloud_doc_folders WHERE user_id = $1 AND ai_index_mode = 'pin'")) {
      return folders.filter((f) => f.user_id === params[0] && f.ai_index_mode === 'pin') as T[];
    }
    if (s.includes('SELECT id, user_id, name, ai_index_mode FROM cloud_docs WHERE id = $1')) {
      return docs.filter((d) => d.id === params[0]) as T[];
    }
    if (s.includes('SELECT id, user_id, name, ai_index_mode FROM cloud_doc_folders WHERE id = $1')) {
      return folders.filter((f) => f.id === params[0]) as T[];
    }
    if (s.startsWith("UPDATE cloud_docs SET ai_index_mode = 'auto'")) {
      const [updated_at, id, user_id] = params as [number, string, string];
      const doc = docs.find((d) => d.id === id && d.user_id === user_id);
      if (doc) {
        doc.ai_index_mode = 'auto';
        doc.updated_at = updated_at;
      }
      return [];
    }
    if (s.startsWith("UPDATE cloud_doc_folders SET ai_index_mode = 'auto'")) {
      const [updated_at, id, user_id] = params as [number, string, string];
      const folder = folders.find((f) => f.id === id && f.user_id === user_id);
      if (folder) {
        folder.ai_index_mode = 'auto';
        folder.updated_at = updated_at;
      }
      return [];
    }
    if (s.includes('FROM cloud_doc_folders WHERE id = ANY($1::text[])')) {
      const ids = new Set(params[0] as string[]);
      return folders.filter((f) => ids.has(f.id)) as T[];
    }
    if (s.includes('FROM cloud_doc_folders WHERE user_id = ANY($1::text[])')) {
      const ids = new Set(params[0] as string[]);
      return folders.filter((f) => ids.has(f.user_id)) as T[];
    }
    if (s.includes('FROM cloud_doc_folders WHERE user_id = $1')) {
      return folders.filter((f) => f.user_id === params[0]) as T[];
    }
    if (s.includes('FROM cloud_doc_folders WHERE id = $1')) {
      return folders.filter((f) => f.id === params[0]) as T[];
    }
    if (s.includes('FROM cloud_docs WHERE user_id = ANY($1::text[])')) {
      const ids = new Set(params[0] as string[]);
      return docs.filter((d) => ids.has(d.user_id)) as T[];
    }
    if (s.includes('FROM cloud_docs WHERE user_id = $1')) {
      return docs.filter((d) => d.user_id === params[0]) as T[];
    }
    if (s.includes('FROM cloud_docs WHERE id = ANY($1::text[])')) {
      const ids = new Set(params[0] as string[]);
      return docs.filter((d) => ids.has(d.id)) as T[];
    }
    if (s.includes('FROM cloud_docs WHERE id = $1')) {
      return docs.filter((d) => d.id === params[0]) as T[];
    }
    if (s.includes('FROM cloud_doc_shares')) {
      if (s.includes('target_user_id = $1')) {
        return shares.filter((sh) => sh.target_user_id === params[0]).map((sh) => ({ ...sh, revoked_at: null })) as T[];
      }
      if (s.includes('target_kind = $1 AND target_id = $2')) {
        return shares.filter((sh) => sh.target_kind === params[0] && sh.target_id === params[1]).map((sh) => ({ ...sh, revoked_at: null })) as T[];
      }
      return shares.filter((sh) => {
        if (s.includes("target_kind = 'folder'") && sh.target_kind === 'folder' && sh.target_id === params[0]) return true;
        if (s.includes("target_kind = 'doc'") && sh.target_kind === 'doc' && sh.target_id === params[0]) return true;
        return sh.target_kind === 'folder' || sh.target_kind === 'doc';
      }).map((sh) => ({ ...sh, revoked_at: null })) as T[];
    }
    if (s.includes('FROM users WHERE id = ANY($1::text[])')) {
      const ids = new Set(params[0] as string[]);
      return [...users.values()].filter((u) => ids.has(u.id)) as T[];
    }
    if (s.includes('FROM users WHERE id = $1')) {
      const u = users.get(params[0] as string);
      return u ? [u] as T[] : [];
    }
    if (s.includes('FROM cloud_doc_chunks c JOIN cloud_docs d ON d.id = c.doc_id')) {
      const docIds = new Set(params[0] as string[]);
      if (s.includes("c.heading_path <> ''")) {
        return chunks
          .filter((c) => {
            const d = docs.find((row) => row.id === c.doc_id);
            return docIds.has(c.doc_id) && d && c.content_sha256 === d.content_sha256 && c.heading_path !== '';
          })
          .map((c) => ({ doc_id: c.doc_id, heading_path: c.heading_path })) as T[];
      }
      // Lexical search simulation over ILIKE patterns.
      const patterns = params
        .slice(1)
        .filter((p): p is string => typeof p === 'string')
        .map((p) => p.replace(/^%|%$/g, '').toLowerCase());
      return chunks
        .filter((c) => {
          const d = docs.find((row) => row.id === c.doc_id);
          if (!docIds.has(c.doc_id) || !d || c.content_sha256 !== d.content_sha256) return false;
          const hay = `${c.heading_path}\n${c.chunk_text}`.toLowerCase();
          return patterns.some((pat) => hay.includes(pat));
        })
        .map((c) => ({
          doc_id: c.doc_id,
          chunk_index: c.chunk_index,
          heading_path: c.heading_path,
          location_label: c.location_label,
          chunk_text: c.chunk_text,
          lex_rank: 10,
        })) as T[];
    }
    if (s.includes('FROM team_members') || s.includes('FROM teams') || s.includes('FROM cloud_doc_share_grants') || s.includes('FROM controlled_node_group')) {
      return [];
    }
    return [];
  };

  const db = {
    query: vi.fn(handleQuery),
    queryOne: vi.fn(async <T>(sql: string, params?: unknown[]): Promise<T | null> => {
      const rows = await handleQuery<T>(sql, params);
      return rows[0] ?? null;
    }),
    execute: vi.fn(async (sql: string, params?: unknown[]) => {
      await handleQuery(sql, params);
      return { rowCount: 1 };
    }),
    transaction: vi.fn(async <T>(fn: (tx: Database) => Promise<T>) => fn(db)),
  } as unknown as Database;

  return { db, folders, docs, chunks, mounts, prefs, shares, orgUnits };
}

function makeDoc(overrides: Partial<FakeDoc> & Pick<FakeDoc, 'id' | 'user_id' | 'name'>): FakeDoc {
  return {
    folder_id: null,
    ext: '.md',
    mime_type: 'text/markdown',
    size_bytes: 256,
    content_sha256: `sha_${overrides.id}`,
    storage_key: `k/${overrides.id}`,
    doc_version: 1,
    ai_index_mode: 'auto',
    ai_summary: `Summary for ${overrides.name}`,
    ai_summary_source: 'auto',
    ai_summary_content_sha256: null,
    vector_index_sha256: `sha_${overrides.id}`,
    vector_index_status: 'indexed',
    vector_indexed_chunks: 2,
    created_at: 1_000,
    updated_at: 2_000,
    last_opened_at: null,
    ...overrides,
  };
}

describe('knowledge_mounts migration, ACL isolation, L0/L1/L2, and legacy pin migration', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('ships valid idempotent migration 192_knowledge_mounts.sql', () => {
    const sql = readFileSync(fileURLToPath(new URL('../src/db/migrations/192_knowledge_mounts.sql', import.meta.url)), 'utf8');
    expect(sql).toContain('-- imcodes:no-transaction');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS knowledge_mounts');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS knowledge_scope_prefs');
    expect(sql).toContain("CHECK (mount_mode IN ('active', 'exclude'))");
    expect(sql).toContain('UNIQUE (user_id, scope_type, scope_id, target_type, target_id)');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_knowledge_mounts_scope_lookup');
    expect(sql).toContain('NOT i.indisvalid');
  });

  it('enforces hierarchy, narrower exclude, nested subfolder recursion, and inheritUserMounts=false', async () => {
    const { db, folders, docs, chunks } = createInMemoryKnowledgeDb();
    folders.push(
      { id: 'f_yunke', user_id: 'u_owner', parent_id: null, name: '云科运维', ai_index_mode: 'pin', created_at: 1, updated_at: 2 },
      { id: 'f_parent', user_id: 'u_owner', parent_id: null, name: 'DeptRoot', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
      { id: 'f_child', user_id: 'u_owner', parent_id: 'f_parent', name: 'SecretChild', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
    );
    docs.push(
      makeDoc({ id: 'd_yunke', user_id: 'u_owner', folder_id: 'f_yunke', name: 'IDC_10_0_0_1.md', ai_summary: 'Global ops handbook' }),
      makeDoc({ id: 'd_root', user_id: 'u_owner', folder_id: 'f_parent', name: 'Standards.md' }),
      makeDoc({ id: 'd_child', user_id: 'u_owner', folder_id: 'f_child', name: 'LegacyRunbook.md' }),
      makeDoc({ id: 'd_unmounted', user_id: 'u_owner', folder_id: null, name: 'Unmounted.md' }),
    );
    chunks.push(
      { doc_id: 'd_yunke', chunk_index: 0, heading_path: 'Core IP', location_label: 'L1', chunk_text: 'Gateway 10.20.30.40:8443', content_sha256: 'sha_d_yunke' },
      { doc_id: 'd_root', chunk_index: 0, heading_path: 'Policy', location_label: 'L1', chunk_text: 'Release tag v2027.01.02', content_sha256: 'sha_d_root' },
      { doc_id: 'd_unmounted', chunk_index: 0, heading_path: 'Other', location_label: 'L1', chunk_text: '10.20.30.40:8443 unmounted', content_sha256: 'sha_d_unmounted' },
    );

    // Mount parent folder at org_unit, exclude child subfolder at project.
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT,
      scopeId: 'ou_infra',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
      targetId: 'f_parent',
      mountMode: KNOWLEDGE_MOUNT_MODES.ACTIVE,
    });
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT,
      scopeId: 'repo/coder',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
      targetId: 'f_child',
      mountMode: KNOWLEDGE_MOUNT_MODES.EXCLUDE,
    });

    // With inheritUserMounts=true (default), legacy global pin 云科运维 IS included.
    const withGlobal = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      orgUnitAncestorIds: ['ou_infra', 'ou_foreign'], // foreign must be ignored
      projectKey: 'repo/coder',
    });
    expect(withGlobal.effectiveDocIds).toEqual(['d_root', 'd_yunke']);
    expect(withGlobal.renderedBlock).not.toContain('LegacyRunbook.md');

    // Disable inheritUserMounts on the coding project -> global 云科运维 disappears from L0 AND L2 search.
    await setKnowledgeScopeInheritUserMounts(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT,
      scopeId: 'repo/coder',
      inheritUserMounts: false,
    });
    const withoutGlobal = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      orgUnitAncestorIds: ['ou_infra'],
      projectKey: 'repo/coder',
    });
    expect(withoutGlobal.inheritUserMounts).toBe(false);
    expect(withoutGlobal.effectiveDocIds).toEqual(['d_root']);
    expect(withoutGlobal.renderedBlock).not.toContain('IDC_10_0_0_1.md');

    const ipSearchOff = await searchScopedKnowledge(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      orgUnitAncestorIds: ['ou_infra'],
      projectKey: 'repo/coder',
      query: '10.20.30.40:8443',
      mode: 'lexical',
    });
    expect(ipSearchOff.hits).toHaveLength(0);

    // Exact version match inside mounted doc succeeds and excludes unmounted docs.
    const versionSearch = await searchScopedKnowledge(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      orgUnitAncestorIds: ['ou_infra'],
      projectKey: 'repo/coder',
      query: 'v2027.01.02',
      mode: 'lexical',
    });
    expect(versionSearch.hits).toHaveLength(1);
    expect(versionSearch.hits[0]!.docId).toBe('d_root');
    expect(versionSearch.hits[0]!.citation).toBe('[CloudDoc: Standards.md | id=d_root]');
  });

  it('auto-folds folders with >15 accessible docs into a 1-line L0 [KnowledgeBase: ...] entry', async () => {
    const { db, folders, docs } = createInMemoryKnowledgeDb();
    folders.push({ id: 'f_big', user_id: 'u_owner', parent_id: null, name: 'BigKB', ai_index_mode: 'auto', created_at: 1, updated_at: 2 });
    for (let i = 0; i < 55; i += 1) {
      docs.push(makeDoc({ id: `d_${i}`, user_id: 'u_owner', folder_id: 'f_big', name: `Handbook_${i}.md`, updated_at: 100 + i }));
    }
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: 'project',
      scopeId: 'repo/big',
      targetType: 'cloud_folder',
      targetId: 'f_big',
      mountMode: 'active',
    });
    const res = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      projectKey: 'repo/big',
    });
    expect(KNOWLEDGE_MOUNT_INLINE_DOC_LIMIT).toBe(15);
    expect(res.effectiveDocCount).toBe(55);
    expect(res.foldedFolderCount).toBe(1);
    expect(res.entries).toHaveLength(1);
    expect(res.renderedBlock).toContain('[KnowledgeBase: BigKB | folder=f_big | 55 docs | sample:');
    expect(res.renderedBlock).not.toContain('Handbook_0.md');
  });

  it('enforces strict ACL & shared-session intersection (zero leaks, fail_closed, zero user mounts)', async () => {
    const { db, folders, docs, chunks, shares } = createInMemoryKnowledgeDb();
    folders.push({ id: 'f_shared', user_id: 'u_owner', parent_id: null, name: 'SharedKB', ai_index_mode: 'auto', created_at: 1, updated_at: 2 });
    docs.push(
      makeDoc({ id: 'd_public', user_id: 'u_owner', folder_id: 'f_shared', name: 'PublicGuide.md', ai_summary: 'Shared guide' }),
      makeDoc({ id: 'd_secret', user_id: 'u_owner', folder_id: 'f_shared', name: 'TopSecretPayroll.md', ai_summary: 'Confidential salary table' }),
      makeDoc({ id: 'd_personal', user_id: 'u_owner', folder_id: null, name: 'PersonalDiary.md', ai_index_mode: 'pin', ai_summary: 'Private notes' }),
    );
    chunks.push(
      { doc_id: 'd_public', chunk_index: 0, heading_path: 'Intro', location_label: 'L1', chunk_text: 'shared token ALPHA', content_sha256: 'sha_d_public' },
      { doc_id: 'd_secret', chunk_index: 0, heading_path: 'Salaries', location_label: 'L1', chunk_text: 'secret token ALPHA', content_sha256: 'sha_d_secret' },
    );
    // Share folder with alice, wait — share ONLY d_public with alice (NOT d_secret!) so we prove doc-level ACL!
    shares.push({
      id: 'sh_1',
      target_kind: 'doc',
      target_id: 'd_public',
      share_mode: 'user',
      target_user_id: 'u_alice',
      target_team_id: null,
      owner_user_id: 'u_owner',
      role: 'viewer',
      allow_download: false,
    });
    // Also mount f_shared at org_unit and d_personal at user scope.
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: 'org_unit',
      scopeId: 'ou_infra',
      targetType: 'cloud_folder',
      targetId: 'f_shared',
    });
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: 'user',
      scopeId: '',
      targetType: 'cloud_doc',
      targetId: 'd_personal',
    });

    // Multi-user shared session (u_owner + u_alice): NEVER leaks d_secret OR d_personal!
    const sharedL0 = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      orgUnitAncestorIds: ['ou_infra'],
      sharedAudience: {
        ownerUserId: 'u_owner',
        actingUserId: 'u_owner',
        collaboratorUserIds: ['u_alice'],
      },
    });
    expect(sharedL0.visibility).toBe('shared_common');
    expect(sharedL0.effectiveDocIds).not.toContain('d_secret');
    expect(sharedL0.effectiveDocIds).not.toContain('d_personal');
    expect(sharedL0.renderedBlock).not.toContain('TopSecretPayroll.md');
    expect(sharedL0.renderedBlock).not.toContain('PersonalDiary.md');

    // Missing ownerUserId in shared session -> fail_closed.
    const failClosed = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_alice',
      orgUnitAncestorIds: ['ou_infra'],
      sharedAudience: {
        ownerUserId: '',
        actingUserId: 'u_alice',
        collaboratorUserIds: ['u_owner'],
      },
    });
    expect(failClosed.audienceDigest).toBe('fail_closed');
    expect(failClosed.effectiveDocIds).toEqual([]);
    expect(failClosed.renderedBlock).toBe('');

    // Read-only L1 outline when f_shared is NOT shared with u_alice MUST return 403 (never leak folder name).
    const unsharedFolderOutline = await buildFolderOutlineReadOnly(db, {
      userId: 'u_owner',
      folderId: 'f_shared',
      sharedAudience: {
        ownerUserId: 'u_owner',
        actingUserId: 'u_owner',
        collaboratorUserIds: ['u_alice'],
      },
    });
    expect(unsharedFolderOutline.ok).toBe(false);
    if (!unsharedFolderOutline.ok) {
      expect(unsharedFolderOutline.status).toBe(403);
      expect(JSON.stringify(unsharedFolderOutline)).not.toContain('SharedOps');
    }

    // Shared overview for owner MUST exclude user-layer mount even when target doc is mutually readable.
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: 'user',
      scopeId: '',
      targetType: 'cloud_doc',
      targetId: 'd_public',
      note: 'PRIVATE_NOTE_MUST_NOT_LEAK',
    });
    const sharedOverview = await buildKnowledgeMountOverview(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      scopeType: 'user',
      scopeId: '',
      projectKey: 'repo/shared',
      sharedMode: true,
      sharedAudience: {
        ownerUserId: 'u_owner',
        actingUserId: 'u_owner',
        collaboratorUserIds: ['u_alice'],
      },
    });
    expect(sharedOverview.ownMounts).toEqual([]);
    expect(sharedOverview.inheritedMounts.some((m) => m.scopeType === 'user')).toBe(false);
    expect(JSON.stringify(sharedOverview)).not.toContain('PRIVATE_NOTE_MUST_NOT_LEAK');

    // Explicit sharedMode=true with incomplete audience (only owner) fails closed.
    const incompleteShared = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedMode: true,
      sharedAudience: {
        ownerUserId: 'u_owner',
        actingUserId: 'u_owner',
        collaboratorUserIds: [],
      },
    });
    expect(incompleteShared.audienceDigest).toBe('fail_closed');
    expect(incompleteShared.effectiveDocIds).toEqual([]);

    // When f_shared IS shared with u_alice AND a doc inside is owned/restricted away,
    // outline still exposes ONLY mutually visible docs and respects allowedDocIds scope intersection.
    shares.push({
      id: 'sh_folder',
      target_kind: 'folder',
      target_id: 'f_shared',
      share_mode: 'user',
      target_user_id: 'u_alice',
      target_team_id: null,
      owner_user_id: 'u_owner',
      role: 'viewer',
      allow_download: false,
    });
    docs.push(makeDoc({ id: 'd_bob_private', user_id: 'u_bob', folder_id: 'f_shared', name: 'BobOnly.md', ai_summary: 'Hidden from owner' }));
    const outline = await buildFolderOutlineReadOnly(db, {
      userId: 'u_owner',
      folderId: 'f_shared',
      sharedAudience: {
        ownerUserId: 'u_owner',
        actingUserId: 'u_owner',
        collaboratorUserIds: ['u_alice'],
      },
    });
    expect(outline.ok).toBe(true);
    if (outline.ok) {
      expect(outline.docs.map((d) => d.docId)).not.toContain('d_bob_private');
      expect(outline.markdown).not.toContain('BobOnly.md');
    }

    // Excluded subtree filtered via allowedDocIds BEFORE counting and rendering.
    const scopedOutline = await buildFolderOutlineReadOnly(db, {
      userId: 'u_owner',
      folderId: 'f_shared',
      allowedDocIds: new Set(['d_other_allowed']),
      sharedAudience: {
        ownerUserId: 'u_owner',
        actingUserId: 'u_owner',
        collaboratorUserIds: ['u_alice'],
      },
    });
    expect(scopedOutline.ok).toBe(true);
    if (scopedOutline.ok) {
      expect(scopedOutline.docCount).toBe(0);
      expect(scopedOutline.markdown).not.toContain('d_public');
    }
  });

  it('expands leaf org unit ancestors, slices overview strictly per layer, and filters legacy skill-index', async () => {
    const { db, orgUnits, folders, docs } = createInMemoryKnowledgeDb();
    orgUnits.set('ou_root', { id: 'ou_root', user_id: 'u_owner', parent_id: null });
    orgUnits.set('ou_child', { id: 'ou_child', user_id: 'u_owner', parent_id: 'ou_root' });
    folders.push(
      { id: 'f_ops', user_id: 'u_owner', parent_id: null, name: 'Ops', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
    );
    docs.push(
      makeDoc({ id: 'd_pin_excl', user_id: 'u_owner', folder_id: null, name: 'GlobalPin.md', ai_index_mode: 'pin' }),
      makeDoc({ id: 'd_migrated', user_id: 'u_owner', folder_id: 'f_ops', name: 'MigratedAuto.md', ai_index_mode: 'auto' }),
      makeDoc({ id: 'd_other_auto', user_id: 'u_owner', folder_id: null, name: 'UntouchedAuto.md', ai_index_mode: 'auto' }),
    );
    await setKnowledgeScopeInheritUserMounts(db, { userId: 'u_owner', scopeType: 'org_unit', scopeId: 'ou_child', inheritUserMounts: true });
    await setKnowledgeScopeInheritUserMounts(db, { userId: 'u_owner', scopeType: 'project', scopeId: 'repo/coding', inheritUserMounts: false });
    await upsertKnowledgeMount(db, { userId: 'u_owner', scopeType: 'org_unit', scopeId: 'ou_root', targetType: 'cloud_doc', targetId: 'd_pin_excl', mountMode: 'exclude' });
    await upsertKnowledgeMount(db, { userId: 'u_owner', scopeType: 'org_unit', scopeId: 'ou_ops_other', targetType: 'cloud_doc', targetId: 'd_migrated', mountMode: 'active' });

    const expanded = await expandOrgUnitAncestorChain(db, 'u_owner', ['ou_child']);
    expect(expanded).toEqual(['ou_root', 'ou_child']);

    const deptOverview = await buildKnowledgeMountOverview(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      scopeType: 'org_unit',
      scopeId: 'ou_child',
      projectKey: 'repo/coding',
    });
    expect(deptOverview.inheritUserMounts).toBe(true);
    expect(deptOverview.inheritedMounts.some((m) => m.targetId === 'd_pin_excl' && m.effectiveMode === 'exclude')).toBe(true);

    const userOverview = await buildKnowledgeMountOverview(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      scopeType: 'user',
      scopeId: '',
      orgUnitAncestorIds: ['ou_child'],
      projectKey: 'repo/coding',
    });
    expect(userOverview.inheritUserMounts).toBe(true);

    const filteredLegacy = await applyKnowledgeMountsToLegacySkillIndex(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      orgUnitAncestorIds: ['ou_child'],
      projectKey: 'repo/other',
      docs: [
        { id: 'd_pin_excl', folderId: null },
        { id: 'd_migrated', folderId: 'f_ops' },
        { id: 'd_other_auto', folderId: null },
      ],
      foldedFolders: [],
    });
    expect(filteredLegacy.docs.map((d) => d.id)).toEqual(['d_other_auto']);

    const optedOutLegacy = await applyKnowledgeMountsToLegacySkillIndex(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      projectKey: 'repo/coding',
      docs: [{ id: 'd_other_auto', folderId: null }],
      foldedFolders: [],
    });
    expect(optedOutLegacy.optedOut).toBe(true);
    expect(optedOutLegacy.docs).toEqual([]);
  });

  it('migrates legacy global pin atomically and silently skips deleted targets', async () => {
    const { db, folders, docs } = createInMemoryKnowledgeDb();
    folders.push({ id: 'f_legacy', user_id: 'u_owner', parent_id: null, name: 'LegacyOps', ai_index_mode: 'pin', created_at: 1, updated_at: 2 });
    docs.push(makeDoc({ id: 'd_in_legacy', user_id: 'u_owner', folder_id: 'f_legacy', name: 'Ops.md' }));

    const migrated = await migrateLegacyPinToScope(db, {
      userId: 'u_owner',
      targetType: 'cloud_folder',
      targetId: 'f_legacy',
      targetScopeType: 'org_unit',
      targetScopeId: 'ou_infra',
    });
    expect(migrated.clearedLegacyPin).toBe(true);
    expect(folders[0]!.ai_index_mode).toBe('auto');

    // Add a dangling mount pointing at a deleted doc -> silently skipped without error.
    const deletedMount = await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: 'org_unit',
      scopeId: 'ou_infra',
      targetType: 'cloud_doc',
      targetId: 'cdoc_deleted_999',
    });
    const overview = await buildKnowledgeMountOverview(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      scopeType: 'org_unit',
      scopeId: 'ou_infra',
      orgUnitAncestorIds: ['ou_infra'],
    });
    expect(overview.effectiveL0.effectiveDocIds).toEqual(['d_in_legacy']);
    expect(overview.legacyPins).toHaveLength(0);
    const missingRow = overview.ownMounts.find((m) => m.targetId === 'cdoc_deleted_999');
    expect(missingRow?.missing).toBe(true);

    const removed = await deleteKnowledgeMountById(db, 'u_owner', deletedMount.id);
    expect(removed?.id).toBe(deletedMount.id);
  });

  it('keeps legacy skill-index consistent with L0 for project folder exclude, shared personal pin, and 55-doc folder re-folding', async () => {
    const { db, folders, docs, shares } = createInMemoryKnowledgeDb();
    folders.push(
      { id: 'f_proj_excl', user_id: 'u_owner', parent_id: null, name: 'ExcludedFolder', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
      { id: 'f_big_auto', user_id: 'u_owner', parent_id: null, name: 'BigAutoFolder', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
    );
    // 1. Global active doc inside a folder excluded by project -> L0 empty AND legacy empty.
    docs.push(makeDoc({ id: 'd_global_in_excl', user_id: 'u_owner', folder_id: 'f_proj_excl', name: 'GlobalInExcl.md', ai_index_mode: 'auto' }));
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.USER,
      scopeId: '',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC,
      targetId: 'd_global_in_excl',
      mountMode: KNOWLEDGE_MOUNT_MODES.ACTIVE,
    });
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT,
      scopeId: 'repo/p1',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
      targetId: 'f_proj_excl',
      mountMode: KNOWLEDGE_MOUNT_MODES.EXCLUDE,
    });

    // 2. Ordinary doc pinned personally, shared with Bob -> shared L0 empty AND shared legacy empty.
    docs.push(makeDoc({ id: 'd_personal_pin', user_id: 'u_owner', folder_id: null, name: 'PersonalPin.md', ai_index_mode: 'pin' }));
    shares.push({
      id: 'sh_pin',
      owner_user_id: 'u_owner',
      target_kind: 'doc',
      target_id: 'd_personal_pin',
      grantee_type: 'user',
      grantee_id: 'u_bob',
      permission: 'read',
      revoked_at: null,
    });

    // 3. 55 auto-matched docs in mounted folder -> L0 has 1 folded row, legacy has 0 duplicate folded rows.
    for (let i = 0; i < 55; i += 1) {
      docs.push(makeDoc({
        id: `d_auto_${i}`,
        user_id: 'u_owner',
        folder_id: 'f_big_auto',
        name: `AutoDoc_${i}.md`,
        ai_index_mode: 'auto',
      }));
    }
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT,
      scopeId: 'repo/p1',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
      targetId: 'f_big_auto',
      mountMode: KNOWLEDGE_MOUNT_MODES.ACTIVE,
    });

    // Unconfigured control doc survives.
    docs.push(makeDoc({ id: 'd_plain_auto', user_id: 'u_owner', folder_id: null, name: 'PlainAuto.md', ai_index_mode: 'auto' }));

    const l0Private = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      projectKey: 'repo/p1',
    });
    expect(l0Private.effectiveDocIds).not.toContain('d_global_in_excl');
    expect(l0Private.foldedFolderCount).toBe(1);

    const rawCandidates = docs.map((d) => ({
      id: d.id,
      name: d.name,
      folderId: d.folder_id,
      folderPath: d.folder_id ? 'Folder' : null,
      folderName: d.folder_id ? 'Folder' : null,
      summary: d.ai_summary ?? '',
      aiIndexMode: d.ai_index_mode as 'auto' | 'pin' | 'exclude',
      shared: false,
      ownerName: null,
      updatedAt: d.updated_at,
    }));

    const filteredPrivate = await filterLegacySkillCandidates(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      projectKey: 'repo/p1',
      candidates: rawCandidates,
    });
    const packedPrivate = packMatchedSkillCandidates(filteredPrivate.candidates);
    expect(packedPrivate.docs.map((d) => d.id)).toEqual(['d_plain_auto']);
    expect(packedPrivate.foldedFolders).toEqual([]);

    const sharedAudience = { ownerUserId: 'u_owner', actingUserId: 'u_owner', collaboratorUserIds: ['u_bob'] };
    const l0Shared = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedAudience,
      sharedMode: true,
      projectKey: 'repo/other',
    });
    expect(l0Shared.effectiveDocIds).not.toContain('d_personal_pin');

    const filteredShared = await filterLegacySkillCandidates(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedAudience,
      sharedMode: true,
      projectKey: 'repo/other',
      candidates: rawCandidates.filter((c) => c.id === 'd_personal_pin' || c.id === 'd_plain_auto'),
    });
    expect(filteredShared.candidates.map((c) => c.id)).toEqual(['d_plain_auto']);

    // Fail closed when shared audience is incomplete.
    const failClosed = await filterLegacySkillCandidates(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedMode: true,
      candidates: rawCandidates,
    });
    expect(failClosed.failClosed).toBe(true);
    expect(failClosed.candidates).toEqual([]);
  });

  it('applies global single-doc exclusion on GET /folder-outline even with no orgUnitIds or projectKey', async () => {
    const { db, folders, docs } = createInMemoryKnowledgeDb();
    folders.push({ id: 'f_glob', user_id: 'u_owner', parent_id: null, name: 'GlobalDocs', ai_index_mode: 'auto', created_at: 1, updated_at: 2 });
    docs.push(
      makeDoc({ id: 'd_keep', user_id: 'u_owner', folder_id: 'f_glob', name: 'Keep.md' }),
      makeDoc({ id: 'd_excl', user_id: 'u_owner', folder_id: 'f_glob', name: 'Secret.md' }),
    );
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.USER,
      scopeId: '',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
      targetId: 'f_glob',
      mountMode: KNOWLEDGE_MOUNT_MODES.ACTIVE,
    });
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.USER,
      scopeId: '',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC,
      targetId: 'd_excl',
      mountMode: KNOWLEDGE_MOUNT_MODES.EXCLUDE,
    });

    const jwtKey = 'test-signing-key-32-chars-minimum!!';
    const token = signJwt({ sub: 'u_owner', role: 'user', exp: Math.floor(Date.now() / 1000) + 3600 }, jwtKey);
    const app = new Hono<{ Bindings: { DB: Database; JWT_SIGNING_KEY: string } }>();
    app.route('/api/knowledge-mounts', knowledgeMountsRoutes as never);
    const res = await app.request(
      'http://localhost/api/knowledge-mounts/folder-outline/f_glob',
      { headers: { Authorization: `Bearer ${token}` } },
      { DB: db, JWT_SIGNING_KEY: jwtKey },
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { docCount: number; docs: Array<{ docId: string }> };
    expect(body.docCount).toBe(1);
    expect(body.docs.map((d) => d.docId)).toEqual(['d_keep']);
  });

  it('drops shared child docs of personally pinned folders and preserves hidden-path folder scoping for both L0 and legacy index', async () => {
    const { db, folders, docs, shares } = createInMemoryKnowledgeDb();
    // Owner has Projects/Runbooks (pinned), Bob sees Runbooks directly via folder share (different ancestor path!).
    folders.push(
      { id: 'f_proj', user_id: 'u_owner', parent_id: null, name: 'Projects', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
      { id: 'f_runbooks', user_id: 'u_owner', parent_id: 'f_proj', name: 'Runbooks', ai_index_mode: 'pin', created_at: 1, updated_at: 2 },
      { id: 'f_auto_root', user_id: 'u_owner', parent_id: null, name: 'SecretParent', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
      { id: 'f_auto_skill', user_id: 'u_owner', parent_id: 'f_auto_root', name: 'Skills', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
      { id: 'f_auto_ctrl', user_id: 'u_owner', parent_id: null, name: 'スキル', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
    );
    docs.push(
      makeDoc({ id: 'd_pinned_child', user_id: 'u_owner', folder_id: 'f_runbooks', name: 'incident.md', ai_index_mode: 'auto' }),
      makeDoc({ id: 'd_nested_auto', user_id: 'u_owner', folder_id: 'f_auto_skill', name: 'SKILL.md', ai_index_mode: 'auto' }),
      makeDoc({ id: 'd_ctrl_auto', user_id: 'u_owner', folder_id: 'f_auto_ctrl', name: 'guide.md', ai_index_mode: 'auto' }),
    );
    shares.push(
      { id: 'sh_rb', owner_user_id: 'u_owner', target_kind: 'folder', target_id: 'f_runbooks', share_mode: 'user', target_user_id: 'u_bob', target_team_id: null, role: 'viewer', revoked_at: null },
      { id: 'sh_sk', owner_user_id: 'u_owner', target_kind: 'folder', target_id: 'f_auto_skill', share_mode: 'user', target_user_id: 'u_bob', target_team_id: null, role: 'viewer', revoked_at: null },
      { id: 'sh_ct', owner_user_id: 'u_owner', target_kind: 'folder', target_id: 'f_auto_ctrl', share_mode: 'user', target_user_id: 'u_bob', target_team_id: null, role: 'viewer', revoked_at: null },
    );
    const sharedAudience = { ownerUserId: 'u_owner', actingUserId: 'u_owner', collaboratorUserIds: ['u_bob'] };

    // 1. Confirm raw commonBase genuinely contains ALL 3 docs (including pinned-folder child + nested auto with hidden path).
    const commonBase = await collectCommonCloudSkillDocsCandidates(db, sharedAudience);
    expect(commonBase.candidates.map((c) => c.id)).toContain('d_pinned_child');
    expect(commonBase.candidates.map((c) => c.id)).toContain('d_nested_auto');
    expect(commonBase.candidates.map((c) => c.id)).toContain('d_ctrl_auto');
    // Pinned folder child doc (`d_pinned_child`) is auto itself but comes from owner's pinned ancestor -> omitted from shared L0 & shared legacy.
    const l0Empty = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedAudience,
      sharedMode: true,
      projectKey: 'repo/unmounted',
    });
    expect(l0Empty.effectiveDocIds).not.toContain('d_pinned_child');
    const filteredBase = await filterLegacySkillCandidates(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedAudience,
      sharedMode: true,
      projectKey: 'repo/unmounted',
      candidates: commonBase.candidates,
    });
    expect(filteredBase.candidates.map((c) => c.id)).not.toContain('d_pinned_child');
    expect(filteredBase.candidates.map((c) => c.id)).toContain('d_ctrl_auto');
    // Internal metadata must never leak into packed response.
    const packed = packMatchedSkillCandidates(filteredBase.candidates);
    expect(packed.docs.every((d) => !('internalFolderId' in d) && !('includedByPinnedFolder' in d))).toBe(true);

    // 2. Mount nested shared folder `f_auto_skill` in `repo/other` (where Alice & Bob have different ancestor paths):
    //    - In `repo/p1`, legacy must omit `d_nested_auto` (other-scope containment).
    //    - In `repo/other`, L0 MUST include `d_nested_auto` without leaking `SecretParent`!
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT,
      scopeId: 'repo/other',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
      targetId: 'f_auto_skill',
      mountMode: KNOWLEDGE_MOUNT_MODES.ACTIVE,
    });
    const l0Other = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedAudience,
      sharedMode: true,
      projectKey: 'repo/other',
    });
    expect(l0Other.effectiveDocIds).toContain('d_nested_auto');
    expect(l0Other.renderedBlock).not.toContain('SecretParent');

    const filteredP1 = await filterLegacySkillCandidates(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedAudience,
      sharedMode: true,
      projectKey: 'repo/p1',
      candidates: commonBase.candidates,
    });
    expect(filteredP1.candidates.map((c) => c.id)).not.toContain('d_nested_auto');
    expect(filteredP1.candidates.map((c) => c.id)).toContain('d_ctrl_auto');

    // 3. Project excludes `f_auto_skill` in `repo/excl` -> legacy must omit `d_nested_auto` even when display path is hidden.
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT,
      scopeId: 'repo/excl',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
      targetId: 'f_auto_skill',
      mountMode: KNOWLEDGE_MOUNT_MODES.EXCLUDE,
    });
    const filteredExcl = await filterLegacySkillCandidates(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedAudience,
      sharedMode: true,
      projectKey: 'repo/excl',
      candidates: commonBase.candidates,
    });
    expect(filteredExcl.candidates.map((c) => c.id)).not.toContain('d_nested_auto');
  });

  it('opens L1 folder outline with all 16 docs (and hides private ancestor names) for a folded shared nested folder', async () => {
    const { db, folders, docs, shares } = createInMemoryKnowledgeDb();
    folders.push(
      { id: 'f_priv_parent', user_id: 'u_owner', parent_id: null, name: 'PrivateAncestorNeverLeak', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
      { id: 'f_shared_nested', user_id: 'u_owner', parent_id: 'f_priv_parent', name: 'SharedNested16', ai_index_mode: 'auto', created_at: 1, updated_at: 2 },
    );
    for (let i = 0; i < 16; i += 1) {
      docs.push(makeDoc({
        id: `d_n16_${i}`,
        user_id: 'u_owner',
        folder_id: 'f_shared_nested',
        name: `Doc_${i}.md`,
        ai_index_mode: 'auto',
      }));
    }
    shares.push({
      id: 'sh_nested16',
      owner_user_id: 'u_owner',
      target_kind: 'folder',
      target_id: 'f_shared_nested',
      share_mode: 'user',
      target_user_id: 'u_bob',
      target_team_id: null,
      role: 'viewer',
      revoked_at: null,
    });
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT,
      scopeId: 'repo/n16',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
      targetId: 'f_shared_nested',
      mountMode: KNOWLEDGE_MOUNT_MODES.ACTIVE,
    });
    await upsertKnowledgeMount(db, {
      userId: 'u_owner',
      scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT,
      scopeId: 'repo/n16',
      targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC,
      targetId: 'd_n16_0',
      mountMode: KNOWLEDGE_MOUNT_MODES.EXCLUDE,
    });

    const sharedAudience = { ownerUserId: 'u_owner', actingUserId: 'u_owner', collaboratorUserIds: ['u_bob'] };
    const l0 = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedAudience,
      sharedMode: true,
      projectKey: 'repo/n16',
    });
    expect(l0.effectiveDocIds).toHaveLength(15);
    expect(l0.effectiveDocIds).not.toContain('d_n16_0');

    // Add 17th doc so it folds (>15) and verify L0 folded count === 1 and L1 outline === 16 (excluding d_n16_0!).
    docs.push(makeDoc({ id: 'd_n16_16', user_id: 'u_owner', folder_id: 'f_shared_nested', name: 'Doc_16.md', ai_index_mode: 'auto' }));
    const l0Folded = await resolveScopedKnowledgeL0(db, {
      ownerUserId: 'u_owner',
      actorUserId: 'u_owner',
      sharedAudience,
      sharedMode: true,
      projectKey: 'repo/n16',
    });
    expect(l0Folded.foldedFolderCount).toBe(1);
    expect(l0Folded.effectiveDocIds).toHaveLength(16);

    const outline = await buildFolderOutlineReadOnly(db, {
      userId: 'u_owner',
      folderId: 'f_shared_nested',
      sharedAudience,
      sharedMode: true,
      allowedDocIds: new Set(l0Folded.effectiveDocIds),
    });
    expect(outline.ok).toBe(true);
    if (outline.ok) {
      expect(outline.docCount).toBe(16);
      expect(outline.docs.map((d) => d.docId)).not.toContain('d_n16_0');
      expect(outline.markdown).not.toContain('PrivateAncestorNeverLeak');
    }
  });
});
