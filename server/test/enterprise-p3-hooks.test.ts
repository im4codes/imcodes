/**
 * Wave 2 Pair P3 dual-mode tests:
 * Verifies the thin optional EnterpriseServerPlugin contract & public route/service wiring
 * under BOTH OSS/legacy-plugin mode (no optional hooks) and active-plugin mode.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type {
  EnterpriseServerPlugin,
  EnterpriseServerShareAuthContext,
  EnterpriseTeamMutationContext,
  EnterpriseVoiceShareContext,
} from '../src/enterprise-contract.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { teamRoutes } from '../src/routes/team.js';
import { tabSharingRoutes } from '../src/routes/tab-sharing.js';
import { listActiveSharesForUser, resolveEffectiveShareCoverage } from '../src/db/tab-sharing.js';
import {
  documentSharingRoutes,
} from '../src/routes/document-sharing.js';
import {
  hasVerifiedExternalSharePin,
  listDocumentsSharedWithUser,
  listServerDocumentGroups,
  redeemMagicInviteShare,
  resolveEffectiveDocumentAccess,
  toTeamShareTargetUserId,
  verifyAndBindExternalShareDevice,
} from '../src/db/document-sharing.js';
import { sharedContextRoutes } from '../src/routes/shared-context.js';
import { retireSharedContextProjectionInTx } from '../src/util/memory-delete.js';
import { remoteVoiceRoutes } from '../src/routes/remote-voice.js';
import { RemoteVoiceHub } from '../src/services/remote-voice-hub.js';
import {
  REMOTE_VOICE_ERROR_CODES,
  REMOTE_VOICE_SERVER_SHARED_SETTING_KEY,
} from '../../shared/remote-voice.js';
import {
  REMOTE_DESKTOP_BROWSER_CLAIM,
  REMOTE_DESKTOP_LINK_KIND,
  REMOTE_DESKTOP_LINK_MUTATION,
  REMOTE_DESKTOP_LINK_TOKEN,
  remoteDesktopBootstrapSignaturePreimage,
  remoteDesktopBrowserClaimSignaturePreimage,
} from '../../shared/remote-desktop-access.js';
import { REMOTE_DESKTOP_ACCESS_MODE } from '../../shared/remote-desktop.js';
import {
  LinkPolicyDeniedError,
  createGuestLink,
  mutateGuestLink,
} from '../src/services/remote-desktop-guest-links.js';
import {
  REMOTE_DESKTOP_LINK_PROOF_REFUSAL,
  issueClaimChallenge,
  issueNodePasswordBootstrap,
  redeemBootstrapForRoute,
  resolveLinkProof,
} from '../src/services/remote-desktop-guest-bootstrap.js';
import { CHALLENGE_HASH_DOMAIN } from '../src/services/remote-desktop-guest-crypto.js';
import {
  UnattendedPasswordPolicyDeniedError,
  applyUnattendedPasswordMutationTx,
} from '../src/services/remote-desktop-unattended-password.js';

const SIGNING_KEY = 'p3-hooks-test-signing-key-at-least-32-bytes!';
const NOW = 1_750_000_000_000;

function makeAuthHeader(userId: string): string {
  const token = signJwt({ sub: userId, role: 'member', type: ACCOUNT_SESSION_JWT_TYPE, sva: 0 }, SIGNING_KEY, 3600);
  return `Bearer ${token}`;
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: SIGNING_KEY,
    BOT_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    SERVER_URL: 'http://localhost',
    PORT: '3000',
  } as unknown as Env;
}

function norm(sql: string): string {
  return sql.toLowerCase().replace(/\s+/g, ' ').trim();
}

function makeLegacyPlugin(): EnterpriseServerPlugin {
  return {
    name: 'legacy-plugin-no-p3-hooks',
    schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 99 },
    registerRoutes: () => {},
  };
}

/** In-memory Database covering common team, share, memory, voice, and guard queries. */
class P3TestDb implements Database {
  users = new Map<string, {
    id: string;
    username: string;
    display_name: string | null;
    is_admin: boolean;
    status: string;
    sessions_valid_after: number;
  }>();
  teams = new Map<string, { id: string; name: string; owner_id: string }>();
  teamMembers = new Map<string, { team_id: string; user_id: string; role: string }>();
  machineGroups = new Set<string>();
  servers = new Map<string, { id: string; user_id: string; name: string; status: string; team_id?: string | null }>();
  tabShares = new Map<string, Record<string, unknown>>();
  docShares = new Map<string, Record<string, unknown>>();
  projections = new Map<string, {
    id: string;
    server_id: string | null;
    scope: string;
    enterprise_id: string | null;
    workspace_id: string | null;
    user_id: string | null;
    project_id: string;
    status: string | null;
    origin: string | null;
    superseded_by_id: string | null;
  }>();
  settings = new Map<string, string>();
  userPrefs = new Map<string, string>();
  rdHosts = new Map<string, { id: string; owner_user_id: string; merge_state: string; server_id?: string | null }>();
  rdPrivacy = new Map<string, 'shielded' | 'idle'>();
  rdBootstraps = new Map<string, Record<string, unknown>>();
  rdGuestLinks = new Map<string, Record<string, unknown>>();
  rdChallenges = new Map<string, Record<string, unknown>>();
  rdGuestSessions = new Map<string, Record<string, unknown>>();
  rdPasswords = new Map<string, { host_id: string; generation: number; disabled_at: number | null }>();
  rdPublicIds = new Map<string, { public_id: string; host_id: string; status: string }>();

  constructor() {
    this.users.set('owner-1', { id: 'owner-1', username: 'owner1', display_name: 'Owner One', is_admin: true, status: 'active', sessions_valid_after: 0 });
    this.users.set('member-1', { id: 'member-1', username: 'member1', display_name: 'Member One', is_admin: false, status: 'active', sessions_valid_after: 0 });
    this.users.set('other-1', { id: 'other-1', username: 'other1', display_name: 'Other One', is_admin: false, status: 'active', sessions_valid_after: 0 });
    this.servers.set('srv-1', { id: 'srv-1', user_id: 'owner-1', name: 'host-1', status: 'online' });
    this.teams.set('team-1', { id: 'team-1', name: 'Personal Team', owner_id: 'owner-1' });
    this.teamMembers.set('team-1:owner-1', { team_id: 'team-1', user_id: 'owner-1', role: 'owner' });
    this.teamMembers.set('team-1:member-1', { team_id: 'team-1', user_id: 'member-1', role: 'member' });
  }

  async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
    const snapTab = new Map([...this.tabShares.entries()].map(([k, v]) => [k, { ...v }]));
    const snapDoc = new Map([...this.docShares.entries()].map(([k, v]) => [k, { ...v }]));
    const snapBoot = new Map([...this.rdBootstraps.entries()].map(([k, v]) => [k, { ...v }]));
    const snapSess = new Map([...this.rdGuestSessions.entries()].map(([k, v]) => [k, { ...v }]));
    try {
      return await fn(this);
    } catch (err) {
      this.tabShares = snapTab;
      this.docShares = snapDoc;
      this.rdBootstraps = snapBoot;
      this.rdGuestSessions = snapSess;
      throw err;
    }
  }

  async queryOne<T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> {
    const s = norm(sql);
    if (s.includes('pg_advisory') || s.includes('pg_try_advisory')) {
      return { acquired: true } as T;
    }
    if (s.includes('from plugin_schema_migrations')) {
      return { max_version: 0 } as T;
    }
    if (s.includes('select exists') && s.includes('from servers')) {
      return { exists: this.servers.has(String(params[0])) } as T;
    }
    if (s.includes('from users where id = $1 or lower(username)') || s.includes('from users where lower(username)') || s.includes('from users where lower(email)')) {
      const needle = String(params[0] ?? '').toLowerCase();
      for (const u of this.users.values()) {
        if (u.username.toLowerCase() === needle || u.id.toLowerCase() === needle) return { ...u } as T;
      }
      return null;
    }
    if (s.includes('from users where id')) {
      const u = this.users.get(String(params[0]));
      return (u ? { ...u } : null) as T | null;
    }
    if (s.includes('from servers where id')) {
      const srv = this.servers.get(String(params[0]));
      if (!srv) return null;
      const owner = this.users.get(srv.user_id);
      const actor = typeof params[1] === 'string' ? this.users.get(String(params[1])) : undefined;
      return {
        ...srv,
        owner_status: owner?.status ?? 'active',
        ...(actor ? { actor_status: actor.status } : {}),
      } as T;
    }
    if (s.includes('from teams where id')) {
      const t = this.teams.get(String(params[0]));
      return (t ? { ...t } : null) as T | null;
    }
    if (s.includes('from team_members where team_id = $1 and user_id = $2')) {
      const row = this.teamMembers.get(`${String(params[0])}:${String(params[1])}`);
      if (!row) return null;
      if (s.includes("role in ('owner', 'admin')") && row.role !== 'owner' && row.role !== 'admin') return null;
      return { ...row } as T;
    }
    if (s.includes('from server_shares') && s.includes('where id = $2 and server_id = $1')) {
      const sid = String(params[0]);
      const id = String(params[1]);
      const row = this.tabShares.get(id);
      return (row && row.server_id === sid ? { ...row } : null) as T | null;
    }
    if (s.includes('from server_shares where id = $1 and server_id = $2')) {
      const id = String(params[0]);
      const sid = String(params[1]);
      const row = this.tabShares.get(id);
      return (row && row.server_id === sid ? { ...row } : null) as T | null;
    }
    if (s.includes('from server_shares where id')) {
      return (this.tabShares.get(String(params[0])) ?? null) as T | null;
    }
    if (s.includes('update server_shares set role = $1') && s.includes('returning')) {
      const id = String(params[3]);
      const sid = String(params[4]);
      const row = this.tabShares.get(id);
      if (!row || row.server_id !== sid) return null;
      row.role = params[0];
      row.expires_at = params[1];
      row.updated_at = params[2];
      if (params.length >= 6) row.exec_granted = params[5] === true;
      return { ...row } as T;
    }
    if (s.includes('from document_shares where id = $1 and server_id = $2')) {
      const id = String(params[0]);
      const sid = String(params[1]);
      const row = this.docShares.get(id);
      return (row && row.server_id === sid ? { ...row } : null) as T | null;
    }
    if (s.includes('from document_shares where id = $1')) {
      const row = this.docShares.get(String(params[0]));
      return (row ? { ...row } : null) as T | null;
    }
    if (s.includes('update document_shares set role = $1') && s.includes('returning *')) {
      const id = String(params[9]);
      const sid = String(params[10]);
      const row = this.docShares.get(id);
      if (!row || row.server_id !== sid) return null;
      row.role = params[0];
      row.allow_download = params[1];
      row.participant_label = params[2];
      row.label = params[3];
      row.device_lock_enabled = params[4];
      row.bound_device_hash = params[5];
      row.access_code_hash = params[6];
      row.expires_at = params[7];
      row.updated_at = params[8];
      return { ...row } as T;
    }
    if (s.includes('update document_shares set bound_device_hash = $1') && s.includes('returning *')) {
      const row = this.docShares.get(String(params[2]));
      if (!row || row.bound_device_hash !== null) return null;
      row.bound_device_hash = params[0];
      row.updated_at = params[1];
      return { ...row } as T;
    }
    if (s.includes('from document_shares') && s.includes('share_token_hash = $1')) {
      const h = String(params[0]);
      for (const row of this.docShares.values()) {
        if (row.share_token_hash === h) return { ...row } as T;
      }
      return null;
    }
    if (s.includes('from document_shares') && s.includes('server_id') && s.includes('share_token_hash')) {
      const sid = String(params[0]);
      const h = String(params[1]);
      for (const row of this.docShares.values()) {
        if (row.server_id === sid && row.share_token_hash === h) return { ...row } as T;
      }
      return null;
    }
    if (s.includes('from settings where key')) {
      const val = this.settings.get(String(params[0]));
      return (val !== undefined ? { value: val } : null) as T | null;
    }
    if (s.includes('from user_preferences where user_id')) {
      const val = this.userPrefs.get(`${String(params[0])}:${String(params[1])}`);
      return (val !== undefined ? { value: val } : null) as T | null;
    }
    if (s.includes('from remote_desktop_hosts where id')) {
      const h = this.rdHosts.get(String(params[0]));
      return (h ? { ...h } : null) as T | null;
    }
    if (s.includes('from remote_desktop_management_privacy')) {
      const mode = this.rdPrivacy.get(String(params[0]));
      if (!mode) return null;
      return {
        host_id: String(params[0]),
        epoch_id: 'ep-1',
        revision: 1,
        phase: mode === 'shielded' ? 'active' : 'idle',
        admission_open: mode === 'idle',
        presentation_source: null,
        execution_server_id: null,
        daemon_generation: null,
        worker_generation: null,
        route_snapshot: [],
        acknowledged_routes: [],
        lease_expires_at: null,
        deadline: null,
        recovery_reason: null,
        fresh_frame_generation: null,
      } as T;
    }
    if (s.includes('from remote_desktop_guest_links where owner_user_id') && s.includes('creation_request_id')) {
      return null;
    }
    if (s.includes('from remote_desktop_guest_links') && s.includes('where id = $1')) {
      const row = this.rdGuestLinks.get(String(params[0]));
      return (row ? { ...row } : null) as T | null;
    }
    if (s.includes('from remote_desktop_guest_links where id = $1')) {
      const row = this.rdGuestLinks.get(String(params[0]));
      return (row ? { ...row } : null) as T | null;
    }
    if (s.includes('from remote_desktop_guest_browser_claims')) {
      return null;
    }
    if (s.includes('from remote_desktop_guest_claim_challenges')) {
      return null;
    }
    if (s.includes('from remote_desktop_unattended_passwords where host_id')) {
      const p = this.rdPasswords.get(String(params[0]));
      return (p ? { ...p } : null) as T | null;
    }
    if (s.includes('from remote_desktop_public_ids')) {
      for (const r of this.rdPublicIds.values()) {
        if ((r.public_id === String(params[0]) && r.host_id === String(params[1])) || r.host_id === String(params[0])) {
          return { ...r } as T;
        }
      }
      return null;
    }
    if (s.includes('from remote_desktop_execution_endpoints') || s.includes('from servers where id')) {
      return null;
    }
    if (s.includes('from remote_desktop_guest_bootstraps')) {
      const b = this.rdBootstraps.get(String(params[0]));
      return (b ? { ...b } : null) as T | null;
    }
    if (s.includes('from remote_desktop_guest_sessions')) {
      return null;
    }
    if (s.includes('insert into server_shares') && s.includes('returning')) {
      const row = {
        target_kind: 'server',
        id: params[0],
        server_id: params[1],
        session_name: null,
        sub_session_id: null,
        target_user_id: params[2],
        role: params[3],
        created_by: params[4],
        created_at: params[5],
        updated_at: params[5],
        expires_at: params[6],
        revoked_at: null,
        exec_granted: params[7] === true,
      };
      this.tabShares.set(String(params[0]), row);
      return { ...row } as T;
    }
    if (s.includes('insert into document_shares') && s.includes('returning')) {
      const row = {
        id: params[0],
        server_id: params[1],
        target_kind: params[2],
        target_path: params[3],
        label: params[4],
        share_mode: params[5],
        target_user_id: params[6],
        participant_label: params[7],
        share_token_hash: params[8],
        access_code_hash: params[9],
        device_lock_enabled: params[10],
        bound_device_hash: null,
        redeemed_by_user_id: null,
        redeemed_at: null,
        role: params[11],
        allow_download: params[12],
        created_by: params[13],
        created_at: params[14],
        updated_at: params[14],
        expires_at: params[15],
        revoked_at: null,
      };
      this.docShares.set(String(params[0]), row);
      return { ...row } as T;
    }
    if (s.includes('insert into') && s.includes('returning')) {
      // Handled via execute below if needed; fallback for ON CONFLICT or insert
      return { id: String(params[0]) } as T;
    }
    return null;
  }

  async query<T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> {
    const s = norm(sql);
    if (s.includes('from plugin_schema_migrations')) {
      return [] as T[];
    }
    if (s.includes('from server_shares')) {
      let rows = [...this.tabShares.values()];
      if (s.includes('target_user_id = $2') && typeof params[1] === 'string') {
        rows = rows.filter((r) => r.target_user_id === String(params[1]) && r.revoked_at === null);
      }
      return rows as T[];
    }
    if (s.includes('from document_shares ds') && s.includes('join servers s on s.id = ds.server_id')) {
      const now = Number(params[0] ?? 0);
      const uid = String(params[1] ?? '');
      const out: Array<Record<string, unknown>> = [];
      for (const r of this.docShares.values()) {
        if (r.revoked_at !== null) continue;
        if (r.expires_at !== null && Number(r.expires_at) <= now) continue;
        if (
          r.target_user_id === uid
          || r.redeemed_by_user_id === uid
          || r.target_user_id === '*'
          || String(r.target_user_id ?? '').startsWith('team:')
        ) {
          const srv = this.servers.get(String(r.server_id));
          if (!srv) continue;
          out.push({ ...r, server_name: srv.name, server_owner_user_id: srv.user_id });
        }
      }
      return out as T[];
    }
    if (s.includes('from document_shares')) {
      let rows = [...this.docShares.values()];
      if (s.includes('server_id = $1') && typeof params[0] === 'string') {
        rows = rows.filter((r) => r.server_id === String(params[0]) && r.revoked_at === null);
      }
      return rows as T[];
    }
    if (s.includes('from shared_context_projections')) {
      const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
      return [...this.projections.values()]
        .filter((p) => ids.includes(p.id))
        .map((p) => ({ ...p })) as T[];
    }
    if (s.includes('from remote_desktop_host_endpoints')) {
      return (this.rdHosts.has(String(params[0]))
        ? [{ server_id: 'srv-1', host_id: String(params[0]), endpoint_role: 'full', controlled_capabilities: null }]
        : []) as T[];
    }
    if (s.includes('from teams t where t.owner_id')) {
      const uid = String(params[0]);
      const out: Array<{ id: string; name: string }> = [];
      for (const t of this.teams.values()) {
        const isMember = [...this.teamMembers.values()].some((tm) => tm.team_id === t.id && tm.user_id === uid);
        if (t.owner_id === uid || isMember) out.push({ id: t.id, name: t.name });
      }
      return out as T[];
    }
    if (s.includes('from teams where id = any')) {
      const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
      return ids
        .map((id) => this.teams.get(id))
        .filter((t): t is { id: string; name: string; owner_id: string } => Boolean(t))
        .map((t) => ({ id: t.id, name: t.name })) as T[];
    }
    if (s.includes('from machine_groups mg join teams t')) {
      const sid = String(params[0]);
      const out: Array<{ id: string; name: string }> = [];
      for (const key of this.machineGroups) {
        const [mgSid, teamId] = key.split(':');
        if (mgSid !== sid) continue;
        const t = this.teams.get(teamId);
        if (t) out.push({ id: t.id, name: t.name });
      }
      return out as T[];
    }
    if (s.includes('from servers s join teams t on t.id = s.team_id')) {
      const srv = this.servers.get(String(params[0]));
      if (!srv?.team_id) return [] as T[];
      const t = this.teams.get(srv.team_id);
      return (t ? [{ id: t.id, name: t.name }] : []) as T[];
    }
    if (s.includes('from team_members tm join users u on u.id = tm.user_id')) {
      const ids = new Set(Array.isArray(params[0]) ? params[0].map(String) : []);
      const status = String(params[1] ?? 'active');
      const out: Array<{ team_id: string; user_id: string }> = [];
      for (const tm of this.teamMembers.values()) {
        if (!ids.has(tm.team_id)) continue;
        const u = this.users.get(tm.user_id);
        if ((u?.status ?? 'active') === status) out.push({ team_id: tm.team_id, user_id: tm.user_id });
      }
      return out as T[];
    }
    if (s.includes('from team_members tm join teams t on t.id = tm.team_id')) {
      const uid = String(params[0]);
      const out: Array<{ team_id: string; team_name: string; role: string }> = [];
      for (const tm of this.teamMembers.values()) {
        if (tm.user_id !== uid) continue;
        const t = this.teams.get(tm.team_id);
        if (t) out.push({ team_id: t.id, team_name: t.name, role: tm.role });
      }
      return out as T[];
    }
    if (s.includes('from team_members where user_id = $1')) {
      const uid = String(params[0]);
      return [...this.teamMembers.values()]
        .filter((tm) => tm.user_id === uid)
        .map((tm) => ({ team_id: tm.team_id })) as T[];
    }
    if (s.includes('from teams t join team_members tm')) {
      const uid = String(params[0]);
      const out: Array<{ id: string; name: string; role: string }> = [];
      for (const tm of this.teamMembers.values()) {
        if (tm.user_id !== uid) continue;
        const t = this.teams.get(tm.team_id);
        if (t) out.push({ id: t.id, name: t.name, role: tm.role });
      }
      return out as T[];
    }
    return [] as T[];
  }

  async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const s = norm(sql);
    if (s.includes('insert into teams')) {
      this.teams.set(String(params[0]), { id: String(params[0]), name: String(params[1]), owner_id: String(params[2]) });
      return { changes: 1 };
    }
    if (s.includes('insert into team_members')) {
      this.teamMembers.set(`${String(params[0])}:${String(params[1])}`, {
        team_id: String(params[0]),
        user_id: String(params[1]),
        role: String(params[2]),
      });
      return { changes: 1 };
    }
    if (s.includes('delete from team_members where team_id = $1 and user_id = $2')) {
      const existed = this.teamMembers.delete(`${String(params[0])}:${String(params[1])}`);
      return { changes: existed ? 1 : 0 };
    }
    if (s.includes('insert into server_shares')) {
      this.tabShares.set(String(params[0]), {
        id: params[0],
        server_id: params[1],
        target_kind: params[2],
        target_ref: params[3],
        role: params[4],
        target_user_id: params[5],
        created_by: params[6],
        expires_at: params[7],
        created_at: params[8],
        updated_at: params[8],
        revoked_at: null,
        exec_granted: false,
      });
      return { changes: 1 };
    }
    if (s.includes('insert into document_shares')) {
      this.docShares.set(String(params[0]), {
        id: params[0],
        server_id: params[1],
        target_kind: params[2],
        target_path: params[3],
        label: params[4],
        share_mode: params[5],
        target_user_id: params[6],
        share_token_hash: params[7],
        participant_label: params[8],
        access_code_hash: params[9],
        device_lock_enabled: params[10],
        bound_device_hash: null,
        redeemed_by_user_id: null,
        redeemed_at: null,
        role: params[11],
        allow_download: params[12],
        created_by: params[13],
        expires_at: params[14],
        revoked_at: null,
        created_at: params[15],
        updated_at: params[15],
      });
      return { changes: 1 };
    }
    if (s.includes('insert into settings')) {
      if (!s.includes('do nothing') || !this.settings.has(String(params[0]))) {
        this.settings.set(String(params[0]), String(params[1]));
      }
      return { changes: 1 };
    }
    if (s.includes('update settings set value')) {
      this.settings.set(String(params[2]), String(params[0]));
      return { changes: 1 };
    }
    if (s.includes('insert into remote_desktop_guest_bootstraps')) {
      this.rdBootstraps.set(String(params[0]), {
        ticket_hash: params[0],
        host_id: params[1],
        link_id: params[2],
        target_server_id: params[3],
        actor_source: params[4],
        mode: params[5],
        authority_generation: params[6],
        expiry_revision: params[7],
        credential_generation: params[8],
        browser_key_hash: params[9],
        browser_public_key_spki: params[10],
        resume_session_id: null,
        expires_at: params[11],
        redeemed_at: null,
        redeemed_by_server_id: null,
        actor_user_id: params[13] ?? null,
        actor_user_bound: params[14] === true,
      });
      return { changes: 1 };
    }
    if (s.includes('insert into remote_desktop_guest_sessions')) {
      this.rdGuestSessions.set(String(params[0]), { id: params[0], host_id: params[1] });
      return { changes: 1 };
    }
    if (s.includes('update remote_desktop_guest_bootstraps')) {
      const b = this.rdBootstraps.get(String(params[0]));
      if (b && b.redeemed_at === null) {
        b.redeemed_at = params[1];
        b.redeemed_by_server_id = params[2];
        return { changes: 1 };
      }
      return { changes: 0 };
    }
    return { changes: 1 };
  }
}

describe('Wave 2 Pair P3 thin optional contract and public route wiring', () => {
  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    vi.restoreAllMocks();
  });

  it('team.ts: wires POST /api/team create hook, forwards deny status/reason, and allows personal non-owner self-leave in OSS & legacy plugin modes', async () => {
    const db = new P3TestDb();
    const app = new Hono<{ Bindings: Env }>();
    app.route('/api/team', teamRoutes);
    const env = makeEnv(db);

    // 1. OSS mode: non-owner member can self-leave personal team, cannot remove another member, owner cannot self-leave
    const selfLeaveRes = await app.request('/api/team/team-1/member/member-1', {
      method: 'DELETE',
      headers: { Authorization: makeAuthHeader('member-1') },
    }, env);
    expect(selfLeaveRes.status).toBe(200);
    expect(db.teamMembers.has('team-1:member-1')).toBe(false);

    // Re-seed member-1 and verify non-owner cannot remove another member, owner cannot self-leave
    db.teamMembers.set('team-1:member-1', { team_id: 'team-1', user_id: 'member-1', role: 'member' });
    db.teamMembers.set('team-1:other-1', { team_id: 'team-1', user_id: 'other-1', role: 'member' });
    const removeOtherRes = await app.request('/api/team/team-1/member/other-1', {
      method: 'DELETE',
      headers: { Authorization: makeAuthHeader('member-1') },
    }, env);
    expect(removeOtherRes.status).toBe(403);

    const ownerSelfLeaveRes = await app.request('/api/team/team-1/member/owner-1', {
      method: 'DELETE',
      headers: { Authorization: makeAuthHeader('owner-1') },
    }, env);
    expect(ownerSelfLeaveRes.status).toBe(403);
    expect(await ownerSelfLeaveRes.json()).toEqual({ error: 'forbidden', reason: 'owner_target_protected' });

    // 2. Legacy plugin missing P3 hooks: POST /api/team works without crashing
    __setLoadedEnterpriseServerPluginForTests(makeLegacyPlugin());
    const legacyCreateRes = await app.request('/api/team', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Legacy Team' }),
    }, env);
    expect(legacyCreateRes.status).toBe(201);

    // 3. Active plugin mode: POST /api/team invokes action:'create', forwards 400/404/reason, and remove_member can block self-leave in enterprise departments
    const calls: EnterpriseTeamMutationContext[] = [];
    __setLoadedEnterpriseServerPluginForTests({
      ...makeLegacyPlugin(),
      handleTeamMutation: async (_tx, ctx) => {
        calls.push(ctx);
        if (ctx.action === 'create') {
          return { outcome: 'deny', status: 403, error: 'enterprise_personal_team_forbidden', reason: 'ent_managed' };
        }
        if (ctx.action === 'add_member') {
          return { outcome: 'deny', status: 404, error: 'user_not_found', reason: 'cross_tenant' };
        }
        if (ctx.action === 'remove_member' && ctx.actorUserId === ctx.targetUserId) {
          return { outcome: 'deny', status: 403, error: 'enterprise_department_self_leave_forbidden' };
        }
        return { outcome: 'passthrough' };
      },
    });

    const createDeny = await app.request('/api/team', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Personal' }),
    }, env);
    expect(createDeny.status).toBe(403);
    expect(await createDeny.json()).toEqual({ error: 'enterprise_personal_team_forbidden', reason: 'ent_managed' });

    const addMemberDeny = await app.request('/api/team/team-1/member', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: 'other1', role: 'member' }),
    }, env);
    expect(addMemberDeny.status).toBe(404);
    expect(await addMemberDeny.json()).toEqual({ error: 'user_not_found', reason: 'cross_tenant' });

    const entSelfLeave = await app.request('/api/team/team-1/member/member-1', {
      method: 'DELETE',
      headers: { Authorization: makeAuthHeader('member-1') },
    }, env);
    expect(entSelfLeave.status).toBe(403);
    expect(calls.map((c) => c.action)).toEqual(['create', 'add_member', 'remove_member']);
  });

  it('tab-sharing: invokes authorizeServerShareInTx at grant (POST & PATCH escalations/renewals) & redeem, hides cross-tenant reasons identically to unknown user', async () => {
    const db = new P3TestDb();
    const app = new Hono<{ Bindings: Env }>();
    app.route('/api', tabSharingRoutes);
    const env = makeEnv(db);

    const hookCalls: EnterpriseServerShareAuthContext[] = [];
    let grantDenyMode: 'none' | 'cross_tenant_with_reason' | 'hide_target_403' | 'policy_403' = 'cross_tenant_with_reason';
    let denyRedeem = true;
    __setLoadedEnterpriseServerPluginForTests({
      ...makeLegacyPlugin(),
      authorizeServerShareInTx: async (_tx, ctx) => {
        hookCalls.push(ctx);
        if (ctx.stage === 'grant' && ctx.targetUserId === 'other-1') {
          if (grantDenyMode === 'hide_target_403') {
            return { allowed: false, status: 403, error: 'tenant_mismatch', reason: 'secret_org', hideTarget: true };
          }
          // Cross-tenant target denial returns 404/400 with internal reason -> route must return exact fixed unknown-user JSON
          return { allowed: false, status: 404, error: 'user_not_found', reason: 'internal_cross_tenant_leak' };
        }
        if (ctx.stage === 'grant' && ctx.targetUserId === 'member-1' && grantDenyMode === 'policy_403') {
          return { allowed: false, status: 403, error: 'enterprise_share_escalation_forbidden', reason: 'locked_down' };
        }
        if (ctx.stage === 'redeem' && denyRedeem) {
          return { allowed: false, status: 403, error: 'cross_tenant_denied' };
        }
        return { allowed: true };
      },
    });

    // Baseline unknown user payload
    const unknownUserRes = await app.request('/api/server/srv-1/shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetUser: 'nonexistent-user',
        role: 'viewer',
        target: { kind: 'server', serverId: 'srv-1' },
      }),
    }, env);
    const unknownBody = await unknownUserRes.json();
    expect(unknownUserRes.status).toBe(400);
    expect(unknownBody).toEqual({ error: 'invalid_body', reason: 'target_user_unavailable' });

    // Cross-tenant 404 + internal reason must match unknownUserRes status and full JSON identically
    const crossTenantRes = await app.request('/api/server/srv-1/shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetUser: 'other1',
        role: 'viewer',
        target: { kind: 'server', serverId: 'srv-1' },
      }),
    }, env);
    expect(crossTenantRes.status).toBe(unknownUserRes.status);
    expect(await crossTenantRes.json()).toEqual(unknownBody);

    // Explicit hideTarget:true on 403 must also match unknownUserRes status and full JSON identically
    grantDenyMode = 'hide_target_403';
    const hidden403Res = await app.request('/api/server/srv-1/shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetUser: 'other1',
        role: 'viewer',
        target: { kind: 'server', serverId: 'srv-1' },
      }),
    }, env);
    expect(hidden403Res.status).toBe(unknownUserRes.status);
    expect(await hidden403Res.json()).toEqual(unknownBody);

    const allowedGrantRes = await app.request('/api/server/srv-1/shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetUser: 'member1',
        role: 'viewer',
        expiresAt: NOW + 10_000,
        target: { kind: 'server', serverId: 'srv-1' },
      }),
    }, env);
    expect(allowedGrantRes.status).toBe(201);
    const createdShare = (await allowedGrantRes.json() as { share: { id: string } }).share;

    // PATCH escalation/renewal must enforce authorizeServerShareInTx when plugin blocks grants
    grantDenyMode = 'policy_403';
    const escalateRole = await app.request(`/api/server/srv-1/shares/${createdShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'participant' }),
    }, env);
    expect(escalateRole.status).toBe(403);
    expect(await escalateRole.json()).toEqual({ error: 'enterprise_share_escalation_forbidden', reason: 'locked_down' });
    expect(db.tabShares.get(createdShare.id)?.role).toBe('viewer');

    const renewExpiry = await app.request(`/api/server/srv-1/shares/${createdShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresAt: NOW + 99_999 }),
    }, env);
    expect(renewExpiry.status).toBe(403);
    expect(db.tabShares.get(createdShare.id)?.expires_at).toBe(NOW + 10_000);

    const clearExpiry = await app.request(`/api/server/srv-1/shares/${createdShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresAt: null }),
    }, env);
    expect(clearExpiry.status).toBe(403);
    expect(db.tabShares.get(createdShare.id)?.expires_at).toBe(NOW + 10_000);

    // Pure tightening (shortening expiry) succeeds even while escalations are denied
    const tightenRes = await app.request(`/api/server/srv-1/shares/${createdShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresAt: NOW + 5_000 }),
    }, env);
    expect(tightenRes.status).toBe(200);
    expect(db.tabShares.get(createdShare.id)?.expires_at).toBe(NOW + 5_000);

    // Redeem stage filters GET /api/shares and blocks resolveEffectiveShareCoverage
    const listRes = await app.request('/api/shares', {
      headers: { Authorization: makeAuthHeader('member-1') },
    }, env);
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({ shares: [] });
    expect(await listActiveSharesForUser(db, 'member-1', NOW)).toEqual([]);
    const cov = await resolveEffectiveShareCoverage(db, {
      userId: 'member-1',
      target: { kind: 'server', serverId: 'srv-1' },
      now: NOW,
    });
    expect(cov).toBeNull();
    expect(hookCalls.some((c) => c.kind === 'tab_share' && c.stage === 'grant')).toBe(true);
    expect(hookCalls.some((c) => c.kind === 'tab_share' && c.stage === 'redeem')).toBe(true);
    denyRedeem = false;
  });

  it('document-sharing: enforces authorizeServerShareInTx at grant (POST & PATCH), external verify, shared-with-me list, magic_invite, and access check', async () => {
    const db = new P3TestDb();
    const app = new Hono<{ Bindings: Env }>();
    app.route('/api', documentSharingRoutes);
    const env = makeEnv(db);

    const calls: EnterpriseServerShareAuthContext[] = [];
    let allowExternalGrant = false;
    let blockUserGrant = true;
    let blockRedeem = false;
    __setLoadedEnterpriseServerPluginForTests({
      ...makeLegacyPlugin(),
      authorizeServerShareInTx: async (_tx, ctx) => {
        calls.push(ctx);
        if (ctx.stage === 'grant' && ctx.shareMode === 'external_link' && !allowExternalGrant) {
          return { allowed: false, status: 403, error: 'enterprise_external_share_forbidden' };
        }
        if (ctx.stage === 'grant' && ctx.shareMode === 'user' && ctx.targetUserId === 'other-1') {
          return { allowed: false, status: 403, error: 'cross_tenant', reason: 'org_b', hideTarget: true };
        }
        if (ctx.stage === 'grant' && ctx.shareMode === 'user' && ctx.targetUserId === 'member-1' && blockUserGrant) {
          return { allowed: false, status: 403, error: 'enterprise_doc_escalation_forbidden', reason: 'policy_locked' };
        }
        if (ctx.stage === 'redeem' && blockRedeem) {
          return { allowed: false, status: 403, error: 'enterprise_external_share_forbidden' };
        }
        return { allowed: true };
      },
    });

    const userDeny = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetPath: '/docs/a.md', shareMode: 'user', targetUser: 'other1' }),
    }, env);
    expect(userDeny.status).toBe(404);
    expect(await userDeny.json()).toEqual({ error: 'target_user_not_found' });

    const extDeny = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetPath: '/docs/a.md', shareMode: 'external_link' }),
    }, env);
    expect(extDeny.status).toBe(403);
    expect(await extDeny.json()).toEqual({ error: 'enterprise_external_share_forbidden' });

    // Create an external_link while grant allowed, then deny at redeem -> POST /verify writes NO bind/pin/cookie
    allowExternalGrant = true;
    const extAllow = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetPath: '/docs/secret-ext.md',
        shareMode: 'external_link',
        deviceLockEnabled: true,
        accessCode: '1234',
      }),
    }, env);
    expect(extAllow.status).toBe(201);
    const { share: extShare, shareToken: extToken } = await extAllow.json() as { share: { id: string }; shareToken: string };
    allowExternalGrant = false;

    blockRedeem = true;
    const verifyDeniedRes = await app.request(`/api/doc-shares/external/${extToken}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessCode: '1234' }),
    }, env);
    expect(verifyDeniedRes.status).toBe(403);
    expect(verifyDeniedRes.headers.get('set-cookie')).toBeNull();
    expect(db.docShares.get(extShare.id)?.bound_device_hash).toBeNull();
    expect(hasVerifiedExternalSharePin(extShare.id, String(db.docShares.get(extShare.id)?.access_code_hash), 'user:member-1')).toBe(false);

    // Same helper called from auth-relay callback writes zero device binding on redeem denial
    const relayDenied = await verifyAndBindExternalShareDevice(db, { rawToken: extToken, accessCode: '1234', userId: 'member-1', now: NOW });
    expect(relayDenied).toEqual({ ok: false, status: 403, error: 'enterprise_external_share_forbidden' });
    expect(db.docShares.get(extShare.id)?.bound_device_hash).toBeNull();

    // Create an unlocked external_link with accessCode '5678' and prove browse?accessCode=5678 NEVER caches verified PIN when redeem is denied
    allowExternalGrant = true;
    blockRedeem = false;
    const pinBrowseCreate = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetPath: '/docs/pin-inline.md',
        shareMode: 'external_link',
        deviceLockEnabled: false,
        accessCode: '5678',
      }),
    }, env);
    expect(pinBrowseCreate.status).toBe(201);
    const { share: pinShare, shareToken: pinToken } = await pinBrowseCreate.json() as { share: { id: string }; shareToken: string };
    allowExternalGrant = false;

    blockRedeem = true;
    const callerDeviceToken = 'dev-caller-123';
    const browseDeniedWithPin = await app.request(`/api/doc-shares/external/${pinToken}/browse?accessCode=5678`, {
      headers: { 'x-doc-device-token': callerDeviceToken },
    }, env);
    expect(browseDeniedWithPin.status).toBe(403);
    const pinCodeHash = String(db.docShares.get(pinShare.id)?.access_code_hash);
    expect(hasVerifiedExternalSharePin(pinShare.id, pinCodeHash, callerDeviceToken)).toBe(false);

    // Even after redeem stops blocking, retrying without accessCode must still require PIN because the denied browse cached nothing
    blockRedeem = false;
    const retryWithoutPin = await app.request(`/api/doc-shares/external/${pinToken}/browse`, {
      headers: { 'x-doc-device-token': callerDeviceToken },
    }, env);
    expect(retryWithoutPin.status).toBe(403);
    expect(await retryWithoutPin.json()).toEqual({ error: 'forbidden', reason: 'access_code_verification_required' });

    // Legitimate browse WITH matching PIN succeeds, caches verified PIN, and allows subsequent device-token browse
    const browseAllowedWithPin = await app.request(`/api/doc-shares/external/${pinToken}/browse?accessCode=5678`, {
      headers: { 'x-doc-device-token': callerDeviceToken },
    }, env);
    expect(browseAllowedWithPin.status).toBe(200);
    expect(hasVerifiedExternalSharePin(pinShare.id, pinCodeHash, callerDeviceToken)).toBe(true);
    const browseCachedAfterSuccess = await app.request(`/api/doc-shares/external/${pinToken}/browse`, {
      headers: { 'x-doc-device-token': callerDeviceToken },
    }, env);
    expect(browseCachedAfterSuccess.status).toBe(200);

    // Regression: if access_code_hash rotates between the route's initial share lookup
    // and resolveEffectiveDocumentAccess reading the current share row, inline PIN '5678'
    // MUST be rejected (no stale boolean bypass) and MUST NOT cache under old or new hash.
    const staleCallerDeviceToken = 'dev-caller-stale-pin';
    const rotatedHash = sha256Hex('9999');
    const origBrowseQueryOne = db.queryOne.bind(db);
    let rotatedBetweenReads = false;
    const browseSpy = vi.spyOn(db, 'queryOne').mockImplementation(async (sql, params = []) => {
      const s = norm(sql);
      if (
        !rotatedBetweenReads &&
        s.includes('from document_shares') &&
        s.includes('server_id') &&
        s.includes('share_token_hash')
      ) {
        rotatedBetweenReads = true;
        const row = db.docShares.get(pinShare.id);
        if (row) row.access_code_hash = rotatedHash;
      }
      return origBrowseQueryOne(sql, params);
    });
    const browseStalePinRace = await app.request(`/api/doc-shares/external/${pinToken}/browse?accessCode=5678`, {
      headers: { 'x-doc-device-token': staleCallerDeviceToken },
    }, env);
    browseSpy.mockRestore();
    expect(rotatedBetweenReads).toBe(true);
    expect(browseStalePinRace.status).toBe(403);
    expect(await browseStalePinRace.json()).toEqual({ error: 'forbidden', reason: 'access_code_verification_required' });
    expect(hasVerifiedExternalSharePin(pinShare.id, pinCodeHash, staleCallerDeviceToken)).toBe(false);
    expect(hasVerifiedExternalSharePin(pinShare.id, rotatedHash, staleCallerDeviceToken)).toBe(false);

    // Direct resolveEffectiveDocumentAccess call with a mismatched verifiedPin hash also denies
    const directMismatch = await resolveEffectiveDocumentAccess(db, {
      serverId: 'srv-1',
      externalShareToken: pinToken,
      deviceToken: staleCallerDeviceToken,
      verifiedPin: { shareId: pinShare.id, accessCodeHash: pinCodeHash },
      filePath: '/docs/pin-inline.md',
      now: NOW,
    });
    expect(directMismatch.allowed).toBe(false);
    expect(directMismatch.reason).toBe('access_code_verification_required');

    // Supplying the new PIN '9999' succeeds and caches only under the new hash
    const browseNewPin = await app.request(`/api/doc-shares/external/${pinToken}/browse?accessCode=9999`, {
      headers: { 'x-doc-device-token': staleCallerDeviceToken },
    }, env);
    expect(browseNewPin.status).toBe(200);
    expect(hasVerifiedExternalSharePin(pinShare.id, rotatedHash, staleCallerDeviceToken)).toBe(true);
    expect(hasVerifiedExternalSharePin(pinShare.id, pinCodeHash, staleCallerDeviceToken)).toBe(false);

    // Allow magic_invite grant, then deny at redeem
    const magicGrant = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetPath: '/docs/a.md', shareMode: 'magic_invite' }),
    }, env);
    expect(magicGrant.status).toBe(201);
    const { shareToken } = await magicGrant.json() as { shareToken: string };

    blockRedeem = true;
    const redeemDenied = await redeemMagicInviteShare(db, {
      rawToken: shareToken,
      displayName: 'Guest',
      now: NOW,
    });
    expect(redeemDenied).toEqual({ ok: false, status: 403, error: 'enterprise_external_share_forbidden' });

    // Create two user shares while grant allowed -> check shared-with-me filtering + PATCH escalation/renewal denial
    blockUserGrant = false;
    const userAllow = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetPath: '/docs/a.md',
        shareMode: 'user',
        targetUser: 'member1',
        role: 'viewer',
        allowDownload: false,
        expiresAt: NOW + 10_000,
      }),
    }, env);
    expect(userAllow.status).toBe(201);
    const createdDocShare = (await userAllow.json() as { share: { id: string } }).share;

    const userAllow2 = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetPath: '/docs/b.md',
        shareMode: 'user',
        targetUser: 'member1',
        role: 'viewer',
      }),
    }, env);
    expect(userAllow2.status).toBe(201);

    // shared-with-me filters out denied shares and deduplicates per (serverId, shareMode)
    const beforeListCalls = calls.length;
    const sharedWithMeDenied = await app.request('/api/doc-shares/shared-with-me', {
      headers: { Authorization: makeAuthHeader('member-1') },
    }, env);
    expect(sharedWithMeDenied.status).toBe(200);
    expect(await sharedWithMeDenied.json()).toEqual({ shares: [] });
    expect(calls.slice(beforeListCalls).filter((c) => c.stage === 'redeem')).toHaveLength(1);

    // PATCH escalation / renewal denied atomically without mutating DB row; metadata/tightening allowed
    blockUserGrant = true;
    const patchEscalateRole = await app.request(`/api/server/srv-1/doc-shares/${createdDocShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'editor' }),
    }, env);
    expect(patchEscalateRole.status).toBe(403);
    expect(db.docShares.get(createdDocShare.id)?.role).toBe('viewer');

    const patchAllowDownload = await app.request(`/api/server/srv-1/doc-shares/${createdDocShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowDownload: true }),
    }, env);
    expect(patchAllowDownload.status).toBe(403);
    expect(db.docShares.get(createdDocShare.id)?.allow_download).toBe(false);

    const patchExtendExpiry = await app.request(`/api/server/srv-1/doc-shares/${createdDocShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresAt: NOW + 99_999 }),
    }, env);
    expect(patchExtendExpiry.status).toBe(403);
    expect(db.docShares.get(createdDocShare.id)?.expires_at).toBe(NOW + 10_000);

    const patchTighten = await app.request(`/api/server/srv-1/doc-shares/${createdDocShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Restricted A', expiresAt: NOW + 5_000 }),
    }, env);
    expect(patchTighten.status).toBe(200);
    expect(db.docShares.get(createdDocShare.id)?.label).toBe('Restricted A');

    // External link PATCH loosening accessCode, deviceLockEnabled, or resetDeviceLock must invoke grant policy while denied
    const extStored = db.docShares.get(extShare.id)!;
    extStored.bound_device_hash = 'bound-hash-1';
    const clearAccessCode = await app.request(`/api/server/srv-1/doc-shares/${extShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessCode: null }),
    }, env);
    expect(clearAccessCode.status).toBe(403);
    expect(db.docShares.get(extShare.id)?.access_code_hash).toBeTruthy();

    const disableDeviceLock = await app.request(`/api/server/srv-1/doc-shares/${extShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceLockEnabled: false }),
    }, env);
    expect(disableDeviceLock.status).toBe(403);
    expect(db.docShares.get(extShare.id)?.device_lock_enabled).toBe(true);
    expect(db.docShares.get(extShare.id)?.bound_device_hash).toBe('bound-hash-1');

    const resetDeviceLock = await app.request(`/api/server/srv-1/doc-shares/${extShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ resetDeviceLock: true }),
    }, env);
    expect(resetDeviceLock.status).toBe(403);
    expect(db.docShares.get(extShare.id)?.bound_device_hash).toBe('bound-hash-1');

    const extMetadataEdit = await app.request(`/api/server/srv-1/doc-shares/${extShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Locked Link Renamed' }),
    }, env);
    expect(extMetadataEdit.status).toBe(200);
    expect(db.docShares.get(extShare.id)?.label).toBe('Locked Link Renamed');

    const effDenied = await resolveEffectiveDocumentAccess(db, {
      serverId: 'srv-1',
      userId: 'member-1',
      filePath: '/docs/a.md',
      now: NOW,
    });
    expect(effDenied.allowed).toBe(false);
    expect(effDenied.reason).toBe('enterprise_external_share_forbidden');
    expect(calls.filter((c) => c.kind === 'daemon_doc_share').length).toBeGreaterThanOrEqual(8);
  });

  it('remote-desktop guest & unattended: enforces authorizeServerShareInTx at grant and redeem without leaking pre-proof oracle', async () => {
    const db = new P3TestDb();
    db.rdHosts.set('host-ent-1', { id: 'host-ent-1', owner_user_id: 'owner-1', merge_state: 'resolved' });
    db.rdPrivacy.set('host-ent-1', 'shielded');
    db.rdPasswords.set('host-ent-1', { host_id: 'host-ent-1', generation: 1, disabled_at: null });
    db.rdPublicIds.set('5829417362', { public_id: '5829417362', host_id: 'host-ent-1', status: 'active' });

    const seen: EnterpriseServerShareAuthContext[] = [];
    let denyLinksAndPasswords = true;
    __setLoadedEnterpriseServerPluginForTests({
      ...makeLegacyPlugin(),
      authorizeServerShareInTx: async (_tx, ctx) => {
        seen.push(ctx);
        if (ctx.shareMode === 'disable' || ctx.shareMode === 'revoke') {
          return { allowed: true };
        }
        if (denyLinksAndPasswords) {
          return { allowed: false, status: 403, error: 'enterprise_external_share_forbidden' };
        }
        return { allowed: true };
      },
    });

    const validReqId1 = Buffer.alloc(32, 1).toString('base64url');
    await expect(createGuestLink(db, {
      ownerUserId: 'owner-1',
      accountSession: { kind: 'web', id: 'sess-1', userId: 'owner-1' } as never,
      hostId: 'host-ent-1',
      creationRequestId: validReqId1,
      tokenHashVersion: REMOTE_DESKTOP_LINK_TOKEN.HASH_VERSION,
      tokenHash: 'a'.repeat(64),
      kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      label: 'Guest link',
      privacy: { epochId: 'ep-1', revision: 1 },
      now: NOW,
    })).rejects.toBeInstanceOf(LinkPolicyDeniedError);

    await expect(applyUnattendedPasswordMutationTx(db, {
      accountSession: { kind: 'web', id: 'sess-1', userId: 'owner-1' } as never,
      privacyEpoch: { epochId: 'ep-1', revision: 1 },
      mutation: { hostId: 'host-ent-1', action: 'rotate', requestId: '22222222-2222-4222-8222-222222222222' },
      material: { verifierVersion: 'scrypt-v1', verifier: 'v', salt: 's', pepperVersion: 1 },
      now: NOW,
    })).rejects.toBeInstanceOf(UnattendedPasswordPolicyDeniedError);

    // Disable must pass 'disable' shareMode so owner can always disable existing credential
    await expect(applyUnattendedPasswordMutationTx(db, {
      accountSession: { kind: 'web', id: 'sess-1', userId: 'owner-1' } as never,
      privacyEpoch: { epochId: 'ep-1', revision: 1 },
      mutation: { hostId: 'host-ent-1', action: 'disable', requestId: '33333333-3333-4333-8333-333333333333' },
      material: null,
      now: NOW,
    })).resolves.toMatchObject({ hostId: 'host-ent-1', state: 'disabled', generation: 2 });

    // Test redeem-stage checks on issueNodePasswordBootstrap & redeemBootstrapForRoute & resolveLinkProof
    db.rdPrivacy.set('host-ent-1', 'idle');
    db.rdPasswords.set('host-ent-1', { host_id: 'host-ent-1', generation: 1, disabled_at: null });
    const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spkiBuf = kp.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const spki = spkiBuf.toString('base64url');
    const thumb = createHash('sha256').update(spkiBuf).digest('base64url');

    const deniedPasswordBoot = await issueNodePasswordBootstrap(db, {
      hostId: 'host-ent-1',
      publicNodeId: '5829417362',
      credentialGeneration: 1,
      browserPublicKeySpki: spki,
      browserKeyThumbprint: thumb,
      actorUserId: 'member-1',
      fullEndpointEligible: async () => true,
      endpointEligible: async () => true,
      now: NOW,
    });
    expect(deniedPasswordBoot).toBeNull();

    // Test resolveLinkProof refusal when plugin blocks redeem
    const { privateKey } = kp;
    const challenge = Buffer.alloc(32, 7).toString('base64url');
    const challengeId = Buffer.alloc(32, 9).toString('base64url');
    const claimSig = sign(
      'sha256',
      remoteDesktopBrowserClaimSignaturePreimage(
        Buffer.from(challengeId, 'base64url'),
        Buffer.from(challenge, 'base64url'),
        Buffer.from(thumb, 'base64url'),
      ),
      { key: privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url');
    const origQueryOne = db.queryOne.bind(db);
    vi.spyOn(db, 'queryOne').mockImplementation(async (sql, params) => {
      const s = norm(sql);
      if (s.includes('update remote_desktop_guest_claim_challenges')) {
        const chalRes = await issueClaimChallenge(db, { token: 'x'.repeat(43), now: NOW }).catch(() => null);
        void chalRes;
        return {
          challenge_hash: (await import('../src/services/remote-desktop-guest-crypto.js')).hashChallengeMaterial(CHALLENGE_HASH_DOMAIN.VALUE, challenge),
          link_id: 'link-1',
          expires_at: NOW + 60_000,
        };
      }
      if (s.includes('from remote_desktop_guest_links') && s.includes('where id = $1')) {
        return {
          id: 'link-1',
          host_id: 'host-ent-1',
          access_mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
          attendance: REMOTE_DESKTOP_LINK_KIND.ATTENDED,
          use_policy: 'reusable',
          state: 'active',
          expires_at: null,
          authority_generation: 1,
          expiry_revision: 1,
        };
      }
      return origQueryOne(sql, params);
    });

    let proofRefusal: string | null = null;
    const linkProofDenied = await resolveLinkProof(db, {
      proof: {
        keyAlgorithm: REMOTE_DESKTOP_BROWSER_CLAIM.KEY_ALGORITHM,
        challengeId,
        challenge,
        browserPublicKeySpki: spki,
        browserKeyThumbprint: thumb,
        signature: claimSig,
      },
      actorUserId: 'other-1',
      fullEndpointEligible: async () => true,
      endpointEligible: async () => true,
      now: NOW,
      onRefusal: (r) => { proofRefusal = r; },
    });
    expect(linkProofDenied.ok).toBe(false);
    expect(proofRefusal).toBe(REMOTE_DESKTOP_LINK_PROOF_REFUSAL.INVITATION_UNAVAILABLE);

    // Ensure mutateGuestLink REVOKE passes shareMode='revoke'
    db.rdGuestLinks.set('link-1', {
      id: 'link-1',
      host_id: 'host-ent-1',
      owner_user_id: 'owner-1',
      token_hash: 'a'.repeat(64),
      creation_request_id: '44444444-4444-4444-8444-444444444444',
      normalized_policy_hash: 'p',
      label: 'L',
      attendance: REMOTE_DESKTOP_LINK_KIND.ATTENDED,
      access_mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      use_policy: 'reusable',
      expires_at: null,
      authority_generation: 1,
      expiry_revision: 1,
      commit_revision: 1,
      state: 'active',
      created_at: NOW,
    });
    vi.restoreAllMocks();

    // Issue unattended password bootstrap bound to 'member-1', then verify subject-sensitive final redeem & rollback
    denyLinksAndPasswords = false;
    const allowedUsers = new Set<string>(['member-1', 'owner-1']);
    __setLoadedEnterpriseServerPluginForTests({
      ...makeLegacyPlugin(),
      authorizeServerShareInTx: async (_tx, ctx) => {
        seen.push(ctx);
        if (ctx.stage === 'redeem' && ctx.kind === 'remote_desktop_unattended') {
          if (ctx.shareMode !== 'unattended' || !ctx.actorUserId || !allowedUsers.has(ctx.actorUserId)) {
            return { allowed: false, status: 403, error: 'enterprise_external_share_forbidden' };
          }
        }
        return { allowed: true };
      },
    });

    const issuedForOther = await issueNodePasswordBootstrap(db, {
      hostId: 'host-ent-1',
      publicNodeId: '5829417362',
      credentialGeneration: 1,
      browserPublicKeySpki: spki,
      browserKeyThumbprint: thumb,
      actorUserId: 'other-1',
      fullEndpointEligible: async () => true,
      endpointEligible: async () => true,
      now: NOW,
    });
    expect(issuedForOther).toBeNull();

    const issuedBoot = await issueNodePasswordBootstrap(db, {
      hostId: 'host-ent-1',
      publicNodeId: '5829417362',
      credentialGeneration: 1,
      browserPublicKeySpki: spki,
      browserKeyThumbprint: thumb,
      actorUserId: 'member-1',
      fullEndpointEligible: async () => true,
      endpointEligible: async () => true,
      now: NOW,
    });
    expect(issuedBoot).not.toBeNull();

    // Revoke member-1 after issue and confirm final route redeem passes actorUserId='member-1', targetUserId='member-1', shareMode='unattended', denies admission, and rolls back
    allowedUsers.delete('member-1');
    const seenLenBeforeRoute = seen.length;
    const bootSig = sign(
      'sha256',
      remoteDesktopBootstrapSignaturePreimage(
        Buffer.from(issuedBoot!.bootstrapTicket, 'base64url'),
        Buffer.from(thumb, 'base64url'),
      ),
      { key: privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url');
    const routeRedeemResult = await redeemBootstrapForRoute({
      db,
      proof: {
        ticket: issuedBoot!.bootstrapTicket,
        browserKeyThumbprint: thumb,
        signature: bootSig,
      },
      redeemingServerId: 'srv-1',
      routeGeneration: 1,
      clientIp: '192.0.2.10',
      now: NOW,
    });
    expect(routeRedeemResult).toBeNull();
    const finalRouteRedeemCalls = seen.slice(seenLenBeforeRoute).filter((c) => c.kind === 'remote_desktop_unattended' && c.stage === 'redeem');
    expect(finalRouteRedeemCalls).toHaveLength(1);
    expect(finalRouteRedeemCalls[0]).toMatchObject({
      actorUserId: 'member-1',
      targetUserId: 'member-1',
      shareMode: 'unattended',
      serverId: 'srv-1',
      hostId: 'host-ent-1',
    });
    expect(db.rdGuestSessions.size).toBe(0);
    for (const row of db.rdBootstraps.values()) {
      expect(row.redeemed_at).toBeNull();
    }

    // Anonymous guest link keeps actorUserId=null & shareMode='attended' at both resolve & final redeem
    const anonCalls: EnterpriseServerShareAuthContext[] = [];
    __setLoadedEnterpriseServerPluginForTests({
      ...makeLegacyPlugin(),
      authorizeServerShareInTx: async (_tx, ctx) => {
        anonCalls.push(ctx);
        if (ctx.stage === 'redeem' && ctx.serverId === 'srv-1') {
          return anonCalls.filter((c) => c.stage === 'redeem').length > 1
            ? { allowed: false, status: 403, error: 'anon_denied_on_final_redeem' }
            : { allowed: true };
        }
        return { allowed: true };
      },
    });
    const anonChallenge = Buffer.alloc(32, 8).toString('base64url');
    const anonChallengeId = Buffer.alloc(32, 10).toString('base64url');
    const anonSig = sign(
      'sha256',
      remoteDesktopBrowserClaimSignaturePreimage(
        Buffer.from(anonChallengeId, 'base64url'),
        Buffer.from(anonChallenge, 'base64url'),
        Buffer.from(thumb, 'base64url'),
      ),
      { key: privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url');
    const anonOrigQueryOne = db.queryOne.bind(db);
    vi.spyOn(db, 'queryOne').mockImplementation(async (sql, params) => {
      const s = norm(sql);
      if (s.includes('update remote_desktop_guest_claim_challenges')) {
        return {
          challenge_hash: (await import('../src/services/remote-desktop-guest-crypto.js')).hashChallengeMaterial(CHALLENGE_HASH_DOMAIN.VALUE, anonChallenge),
          link_id: 'link-1',
          expires_at: NOW + 60_000,
        };
      }
      if (s.includes('from remote_desktop_guest_links') && s.includes('where id = $1')) {
        return {
          id: 'link-1',
          host_id: 'host-ent-1',
          access_mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
          attendance: REMOTE_DESKTOP_LINK_KIND.ATTENDED,
          use_policy: 'reusable',
          state: 'active',
          expires_at: null,
          authority_generation: 1,
          expiry_revision: 1,
        };
      }
      return anonOrigQueryOne(sql, params);
    });
    const anonResolve = await resolveLinkProof(db, {
      proof: {
        keyAlgorithm: REMOTE_DESKTOP_BROWSER_CLAIM.KEY_ALGORITHM,
        challengeId: anonChallengeId,
        challenge: anonChallenge,
        browserPublicKeySpki: spki,
        browserKeyThumbprint: thumb,
        signature: anonSig,
      },
      actorUserId: null,
      fullEndpointEligible: async () => true,
      endpointEligible: async () => true,
      now: NOW,
    });
    expect(anonResolve.ok).toBe(true);
    if (anonResolve.ok) {
      const anonBootSig = sign(
        'sha256',
        remoteDesktopBootstrapSignaturePreimage(
          Buffer.from(anonResolve.bootstrapTicket, 'base64url'),
          Buffer.from(thumb, 'base64url'),
        ),
        { key: privateKey, dsaEncoding: 'ieee-p1363' },
      ).toString('base64url');
      const anonRouteRes = await redeemBootstrapForRoute({
        db,
        proof: { ticket: anonResolve.bootstrapTicket, browserKeyThumbprint: thumb, signature: anonBootSig },
        redeemingServerId: 'srv-1',
        routeGeneration: 2,
        clientIp: '192.0.2.10',
        now: NOW,
      });
      expect(anonRouteRes).toBeNull();
    }
    expect(anonCalls.filter((c) => c.stage === 'redeem').map((c) => ({ actorUserId: c.actorUserId, shareMode: c.shareMode }))).toEqual([
      { actorUserId: null, shareMode: 'attended' },
      { actorUserId: null, shareMode: 'attended' },
    ]);
    vi.restoreAllMocks();

    expect(seen.some((c) => c.kind === 'remote_desktop_guest' && c.stage === 'grant')).toBe(true);
    expect(seen.some((c) => c.kind === 'remote_desktop_unattended' && c.stage === 'grant' && c.shareMode === 'unattended')).toBe(true);
    expect(seen.some((c) => c.kind === 'remote_desktop_unattended' && c.stage === 'grant' && c.shareMode === 'disable')).toBe(true);
    expect(seen.some((c) => c.kind === 'remote_desktop_guest' && c.stage === 'redeem')).toBe(true);
    expect(seen.some((c) => c.kind === 'remote_desktop_unattended' && c.stage === 'redeem')).toBe(true);
    // Keep TypeScript happy about imported helpers referenced in negative tests
    expect(typeof mutateGuestLink).toBe('function');
    expect(REMOTE_DESKTOP_LINK_MUTATION.REVOKE).toBe('revoke');
  });

  it('remote-voice: enforces authorizeVoiceServerShare on publish, filter_visible, and connect when plugin is present, and OSS admin gate when absent', async () => {
    const db = new P3TestDb();
    const env = makeEnv(db);
    const app = new Hono<{ Bindings: Env }>();
    app.route('/api/voice', remoteVoiceRoutes);

    // 1. OSS mode: non-admin denied 403 & canShareOwnProviderToServer=false
    const ossListNonAdmin = await app.request('/api/voice/providers', {
      headers: { Authorization: makeAuthHeader('member-1') },
    }, env);
    expect(ossListNonAdmin.status).toBe(200);
    expect(await ossListNonAdmin.json()).toMatchObject({ canShareOwnProviderToServer: false });

    const ossPutNonAdmin = await app.request('/api/voice/server-shared-providers', {
      method: 'PUT',
      headers: { Authorization: makeAuthHeader('member-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'pc-1', shared: true }),
    }, env);
    expect(ossPutNonAdmin.status).toBe(403);

    // 2. Plugin mode: custom publish allowance & tenant filter_visible + connect isolation on RemoteVoiceHub
    const voiceCalls: EnterpriseVoiceShareContext[] = [];
    __setLoadedEnterpriseServerPluginForTests({
      ...makeLegacyPlugin(),
      authorizeVoiceServerShare: async (_db, ctx) => {
        voiceCalls.push(ctx);
        if (ctx.action === 'publish') {
          return ctx.actorUserId === 'member-1'
            ? { allowed: true }
            : { allowed: false, status: 403, error: 'forbidden' };
        }
        if (ctx.action === 'filter_visible') {
          // member-1 sees owner-1, other-1 sees nobody
          const allowed = ctx.actorUserId === 'member-1'
            ? (ctx.providerOwnerUserIds ?? []).filter((id) => id === 'owner-1')
            : [];
          return { allowed: true, visibleOwnerUserIds: allowed };
        }
        if (ctx.action === 'connect') {
          return ctx.actorUserId === 'member-1' && ctx.providerOwnerUserId === 'owner-1'
            ? { allowed: true }
            : { allowed: false, status: 403, error: 'forbidden' };
        }
        return { allowed: true };
      },
    });

    const pluginListMember = await app.request('/api/voice/providers', {
      headers: { Authorization: makeAuthHeader('member-1') },
    }, env);
    expect(await pluginListMember.json()).toMatchObject({ canShareOwnProviderToServer: true });

    const pluginPutMember = await app.request('/api/voice/server-shared-providers', {
      method: 'PUT',
      headers: { Authorization: makeAuthHeader('member-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'mem-pc', shared: true }),
    }, env);
    expect(pluginPutMember.status).toBe(200);

    const pluginPutOther = await app.request('/api/voice/server-shared-providers', {
      method: 'PUT',
      headers: { Authorization: makeAuthHeader('other-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'oth-pc', shared: true }),
    }, env);
    expect(pluginPutOther.status).toBe(403);

    // Hub filter_visible + connect enforcement
    const hub = new RemoteVoiceHub();
    try {
      db.settings.set(
        REMOTE_VOICE_SERVER_SHARED_SETTING_KEY,
        JSON.stringify([{ ownerUserId: 'owner-1', deviceId: 'owner-pc' }]),
      );
      const fakeSockets: Record<string, Array<{ sent: string[]; send: (d: string) => void; on: () => void; close: () => void; readyState: number }>> = {};
      const mkWs = (label: string) => {
        const sent: string[] = [];
        const ws = { sent, readyState: 1, send: (d: string) => sent.push(d), on: () => {}, close: () => {} };
        (fakeSockets[label] ??= []).push(ws);
        return ws;
      };
      const ownerWs = mkWs('owner');
      const otherClientWs = mkWs('other');
      hub.handleConnection(ownerWs as never, 'owner-1', db, env);
      hub.handleConnection(otherClientWs as never, 'other-1', db, env);
      await (hub as unknown as { handleRawMessage: (ws: unknown, u: string, raw: string) => Promise<void> })
        .handleRawMessage(ownerWs, 'owner-1', JSON.stringify({
          type: 'voice.provider.register',
          deviceId: 'owner-pc',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
        }));

      const visibleToMember = await hub.listProvidersHydrated(db, 'member-1', env);
      const visibleToOther = await hub.listProvidersHydrated(db, 'other-1', env);
      expect(visibleToMember.map((p) => p.deviceId)).toEqual(['owner-pc']);
      expect(visibleToOther.map((p) => p.deviceId)).toEqual([]);

      // Connect check denies other-1 from starting a voice session on owner-1's server-shared PC
      await (hub as unknown as { handleRawMessage: (ws: unknown, u: string, raw: string) => Promise<void> })
        .handleRawMessage(otherClientWs, 'other-1', JSON.stringify({
          type: 'voice.session.start',
          sessionId: 'cross-voice-1',
          targetDeviceId: 'owner-pc',
          sampleRate: 16000,
        }));
      const errFrame = otherClientWs.sent.map((s) => JSON.parse(s) as { type: string; code?: string }).find((f) => f.type === 'voice.session.error');
      expect(errFrame?.code).toBe(REMOTE_VOICE_ERROR_CODES.PROVIDER_OFFLINE);
      expect(voiceCalls.some((c) => c.action === 'filter_visible')).toBe(true);
      expect(voiceCalls.some((c) => c.action === 'connect')).toBe(true);
    } finally {
      hub.stop();
    }
  });

  it('shared-context & memory-delete: getEnterpriseRole prefers plugin.resolveSharedContextEnterpriseRole and plugin denial overrides skipFallbackTeamRoleCheckWhenEnterpriseScoped', async () => {
    const db = new P3TestDb();
    // Simulate department team row where member-1 holds team_members.role='admin' (must NOT escalate over enterprise role 'member')
    db.teams.set('dept-1', { id: 'dept-1', name: 'Dept 1', owner_id: 'owner-1' });
    db.teamMembers.set('dept-1:member-1', { team_id: 'dept-1', user_id: 'member-1', role: 'admin' });
    db.projections.set('mem-ent-1', {
      id: 'mem-ent-1',
      server_id: 'srv-1',
      scope: 'workspace_shared',
      enterprise_id: 'ent-1',
      workspace_id: 'dept-1',
      user_id: 'owner-1',
      project_id: 'proj-1',
      status: 'active',
      origin: 'manual',
      superseded_by_id: null,
    });

    const app = new Hono<{ Bindings: Env; Variables: { userId: string } }>();
    app.use('*', async (c, next) => {
      c.set('userId', 'member-1');
      await next();
    });
    app.route('/api/shared-context', sharedContextRoutes);
    const env = makeEnv(db);

    __setLoadedEnterpriseServerPluginForTests({
      ...makeLegacyPlugin(),
      resolveSharedContextEnterpriseRole: async (_db, enterpriseId, userId) => {
        if (enterpriseId === 'dept-1' && userId === 'member-1') {
          return { managed: true, role: 'member' };
        }
        return { managed: false };
      },
      authorizeSharedMemoryMutation: async () => ({
        allowed: false,
        status: 403,
        error: 'forbidden',
      }),
    });

    // Department admin ('member' at enterprise scope) is blocked with 403 despite team_members.role='admin'
    const delRouteRes = await app.request('/api/shared-context/enterprises/dept-1/memory/mem-ent-1', {
      method: 'DELETE',
      headers: { Authorization: makeAuthHeader('member-1') },
    }, env);
    expect(delRouteRes.status).toBe(403);

    // Even with skipFallbackTeamRoleCheckWhenEnterpriseScoped: true, plugin authorizeSharedMemoryMutation denial ALWAYS wins
    const outcome = await retireSharedContextProjectionInTx(db, {
      memoryId: 'mem-ent-1',
      action: 'delete',
      actorUserId: 'owner-1',
      userId: 'owner-1',
      requiredEnterpriseId: 'ent-1',
      skipFallbackTeamRoleCheckWhenEnterpriseScoped: true,
    });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      body: { error: 'forbidden' },
    });
  });

  it('document-sharing team contract: listServerDocumentGroups delegates to resolveEffectiveTeamMemberships and authorizeServerShareInTx receives targetTeamId without cache collision', async () => {
    const db = new P3TestDb();
    db.users.set('owner-1', { id: 'owner-1', username: 'owner1', status: 'active', sessions_valid_after: 0 });
    db.users.set('member-1', { id: 'member-1', username: 'member1', status: 'active', sessions_valid_after: 0 });
    db.servers.set('srv-1', { id: 'srv-1', user_id: 'owner-1', name: 'Srv 1', status: 'online', team_id: 'team-a' });
    db.teams.set('team-a', { id: 'team-a', name: 'Enterprise Team A', owner_id: 'owner-1' });
    db.teams.set('team-b', { id: 'team-b', name: 'Enterprise Team B', owner_id: 'other-owner' });
    db.teams.set('team-personal', { id: 'team-personal', name: 'Out-of-Scope Legacy Team', owner_id: 'owner-1' });
    db.teamMembers.set('team-a:owner-1', { team_id: 'team-a', user_id: 'owner-1', role: 'owner' });
    db.teamMembers.set('team-a:member-1', { team_id: 'team-a', user_id: 'member-1', role: 'member' });
    db.teamMembers.set('team-b:member-1', { team_id: 'team-b', user_id: 'member-1', role: 'member' });
    db.teamMembers.set('team-personal:owner-1', { team_id: 'team-personal', user_id: 'owner-1', role: 'owner' });
    db.teamMembers.set('team-personal:member-1', { team_id: 'team-personal', user_id: 'member-1', role: 'member' });
    db.machineGroups.add('srv-1:team-b');

    // Dual-mode: without effective-team plugin, legacy SQL includes all raw owned/member teams
    const legacyGroups = await listServerDocumentGroups(db, 'srv-1', 'owner-1');
    expect(legacyGroups.map((g) => ({ id: g.id, boundToServer: g.boundToServer, memberCount: g.memberCount }))).toEqual([
      { id: 'team-a', boundToServer: true, memberCount: 2 },
      { id: 'team-personal', boundToServer: false, memberCount: 2 },
      { id: 'team-1', boundToServer: false, memberCount: 2 },
    ]);

    const authCalls: Array<{ stage: string; shareMode: string; targetTeamId: string | null | undefined; targetUserId: string | null | undefined }> = [];
    let allowTeamB = false;
    __setLoadedEnterpriseServerPluginForTests({
      ...makeLegacyPlugin(),
      resolveEffectiveTeamMemberships: async (_db, userId) => {
        if (userId === 'owner-1') {
          return [
            { teamId: 'team-a', teamName: 'Enterprise Team A', role: 'owner' },
            { teamId: 'team-b', teamName: 'Enterprise Team B (Scoped)', role: 'admin' },
          ];
        }
        if (userId === 'member-1') {
          return [
            { teamId: 'team-a', teamName: 'Enterprise Team A', role: 'member' },
            { teamId: 'team-b', teamName: 'Enterprise Team B (Scoped)', role: 'member' },
          ];
        }
        return [];
      },
      authorizeServerShareInTx: async (_tx, ctx) => {
        authCalls.push({
          stage: ctx.stage,
          shareMode: ctx.shareMode,
          targetTeamId: ctx.targetTeamId,
          targetUserId: ctx.targetUserId,
        });
        if (ctx.kind === 'daemon_doc_share' && ctx.shareMode === 'team') {
          if (ctx.targetTeamId === 'team-b' && !allowTeamB) {
            return { allowed: false, status: 403, error: 'enterprise_team_forbidden' };
          }
          if (ctx.targetTeamId === 'team-a' || (ctx.targetTeamId === 'team-b' && allowTeamB)) {
            return { allowed: true };
          }
          return { allowed: false, status: 403, error: 'enterprise_team_forbidden' };
        }
        return { allowed: true };
      },
    });

    // Active plugin: listServerDocumentGroups delegates to resolveEffectiveTeamMemberships, filtering out team-personal
    const scopedGroups = await listServerDocumentGroups(db, 'srv-1', 'owner-1');
    expect(scopedGroups).toEqual([
      { id: 'team-a', name: 'Enterprise Team A', boundToServer: true, memberCount: 2 },
      { id: 'team-b', name: 'Enterprise Team B (Scoped)', boundToServer: true, memberCount: 1 },
    ]);

    const env = makeEnv(db);
    const app = new Hono<{ Bindings: Env }>();
    app.route('/api', documentSharingRoutes);

    // Out-of-scope team rejected at group lookup before policy check
    const outOfScopeGrant = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetPath: '/docs/a.md', shareMode: 'team', targetTeamId: 'team-personal', role: 'viewer' }),
    }, env);
    expect(outOfScopeGrant.status).toBe(403);
    expect(await outOfScopeGrant.json()).toEqual({ error: 'target_team_forbidden' });

    // POST grant forwards targetTeamId='team-b' (denied) and 'team-a' (allowed)
    const teamBDenyGrant = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetPath: '/docs/a.md', shareMode: 'team', targetTeamId: 'team-b', role: 'viewer' }),
    }, env);
    expect(teamBDenyGrant.status).toBe(403);
    expect(authCalls.at(-1)).toEqual({
      stage: 'grant',
      shareMode: 'team',
      targetTeamId: 'team-b',
      targetUserId: null,
    });

    const teamAGrant = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetPath: '/docs/a.md', shareMode: 'team', targetTeamId: 'team-a', role: 'viewer' }),
    }, env);
    expect(teamAGrant.status).toBe(201);
    expect(authCalls.at(-1)).toEqual({
      stage: 'grant',
      shareMode: 'team',
      targetTeamId: 'team-a',
      targetUserId: null,
    });
    const createdTeamAShare = (await teamAGrant.json() as { share: { id: string } }).share;

    // PATCH grant escalation forwards targetTeamId='team-a'
    const teamAPatch = await app.request(`/api/server/srv-1/doc-shares/${createdTeamAShare.id}`, {
      method: 'PATCH',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'editor' }),
    }, env);
    expect(teamAPatch.status).toBe(200);
    expect(authCalls.at(-1)).toEqual({
      stage: 'grant',
      shareMode: 'team',
      targetTeamId: 'team-a',
      targetUserId: null,
    });

    // Seed team-b share BEFORE resetting map order so denied team-b is evaluated BEFORE allowed team-a on same srv-1
    db.docShares.clear();
    db.docShares.set('share-team-b', {
      id: 'share-team-b',
      server_id: 'srv-1',
      target_kind: 'folder',
      target_path: '/docs',
      label: 'Team B Docs',
      share_mode: 'team',
      target_user_id: toTeamShareTargetUserId('team-b'),
      participant_label: null,
      share_token_hash: null,
      access_code_hash: null,
      device_lock_enabled: false,
      bound_device_hash: null,
      redeemed_by_user_id: null,
      redeemed_at: null,
      role: 'editor',
      allow_download: true,
      created_by: 'owner-1',
      created_at: NOW,
      updated_at: NOW,
      expires_at: null,
      revoked_at: null,
    });
    db.docShares.set('share-team-a', {
      id: 'share-team-a',
      server_id: 'srv-1',
      target_kind: 'folder',
      target_path: '/docs',
      label: 'Team A Docs',
      share_mode: 'team',
      target_user_id: toTeamShareTargetUserId('team-a'),
      participant_label: null,
      share_token_hash: null,
      access_code_hash: null,
      device_lock_enabled: false,
      bound_device_hash: null,
      redeemed_by_user_id: null,
      redeemed_at: null,
      role: 'viewer',
      allow_download: false,
      created_by: 'owner-1',
      created_at: NOW,
      updated_at: NOW,
      expires_at: null,
      revoked_at: null,
    });

    // listDocumentsSharedWithUser caches per (serverId, shareMode, targetTeamId): denied team-b must NOT poison allowed team-a
    const beforeSharedCalls = authCalls.length;
    const sharedList = await listDocumentsSharedWithUser(db, 'member-1', NOW);
    expect(sharedList.map((s) => ({ id: s.id, targetTeamId: s.targetTeamId, targetTeamName: s.targetTeamName }))).toEqual([
      { id: 'share-team-a', targetTeamId: 'team-a', targetTeamName: 'Enterprise Team A' },
    ]);
    expect(authCalls.slice(beforeSharedCalls)).toEqual([
      { stage: 'redeem', shareMode: 'team', targetTeamId: 'team-b', targetUserId: 'member-1' },
      { stage: 'redeem', shareMode: 'team', targetTeamId: 'team-a', targetUserId: 'member-1' },
    ]);

    // resolveEffectiveDocumentAccess caches per (shareMode, targetTeamId): denied team-b must NOT poison allowed team-a
    const beforeAccessCalls = authCalls.length;
    const effective = await resolveEffectiveDocumentAccess(db, {
      serverId: 'srv-1',
      userId: 'member-1',
      filePath: '/docs/readme.md',
      now: NOW,
    });
    expect(effective.allowed).toBe(true);
    expect(effective.role).toBe('viewer');
    expect(effective.shareId).toBe('share-team-a');
    expect(effective.sharedTeamId).toBe('team-a');
    expect(authCalls.slice(beforeAccessCalls)).toEqual([
      { stage: 'redeem', shareMode: 'team', targetTeamId: 'team-b', targetUserId: 'member-1' },
      { stage: 'redeem', shareMode: 'team', targetTeamId: 'team-a', targetUserId: 'member-1' },
    ]);

    // Non-team shares still forward null targetTeamId & preserve route anti-enumeration when user grant is denied
    allowTeamB = true;
    __setLoadedEnterpriseServerPluginForTests({
      ...makeLegacyPlugin(),
      authorizeServerShareInTx: async (_tx, ctx) => {
        authCalls.push({
          stage: ctx.stage,
          shareMode: ctx.shareMode,
          targetTeamId: ctx.targetTeamId,
          targetUserId: ctx.targetUserId,
        });
        return ctx.shareMode === 'user'
          ? { allowed: false, status: 403, error: 'enterprise_user_forbidden', hideTarget: true }
          : { allowed: true };
      },
    });
    const userShareDeny = await app.request('/api/server/srv-1/doc-shares', {
      method: 'POST',
      headers: { Authorization: makeAuthHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetPath: '/docs/a.md', shareMode: 'user', targetUser: 'member1', role: 'viewer' }),
    }, env);
    expect(userShareDeny.status).toBe(404);
    expect(await userShareDeny.json()).toEqual({ error: 'target_user_not_found' });
    expect(authCalls.at(-1)).toEqual({
      stage: 'grant',
      shareMode: 'user',
      targetTeamId: null,
      targetUserId: 'member-1',
    });
  });
});
