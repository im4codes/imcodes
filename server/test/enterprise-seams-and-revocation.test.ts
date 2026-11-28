import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { buildApp, setupWebSocketUpgrade } from '../src/index.js';
import {
  __setLoadedEnterpriseServerPluginForTests,
  markEnterpriseDrainRequested,
  resetEnterpriseDrainForTests,
} from '../src/enterprise-host.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { hashPassword, sha256Hex, signJwt } from '../src/security/crypto.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { AUTH_ERROR_CODES } from '../../shared/auth-error-codes.js';
import {
  CLIENT_CAPABILITIES_HEADER,
  DEFERRED_NATIVE_PASSWORD_CHANGE_CAPABILITY,
} from '../../shared/http-header-names.js';
import { COOKIE_SESSION } from '../../shared/cookie-names.js';
import { requireAuth } from '../src/security/authorization.js';
import { disableUserEndingSessionsTx, deleteUser } from '../src/db/queries.js';
import { revokeAllGuestLinksForOwnerTx } from '../src/services/remote-desktop-guest-links.js';
import { PushStreamHub, pushStreamHub } from '../src/services/push-stream-hub.js';
import {
  ACCOUNT_REVOCATION_CHANNEL,
  closeConnectionsOfInactiveUsers,
  evictStaleUserBrowserSockets,
  revokeAccountEverywhere,
} from '../src/ws/account-watch.js';
import { WsBridge } from '../src/ws/bridge.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';
import { remoteVoiceHub } from '../src/services/remote-voice-hub.js';
import {
  evictOnlyOfficeDocumentSessions,
  onlyofficeRoutes,
  signOnlyOfficeDocToken,
  verifyOnlyOfficeDocToken,
} from '../src/routes/onlyoffice.js';
import { resolveEffectiveDocumentAccess } from '../src/db/document-sharing.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

const SIGNING_KEY = 'enterprise-seams-test-signing-key-32-bytes!';
const ORIGIN = 'http://localhost:3000';

interface SimUser {
  id: string;
  username: string | null;
  password_hash: string | null;
  display_name: string | null;
  email: string | null;
  email_verified_at: number | null;
  password_must_change: boolean;
  is_admin: boolean;
  status: string;
  sessions_valid_after: number;
  created_at: number;
}

interface SimGuestLink {
  id: string;
  owner_user_id: string;
  host_id: string;
  state: string;
  revoked_at: number | null;
  authority_generation: number;
  expiry_revision: number;
  commit_revision: number;
  expires_at: number | null;
  use_policy: string;
  updated_at: number;
}

interface SimGuestSession {
  id: string;
  link_id: string | null;
  actor_kind: string;
  state: string;
  closed_at: number | null;
  updated_at: number;
}

function createEnterpriseTestDb(opts?: {
  migrations?: string[];
  teamsHasEnterpriseIdColumn?: boolean;
}) {
  const migrations = new Set<string>(opts?.migrations ?? []);
  const users = new Map<string, SimUser>();
  const apiKeys = new Map<string, { id: string; user_id: string; key_hash: string; label: string | null; revoked_at: number | null; grace_expires_at: number | null; created_at: number }>();
  const refreshTokens = new Map<string, { id: string; user_id: string; token_hash: string; family_id: string; used_at: number | null; expires_at: number; created_at: number }>();
  const authNonces = new Map<string, { nonce: string; user_id: string; key_id: string; expires_at: number }>();
  const servers = new Map<string, { id: string; user_id: string; name: string; node_role: string; revoked_at: number | null; token_hash: string; team_id: string | null }>();
  const teams = new Map<string, { id: string; name: string; owner_id: string; plan: string; enterprise_id?: string | null; created_at: number }>();
  const teamMembers = new Map<string, { team_id: string; user_id: string; role: string; joined_at: number }>();
  const teamInvites = new Map<string, { id: string; team_id: string; email: string | null; token: string; role: string; invited_by: string; used_at: number | null; expires_at: number; created_at: number }>();
  const machineGroups = new Map<string, { server_id: string; team_id: string; added_at: number }>();
  const cronJobs = new Map<string, { id: string; user_id: string; server_id: string; status: string; updated_at: number }>();
  const cronExecutions = new Map<string, { id: string; job_id: string; status: string; error: string | null; completed_at: number | null }>();
  const nativeRdSessions = new Map<string, { id: string; user_id: string; revoked_at: number | null }>();
  const guestLinks = new Map<string, SimGuestLink>();
  const guestSessions = new Map<string, SimGuestSession>();
  const guestOutbox: Array<Record<string, unknown>> = [];
  const docShares = new Map<string, Record<string, unknown>>();
  const pgNotifies: Array<{ channel: string; payload: string }> = [];
  const lockouts = new Map<string, { identity: string; failed_attempts: number; locked_until: number | null; last_attempt_at: number }>();
  const userPrefs = new Map<string, string>();
  const platformIds = new Map<string, { id: string; user_id: string; platform: string; external_id: string }>();

  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();

  const parseEeMax = () => {
    let maxEe = 0;
    let count = 0;
    let minEe: number | null = null;
    for (const name of migrations) {
      if (!name.startsWith('ee_')) continue;
      count += 1;
      const m = /^ee_(\d{3})_/.exec(name);
      const n = m ? Number.parseInt(m[1]!, 10) : 0;
      if (n > maxEe) maxEe = n;
      if (minEe === null || n < minEe) minEe = n;
    }
    return { ee_count: count, min_ee: minEe, max_ee: maxEe };
  };

  function makeExecutor(state: {
    users: typeof users;
    apiKeys: typeof apiKeys;
    refreshTokens: typeof refreshTokens;
    authNonces: typeof authNonces;
    servers: typeof servers;
    teams: typeof teams;
    teamMembers: typeof teamMembers;
    teamInvites: typeof teamInvites;
    machineGroups: typeof machineGroups;
    cronJobs: typeof cronJobs;
    cronExecutions: typeof cronExecutions;
    nativeRdSessions: typeof nativeRdSessions;
    guestLinks: typeof guestLinks;
    guestSessions: typeof guestSessions;
    guestOutbox: typeof guestOutbox;
    docShares: typeof docShares;
    pgNotifies: typeof pgNotifies;
  }): Database {
    const queryOne = async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = norm(sql);
      if (s.includes("to_regclass('_migrations')")) return { rel: '_migrations' } as T;
      if (s.includes("to_regclass('cron_jobs')")) return { rel: 'cron_jobs' } as T;
      if (s.includes("to_regclass('cron_executions')")) return { rel: 'cron_executions' } as T;
      if (s.includes("to_regclass('remote_desktop_guest_links')")) return { rel: 'remote_desktop_guest_links' } as T;
      if (s.includes("to_regclass('remote_desktop_native_sessions')")) return { rel: 'remote_desktop_native_sessions' } as T;
      if (s.includes('from _migrations')) return parseEeMax() as T;
      if (s.includes('pg_advisory_xact_lock')) return { pg_advisory_xact_lock: '' } as T;
      if (s.includes('information_schema.columns') && s.includes("table_name = 'teams'") && s.includes("column_name = 'enterprise_id'")) {
        return { exists: Boolean(opts?.teamsHasEnterpriseIdColumn) } as T;
      }
      if (s.includes('select enterprise_id from teams where id = $1')) {
        const t = state.teams.get(String(params[0]));
        return t ? { enterprise_id: t.enterprise_id ?? null } as T : null;
      }
      if (s.includes('select pg_notify')) {
        state.pgNotifies.push({ channel: String(params[0]), payload: String(params[1]) });
        return { pg_notify: '' } as T;
      }
      if (s.includes('from users') && s.includes('lower(email) = $1 and email_verified_at is not null')) {
        const email = String(params[0]).toLowerCase();
        for (const u of state.users.values()) {
          if (u.email?.toLowerCase() === email && u.email_verified_at !== null) return u as T;
        }
        return null;
      }
      if (s.includes('from users where lower(username) = $1') || s.includes('from users where username = $1')) {
        const uname = String(params[0]).toLowerCase();
        for (const u of state.users.values()) {
          if (u.username?.toLowerCase() === uname) return u as T;
        }
        return null;
      }
      if (s.includes('from users where id = $1')) {
        return (state.users.get(String(params[0])) ?? null) as T | null;
      }
      if (s.includes('select count(*)') && s.includes('from users') && s.includes('is_admin = true')) {
        let count = 0;
        for (const u of state.users.values()) {
          if (u.is_admin && u.status === 'active') count += 1;
        }
        return { cnt: count } as T;
      }
      if (s.includes('from api_keys') && s.includes('key_hash = $1')) {
        const hash = String(params[0]);
        for (const k of state.apiKeys.values()) {
          if (k.key_hash === hash && k.revoked_at === null) {
            const owner = state.users.get(k.user_id);
            return {
              id: k.id,
              user_id: k.user_id,
              user_status: owner?.status ?? null,
              password_must_change: owner?.password_must_change ?? false,
            } as T;
          }
        }
        return null;
      }
      if (s.includes('from refresh_tokens where token_hash = $1') && s.includes('update refresh_tokens')) {
        return null;
      }
      if (s.includes('update refresh_tokens set used_at = $1 where token_hash = $2')) {
        const now = Number(params[0]);
        for (const rt of state.refreshTokens.values()) {
          if (rt.token_hash === params[1] && rt.used_at === null && rt.expires_at > now) {
            rt.used_at = now;
            return rt as T;
          }
        }
        return null;
      }
      if (s.includes('from refresh_tokens where token_hash = $1')) {
        for (const rt of state.refreshTokens.values()) {
          if (rt.token_hash === params[0] && rt.used_at === null && rt.expires_at > Number(params[1])) return rt as T;
        }
        return null;
      }
      if (s.includes('from servers where id = $1')) {
        const srv = state.servers.get(String(params[0]));
        if (!srv) return null;
        if (s.includes('and user_id = $2') && srv.user_id !== params[1]) return null;
        if (s.includes('and node_role = $3') && srv.node_role !== params[2]) return null;
        if (s.includes('and revoked_at is null') && srv.revoked_at !== null) return null;
        const owner = state.users.get(srv.user_id);
        return { ...srv, owner_status: owner?.status ?? null } as T;
      }
      if (s.includes('from team_members tm join teams t')) {
        const tm = state.teamMembers.get(`${params[0]}:${params[1]}`);
        const team = state.teams.get(String(params[0]));
        if (!tm || !team) return null;
        if (s.includes("role in ('owner', 'admin')") && tm.role !== 'owner' && tm.role !== 'admin') return null;
        return { role: tm.role } as T;
      }
      if (s.includes('from team_members where team_id = $1 and user_id = $2')) {
        const tm = state.teamMembers.get(`${params[0]}:${params[1]}`);
        if (!tm) return null;
        if (s.includes("role in ('owner', 'admin')") && tm.role !== 'owner' && tm.role !== 'admin') return null;
        if (s.includes("role = 'owner'") && tm.role !== 'owner') return null;
        return { role: tm.role } as T;
      }
      if (s.includes('from teams where id = $1') && !s.startsWith('update')) {
        return (state.teams.get(String(params[0])) ?? null) as T | null;
      }
      if (s.includes('update teams set name = $2 where id = $1 returning id')) {
        const t = state.teams.get(String(params[0]));
        if (!t) return null;
        t.name = String(params[1]);
        return { id: t.id } as T;
      }
      if (s.includes('update team_invites set used_at = $1 where token = $2')) {
        for (const inv of state.teamInvites.values()) {
          if (inv.token === params[1] && inv.used_at === null) {
            if (s.includes('and team_id = $3') && inv.team_id !== params[2]) continue;
            inv.used_at = Number(params[0]);
            return inv as T;
          }
        }
        return null;
      }
      if (s.includes('from document_shares where server_id = $1 and share_token_hash = $2')) {
        for (const row of state.docShares.values()) {
          if (row.server_id === params[0] && row.share_token_hash === params[1]) return row as T;
        }
        return null;
      }
      if (s.includes('from document_shares where id = $1')) {
        return (state.docShares.get(String(params[0])) ?? null) as T | null;
      }
      if (s.includes('insert into remote_desktop_host_effect_sequences')) {
        return { sequence: state.guestOutbox.length + 1 } as T;
      }
      if (s.includes('insert into remote_desktop_guest_outbox')) {
        state.guestOutbox.push({ id: params[0], payload: params[8] });
        return { sequence: Number(params[6] ?? 1) } as T;
      }
      if (s.includes('from auth_lockout')) return (lockouts.get(String(params[0])) ?? null) as T | null;
      if (s.includes('from user_preferences')) {
        const v = userPrefs.get(`${params[0]}:${params[1]}`);
        return v !== undefined ? { value: v } as T : null;
      }
      if (s.includes('from platform_identities')) {
        for (const p of platformIds.values()) {
          if (p.platform === params[0] && p.external_id === params[1]) {
            return (state.users.get(p.user_id) ?? null) as T | null;
          }
        }
        return null;
      }
      return null;
    };

    const query = async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = norm(sql);
      if (s.includes('select u.id, u.sessions_valid_after from users u where u.id = any')) {
        const ids = (params[0] as string[]) ?? [];
        return ids.flatMap((id) => {
          const u = state.users.get(id);
          return u && u.status === 'active' && u.sessions_valid_after > 0
            ? [{ id: u.id, sessions_valid_after: u.sessions_valid_after }]
            : [];
        }) as T[];
      }
      if (s.includes('from users u where u.id = any') && s.includes("u.status = 'active'")) {
        const ids = (params[0] as string[]) ?? [];
        return ids.filter((id) => state.users.get(id)?.status === 'active').map((id) => ({ id })) as T[];
      }
      if (s.includes('from remote_desktop_guest_links') && s.includes("where owner_user_id = $1 and state = 'active'")) {
        return [...state.guestLinks.values()]
          .filter((l) => l.owner_user_id === params[0] && l.state === 'active')
          .sort((a, b) => a.id.localeCompare(b.id)) as T[];
      }
      if (s.includes('from remote_desktop_guest_sessions') && s.includes('where link_id = $1')) {
        return [...state.guestSessions.values()]
          .filter((sess) => sess.link_id === params[0] && (sess.state === 'admitting' || sess.state === 'active')) as T[];
      }
      if (s.includes('from machine_groups mg')) {
        const teamId = String(params[0]);
        return [...state.machineGroups.values()]
          .filter((mg) => mg.team_id === teamId && state.servers.get(mg.server_id)?.revoked_at === null)
          .map((mg) => ({ server_id: mg.server_id })) as T[];
      }
      if (s.includes('from servers where user_id = $1')) {
        return [...state.servers.values()].filter((sv) => sv.user_id === params[0]) as T[];
      }
      if (s.includes('from api_keys where id = any')) {
        const ids = new Set((params[0] as string[]) ?? []);
        return [...state.apiKeys.values()]
          .filter((k) => ids.has(k.id) && k.revoked_at !== null)
          .map((k) => ({ id: k.id })) as T[];
      }
      return [];
    };

    const execute = async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      const s = norm(sql);
      if (s.includes('select pg_notify')) {
        state.pgNotifies.push({ channel: String(params[0]), payload: String(params[1]) });
        return { changes: 0 };
      }
      if (s.startsWith('update users set status = $1, sessions_valid_after')) {
        const u = state.users.get(String(params[2]));
        if (!u) return { changes: 0 };
        u.status = String(params[0]);
        u.sessions_valid_after = Math.max(u.sessions_valid_after, Number(params[1]));
        return { changes: 1 };
      }
      if (s.startsWith('update users set status = $1 where id = $2')) {
        const u = state.users.get(String(params[1]));
        if (!u) return { changes: 0 };
        u.status = String(params[0]);
        return { changes: 1 };
      }
      if (s.includes('update users set password_hash') && s.includes('password_must_change = false')) {
        const u = state.users.get(String(params[1]));
        if (!u) return { changes: 0 };
        u.password_hash = String(params[0]);
        u.password_must_change = false;
        u.sessions_valid_after = Math.max(u.sessions_valid_after, Number(params[2]));
        return { changes: 1 };
      }
      if (s.startsWith('insert into api_keys')) {
        state.apiKeys.set(String(params[0]), {
          id: String(params[0]),
          user_id: String(params[1]),
          key_hash: String(params[2]),
          label: typeof params[3] === 'string' ? params[3] : null,
          revoked_at: null,
          grace_expires_at: null,
          created_at: Number(params[params.length - 1] ?? Date.now()),
        });
        return { changes: 1 };
      }
      if (s.startsWith('update api_keys set revoked_at = $1 where user_id = $2')) {
        let count = 0;
        for (const k of state.apiKeys.values()) {
          if (k.user_id === params[1] && k.revoked_at === null) {
            k.revoked_at = Number(params[0]);
            count += 1;
          }
        }
        return { changes: count };
      }
      if (s.startsWith('insert into refresh_tokens')) {
        state.refreshTokens.set(String(params[0]), {
          id: String(params[0]),
          user_id: String(params[1]),
          token_hash: String(params[2]),
          family_id: String(params[3]),
          used_at: null,
          expires_at: Number(params[4]),
          created_at: Number(params[5]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('update refresh_tokens set used_at = $1 where user_id = $2')) {
        let count = 0;
        for (const rt of state.refreshTokens.values()) {
          if (rt.user_id === params[1] && rt.used_at === null) {
            rt.used_at = Number(params[0]);
            count += 1;
          }
        }
        return { changes: count };
      }
      if (s.startsWith('delete from auth_nonces where user_id = $1')) {
        let count = 0;
        for (const [k, v] of state.authNonces.entries()) {
          if (v.user_id === params[0]) { state.authNonces.delete(k); count += 1; }
        }
        return { changes: count };
      }
      if (s.startsWith('update remote_desktop_native_sessions set revoked_at = $1')) {
        let count = 0;
        for (const sess of state.nativeRdSessions.values()) {
          if (sess.user_id === params[1] && sess.revoked_at === null) {
            sess.revoked_at = Number(params[0]);
            count += 1;
          }
        }
        return { changes: count };
      }
      if (s.startsWith("update cron_jobs set status = 'paused'")) {
        let count = 0;
        for (const j of state.cronJobs.values()) {
          if ((j.user_id === params[0]) && j.status === 'active') {
            j.status = 'paused';
            j.updated_at = Number(params[1]);
            count += 1;
          }
        }
        return { changes: count };
      }
      if (s.startsWith("update cron_executions set status = 'cancelled'")) {
        let count = 0;
        for (const e of state.cronExecutions.values()) {
          const j = state.cronJobs.get(e.job_id);
          if (j && j.user_id === params[0] && ['pending_dispatch', 'dispatching', 'sending'].includes(e.status)) {
            e.status = 'cancelled';
            e.error = 'account_disabled';
            e.completed_at = Number(params[1]);
            count += 1;
          }
        }
        return { changes: count };
      }
      if (s.startsWith("update remote_desktop_guest_links set state = 'revoked'")) {
        const l = state.guestLinks.get(String(params[0]));
        if (!l) return { changes: 0 };
        l.state = 'revoked';
        l.revoked_at = Number(params[1]);
        l.authority_generation += 1;
        l.commit_revision += 1;
        l.updated_at = Number(params[1]);
        return { changes: 1 };
      }
      if (s.startsWith("update remote_desktop_guest_sessions set state = 'closed'")) {
        let count = 0;
        for (const sess of state.guestSessions.values()) {
          if (sess.link_id === params[0] && (sess.state === 'admitting' || sess.state === 'active')) {
            sess.state = 'closed';
            sess.closed_at = Number(params[1]);
            sess.updated_at = Number(params[1]);
            count += 1;
          }
        }
        return { changes: count };
      }
      if (s.includes('insert into remote_desktop_guest_outbox')) {
        state.guestOutbox.push({ id: params[0], payload: params[1] });
        return { changes: 1 };
      }
      if (s.startsWith('insert into team_invites')) {
        state.teamInvites.set(String(params[0]), {
          id: String(params[0]),
          team_id: String(params[1]),
          email: params[2] ? String(params[2]) : null,
          token: String(params[3]),
          role: String(params[4]),
          invited_by: String(params[5]),
          used_at: null,
          expires_at: Number(params[6]),
          created_at: Number(params[7]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('insert into team_members')) {
        state.teamMembers.set(`${params[0]}:${params[1]}`, {
          team_id: String(params[0]),
          user_id: String(params[1]),
          role: String(params[2]),
          joined_at: Number(params[3]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('update team_members set role = $1')) {
        const tm = state.teamMembers.get(`${params[1]}:${params[2]}`);
        if (!tm) return { changes: 0 };
        tm.role = String(params[0]);
        return { changes: 1 };
      }
      if (s.startsWith('delete from team_members where team_id = $1 and user_id = $2')) {
        return { changes: state.teamMembers.delete(`${params[0]}:${params[1]}`) ? 1 : 0 };
      }
      if (s.startsWith('delete from teams where id = $1')) {
        return { changes: state.teams.delete(String(params[0])) ? 1 : 0 };
      }
      if (s.startsWith('insert into machine_groups')) {
        state.machineGroups.set(`${params[0]}:${params[1]}`, {
          server_id: String(params[0]),
          team_id: String(params[1]),
          added_at: Number(params[2]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('delete from machine_groups where server_id = $1 and team_id = $2')) {
        return { changes: state.machineGroups.delete(`${params[0]}:${params[1]}`) ? 1 : 0 };
      }
      if (s.startsWith('delete from users where id = $1')) {
        return { changes: state.users.delete(String(params[0])) ? 1 : 0 };
      }
      return { changes: 0 };
    };

    return { queryOne, query, execute, exec: async () => {}, close: async () => {} } as unknown as Database;
  }

  const rootExec = makeExecutor({
    users, apiKeys, refreshTokens, authNonces, servers, teams, teamMembers, teamInvites,
    machineGroups, cronJobs, cronExecutions, nativeRdSessions, guestLinks, guestSessions,
    guestOutbox, docShares, pgNotifies,
  });

  const db = {
    ...rootExec,
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
      // Snapshot/restore gives real atomic ROLLBACK verification in unit tests.
      const cloneMap = <K, V>(m: Map<K, V>) => new Map([...m.entries()].map(([k, v]) => [k, structuredClone(v)]));
      const snap = {
        users: cloneMap(users),
        apiKeys: cloneMap(apiKeys),
        refreshTokens: cloneMap(refreshTokens),
        authNonces: cloneMap(authNonces),
        servers: cloneMap(servers),
        teams: cloneMap(teams),
        teamMembers: cloneMap(teamMembers),
        teamInvites: cloneMap(teamInvites),
        machineGroups: cloneMap(machineGroups),
        cronJobs: cloneMap(cronJobs),
        cronExecutions: cloneMap(cronExecutions),
        nativeRdSessions: cloneMap(nativeRdSessions),
        guestLinks: cloneMap(guestLinks),
        guestSessions: cloneMap(guestSessions),
        guestOutbox: structuredClone(guestOutbox),
        docShares: cloneMap(docShares),
        pgNotifies: structuredClone(pgNotifies),
      };
      try {
        return await fn(rootExec);
      } catch (err) {
        const restoreMap = <K, V>(dst: Map<K, V>, src: Map<K, V>) => { dst.clear(); for (const [k, v] of src) dst.set(k, v); };
        restoreMap(users, snap.users);
        restoreMap(apiKeys, snap.apiKeys);
        restoreMap(refreshTokens, snap.refreshTokens);
        restoreMap(authNonces, snap.authNonces);
        restoreMap(servers, snap.servers);
        restoreMap(teams, snap.teams);
        restoreMap(teamMembers, snap.teamMembers);
        restoreMap(teamInvites, snap.teamInvites);
        restoreMap(machineGroups, snap.machineGroups);
        restoreMap(cronJobs, snap.cronJobs);
        restoreMap(cronExecutions, snap.cronExecutions);
        restoreMap(nativeRdSessions, snap.nativeRdSessions);
        restoreMap(guestLinks, snap.guestLinks);
        restoreMap(guestSessions, snap.guestSessions);
        guestOutbox.splice(0, guestOutbox.length, ...snap.guestOutbox);
        docShares.clear(); for (const [k, v] of snap.docShares) docShares.set(k, v);
        pgNotifies.splice(0, pgNotifies.length, ...snap.pgNotifies);
        throw err;
      }
    },
  } as unknown as Database;

  return {
    db,
    migrations,
    users,
    apiKeys,
    refreshTokens,
    authNonces,
    servers,
    teams,
    teamMembers,
    teamInvites,
    machineGroups,
    cronJobs,
    cronExecutions,
    nativeRdSessions,
    guestLinks,
    guestSessions,
    guestOutbox,
    docShares,
    pgNotifies,
    platformIds,
  };
}

function makeEnv(db: Database, extra?: Partial<Env>): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: SIGNING_KEY,
    BOT_ENCRYPTION_KEY: '0123456789abcdef'.repeat(2),
    SERVER_URL: ORIGIN,
    ALLOWED_ORIGINS: ORIGIN,
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'development',
    DATABASE_URL: '',
    EMAIL_AUTH_ENABLED: 'false',
    ...extra,
  };
}

describe('Enterprise Server Seams, Password Gate & Cross-Replica Revocation', () => {
  beforeEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    resetEnterpriseDrainForTests();
    pushStreamHub.stop();
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    resetEnterpriseDrainForTests();
    pushStreamHub.stop();
    vi.restoreAllMocks();
  });

  it('enforces password_must_change gate on HTTP + WS and implements safe native deferred API-key handover', async () => {
    const store = createEnterpriseTestDb();
    const passHash = await hashPassword('TempPass1!');
    store.users.set('u-must', {
      id: 'u-must',
      username: 'employee1',
      password_hash: passHash,
      display_name: 'Employee One',
      email: null,
      email_verified_at: null,
      password_must_change: true,
      is_admin: false,
      status: 'active',
      sessions_valid_after: 0,
      created_at: Date.now(),
    });
    store.servers.set('srv-1', {
      id: 'srv-1',
      user_id: 'u-must',
      name: 'host',
      node_role: NODE_ROLE.FULL,
      revoked_at: null,
      token_hash: sha256Hex('tok'),
      team_id: null,
    });

    const env = makeEnv(store.db);
    const app = buildApp(env);
    const optApp = new Hono<{ Bindings: Env }>();
    optApp.use('*', async (c, next) => { (c as unknown as { env: Env }).env = env; await next(); });
    optApp.get('/api/test-allow-pmc', requireAuth({ allowPasswordMustChange: true }), (c) => c.json({ ok: true }));

    // 1. Legacy native login without deferred capability returns 426 BEFORE minting keys/tokens
    const legacyNative = await app.request('/api/auth/password/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'employee1', password: 'TempPass1!', native: true }),
    });
    expect(legacyNative.status).toBe(426);
    expect(await legacyNative.json()).toEqual({ error: AUTH_ERROR_CODES.CLIENT_UPGRADE_REQUIRED });
    expect(store.apiKeys.size).toBe(0);
    expect(store.refreshTokens.size).toBe(0);

    // 2. Updated native login with capability gets short-lived accessToken ONLY (no apiKey / no refresh token)
    const capableNative = await app.request('/api/auth/password/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CLIENT_CAPABILITIES_HEADER]: DEFERRED_NATIVE_PASSWORD_CHANGE_CAPABILITY,
      },
      body: JSON.stringify({ username: 'employee1', password: 'TempPass1!', native: true }),
    });
    expect(capableNative.status).toBe(200);
    const loginBody = await capableNative.json() as {
      ok: boolean;
      passwordMustChange: boolean;
      accessToken: string;
      apiKey?: string;
      keyId?: string;
      refreshToken?: string;
    };
    expect(loginBody.passwordMustChange).toBe(true);
    expect(loginBody.accessToken).toBeTruthy();
    expect(loginBody.apiKey).toBeUndefined();
    expect(loginBody.refreshToken).toBeUndefined();
    expect(store.apiKeys.size).toBe(0);
    expect(store.refreshTokens.size).toBe(0);

    // 3. While password_must_change is true, only allowlisted routes & allowPasswordMustChange routes succeed
    const meRes = await app.request('/api/auth/user/me', {
      headers: { Authorization: `Bearer ${loginBody.accessToken}` },
    });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({ id: 'u-must', password_must_change: true });

    const optRes = await optApp.request('/api/test-allow-pmc', {
      headers: { Authorization: `Bearer ${loginBody.accessToken}` },
    });
    expect(optRes.status).toBe(200);

    const blockedPrefs = await app.request('/api/preferences/client_timezone', {
      headers: { Authorization: `Bearer ${loginBody.accessToken}` },
    });
    expect(blockedPrefs.status).toBe(403);
    expect(await blockedPrefs.json()).toEqual({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED });

    const blockedWsTicket = await app.request('/api/auth/ws-ticket', {
      method: 'POST',
      headers: { Authorization: `Bearer ${loginBody.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId: 'srv-1' }),
    });
    expect(blockedWsTicket.status).toBe(403);
    expect(await blockedWsTicket.json()).toEqual({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED });

    // WS upgrade must also deny users with password_must_change = true
    const wsTicket = signJwt({
      type: 'ws-ticket',
      sub: 'u-must',
      sid: 'srv-1',
      jti: 'jti-pmc-ws',
      iat: Math.floor(Date.now() / 1000),
      sva: 0,
    }, SIGNING_KEY, 30);
    const httpServer: HttpServer = createServer();
    setupWebSocketUpgrade(httpServer, env);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    try {
      const port = (httpServer.address() as { port: number }).port;
      const wsStatus = await new Promise<number | undefined>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-1/ws?ticket=${encodeURIComponent(wsTicket)}`, {
          headers: { Origin: ORIGIN },
        });
        ws.once('unexpected-response', (_req, res) => resolve(res.statusCode));
        ws.once('open', () => { ws.close(); resolve(101); });
      });
      expect(wsStatus).toBe(403);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }

    // 4. Native password/change clears flag, revokes temp accessToken epoch, emits PG notify, and mints durable apiKey
    const changeRes = await app.request('/api/auth/password/change', {
      method: 'POST',
      headers: { Authorization: `Bearer ${loginBody.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPassword: 'TempPass1!', newPassword: 'NewStrongPass2!', native: true }),
    });
    expect(changeRes.status).toBe(200);
    const changeBody = await changeRes.json() as { ok: true; apiKey: string; keyId: string; userId: string };
    expect(changeBody.ok).toBe(true);
    expect(changeBody.apiKey).toMatch(/^deck_/);
    expect(changeBody.keyId).toBeTruthy();
    expect(changeBody.userId).toBe('u-must');
    expect(store.users.get('u-must')?.password_must_change).toBe(false);
    expect(store.apiKeys.size).toBe(1);
    expect(store.pgNotifies.some((n) => n.channel === ACCOUNT_REVOCATION_CHANNEL && n.payload.includes('session_reset'))).toBe(true);

    // Old temporary accessToken is now revoked by sessions_valid_after
    const staleMe = await app.request('/api/auth/user/me', {
      headers: { Authorization: `Bearer ${loginBody.accessToken}` },
    });
    expect(staleMe.status).toBe(401);

    // New durable API key unlocks protected routes
    const unlockedPrefs = await app.request('/api/preferences/client_timezone', {
      headers: { Authorization: `Bearer ${changeBody.apiKey}` },
    });
    expect(unlockedPrefs.status).toBe(200);
  });

  it('handles @ login disambiguation, plugin enterprise info, external auth guard, and fail-closed in-TX 503 schema guards', async () => {
    const store = createEnterpriseTestDb({ migrations: ['ee_001_enterprise_core.sql'], teamsHasEnterpriseIdColumn: true });
    const passHash = await hashPassword('Secret123!');
    store.users.set('u-public', {
      id: 'u-public',
      username: 'alice_pub',
      password_hash: passHash,
      display_name: 'Alice Public',
      email: 'alice@acme',
      email_verified_at: Date.now(),
      password_must_change: false,
      is_admin: true,
      status: 'active',
      sessions_valid_after: 0,
      created_at: Date.now(),
    });
    store.users.set('u-ee', {
      id: 'u-ee',
      username: 'alice_ee',
      password_hash: passHash,
      display_name: 'Alice EE',
      email: null,
      email_verified_at: null,
      password_must_change: false,
      is_admin: false,
      status: 'active',
      sessions_valid_after: 0,
      created_at: Date.now(),
    });
    store.teams.set('team-1', { id: 'team-1', name: 'Ops', owner_id: 'u-public', plan: 'enterprise', enterprise_id: 'ent-1', created_at: Date.now() });
    store.teamMembers.set('team-1:u-public', { team_id: 'team-1', user_id: 'u-public', role: 'owner', joined_at: Date.now() });
    store.servers.set('srv-c', {
      id: 'srv-c',
      user_id: 'u-public',
      name: 'ctrl',
      node_role: NODE_ROLE.CONTROLLED,
      revoked_at: null,
      token_hash: sha256Hex('ctrl'),
      team_id: null,
    });

    const appNoPlugin = buildApp(makeEnv(store.db));
    const adminJwt = signJwt({ sub: 'u-public', type: ACCOUNT_SESSION_JWT_TYPE, iat: Math.floor(Date.now() / 1000) }, SIGNING_KEY, 3600);

    // Without plugin while max_ee > 0: @ login, team mutation, admin mutation, desk-binding fail closed 503 + rollback
    const eeLoginNoPlugin = await appNoPlugin.request('/api/auth/password/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob@acme', password: 'Secret123!' }),
    });
    expect(eeLoginNoPlugin.status).toBe(503);
    expect(await eeLoginNoPlugin.json()).toEqual({ error: 'enterprise_plugin_required' });

    const teamRename503 = await appNoPlugin.request('/api/team/team-1', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ShouldRollback' }),
    });
    expect(teamRename503.status).toBe(503);
    expect(store.teams.get('team-1')?.name).toBe('Ops');

    const disable503 = await appNoPlugin.request('/api/admin/users/u-ee/disable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminJwt}` },
    });
    expect(disable503.status).toBe(503);
    expect(store.users.get('u-ee')?.status).toBe('active');

    const desk503 = await appNoPlugin.request('/api/machines/desk-binding?serverId=srv-c', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ teamId: 'team-1', member: true }),
    });
    expect(desk503.status).toBe(503);
    expect(store.machineGroups.size).toBe(0);

    // With compatible plugin: verify @ disambiguation, canUserSelfDelete, desk binding deny + rollback, and registerRoutes
    const plugin: EnterpriseServerPlugin = {
      name: 'test-ee',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 2 },
      resolveLoginUser: async (_db, identifier) => (identifier === 'bob@acme' ? (store.users.get('u-ee') as never) : null),
      getUserEnterpriseInfo: async (_db, uid) => uid === 'u-ee'
        ? { enterpriseId: 'ent-1', enterpriseName: 'Acme Corp', slug: 'acme', role: 'member' }
        : null,
      canUserSelfDelete: async (_db, uid) => uid !== 'u-ee',
      canUseExternalAuth: async (_db, uid) => uid !== 'u-ee',
      applyMachineDeskBindingInTx: async (_tx, ctx) => ctx.teamEnterpriseId === 'ent-1'
        ? { allowed: false, status: 403, error: 'enterprise_desk_forbidden' }
        : { allowed: true },
      handleTeamMutation: async () => ({ outcome: 'passthrough' }),
      handleAdminUserAction: async () => ({ outcome: 'passthrough' }),
      registerRoutes: (honoApp) => {
        honoApp.get('/api/enterprise/ping', (c) => c.json({ ok: true, plugin: 'test-ee' }));
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);
    const appWithPlugin = buildApp(makeEnv(store.db));

    expect((await appWithPlugin.request('/api/enterprise/ping')).status).toBe(200);
    expect((await appWithPlugin.request('/readyz')).status).toBe(200);
    markEnterpriseDrainRequested();
    expect((await appWithPlugin.request('/readyz')).status).toBe(503);
    expect((await appWithPlugin.request('/health')).status).toBe(200);

    const eeLoginOk = await appWithPlugin.request('/api/auth/password/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob@acme', password: 'Secret123!' }),
    });
    expect(eeLoginOk.status).toBe(200);
    const eeToken = (await eeLoginOk.json() as { accessToken: string }).accessToken;

    const eeMe = await appWithPlugin.request('/api/auth/user/me', { headers: { Authorization: `Bearer ${eeToken}` } });
    expect(eeMe.status).toBe(200);
    expect(await eeMe.json()).toMatchObject({
      id: 'u-ee',
      enterprise: { enterpriseId: 'ent-1', slug: 'acme', role: 'member' },
    });

    const delDenied = await appWithPlugin.request('/api/auth/user/me', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${eeToken}` },
    });
    expect(delDenied.status).toBe(403);
    expect(await delDenied.json()).toEqual({ error: AUTH_ERROR_CODES.ENTERPRISE_MANAGED_AUTH });

    const deskDenied = await appWithPlugin.request('/api/machines/desk-binding?serverId=srv-c', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ teamId: 'team-1', member: true }),
    });
    expect(deskDenied.status).toBe(403);
    expect(await deskDenied.json()).toEqual({ error: 'enterprise_desk_forbidden' });
    expect(store.machineGroups.size).toBe(0);
  });

  it('disableUserEndingSessionsTx revokes user sessions, cron, guest links (honoring 073 CHECK) while preserving anonymous guest sessions', async () => {
    const store = createEnterpriseTestDb();
    const now = Date.now();
    store.users.set('u-target', {
      id: 'u-target', username: 'victim', password_hash: 'h', display_name: 'Victim',
      email: null, email_verified_at: null, password_must_change: false, is_admin: false,
      status: 'active', sessions_valid_after: 0, created_at: now,
    });
    store.apiKeys.set('k1', { id: 'k1', user_id: 'u-target', key_hash: 'kh1', label: null, revoked_at: null, grace_expires_at: null, created_at: now });
    store.refreshTokens.set('r1', { id: 'r1', user_id: 'u-target', token_hash: 'rh1', family_id: 'f1', used_at: null, expires_at: now + 60_000, created_at: now });
    store.authNonces.set('n1', { nonce: 'n1', user_id: 'u-target', key_id: 'k1', expires_at: now + 60_000 });
    store.nativeRdSessions.set('rdn1', { id: 'rdn1', user_id: 'u-target', revoked_at: null });
    store.cronJobs.set('cj1', { id: 'cj1', user_id: 'u-target', server_id: 's1', status: 'active', updated_at: now });
    store.cronExecutions.set('ce1', { id: 'ce1', job_id: 'cj1', status: 'sending', error: null, completed_at: null });

    store.guestLinks.set('gl-owned', {
      id: 'gl-owned', owner_user_id: 'u-target', host_id: 'host-1', state: 'active', revoked_at: null,
      authority_generation: 1, expiry_revision: 1, commit_revision: 1, expires_at: null, use_policy: 'single', updated_at: now,
    });
    store.guestLinks.set('gl-other', {
      id: 'gl-other', owner_user_id: 'u-other', host_id: 'host-1', state: 'active', revoked_at: null,
      authority_generation: 1, expiry_revision: 1, commit_revision: 1, expires_at: null, use_policy: 'single', updated_at: now,
    });
    store.guestSessions.set('gs-owned', { id: 'gs-owned', link_id: 'gl-owned', actor_kind: 'guest_link', state: 'active', closed_at: null, updated_at: now });
    store.guestSessions.set('gs-anon', { id: 'gs-anon', link_id: null, actor_kind: 'node_password', state: 'active', closed_at: null, updated_at: now });

    const res = await store.db.transaction((tx) => disableUserEndingSessionsTx(tx, 'u-target', now + 50));
    expect(res.guestLinksRevoked).toBe(1);
    expect(store.guestOutbox.length).toBe(1);
    expect(store.users.get('u-target')?.status).toBe('disabled');
    expect(store.users.get('u-target')?.sessions_valid_after).toBeGreaterThan(now);
    expect(store.apiKeys.get('k1')?.revoked_at).toBe(now + 50);
    expect(store.refreshTokens.get('r1')?.used_at).toBe(now + 50);
    expect(store.authNonces.size).toBe(0);
    expect(store.nativeRdSessions.get('rdn1')?.revoked_at).toBe(now + 50);
    expect(store.cronJobs.get('cj1')?.status).toBe('paused');
    expect(store.cronExecutions.get('ce1')?.status).toBe('cancelled');

    const ownedLink = store.guestLinks.get('gl-owned')!;
    expect(ownedLink.state).toBe('revoked');
    expect(ownedLink.revoked_at).toBe(now + 50);
    expect(ownedLink.authority_generation).toBe(2);
    expect(store.guestSessions.get('gs-owned')?.state).toBe('closed');
    // Unrelated owner link & anonymous node_password session remain untouched!
    expect(store.guestLinks.get('gl-other')?.state).toBe('active');
    expect(store.guestSessions.get('gs-anon')?.state).toBe('active');
    expect(store.pgNotifies.some((n) => n.channel === ACCOUNT_REVOCATION_CHANNEL && n.payload.includes('u-target'))).toBe(true);

    // Direct call to revokeAllGuestLinksForOwnerTx returns 0 on idempotent second call
    const second = await store.db.transaction((tx) => revokeAllGuestLinksForOwnerTx(tx, 'u-target', now + 60));
    expect(second.linksRevoked).toBe(0);

    // Transactional deleteUser works inside db.transaction cleanly
    await deleteUser(store.db, 'u-target');
    expect(store.users.has('u-target')).toBe(false);
  });

  it('evicts SSE PushStreamHub on session reset, closes connections unconditionally regardless of EMAIL_AUTH_ENABLED, and checks ONLYOFFICE sva + magic_invite + drop', async () => {
    const hub = new PushStreamHub();
    const closeOld = vi.fn();
    const closeNew = vi.fn();
    const closeOther = vi.fn();
    hub.subscribe('u1', { send: () => true, close: closeOld, sessionEpoch: 100 });
    hub.subscribe('u1', { send: () => true, close: closeNew, sessionEpoch: 500 });
    hub.subscribe('u2', { send: () => true, close: closeOther, sessionEpoch: 100 });

    const closed = hub.closeSubscriptionsForSessionReset(new Map([['u1', 300]]));
    expect(closed).toBe(1);
    expect(closeOld).toHaveBeenCalledTimes(1);
    expect(closeNew).not.toHaveBeenCalled();
    expect(closeOther).not.toHaveBeenCalled();

    // Global pushStreamHub + revokeAccountEverywhere + closeConnectionsOfInactiveUsers even when emailAuthEnabled: false
    const store = createEnterpriseTestDb();
    store.users.set('u1', {
      id: 'u1', username: 'u1', password_hash: 'h', display_name: 'U1',
      email: null, email_verified_at: null, password_must_change: false, is_admin: false,
      status: 'active', sessions_valid_after: 500, created_at: 1,
    });
    const closeSseStale = vi.fn();
    pushStreamHub.subscribe('u1', { send: () => true, close: closeSseStale, sessionEpoch: 100 });
    const watchRes = await closeConnectionsOfInactiveUsers(store.db, [], { emailAuthEnabled: false });
    expect(watchRes.browserSockets).toBe(1);
    expect(closeSseStale).toHaveBeenCalledTimes(1);

    const closeAllSse = vi.fn();
    pushStreamHub.subscribe('u1', { send: () => true, close: closeAllSse, sessionEpoch: 500 });
    await revokeAccountEverywhere(store.db, 'u1', { kind: 'disable' });
    expect(closeAllSse).toHaveBeenCalledTimes(1);
    expect(store.pgNotifies.some((n) => n.channel === ACCOUNT_REVOCATION_CHANNEL && n.payload.includes('"disable"'))).toBe(true);
    expect(evictStaleUserBrowserSockets('u1', 600, [] as Iterable<WsBridge>)).toBe(0);
    expect(typeof globalTaskHub.closeInactiveUserSockets).toBe('function');
    expect(typeof remoteVoiceHub.closeInactiveUserSockets).toBe('function');

    // ONLYOFFICE sva claim verification + magic_invite active user check + CommandService drop helper
    const docToken = signOnlyOfficeDocToken({
      serverId: 'srv-1',
      path: '/docs/a.docx',
      actorId: 'u1',
      actorName: 'U1',
      role: 'viewer',
      allowDownload: true,
      shareId: null,
      userId: 'u1',
      sva: 100,
    }, SIGNING_KEY);
    const verifiedClaims = verifyOnlyOfficeDocToken(docToken, SIGNING_KEY);
    expect(verifiedClaims?.sva).toBe(100);

    // Server /onlyoffice/file/:token rejects claims with stale sva (u1 sessions_valid_after is 500 > 100)
    const ooRes = await onlyofficeRoutes.request(`/onlyoffice/file/${docToken}`, {}, makeEnv(store.db));
    expect(ooRes.status).toBe(403);
    expect(await ooRes.json()).toEqual({ error: 'share_revoked_or_expired' });

    // Magic invite redeemed user disabled -> denied
    store.servers.set('srv-1', {
      id: 'srv-1', user_id: 'owner-1', name: 'host', node_role: NODE_ROLE.FULL, revoked_at: null, token_hash: 'th', team_id: null,
    });
    store.users.set('owner-1', {
      id: 'owner-1', username: 'owner', password_hash: 'h', display_name: 'Owner',
      email: null, email_verified_at: null, password_must_change: false, is_admin: false,
      status: 'active', sessions_valid_after: 0, created_at: 1,
    });
    store.users.set('extusr_disabled', {
      id: 'extusr_disabled', username: null, password_hash: null, display_name: 'Guest',
      email: null, email_verified_at: null, password_must_change: false, is_admin: false,
      status: 'disabled', sessions_valid_after: 0, created_at: 1,
    });
    store.docShares.set('sh-magic', {
      id: 'sh-magic',
      server_id: 'srv-1',
      share_token_hash: sha256Hex('raw-magic-token'),
      share_mode: 'magic_invite',
      redeemed_at: 100,
      redeemed_by_user_id: 'extusr_disabled',
      revoked_at: null,
      expires_at: null,
      target_kind: 'file',
      target_path: '/docs/a.docx',
      role: 'viewer',
      allow_download: true,
      device_lock_enabled: false,
      access_code_hash: null,
      target_user_id: 'extusr_disabled',
    });
    const magicRes = await resolveEffectiveDocumentAccess(store.db, {
      serverId: 'srv-1',
      userId: 'extusr_disabled',
      externalShareToken: 'raw-magic-token',
      filePath: '/docs/a.docx',
    });
    expect(magicRes.allowed).toBe(false);
    expect(magicRes.reason).toBe('user_inactive');

    // ONLYOFFICE CommandService drop helper
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: 0 }), { status: 200 }));
    const dropOk = await evictOnlyOfficeDocumentSessions({
      ONLYOFFICE_ENABLED: 'true',
      ONLYOFFICE_INTERNAL_URL: 'http://onlyoffice.internal:80',
      ONLYOFFICE_JWT_SECRET: 'oo-secret',
      JWT_SIGNING_KEY: SIGNING_KEY,
    }, 'doc-key-1', ['u1']);
    expect(dropOk).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('http://onlyoffice.internal:80/coauthoring/CommandService.ashx');
  });
});
