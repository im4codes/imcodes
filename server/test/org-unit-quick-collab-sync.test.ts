import { describe, expect, it } from 'vitest';
import type { Database } from '../src/db/client.js';
import {
  collectSubordinateOrgUnitLinks,
  getSubordinateOrgUnitNamesMap,
  syncOrgUnitChildrenToParentQuickCollab,
} from '../src/services/org-unit-quick-collab-sync.js';
import type { OrgUnitRecord, OrgUnitTreeSnapshot } from '../../shared/org-units.js';

interface RosterRow {
  id: string;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  target_server_id: string;
  target_session_key: string;
  target_session_id: string | null;
  target_kind: string;
  custom_alias: string | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

function makeUnit(partial: Partial<OrgUnitRecord> & Pick<OrgUnitRecord, 'id' | 'name'>): OrgUnitRecord {
  return {
    userId: 'u1',
    parentId: null,
    kind: 'department',
    icon: null,
    sortOrder: 0,
    headServerId: null,
    headSessionKey: null,
    identityContent: '',
    identityHash: '',
    identityRevision: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...partial,
  };
}

function makeFakeSyncDb(opts: {
  sessions: Array<{ id: string; server_id: string; name: string; role: string }>;
  servers: Array<{ id: string; user_id: string }>;
  units: OrgUnitRecord[];
}) {
  const roster = new Map<string, RosterRow>();
  const dismissals = new Set<string>();
  const rosterKey = (u: string, hs: string, hk: string, ts: string, tk: string) =>
    `${u}\0${hs}\0${hk}\0${ts}\0${tk}`;

  const db = {
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('pg_advisory_xact_lock')) return [];
      if (s.startsWith('SELECT id, user_id, parent_id, kind')) {
        return opts.units
          .filter((u) => u.userId === String(params[0]))
          .map((u) => ({
            id: u.id,
            user_id: u.userId,
            parent_id: u.parentId,
            kind: u.kind,
            name: u.name,
            icon: u.icon,
            sort_order: u.sortOrder,
            head_server_id: u.headServerId,
            head_session_key: u.headSessionKey,
            identity_content: u.identityContent,
            identity_hash: u.identityHash,
            identity_revision: u.identityRevision,
            created_at: u.createdAt,
            updated_at: u.updatedAt,
          })) as T[];
      }
      if (s.startsWith('SELECT user_id, target_type, target_key, unit_id, updated_at FROM org_unit_bindings')) {
        return [];
      }
      if (s.startsWith('SELECT target_server_id, target_session_key, sort_order FROM quick_collab_agents')) {
        const [u, hs, hk] = params.map(String);
        return [...roster.values()]
          .filter((r) => r.user_id === u && r.host_server_id === hs && r.host_session_key === hk) as T[];
      }
      if (s.startsWith('SELECT target_server_id, target_session_key FROM quick_collab_agent_dismissals')) {
        const [u, hs, hk] = params.map(String);
        const out: Array<{ target_server_id: string; target_session_key: string }> = [];
        for (const k of dismissals) {
          const [du, dhs, dhk, dts, dtk] = k.split('\0');
          if (du === u && dhs === hs && dhk === hk) {
            out.push({ target_server_id: dts!, target_session_key: dtk! });
          }
        }
        return out as T[];
      }
      return [];
    },
    async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM org_unit_state') && s.includes('json_agg')) {
        const userId = String(params[0]);
        return {
          version: 1,
          updated_at: 1000,
          units: opts.units
            .filter((u) => u.userId === userId)
            .map((u) => ({
              id: u.id,
              user_id: u.userId,
              parent_id: u.parentId,
              kind: u.kind,
              name: u.name,
              icon: u.icon,
              sort_order: u.sortOrder,
              head_server_id: u.headServerId,
              head_session_key: u.headSessionKey,
              identity_content: u.identityContent,
              identity_hash: u.identityHash,
              identity_revision: u.identityRevision,
              created_at: u.createdAt,
              updated_at: u.updatedAt,
            })),
          bindings: [],
        } as T;
      }
      if (s.startsWith('SELECT s.id, s.server_id, s.name, s.role FROM sessions s')) {
        const [srvId, sessName, userId] = params.map(String);
        const srv = opts.servers.find((x) => x.id === srvId && x.user_id === userId);
        if (!srv) return null;
        return (opts.sessions.find((x) => x.server_id === srvId && x.name === sessName) ?? null) as T | null;
      }
      if (s.startsWith('INSERT INTO quick_collab_agents')) {
        const [id, u, hs, hk, ts, tk, tid, kind, alias, sortOrder, now] = params;
        const key = rosterKey(String(u), String(hs), String(hk), String(ts), String(tk));
        if (roster.has(key) || dismissals.has(key)) return null;
        roster.set(key, {
          id: String(id),
          user_id: String(u),
          host_server_id: String(hs),
          host_session_key: String(hk),
          target_server_id: String(ts),
          target_session_key: String(tk),
          target_session_id: tid == null ? null : String(tid),
          target_kind: String(kind),
          custom_alias: alias == null ? null : String(alias),
          sort_order: Number(sortOrder),
          created_at: Number(now),
          updated_at: Number(now),
        });
        return { id: String(id) } as T;
      }
      return null;
    },
    async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      return fn(db as unknown as Database);
    },
  };

  return {
    db: db as unknown as Database,
    roster,
    dismissals,
    dismiss(u: string, hs: string, hk: string, ts: string, tk: string) {
      roster.delete(rosterKey(u, hs, hk, ts, tk));
      dismissals.add(rosterKey(u, hs, hk, ts, tk));
    },
  };
}

describe('org-unit -> quick-collab subordinate department sync', () => {
  it('links same-server and cross-server subordinate department heads idempotently with department aliases', async () => {
    const units: OrgUnitRecord[] = [
      makeUnit({ id: 'u_group', kind: 'group', name: 'Chairman Office', headServerId: 'srv_1', headSessionKey: 'deck_chair_brain' }),
      makeUnit({ id: 'u_tech', parentId: 'u_group', name: '技术与工具对接部', headServerId: 'srv_1', headSessionKey: 'deck_tech_brain', sortOrder: 1 }),
      makeUnit({ id: 'u_ops', parentId: 'u_group', name: '行政运营部', headServerId: 'srv_2', headSessionKey: 'deck_ops_brain', sortOrder: 2 }),
      makeUnit({ id: 'u_missing', parentId: 'u_group', name: 'Missing Dept', headServerId: 'srv_1', headSessionKey: 'deck_gone_brain', sortOrder: 3 }),
    ];
    const snapshot: OrgUnitTreeSnapshot = { units, bindings: [], version: 1, updatedAt: 1000 };
    const fake = makeFakeSyncDb({
      servers: [
        { id: 'srv_1', user_id: 'u1' },
        { id: 'srv_2', user_id: 'u1' },
      ],
      sessions: [
        { id: 's_chair', server_id: 'srv_1', name: 'deck_chair_brain', role: 'brain' },
        { id: 's_tech', server_id: 'srv_1', name: 'deck_tech_brain', role: 'brain' },
        { id: 's_ops', server_id: 'srv_2', name: 'deck_ops_brain', role: 'brain' },
      ],
      units,
    });

    const broadcasted: Array<{ hostServerId: string; hostSessionKey: string; addedCount: number }> = [];
    const first = await syncOrgUnitChildrenToParentQuickCollab(fake.db, {
      userId: 'u1',
      snapshot,
      now: 2000,
      onHostUpdated: async (hostServerId, hostSessionKey, addedCount) => {
        broadcasted.push({ hostServerId, hostSessionKey, addedCount });
      },
    });
    expect(first.addedCount).toBe(2);
    expect(first.skippedMissing).toBe(1);
    expect(broadcasted).toEqual([{ hostServerId: 'srv_1', hostSessionKey: 'deck_chair_brain', addedCount: 2 }]);

    const rows = [...fake.roster.values()];
    expect(rows.find((r) => r.target_session_key === 'deck_tech_brain')).toMatchObject({
      target_server_id: 'srv_1',
      custom_alias: '技术与工具对接部',
      target_kind: 'main',
    });
    expect(rows.find((r) => r.target_session_key === 'deck_ops_brain')).toMatchObject({
      target_server_id: 'srv_2',
      custom_alias: '行政运营部',
      target_kind: 'main',
    });

    // Idempotent re-run adds 0 and does NOT overwrite or broadcast again.
    const second = await syncOrgUnitChildrenToParentQuickCollab(fake.db, {
      userId: 'u1',
      snapshot,
      now: 3000,
      onHostUpdated: async () => { throw new Error('should not broadcast on no-op'); },
    });
    expect(second.addedCount).toBe(0);

    // Manually removed subordinate department MUST NOT be resurrected.
    fake.dismiss('u1', 'srv_1', 'deck_chair_brain', 'srv_1', 'deck_tech_brain');
    const third = await syncOrgUnitChildrenToParentQuickCollab(fake.db, {
      userId: 'u1',
      snapshot,
      now: 4000,
    });
    expect(third.addedCount).toBe(0);
    expect(third.skippedDismissed).toBe(1);
    expect([...fake.roster.values()].some((r) => r.target_session_key === 'deck_tech_brain')).toBe(false);

    // Enrichment map resolves subordinate department names cleanly for both local and cross-server rows.
    const namesMap = await getSubordinateOrgUnitNamesMap(fake.db, 'u1');
    expect(namesMap.get('srv_1\0deck_chair_brain\0srv_1\0deck_tech_brain')).toBe('技术与工具对接部');
    expect(namesMap.get('srv_1\0deck_chair_brain\0srv_2\0deck_ops_brain')).toBe('行政运营部');
    expect(collectSubordinateOrgUnitLinks(snapshot)).toHaveLength(3);
  });
});
