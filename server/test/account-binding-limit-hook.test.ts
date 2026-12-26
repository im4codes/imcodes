import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import {
  MIGRATIONS_ADVISORY_SHARED_LOCK_SQL,
} from '../src/db/migrate.js';
import type {
  EnterpriseAccountBindingLimitContext,
  EnterprisePolicyDecision,
  EnterpriseServerPlugin,
} from '../src/enterprise-contract.js';
import {
  ENTERPRISE_SCHEMA_GUARD_ERRORS,
  EnterpriseSchemaGuardError,
  __setLoadedEnterpriseServerPluginForTests,
  checkEnterpriseAccountBindingLimitInTx,
} from '../src/enterprise-host.js';
import { bindRoutes } from '../src/routes/bind.js';
import { createEnrollRoutes } from '../src/routes/enroll.js';
import { qrAuthRoutes } from '../src/routes/qr-auth.js';
import { createArtifactCatalog } from '../src/services/controlled-node-artifact-catalog.js';
import {
  ANONYMOUS_USER_ID,
  QR_AUTH_MODE,
  QR_AUTH_STATUS,
  SERVER_CLAIM_STATE,
} from '../../shared/anonymous-qr-auth.js';
import { EXPECTED_USER_ID_HEADER } from '../../shared/http-header-names.js';
import { controlledNodeArtifactFilename } from '../../shared/controlled-node-artifacts.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { activeUserAnswer } from './helpers/user-status.js';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

const USER_ID = 'user-binding-1';
const API_KEY = 'deck_11111111111111111111111111111111';
const KEY_ID = 'key-binding-1';
const ENCRYPTION_KEY = 'abcdef0123456789'.repeat(2);
const JWT_KEY = 'test-signing-key-32chars-padding!!';

const DENY_DECISION: EnterprisePolicyDecision = {
  allowed: false,
  status: 403,
  error: 'account_binding_limit_reached',
  reason: 'limit_exceeded',
};

interface MemServer {
  id: string;
  user_id: string;
  team_id: string | null;
  name: string;
  display_name: string | null;
  ref_name: string | null;
  node_id: string | null;
  token_hash: string;
  node_role: string;
  os: string | null;
  arch: string | null;
  abi_profile: string | null;
  host_server_id: string | null;
  bound_with_key_id: string | null;
  claim_state: string;
  anonymous_expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

interface MemPendingBind {
  code: string;
  user_id: string;
  server_name: string;
  expires_at: number;
  created_at: number;
}

interface MemEnrollment {
  id: string;
  ticket_hash: string;
  code_hash: string;
  owner_user_id: string;
  os: string;
  arch: string;
  artifact_sha256: string;
  encrypted_code: string;
  encrypted_ticket: string | null;
  encrypted_group_ticket: string | null;
  encrypted_desktop_ticket: string | null;
  delivery: string;
  consumed_count: number;
  max_consumes: number | null;
  ticket_expires_at: number | null;
  expires_at: number | null;
  reusable: boolean;
  revoked_at: number | null;
  used_at: number | null;
  redeemed_server_id: string | null;
  install_id: string | null;
  node_token_hash: string | null;
  host_server_id: string | null;
  target_team_id: string | null;
  abi_profile: string;
  abi_variants: Record<string, string>;
  created_at: number;
}

interface MemEnrollmentInstall {
  enrollment_id: string;
  install_id: string;
  node_token_hash: string;
  redeemed_server_id: string;
  created_at: number;
}

interface MemQrSession {
  id: string;
  secret_hash: string;
  poll_secret_hash: string;
  mode: string;
  target_server_id: string | null;
  expected_claim_state: string | null;
  status: string;
  claimed_by_user_id: string | null;
  claimed_team_id: string | null;
  device_label: string | null;
  login_exchange_hash: string | null;
  expires_at: number;
  confirmed_at: number | null;
  consumed_at: number | null;
  exchanged_at: number | null;
}

interface MemHost {
  id: string;
  owner_user_id: string;
  updated_at: number;
}

interface MemEndpoint {
  server_id: string;
  host_id: string;
  owner_user_id: string;
  endpoint_role: string;
  linked_at: number;
}

interface MemTeamMember {
  team_id: string;
  user_id: string;
  role: string;
}

interface MemState {
  servers: MemServer[];
  pendingBinds: MemPendingBind[];
  enrollments: MemEnrollment[];
  enrollmentInstalls: MemEnrollmentInstall[];
  qrSessions: MemQrSession[];
  hosts: MemHost[];
  endpoints: MemEndpoint[];
  teams: Array<{ id: string; name: string }>;
  teamMembers: MemTeamMember[];
  audits: Array<{ userId: string; action: string; details: unknown }>;
  maxEeMigration: number;
  sqlLog: string[];
}

function createInitialState(): MemState {
  return {
    servers: [],
    pendingBinds: [],
    enrollments: [],
    enrollmentInstalls: [],
    qrSessions: [],
    hosts: [],
    endpoints: [],
    teams: [],
    teamMembers: [],
    audits: [],
    maxEeMigration: 1,
    sqlLog: [],
  };
}

function createMemDb(state: MemState): Database {
  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();

  const makeRunner = (sRef: MemState): Database => ({
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      sRef.sqlLog.push(sql);
      const s = norm(sql);
      if (sql === MIGRATIONS_ADVISORY_SHARED_LOCK_SQL) {
        return { acquired: true } as T;
      }
      if (s.includes("to_regclass('_migrations')")) {
        return { rel: '_migrations', has_status: true } as T;
      }
      if (s.includes('from _migrations')) {
        const eeCount = sRef.maxEeMigration > 0 ? 1 : 0;
        return {
          ee_count: eeCount,
          dirty_ee_count: 0,
          min_ee: eeCount > 0 ? sRef.maxEeMigration : null,
          max_ee: sRef.maxEeMigration,
        } as T;
      }
      {
        const activeUser = activeUserAnswer(sql);
        if (activeUser) return activeUser as T;
      }
      if (s.includes('pg_advisory_xact_lock')) {
        return { locked: '' } as T;
      }
      if (s.includes('from api_keys')) {
        if (params[0] === sha(API_KEY)) {
          return { id: KEY_ID, user_id: USER_ID, user_status: 'active' } as T;
        }
        return null;
      }
      if (s.includes('select status, sessions_valid_after from users') || s.includes('select status from users')) {
        const uid = String(params[0]);
        if (uid === USER_ID) {
          return { id: uid, status: 'active', is_admin: false, sessions_valid_after: 0 } as T;
        }
        return null;
      }
      if (s.includes('from information_schema.columns')) {
        return { exists: false } as T;
      }
      if (s.includes('from teams where id = $1')) {
        const team = sRef.teams.find((t) => t.id === params[0]);
        return (team ? { id: team.id } : null) as T | null;
      }
      if (s.includes('from team_members')) {
        const row = sRef.teamMembers.find((m) => m.team_id === params[0] && m.user_id === params[1]);
        if (!row) return null;
        if (s.includes("in ('owner', 'admin')") && row.role !== 'owner' && row.role !== 'admin') {
          return null;
        }
        return { role: row.role } as T;
      }
      if (s.includes('controlled_node_target_group_rollout') || s.includes('target_group_redeem_ready')) {
        return { target_group_redeem_ready: true, updated_at: 1 } as T;
      }
      if (s.startsWith('insert into controlled_node_enrollments_v2')) {
        const row: MemEnrollment = {
          id: `enr-${sRef.enrollments.length + 1}`,
          ticket_hash: String(params[0]),
          code_hash: String(params[1]),
          owner_user_id: String(params[2]),
          os: String(params[3]),
          arch: String(params[4]),
          artifact_sha256: String(params[5]),
          encrypted_code: String(params[6]),
          encrypted_ticket: null,
          encrypted_group_ticket: null,
          encrypted_desktop_ticket: null,
          delivery: String(params[7]),
          consumed_count: 0,
          max_consumes: (params[8] as number | null) ?? null,
          ticket_expires_at: (params[9] as number | null) ?? null,
          expires_at: null,
          reusable: true,
          revoked_at: null,
          used_at: null,
          redeemed_server_id: null,
          install_id: null,
          node_token_hash: null,
          host_server_id: (params[11] as string | null) ?? null,
          target_team_id: (params[15] as string | null) ?? null,
          abi_profile: String(params[13] ?? 'edge'),
          abi_variants: {},
          created_at: Number(params[10] ?? Date.now()),
        };
        sRef.enrollments.push(row);
        return {
          id: row.id,
          ticket_hash: row.ticket_hash,
          issued_encrypted_ticket: null,
          encrypted_code: row.encrypted_code,
        } as T;
      }
      if (s.includes('from controlled_node_enrollments_v2') && s.includes('where e.code_hash = $1')) {
        const row = sRef.enrollments.find((e) => e.code_hash === params[0]);
        if (!row) return null;
        const install = sRef.enrollmentInstalls.find(
          (i) => i.enrollment_id === row.id && i.install_id === params[1],
        );
        const srv = install ? sRef.servers.find((sv) => sv.id === install.redeemed_server_id) : undefined;
        const reusedTokenPresent = sRef.enrollmentInstalls.some(
          (i) => i.enrollment_id === row.id && i.node_token_hash === params[2],
        );
        return {
          ...row,
          existing_node_token_hash: install && srv ? install.node_token_hash : null,
          existing_redeemed_server_id: install && srv ? install.redeemed_server_id : null,
          existing_node_id: srv ? srv.node_id : null,
          existing_ref_name: srv ? srv.ref_name : null,
          existing_display_name: srv ? srv.display_name : null,
          existing_abi_profile: srv ? srv.abi_profile : null,
          existing_server_revoked_at: srv ? srv.revoked_at : null,
          existing_server_token_hash: srv ? srv.token_hash : null,
          reused_token_present: reusedTokenPresent,
        } as T;
      }
      if (s.includes('from controlled_node_enrollments_v2') && s.includes('where code_hash = $1')) {
        const row = sRef.enrollments.find((e) => e.code_hash === params[0]);
        return (row ? { ...row } : null) as T | null;
      }
      if (s.includes('from controlled_node_enrollment_installs')) {
        if (s.includes('node_token_hash = $2')) {
          const hit = sRef.enrollmentInstalls.find(
            (i) => i.enrollment_id === params[0] && i.node_token_hash === params[1],
          );
          return (hit ? { present: 1 } : null) as T | null;
        }
        const install = sRef.enrollmentInstalls.find(
          (i) => i.enrollment_id === params[0] && i.install_id === params[1],
        );
        if (!install) return null;
        const srv = sRef.servers.find((sv) => sv.id === install.redeemed_server_id);
        if (!srv) return null;
        return {
          node_token_hash: install.node_token_hash,
          redeemed_server_id: install.redeemed_server_id,
          node_id: srv.node_id,
          ref_name: srv.ref_name,
          display_name: srv.display_name,
          abi_profile: srv.abi_profile,
          server_revoked_at: srv.revoked_at,
          server_token_hash: srv.token_hash,
        } as T;
      }
      if (s.includes('from pending_binds where code = $1')) {
        const idx = sRef.pendingBinds.findIndex(
          (pb) => pb.code === params[0] && pb.expires_at > Number(params[1]),
        );
        if (idx === -1) return null;
        const row = sRef.pendingBinds[idx];
        if (s.startsWith('delete from pending_binds')) {
          sRef.pendingBinds.splice(idx, 1);
        }
        return { code: row.code, user_id: row.user_id, server_name: row.server_name } as T;
      }
      if (s.includes('from qr_auth_sessions where id = $1')) {
        const row = sRef.qrSessions.find((q) => q.id === params[0]);
        return (row ? { ...row } : null) as T | null;
      }
      if (s.startsWith('delete from remote_desktop_host_endpoints')) {
        const idx = sRef.endpoints.findIndex((e) => e.server_id === params[0]);
        if (idx === -1) return null;
        const [removed] = sRef.endpoints.splice(idx, 1);
        return {
          host_id: removed.host_id,
          endpoint_role: removed.endpoint_role,
          linked_at: removed.linked_at,
        } as T;
      }
      if (s.includes('from remote_desktop_host_endpoints e')) {
        const ep = sRef.endpoints.find((e) => e.server_id === params[0]);
        return (ep ? { public_id: '9876543210' } : null) as T | null;
      }
      if (s.startsWith('update servers set user_id = $2')) {
        const srv = sRef.servers.find(
          (sv) =>
            sv.id === params[0]
            && sv.claim_state === params[5]
            && sv.user_id === params[6]
            && sv.revoked_at == null,
        );
        if (!srv) return null;
        srv.user_id = String(params[1]);
        srv.team_id = (params[2] as string | null) ?? null;
        srv.name = String(params[3]);
        srv.display_name = String(params[3]);
        srv.claim_state = String(params[4]);
        srv.anonymous_expires_at = null;
        return { id: srv.id, name: srv.name, node_id: srv.node_id } as T;
      }
      if (s.startsWith('insert into servers')) {
        const stripped = sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ');
        const colMatch = /insert into servers\s*\(([^)]+)\)\s*values/i.exec(stripped);
        const cols = colMatch ? colMatch[1].split(',').map((c) => c.trim().toLowerCase()) : [];
        const valSection = stripped.slice(stripped.toLowerCase().indexOf('values'));
        const tupleMatch = /\(([^)]+)\)/i.exec(valSection);
        const valTokens = tupleMatch ? tupleMatch[1].split(',').map((v) => v.trim()) : [];
        const rowMap: Record<string, unknown> = {};
        let pIdx = 0;
        cols.forEach((col, i) => {
          const tok = valTokens[i] ?? '';
          if (tok.startsWith('$')) {
            rowMap[col] = params[pIdx++];
          } else if (/^'.*'$/.test(tok)) {
            rowMap[col] = tok.slice(1, -1);
          } else if (tok === 'null') {
            rowMap[col] = null;
          }
        });
        const srv: MemServer = {
          id: String(rowMap.id ?? ''),
          user_id: String(rowMap.user_id ?? ''),
          team_id: (rowMap.team_id as string | null) ?? null,
          name: String(rowMap.name ?? ''),
          display_name: (rowMap.display_name as string | null) ?? String(rowMap.name ?? ''),
          ref_name: (rowMap.ref_name as string | null) ?? null,
          node_id: (rowMap.node_id as string | null) ?? null,
          token_hash: String(rowMap.token_hash ?? ''),
          node_role: String(rowMap.node_role ?? 'controlled'),
          os: (rowMap.os as string | null) ?? null,
          arch: (rowMap.arch as string | null) ?? null,
          abi_profile: (rowMap.abi_profile as string | null) ?? null,
          host_server_id: (rowMap.host_server_id as string | null) ?? null,
          bound_with_key_id: (rowMap.bound_with_key_id as string | null) ?? null,
          claim_state: String(rowMap.claim_state ?? SERVER_CLAIM_STATE.CLAIMED),
          anonymous_expires_at: null,
          revoked_at: null,
          created_at: Number(rowMap.created_at ?? Date.now()),
        };
        sRef.servers.push(srv);
        return (s.includes('returning node_id') ? { node_id: srv.node_id } : null) as T | null;
      }
      if (s.includes('from servers') && s.includes('where token_hash = $1')) {
        const matches = sRef.servers
          .filter((sv) => sv.token_hash === params[0])
          .sort((a, b) => b.created_at - a.created_at);
        return (matches[0] ?? null) as T | null;
      }
      if (s.includes('from servers') && s.includes('where node_id = $1')) {
        const row = sRef.servers.find((sv) => sv.node_id === params[0]);
        return (row ? { id: row.id } : null) as T | null;
      }
      if (s.includes('from servers') && s.includes('where id = $1')) {
        const row = sRef.servers.find((sv) => sv.id === params[0]);
        if (!row) return null;
        if (s.includes('user_id = $2') && row.user_id !== params[1]) return null;
        if (s.includes("node_role <> 'controlled'") && row.node_role === 'controlled') return null;
        if (s.includes("node_role = 'full'") && row.node_role !== 'full') return null;
        if (s.includes('revoked_at is null') && row.revoked_at != null) return null;
        return { ...row } as T;
      }
      return null;
    },
    query: async <T = unknown>(): Promise<T[]> => [],
    execute: async (sql: string, params: unknown[] = []) => {
      sRef.sqlLog.push(sql);
      const s = norm(sql);
      if (s.startsWith('insert into audit_log')) {
        sRef.audits.push({
          userId: String(params[1] ?? ''),
          action: String(params[3] ?? ''),
          details: params[4] ? JSON.parse(String(params[4])) : null,
        });
        return { changes: 1 };
      }
      if (s.startsWith('insert into servers')) {
        sRef.servers.push({
          id: String(params[0]),
          user_id: String(params[1]),
          team_id: null,
          name: String(params[2]),
          display_name: String(params[2]),
          ref_name: null,
          node_id: null,
          token_hash: String(params[3]),
          node_role: String(params[7] ?? NODE_ROLE.FULL),
          os: null,
          arch: null,
          abi_profile: null,
          host_server_id: null,
          bound_with_key_id: (params[6] as string | null) ?? null,
          claim_state: SERVER_CLAIM_STATE.CLAIMED,
          anonymous_expires_at: null,
          revoked_at: null,
          created_at: Number(params[5] ?? Date.now()),
        });
        return { changes: 1 };
      }
      if (s.startsWith('update servers set token_hash')) {
        const [tokenHash, name, keyId, id, userId] = params as [string, string, string | null, string, string];
        const srv = sRef.servers.find((sv) => sv.id === id && sv.user_id === userId && sv.revoked_at == null);
        if (!srv) return { changes: 0 };
        srv.token_hash = tokenHash;
        srv.name = name;
        srv.bound_with_key_id = keyId;
        return { changes: 1 };
      }
      if (s.startsWith('update servers set abi_profile = $2')) {
        const srv = sRef.servers.find((sv) => sv.id === params[0]);
        if (srv) srv.abi_profile = String(params[1]);
        return { changes: srv ? 1 : 0 };
      }
      if (s.startsWith('update servers set bound_with_key_id = $2')) {
        const srv = sRef.servers.find((sv) => sv.id === params[0]);
        if (srv) srv.bound_with_key_id = String(params[1]);
        return { changes: srv ? 1 : 0 };
      }
      if (s.startsWith('update servers set host_server_id = null')) {
        let changes = 0;
        for (const sv of sRef.servers) {
          if (sv.host_server_id === params[0] && sv.user_id === params[1] && sv.node_role === 'controlled' && sv.id !== params[2]) {
            sv.host_server_id = null;
            changes += 1;
          }
        }
        return { changes };
      }
      if (s.startsWith('insert into controlled_node_enrollment_installs')) {
        sRef.enrollmentInstalls.push({
          enrollment_id: String(params[0]),
          install_id: String(params[1]),
          node_token_hash: String(params[2]),
          redeemed_server_id: String(params[3]),
          created_at: Number(params[4]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('update controlled_node_enrollments_v2 set used_at = $2')) {
        const enr = sRef.enrollments.find((e) => e.id === params[0] && e.used_at == null && !e.reusable);
        if (!enr) return { changes: 0 };
        enr.used_at = Number(params[1]);
        enr.install_id = String(params[2]);
        enr.node_token_hash = String(params[3]);
        enr.redeemed_server_id = String(params[4]);
        return { changes: 1 };
      }
      if (s.startsWith('update remote_desktop_hosts set owner_user_id = $2')) {
        const host = sRef.hosts.find((h) => h.id === params[0] && h.owner_user_id === params[3]);
        if (!host) return { changes: 0 };
        host.owner_user_id = String(params[1]);
        host.updated_at = Number(params[2]);
        return { changes: 1 };
      }
      if (s.startsWith('insert into remote_desktop_host_endpoints')) {
        sRef.endpoints.push({
          server_id: String(params[0]),
          host_id: String(params[1]),
          owner_user_id: String(params[2]),
          endpoint_role: String(params[3]),
          linked_at: Number(params[4]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('update qr_auth_sessions set status = $2')) {
        const qr = sRef.qrSessions.find((q) => q.id === params[0] && q.status === params[6]);
        if (!qr) return { changes: 0 };
        qr.status = String(params[1]);
        qr.claimed_by_user_id = (params[2] as string | null) ?? null;
        qr.claimed_team_id = (params[3] as string | null) ?? null;
        qr.device_label = (params[4] as string | null) ?? null;
        qr.confirmed_at = Number(params[5]);
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    exec: async () => undefined,
    close: async () => undefined,
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
      // Snapshot state so thrown errors cleanly simulate PostgreSQL transaction rollback.
      const snapshot = structuredClone(sRef);
      const txRunner = makeRunner(sRef);
      try {
        return await fn(txRunner);
      } catch (err) {
        Object.assign(sRef, snapshot);
        throw err;
      }
    },
  }) as unknown as Database;

  return makeRunner(state);
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: ENCRYPTION_KEY,
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: '',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'development',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
  } as Env;
}

function createTestApp(db: Database) {
  const env = makeEnv(db);
  const artifactCatalog = createArtifactCatalog();
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
  app.use('*', async (c, next) => {
    c.env = env;
    await next();
  });
  app.route('/api/enroll', createEnrollRoutes(artifactCatalog));
  app.route('/api/qr-auth', qrAuthRoutes);
  app.route('/api/bind', bindRoutes);
  return app;
}

function makePlugin(
  hook: (tx: Database, ctx: EnterpriseAccountBindingLimitContext) => Promise<EnterprisePolicyDecision>,
  schemaCompat = { minRequiredEeMigration: 1, maxSupportedEeMigration: 2 },
): EnterpriseServerPlugin {
  return {
    name: 'test-binding-limit-plugin',
    schemaCompat,
    checkAccountBindingLimitInTx: hook,
    registerRoutes() {},
  };
}

describe('checkAccountBindingLimitInTx optional plugin hook', () => {
  const prevExeDir = process.env.IMCODES_NODE_EXE_DIR;
  let tempDir: string;

  beforeEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-binding-limit-'));
    const bin = Buffer.from('fake-edge-binary');
    const digest = sha(bin.toString('utf8'));
    const fileName = controlledNodeArtifactFilename('linux', 'x64', 'edge')!;
    writeFileSync(join(tempDir, fileName), bin);
    writeFileSync(
      join(tempDir, `${fileName}.manifest.json`),
      JSON.stringify({
        schemaVersion: 1,
        build: { version: '1.0.0', commit: 'abc1234', builtAt: '2026-01-01T00:00:00.000Z' },
        artifact: {
          fileName,
          os: 'linux',
          arch: 'x64',
          abiProfile: 'edge',
          size: bin.length,
          sha256: digest,
        },
      }),
    );
    process.env.IMCODES_NODE_EXE_DIR = tempDir;
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    if (prevExeDir === undefined) delete process.env.IMCODES_NODE_EXE_DIR;
    else process.env.IMCODES_NODE_EXE_DIR = prevExeDir;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('helper silently allows when no plugin or hook is loaded, and runs schema guard before hook when loaded', async () => {
    const state = createInitialState();
    const db = createMemDb(state);
    const ctx: EnterpriseAccountBindingLimitContext = {
      userId: USER_ID,
      nodeRole: NODE_ROLE.FULL,
      source: 'bind_direct',
    };

    expect(await checkEnterpriseAccountBindingLimitInTx(db, ctx)).toEqual({ allowed: true });
    expect(state.sqlLog).toHaveLength(0);

    __setLoadedEnterpriseServerPluginForTests({
      name: 'plugin-without-hook',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 2 },
      registerRoutes() {},
    });
    expect(await checkEnterpriseAccountBindingLimitInTx(db, ctx)).toEqual({ allowed: true });
    expect(state.sqlLog).toHaveLength(0);

    const seen: EnterpriseAccountBindingLimitContext[] = [];
    __setLoadedEnterpriseServerPluginForTests(
      makePlugin(async (_tx, c) => {
        seen.push(c);
        expect(state.sqlLog[0]).toBe(MIGRATIONS_ADVISORY_SHARED_LOCK_SQL);
        return DENY_DECISION;
      }),
    );
    expect(await checkEnterpriseAccountBindingLimitInTx(db, ctx)).toEqual(DENY_DECISION);
    expect(seen).toEqual([ctx]);

    state.maxEeMigration = 99;
    await expect(checkEnterpriseAccountBindingLimitInTx(db, ctx)).rejects.toMatchObject({
      name: EnterpriseSchemaGuardError.name,
      status: 503,
      code: ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH,
    });
  });

  it('POST /api/enroll/v2/ticket enforces hook with/without targetTeamId and maps schema guard to 503', async () => {
    const state = createInitialState();
    state.teams.push({ id: 'team-1', name: 'Ops' });
    state.teamMembers.push({ team_id: 'team-1', user_id: USER_ID, role: 'owner' });
    const app = createTestApp(createMemDb(state));
    const headers = {
      Authorization: `Bearer ${API_KEY}`,
      [EXPECTED_USER_ID_HEADER]: USER_ID,
      'Content-Type': 'application/json',
    };
    const body = { version: 2, os: 'linux', arch: 'x64', abiProfile: 'edge' };

    const withoutPlugin = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(withoutPlugin.status).toBe(200);
    expect(state.enrollments).toHaveLength(1);
    expect(
      state.sqlLog.some((sql) => /insert into controlled_node_artifact_(variants|manifests)/i.test(sql)),
    ).toBe(true);

    const seen: EnterpriseAccountBindingLimitContext[] = [];
    __setLoadedEnterpriseServerPluginForTests(
      makePlugin(async (_tx, ctx) => {
        seen.push(ctx);
        return DENY_DECISION;
      }),
    );

    const logStartDeny = state.sqlLog.length;
    const denied = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: 'account_binding_limit_reached',
      reason: 'limit_exceeded',
    });
    expect(state.enrollments).toHaveLength(1);
    expect(seen).toEqual([{ userId: USER_ID, nodeRole: NODE_ROLE.CONTROLLED, source: 'enroll_ticket' }]);
    expect(
      state.sqlLog
        .slice(logStartDeny)
        .filter((sql) => /^\s*(insert|update|delete)\b/i.test(sql)),
    ).toEqual([]);

    const logStartDenyTeam = state.sqlLog.length;
    const deniedWithTeam = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, teamId: 'team-1' }),
    });
    expect(deniedWithTeam.status).toBe(403);
    expect(await deniedWithTeam.json()).toEqual({
      error: 'account_binding_limit_reached',
      reason: 'limit_exceeded',
    });
    expect(state.enrollments).toHaveLength(1);
    expect(seen).toEqual([
      { userId: USER_ID, nodeRole: NODE_ROLE.CONTROLLED, source: 'enroll_ticket' },
      { userId: USER_ID, nodeRole: NODE_ROLE.CONTROLLED, source: 'enroll_ticket' },
    ]);
    expect(
      state.sqlLog
        .slice(logStartDenyTeam)
        .filter((sql) => /^\s*(insert|update|delete)\b/i.test(sql)),
    ).toEqual([]);

    seen.length = 0;
    __setLoadedEnterpriseServerPluginForTests(
      makePlugin(async (_tx, ctx) => {
        seen.push(ctx);
        return { allowed: true };
      }),
    );

    const logStartAllow = state.sqlLog.length;
    const allowed = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(allowed.status).toBe(200);
    expect(state.enrollments).toHaveLength(2);
    expect(seen).toEqual([{ userId: USER_ID, nodeRole: NODE_ROLE.CONTROLLED, source: 'enroll_ticket' }]);
    expect(
      state.sqlLog
        .slice(logStartAllow)
        .some((sql) => /insert into controlled_node_artifact_(variants|manifests)/i.test(sql)),
    ).toBe(true);

    const logStartAllowTeam = state.sqlLog.length;
    const allowedWithTeam = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, teamId: 'team-1' }),
    });
    expect(allowedWithTeam.status).toBe(200);
    expect(state.enrollments).toHaveLength(3);
    expect(seen).toEqual([
      { userId: USER_ID, nodeRole: NODE_ROLE.CONTROLLED, source: 'enroll_ticket' },
      { userId: USER_ID, nodeRole: NODE_ROLE.CONTROLLED, source: 'enroll_ticket' },
    ]);
    expect(
      state.sqlLog
        .slice(logStartAllowTeam)
        .some((sql) => /insert into controlled_node_artifact_(variants|manifests)/i.test(sql)),
    ).toBe(true);

    state.maxEeMigration = 99;
    const logStartGuard = state.sqlLog.length;
    const guardFail = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(guardFail.status).toBe(503);
    expect(await guardFail.json()).toEqual({ error: ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH });
    expect(
      state.sqlLog
        .slice(logStartGuard)
        .filter((sql) => /^\s*(insert|update|delete)\b/i.test(sql)),
    ).toEqual([]);
  });

  it('POST /api/enroll/v2/redeem blocks new creation without mutating DB or consuming single-use ticket, and skips idempotent replay', async () => {
    const state = createInitialState();
    const enrollToken = 'tok-redeem-single-use-1';
    state.enrollments.push({
      id: 'enr-single-1',
      ticket_hash: sha('ticket-1'),
      code_hash: sha(enrollToken),
      owner_user_id: USER_ID,
      os: 'linux',
      arch: 'x64',
      artifact_sha256: 'a'.repeat(64),
      encrypted_code: '',
      encrypted_ticket: null,
      encrypted_group_ticket: null,
      encrypted_desktop_ticket: null,
      delivery: 'browser',
      consumed_count: 0,
      max_consumes: 1,
      ticket_expires_at: Date.now() + 60_000,
      expires_at: Date.now() + 60_000,
      reusable: false,
      revoked_at: null,
      used_at: null,
      redeemed_server_id: null,
      install_id: null,
      node_token_hash: null,
      host_server_id: null,
      target_team_id: null,
      abi_profile: 'edge',
      abi_variants: {},
      created_at: Date.now(),
    });
    const app = createTestApp(createMemDb(state));
    const redeemBody = {
      version: 2,
      enrollToken,
      installId: 'install-1',
      nodeTokenHash: 'b'.repeat(64),
      hostname: 'host-1',
      os: 'linux',
      arch: 'x64',
      abiProfile: 'edge',
    };

    const seen: EnterpriseAccountBindingLimitContext[] = [];
    const hookLogIdx: number[] = [];
    __setLoadedEnterpriseServerPluginForTests(
      makePlugin(async (_tx, ctx) => {
        hookLogIdx.push(state.sqlLog.length);
        seen.push(ctx);
        return DENY_DECISION;
      }),
    );

    const denyStart = state.sqlLog.length;
    const denied = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(redeemBody),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: 'account_binding_limit_reached',
      reason: 'limit_exceeded',
    });
    expect(seen).toEqual([{ userId: USER_ID, nodeRole: NODE_ROLE.CONTROLLED, source: 'enroll_redeem' }]);
    // Hook must execute without holding controlled_node_enrollments_v2 FOR UPDATE
    expect(
      state.sqlLog
        .slice(denyStart, hookLogIdx[0])
        .some((sql) => /from controlled_node_enrollments_v2[\s\S]*for update/i.test(sql)),
    ).toBe(false);
    expect(state.servers).toHaveLength(0);
    expect(state.enrollmentInstalls).toHaveLength(0);
    expect(state.enrollments[0].used_at).toBeNull();
    expect(state.audits).toHaveLength(0);

    const allowStart = state.sqlLog.length;
    let allowHookSqlCount = -1;
    __setLoadedEnterpriseServerPluginForTests(
      makePlugin(async () => {
        allowHookSqlCount = state.sqlLog.length;
        return { allowed: true };
      }),
    );
    const created = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(redeemBody),
    });
    expect(created.status).toBe(200);
    const createdJson = await created.json() as { serverId: string; nodeId: string };
    expect(
      state.sqlLog
        .slice(allowStart, allowHookSqlCount)
        .some((sql) => /from controlled_node_enrollments_v2[\s\S]*for update/i.test(sql)),
    ).toBe(false);
    expect(
      state.sqlLog
        .slice(allowHookSqlCount)
        .some((sql) => /from controlled_node_enrollments_v2[\s\S]*for update/i.test(sql)),
    ).toBe(true);
    expect(state.servers).toHaveLength(1);
    expect(state.enrollments[0].used_at).not.toBeNull();

    const replayHook = vi.fn(async () => DENY_DECISION);
    __setLoadedEnterpriseServerPluginForTests(makePlugin(replayHook));
    const replayStart = state.sqlLog.length;
    const replay = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(redeemBody),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      serverId: createdJson.serverId,
      nodeId: createdJson.nodeId,
    });
    expect(replayHook).not.toHaveBeenCalled();
    expect(
      state.sqlLog
        .slice(replayStart)
        .some((sql) => /from controlled_node_enrollments_v2[\s\S]*for update/i.test(sql)),
    ).toBe(false);

    // Schema guard failure on new redeem returns 503
    state.enrollments[0].reusable = true;
    state.maxEeMigration = 99;
    const guardFail = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...redeemBody, installId: 'install-2', nodeTokenHash: 'c'.repeat(64) }),
    });
    expect(guardFail.status).toBe(503);
    expect(await guardFail.json()).toEqual({ error: ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH });
  });

  it('POST /api/enroll/v2/direct enforces enroll_direct before host updates/insert and skips idempotent replay', async () => {
    const state = createInitialState();
    state.servers.push(
      {
        id: 'srv-host-1',
        user_id: USER_ID,
        team_id: null,
        name: 'host-daemon',
        display_name: 'host-daemon',
        ref_name: null,
        node_id: null,
        token_hash: '1'.repeat(64),
        node_role: NODE_ROLE.FULL,
        os: 'linux',
        arch: 'x64',
        abi_profile: null,
        host_server_id: null,
        bound_with_key_id: KEY_ID,
        claim_state: SERVER_CLAIM_STATE.CLAIMED,
        anonymous_expires_at: null,
        revoked_at: null,
        created_at: 1000,
      },
      {
        id: 'srv-prev-ctrl',
        user_id: USER_ID,
        team_id: null,
        name: 'prev-ctrl',
        display_name: 'prev-ctrl',
        ref_name: null,
        node_id: '2222222222',
        token_hash: '2'.repeat(64),
        node_role: NODE_ROLE.CONTROLLED,
        os: 'linux',
        arch: 'x64',
        abi_profile: 'edge',
        host_server_id: 'srv-host-1',
        bound_with_key_id: KEY_ID,
        claim_state: SERVER_CLAIM_STATE.CLAIMED,
        anonymous_expires_at: null,
        revoked_at: null,
        created_at: 1500,
      },
    );
    const app = createTestApp(createMemDb(state));
    const headers = { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };
    const body = {
      installId: 'direct-install-1',
      nodeTokenHash: '3'.repeat(64),
      hostname: 'linux-box',
      os: 'linux',
      arch: 'x64',
      abiProfile: 'edge',
      hostServerId: 'srv-host-1',
    };

    const seen: EnterpriseAccountBindingLimitContext[] = [];
    __setLoadedEnterpriseServerPluginForTests(
      makePlugin(async (_tx, ctx) => {
        seen.push(ctx);
        return DENY_DECISION;
      }),
    );

    const denied = await app.request('/api/enroll/v2/direct', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: 'account_binding_limit_reached',
      reason: 'limit_exceeded',
    });
    expect(seen).toEqual([{ userId: USER_ID, nodeRole: NODE_ROLE.CONTROLLED, source: 'enroll_direct' }]);
    expect(state.servers).toHaveLength(2);
    expect(state.servers.find((s) => s.id === 'srv-prev-ctrl')?.host_server_id).toBe('srv-host-1');
    expect(state.audits).toHaveLength(0);

    __setLoadedEnterpriseServerPluginForTests(
      makePlugin(async () => ({ allowed: true })),
    );
    const created = await app.request('/api/enroll/v2/direct', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(created.status).toBe(201);
    const createdJson = await created.json() as { serverId: string; nodeId: string };
    expect(state.servers).toHaveLength(3);
    expect(state.servers.find((s) => s.id === 'srv-prev-ctrl')?.host_server_id).toBeNull();

    const replayHook = vi.fn(async () => DENY_DECISION);
    __setLoadedEnterpriseServerPluginForTests(makePlugin(replayHook));
    const replay = await app.request('/api/enroll/v2/direct', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      serverId: createdJson.serverId,
      nodeId: createdJson.nodeId,
      idempotent: true,
    });
    expect(replayHook).not.toHaveBeenCalled();

    state.maxEeMigration = 99;
    const guardFail = await app.request('/api/enroll/v2/direct', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, installId: 'direct-install-2', nodeTokenHash: '4'.repeat(64) }),
    });
    expect(guardFail.status).toBe(503);
    expect(await guardFail.json()).toEqual({ error: ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH });
  });

  it('POST /api/qr-auth/confirm blocks unclaimed claims cleanly for controlled and full nodes and propagates exact error/reason', async () => {
    const state = createInitialState();
    const sessionId = 'a'.repeat(32);
    const qrSecret = 'q'.repeat(32);
    state.servers.push({
      id: 'srv-anon-ctrl',
      user_id: ANONYMOUS_USER_ID,
      team_id: null,
      name: 'anon-ctrl',
      display_name: 'anon-ctrl',
      ref_name: null,
      node_id: '5555555555',
      token_hash: '5'.repeat(64),
      node_role: NODE_ROLE.CONTROLLED,
      os: 'linux',
      arch: 'x64',
      abi_profile: 'edge',
      host_server_id: null,
      bound_with_key_id: null,
      claim_state: SERVER_CLAIM_STATE.UNCLAIMED,
      anonymous_expires_at: Date.now() + 60_000,
      revoked_at: null,
      created_at: Date.now(),
    });
    state.hosts.push({ id: 'host-anon-1', owner_user_id: ANONYMOUS_USER_ID, updated_at: 100 });
    state.endpoints.push({
      server_id: 'srv-anon-ctrl',
      host_id: 'host-anon-1',
      owner_user_id: ANONYMOUS_USER_ID,
      endpoint_role: 'primary',
      linked_at: 100,
    });
    state.qrSessions.push({
      id: sessionId,
      secret_hash: sha(qrSecret),
      poll_secret_hash: sha('p'.repeat(32)),
      mode: QR_AUTH_MODE.CLAIM_ONLY,
      target_server_id: 'srv-anon-ctrl',
      expected_claim_state: SERVER_CLAIM_STATE.UNCLAIMED,
      status: QR_AUTH_STATUS.PENDING,
      claimed_by_user_id: null,
      claimed_team_id: null,
      device_label: null,
      login_exchange_hash: null,
      expires_at: Date.now() + 60_000,
      confirmed_at: null,
      consumed_at: null,
      exchanged_at: null,
    });

    const app = createTestApp(createMemDb(state));
    const headers = { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };
    const seen: EnterpriseAccountBindingLimitContext[] = [];
    __setLoadedEnterpriseServerPluginForTests(
      makePlugin(async (_tx, ctx) => {
        seen.push(ctx);
        return DENY_DECISION;
      }),
    );

    const deniedCtrl = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, qrSecret }),
    });
    expect(deniedCtrl.status).toBe(403);
    expect(await deniedCtrl.json()).toEqual({
      error: 'account_binding_limit_reached',
      reason: 'limit_exceeded',
    });
    expect(seen).toEqual([{ userId: USER_ID, nodeRole: NODE_ROLE.CONTROLLED, source: 'qr_claim' }]);
    expect(state.servers[0].user_id).toBe(ANONYMOUS_USER_ID);
    expect(state.servers[0].claim_state).toBe(SERVER_CLAIM_STATE.UNCLAIMED);
    expect(state.hosts[0].owner_user_id).toBe(ANONYMOUS_USER_ID);
    expect(state.endpoints).toHaveLength(1);
    expect(state.qrSessions[0].status).toBe(QR_AUTH_STATUS.PENDING);

    // Full node role reporting on denial
    state.servers[0].node_role = NODE_ROLE.FULL;
    seen.length = 0;
    const deniedFull = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, qrSecret }),
    });
    expect(deniedFull.status).toBe(403);
    expect(seen).toEqual([{ userId: USER_ID, nodeRole: NODE_ROLE.FULL, source: 'qr_claim' }]);

    // Schema guard failure maps to 503
    state.maxEeMigration = 99;
    const guardFail = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, qrSecret }),
    });
    expect(guardFail.status).toBe(503);
    expect(await guardFail.json()).toEqual({ error: ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH });
    state.maxEeMigration = 1;

    // Allow claims cleanly
    __setLoadedEnterpriseServerPluginForTests(makePlugin(async () => ({ allowed: true })));
    const allowed = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, qrSecret }),
    });
    expect(allowed.status).toBe(200);
    expect(state.servers[0].user_id).toBe(USER_ID);
    expect(state.servers[0].claim_state).toBe(SERVER_CLAIM_STATE.CLAIMED);
    expect(state.hosts[0].owner_user_id).toBe(USER_ID);
    expect(state.qrSessions[0].status).toBe(QR_AUTH_STATUS.CONFIRMED);

    // Already-claimed login_and_claim does not invoke hook
    const sessionId2 = 'b'.repeat(32);
    state.qrSessions.push({
      id: sessionId2,
      secret_hash: sha(qrSecret),
      poll_secret_hash: sha('p'.repeat(32)),
      mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
      target_server_id: 'srv-anon-ctrl',
      expected_claim_state: SERVER_CLAIM_STATE.CLAIMED,
      status: QR_AUTH_STATUS.PENDING,
      claimed_by_user_id: null,
      claimed_team_id: null,
      device_label: null,
      login_exchange_hash: null,
      expires_at: Date.now() + 60_000,
      confirmed_at: null,
      consumed_at: null,
      exchanged_at: null,
    });
    const loginHook = vi.fn(async () => DENY_DECISION);
    __setLoadedEnterpriseServerPluginForTests(makePlugin(loginHook));
    const loginOk = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: sessionId2, qrSecret }),
    });
    expect(loginOk.status).toBe(200);
    expect(loginHook).not.toHaveBeenCalled();
  });

  it('POST /api/bind/confirm, /direct enforce limits without mutating DB, and /rebind bypasses the hook', async () => {
    const state = createInitialState();
    state.pendingBinds.push({
      code: 'ABCD1234',
      user_id: USER_ID,
      server_name: 'pending-srv',
      expires_at: Date.now() + 60_000,
      created_at: Date.now(),
    });
    const app = createTestApp(createMemDb(state));
    const authHeaders = { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };

    const seen: EnterpriseAccountBindingLimitContext[] = [];
    __setLoadedEnterpriseServerPluginForTests(
      makePlugin(async (_tx, ctx) => {
        seen.push(ctx);
        return DENY_DECISION;
      }),
    );

    const confirmDenied = await app.request('/api/bind/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'ABCD1234' }),
    });
    expect(confirmDenied.status).toBe(403);
    expect(await confirmDenied.json()).toEqual({
      error: 'account_binding_limit_reached',
      reason: 'limit_exceeded',
    });
    expect(state.pendingBinds).toHaveLength(1);
    expect(state.servers).toHaveLength(0);
    expect(seen).toEqual([{ userId: USER_ID, nodeRole: NODE_ROLE.FULL, source: 'bind_confirm' }]);

    const directDenied = await app.request('/api/bind/direct', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ serverName: 'direct-srv' }),
    });
    expect(directDenied.status).toBe(403);
    expect(await directDenied.json()).toEqual({
      error: 'account_binding_limit_reached',
      reason: 'limit_exceeded',
    });
    expect(state.servers).toHaveLength(0);
    expect(seen[1]).toEqual({ userId: USER_ID, nodeRole: NODE_ROLE.FULL, source: 'bind_direct' });

    // Schema guard failure on /confirm and /direct maps to 503
    state.maxEeMigration = 99;
    expect(
      (await app.request('/api/bind/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'ABCD1234' }),
      })).status,
    ).toBe(503);
    expect(
      (await app.request('/api/bind/direct', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ serverName: 'direct-srv' }),
      })).status,
    ).toBe(503);
    state.maxEeMigration = 1;

    // Allow creates both servers
    __setLoadedEnterpriseServerPluginForTests(makePlugin(async () => ({ allowed: true })));
    const confirmOk = await app.request('/api/bind/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'ABCD1234' }),
    });
    expect(confirmOk.status).toBe(200);
    const { serverId } = await confirmOk.json() as { serverId: string };
    expect(state.pendingBinds).toHaveLength(0);
    expect(state.servers).toHaveLength(1);

    const directOk = await app.request('/api/bind/direct', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ serverName: 'direct-srv' }),
    });
    expect(directOk.status).toBe(201);
    expect(state.servers).toHaveLength(2);

    // /rebind MUST bypass the hook completely
    const rebindHook = vi.fn(async () => {
      throw new Error('hook_must_not_be_called_for_rebind');
    });
    __setLoadedEnterpriseServerPluginForTests(makePlugin(rebindHook));
    const rebindOk = await app.request('/api/bind/rebind', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ serverId, serverName: 'renamed-srv' }),
    });
    expect(rebindOk.status).toBe(200);
    expect(rebindHook).not.toHaveBeenCalled();

    // Without plugin, /direct omits hook checks
    __setLoadedEnterpriseServerPluginForTests(null);
    const noPluginDirect = await app.request('/api/bind/direct', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ serverName: 'direct-no-plugin' }),
    });
    expect(noPluginDirect.status).toBe(201);
    expect(state.servers).toHaveLength(3);
  });
});
