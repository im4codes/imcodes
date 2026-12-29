import { describe, expect, it, vi } from 'vitest';
import type { DeliverableRecord } from '../../shared/deliverables.js';
import type { Database } from '../src/db/client.js';
import { enrichDeliverablesMainSession } from '../src/db/deliverable-main-session.js';

function makeRecord(overrides: Partial<DeliverableRecord> = {}): DeliverableRecord {
  return {
    id: overrides.id ?? 'del-1',
    serverId: 'srv-1',
    serverName: 'DevBox',
    sessionName: 'deck_proj_brain',
    projectName: 'proj',
    projectDir: '/code/proj',
    sourceEventId: null,
    sourceEventTs: null,
    title: 'Output',
    summary: '',
    tags: [],
    dedupKey: null,
    source: 'mcp',
    pinned: false,
    pinnedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
    items: [],
    ...overrides,
  };
}

interface SubRow {
  id: string;
  server_id: string;
  parent_session: string | null;
}

interface SessRow {
  server_id: string;
  name: string;
  project_name: string | null;
  project_dir: string | null;
  label: string | null;
  role: string | null;
  state: string | null;
  updated_at: number;
}

interface FakeAuthConfig {
  owners?: Record<string, string>; // serverId -> owner userId
  serverShares?: Array<{ server_id: string; target_user_id: string; role: 'viewer' | 'participant' }>;
  sessionShares?: Array<{ server_id: string; session_name: string; target_user_id: string; role: 'viewer' | 'participant' }>;
}

function makeFakeDb(subSessions: SubRow[], sessions: SessRow[], auth: FakeAuthConfig = {}) {
  const owners = auth.owners ?? { 'srv-1': 'owner-1', 'srv-2': 'owner-2' };
  const serverShares = auth.serverShares ?? [];
  const sessionShares = auth.sessionShares ?? [];

  const queryOne = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM servers WHERE id = $1')) {
      const serverId = params[0] as string;
      const ownerId = owners[serverId];
      if (!ownerId) return null;
      return { user_id: ownerId, owner_status: 'active', actor_status: 'active' };
    }
    return null;
  });

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM sub_sessions')) {
      const serverIds = new Set(params[0] as string[]);
      const ids = new Set(params[1] as string[]);
      return subSessions.filter((r) => serverIds.has(r.server_id) && ids.has(r.id));
    }
    if (sql.includes('FROM sessions') && /\bname = ANY\b/.test(sql)) {
      const serverIds = new Set(params[0] as string[]);
      const names = new Set(params[1] as string[]);
      return sessions.filter((r) => serverIds.has(r.server_id) && names.has(r.name));
    }
    if (sql.includes('FROM sessions') && sql.includes('project_dir = ANY')) {
      const serverIds = new Set(params[0] as string[]);
      const dirs = new Set(params[1] as string[]);
      const projs = new Set(params[2] as string[]);
      return sessions.filter(
        (r) => serverIds.has(r.server_id) && ((r.project_dir && dirs.has(r.project_dir)) || (r.project_name && projs.has(r.project_name))),
      );
    }
    if (sql.includes('FROM server_shares')) {
      const userId = params[1] as string;
      const serverId = params[2] as string;
      return serverShares
        .filter((s) => s.target_user_id === userId && s.server_id === serverId)
        .map((s) => ({ target_kind: 'server', id: 'ss', ...s, session_name: null, sub_session_id: null, created_by: 'owner', created_at: 0, updated_at: 0, expires_at: null, revoked_at: null }));
    }
    if (sql.includes('FROM session_shares')) {
      const userId = params[1] as string;
      const serverIds = Array.isArray(params[2]) ? new Set(params[2] as string[]) : new Set([params[2] as string]);
      const names = Array.isArray(params[3]) ? new Set(params[3] as string[]) : new Set([params[3] as string]);
      return sessionShares.filter(
        (s) => s.target_user_id === userId && serverIds.has(s.server_id) && names.has(s.session_name),
      );
    }
    return [];
  });
  return { db: { query, queryOne } as unknown as Database, query, queryOne };
}

describe('enrichDeliverablesMainSession', () => {
  it('enriches main, nested/bare-ID sub-sessions, active idle fallback, and null session with batched server-scoped queries', async () => {
    const subs: SubRow[] = [
      // Bare 8-char parent_session ID (supported by sub-sessions API & share-http-auth)
      { id: 'leaf0001', server_id: 'srv-1', parent_session: 'mid00002' },
      { id: 'mid00002', server_id: 'srv-1', parent_session: 'deck_cd_brain' },
      // Cycle using mixed bare + prefixed IDs
      { id: 'cyc1aaaa', server_id: 'srv-1', parent_session: 'deck_sub_cyc2bbbb' },
      { id: 'cyc2bbbb', server_id: 'srv-1', parent_session: 'cyc1aaaa' },
      // Cross-server bait: same sub id on srv-2 must NEVER leak into srv-1
      { id: 'deleted_sub', server_id: 'srv-2', parent_session: 'deck_other_brain' },
    ];
    const sessions: SessRow[] = [
      { server_id: 'srv-1', name: 'deck_cd_brain', project_name: 'cd', project_dir: '/code/cd', label: 'CodeDeck', role: 'brain', state: 'running', updated_at: 500 },
      // Same project_dir: newer stopped brain vs older idle brain -> MUST pick active idle brain
      { server_id: 'srv-1', name: 'deck_vid_stopped', project_name: 'vid', project_dir: '/code/vid', label: 'Old Video', role: 'brain', state: 'stopped', updated_at: 900 },
      { server_id: 'srv-1', name: 'deck_vid_idle', project_name: 'vid', project_dir: '/code/vid', label: 'Video Studio', role: 'brain', state: 'idle', updated_at: 100 },
      { server_id: 'srv-1', name: 'deck_vid_w1', project_name: 'vid', project_dir: '/code/vid', label: 'Worker 1', role: 'w1', state: 'running', updated_at: 999 },
      { server_id: 'srv-2', name: 'deck_other_brain', project_name: 'other', project_dir: '/code/vid', label: 'Other Server', role: 'brain', state: 'running', updated_at: 1000 },
    ];

    const { db, query } = makeFakeDb(subs, sessions);
    const records: DeliverableRecord[] = [
      makeRecord({ id: 'd1', serverId: 'srv-1', sessionName: 'deck_cd_brain', projectName: 'cd', projectDir: '/code/cd' }),
      makeRecord({ id: 'd2', serverId: 'srv-1', sessionName: 'deck_sub_leaf0001', projectName: 'cd', projectDir: '/code/cd' }),
      makeRecord({ id: 'd3', serverId: 'srv-1', sessionName: 'deck_sub_deleted_sub', projectName: 'vid', projectDir: '/code/vid/' }),
      makeRecord({ id: 'd4', serverId: 'srv-1', sessionName: null, projectName: 'cd', projectDir: null }),
      makeRecord({ id: 'd5', serverId: 'srv-1', sessionName: 'deck_sub_cyc1aaaa', projectName: 'orphan', projectDir: '/missing' }),
      makeRecord({ id: 'd6', serverId: null, sessionName: 'deck_cd_brain', projectName: 'cd', projectDir: '/code/cd' }),
    ];

    const result = await enrichDeliverablesMainSession(db, records, { userId: 'owner-1' });

    // Owner on srv-1: 2 sub hops + 1 exact sessions query + 1 fallback sessions query = 4 queries total
    expect(query).toHaveBeenCalledTimes(4);
    expect(result[0]).toMatchObject({ mainSessionName: 'deck_cd_brain', mainSessionLabel: 'CodeDeck' });
    expect(result[1]).toMatchObject({ mainSessionName: 'deck_cd_brain', mainSessionLabel: 'CodeDeck' });
    expect(result[2]).toMatchObject({ mainSessionName: 'deck_vid_idle', mainSessionLabel: 'Video Studio' });
    expect(result[3]).toMatchObject({ mainSessionName: 'deck_cd_brain', mainSessionLabel: 'CodeDeck' });
    expect(result[4]?.mainSessionName).toBeUndefined();
    expect(result[5]?.mainSessionName).toBeUndefined();
  });

  it('hides unauthorized parent main session for sub-session-only share holders and allows explicit main session grants', async () => {
    const subs: SubRow[] = [
      { id: 'sharedsub', server_id: 'srv-1', parent_session: 'deck_secret_brain' },
      { id: 'bothsub1', server_id: 'srv-1', parent_session: 'deck_allowed_brain' },
    ];
    const sessions: SessRow[] = [
      { server_id: 'srv-1', name: 'deck_secret_brain', project_name: 'secret', project_dir: '/secret', label: 'Secret Brain', role: 'brain', state: 'running', updated_at: 200 },
      { server_id: 'srv-1', name: 'deck_allowed_brain', project_name: 'allowed', project_dir: '/allowed', label: 'Allowed Brain', role: 'brain', state: 'running', updated_at: 200 },
    ];
    const { db } = makeFakeDb(subs, sessions, {
      owners: { 'srv-1': 'owner-1' },
      sessionShares: [{ server_id: 'srv-1', session_name: 'deck_allowed_brain', target_user_id: 'guest-1', role: 'viewer' }],
    });

    const [secretRes, allowedRes] = await enrichDeliverablesMainSession(
      db,
      [
        makeRecord({ id: 'g1', serverId: 'srv-1', sessionName: 'deck_sub_sharedsub', projectName: 'secret', projectDir: '/secret' }),
        makeRecord({ id: 'g2', serverId: 'srv-1', sessionName: 'deck_sub_bothsub1', projectName: 'allowed', projectDir: '/allowed' }),
      ],
      { userId: 'guest-1' },
    );

    expect(secretRes?.mainSessionName).toBeUndefined();
    expect(secretRes?.mainSessionLabel).toBeUndefined();
    expect(allowedRes).toMatchObject({ mainSessionName: 'deck_allowed_brain', mainSessionLabel: 'Allowed Brain' });

    // Session-scoped participant_daemon MUST NOT see parent main session even for allowed_brain
    const [daemonRes] = await enrichDeliverablesMainSession(
      db,
      [makeRecord({ id: 'p1', serverId: 'srv-1', sessionName: 'deck_sub_bothsub1', projectName: 'allowed', projectDir: '/allowed' })],
      { userId: 'owner-1', restrictServerId: 'srv-1', restrictSessionName: 'deck_sub_bothsub1' },
    );
    expect(daemonRes?.mainSessionName).toBeUndefined();
    expect(daemonRes?.mainSessionLabel).toBeUndefined();
  });

  it('strictly isolates servers with zero cross-server session leakage', async () => {
    const { db } = makeFakeDb(
      [{ id: 'subA', server_id: 'srv-2', parent_session: 'deck_s2_brain' }],
      [{ server_id: 'srv-2', name: 'deck_s2_brain', project_name: 'shared', project_dir: '/same/dir', label: 'S2', role: 'brain', state: 'running', updated_at: 100 }],
    );
    const [res] = await enrichDeliverablesMainSession(
      db,
      [makeRecord({ id: 'x1', serverId: 'srv-1', sessionName: 'deck_sub_subA', projectName: 'shared', projectDir: '/same/dir' })],
      { userId: 'owner-1' },
    );
    expect(res?.mainSessionName).toBeUndefined();
    expect(res?.mainSessionLabel).toBeUndefined();
  });
});
