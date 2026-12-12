import { createHash } from 'node:crypto';
import { serve } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

const {
  generateRegistrationOptionsMock,
  generateAuthenticationOptionsMock,
  verifyRegistrationResponseMock,
  verifyAuthenticationResponseMock,
} = vi.hoisted(() => ({
  generateRegistrationOptionsMock: vi.fn(async (opts: Record<string, unknown>) => ({
    challenge: 'wave1-p2-reg-challenge',
    rp: { name: 'IM.codes', id: opts.rpID },
    user: { id: 'dXNlcg', name: opts.userName ?? 'User', displayName: opts.userDisplayName ?? 'User' },
  })),
  generateAuthenticationOptionsMock: vi.fn(async (opts: Record<string, unknown>) => ({
    challenge: 'wave1-p2-auth-challenge',
    rpId: opts.rpID,
    allowCredentials: opts.allowCredentials ?? [],
  })),
  verifyRegistrationResponseMock: vi.fn(async (opts: { response?: { id?: string } }) => ({
    verified: true,
    registrationInfo: {
      credential: {
        id: opts.response?.id ?? 'cred-new-1',
        publicKey: Buffer.from('pk-wave1-p2'),
        counter: 0,
      },
    },
  })),
  verifyAuthenticationResponseMock: vi.fn(async ({ credential }: Record<string, any>) => ({
    verified: true,
    authenticationInfo: { newCounter: Number(credential?.counter ?? 0) + 1, userVerified: true },
  })),
}));

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: generateRegistrationOptionsMock,
  verifyRegistrationResponse: verifyRegistrationResponseMock,
  generateAuthenticationOptions: generateAuthenticationOptionsMock,
  verifyAuthenticationResponse: verifyAuthenticationResponseMock,
}));

import { buildApp, setupWebSocketUpgrade } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { AUTH_IDENTITY_ERRORS } from '../../shared/auth-identity.js';
import { EXPECTED_USER_ID_HEADER, SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { COOKIE_ACCOUNTS, COOKIE_CSRF, COOKIE_SESSION, HEADER_CSRF } from '../../shared/cookie-names.js';
import { R2_RELAY_MSG, R2_RELAY_PHASE } from '../../shared/r2-relay.js';
import { REMOTE_VOICE_SAMPLE_RATE, REMOTE_VOICE_WS_PATH, REMOTE_VOICE_WS_TICKET_TYPE } from '../../shared/remote-voice.js';
import {
  isBrowserSessionRevoked,
  isRequestAccountWebSessionRevoked,
  REMOTE_DESKTOP_NATIVE_CLIENT,
  revokeBrowserAccountSession,
} from '../src/services/remote-desktop-account-auth.js';
import { resolveAuthOutcome, resolveAuthOutcomeFresh } from '../src/security/authorization.js';
import { randomHex, sha256Hex, signJwt, verifyJwt } from '../src/security/crypto.js';
import { writeAccountSlotsCookie } from '../src/routes/account-slots.js';
import { resolveRemoteDesktopAccountSessionOutcome } from '../src/routes/remote-desktop-account-session.js';
import { GlobalTaskHub } from '../src/services/global-task-hub.js';
import { RemoteVoiceHub, remoteVoiceHub } from '../src/services/remote-voice-hub.js';
import { WsBridge } from '../src/ws/bridge.js';

const JWT_KEY = 'wave1-p2-test-signing-key-32chars!!';
const BOT_KEY = '0123456789abcdef0123456789abcdef';

interface MemUser {
  id: string;
  username: string;
  display_name: string | null;
  password_hash: string | null;
  password_must_change: boolean;
  email: string | null;
  email_verified_at: number | null;
  role: string;
  is_admin: boolean;
  status: 'active' | 'pending' | 'disabled';
  sessions_valid_after: number;
  created_at: number;
}

interface MemApiKey {
  id: string;
  user_id: string;
  key_hash: string;
  label: string | null;
  created_at: number;
  revoked_at: number | null;
  grace_expires_at: number | null;
}

interface MemRefreshToken {
  id: string;
  user_id: string;
  token_hash: string;
  family_id: string;
  expires_at: number;
  created_at: number;
  used_at: number | null;
}

interface MemServer {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  node_role: 'full' | 'controlled' | null;
  revoked_at: number | null;
  created_at: number;
}

function createWave1Db() {
  const users = new Map<string, MemUser>();
  const apiKeys = new Map<string, MemApiKey>();
  const refreshTokens = new Map<string, MemRefreshToken>();
  const passkeyChallenges = new Map<string, { id: string; challenge: string; user_id: string | null; display_name: string; expires_at: number; created_at: number }>();
  const passkeyCreds = new Map<string, { id: string; user_id: string; public_key: string; counter: number; device_name: string | null; transports: string | null; created_at: number; last_used_at: number | null }>();
  const revokedWebSessions = new Set<string>();
  const nativeSessions = new Map<string, { id: string; user_id: string; session_hash: string; client_id: string; issuer: string; audience: string; revoked_at: number | null; expires_at: number }>();
  const stepUpChallenges = new Map<string, Record<string, unknown>>();
  const sessionShares = new Map<string, { target_kind: 'server' | 'main'; id: string; server_id: string; session_name: string | null; sub_session_id: string | null; target_user_id: string; role: 'viewer' | 'participant'; created_by: string; created_at: number; updated_at: number; expires_at: number | null; revoked_at: number | null }>();
  const servers = new Map<string, MemServer>();
  const settings = new Map<string, string>();
  const prefs = new Map<string, string>();
  const docShares = new Map<string, Record<string, unknown>>();
  const audits: Array<{ table: string; userId: unknown; action: unknown; ip: unknown }> = [];
  let userQueryCount = 0;

  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();

  const db: Database = {
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = norm(sql);
      if (s.includes('from users u where u.id = any($1')) {
        const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
        return ids
          .map((id) => users.get(id))
          .filter((u): u is MemUser => Boolean(u && u.status === 'active'))
          .map((u) => ({ id: u.id })) as T[];
      }
      if (s.includes('from api_keys where user_id = $1')) {
        return [...apiKeys.values()].filter((k) => k.user_id === params[0]) as T[];
      }
      if (s.includes('from passkey_credentials where user_id = $1')) {
        return [...passkeyCreds.values()].filter((c) => c.user_id === params[0]) as T[];
      }
      if (s.includes('from settings') || s.includes('select key, value from settings')) {
        return [...settings.entries()].map(([key, value]) => ({ key, value })) as T[];
      }
      if (s.includes('from machine_groups')) return [] as T[];
      if (s.includes('from session_shares')) {
        const now = Number(params[0] ?? Date.now());
        const targetUserId = String(params[1] ?? '');
        const serverId = String(params[2] ?? '');
        const sessionName = params[3] !== undefined ? String(params[3]) : null;
        return [...sessionShares.values()]
          .filter((sh) => (
            sh.revoked_at == null
            && (sh.expires_at == null || sh.expires_at > now)
            && sh.target_user_id === targetUserId
            && sh.server_id === serverId
            && (sessionName !== null
              ? sh.target_kind === 'main' && sh.session_name === sessionName
              : sh.target_kind === 'server')
          )) as T[];
      }
      if (s.includes('from server_shares')) {
        const now = Number(params[0] ?? Date.now());
        const targetUserId = String(params[1] ?? '');
        const serverId = String(params[2] ?? '');
        return [...sessionShares.values()]
          .filter((sh) => (
            sh.target_kind === 'server'
            && sh.revoked_at == null
            && (sh.expires_at == null || sh.expires_at > now)
            && sh.target_user_id === targetUserId
            && sh.server_id === serverId
          )) as T[];
      }
      if (s.includes('from sub_session_shares')) return [] as T[];
      if (s.includes('from servers where user_id = $1')) {
        return [...servers.values()].filter((srv) => srv.user_id === params[0] && srv.revoked_at == null) as T[];
      }
      return [] as T[];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = norm(sql);
      if (s.includes('select status, sessions_valid_after') && s.includes('from users where id = $1')) {
        userQueryCount += 1;
        const u = users.get(String(params[0]));
        return (u ? { status: u.status, sessions_valid_after: u.sessions_valid_after, password_must_change: u.password_must_change } : null) as T | null;
      }
      if (s.includes('from users where id = $1')) {
        const u = users.get(String(params[0]));
        return (u ? { ...u } : null) as T | null;
      }
      if (s.includes('from api_keys') && s.includes('where key_hash = $1')) {
        const now = Number(params[1] ?? Date.now());
        for (const k of apiKeys.values()) {
          if (k.key_hash === params[0] && k.revoked_at == null && (k.grace_expires_at == null || k.grace_expires_at > now)) {
            const u = users.get(k.user_id);
            return {
              id: k.id,
              user_id: k.user_id,
              user_status: u?.status ?? null,
              password_must_change: u?.password_must_change ?? false,
              sessions_valid_after: u?.sessions_valid_after ?? 0,
            } as T;
          }
        }
        return null;
      }
      if (s.startsWith('update refresh_tokens set used_at =')) {
        const now = Number(params[0]);
        for (const rt of refreshTokens.values()) {
          if (rt.token_hash === params[1] && rt.used_at === null && rt.expires_at > now) {
            rt.used_at = now;
            return { id: rt.id, user_id: rt.user_id, family_id: rt.family_id } as T;
          }
        }
        return null;
      }
      if (s.includes('from refresh_tokens where token_hash = $1')) {
        const now = Number(params[1] ?? Date.now());
        for (const rt of refreshTokens.values()) {
          if (rt.token_hash === params[0] && rt.used_at === null && rt.expires_at > now) {
            return { ...rt } as T;
          }
        }
        return null;
      }
      if (s.includes('select exists (select 1 from servers where id = $1)')) {
        return { exists: servers.has(String(params[0])) } as T;
      }
      if (s.includes('select exists (select 1 from sessions where server_id = $1 and name = $2)')) {
        return { exists: servers.has(String(params[0])) && String(params[1]) === 'deck_project_brain' } as T;
      }
      if (s.includes('select (select u.status from users u where u.id = $1) as actor_status')) {
        const actor = users.get(String(params[0]));
        const srv = servers.get(String(params[1]));
        const owner = srv ? users.get(srv.user_id) : undefined;
        return { actor_status: actor?.status ?? null, owner_status: owner?.status ?? null } as T;
      }
      if (s.includes('from servers where id = $1')) {
        const srv = servers.get(String(params[0]));
        if (!srv) return null;
        const owner = users.get(srv.user_id);
        const actor = params[1] ? users.get(String(params[1])) : owner;
        return {
          ...srv,
          owner_status: owner?.status ?? null,
          actor_status: actor?.status ?? null,
        } as T;
      }
      if (s.includes('from remote_desktop_native_sessions as session')) {
        const now = Number(params[4] ?? Date.now());
        for (const ns of nativeSessions.values()) {
          if (
            ns.session_hash === params[0]
            && ns.client_id === params[1]
            && ns.issuer === params[2]
            && ns.audience === params[3]
            && ns.revoked_at == null
            && ns.expires_at > now
          ) {
            const u = users.get(ns.user_id);
            if (!u || u.status !== 'active') return null;
            return { id: ns.id, user_id: ns.user_id, password_must_change: u.password_must_change } as T;
          }
        }
        return null;
      }
      if (s.includes('from users as account')) {
        const u = users.get(String(params[0]));
        if (!u || u.status !== 'active' || revokedWebSessions.has(String(params[1]))) return null;
        if (params[3] != null && Number(params[3]) * 1000 < u.sessions_valid_after) return null;
        return { id: u.id, password_must_change: u.password_must_change } as T | null;
      }
      if (s.includes('from remote_desktop_web_session_revocations')) {
        return (revokedWebSessions.has(String(params[0])) ? { revoked: 1, '1': 1 } : null) as T | null;
      }
      if (s.includes('from remote_desktop_step_up_challenges')) {
        return (stepUpChallenges.get(String(params[0])) ?? null) as T | null;
      }
      if (s.includes('from document_shares')) {
        for (const row of docShares.values()) {
          if (row.share_token_hash === params[0] || row.id === params[0]) return { ...row } as T;
        }
        return null;
      }
      if (s.includes('from settings where key = $1')) {
        const v = settings.get(String(params[0]));
        return (v !== undefined ? { value: v } : null) as T | null;
      }
      if (s.includes('from user_preferences where user_id = $1')) {
        const v = prefs.get(`${String(params[0])}\0${String(params[1])}`);
        return (v !== undefined ? { value: v } : null) as T | null;
      }
      if (s.includes('from passkey_credentials where id = $1')) {
        return (passkeyCreds.get(String(params[0])) ?? null) as T | null;
      }
      if (s.includes('from passkey_challenges where id = $1')) {
        const ch = passkeyChallenges.get(String(params[0]));
        if (!ch || ch.expires_at <= Number(params[1] ?? Date.now())) return null;
        passkeyChallenges.delete(ch.id);
        return { ...ch } as T;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      const s = norm(sql);
      if (s.startsWith('insert into passkey_challenges')) {
        passkeyChallenges.set(String(params[0]), {
          id: String(params[0]),
          challenge: String(params[1]),
          user_id: (params[2] as string | null) ?? null,
          display_name: String(params[3] ?? ''),
          expires_at: Number(params[4]),
          created_at: Number(params[5]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('delete from passkey_challenges where id =')) {
        const deleted = passkeyChallenges.delete(String(params[0]));
        return { changes: deleted ? 1 : 0 };
      }
      if (s.startsWith('insert into passkey_credentials')) {
        passkeyCreds.set(String(params[0]), {
          id: String(params[0]),
          user_id: String(params[1]),
          public_key: String(params[2]),
          counter: Number(params[3]),
          device_name: (params[4] as string | null) ?? null,
          transports: (params[5] as string | null) ?? null,
          created_at: Number(params[6]),
          last_used_at: null,
        });
        return { changes: 1 };
      }
      if (s.startsWith('delete from passkey_credentials where id = $1 and user_id = $2')) {
        const row = passkeyCreds.get(String(params[0]));
        if (row && row.user_id === params[1]) {
          passkeyCreds.delete(row.id);
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      if (s.startsWith('insert into api_keys')) {
        apiKeys.set(String(params[0]), {
          id: String(params[0]),
          user_id: String(params[1]),
          key_hash: String(params[2]),
          label: typeof params[3] === 'string' ? params[3] : null,
          created_at: Number(params[4] ?? params[3] ?? Date.now()),
          revoked_at: null,
          grace_expires_at: null,
        });
        return { changes: 1 };
      }
      if (s.startsWith('update api_keys set revoked_at =')) {
        let changes = 0;
        for (const k of apiKeys.values()) {
          if (k.user_id === params[1] && k.revoked_at == null) {
            k.revoked_at = Number(params[0]);
            changes += 1;
          }
        }
        return { changes };
      }
      if (s.startsWith('insert into refresh_tokens')) {
        refreshTokens.set(String(params[0]), {
          id: String(params[0]),
          user_id: String(params[1]),
          token_hash: String(params[2]),
          family_id: String(params[3]),
          expires_at: Number(params[4]),
          created_at: Number(params[5]),
          used_at: null,
        });
        return { changes: 1 };
      }
      if (s.startsWith('update refresh_tokens set used_at =')) {
        let changes = 0;
        for (const rt of refreshTokens.values()) {
          if ((rt.token_hash === params[1] || rt.user_id === params[1] || rt.family_id === params[1]) && rt.used_at === null) {
            rt.used_at = Number(params[0]);
            changes += 1;
          }
        }
        return { changes };
      }
      if (s.startsWith('update users set display_name = $1 where id = $2')) {
        const u = users.get(String(params[1]));
        if (u) {
          u.display_name = String(params[0]);
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      if (s.startsWith('insert into remote_desktop_web_session_revocations')) {
        revokedWebSessions.add(String(params[0]));
        return { changes: 1 };
      }
      if (s.startsWith('insert into settings')) {
        settings.set(String(params[0]), String(params[1]));
        return { changes: 1 };
      }
      if (s.startsWith('insert into auth_audit_log') || s.startsWith('insert into audit_log')) {
        const isAuthAudit = s.includes('auth_audit');
        audits.push({
          table: isAuthAudit ? 'auth_audit_log' : 'audit_log',
          userId: params[1] ?? params[0],
          action: params[2] ?? params[1],
          ip: isAuthAudit ? (params[4] ?? null) : (params[5] ?? null),
        });
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };

  function seedUser(id: string, opts?: Partial<MemUser>): MemUser {
    const user: MemUser = {
      id,
      username: opts?.username ?? id,
      display_name: opts?.display_name ?? id,
      password_hash: opts?.password_hash ?? null,
      password_must_change: opts?.password_must_change ?? false,
      email: opts?.email ?? null,
      email_verified_at: opts?.email_verified_at ?? null,
      role: opts?.is_admin ? 'admin' : 'user',
      is_admin: opts?.is_admin ?? false,
      status: opts?.status ?? 'active',
      sessions_valid_after: opts?.sessions_valid_after ?? 0,
      created_at: opts?.created_at ?? Date.now(),
    };
    users.set(id, user);
    return user;
  }

  function seedApiKey(id: string, userId: string): string {
    const raw = `deck_${randomHex(16)}`;
    apiKeys.set(id, {
      id,
      user_id: userId,
      key_hash: sha256Hex(raw),
      label: id,
      created_at: Date.now(),
      revoked_at: null,
      grace_expires_at: null,
    });
    return raw;
  }

  function seedRefreshToken(id: string, userId: string, familyId = `fam-${id}`): string {
    const raw = randomHex(24);
    refreshTokens.set(id, {
      id,
      user_id: userId,
      token_hash: sha256Hex(raw),
      family_id: familyId,
      expires_at: Date.now() + 86_400_000,
      created_at: Date.now(),
      used_at: null,
    });
    return raw;
  }

  function seedNativeSession(id: string, userId: string, issuer = 'https://app.im.codes'): string {
    const raw = `rdsn_${randomHex(24)}`;
    const sessionHash = createHash('sha256')
      .update('imcodes.remote-desktop.native-session.v1', 'utf8')
      .update(Buffer.from([0]))
      .update(raw, 'utf8')
      .digest('hex');
    nativeSessions.set(id, {
      id,
      user_id: userId,
      session_hash: sessionHash,
      client_id: REMOTE_DESKTOP_NATIVE_CLIENT.clientId,
      issuer,
      audience: REMOTE_DESKTOP_NATIVE_CLIENT.audience,
      revoked_at: null,
      expires_at: Date.now() + 86_400_000,
    });
    return raw;
  }

  return {
    db,
    users,
    apiKeys,
    refreshTokens,
    passkeyChallenges,
    passkeyCreds,
    revokedWebSessions,
    nativeSessions,
    sessionShares,
    servers,
    settings,
    docShares,
    audits,
    getUserQueryCount: () => userQueryCount,
    seedUser,
    seedApiKey,
    seedRefreshToken,
    seedNativeSession,
  };
}

function makeEnv(db: Database, extra?: Partial<Env>): Env {
  return {
    DATABASE_URL: 'postgres://localhost/test',
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: BOT_KEY,
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: 'https://app.im.codes',
    EMAIL_AUTH_ENABLED: 'true',
    NODE_ENV: 'test',
    DB: db,
    ...extra,
  };
}

function makeSessionJwt(userId: string, iatOffsetSec = 0): string {
  const nowSec = Math.floor(Date.now() / 1000) + iatOffsetSec;
  return signJwt(
    { sub: userId, type: ACCOUNT_SESSION_JWT_TYPE, jti: randomHex(8), iat: nowSec },
    JWT_KEY,
    3600,
  );
}

describe('security audit wave1 P2 remediation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('caches credential resolution only and never lets an opt-out pre-check poison downstream X-IMCodes-Expected-User-Id enforcement', async () => {
    const store = createWave1Db();
    store.seedUser('user-a');
    store.seedUser('user-b');
    const env = makeEnv(store.db);
    const jwtB = makeSessionJwt('user-b');

    const rawReq = new Request('https://app.im.codes/api/auth/user/me', {
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtB}`,
        [EXPECTED_USER_ID_HEADER]: 'user-a',
      },
    });
    const fakeCtx = {
      req: {
        raw: rawReq,
        method: 'GET',
        path: '/api/auth/user/me',
        header: (name: string) => rawReq.headers.get(name) ?? undefined,
      },
      env,
    } as never;

    const optOutFirst = await resolveAuthOutcome(fakeCtx, { allowChangedClientIdentity: true });
    expect(optOutFirst.auth?.userId).toBe('user-b');

    const enforcedSecond = await resolveAuthOutcome(fakeCtx);
    expect(enforcedSecond.auth).toBeNull();
    expect(enforcedSecond.identityChanged).toBe(true);
    expect(store.getUserQueryCount()).toBe(1);

    // Reverse order also works from the same cached credential resolution
    const rawReq2 = new Request('https://app.im.codes/api/auth/accounts', {
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtB}`,
        [EXPECTED_USER_ID_HEADER]: 'user-a',
      },
    });
    const fakeCtx2 = {
      req: {
        raw: rawReq2,
        method: 'GET',
        path: '/api/auth/accounts',
        header: (name: string) => rawReq2.headers.get(name) ?? undefined,
      },
      env,
    } as never;

    const enforcedFirst = await resolveAuthOutcome(fakeCtx2);
    expect(enforcedFirst.identityChanged).toBe(true);
    const optOutSecond = await resolveAuthOutcome(fakeCtx2, { allowChangedClientIdentity: true });
    expect(optOutSecond.auth?.userId).toBe('user-b');
  });

  it('enforces X-IMCodes-Expected-User-Id across auth self-endpoints, /refresh before token consumption, and ordinary /logout while keeping account switch/discovery/slot-logout working', async () => {
    const store = createWave1Db();
    store.seedUser('user-a');
    store.seedUser('user-b');
    store.servers.set('srv-b', {
      id: 'srv-b',
      user_id: 'user-b',
      name: 'Srv B',
      token_hash: sha256Hex('tok-b'),
      node_role: 'full',
      revoked_at: null,
      created_at: Date.now(),
    });
    const rtA = store.seedRefreshToken('rt-a', 'user-a');
    const rtB = store.seedRefreshToken('rt-b', 'user-b');
    const jwtB = makeSessionJwt('user-b');
    const env = makeEnv(store.db);
    const app = buildApp(env);

    const accountsCookieHeader = `${COOKIE_SESSION}=${jwtB}; rcc_refresh=${rtB}; ${COOKIE_CSRF}=csrf-1; ${COOKIE_ACCOUNTS}=${encodeURIComponent(JSON.stringify([{ u: 'user-a', t: rtA }, { u: 'user-b', t: rtB }]))}`;
    const mismatchHeaders = {
      Cookie: accountsCookieHeader,
      Origin: 'https://app.im.codes',
      [HEADER_CSRF]: 'csrf-1',
      [EXPECTED_USER_ID_HEADER]: 'user-a',
    };

    // Auth self-endpoints reject with 409 identity_changed and no side effects
    const meRes = await app.request('/api/auth/user/me', { headers: mismatchHeaders });
    expect(meRes.status).toBe(409);
    expect(await meRes.json()).toEqual({ error: AUTH_IDENTITY_ERRORS.CHANGED });

    const patchRes = await app.request('/api/auth/user/me', {
      method: 'PATCH',
      headers: { ...mismatchHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Hijacked' }),
    });
    expect(patchRes.status).toBe(409);
    expect(store.users.get('user-b')?.display_name).toBe('user-b');

    const createKeyRes = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { ...mismatchHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'bad' }),
    });
    expect(createKeyRes.status).toBe(409);
    expect(store.apiKeys.size).toBe(0);

    const wsTicketRes = await app.request('/api/auth/ws-ticket', {
      method: 'POST',
      headers: { ...mismatchHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId: 'srv-b' }),
    });
    expect(wsTicketRes.status).toBe(409);

    // /refresh must return 409 BEFORE consuming rt-b
    const refreshMismatch = await app.request('/api/auth/refresh', {
      method: 'POST',
      headers: { ...mismatchHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(refreshMismatch.status).toBe(409);
    expect(await refreshMismatch.json()).toEqual({ error: AUTH_IDENTITY_ERRORS.CHANGED });
    expect(store.refreshTokens.get('rt-b')?.used_at).toBeNull();

    // Ordinary /logout must return 409 BEFORE revoking rt-b or clearing session cookies
    const logoutMismatch = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { ...mismatchHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(logoutMismatch.status).toBe(409);
    expect(store.refreshTokens.get('rt-b')?.used_at).toBeNull();
    expect(logoutMismatch.headers.get('set-cookie')).toBeNull();

    // Ordinary /logout with missing/expired JWT but valid refresh cookie for user-b must ALSO 409 without revoking rt-b
    const logoutRefreshOnlyMismatch = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: `rcc_refresh=${rtB}; ${COOKIE_CSRF}=csrf-1`,
        [HEADER_CSRF]: 'csrf-1',
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(logoutRefreshOnlyMismatch.status).toBe(409);
    expect(store.refreshTokens.get('rt-b')?.used_at).toBeNull();

    // Multi-account opt-out routes still work when expected user header differs from current cookie user
    const accountsRes = await app.request('/api/auth/accounts', { headers: mismatchHeaders });
    expect(accountsRes.status).toBe(200);

    const switchRes = await app.request('/api/auth/switch-account', {
      method: 'POST',
      headers: { ...mismatchHeaders, [HEADER_CSRF]: 'csrf-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'user-a' }),
    });
    expect(switchRes.status).toBe(200);

    const slotLogoutRes = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { ...mismatchHeaders, [HEADER_CSRF]: 'csrf-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'user-b' }),
    });
    expect(slotLogoutRes.status).toBe(200);

    // Unused rt-b when matching identity (now using rt-a? Seed fresh rt-b2 to prove refresh still works with matching expected header)
    const rtB2 = store.seedRefreshToken('rt-b2', 'user-b');
    const refreshOk = await app.request('/api/auth/refresh', {
      method: 'POST',
      headers: {
        [EXPECTED_USER_ID_HEADER]: 'user-b',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refreshToken: rtB2 }),
    });
    expect(refreshOk.status).toBe(200);
  });

  it('prevents passkey registration from crossing account identities or overwriting another tab session cookie', async () => {
    const store = createWave1Db();
    store.seedUser('user-a');
    store.seedUser('user-b');
    const jwtA = makeSessionJwt('user-a');
    const jwtB = makeSessionJwt('user-b');
    const app = buildApp(makeEnv(store.db));

    // register/begin without newAccount returns 409 when expected user mismatches (does not silently create anon challenge)
    const beginMismatch = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtB}; ${COOKIE_CSRF}=csrf-1`,
        [HEADER_CSRF]: 'csrf-1',
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(beginMismatch.status).toBe(409);
    expect(store.passkeyChallenges.size).toBe(0);

    // Existing account passkey register/begin succeeds for user-a
    const beginA = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA}; ${COOKIE_CSRF}=csrf-1`,
        [HEADER_CSRF]: 'csrf-1',
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(beginA.status).toBe(200);
    const { challengeId } = await beginA.json() as { challengeId: string };

    // If browser cookie switched to user-b before register/complete, reject 409 (even without expected header)
    const completeSwitchedCookie = await app.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtB}; ${COOKIE_CSRF}=csrf-1`,
        [HEADER_CSRF]: 'csrf-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ challengeId, response: { id: 'cred-hijack' } }),
    });
    expect(completeSwitchedCookie.status).toBe(409);
    expect(store.passkeyCreds.has('cred-hijack')).toBe(false);

    // Matching user-a binding succeeds AND must not emit Set-Cookie that overwrites browser session
    const beginA2 = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA}; ${COOKIE_CSRF}=csrf-1`,
        [HEADER_CSRF]: 'csrf-1',
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    const { challengeId: challengeId2 } = await beginA2.json() as { challengeId: string };
    const completeOk = await app.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA}; ${COOKIE_CSRF}=csrf-1`,
        [HEADER_CSRF]: 'csrf-1',
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ challengeId: challengeId2, response: { id: 'cred-a-ok' } }),
    });
    expect(completeOk.status).toBe(200);
    expect(await completeOk.json()).toEqual({ ok: true, userId: 'user-a' });
    expect(completeOk.headers.get('set-cookie')).toBeNull();
    expect(store.passkeyCreds.get('cred-a-ok')?.user_id).toBe('user-a');
  });

  it('enforces X-IMCodes-Expected-User-Id on OnlyOffice, document sharing, and remote-desktop account auth routes', async () => {
    const store = createWave1Db();
    store.seedUser('user-a');
    store.seedUser('user-b');
    const jwtB = makeSessionJwt('user-b');
    const env = makeEnv(store.db);
    const app = buildApp(env);

    const mismatchHeaders = {
      Cookie: `${COOKIE_SESSION}=${jwtB}; ${COOKIE_CSRF}=csrf-1`,
      Origin: 'https://app.im.codes',
      [HEADER_CSRF]: 'csrf-1',
      [EXPECTED_USER_ID_HEADER]: 'user-a',
    };

    const ooStatus = await app.request('/api/onlyoffice/status', { headers: mismatchHeaders });
    expect(ooStatus.status).toBe(409);

    const ooConfig = await app.request('/api/server/srv-1/onlyoffice/config?path=%2Fdoc.docx', { headers: mismatchHeaders });
    expect(ooConfig.status).toBe(409);

    const docWsTicket = await app.request('/api/onlyoffice/doc-ws-ticket', {
      method: 'POST',
      headers: { ...mismatchHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId: 'srv-1', path: '/doc.docx' }),
    });
    expect(docWsTicket.status).toBe(409);

    const shareBrowse = await app.request('/api/server/srv-1/doc-shares/browse?path=%2Fdoc.docx', { headers: mismatchHeaders });
    expect(shareBrowse.status).toBe(409);

    const shareCreateItem = await app.request('/api/server/srv-1/doc-shares/create-item', {
      method: 'POST',
      headers: { ...mismatchHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'folder', path: '/notes' }),
    });
    expect(shareCreateItem.status).toBe(409);

    const rdQuery = new URLSearchParams({
      client_id: REMOTE_DESKTOP_NATIVE_CLIENT.clientId,
      redirect_uri: REMOTE_DESKTOP_NATIVE_CLIENT.redirectUris[0],
      code_challenge: 'A'.repeat(43),
      code_challenge_method: 'S256',
      state: 'B'.repeat(43),
    });
    const rdNativeAuthorize = await app.request(`/api/auth/remote-desktop/native/authorize?${rdQuery}`, {
      headers: mismatchHeaders,
    });
    expect(rdNativeAuthorize.status).toBe(409);

    const rdRevokeAll = await app.request('/api/auth/remote-desktop/native/sessions/revoke', {
      method: 'POST',
      headers: mismatchHeaders,
    });
    expect(rdRevokeAll.status).toBe(409);

    const rdStepUpBegin = await app.request('/api/auth/remote-desktop/step-up/begin', {
      method: 'POST',
      headers: { ...mismatchHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(rdStepUpBegin.status).toBe(409);

    const directSessionOutcome = await resolveRemoteDesktopAccountSessionOutcome({
      req: {
        method: 'GET',
        path: '/test',
        header: (name: string) => {
          const k = name.toLowerCase();
          if (k === 'cookie') return `${COOKIE_SESSION}=${jwtB}`;
          if (k === EXPECTED_USER_ID_HEADER.toLowerCase()) return 'user-a';
          return undefined;
        },
      },
      env,
    } as never);
    expect(directSessionOutcome).toEqual({ session: null, identityChanged: true });
  });

  it('evicts GlobalTaskHub.docWsClients on session_reset and inactive cleanup, tracking doc WS users in collectLiveUserIds', () => {
    const store = createWave1Db();
    const hub = new GlobalTaskHub();
    const closeCalls: Array<{ id: string; code?: number; reason?: string }> = [];
    const makeMockWs = (id: string) => ({
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      on: vi.fn(),
      close: (code?: number, reason?: string) => {
        closeCalls.push({ id, code, reason });
      },
    }) as unknown as WebSocket;

    const wsStaleSva = makeMockWs('stale-sva');
    const wsFreshSva = makeMockWs('fresh-sva');
    const wsLegacyIat = makeMockWs('legacy-iat');

    void hub.handleDocWsConnection(wsStaleSva, { serverId: 'srv-1', path: '/a.docx', userId: 'u-doc', sva: 1000, iat: 2 }, store.db);
    void hub.handleDocWsConnection(wsFreshSva, { serverId: 'srv-1', path: '/b.docx', userId: 'u-doc', sva: 2500, iat: 2 }, store.db);
    void hub.handleDocWsConnection(wsLegacyIat, { serverId: 'srv-1', path: '/c.docx', userId: 'u-doc', sva: null, iat: 1 }, store.db);

    const live = new Set<string>();
    hub.collectLiveUserIds(live);
    expect(live.has('u-doc')).toBe(true);

    const resetClosed = hub.closeBrowserSocketsForSessionReset(new Map([['u-doc', 2500]]));
    expect(resetClosed).toBe(2);
    expect(closeCalls.map((c) => c.id).sort()).toEqual(['legacy-iat', 'stale-sva']);

    // Remaining fresh socket is evicted when user is marked inactive
    const inactiveClosed = hub.closeInactiveUserSockets(new Set(['u-doc']));
    expect(inactiveClosed).toBe(1);
    expect(closeCalls.find((c) => c.id === 'fresh-sva')?.code).toBe(1008);
    hub.stop();
  });

  it('evicts browser_session voice WS providers on session_reset, exempts api_key voice connections, and logs remote-voice audit IPs from clientIp only', async () => {
    const store = createWave1Db();
    store.seedUser('admin-voice', { is_admin: true });
    const apiKey = store.seedApiKey('key-voice', 'admin-voice');
    const sessionJwt = makeSessionJwt('admin-voice');

    const env = makeEnv(store.db, { NODE_ENV: 'development', PORT: 0 });
    const app = buildApp(env);

    // Spoofed CF/XFF headers must be ignored by remote-voice audit logging (uses clientIp ?? 'unknown')
    const asrCreate = await app.request('/api/voice/server-asr-services', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${sessionJwt}; ${COOKIE_CSRF}=csrf-1`,
        [HEADER_CSRF]: 'csrf-1',
        'Content-Type': 'application/json',
        'cf-connecting-ip': '203.0.113.99',
        'x-forwarded-for': '198.51.100.77',
      },
      body: JSON.stringify({
        name: 'ASR Test',
        baseUrl: 'https://asr.example.com/v1',
        model: 'whisper-1',
      }),
    });
    expect(asrCreate.status).toBe(201);
    expect(store.audits.at(-1)?.ip).toBe('127.0.0.1');
    expect(store.audits.at(-1)?.ip).not.toBe('203.0.113.99');
    expect(store.audits.at(-1)?.ip).not.toBe('198.51.100.77');

    // Ticket issuance stamps authKind cleanly
    const browserTicketRes = await app.request('/api/voice/ws-ticket', {
      method: 'POST',
      headers: { Cookie: `${COOKIE_SESSION}=${sessionJwt}; ${COOKIE_CSRF}=csrf-1`, [HEADER_CSRF]: 'csrf-1' },
    });
    expect(browserTicketRes.status).toBe(200);
    const { ticket: browserTicket } = await browserTicketRes.json() as { ticket: string };
    expect(verifyJwt(browserTicket, JWT_KEY)).toMatchObject({ authKind: 'browser_session', type: REMOTE_VOICE_WS_TICKET_TYPE });

    const apiKeyTicketRes = await app.request('/api/voice/ws-ticket', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(apiKeyTicketRes.status).toBe(200);
    const { ticket: apiKeyTicket } = await apiKeyTicketRes.json() as { ticket: string };
    expect(verifyJwt(apiKeyTicket, JWT_KEY)).toMatchObject({ authKind: 'api_key', type: REMOTE_VOICE_WS_TICKET_TYPE });

    // Real WS upgrade test through setupWebSocketUpgrade + remoteVoiceHub
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    env.ALLOWED_ORIGINS = baseUrl;
    setupWebSocketUpgrade(server as unknown as import('node:http').Server, env);

    const openSockets: WebSocket[] = [];
    const openWs = (ticket: string) => new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`${baseUrl.replace('http:', 'ws:')}${REMOTE_VOICE_WS_PATH}?ticket=${encodeURIComponent(ticket)}`, {
        origin: baseUrl,
      });
      ws.once('open', () => { openSockets.push(ws); resolve(ws); });
      ws.once('error', reject);
    });

    try {
      const browserProviderWs = await openWs(browserTicket);
      const apiKeyProviderWs = await openWs(apiKeyTicket);

      browserProviderWs.send(JSON.stringify({
        type: 'voice.provider.register',
        deviceId: 'browser-dev',
        model: 'qwen3-1.7b',
        modelLabel: 'Qwen3-ASR 1.7B',
        ready: true,
      }));
      apiKeyProviderWs.send(JSON.stringify({
        type: 'voice.provider.register',
        deviceId: 'apikey-dev',
        model: 'qwen3-1.7b',
        modelLabel: 'Qwen3-ASR 1.7B',
        ready: true,
      }));
      await new Promise((r) => setTimeout(r, 40));
      expect(
        remoteVoiceHub.listProviders('admin-voice').map((p) => p.deviceId).filter((id) => !id.startsWith('asr_')).sort(),
      ).toEqual(['apikey-dev', 'browser-dev']);

      const browserClosePromise = new Promise<number>((resolve) => {
        browserProviderWs.once('close', (code) => resolve(code));
      });
      const closedCount = remoteVoiceHub.closeBrowserSocketsForSessionReset(new Map([['admin-voice', Date.now() + 1000]]));
      expect(closedCount).toBe(1);
      expect(await browserClosePromise).toBe(4003);

      // Browser-session provider was evicted & removed; api_key provider remains connected and registered
      expect(
        remoteVoiceHub.listProviders('admin-voice').map((p) => p.deviceId).filter((id) => !id.startsWith('asr_')),
      ).toEqual(['apikey-dev']);
      expect(apiKeyProviderWs.readyState).toBe(WebSocket.OPEN);

      // Account disable/inactive still closes api_key socket
      const apiInactiveClose = new Promise<number>((resolve) => {
        apiKeyProviderWs.once('close', (code) => resolve(code));
      });
      expect(remoteVoiceHub.closeInactiveUserSockets(new Set(['admin-voice']))).toBe(1);
      expect(await apiInactiveClose).toBe(1008);
    } finally {
      for (const ws of openSockets) {
        try { ws.close(); } catch { /* ignore */ }
      }
      remoteVoiceHub.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Standalone hub unit check on active session failure when browser_session provider is evicted
    const isolatedHub = new RemoteVoiceHub({ readyTimeoutMs: 500 });
    const fakeBrowserProvider = { readyState: WebSocket.OPEN, send: vi.fn(), on: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    const fakeApiKeyClient = { readyState: WebSocket.OPEN, send: vi.fn(), on: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    isolatedHub.handleConnection(fakeBrowserProvider, 'u-iso', undefined, undefined, 1000, 'browser_session');
    isolatedHub.handleConnection(fakeApiKeyClient, 'u-iso', undefined, undefined, 1000, 'api_key');
    const priv = isolatedHub as unknown as { handleRawMessage: (ws: WebSocket, u: string, raw: string) => Promise<void> };
    await priv.handleRawMessage(fakeBrowserProvider, 'u-iso', JSON.stringify({
      type: 'voice.provider.register',
      deviceId: 'dev-b',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
    }));
    await priv.handleRawMessage(fakeApiKeyClient, 'u-iso', JSON.stringify({
      type: 'voice.session.start',
      sessionId: 'sess-1',
      targetDeviceId: 'dev-b',
      sampleRate: REMOTE_VOICE_SAMPLE_RATE,
    }));
    expect(isolatedHub.closeBrowserSocketsForSessionReset(new Map([['u-iso', 2000]]))).toBe(1);
    expect(fakeBrowserProvider.close).toHaveBeenCalledWith(4003, 'session_revoked');
    expect(fakeApiKeyClient.close).not.toHaveBeenCalled();
    isolatedHub.stop();
  });

  it('fails closed on DOC_SHARE_RELAY_ORIGINS, strictly decoupled from ALLOWED_ORIGINS', async () => {
    const store = createWave1Db();
    const baseApp = buildApp(makeEnv(store.db, {
      GITHUB_CLIENT_ID: 'gh-id',
      GITHUB_CLIENT_SECRET: 'gh-sec',
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: 'https://allowed-ws-only.example.com',
    }));

    const fromAllowedOrigins = await baseApp.request(
      '/api/auth/github?origin=https://allowed-ws-only.example.com&callback_path=/api/doc-shares/auth-relay/callback&state=st1',
    );
    expect(fromAllowedOrigins.status).toBe(400);
    expect(await fromAllowedOrigins.json()).toEqual({ error: 'invalid_origin' });

    const fromServerUrl = await baseApp.request(
      '/api/auth/github?origin=https://app.im.codes&callback_path=/api/doc-shares/auth-relay/callback&state=st1',
    );
    expect(fromServerUrl.status).toBe(302);

    const customRelayApp = buildApp(makeEnv(store.db, {
      GITHUB_CLIENT_ID: 'gh-id',
      GITHUB_CLIENT_SECRET: 'gh-sec',
      GOOGLE_CLIENT_ID: 'gg-id',
      GOOGLE_CLIENT_SECRET: 'gg-sec',
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: 'https://allowed-ws-only.example.com',
      DOC_SHARE_RELAY_ORIGINS: 'https://docs-mirror.example.com, https://docs2.example.com/',
    }));
    expect((await customRelayApp.request(
      '/api/auth/github?origin=https://docs-mirror.example.com&callback_path=/api/doc-shares/auth-relay/callback&state=st2',
    )).status).toBe(302);
    expect((await customRelayApp.request(
      '/api/auth/google?origin=https://docs2.example.com&callback_path=/api/doc-shares/auth-relay/callback&state=st2',
    )).status).toBe(302);
    expect((await customRelayApp.request(
      '/api/auth/github?origin=https://allowed-ws-only.example.com&callback_path=/api/doc-shares/auth-relay/callback&state=st2',
    )).status).toBe(400);
    expect((await customRelayApp.request(
      '/api/auth/github?origin=https://docs-mirror.example.com/extra&callback_path=/api/doc-shares/auth-relay/callback&state=st2',
    )).status).toBe(400);
  });

  it('re-authorizes post-staging R2 downloads before signing GET URL when session or server ownership is revoked mid-staging', async () => {
    const store = createWave1Db();
    store.seedUser('owner-r2');
    store.seedUser('other-r2');
    store.servers.set('srv-r2', {
      id: 'srv-r2',
      user_id: 'owner-r2',
      name: 'R2 Box',
      token_hash: sha256Hex('daemon-r2'),
      node_role: 'full',
      revoked_at: null,
      created_at: Date.now(),
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const env = makeEnv(store.db, {
      USE_R2_RELAY: 'true',
      R2_ACCOUNT_ID: 'a'.repeat(32),
      R2_BUCKET: 'private-staging',
      R2_ACCESS_KEY_ID: 'acc-test',
      R2_SECRET_ACCESS_KEY: 'sec-test',
    });
    const app = buildApp(env);

    // Case 1: session reset (sessions_valid_after bumped) mid-staging
    const jwt1 = makeSessionJwt('owner-r2');
    vi.spyOn(WsBridge, 'get').mockReturnValue({
      hasDaemonCapability: () => true,
      isDaemonConnected: () => true,
      sendFileTransferRequest: vi.fn(async () => {
        store.users.get('owner-r2')!.sessions_valid_after = Date.now() + 5000;
        return { type: R2_RELAY_MSG.DONE, filename: 'secret.txt', size: 12 };
      }),
    } as never);

    const revokedMidRes = await app.request(`/api/server/srv-r2/r2-relay/downloads/${'a'.repeat(32)}`, {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwt1}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
      },
    });
    expect(revokedMidRes.status).toBe(200);
    const lines1 = (await revokedMidRes.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines1).toEqual([{ phase: R2_RELAY_PHASE.ERROR, error: 'forbidden' }]);

    // Case 2: user still active & valid JWT, but loses server access mid-staging
    store.users.get('owner-r2')!.sessions_valid_after = 0;
    const jwt2 = makeSessionJwt('owner-r2');
    vi.spyOn(WsBridge, 'get').mockReturnValue({
      hasDaemonCapability: () => true,
      isDaemonConnected: () => true,
      sendFileTransferRequest: vi.fn(async () => {
        store.servers.get('srv-r2')!.user_id = 'other-r2';
        return { type: R2_RELAY_MSG.DONE, filename: 'secret.txt', size: 12 };
      }),
    } as never);

    const ownershipLostRes = await app.request(`/api/server/srv-r2/r2-relay/downloads/${'b'.repeat(32)}`, {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwt2}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
      },
    });
    expect(ownershipLostRes.status).toBe(200);
    const lines2 = (await ownershipLostRes.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines2).toEqual([{ phase: R2_RELAY_PHASE.ERROR, error: 'forbidden' }]);

    // Case 3: valid throughout staging returns signed R2 GET URL
    store.servers.get('srv-r2')!.user_id = 'owner-r2';
    vi.spyOn(WsBridge, 'get').mockReturnValue({
      hasDaemonCapability: () => true,
      isDaemonConnected: () => true,
      sendFileTransferRequest: vi.fn(async () => ({ type: R2_RELAY_MSG.DONE, filename: 'ok.txt', size: 5 })),
    } as never);
    const validRes = await app.request(`/api/server/srv-r2/r2-relay/downloads/${'c'.repeat(32)}`, {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwt2}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
      },
    });
    expect(validRes.status).toBe(200);
    const lines3 = (await validRes.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines3[0]).toMatchObject({ phase: R2_RELAY_PHASE.READY });
    expect(String(lines3[0].url)).toContain('r2.cloudflarestorage.com');

    // Case 4: privilege narrows mid-staging (direct owner/member -> narrower main-session share only) must fail closed
    store.users.get('owner-r2')!.sessions_valid_after = 0;
    const jwt4 = makeSessionJwt('owner-r2');
    store.servers.get('srv-r2')!.user_id = 'owner-r2';
    const narrowedStageMock = vi.fn(async () => {
      store.servers.get('srv-r2')!.user_id = 'other-r2';
      store.sessionShares.set('share-narrow-1', {
        target_kind: 'main',
        id: 'share-narrow-1',
        server_id: 'srv-r2',
        session_name: 'deck_project_brain',
        sub_session_id: null,
        target_user_id: 'owner-r2',
        role: 'participant',
        created_by: 'other-r2',
        created_at: Date.now() - 10_000,
        updated_at: Date.now() - 10_000,
        expires_at: null,
        revoked_at: null,
      });
      return { type: R2_RELAY_MSG.DONE, filename: 'narrowed.txt', size: 12 };
    });
    vi.spyOn(WsBridge, 'get').mockReturnValue({
      hasDaemonCapability: () => true,
      isDaemonConnected: () => true,
      sendFileTransferRequest: narrowedStageMock,
    } as never);
    fetchMock.mockClear();
    const narrowedRes = await app.request(`/api/server/srv-r2/r2-relay/downloads/${'d'.repeat(32)}?sessionName=deck_project_brain`, {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwt4}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
      },
    });
    expect(narrowedRes.status).toBe(200);
    expect(narrowedStageMock).toHaveBeenCalledTimes(1);
    const lines4 = (await narrowedRes.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines4).toEqual([{ phase: R2_RELAY_PHASE.ERROR, error: 'forbidden' }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).toHaveBeenCalled();

    // Case 5: unchanged session-share grant throughout staging preserves authority and emits signed GET URL
    const sharedStageMock = vi.fn(async () => ({ type: R2_RELAY_MSG.DONE, filename: 'shared-ok.txt', size: 5 }));
    vi.spyOn(WsBridge, 'get').mockReturnValue({
      hasDaemonCapability: () => true,
      isDaemonConnected: () => true,
      sendFileTransferRequest: sharedStageMock,
    } as never);
    const sharedOkRes = await app.request(`/api/server/srv-r2/r2-relay/downloads/${'e'.repeat(32)}?sessionName=deck_project_brain`, {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwt4}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
      },
    });
    expect(sharedOkRes.status).toBe(200);
    expect(sharedStageMock).toHaveBeenCalledTimes(1);
    const lines5 = (await sharedOkRes.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines5[0]).toMatchObject({ phase: R2_RELAY_PHASE.READY });
    expect(String(lines5[0].url)).toContain('r2.cloudflarestorage.com');
  });

  it('rejects existing-account passkey begin/complete after session loss or reset, ordinary Bearer logout against another active Cookie, and mismatched native desktop endpoints', async () => {
    const store = createWave1Db();
    store.seedUser('user-a');
    store.seedUser('user-b');
    const apiKeyA = store.seedApiKey('key-a', 'user-a');
    const rtB = store.seedRefreshToken('rt-b-cookie', 'user-b');
    const jwtA = makeSessionJwt('user-a');
    const jwtB = makeSessionJwt('user-b');
    const nativeTokenB = store.seedNativeSession('ns-b', 'user-b');
    const app = buildApp(makeEnv(store.db));

    // 1a. register/begin with expected user header while logged out / session lost rejects 401 (never issues anonymous challenge)
    const lostBegin = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(lostBegin.status).toBe(401);
    expect(store.passkeyChallenges.size).toBe(0);

    // 1b. register/complete after sign-out or session_reset rejects 401 with zero credential writes and zero Set-Cookie
    const authBeginA = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(authBeginA.status).toBe(200);
    const { challengeId: chLoggedOut } = await authBeginA.json() as { challengeId: string };
    const completeSignedOut = await app.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: chLoggedOut, response: { id: 'cred-logged-out' } }),
    });
    expect(completeSignedOut.status).toBe(401);
    expect(completeSignedOut.headers.get('set-cookie')).toBeNull();
    expect(store.passkeyCreds.has('cred-logged-out')).toBe(false);

    const authBeginA2 = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    const { challengeId: chReset } = await authBeginA2.json() as { challengeId: string };
    store.users.get('user-a')!.sessions_valid_after = Date.now() + 5000;
    const completeAfterReset = await app.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ challengeId: chReset, response: { id: 'cred-after-reset' } }),
    });
    expect(completeAfterReset.status).toBe(403);
    expect(await completeAfterReset.json()).toEqual({ error: 'account_disabled' });
    expect(completeAfterReset.headers.get('set-cookie')).toBeNull();
    expect(store.passkeyCreds.has('cred-after-reset')).toBe(false);
    store.users.get('user-a')!.sessions_valid_after = 0;

    // 2. Ordinary logout with matching Bearer A + expected A while Cookie holds user B rejects 409 without revoking B or setting cookies
    const mixedLogout = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeyA}`,
        Cookie: `${COOKIE_SESSION}=${jwtB}; rcc_refresh=${rtB}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(mixedLogout.status).toBe(409);
    expect(mixedLogout.headers.get('set-cookie')).toBeNull();
    expect(store.revokedWebSessions.size).toBe(0);
    expect(store.refreshTokens.get('rt-b-cookie')?.used_at).toBeNull();

    // Pure Bearer logout with no browser cookies leaves cookies untouched (no Set-Cookie)
    const pureBearerLogout = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeyA}`,
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(pureBearerLogout.status).toBe(200);
    expect(pureBearerLogout.headers.get('set-cookie')).toBeNull();

    // 3. Native-only remote desktop endpoints enforce X-IMCodes-Expected-User-Id (409) and keep cookie-only callers out
    const nativeClaimMismatch = await app.request('/api/auth/remote-desktop/step-up/native/claim', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${nativeTokenB}`,
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ challengeId: 'ch-missing' }),
    });
    expect(nativeClaimMismatch.status).toBe(409);
    expect(await nativeClaimMismatch.json()).toEqual({ error: AUTH_IDENTITY_ERRORS.CHANGED });

    const nativeClaimCookieOnly = await app.request('/api/auth/remote-desktop/step-up/native/claim', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtB}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ challengeId: 'ch-missing' }),
    });
    expect(nativeClaimCookieOnly.status).toBe(400);

    const launchIssueMismatch = await app.request('/api/auth/remote-desktop/shell/launch-context/issue', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${nativeTokenB}`,
        [EXPECTED_USER_ID_HEADER]: 'user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: 'host-1' }),
    });
    expect(launchIssueMismatch.status).toBe(409);
    expect(await launchIssueMismatch.json()).toEqual({ error: AUTH_IDENTITY_ERRORS.CHANGED });

    const launchIssueCookieOnly = await app.request('/api/auth/remote-desktop/shell/launch-context/issue', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtB}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: 'host-1' }),
    });
    expect(launchIssueCookieOnly.status).toBe(401);
  });

  it('rejects exact revoked browser sessions on passkey register/begin+complete and R2 post-staging re-auth, and isolates explicit slot logout from Bearer vs switched Cookie', async () => {
    const store = createWave1Db();
    store.seedUser('user-a');
    store.seedUser('user-b');
    store.servers.set('srv-rev-r2', {
      id: 'srv-rev-r2',
      user_id: 'user-a',
      name: 'Rev R2',
      token_hash: sha256Hex('tok-rev-r2'),
      node_role: 'full',
      revoked_at: null,
      created_at: Date.now(),
    });
    const apiKeyA = store.seedApiKey('key-rev-a', 'user-a');
    const rtA = store.seedRefreshToken('rt-slot-a', 'user-a');
    const rtB = store.seedRefreshToken('rt-slot-b', 'user-b');
    const jwtA = makeSessionJwt('user-a');
    const jwtB = makeSessionJwt('user-b');

    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const app = buildApp(makeEnv(store.db, {
      USE_R2_RELAY: 'true',
      R2_ACCOUNT_ID: 'a'.repeat(32),
      R2_BUCKET: 'private-staging',
      R2_ACCESS_KEY_ID: 'acc-test',
      R2_SECRET_ACCESS_KEY: 'sec-test',
    }));

    // 1. Start passkey register/begin while jwtA is valid, then revoke ONLY jwtA via ordinary /logout (no epoch bump)
    const pkBegin = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(pkBegin.status).toBe(200);
    const { challengeId: chWebRevoked } = await pkBegin.json() as { challengeId: string };

    // Ordinary logout revokes jwtA in remote_desktop_web_session_revocations without bumping sessions_valid_after
    const ordinaryLogoutA = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(ordinaryLogoutA.status).toBe(200);
    expect(store.users.get('user-a')?.sessions_valid_after).toBe(0);
    expect(store.revokedWebSessions.size).toBe(1);

    // Replaying revoked jwtA on register/begin fails 401 and issues no new challenge
    const challengesBefore = store.passkeyChallenges.size;
    const revokedBegin = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(revokedBegin.status).toBe(401);
    expect(store.passkeyChallenges.size).toBe(challengesBefore);

    // Replaying revoked jwtA on register/complete fails 401 with zero passkey write
    const revokedComplete = await app.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ challengeId: chWebRevoked, response: { id: 'cred-revoked-session' } }),
    });
    expect(revokedComplete.status).toBe(401);
    expect(store.passkeyCreds.has('cred-revoked-session')).toBe(false);

    // 2. Mid-staging R2 download fails closed when browser jwtA2 is revoked via ordinary /logout during staging
    const jwtA2 = makeSessionJwt('user-a');
    vi.spyOn(WsBridge, 'get').mockReturnValue({
      hasDaemonCapability: () => true,
      isDaemonConnected: () => true,
      sendFileTransferRequest: vi.fn(async () => {
        await app.request('/api/auth/logout', {
          method: 'POST',
          headers: {
            Cookie: `${COOKIE_SESSION}=${jwtA2}; ${COOKIE_CSRF}=csrf-1`,
            Origin: 'https://app.im.codes',
            [HEADER_CSRF]: 'csrf-1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        });
        return { type: R2_RELAY_MSG.DONE, filename: 'revoked.txt', size: 12 };
      }),
    } as never);
    fetchMock.mockClear();
    const r2RevokedRes = await app.request(`/api/server/srv-rev-r2/r2-relay/downloads/${'f'.repeat(32)}`, {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_SESSION}=${jwtA2}; ${COOKIE_CSRF}=csrf-1`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
      },
    });
    expect(r2RevokedRes.status).toBe(200);
    const revLines = (await r2RevokedRes.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(revLines).toEqual([{ phase: R2_RELAY_PHASE.ERROR, error: 'forbidden' }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).toHaveBeenCalled();

    // 3. Explicit slot logout ({ userId: 'user-a' }) with Bearer A while browser Cookie holds user-b:
    // preserves user-b's active browser session & rt-slot-b, and revokes/removes ONLY slot user-a
    store.revokedWebSessions.clear();
    const slotsHeader = encodeURIComponent(JSON.stringify([{ u: 'user-a', t: rtA }, { u: 'user-b', t: rtB }]));
    const slotLogoutMixed = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeyA}`,
        Cookie: `${COOKIE_SESSION}=${jwtB}; rcc_refresh=${rtB}; ${COOKIE_CSRF}=csrf-1; ${COOKIE_ACCOUNTS}=${slotsHeader}`,
        Origin: 'https://app.im.codes',
        [HEADER_CSRF]: 'csrf-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: 'user-a' }),
    });
    expect(slotLogoutMixed.status).toBe(200);
    expect(await slotLogoutMixed.json()).toEqual({ ok: true, remainingAccounts: 1 });
    expect(store.revokedWebSessions.size).toBe(0);
    expect(store.refreshTokens.get('rt-slot-a')?.used_at).not.toBeNull();
    expect(store.refreshTokens.get('rt-slot-b')?.used_at).toBeNull();
    const setCookies = slotLogoutMixed.headers.getSetCookie?.() ?? [slotLogoutMixed.headers.get('set-cookie') ?? ''];
    const joinedSetCookies = setCookies.join('\n');
    expect(joinedSetCookies).not.toContain(`${COOKIE_SESSION}=;`);
    expect(joinedSetCookies).not.toContain('rcc_refresh=;');
    expect(joinedSetCookies).toContain(`${COOKIE_ACCOUNTS}=`);
  });

  it('fails closed on web-session revocation DB errors, ignores spoofed X-Server-Id hints on account JWTs, and preserves genuine API-key and daemon paths', async () => {
    const store = createWave1Db();
    store.seedUser('user-a');
    const daemonToken = 'daemon-tok-full-valid';
    store.servers.set('srv-rev-r4', {
      id: 'srv-rev-r4',
      user_id: 'user-a',
      name: 'Rev R4',
      token_hash: sha256Hex(daemonToken),
      node_role: 'full',
      revoked_at: null,
      created_at: Date.now(),
    });
    const apiKeyA = store.seedApiKey('key-rev-r4', 'user-a');
    const revokedJwt = makeSessionJwt('user-a');
    const validJwt = makeSessionJwt('user-a');

    await revokeBrowserAccountSession(store.db, JWT_KEY, `${COOKIE_SESSION}=${revokedJwt}`);

    // 1. Direct helper checks: routing hint X-Server-Id on an account JWT must NOT bypass revocation check
    const hintReq = (token: string, serverId?: string) => ({
      req: {
        header(name: string) {
          const lower = name.toLowerCase();
          if (lower === 'authorization') return `Bearer ${token}`;
          if (lower === 'x-server-id') return serverId;
          return undefined;
        },
      },
      env: { DB: store.db },
    });
    expect(await isBrowserSessionRevoked(store.db, revokedJwt, 'user-a')).toBe(true);
    expect(await isRequestAccountWebSessionRevoked(hintReq(revokedJwt), 'user-a')).toBe(true);
    expect(await isRequestAccountWebSessionRevoked(hintReq(revokedJwt, 'srv-rev-r4'), 'user-a')).toBe(true);
    expect(await isRequestAccountWebSessionRevoked(hintReq(revokedJwt, 'srv-rev-r4'), 'user-a', Date.now(), { serverId: 'srv-rev-r4' })).toBe(false);
    expect(await isRequestAccountWebSessionRevoked(hintReq(apiKeyA), 'user-a', Date.now(), { keyId: 'key-rev-r4' })).toBe(false);

    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(WsBridge, 'get').mockReturnValue({
      hasDaemonCapability: () => true,
      isDaemonConnected: () => true,
      sendFileTransferRequest: vi.fn(async () => ({ type: R2_RELAY_MSG.DONE, filename: 'r4.txt', size: 12 })),
    } as never);

    const r2Env = {
      USE_R2_RELAY: 'true',
      R2_ACCOUNT_ID: 'a'.repeat(32),
      R2_BUCKET: 'private-staging',
      R2_ACCESS_KEY_ID: 'acc-test',
      R2_SECRET_ACCESS_KEY: 'sec-test',
    };
    const app = buildApp(makeEnv(store.db, r2Env));

    // Seed an active existing-account passkey registration challenge while validJwt is active
    const seedBegin = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${validJwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(seedBegin.status).toBe(200);
    const { challengeId: chR4Hint } = await seedBegin.json() as { challengeId: string };

    // 2. End-to-end revoked account Bearer JWT + spoofed X-Server-Id routing hint fails closed on Passkey & R2
    const chBefore = store.passkeyChallenges.size;
    const hintBegin = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${revokedJwt}`,
        [SERVER_ID_HEADER]: 'srv-rev-r4',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(hintBegin.status).toBe(401);
    expect(store.passkeyChallenges.size).toBe(chBefore);

    const hintComplete = await app.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${revokedJwt}`,
        [SERVER_ID_HEADER]: 'srv-rev-r4',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ challengeId: chR4Hint, response: { id: 'cred-hint-bypass' } }),
    });
    expect(hintComplete.status).toBe(401);
    expect(store.passkeyCreds.has('cred-hint-bypass')).toBe(false);

    fetchMock.mockClear();
    const r2HintRes = await app.request(`/api/server/srv-rev-r4/r2-relay/downloads/${'a'.repeat(32)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${revokedJwt}`,
        [SERVER_ID_HEADER]: 'srv-rev-r4',
      },
    });
    expect(r2HintRes.status).toBe(200);
    const r2HintLines = (await r2HintRes.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(r2HintLines).toEqual([{ phase: R2_RELAY_PHASE.ERROR, error: 'forbidden' }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).toHaveBeenCalled();

    // 3. Revocation table DB failure propagates (never returns false) and fails closed on Passkey + R2 with R2 cleanup
    const seedBeginDbErr = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: { Authorization: `Bearer ${validJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(seedBeginDbErr.status).toBe(200);
    const { challengeId: chDbErr } = await seedBeginDbErr.json() as { challengeId: string };

    const brokenRevocationDb: Database = {
      ...store.db,
      async queryOne<T>(sql: string, params?: unknown[]) {
        if (sql.toLowerCase().includes('from remote_desktop_web_session_revocations')) {
          throw new Error('revocation_db_unavailable');
        }
        return store.db.queryOne<T>(sql, params);
      },
    };

    await expect(isBrowserSessionRevoked(brokenRevocationDb, validJwt, 'user-a')).rejects.toThrow('revocation_db_unavailable');
    await expect(isRequestAccountWebSessionRevoked({ ...hintReq(validJwt), env: { DB: brokenRevocationDb } }, 'user-a')).rejects.toThrow('revocation_db_unavailable');

    const brokenApp = buildApp(makeEnv(brokenRevocationDb, r2Env));
    const chBeforeDbErr = store.passkeyChallenges.size;
    const dbErrBegin = await brokenApp.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: { Authorization: `Bearer ${validJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(dbErrBegin.status).toBe(500);
    expect(store.passkeyChallenges.size).toBe(chBeforeDbErr);

    const dbErrComplete = await brokenApp.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${validJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: chDbErr, response: { id: 'cred-db-err' } }),
    });
    expect(dbErrComplete.status).toBe(500);
    expect(store.passkeyCreds.has('cred-db-err')).toBe(false);

    fetchMock.mockClear();
    const r2DbErrRes = await brokenApp.request(`/api/server/srv-rev-r4/r2-relay/downloads/${'b'.repeat(32)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${validJwt}` },
    });
    expect(r2DbErrRes.status).toBe(200);
    const r2DbErrLines = (await r2DbErrRes.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(r2DbErrLines.some((e) => e.phase === R2_RELAY_PHASE.READY)).toBe(false);
    expect(r2DbErrLines.some((e) => e.phase === R2_RELAY_PHASE.ERROR)).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).toHaveBeenCalled();

    // 4. Legitimate API key and legitimate full daemon token bypass web-session revocation lookup cleanly
    const apiKeyBegin = await brokenApp.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKeyA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(apiKeyBegin.status).toBe(200);
    const { challengeId: chApiKey } = await apiKeyBegin.json() as { challengeId: string };

    const apiKeyComplete = await brokenApp.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKeyA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: chApiKey, response: { id: 'cred-api-key-ok' } }),
    });
    expect(apiKeyComplete.status).toBe(200);
    expect(store.passkeyCreds.has('cred-api-key-ok')).toBe(true);

    const apiKeyR2 = await brokenApp.request(`/api/server/srv-rev-r4/r2-relay/downloads/${'c'.repeat(32)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKeyA}` },
    });
    const apiKeyR2Lines = (await apiKeyR2.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(apiKeyR2Lines.some((e) => e.phase === R2_RELAY_PHASE.READY && typeof e.url === 'string')).toBe(true);

    const daemonAllowedRes = await brokenApp.request('/api/server/srv-rev-r4/sub-sessions', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${daemonToken}`,
        [SERVER_ID_HEADER]: 'srv-rev-r4',
      },
    });
    expect(daemonAllowedRes.status).toBe(200);
    const daemonOutcome = await resolveAuthOutcomeFresh({
      req: {
        method: 'GET',
        path: '/api/server/srv-rev-r4/sub-sessions',
        header(name: string) {
          const lower = name.toLowerCase();
          if (lower === 'authorization') return `Bearer ${daemonToken}`;
          if (lower === 'x-server-id') return 'srv-rev-r4';
          return undefined;
        },
      } as never,
      env: makeEnv(brokenRevocationDb),
    });
    expect(daemonOutcome.auth?.serverId).toBe('srv-rev-r4');
    await expect(isRequestAccountWebSessionRevoked(
      { ...hintReq(daemonToken, 'srv-rev-r4'), env: { DB: brokenRevocationDb } },
      'user-a',
      Date.now(),
      daemonOutcome.auth ?? undefined,
    )).resolves.toBe(false);
  });
});
