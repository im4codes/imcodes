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

function makeFakeDb(subSessions: SubRow[], sessions: SessRow[]) {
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
    return [];
  });
  return { db: { query } as unknown as Database, query };
}

describe('enrichDeliverablesMainSession', () => {
  it('enriches main, nested sub-session, deleted sub-session fallback, and null session in batched server-scoped queries', async () => {
    const subs: SubRow[] = [
      { id: 'leaf', server_id: 'srv-1', parent_session: 'deck_sub_mid' },
      { id: 'mid', server_id: 'srv-1', parent_session: 'deck_cd_brain' },
      // Cycle guard check
      { id: 'cyc1', server_id: 'srv-1', parent_session: 'deck_sub_cyc2' },
      { id: 'cyc2', server_id: 'srv-1', parent_session: 'deck_sub_cyc1' },
      // Cross-server bait: same sub id on srv-2 must NEVER leak into srv-1
      { id: 'deleted_sub', server_id: 'srv-2', parent_session: 'deck_other_brain' },
    ];
    const sessions: SessRow[] = [
      { server_id: 'srv-1', name: 'deck_cd_brain', project_name: 'cd', project_dir: '/code/cd', label: 'CodeDeck', role: 'brain', state: 'running', updated_at: 500 },
      { server_id: 'srv-1', name: 'deck_vid_w1', project_name: 'vid', project_dir: '/code/vid', label: 'Worker 1', role: 'w1', state: 'running', updated_at: 999 },
      { server_id: 'srv-1', name: 'deck_vid_brain', project_name: 'vid', project_dir: '/code/vid', label: 'Video Studio', role: 'brain', state: 'stopped', updated_at: 100 },
      { server_id: 'srv-2', name: 'deck_other_brain', project_name: 'other', project_dir: '/code/vid', label: 'Other Server', role: 'brain', state: 'running', updated_at: 1000 },
    ];

    const { db, query } = makeFakeDb(subs, sessions);
    const records: DeliverableRecord[] = [
      // Live main session
      makeRecord({ id: 'd1', serverId: 'srv-1', sessionName: 'deck_cd_brain', projectName: 'cd', projectDir: '/code/cd' }),
      // Nested sub-session -> deck_sub_mid -> deck_cd_brain
      makeRecord({ id: 'd2', serverId: 'srv-1', sessionName: 'deck_sub_leaf', projectName: 'cd', projectDir: '/code/cd' }),
      // Deleted sub-session on srv-1 with trailing slash dir -> fallback prefers role='brain' (deck_vid_brain) over running w1, never leaks srv-2
      makeRecord({ id: 'd3', serverId: 'srv-1', sessionName: 'deck_sub_deleted_sub', projectName: 'vid', projectDir: '/code/vid/' }),
      // Null sessionName with project_name fallback
      makeRecord({ id: 'd4', serverId: 'srv-1', sessionName: null, projectName: 'cd', projectDir: null }),
      // Cyclic sub-session with no matching dir/project -> graceful null mainSessionName
      makeRecord({ id: 'd5', serverId: 'srv-1', sessionName: 'deck_sub_cyc1', projectName: 'orphan', projectDir: '/missing' }),
      // Missing serverId (older/unscoped record) -> left untouched
      makeRecord({ id: 'd6', serverId: null, sessionName: 'deck_cd_brain', projectName: 'cd', projectDir: '/code/cd' }),
    ];

    const result = await enrichDeliverablesMainSession(db, records);

    // Zero N+1: 2 sub hops + 1 exact sessions query + 1 fallback sessions query = 4 queries total for 6 records
    expect(query).toHaveBeenCalledTimes(4);
    expect(result[0]).toMatchObject({ mainSessionName: 'deck_cd_brain', mainSessionLabel: 'CodeDeck' });
    expect(result[1]).toMatchObject({ mainSessionName: 'deck_cd_brain', mainSessionLabel: 'CodeDeck' });
    expect(result[2]).toMatchObject({ mainSessionName: 'deck_vid_brain', mainSessionLabel: 'Video Studio' });
    expect(result[3]).toMatchObject({ mainSessionName: 'deck_cd_brain', mainSessionLabel: 'CodeDeck' });
    expect(result[4]).toMatchObject({ mainSessionName: null, mainSessionLabel: 'orphan' });
    expect(result[5]?.mainSessionName).toBeUndefined();
  });

  it('strictly isolates servers with zero cross-server session leakage', async () => {
    const { db } = makeFakeDb(
      [{ id: 'subA', server_id: 'srv-2', parent_session: 'deck_s2_brain' }],
      [{ server_id: 'srv-2', name: 'deck_s2_brain', project_name: 'shared', project_dir: '/same/dir', label: 'S2', role: 'brain', state: 'running', updated_at: 100 }],
    );
    const [res] = await enrichDeliverablesMainSession(db, [
      makeRecord({ id: 'x1', serverId: 'srv-1', sessionName: 'deck_sub_subA', projectName: 'shared', projectDir: '/same/dir' }),
    ]);
    expect(res?.mainSessionName).toBeNull();
    expect(res?.mainSessionLabel).toBe('shared');
  });
});
