import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (
    c: { req: { header: (k: string) => string | undefined }; set: (k: string, v: string) => void },
    next: () => Promise<void>,
  ) => {
    c.set('userId', c.req.header('x-test-user') || 'u1');
    c.set('role', 'admin');
    await next();
  },
}));

vi.mock('../src/security/daemon-scope.js', () => ({
  resolveDaemonCallerAuthority: async (c: { get: (k: string) => string }) => ({
    ok: true,
    kind: 'owner',
    actorUserId: c.get('userId'),
  }),
  daemonScopeFailure: (c: { json: (v: unknown, s: number) => Response }) => c.json({ error: 'forbidden' }, 403),
}));

import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import {
  collectSubordinateOrgUnitLinks,
  countSyncableSubordinateOrgUnitsForHost,
  getSubordinateOrgUnitNamesMap,
  syncOrgUnitChildrenToParentQuickCollab,
  type QuickCollabTargetResolver,
} from '../src/services/org-unit-quick-collab-sync.js';
import {
  ORG_UNIT_BATCH_INIT_SUBPATH,
  ORG_UNIT_BINDINGS_SUBPATH,
  ORG_UNIT_SYNC_QUICK_COLLAB_SUBPATH,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import {
  QUICK_COLLAB_API_PATH,
  parseLeadingQuickCollabMentions,
} from '../../shared/quick-collab-agents.js';
import { isNavigableMainSession } from '../../shared/session-scope.js';
import { activeUserAnswer } from './helpers/user-status.js';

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

interface ServerFixture {
  id: string;
  node_id?: string | null;
  user_id: string;
  team_id?: string | null;
  name?: string;
  token_hash?: string;
  node_role?: string | null;
  revoked_at?: number | null;
  status?: string;
  last_heartbeat_at?: number | null;
}

interface SessionFixture {
  id: string;
  server_id: string;
  name: string;
  role: string;
  project_name?: string | null;
  project_dir?: string | null;
  label?: string | null;
  agent_type?: string | null;
  state?: string | null;
}

interface UnitFixture {
  id: string;
  user_id: string;
  parent_id: string | null;
  kind: string;
  name: string;
  icon: string | null;
  sort_order: number;
  head_server_id: string | null;
  head_session_key: string | null;
  identity_content: string;
  identity_hash: string;
  identity_revision: number;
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

function toUnitRow(u: OrgUnitRecord): UnitFixture {
  return {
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
  };
}

function makeFakeSyncDb(opts: {
  sessions: SessionFixture[];
  servers: ServerFixture[];
  units?: OrgUnitRecord[];
}) {
  const units = new Map<string, UnitFixture>((opts.units ?? []).map((u) => [u.id, toUnitRow(u)]));
  const bindings = new Map<string, { user_id: string; target_type: string; target_key: string; unit_id: string; updated_at: number }>();
  const roster = new Map<string, RosterRow>();
  const dismissals = new Set<string>();
  const sqlLog: string[] = [];
  let version = 1;
  let updatedAt = 1000;

  const rosterKey = (u: string, hs: string, hk: string, ts: string, tk: string) =>
    `${u}\0${hs}\0${hk}\0${ts}\0${tk}`;
  const bindingKey = (u: string, tt: string, tk: string) => `${u}\0${tt}\0${tk}`;

  const resolveServer = (id: string) => opts.servers.find((s) => s.id === id && !s.revoked_at) ?? null;

  const db = {
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const s = sql.replace(/\s+/g, ' ').trim();
      sqlLog.push(s);
      if (s.includes('server_members')) {
        throw new Error(`Forbidden reference to nonexistent server_members table: ${s}`);
      }
      if (s.includes('pg_advisory_xact_lock')) return [];
      if (s.startsWith('SELECT id, user_id, parent_id, kind')) {
        return [...units.values()]
          .filter((u) => u.user_id === String(params[0]))
          .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at || a.id.localeCompare(b.id)) as T[];
      }
      if (s.startsWith('SELECT id, parent_id FROM org_units')) {
        return [...units.values()]
          .filter((u) => u.user_id === String(params[0]))
          .map((u) => ({ id: u.id, parent_id: u.parent_id })) as T[];
      }
      if (s.startsWith('SELECT user_id, target_type, target_key, unit_id, updated_at FROM org_unit_bindings')) {
        return [...bindings.values()].filter((b) => b.user_id === String(params[0])) as T[];
      }
      if (s.startsWith('SELECT target_server_id, target_session_key, sort_order FROM quick_collab_agents')) {
        const [u, hs, hk] = params.map(String);
        return [...roster.values()]
          .filter((r) => r.user_id === u && r.host_server_id === hs && r.host_session_key === hk) as T[];
      }
      if (s.startsWith('SELECT target_server_id, target_session_key FROM quick_collab_agents')) {
        const [u, hs, hk] = params.map(String);
        return [...roster.values()]
          .filter((r) => r.user_id === u && r.host_server_id === hs && r.host_session_key === hk)
          .map((r) => ({ target_server_id: r.target_server_id, target_session_key: r.target_session_key })) as T[];
      }
      if (s.startsWith('SELECT * FROM quick_collab_agents')) {
        const [u, hs, hk] = params.map(String);
        return [...roster.values()]
          .filter((r) => r.user_id === u && r.host_server_id === hs && r.host_session_key === hk)
          .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at) as T[];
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
      if (s.startsWith('SELECT id, name, node_id, status, last_heartbeat_at, team_id, user_id, revoked_at FROM servers')) {
        const ids = Array.isArray(params[0]) ? new Set((params[0] as string[]).map(String)) : new Set([String(params[0])]);
        return opts.servers
          .filter((srv) => ids.has(srv.id))
          .map((srv) => ({
            id: srv.id,
            name: srv.name ?? srv.id,
            node_id: srv.node_id ?? null,
            status: srv.status ?? 'online',
            last_heartbeat_at: srv.last_heartbeat_at ?? Date.now(),
            team_id: srv.team_id ?? null,
            user_id: srv.user_id,
            revoked_at: srv.revoked_at ?? null,
          })) as T[];
      }
      if (s.startsWith('SELECT id, server_id, name, project_name, label, role, agent_type, state FROM sessions')) {
        const serverIds = Array.isArray(params[0]) ? new Set((params[0] as string[]).map(String)) : null;
        return opts.sessions
          .filter((sess) => !serverIds || serverIds.has(sess.server_id))
          .map((sess) => ({
            id: sess.id,
            server_id: sess.server_id,
            name: sess.name,
            project_name: sess.project_name ?? null,
            label: sess.label ?? null,
            role: sess.role,
            agent_type: sess.agent_type ?? 'claude-code',
            state: sess.state ?? 'idle',
          })) as T[];
      }
      if (s.startsWith('SELECT server_id, name, project_name, project_dir')) {
        return opts.sessions.map((sess) => ({
          server_id: sess.server_id,
          name: sess.name,
          project_name: sess.project_name ?? null,
          project_dir: sess.project_dir ?? null,
          canonical_project_key: null,
        })) as T[];
      }
      if (s.startsWith('SELECT name FROM sessions WHERE server_id = $1 AND role =')) {
        const srvId = String(params[0]);
        return opts.sessions.filter((sess) => sess.server_id === srvId && sess.role === 'brain').map((sess) => ({ name: sess.name })) as T[];
      }
      if (s.includes('FROM sub_sessions')) return [];
      if (s.includes('FROM user_team_members') || s.includes('FROM server_shares')) return [];
      return [];
    },
    async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
      const s = sql.replace(/\s+/g, ' ').trim();
      sqlLog.push(s);
      if (s.includes('server_members')) {
        throw new Error(`Forbidden reference to nonexistent server_members table: ${s}`);
      }
      const userAnswer = activeUserAnswer(s, params);
      if (userAnswer !== undefined) return userAnswer as T | null;
      if (s.includes('FROM org_unit_state') && s.includes('json_agg')) {
        const userId = String(params[0]);
        return {
          version,
          updated_at: updatedAt,
          units: [...units.values()]
            .filter((u) => u.user_id === userId)
            .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at || a.id.localeCompare(b.id)),
          bindings: [...bindings.values()].filter((b) => b.user_id === userId),
        } as T;
      }
      if (s.startsWith('SELECT id, name, node_id, user_id, team_id, revoked_at, status, last_heartbeat_at FROM servers')
        || s.startsWith('SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at FROM servers')) {
        const srv = resolveServer(String(params[0]));
        if (!srv) return null;
        return {
          id: srv.id,
          name: srv.name ?? srv.id,
          node_id: srv.node_id ?? null,
          user_id: srv.user_id,
          team_id: srv.team_id ?? null,
          node_role: srv.node_role ?? null,
          revoked_at: srv.revoked_at ?? null,
          status: srv.status ?? 'online',
          last_heartbeat_at: srv.last_heartbeat_at ?? Date.now(),
        } as T;
      }
      if (s.startsWith('SELECT id, server_id, name, project_name, label, role, agent_type, state FROM sessions WHERE server_id = $1 AND name = $2')) {
        const [srvId, name] = params.map(String);
        const sess = opts.sessions.find((x) => x.server_id === srvId && x.name === name);
        if (!sess) return null;
        return {
          id: sess.id,
          server_id: sess.server_id,
          name: sess.name,
          project_name: sess.project_name ?? null,
          label: sess.label ?? null,
          role: sess.role,
          agent_type: sess.agent_type ?? 'claude-code',
          state: sess.state ?? 'idle',
        } as T;
      }
      if (s.startsWith('SELECT id, server_id, name, role, project_name, label, agent_type, state FROM sessions WHERE server_id = $1 AND name = $2')) {
        const [srvId, name] = params.map(String);
        const sess = opts.sessions.find((x) => x.server_id === srvId && x.name === name);
        if (!sess) return null;
        return {
          id: sess.id,
          server_id: sess.server_id,
          name: sess.name,
          project_name: sess.project_name ?? null,
          label: sess.label ?? null,
          role: sess.role,
          agent_type: sess.agent_type ?? 'claude-code',
          state: sess.state ?? 'idle',
        } as T;
      }
      if (s.startsWith('SELECT id FROM servers WHERE id = $1 AND user_id = $2')) {
        const [id, uid] = params.map(String);
        const srv = opts.servers.find((x) => x.id === id && x.user_id === uid && !x.revoked_at);
        return srv ? ({ id: srv.id } as T) : null;
      }
      if (s.startsWith('SELECT id FROM org_units WHERE user_id = $1 AND id = $2')) {
        const [userId, id] = params.map(String);
        const row = units.get(id);
        return row && row.user_id === userId ? ({ id: row.id } as T) : null;
      }
      if (s.startsWith('SELECT id, user_id, parent_id, kind') && s.includes('WHERE id = $1')) {
        const row = units.get(String(params[0]));
        if (!row) return null;
        if (params.length >= 2 && row.user_id !== String(params[1])) return null;
        return row as T;
      }
      if (s.startsWith('INSERT INTO org_unit_state')) {
        version += 1;
        updatedAt = Number(params[1] ?? Date.now());
        return { version, updated_at: updatedAt } as T;
      }
      if (s.startsWith('INSERT INTO org_units')) {
        const [id, user_id, parent_id, kind, name, icon, sort_order, head_server_id, head_session_key, identity_content, identity_hash, identity_revision, created_at, updated_at] = params;
        const row: UnitFixture = {
          id: String(id),
          user_id: String(user_id),
          parent_id: parent_id == null ? null : String(parent_id),
          kind: String(kind),
          name: String(name),
          icon: icon == null ? null : String(icon),
          sort_order: Number(sort_order ?? 0),
          head_server_id: head_server_id == null ? null : String(head_server_id),
          head_session_key: head_session_key == null ? null : String(head_session_key),
          identity_content: String(identity_content ?? ''),
          identity_hash: String(identity_hash ?? ''),
          identity_revision: Number(identity_revision ?? 1),
          created_at: Number(created_at ?? Date.now()),
          updated_at: Number(updated_at ?? Date.now()),
        };
        units.set(row.id, row);
        return row as T;
      }
      if (s.startsWith('UPDATE org_units SET')) {
        const id = String(params[0]);
        const userId = String(params[1]);
        const existing = units.get(id);
        if (!existing || existing.user_id !== userId) return null;
        // Parse generic SET col = $n assignments in org-units-queries.ts.
        const colMap: Record<string, keyof UnitFixture> = {
          parent_id: 'parent_id',
          kind: 'kind',
          name: 'name',
          icon: 'icon',
          sort_order: 'sort_order',
          head_server_id: 'head_server_id',
          head_session_key: 'head_session_key',
          identity_content: 'identity_content',
          identity_hash: 'identity_hash',
          identity_revision: 'identity_revision',
          updated_at: 'updated_at',
        };
        const setPart = s.slice(s.indexOf('SET ') + 4, s.indexOf(' WHERE '));
        const next: Record<string, unknown> = { ...existing };
        for (const assign of setPart.split(',').map((x) => x.trim())) {
          const m = assign.match(/^([a-z_]+)\s*=\s*\$(\d+)$/);
          if (m && colMap[m[1]!]) {
            next[colMap[m[1]!]!] = params[Number(m[2]) - 1] ?? null;
          }
        }
        const updated = next as unknown as UnitFixture;
        units.set(id, updated);
        return updated as T;
      }
      if (s.startsWith('INSERT INTO org_unit_bindings')) {
        const [user_id, target_type, target_key, unit_id, updated_at] = params;
        const row = {
          user_id: String(user_id),
          target_type: String(target_type),
          target_key: String(target_key),
          unit_id: String(unit_id),
          updated_at: Number(updated_at ?? Date.now()),
        };
        bindings.set(bindingKey(row.user_id, row.target_type, row.target_key), row);
        return row as T;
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
      if (s.startsWith('SELECT s.id, s.server_id, s.name, s.role FROM sessions s')) {
        const [srvId, sessName, userId] = params.map(String);
        const srv = opts.servers.find((x) => x.id === srvId && x.user_id === userId && !x.revoked_at);
        if (!srv) return null;
        return (opts.sessions.find((x) => x.server_id === srvId && x.name === sessName) ?? null) as T | null;
      }
      if (s.includes('FROM advisory_council')) return null;
      return null;
    },
    async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
      const s = sql.replace(/\s+/g, ' ').trim();
      sqlLog.push(s);
      if (s.includes('server_members')) {
        throw new Error(`Forbidden reference to nonexistent server_members table: ${s}`);
      }
      if (s.startsWith('DELETE FROM quick_collab_agents')) {
        return { changes: 0 };
      }
      if (s.startsWith('INSERT INTO org_units')) {
        const [id, user_id, parent_id, kind, name, icon, sort_order, head_server_id, head_session_key, identity_content, identity_hash, identity_revision, created_at, updated_at] = params;
        const row: UnitFixture = {
          id: String(id),
          user_id: String(user_id),
          parent_id: parent_id == null ? null : String(parent_id),
          kind: String(kind),
          name: String(name),
          icon: icon == null ? null : String(icon),
          sort_order: Number(sort_order ?? 0),
          head_server_id: head_server_id == null ? null : String(head_server_id),
          head_session_key: head_session_key == null ? null : String(head_session_key),
          identity_content: String(identity_content ?? ''),
          identity_hash: String(identity_hash ?? ''),
          identity_revision: Number(identity_revision ?? 1),
          created_at: Number(created_at ?? Date.now()),
          updated_at: Number(updated_at ?? Date.now()),
        };
        units.set(row.id, row);
        return { changes: 1 };
      }
      if (s.startsWith('INSERT INTO org_unit_state')) {
        return { changes: 1 };
      }
      if (s.startsWith('UPDATE org_unit_state')) {
        version += 1;
        updatedAt = Number(params[1] ?? Date.now());
        return { changes: 1 };
      }
      if (s.startsWith('INSERT INTO org_unit_bindings')) {
        const [user_id, target_type, target_key, unit_id, updated_at] = params;
        bindings.set(bindingKey(String(user_id), String(target_type), String(target_key)), {
          user_id: String(user_id),
          target_type: String(target_type),
          target_key: String(target_key),
          unit_id: String(unit_id),
          updated_at: Number(updated_at ?? Date.now()),
        });
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      return fn(db as unknown as Database);
    },
  };

  const resolveTarget: QuickCollabTargetResolver = async (_db, userId, targetServerId, targetSessionKey) => {
    const srv = opts.servers.find((s) => s.id === targetServerId && s.user_id === userId && !s.revoked_at);
    if (!srv) return { ok: false };
    const sess = opts.sessions.find((x) => x.server_id === targetServerId && x.name === targetSessionKey);
    if (!sess || !isNavigableMainSession({ name: sess.name, role: sess.role })) return { ok: false };
    return { ok: true, sessionId: sess.id };
  };

  return {
    db: db as unknown as Database,
    units,
    bindings,
    roster,
    dismissals,
    sqlLog,
    resolveTarget,
    seedRoster(row: RosterRow) {
      roster.set(rosterKey(row.user_id, row.host_server_id, row.host_session_key, row.target_server_id, row.target_session_key), row);
    },
    dismiss(u: string, hs: string, hk: string, ts: string, tk: string) {
      roster.delete(rosterKey(u, hs, hk, ts, tk));
      dismissals.add(rosterKey(u, hs, hk, ts, tk));
    },
  };
}

describe('org-unit -> quick-collab subordinate department sync', () => {
  it('links same-server and cross-server subordinate department heads idempotently with department aliases and zero server_members SQL', async () => {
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
      resolveTarget: fake.resolveTarget,
      onHostUpdated: async (hostServerId, hostSessionKey, addedCount) => {
        broadcasted.push({ hostServerId, hostSessionKey, addedCount });
      },
    });
    expect(first.addedCount).toBe(2);
    expect(first.skippedMissing).toBe(1);
    expect(broadcasted).toEqual([{ hostServerId: 'srv_1', hostSessionKey: 'deck_chair_brain', addedCount: 2 }]);
    expect(fake.sqlLog.some((sql) => sql.includes('server_members'))).toBe(false);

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
      resolveTarget: fake.resolveTarget,
      onHostUpdated: async () => { throw new Error('should not broadcast on no-op'); },
    });
    expect(second.addedCount).toBe(0);

    // Syncable count is 0 while both valid departments are linked.
    expect(await countSyncableSubordinateOrgUnitsForHost(fake.db, {
      userId: 'u1',
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_chair_brain',
      now: 3500,
      resolveTarget: fake.resolveTarget,
      snapshot,
    })).toBe(0);

    // Manually removed subordinate department MUST NOT be resurrected or counted as syncable.
    fake.dismiss('u1', 'srv_1', 'deck_chair_brain', 'srv_1', 'deck_tech_brain');
    const third = await syncOrgUnitChildrenToParentQuickCollab(fake.db, {
      userId: 'u1',
      snapshot,
      now: 4000,
      resolveTarget: fake.resolveTarget,
    });
    expect(third.addedCount).toBe(0);
    expect(third.skippedDismissed).toBe(1);
    expect([...fake.roster.values()].some((r) => r.target_session_key === 'deck_tech_brain')).toBe(false);
    expect(await countSyncableSubordinateOrgUnitsForHost(fake.db, {
      userId: 'u1',
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_chair_brain',
      now: 4500,
      resolveTarget: fake.resolveTarget,
      snapshot,
    })).toBe(0);

    // Removing without dismissal makes the department syncable again (count === 1).
    fake.roster.delete('u1\0srv_1\0deck_chair_brain\0srv_2\0deck_ops_brain');
    expect(await countSyncableSubordinateOrgUnitsForHost(fake.db, {
      userId: 'u1',
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_chair_brain',
      now: 4600,
      resolveTarget: fake.resolveTarget,
      snapshot,
    })).toBe(1);

    // Enrichment map resolves subordinate department names cleanly for both local and cross-server rows.
    const namesMap = await getSubordinateOrgUnitNamesMap(fake.db, 'u1');
    expect(namesMap.get('srv_1\0deck_chair_brain\0srv_1\0deck_tech_brain')).toBe('技术与工具对接部');
    expect(namesMap.get('srv_1\0deck_chair_brain\0srv_2\0deck_ops_brain')).toBe('行政运营部');
    expect(collectSubordinateOrgUnitLinks(snapshot)).toHaveLength(3);
  });

  it('auto-links via orgUnitsRoutes write paths using authorizeQuickCollabSession without calling GET /agents first', async () => {
    const qcMod = await import('../src/routes/quick-collab.js');
    const orgMod = await import('../src/routes/org-units.js');

    const fake = makeFakeSyncDb({
      servers: [
        { id: 'srv_1', user_id: 'u1', name: 'MainNode' },
        { id: 'srv_2', user_id: 'u1', name: 'RemoteNode' },
      ],
      sessions: [
        { id: 's_chair', server_id: 'srv_1', name: 'deck_chair_brain', role: 'brain' },
        { id: 's_tech', server_id: 'srv_1', name: 'deck_tech_brain', role: 'brain' },
        { id: 's_ops', server_id: 'srv_2', name: 'deck_ops_brain', role: 'brain' },
        { id: 's_biz', server_id: 'srv_1', name: 'deck_biz_brain', role: 'brain' },
      ],
    });

    const authSpy = vi.spyOn(qcMod, 'authorizeQuickCollabSession').mockImplementation(
      async (_db, uid, tSrvId, tSessKey) => {
        const res = await fake.resolveTarget(fake.db, uid, tSrvId, tSessKey, 5000);
        if (!res.ok) {
          return { ok: false, status: 404, error: 'target_not_found', message: 'missing' };
        }
        return {
          ok: true,
          info: {
            access: { server: { id: tSrvId, name: tSrvId } },
            kind: 'main',
            sessionId: res.sessionId,
            sessionKey: tSessKey,
            sessionLabel: null,
            projectName: null,
            subLabel: null,
            parentSession: null,
            defaultName: tSessKey,
          },
        } as Awaited<ReturnType<typeof qcMod.authorizeQuickCollabSession>>;
      },
    );
    const broadcastSpy = vi.spyOn(qcMod, 'broadcastQuickCollabAgentsUpdated').mockResolvedValue(undefined);

    const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: fake.db } as unknown as Env;
      await next();
    });
    app.route('/api/org-units', orgMod.orgUnitsRoutes);

    const env = { DB: fake.db } as unknown as Env;

    try {
      // 1. batch-init creates group + 1 same-server department -> auto-links WITHOUT GET /agents!
      const batchRes = await app.request(`/api/org-units${ORG_UNIT_BATCH_INIT_SUBPATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          nodes: [
            { refId: 'g', kind: 'group', name: '董事长办公室', headServerId: 'srv_1', headSessionKey: 'deck_chair_brain' },
            { refId: 'd1', parentRefId: 'g', kind: 'department', name: '技术与工具对接部', headServerId: 'srv_1', headSessionKey: 'deck_tech_brain' },
          ],
        }),
      }, env);
      expect(batchRes.status).toBe(201);
      const batchBody = await batchRes.json() as { snapshot: OrgUnitTreeSnapshot };
      const groupId = batchBody.snapshot.units.find((u) => u.kind === 'group')!.id;
      expect(fake.roster.has('u1\0srv_1\0deck_chair_brain\0srv_1\0deck_tech_brain')).toBe(true);
      expect(authSpy).toHaveBeenCalled();
      expect(broadcastSpy).toHaveBeenCalledWith(fake.db, 'u1', 'srv_1', 'deck_chair_brain');

      // 2. POST / creates cross-server department -> auto-links cross-server row!
      const createRes = await app.request('/api/org-units', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          parentId: groupId,
          kind: 'department',
          name: '行政运营部',
          headServerId: 'srv_2',
          headSessionKey: 'deck_ops_brain',
        }),
      }, env);
      expect(createRes.status).toBe(201);
      expect(fake.roster.has('u1\0srv_1\0deck_chair_brain\0srv_2\0deck_ops_brain')).toBe(true);

      // 3. POST / creates department without head, then PATCH assigns head -> auto-links!
      const emptyDeptRes = await app.request('/api/org-units', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parentId: groupId, kind: 'department', name: '业务推进部' }),
      }, env);
      expect(emptyDeptRes.status).toBe(201);
      const emptyDeptId = ((await emptyDeptRes.json()) as { unit: OrgUnitRecord }).unit.id;
      expect(fake.roster.has('u1\0srv_1\0deck_chair_brain\0srv_1\0deck_biz_brain')).toBe(false);

      const patchRes = await app.request(`/api/org-units/${emptyDeptId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ headServerId: 'srv_1', headSessionKey: 'deck_biz_brain' }),
      }, env);
      expect(patchRes.status).toBe(200);
      expect(fake.roster.has('u1\0srv_1\0deck_chair_brain\0srv_1\0deck_biz_brain')).toBe(true);

      // 4. PUT /bindings keeps all linked cleanly & POST /sync-quick-collab works explicitly.
      const bindRes = await app.request(`/api/org-units${ORG_UNIT_BINDINGS_SUBPATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetType: 'session', targetKey: 'srv_1:deck_chair_brain', unitId: groupId }),
      }, env);
      expect(bindRes.status).toBe(200);

      fake.roster.delete('u1\0srv_1\0deck_chair_brain\0srv_1\0deck_biz_brain');
      const syncRes = await app.request(`/api/org-units${ORG_UNIT_SYNC_QUICK_COLLAB_SUBPATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostServerId: 'srv_1', hostSessionKey: 'deck_chair_brain' }),
      }, env);
      expect(syncRes.status).toBe(200);
      expect(await syncRes.json()).toMatchObject({ ok: true, addedCount: 1 });
      expect(fake.roster.has('u1\0srv_1\0deck_chair_brain\0srv_1\0deck_biz_brain')).toBe(true);
      expect(fake.sqlLog.some((sql) => sql.includes('server_members'))).toBe(false);
    } finally {
      authSpy.mockRestore();
      broadcastSpy.mockRestore();
    }
  });

  it('derives @部门名 effectiveAlias in GET /agents for pre-existing custom_alias=null rows and preserves user customAlias', async () => {
    const qcMod = await import('../src/routes/quick-collab.js');
    const units: OrgUnitRecord[] = [
      makeUnit({ id: 'u_group', kind: 'group', name: '董事长办公室', headServerId: 'srv_1', headSessionKey: 'deck_chair_brain' }),
      makeUnit({ id: 'u_tech', parentId: 'u_group', name: '技术与工具对接部', headServerId: 'srv_1', headSessionKey: 'deck_tech_brain', sortOrder: 1 }),
      makeUnit({ id: 'u_ops', parentId: 'u_group', name: '行政运营部', headServerId: 'srv_2', headSessionKey: 'deck_ops_brain', sortOrder: 2 }),
      makeUnit({ id: 'u_biz', parentId: 'u_group', name: '业务推进部', headServerId: 'srv_1', headSessionKey: 'deck_biz_brain', sortOrder: 3 }),
    ];
    const fake = makeFakeSyncDb({
      servers: [
        { id: 'srv_1', user_id: 'u1', name: 'MainNode' },
        { id: 'srv_2', user_id: 'u1', name: 'RemoteNode' },
      ],
      sessions: [
        { id: 's_chair', server_id: 'srv_1', name: 'deck_chair_brain', role: 'brain' },
        { id: 's_tech', server_id: 'srv_1', name: 'deck_tech_brain', role: 'brain', project_name: 'tech' },
        { id: 's_ops', server_id: 'srv_2', name: 'deck_ops_brain', role: 'brain', project_name: 'ops' },
        { id: 's_biz', server_id: 'srv_1', name: 'deck_biz_brain', role: 'brain', project_name: 'biz' },
      ],
      units,
    });

    // Simulate pre-existing rows created with custom_alias = null (e.g. same-project auto-sync),
    // one row with a user-customized alias, and one dismissed department.
    fake.seedRoster({
      id: 'qa_tech',
      user_id: 'u1',
      host_server_id: 'srv_1',
      host_session_key: 'deck_chair_brain',
      target_server_id: 'srv_1',
      target_session_key: 'deck_tech_brain',
      target_session_id: 's_tech',
      target_kind: 'main',
      custom_alias: null,
      sort_order: 0,
      created_at: 1000,
      updated_at: 1000,
    });
    fake.seedRoster({
      id: 'qa_ops',
      user_id: 'u1',
      host_server_id: 'srv_1',
      host_session_key: 'deck_chair_brain',
      target_server_id: 'srv_2',
      target_session_key: 'deck_ops_brain',
      target_session_id: 's_ops',
      target_kind: 'main',
      custom_alias: '我的行政总管',
      sort_order: 1,
      created_at: 1001,
      updated_at: 1001,
    });
    fake.dismiss('u1', 'srv_1', 'deck_chair_brain', 'srv_1', 'deck_biz_brain');

    const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: fake.db } as unknown as Env;
      await next();
    });
    app.route(QUICK_COLLAB_API_PATH, qcMod.quickCollabRoutes);

    const res = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv_1&hostSessionKey=deck_chair_brain`,
      { method: 'GET' },
      { DB: fake.db } as unknown as Env,
    );
    expect(res.status).toBe(200);
    const body = await res.json() as {
      agents: Array<{ targetSessionKey: string; customAlias: string | null; effectiveAlias: string; isSubordinateOrgUnit?: boolean; orgUnitName?: string }>;
      syncableSubDeptCount: number;
    };

    const tech = body.agents.find((a) => a.targetSessionKey === 'deck_tech_brain');
    const ops = body.agents.find((a) => a.targetSessionKey === 'deck_ops_brain');
    expect(tech).toMatchObject({
      customAlias: null,
      effectiveAlias: '技术与工具对接部',
      isSubordinateOrgUnit: true,
      orgUnitName: '技术与工具对接部',
    });
    expect(ops).toMatchObject({
      customAlias: '我的行政总管',
      effectiveAlias: '我的行政总管',
      isSubordinateOrgUnit: true,
      orgUnitName: '行政运营部',
    });
    // Dismissed department MUST NOT be resurrected or counted in syncableSubDeptCount.
    expect(body.agents.some((a) => a.targetSessionKey === 'deck_biz_brain')).toBe(false);
    expect(body.syncableSubDeptCount).toBe(0);

    // `@部门名` mention parsing resolves directly from the enriched effectiveAlias!
    const parsed = parseLeadingQuickCollabMentions('@技术与工具对接部 请汇总本周进展', body.agents.map((a) => ({
      serverId: a.targetSessionKey === 'deck_ops_brain' ? 'srv_2' : 'srv_1',
      sessionKey: a.targetSessionKey,
      effectiveAlias: a.effectiveAlias,
    })));
    expect(parsed.targets.map((t) => t.sessionKey)).toEqual(['deck_tech_brain']);
    expect(parsed.body).toBe('请汇总本周进展');
  });
});
