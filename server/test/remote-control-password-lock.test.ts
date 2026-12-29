import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  generateRegistrationOptionsMock,
  generateAuthenticationOptionsMock,
  verifyRegistrationResponseMock,
  verifyAuthenticationResponseMock,
} = vi.hoisted(() => ({
  generateRegistrationOptionsMock: vi.fn(async () => ({ challenge: 'reg' })),
  generateAuthenticationOptionsMock: vi.fn(async () => ({ challenge: 'auth' })),
  verifyRegistrationResponseMock: vi.fn(),
  verifyAuthenticationResponseMock: vi.fn(async ({ credential }: Record<string, any>) => ({
    verified: true,
    authenticationInfo: { newCounter: Number(credential.counter ?? 0) + 1 },
  })),
}));

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: generateRegistrationOptionsMock,
  verifyRegistrationResponse: verifyRegistrationResponseMock,
  generateAuthenticationOptions: generateAuthenticationOptionsMock,
  verifyAuthenticationResponse: verifyAuthenticationResponseMock,
}));

import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { buildApp, buildEnterpriseHostDeps } from '../src/index.js';
import { isRemoteControlActiveForUser } from '../src/security/remote-control-lock.js';
import { hashPassword, sha256Hex, signJwt } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';
import { AUTH_ERROR_CODES } from '../../shared/auth-error-codes.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { ANONYMOUS_USER_ID } from '../../shared/anonymous-qr-auth.js';
import { EMAIL_AUTH_PURPOSE } from '../../shared/email-auth.js';

const JWT_KEY = 'remote-control-lock-test-jwt-signing-key-32bytes';

interface MemState {
  guestActive: boolean;
  routeActive: boolean;
  consentActive: boolean;
  missingTables: Set<string>;
  throwCode: string | null;
  savepoints: string[];
  emailCodeConsumed: boolean;
  passwordUpdated: boolean;
  refreshRevoked: boolean;
  passkeyChallengeDeleted: boolean;
  passkeyCounterUpdated: boolean;
  user: {
    id: string;
    username: string | null;
    password_hash: string | null;
    display_name: string | null;
    email: string | null;
    email_verified_at: number | null;
    password_must_change: boolean;
    is_admin: boolean;
    status: 'active';
    sessions_valid_after: number;
    created_at: number;
  };
  emailOtp: {
    id: string;
    email: string;
    purpose: string;
    user_id: string;
    code_hash: string;
    expires_at: number;
    attempts: number;
    max_attempts: number;
    consumed_at: number | null;
  };
}

function makeFakeEmailCodeHash(email: string, purpose: string, code: string): string {
  return sha256Hex(`${JWT_KEY}:${purpose}:${email}:${code}`);
}

function createMemDb(state: MemState): Database {
  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();
  const maybeFailTable = (table: string) => {
    if (state.throwCode) {
      const err = Object.assign(new Error(`db error ${state.throwCode}`), { code: state.throwCode });
      throw err;
    }
    if (state.missingTables.has(table)) {
      const err = Object.assign(new Error(`relation "${table}" does not exist`), { code: '42P01' });
      throw err;
    }
  };

  const db: Database = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = norm(sql);
      if (s.includes('extract(epoch from now())') || s.includes('select now()')) {
        return { now_ms: Date.now(), now: Date.now() } as T;
      }
      if (s.includes('from remote_desktop_guest_sessions')) {
        maybeFailTable('remote_desktop_guest_sessions');
        return state.guestActive && params[0] === state.user.id ? ({ hit: 1 } as T) : null;
      }
      if (s.includes('from remote_desktop_host_routes')) {
        maybeFailTable('remote_desktop_host_routes');
        return state.routeActive && params[0] === state.user.id ? ({ hit: 1 } as T) : null;
      }
      if (s.includes('from remote_desktop_attended_consents')) {
        maybeFailTable('remote_desktop_attended_consents');
        return state.consentActive && params[0] === state.user.id ? ({ hit: 1 } as T) : null;
      }
      if (s.includes('from users where lower(email) = $1') || s.includes('from users where id = $1')) {
        const target = String(params[0]);
        if (target === state.user.id || (state.user.email && target === state.user.email.toLowerCase())) {
          return { ...state.user } as T;
        }
        return null;
      }
      if (s.includes('from users where lower(username) = $1') || s.includes('from users where username = $1')) {
        return state.user.username === String(params[0]).toLowerCase() ? ({ ...state.user } as T) : null;
      }
      if (s.includes('from auth_lockouts') || s.includes('from login_lockouts')) {
        return null;
      }
      if (s.includes('from passkey_challenges')) {
        return {
          id: 'ch-1',
          challenge: 'verify-challenge',
          user_id: state.user.id,
          display_name: 'Alice',
          expires_at: Date.now() + 60_000,
          created_at: Date.now(),
        } as T;
      }
      if (s.includes('from passkey_credentials')) {
        return {
          id: 'cred-1',
          user_id: state.user.id,
          public_key: Buffer.from('pk').toString('base64url'),
          counter: 1,
          transports: null,
          device_name: 'Phone',
          created_at: Date.now(),
          last_used_at: null,
        } as T;
      }
      if (s.includes('from email_verification_codes')) {
        return state.emailOtp.consumed_at === null ? ({ ...state.emailOtp } as T) : null;
      }
      return null;
    },
    query: async <T = unknown>(sql: string): Promise<T[]> => {
      const s = norm(sql);
      if (s.includes('from passkey_credentials where user_id = $1')) {
        return [{ id: 'cred-1' } as T];
      }
      return [];
    },
    execute: async (sql: string, _params: unknown[] = []) => {
      const s = norm(sql);
      if (s.startsWith('savepoint ') || s.startsWith('rollback to savepoint ') || s.startsWith('release savepoint ')) {
        state.savepoints.push(s);
        return { changes: 0 };
      }
      if (s.includes('update email_verification_codes set consumed_at')) {
        state.emailCodeConsumed = true;
        state.emailOtp.consumed_at = Date.now();
        return { changes: 1 };
      }
      if (s.includes('update users set password_hash') || s.includes('update users set username = $1, password_hash')) {
        state.passwordUpdated = true;
        return { changes: 1 };
      }
      if (s.includes('update refresh_tokens set used_at')) {
        state.refreshRevoked = true;
        return { changes: 1 };
      }
      if (s.includes('delete from passkey_challenges')) {
        state.passkeyChallengeDeleted = true;
        return { changes: 1 };
      }
      if (s.includes('update passkey_credentials set counter')) {
        state.passkeyCounterUpdated = true;
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };
  return db;
}

function attachTestBridge(serverId: string, ownerUserId: string | null, active: boolean): () => void {
  const bridge = WsBridge.get(serverId) as unknown as {
    daemonOwnerUserId: string | null;
    hasActiveRemoteDesktopSessions: () => boolean;
  };
  const prevOwner = bridge.daemonOwnerUserId;
  const origHasActive = bridge.hasActiveRemoteDesktopSessions;
  bridge.daemonOwnerUserId = ownerUserId;
  bridge.hasActiveRemoteDesktopSessions = () => active;
  return () => {
    bridge.daemonOwnerUserId = prevOwner;
    bridge.hasActiveRemoteDesktopSessions = origHasActive;
    (WsBridge as unknown as { instances: Map<string, WsBridge> }).instances.delete(serverId);
  };
}

describe('Remote-control password lock & EnterpriseHostDeps helper', () => {
  let oldHash = '';
  let state: MemState;
  let db: Database;
  let env: Env;
  let app: ReturnType<typeof buildApp>;
  let cleanups: Array<() => void> = [];

  beforeEach(async () => {
    oldHash = await hashPassword('OldPass123!');
    const now = Date.now();
    state = {
      guestActive: false,
      routeActive: false,
      consentActive: false,
      missingTables: new Set(),
      throwCode: null,
      savepoints: [],
      emailCodeConsumed: false,
      passwordUpdated: false,
      refreshRevoked: false,
      passkeyChallengeDeleted: false,
      passkeyCounterUpdated: false,
      user: {
        id: 'u_lock_1',
        username: 'alice_lock',
        password_hash: oldHash,
        display_name: 'Alice',
        email: 'alice@example.com',
        email_verified_at: now - 10_000,
        password_must_change: false,
        is_admin: false,
        status: 'active',
        sessions_valid_after: 0,
        created_at: now - 20_000,
      },
      emailOtp: {
        id: 'otp-1',
        email: 'alice@example.com',
        purpose: EMAIL_AUTH_PURPOSE.PASSWORD_RESET,
        user_id: 'u_lock_1',
        code_hash: makeFakeEmailCodeHash('alice@example.com', EMAIL_AUTH_PURPOSE.PASSWORD_RESET, '123456'),
        expires_at: now + 60_000,
        attempts: 0,
        max_attempts: 5,
        consumed_at: null,
      },
    };
    db = createMemDb(state);
    env = {
      DB: db,
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
      SERVER_URL: 'https://app.example.com',
      EMAIL_AUTH_ENABLED: 'false',
    } as unknown as Env;
    app = buildApp(env);
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.restoreAllMocks();
  });

  it('checks in-memory WsBridge accurately without false positives for idle, anonymous, or other users', async () => {
    expect(await isRemoteControlActiveForUser(db, 'u_lock_1')).toBe(false);
    expect(WsBridge.hasActiveRemoteDesktopForUser(ANONYMOUS_USER_ID)).toBe(false);

    cleanups.push(attachTestBridge('srv_idle', 'u_lock_1', false));
    cleanups.push(attachTestBridge('srv_other_active', 'u_other', true));
    expect(await isRemoteControlActiveForUser(db, 'u_lock_1')).toBe(false);
    expect(await isRemoteControlActiveForUser(db, 'u_other')).toBe(true);

    cleanups.push(attachTestBridge('srv_own_active', 'u_lock_1', true));
    expect(await isRemoteControlActiveForUser(db, 'u_lock_1')).toBe(true);
  });

  it('detects active DB guest sessions, host routes, and attended consents; handles missing tables safely in tx', async () => {
    state.guestActive = true;
    expect(await isRemoteControlActiveForUser(db, 'u_lock_1')).toBe(true);
    expect(await isRemoteControlActiveForUser(db, 'u_other')).toBe(false);

    state.guestActive = false;
    state.routeActive = true;
    expect(await isRemoteControlActiveForUser(db, 'u_lock_1')).toBe(true);

    state.routeActive = false;
    state.consentActive = true;
    expect(await isRemoteControlActiveForUser(db, 'u_lock_1')).toBe(true);

    // Partial schema missing all optional remote-desktop tables inside transaction degrades safely.
    state.consentActive = false;
    state.missingTables = new Set([
      'remote_desktop_guest_sessions',
      'remote_desktop_host_routes',
      'remote_desktop_attended_consents',
    ]);
    expect(await isRemoteControlActiveForUser(db, 'u_lock_1', { inTransaction: true })).toBe(false);
    expect(state.savepoints.some((s) => s.startsWith('savepoint sp_rc_lock_guest'))).toBe(true);
    expect(state.savepoints.some((s) => s.startsWith('rollback to savepoint sp_rc_lock_guest'))).toBe(true);
    expect(state.savepoints.some((s) => s.startsWith('release savepoint sp_rc_lock_guest'))).toBe(true);

    // Unexpected DB error still propagates cleanly.
    state.missingTables.clear();
    state.throwCode = '08006';
    await expect(isRemoteControlActiveForUser(db, 'u_lock_1', { inTransaction: true })).rejects.toThrow('08006');
  });

  it('blocks POST /api/auth/password/change with 409 remote_control_active without mutating password or revoking tokens', async () => {
    const token = signJwt({ sub: state.user.id, type: ACCOUNT_SESSION_JWT_TYPE, iat: Math.floor(Date.now() / 1000) }, JWT_KEY, 3600);
    state.guestActive = true;

    const res = await app.request('/api/auth/password/change', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        oldPassword: 'OldPass123!',
        newPassword: 'NewStrongPass9!',
      }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: AUTH_ERROR_CODES.REMOTE_CONTROL_ACTIVE });
    expect(state.passwordUpdated).toBe(false);
    expect(state.refreshRevoked).toBe(false);
    expect(state.emailCodeConsumed).toBe(false);
  });

  it('blocks POST /api/auth/password/reset with 409 remote_control_active without consuming email OTP', async () => {
    const emailEnv = {
      ...env,
      EMAIL_AUTH_ENABLED: 'true',
      AWS_SES_ACCESS_KEY_ID: 'test-key-id',
      AWS_SES_SECRET_ACCESS_KEY: 'test-secret-key',
      AWS_SES_FROM: 'noreply@example.com',
      AWS_SES_REGION: 'us-east-1',
    } as unknown as Env;
    const emailApp = buildApp(emailEnv);
    state.routeActive = true;

    const res = await emailApp.request('/api/auth/password/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'alice@example.com',
        code: '123456',
        newPassword: 'NewStrongPass9!',
      }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: AUTH_ERROR_CODES.REMOTE_CONTROL_ACTIVE });
    expect(state.passwordUpdated).toBe(false);
    expect(state.emailCodeConsumed).toBe(false);
    expect(state.refreshRevoked).toBe(false);
  });

  it('blocks POST /api/auth/password/setup with 409 remote_control_active without consuming passkey challenge', async () => {
    state.user.password_hash = null;
    state.consentActive = true;
    const token = signJwt({ sub: state.user.id, type: ACCOUNT_SESSION_JWT_TYPE, iat: Math.floor(Date.now() / 1000) }, JWT_KEY, 3600);

    const res = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        username: 'alice_new',
        newPassword: 'NewStrongPass9!',
        challengeId: 'ch-1',
        response: { id: 'cred-1' },
      }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: AUTH_ERROR_CODES.REMOTE_CONTROL_ACTIVE });
    expect(state.passwordUpdated).toBe(false);
    expect(state.passkeyChallengeDeleted).toBe(false);
    expect(state.passkeyCounterUpdated).toBe(false);
  });

  it('wires hasActiveRemoteDesktopForUser on buildEnterpriseHostDeps', async () => {
    const depsWithDb = buildEnterpriseHostDeps({ env });
    expect(typeof depsWithDb.hasActiveRemoteDesktopForUser).toBe('function');
    expect(await depsWithDb.hasActiveRemoteDesktopForUser!('u_lock_1')).toBe(false);

    state.guestActive = true;
    expect(await depsWithDb.hasActiveRemoteDesktopForUser!('u_lock_1')).toBe(true);

    const depsNoDb = buildEnterpriseHostDeps();
    expect(await depsNoDb.hasActiveRemoteDesktopForUser!('u_lock_1')).toBe(false);
    cleanups.push(attachTestBridge('srv_mem_dep', 'u_lock_1', true));
    expect(await depsNoDb.hasActiveRemoteDesktopForUser!('u_lock_1')).toBe(true);
  });
});
