import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeliverableRecord } from '../../shared/deliverables.js';
import type { Database } from '../src/db/client.js';
import { enrichDeliverablesMainSession } from '../src/db/deliverable-main-session.js';

import type { EnterprisePolicyDecision, EnterpriseServerShareAuthContext } from '../src/enterprise-contract.js';

const mockEnterprisePlugin = vi.hoisted(() => ({
  current: null as null | {
    authorizeServerShareInTx?: (...args: any[]) => Promise<EnterprisePolicyDecision>;
    authorizeServerSharesInTx?: (
      tx: Database,
      contexts: readonly EnterpriseServerShareAuthContext[],
    ) => Promise<ReadonlyMap<string, EnterprisePolicyDecision>>;
  },
}));

vi.mock('../src/enterprise-host.js', () => ({
  getLoadedEnterpriseServerPlugin: () => mockEnterprisePlugin.current,
}));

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
  owners?: Record<string, { userId: string; status?: string }>;
  userStatus?: Record<string, string>;
  members?: Array<{ server_id: string; user_id: string }>;
  serverShares?: Array<{ server_id: string; target_user_id: string; role: 'viewer' | 'participant' }>;
  sessionShares?: Array<{ server_id: string; session_name: string; target_user_id: string; role: 'viewer' | 'participant' }>;
}

function makeFakeDb(subSessions: SubRow[], sessions: SessRow[], auth: FakeAuthConfig = {}) {
  const owners = auth.owners ?? {
    'srv-1': { userId: 'owner-1', status: 'active' },
    'srv-2': { userId: 'owner-2', status: 'active' },
  };
  const userStatus = auth.userStatus ?? {};
  const members = auth.members ?? [];
  const serverShares = auth.serverShares ?? [];
  const sessionShares = auth.sessionShares ?? [];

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
    if (sql.includes('FROM servers s')) {
      const serverIds = params[0] as string[];
      const actorId = params[1] as string;
      const actorStatus = userStatus[actorId] ?? 'active';
      return serverIds
        .map((id) => {
          const info = owners[id];
          if (!info) return null;
          return {
            id,
            user_id: info.userId,
            owner_status: info.status ?? 'active',
            actor_status: actorStatus,
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);
    }
    if (sql.includes('FROM machine_groups mg')) {
      const serverIds = new Set(params[0] as string[]);
      const userId = params[1] as string;
      return members
        .filter((m) => serverIds.has(m.server_id) && m.user_id === userId)
        .map((m) => ({ server_id: m.server_id }));
    }
    if (sql.includes('FROM server_shares')) {
      const userId = params[1] as string;
      const serverIds = new Set(params[2] as string[]);
      return serverShares
        .filter((s) => s.target_user_id === userId && serverIds.has(s.server_id))
        .map((s) => ({ server_id: s.server_id }));
    }
    if (sql.includes('FROM session_shares')) {
      const userId = params[1] as string;
      const serverIds = new Set(params[2] as string[]);
      const names = new Set(params[3] as string[]);
      return sessionShares
        .filter((s) => s.target_user_id === userId && serverIds.has(s.server_id) && names.has(s.session_name))
        .map((s) => ({ server_id: s.server_id, session_name: s.session_name }));
    }
    return [];
  });

  return { db: { query } as unknown as Database, query };
}

afterEach(() => {
  mockEnterprisePlugin.current = null;
});

describe('enrichDeliverablesMainSession', () => {
  it('enriches main, nested/bare-ID sub-sessions, active idle fallback, and null session with batched server-scoped queries', async () => {
    const subs: SubRow[] = [
      { id: 'leaf0001', server_id: 'srv-1', parent_session: 'mid00002' },
      { id: 'mid00002', server_id: 'srv-1', parent_session: 'deck_cd_brain' },
      { id: 'cyc1aaaa', server_id: 'srv-1', parent_session: 'deck_sub_cyc2bbbb' },
      { id: 'cyc2bbbb', server_id: 'srv-1', parent_session: 'cyc1aaaa' },
      { id: 'deleted_sub', server_id: 'srv-2', parent_session: 'deck_other_brain' },
    ];
    const sessions: SessRow[] = [
      { server_id: 'srv-1', name: 'deck_cd_brain', project_name: 'cd', project_dir: '/code/cd', label: 'CodeDeck', role: 'brain', state: 'running', updated_at: 500 },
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

    // 2 sub hops + 1 exact sessions query + 1 fallback sessions query + 1 batched servers query = 5 total
    expect(query).toHaveBeenCalledTimes(5);
    expect(result[0]).toMatchObject({ mainSessionName: 'deck_cd_brain', mainSessionLabel: 'CodeDeck' });
    expect(result[1]).toMatchObject({ mainSessionName: 'deck_cd_brain', mainSessionLabel: 'CodeDeck' });
    expect(result[2]).toMatchObject({ mainSessionName: 'deck_vid_idle', mainSessionLabel: 'Video Studio' });
    expect(result[3]).toMatchObject({ mainSessionName: 'deck_cd_brain', mainSessionLabel: 'CodeDeck' });
    expect(result[4]?.mainSessionName).toBeUndefined();
    expect(result[5]?.mainSessionName).toBeUndefined();
  });

  it('enforces disabled owner/actor checks, share policy hook, target existence, and sub-session-only isolation on direct session_shares', async () => {
    const subs: SubRow[] = [
      { id: 'sharedsub', server_id: 'srv-1', parent_session: 'deck_secret_brain' },
      { id: 'bothsub1', server_id: 'srv-1', parent_session: 'deck_allowed_brain' },
      { id: 'disabsub', server_id: 'srv-disabled', parent_session: 'deck_dis_brain' },
      { id: 'missingsu', server_id: 'srv-1', parent_session: 'deck_ghost_brain' },
    ];
    const sessions: SessRow[] = [
      { server_id: 'srv-1', name: 'deck_secret_brain', project_name: 'secret', project_dir: '/secret', label: 'Secret Brain', role: 'brain', state: 'running', updated_at: 200 },
      { server_id: 'srv-1', name: 'deck_allowed_brain', project_name: 'allowed', project_dir: '/allowed', label: 'Allowed Brain', role: 'brain', state: 'running', updated_at: 200 },
      { server_id: 'srv-disabled', name: 'deck_dis_brain', project_name: 'dis', project_dir: '/dis', label: 'Disabled Owner Brain', role: 'brain', state: 'running', updated_at: 200 },
    ];
    const { db } = makeFakeDb(subs, sessions, {
      owners: {
        'srv-1': { userId: 'owner-1', status: 'active' },
        'srv-disabled': { userId: 'owner-dis', status: 'disabled' },
      },
      sessionShares: [
        { server_id: 'srv-1', session_name: 'deck_allowed_brain', target_user_id: 'guest-1', role: 'viewer' },
        // Valid direct grant on a server whose owner is disabled -> MUST be denied
        { server_id: 'srv-disabled', session_name: 'deck_dis_brain', target_user_id: 'guest-1', role: 'viewer' },
        // Valid grant targeting a non-existent session -> MUST be denied (targetExists parity)
        { server_id: 'srv-1', session_name: 'deck_ghost_brain', target_user_id: 'guest-1', role: 'viewer' },
      ],
    });

    const input = [
      makeRecord({ id: 'g1', serverId: 'srv-1', sessionName: 'deck_sub_sharedsub', projectName: 'secret', projectDir: '/secret' }),
      makeRecord({ id: 'g2', serverId: 'srv-1', sessionName: 'deck_sub_bothsub1', projectName: 'allowed', projectDir: '/allowed' }),
      makeRecord({ id: 'g3', serverId: 'srv-disabled', sessionName: 'deck_sub_disabsub', projectName: 'dis', projectDir: '/dis' }),
      makeRecord({ id: 'g4', serverId: 'srv-1', sessionName: 'deck_sub_missingsu', projectName: 'ghost', projectDir: '/ghost' }),
    ];

    const [secretRes, allowedRes, disabledOwnerRes, missingTargetRes] = await enrichDeliverablesMainSession(
      db,
      input,
      { userId: 'guest-1' },
    );

    expect(secretRes?.mainSessionName).toBeUndefined();
    expect(allowedRes).toMatchObject({ mainSessionName: 'deck_allowed_brain', mainSessionLabel: 'Allowed Brain' });
    expect(disabledOwnerRes?.mainSessionName).toBeUndefined();
    expect(missingTargetRes?.mainSessionName).toBeUndefined();

    // Enterprise share policy hook rejecting redeem MUST also deny direct session_shares
    const singlePolicySpy = vi.fn(async () => ({ allowed: false } as const));
    mockEnterprisePlugin.current = {
      authorizeServerShareInTx: singlePolicySpy,
    };
    const [policyDenied] = await enrichDeliverablesMainSession(
      db,
      [makeRecord({ id: 'g2p', serverId: 'srv-1', sessionName: 'deck_sub_bothsub1', projectName: 'allowed', projectDir: '/allowed' })],
      { userId: 'guest-1' },
    );
    expect(policyDenied?.mainSessionName).toBeUndefined();
    expect(singlePolicySpy).toHaveBeenCalledTimes(1);

    // Server with NO matching share grant MUST NOT invoke policy hook at all
    singlePolicySpy.mockClear();
    const [unsharedDenied] = await enrichDeliverablesMainSession(
      db,
      [makeRecord({ id: 'g1p', serverId: 'srv-1', sessionName: 'deck_sub_sharedsub', projectName: 'secret', projectDir: '/secret' })],
      { userId: 'guest-1' },
    );
    expect(unsharedDenied?.mainSessionName).toBeUndefined();
    expect(singlePolicySpy).not.toHaveBeenCalled();

    // Batched policy hook omitting a serverId MUST fail-closed (treat omitted server as denied)
    mockEnterprisePlugin.current = {
      authorizeServerSharesInTx: vi.fn(async (_tx, _ctxs) => new Map()),
    };
    const [batchOmittedDenied] = await enrichDeliverablesMainSession(
      db,
      [makeRecord({ id: 'g2b', serverId: 'srv-1', sessionName: 'deck_sub_bothsub1', projectName: 'allowed', projectDir: '/allowed' })],
      { userId: 'guest-1' },
    );
    expect(batchOmittedDenied?.mainSessionName).toBeUndefined();
    mockEnterprisePlugin.current = null;

    // Session-scoped participant_daemon MUST NOT see parent main session
    const [daemonRes] = await enrichDeliverablesMainSession(
      db,
      [makeRecord({ id: 'p1', serverId: 'srv-1', sessionName: 'deck_sub_bothsub1', projectName: 'allowed', projectDir: '/allowed' })],
      { userId: 'owner-1', restrictServerId: 'srv-1', restrictSessionName: 'deck_sub_bothsub1' },
    );
    expect(daemonRes?.mainSessionName).toBeUndefined();
  });

  it('keeps SQL query count constant whether deliverables come from 1 server or 12 servers (with DB-reading share policy)', async () => {
    const owners: Record<string, { userId: string; status: string }> = {};
    const sessions: SessRow[] = [];
    const sessionShares: Array<{ server_id: string; session_name: string; target_user_id: string; role: 'viewer' }> = [];
    const twelveServerRecords: DeliverableRecord[] = [];
    const singleServerRecords: DeliverableRecord[] = [];

    for (let i = 0; i < 12; i += 1) {
      const sid = `srv-${i}`;
      const name = `deck_p${i}_brain`;
      owners[sid] = { userId: `owner-${i}`, status: 'active' };
      sessions.push({ server_id: sid, name, project_name: `p${i}`, project_dir: `/p${i}`, label: `P${i}`, role: 'brain', state: 'running', updated_at: 100 });
      sessionShares.push({ server_id: sid, session_name: name, target_user_id: 'guest-1', role: 'viewer' });
      twelveServerRecords.push(makeRecord({ id: `m-${i}`, serverId: sid, sessionName: name, projectName: `p${i}`, projectDir: `/p${i}` }));
      singleServerRecords.push(makeRecord({ id: `s-${i}`, serverId: 'srv-0', sessionName: 'deck_p0_brain', projectName: 'p0', projectDir: '/p0' }));
    }

    // 1) Without policy hook: 1 exact sessions + 1 servers + 1 machine_groups + 1 server_shares + 1 session_shares = 5
    const single = makeFakeDb([], sessions, { owners, sessionShares });
    const twelve = makeFakeDb([], sessions, { owners, sessionShares });

    const singleRes = await enrichDeliverablesMainSession(single.db, singleServerRecords, { userId: 'guest-1' });
    const twelveRes = await enrichDeliverablesMainSession(twelve.db, twelveServerRecords, { userId: 'guest-1' });

    expect(singleRes.every((r) => r.mainSessionName === 'deck_p0_brain')).toBe(true);
    expect(twelveRes.every((r, idx) => r.mainSessionName === `deck_p${idx}_brain`)).toBe(true);
    expect(single.query).toHaveBeenCalledTimes(5);
    expect(twelve.query).toHaveBeenCalledTimes(5);

    // 2) With DB-reading batched share policy hook: constant 6 queries for both 1 server and 12 servers
    //    and policy denials hide owning main-session attribution while allowing permitted servers.
    const batchPolicySpy = vi.fn(async (tx: Database, contexts: readonly EnterpriseServerShareAuthContext[]) => {
      const serverIds = contexts.map((c) => c.serverId).filter((id): id is string => Boolean(id));
      await tx.query('SELECT id, status FROM users WHERE id = ANY($1::text[])', [serverIds]);
      const decisions = new Map<string, EnterprisePolicyDecision>();
      for (const ctx of contexts) {
        if (!ctx.serverId) continue;
        decisions.set(
          ctx.serverId,
          ctx.serverId === 'srv-3'
            ? { allowed: false, status: 403, error: 'policy_denied' }
            : { allowed: true },
        );
      }
      return decisions;
    });
    const fallbackSingleSpy = vi.fn(async () => ({ allowed: false, status: 403, error: 'should_not_be_called' } as const));
    mockEnterprisePlugin.current = {
      authorizeServerSharesInTx: batchPolicySpy,
      authorizeServerShareInTx: fallbackSingleSpy,
    };

    const singlePol = makeFakeDb([], sessions, { owners, sessionShares });
    const twelvePol = makeFakeDb([], sessions, { owners, sessionShares });

    const singlePolRes = await enrichDeliverablesMainSession(singlePol.db, singleServerRecords, { userId: 'guest-1' });
    expect(batchPolicySpy).toHaveBeenCalledTimes(1);
    expect(batchPolicySpy.mock.calls[0]?.[1]).toHaveLength(1);
    batchPolicySpy.mockClear();

    const twelvePolRes = await enrichDeliverablesMainSession(twelvePol.db, twelveServerRecords, { userId: 'guest-1' });
    expect(batchPolicySpy).toHaveBeenCalledTimes(1);
    expect(batchPolicySpy.mock.calls[0]?.[1]).toHaveLength(12);
    expect(fallbackSingleSpy).not.toHaveBeenCalled();

    expect(singlePolRes.every((r) => r.mainSessionName === 'deck_p0_brain')).toBe(true);
    expect(twelvePolRes[3]?.mainSessionName).toBeUndefined();
    expect(twelvePolRes[3]?.mainSessionLabel).toBeUndefined();
    expect(twelvePolRes.filter((_, idx) => idx !== 3).every((r) => Boolean(r.mainSessionName))).toBe(true);
    // Exact constant query count with DB-reading policy: 5 + 1 = 6 for both 1 server and 12 servers
    expect(singlePol.query).toHaveBeenCalledTimes(6);
    expect(twelvePol.query).toHaveBeenCalledTimes(6);

    // 3) With 12 non-member servers that have NO matching shares, policy hook is NOT called at all (0 extra queries).
    batchPolicySpy.mockClear();
    const unsharedPol = makeFakeDb([], sessions, { owners, sessionShares: [] });
    const unsharedRes = await enrichDeliverablesMainSession(unsharedPol.db, twelveServerRecords, { userId: 'guest-1' });
    expect(unsharedRes.every((r) => r.mainSessionName === undefined)).toBe(true);
    expect(batchPolicySpy).not.toHaveBeenCalled();
    expect(unsharedPol.query).toHaveBeenCalledTimes(5);
    mockEnterprisePlugin.current = null;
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
