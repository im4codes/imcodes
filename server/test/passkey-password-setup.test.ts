import { activeUserAnswer } from './helpers/user-status.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  generateRegistrationOptionsMock,
  generateAuthenticationOptionsMock,
  verifyRegistrationResponseMock,
  verifyAuthenticationResponseMock,
} = vi.hoisted(() => ({
  generateRegistrationOptionsMock: vi.fn(async (opts: Record<string, unknown> = {}) => {
    const rawUserId = opts.userID instanceof Uint8Array
      ? Buffer.from(opts.userID).toString('base64url')
      : 'dXNlcg';
    return {
      challenge: 'register-challenge',
      user: {
        id: rawUserId,
        name: String(opts.userName ?? 'Alice'),
        displayName: String(opts.userDisplayName ?? 'Alice'),
      },
    };
  }),
  generateAuthenticationOptionsMock: vi.fn(async (opts: Record<string, unknown>) => ({
    challenge: 'verify-challenge',
    rpId: opts.rpID,
    allowCredentials: opts.allowCredentials ?? [],
  })),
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

import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { hashPassword, signJwt } from '../src/security/crypto.js';
import { encodeWebAuthnUserId } from '../src/routes/passkey-auth.js';
import { COMPANION_ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';

interface MemUser {
  id: string;
  created_at: number;
  username: string | null;
  password_hash: string | null;
  display_name: string | null;
  password_must_change: boolean | null;
  is_admin: boolean;
  status: 'active' | 'pending' | 'disabled';
}

interface MemPasskey {
  id: string;
  user_id: string;
  public_key: string;
  counter: number;
  transports: string | null;
  device_name: string | null;
  created_at: number;
  last_used_at: number | null;
}

interface MemChallenge {
  id: string;
  challenge: string;
  user_id: string | null;
  display_name: string;
  expires_at: number;
  created_at: number;
}

interface MemDb extends Database {
  failNextUsernameUpdateWithUniqueViolation(): void;
  failNextUsernameUpdateWithGenericError(): void;
  setBeforeNextTransaction(hook: ((rawDb: Database) => Promise<void> | void) | null): void;
  getLastTransactionSqls(): string[];
  transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T>;
  getAuditLog(): unknown[];
}

function makeMemDb(): MemDb {
  const users = new Map<string, MemUser>();
  const passkeys = new Map<string, MemPasskey>();
  const challenges = new Map<string, MemChallenge>();
  const apiKeys = new Map<string, { user_id: string; key_hash: string; revoked_at: number | null }>();
  const authNonces = new Map<string, { nonce: string; api_key: string; user_id: string; key_id: string; expires_at: number; created_at: number }>();
  const refreshTokens = new Map<string, { user_id: string; token_hash: string, owner_status: 'active' }>();
  const auditLog: unknown[] = [];
  let failNextUsernameUpdateWithUniqueViolation = false;
  let failNextUsernameUpdateWithGenericError = false;
  let beforeNextTransaction: ((rawDb: Database) => Promise<void> | void) | null = null;
  let lastTransactionSqls: string[] = [];

  function normalize(sql: string): string {
    return sql.toLowerCase().replace(/\s+/g, ' ').trim();
  }

  const db = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      { const activeUser = activeUserAnswer(sql); if (activeUser) return activeUser as never; }
      const s = normalize(sql);
      if (s.includes('from users where id')) return (users.get(String(params[0])) ?? null) as T | null;
      if (s.includes('from users where username')) {
        for (const user of users.values()) {
          if (user.username === params[0]) return user as T;
        }
        return null;
      }
      if (s.includes('delete from passkey_challenges where id = $1 and expires_at > $2') && s.includes('returning')) {
        const id = String(params[0]);
        const row = challenges.get(id);
        if (!row || row.expires_at <= Number(params[1])) return null;
        if (s.includes('id not like $3') && id.startsWith(String(params[2]).replace(/%$/, ''))) return null;
        challenges.delete(id);
        return { challenge: row.challenge, user_id: row.user_id, display_name: row.display_name } as T;
      }
      if (s.includes('from passkey_challenges where id')) {
        const row = challenges.get(String(params[0]));
        if (!row) return null;
        if (row.expires_at <= Number(params[1])) return null;
        return { challenge: row.challenge, user_id: row.user_id, display_name: row.display_name } as T;
      }
      if (s.includes('from passkey_credentials where id')) {
        return (passkeys.get(String(params[0])) ?? null) as T | null;
      }
      if (s.includes('delete from auth_nonces where nonce =') && s.includes('expires_at >') && s.includes('returning')) {
        const row = authNonces.get(String(params[0]));
        if (!row || row.expires_at <= Number(params[1])) return null;
        authNonces.delete(String(params[0]));
        return { api_key: row.api_key, user_id: row.user_id, key_id: row.key_id } as T;
      }
      if (s.includes('from auth_nonces where nonce =') && s.includes('expires_at >')) {
        const row = authNonces.get(String(params[0]));
        if (!row || row.expires_at <= Number(params[1])) return null;
        return { api_key: row.api_key, user_id: row.user_id, key_id: row.key_id } as T;
      }
      if (s.includes('from auth_nonces where nonce =')) {
        return (authNonces.get(String(params[0])) ?? null) as T | null;
      }
      if (s.includes('from api_keys where key_hash') && s.includes('revoked_at is null')) {
        for (const key of apiKeys.values()) {
          if (key.key_hash === params[0] && !key.revoked_at) return { user_id: key.user_id } as T;
        }
        return null;
      }
      if (s.includes('from auth_lockout')) return null;
      return null;
    },
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = normalize(sql);
      if (s.includes('from passkey_credentials where user_id')) {
        return Array.from(passkeys.values()).filter((cred) => cred.user_id === params[0]) as T[];
      }
      return [] as T[];
    },
    execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      const s = normalize(sql);
      if (s.includes('insert into users')) {
        users.set(String(params[0]), {
          id: String(params[0]),
          created_at: Number(params[1]),
          username: null,
          password_hash: null,
          display_name: null,
          password_must_change: null,
          is_admin: false,
          status: 'active',
        });
      }
      if (s.includes('insert into passkey_credentials')) {
        passkeys.set(String(params[0]), {
          id: String(params[0]),
          user_id: String(params[1]),
          public_key: String(params[2]),
          counter: Number(params[3]),
          device_name: (params[4] as string | null) ?? null,
          transports: (params[5] as string | null) ?? null,
          created_at: Number(params[6]),
          last_used_at: null,
        });
      }
      if (s.includes('insert into passkey_challenges')) {
        challenges.set(String(params[0]), {
          id: String(params[0]),
          challenge: String(params[1]),
          user_id: (params[2] as string | null) ?? null,
          display_name: String(params[3]),
          expires_at: Number(params[4]),
          created_at: Number(params[5]),
        });
      }
      if (s.includes('delete from passkey_challenges where expires_at <')) {
        const cutoff = Number(params[0]);
        for (const [id, row] of challenges.entries()) {
          if (row.expires_at < cutoff) challenges.delete(id);
        }
      }
      if (s.includes('delete from passkey_challenges where id')) {
        if (s.includes('expires_at >') && s.includes('user_id')) {
          const row = challenges.get(String(params[0]));
          if (!row) return { changes: 0 };
          if (row.expires_at <= Number(params[1])) return { changes: 0 };
          if (row.user_id !== String(params[2])) return { changes: 0 };
          challenges.delete(String(params[0]));
          return { changes: 1 };
        }
        challenges.delete(String(params[0]));
      }
      if (s.includes('update passkey_credentials set counter')) {
        const cred = passkeys.get(String(params[2]));
        if (cred) {
          cred.counter = Number(params[0]);
          cred.last_used_at = Number(params[1]);
        }
      }
      if (s.includes('update users set username =') && s.includes('password_hash =')) {
        if (failNextUsernameUpdateWithUniqueViolation) {
          failNextUsernameUpdateWithUniqueViolation = false;
          const err = new Error('duplicate key value violates unique constraint');
          Object.assign(err, { code: '23505' });
          throw err;
        }
        if (failNextUsernameUpdateWithGenericError) {
          failNextUsernameUpdateWithGenericError = false;
          throw new Error('simulated write failure');
        }
        const user = users.get(String(params[2]));
        if (user) {
          user.username = String(params[0]);
          user.password_hash = String(params[1]);
          user.password_must_change = false;
        }
      }
      if (s.includes('update users set password_hash =') && s.includes('password_must_change = false')) {
        const user = users.get(String(params[1]));
        if (user) {
          user.password_hash = String(params[0]);
          user.password_must_change = false;
        }
      }
      if (s.includes('update users set display_name =')) {
        const user = users.get(String(params[1]));
        if (user) user.display_name = String(params[0]);
      }
      if (s.includes('update users set status =')) {
        const user = users.get(String(params[1]));
        if (user) user.status = String(params[0]) as MemUser['status'];
      }
      if (s.includes('insert into refresh_tokens')) {
        refreshTokens.set(String(params[0]), { user_id: String(params[1]), token_hash: String(params[2]), owner_status: 'active' });
      }
      if (s.includes('insert into auth_nonces')) {
        authNonces.set(String(params[0]), {
          nonce: String(params[0]),
          api_key: String(params[1]),
          user_id: String(params[2]),
          key_id: String(params[3]),
          expires_at: Number(params[4]),
          created_at: Number(params[5]),
        });
      }
      if (s.includes('delete from auth_nonces where expires_at <')) {
        const cutoff = Number(params[0]);
        for (const [nonce, row] of authNonces.entries()) {
          if (row.expires_at < cutoff) authNonces.delete(nonce);
        }
      }
      if (s.includes('delete from auth_nonces where nonce =') && s.includes('expires_at >') && s.includes('returning')) {
        const row = authNonces.get(String(params[0]));
        if (!row || row.expires_at <= Number(params[1])) return { changes: 0 };
        authNonces.delete(String(params[0]));
        return { changes: 1 };
      }
      if (s.includes('insert into audit_log')) {
        auditLog.push(params);
      }
      if (s.includes('insert into auth_lockout') || s.includes('update auth_lockout')) {
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    exec: async () => {},
    close: async () => {},
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => {
      if (beforeNextTransaction) {
        const hook = beforeNextTransaction;
        beforeNextTransaction = null;
        await hook(db as unknown as Database);
      }
      lastTransactionSqls = [];
      const txProxy: Database = {
        queryOne: async <R = unknown>(sql: string, params: unknown[] = []) => {
          lastTransactionSqls.push(normalize(sql));
          return (db as unknown as Database).queryOne<R>(sql, params);
        },
        query: async <R = unknown>(sql: string, params: unknown[] = []) => {
          lastTransactionSqls.push(normalize(sql));
          return (db as unknown as Database).query<R>(sql, params);
        },
        execute: async (sql: string, params: unknown[] = []) => {
          lastTransactionSqls.push(normalize(sql));
          return (db as unknown as Database).execute(sql, params);
        },
        exec: (sql: string) => (db as unknown as Database).exec(sql),
        transaction: <R>(nested: (inner: Database) => Promise<R>) => (db as unknown as Database).transaction(nested),
        close: () => (db as unknown as Database).close(),
      };
      const snapshotUsers = new Map(Array.from(users.entries(), ([k, v]) => [k, { ...v }]));
      const snapshotPasskeys = new Map(Array.from(passkeys.entries(), ([k, v]) => [k, { ...v }]));
      const snapshotChallenges = new Map(Array.from(challenges.entries(), ([k, v]) => [k, { ...v }]));
      const snapshotApiKeys = new Map(Array.from(apiKeys.entries(), ([k, v]) => [k, { ...v }]));
      const snapshotRefreshTokens = new Map(Array.from(refreshTokens.entries(), ([k, v]) => [k, { ...v }]));
      try {
        return await fn(txProxy);
      } catch (err) {
        users.clear(); for (const [k, v] of snapshotUsers) users.set(k, v);
        passkeys.clear(); for (const [k, v] of snapshotPasskeys) passkeys.set(k, v);
        challenges.clear(); for (const [k, v] of snapshotChallenges) challenges.set(k, v);
        apiKeys.clear(); for (const [k, v] of snapshotApiKeys) apiKeys.set(k, v);
        refreshTokens.clear(); for (const [k, v] of snapshotRefreshTokens) refreshTokens.set(k, v);
        throw err;
      }
    },
    failNextUsernameUpdateWithUniqueViolation: () => { failNextUsernameUpdateWithUniqueViolation = true; },
    failNextUsernameUpdateWithGenericError: () => { failNextUsernameUpdateWithGenericError = true; },
    setBeforeNextTransaction: (hook) => { beforeNextTransaction = hook; },
    getLastTransactionSqls: () => lastTransactionSqls.slice(),
    getAuditLog: () => auditLog,
  } as unknown as MemDb;
  return db;
}

async function seedPasskeyUser(db: Database, userId: string, credentialId: string, overrides: Partial<MemUser> = {}) {
  const now = Date.now();
  await db.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [userId, now]);
  const user = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', [userId]);
  if (!user) throw new Error('failed to seed user');
  Object.assign(user, overrides);
  await db.execute(
    'INSERT INTO passkey_credentials (id, user_id, public_key, counter, device_name, transports, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [credentialId, userId, Buffer.from('public-key').toString('base64'), 3, 'MacBook', JSON.stringify(['internal']), now],
  );
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'http://localhost:3000',
    ALLOWED_ORIGINS: '',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'development',
    DATABASE_URL: '',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
    WEBAUTHN_RP_ID: 'localhost',
  };
}

describe('passkey password setup', () => {
  let db: MemDb;
  let env: Env;
  let app: ReturnType<typeof buildApp>;
  let authHeader: Record<string, string>;

  beforeEach(async () => {
    vi.clearAllMocks();
    verifyRegistrationResponseMock.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'new-cred',
          publicKey: Uint8Array.from(Buffer.from('new-public-key')),
          counter: 0,
        },
      },
    });
    db = makeMemDb();
    env = makeEnv(db);
    app = buildApp(env);
    await seedPasskeyUser(db, 'user-passkey', 'cred-user-passkey', { display_name: 'Alice' });
    await seedPasskeyUser(db, 'user-other', 'cred-user-other', { display_name: 'Bob', username: 'takenname' });
    const jwt = signJwt({ sub: 'user-passkey' }, env.JWT_SIGNING_KEY, 3600);
    authHeader = { Authorization: `Bearer ${jwt}` };
  });

  it('returns verify options scoped to the authed user passkeys', async () => {
    const res = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    expect(res.status).toBe(200);
    const body = await res.json() as { challengeId: string; allowCredentials: Array<{ id: string }> };
    expect(body.challengeId).toBeTruthy();
    expect(body.allowCredentials).toEqual([{ id: 'cred-user-passkey', type: 'public-key' }]);
    expect(generateAuthenticationOptionsMock).toHaveBeenCalledWith(expect.objectContaining({
      allowCredentials: [{ id: 'cred-user-passkey', type: 'public-key' }],
    }));
  });

  it('completes passkey login successfully and updates the counter', async () => {
    const beginRes = await app.request('/api/auth/passkey/login/begin', { method: 'POST', body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const loginRes = await app.request('/api/auth/passkey/login/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId, response: { id: 'cred-user-passkey' } }),
    });

    expect(loginRes.status).toBe(200);
    expect(await loginRes.json()).toEqual({ ok: true });
    const cred = await db.queryOne<MemPasskey>('SELECT * FROM passkey_credentials WHERE id = $1', ['cred-user-passkey']);
    expect(cred?.counter).toBe(4);
  });

  it('allows active existing users to add another passkey', async () => {
    const beginRes = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Override Name' }),
    });
    expect(beginRes.status).toBe(200);
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const completeRes = await app.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId, response: { id: 'new-cred' }, deviceName: 'iPhone' }),
    });

    expect(completeRes.status).toBe(200);
    expect(await completeRes.json()).toEqual({ ok: true, userId: 'user-passkey' });
    const rows = await db.query<MemPasskey>('SELECT * FROM passkey_credentials WHERE user_id = $1', ['user-passkey']);
    expect(rows.map((row) => row.id).sort()).toEqual(['cred-user-passkey', 'new-cred']);
  });

  it('uses residentKey preferred for registration options', async () => {
    const res = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Alice' }),
    });

    expect(res.status).toBe(200);
    expect(generateRegistrationOptionsMock).toHaveBeenCalledWith(expect.objectContaining({
      authenticatorSelection: expect.objectContaining({
        residentKey: 'preferred',
        userVerification: 'preferred',
      }),
    }));
    const call = generateRegistrationOptionsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    const selection = call.authenticatorSelection as Record<string, unknown>;
    expect(selection.requireResidentKey).toBeUndefined();
  });

  it('sets username and password after passkey verification, then allows password login', async () => {
    const beginRes = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Alice.Set',
        newPassword: 'Strong-Pass-123',
        challengeId,
        response: { id: 'cred-user-passkey' },
      }),
    });
    expect(setupRes.status).toBe(200);
    const setupBody = await setupRes.json() as { ok: boolean; user: { username: string; has_password: boolean } };
    expect(setupBody.ok).toBe(true);
    expect(setupBody.user.username).toBe('alice.set');
    expect(setupBody.user.has_password).toBe(true);

    const loginRes = await app.request('/api/auth/password/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice.set', password: 'Strong-Pass-123' }),
    });
    expect(loginRes.status).toBe(200);
  });

  it('rejects username collisions', async () => {
    const beginRes = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'takenname',
        newPassword: 'Strong-Pass-123',
        challengeId,
        response: { id: 'cred-user-passkey' },
      }),
    });

    expect(setupRes.status).toBe(409);
    expect(await setupRes.json()).toEqual({ error: 'username_taken' });
  });

  it('rejects invalid username format', async () => {
    const beginRes = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'bad name',
        newPassword: 'Strong-Pass-123',
        challengeId,
        response: { id: 'cred-user-passkey' },
      }),
    });

    expect(setupRes.status).toBe(400);
    expect(await setupRes.json()).toEqual({ error: 'invalid_username_format' });
  });

  it('rejects password setup after a password already exists', async () => {
    const user = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', ['user-passkey']);
    if (!user) throw new Error('missing user');
    user.password_hash = await hashPassword('existing-password');

    const beginRes = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice-new',
        newPassword: 'Strong-Pass-123',
        challengeId,
        response: { id: 'cred-user-passkey' },
      }),
    });

    expect(setupRes.status).toBe(400);
    expect(await setupRes.json()).toEqual({ error: 'password_already_set' });
  });

  it('maps username unique constraint races to username_taken', async () => {
    const beginRes = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };
    db.failNextUsernameUpdateWithUniqueViolation();

    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'race-user',
        newPassword: 'Strong-Pass-123',
        challengeId,
        response: { id: 'cred-user-passkey' },
      }),
    });

    expect(setupRes.status).toBe(409);
    expect(await setupRes.json()).toEqual({ error: 'username_taken' });
  });

  it('rejects using another account passkey during setup', async () => {
    const beginRes = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice-new',
        newPassword: 'Strong-Pass-123',
        challengeId,
        response: { id: 'cred-user-other' },
      }),
    });

    expect(setupRes.status).toBe(403);
    expect(await setupRes.json()).toEqual({ error: 'wrong_passkey' });
  });

  it('treats unknown setup credentials as wrong_passkey', async () => {
    const beginRes = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice-new',
        newPassword: 'Strong-Pass-123',
        challengeId,
        response: { id: 'missing-cred' },
      }),
    });

    expect(setupRes.status).toBe(403);
    expect(await setupRes.json()).toEqual({ error: 'wrong_passkey' });
  });

  it('rejects expired setup challenges', async () => {
    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice-new',
        newPassword: 'Strong-Pass-123',
        challengeId: 'missing-challenge',
        response: { id: 'cred-user-passkey' },
      }),
    });

    expect(setupRes.status).toBe(400);
    expect(await setupRes.json()).toEqual({ error: 'challenge_expired' });
  });

  it('rejects setup challenges issued for a different user', async () => {
    await db.execute(
      'INSERT INTO passkey_challenges (id, challenge, user_id, display_name, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      ['foreign-challenge', 'verify-challenge', 'user-other', '', Date.now() + 60_000, Date.now()],
    );

    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice-new',
        newPassword: 'Strong-Pass-123',
        challengeId: 'foreign-challenge',
        response: { id: 'cred-user-passkey' },
      }),
    });

    expect(setupRes.status).toBe(403);
    expect(await setupRes.json()).toEqual({ error: 'challenge_user_mismatch' });
  });

  it('does not leak debug details on password setup verification failure', async () => {
    verifyAuthenticationResponseMock.mockRejectedValueOnce(new Error('origin mismatch'));
    const beginRes = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice-new',
        newPassword: 'Strong-Pass-123',
        challengeId,
        response: { id: 'cred-user-passkey' },
      }),
    });

    expect(setupRes.status).toBe(400);
    expect(await setupRes.json()).toEqual({ error: 'verification_failed' });
  });

  it('rolls back password setup state when the final user update fails', async () => {
    const beginRes = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };
    db.failNextUsernameUpdateWithGenericError();

    const setupRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice-new',
        newPassword: 'Strong-Pass-123',
        challengeId,
        response: { id: 'cred-user-passkey' },
      }),
    });

    expect(setupRes.status).toBe(500);
    const user = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', ['user-passkey']);
    const cred = await db.queryOne<MemPasskey>('SELECT * FROM passkey_credentials WHERE id = $1', ['cred-user-passkey']);
    const challenge = await db.queryOne<{ challenge: string }>('SELECT challenge FROM passkey_challenges WHERE id = $1 AND expires_at > $2', [challengeId, Date.now()]);
    expect(user?.username).toBeNull();
    expect(user?.password_hash).toBeNull();
    expect(cred?.counter).toBe(3);
    expect(challenge?.challenge).toBe('verify-challenge');
  });

  it('does not leak debug details on login verification failure', async () => {
    verifyAuthenticationResponseMock.mockRejectedValueOnce(new Error('origin mismatch'));
    const beginRes = await app.request('/api/auth/passkey/login/begin', { method: 'POST', body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const loginRes = await app.request('/api/auth/passkey/login/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId, response: { id: 'cred-user-passkey' } }),
    });

    expect(loginRes.status).toBe(400);
    expect(await loginRes.json()).toEqual({ error: 'verification_failed' });
  });

  it('treats unknown login credentials as wrong_passkey', async () => {
    const beginRes = await app.request('/api/auth/passkey/login/begin', { method: 'POST', body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const loginRes = await app.request('/api/auth/passkey/login/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId, response: { id: 'missing-cred' } }),
    });

    expect(loginRes.status).toBe(403);
    expect(await loginRes.json()).toEqual({ error: 'wrong_passkey' });
  });

  it('rejects verify begin for pending users', async () => {
    const user = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', ['user-passkey']);
    if (!user) throw new Error('missing user');
    user.status = 'pending';

    const res = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'account_pending' });
  });

  it('rejects register begin for disabled existing users even if displayName is supplied', async () => {
    const user = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', ['user-passkey']);
    if (!user) throw new Error('missing user');
    user.status = 'disabled';

    const res = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Bypass Attempt' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'account_disabled' });
  });

  it('rejects register complete for pending existing users', async () => {
    const beginRes = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: authHeader,
      body: '{}',
    });
    expect(beginRes.status).toBe(200);
    const { challengeId } = await beginRes.json() as { challengeId: string };
    const user = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', ['user-passkey']);
    if (!user) throw new Error('missing user');
    user.status = 'pending';

    const completeRes = await app.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId, response: { id: 'new-cred' } }),
    });
    expect(completeRes.status).toBe(403);
    expect(await completeRes.json()).toEqual({ error: 'account_pending' });
  });

  it('rejects listing passkeys for disabled users', async () => {
    const user = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', ['user-passkey']);
    if (!user) throw new Error('missing user');
    user.status = 'disabled';

    const res = await app.request('/api/auth/passkey/credentials', { headers: authHeader });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'account_disabled' });
  });

  it('rejects deleting passkeys for pending users', async () => {
    const user = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', ['user-passkey']);
    if (!user) throw new Error('missing user');
    user.status = 'pending';

    const res = await app.request('/api/auth/passkey/credentials/cred-user-passkey', {
      method: 'DELETE',
      headers: authHeader,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'account_pending' });
  });

  it('does not leak debug details on registration verification failure', async () => {
    verifyRegistrationResponseMock.mockRejectedValueOnce(new Error('origin mismatch'));
    await db.execute(
      'INSERT INTO passkey_challenges (id, challenge, user_id, display_name, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      ['register-challenge', 'register-expected', null, 'Alice', Date.now() + 60_000, Date.now()],
    );

    const registerRes = await app.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: 'register-challenge', response: { id: 'new-cred' } }),
    });

    expect(registerRes.status).toBe(400);
    expect(await registerRes.json()).toEqual({ error: 'verification_failed' });
  });

  it('returns sanitized /me payload with username and has_password only', async () => {
    const passwordHash = await hashPassword('Strong-Pass-123');
    const user = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', ['user-passkey']);
    if (!user) throw new Error('missing user');
    user.username = 'alice';
    user.password_hash = passwordHash;

    const meRes = await app.request('/api/auth/user/me', { headers: authHeader });
    expect(meRes.status).toBe(200);
    const me = await meRes.json() as Record<string, unknown>;
    expect(me.username).toBe('alice');
    expect(me.has_password).toBe(true);
    expect('password_hash' in me).toBe(false);
  });

  it('issues native login callbacks with nonce plus backward-compatible key params', async () => {
    const beginRes = await app.request('/api/auth/passkey/login/begin', { method: 'POST', body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const loginRes = await app.request('/api/auth/passkey/login/complete?native=1&native_callback=' + encodeURIComponent('imcodes://auth'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId, response: { id: 'cred-user-passkey' } }),
    });

    expect(loginRes.status).toBe(200);
    const html = await loginRes.text();
    expect(html).toContain('imcodes://auth');
    expect(html).toContain('nonce=');
    expect(html).toContain('key=');
    expect(html).toContain('userId=');
    expect(html).toContain('keyId=');
  });

  it('issues native registration callbacks with nonce plus backward-compatible key params', async () => {
    const beginRes = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Mobile User' }),
    });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const registerRes = await app.request('/api/auth/passkey/register/complete?native_callback=' + encodeURIComponent('imcodes://auth'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId, response: { id: 'new-cred-register' } }),
    });

    expect(registerRes.status).toBe(200);
    const html = await registerRes.text();
    expect(html).toContain('imcodes://auth');
    expect(html).toContain('nonce=');
    expect(html).toContain('key=');
    expect(html).toContain('userId=');
    expect(html).toContain('keyId=');
  });

  it('issues password setup native callbacks with nonce and no key exposure', async () => {
    const beginRes = await app.request('/api/auth/passkey/verify/begin', { method: 'POST', headers: authHeader, body: '{}' });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const setupRes = await app.request('/api/auth/passkey/password/setup?native_callback=' + encodeURIComponent('imcodes://auth'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeader,
      },
      body: JSON.stringify({
        username: 'passkey-user',
        newPassword: 'Strong-Pass-456',
        challengeId,
        response: { id: 'cred-user-passkey' },
      }),
    });

    expect(setupRes.status).toBe(200);
    const html = await setupRes.text();
    expect(html).toContain('imcodes://auth');
    expect(html).toContain('nonce=');
    expect(html).not.toContain('key=');
  });

  it('token-exchange returns api credentials once and rejects replay or expiry', async () => {
    const now = Date.now();
    await db.execute(
      'INSERT INTO auth_nonces (nonce, api_key, user_id, key_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      ['nonce-live', 'deck_live_api_key', 'user-passkey', 'key-live', now + 60_000, now],
    );

    const successRes = await app.request('/api/auth/token-exchange', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Platform': 'android',
        'X-App-Version': '1.2.3',
        'X-Bundle-Version': '42',
      },
      body: JSON.stringify({ nonce: 'nonce-live' }),
    });
    expect(successRes.status).toBe(200);
    await expect(successRes.json()).resolves.toEqual({
      apiKey: 'deck_live_api_key',
      userId: 'user-passkey',
      keyId: 'key-live',
    });

    const replayRes = await app.request('/api/auth/token-exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: 'nonce-live' }),
    });
    expect(replayRes.status).toBe(400);
    expect(await replayRes.json()).toEqual({ error: 'invalid_or_expired_nonce' });

    await db.execute(
      'INSERT INTO auth_nonces (nonce, api_key, user_id, key_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      ['nonce-expired', 'deck_expired_api_key', 'user-passkey', 'key-expired', now - 1_000, now - 61_000],
    );
    const expiredRes = await app.request('/api/auth/token-exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: 'nonce-expired' }),
    });
    expect(expiredRes.status).toBe(400);
    expect(await expiredRes.json()).toEqual({ error: 'invalid_or_expired_nonce' });

    const missingRes = await app.request('/api/auth/token-exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(missingRes.status).toBe(400);
    expect(await missingRes.json()).toEqual({ error: 'invalid_body' });

    const audit = db.getAuditLog();
    const tokenExchangeEntry = audit.find((entry) => Array.isArray(entry) && entry[3] === 'auth.token_exchange') as unknown[] | undefined;
    expect(tokenExchangeEntry).toBeTruthy();
    expect(tokenExchangeEntry?.[6]).toBe('android');
    expect(tokenExchangeEntry?.[7]).toBe('1.2.3');
    expect(tokenExchangeEntry?.[8]).toBe('42');
    expect(tokenExchangeEntry?.[9]).toBe('success');
  });

  it.each([
    {
      label: 'legacy pure-hex userId',
      userId: '00112233445566778899aabbccddeeff',
      expectedBytes: () => Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
      credId: 'cred-route-hex',
    },
    {
      label: 'u_<24hex> prefixed userId',
      userId: 'u_a1b2c3d4e5f60718293a4b5c',
      expectedBytes: () => Buffer.from('u_a1b2c3d4e5f60718293a4b5c', 'utf8'),
      credId: 'cred-route-prefixed',
    },
    {
      label: 'UUID userId',
      userId: '550e8400-e29b-41d4-a716-446655440000',
      expectedBytes: () => Buffer.from('550e8400-e29b-41d4-a716-446655440000', 'utf8'),
      credId: 'cred-route-uuid',
    },
    {
      label: 'oversized >64-byte userId',
      userId: `u_${'a'.repeat(100)}`,
      expectedBytes: () => Buffer.from(encodeWebAuthnUserId(`u_${'a'.repeat(100)}`)),
      credId: 'cred-route-oversized',
    },
  ])('handles /register/begin options.user.id and /register/complete persistence for $label', async ({ userId, expectedBytes, credId }) => {
    const expected = expectedBytes();
    expect(Buffer.from(encodeWebAuthnUserId(userId))).toEqual(expected);
    expect(expected.length).toBeGreaterThanOrEqual(1);
    expect(expected.length).toBeLessThanOrEqual(64);

    await db.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [userId, Date.now()]);
    const userRow = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', [userId]);
    if (!userRow) throw new Error('missing seeded user');
    userRow.username = userId;
    userRow.display_name = 'Test User';
    const userJwt = signJwt({ sub: userId, role: 'member' }, env.JWT_SIGNING_KEY!);
    const userAuth = { Authorization: `Bearer ${userJwt}` };

    const meBeforeRes = await app.request('/api/auth/user/me', { headers: userAuth });
    expect(meBeforeRes.status).toBe(200);
    const meBefore = await meBeforeRes.json() as { has_password: boolean; has_passkey: boolean };
    expect(meBefore.has_password).toBe(false);
    expect(meBefore.has_passkey).toBe(false);

    const beginRes = await app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...userAuth },
      body: JSON.stringify({}),
    });
    expect(beginRes.status).toBe(200);
    const beginBody = await beginRes.json() as { challengeId: string; user?: { id?: string } };
    expect(typeof beginBody.user?.id).toBe('string');
    const decodedResponseUserId = Buffer.from(beginBody.user!.id!, 'base64url');
    expect(decodedResponseUserId.length).toBeGreaterThanOrEqual(1);
    expect(decodedResponseUserId.length).toBeLessThanOrEqual(64);
    expect(decodedResponseUserId).toEqual(expected);

    verifyRegistrationResponseMock.mockResolvedValueOnce({
      verified: true,
      registrationInfo: {
        credential: {
          id: credId,
          publicKey: Uint8Array.from(Buffer.from('new-public-key')),
          counter: 0,
        },
      },
    });
    const completeRes = await app.request('/api/auth/passkey/register/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...userAuth },
      body: JSON.stringify({ challengeId: beginBody.challengeId, response: { id: credId }, deviceName: 'TestDevice' }),
    });
    expect(completeRes.status).toBe(200);

    const stored = await db.queryOne<MemPasskey>('SELECT * FROM passkey_credentials WHERE id = $1', [credId]);
    expect(stored?.user_id).toBe(userId);

    const meAfterRes = await app.request('/api/auth/user/me', { headers: userAuth });
    expect(meAfterRes.status).toBe(200);
    const meAfter = await meAfterRes.json() as { has_password: boolean; has_passkey: boolean };
    expect(meAfter.has_password).toBe(false);
    expect(meAfter.has_passkey).toBe(true);
  });

  it('allows direct password setup for 0-passkey passwordless accounts while strictly blocking bypass when a passkey exists', async () => {
    const noCredId = 'u_112233445566778899aabbcc';
    await db.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [noCredId, Date.now()]);
    const noCredUser = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', [noCredId]);
    if (!noCredUser) throw new Error('missing seeded no-cred user');
    noCredUser.username = noCredId;
    noCredUser.display_name = 'NoCred User';
    const noCredJwt = signJwt({ sub: noCredId, role: 'member' }, env.JWT_SIGNING_KEY!);
    const noCredAuth = { Authorization: `Bearer ${noCredJwt}` };

    // 1. User WITH an existing passkey (`user-passkey`) MUST NOT bypass passkey verification
    const bypassRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeader },
      body: JSON.stringify({ username: 'bypass-attempt', newPassword: 'Strong-Pass-123' }),
    });
    expect(bypassRes.status).toBe(400);
    expect(await bypassRes.json()).toEqual({ error: 'passkey_verification_required' });

    // 2. Weak password / taken username / non-null empty password_hash rejected
    const weakRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...noCredAuth },
      body: JSON.stringify({ username: 'valid.user', newPassword: 'weak' }),
    });
    expect(weakRes.status).toBe(400);

    noCredUser.password_hash = '';
    const emptyStrPrecheckRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...noCredAuth },
      body: JSON.stringify({ username: 'valid.user', newPassword: 'Strong-Pass-123' }),
    });
    expect(emptyStrPrecheckRes.status).toBe(400);
    expect(await emptyStrPrecheckRes.json()).toEqual({ error: 'password_already_set' });
    noCredUser.password_hash = null;

    // 3. Companion credentials and non-active users are rejected by resolveAuthedUser(c, { fresh: true })
    const companionJwt = signJwt({
      sub: noCredId,
      parentSub: 'parent-user',
      type: COMPANION_ACCOUNT_SESSION_JWT_TYPE,
      source: 'plugin',
    }, env.JWT_SIGNING_KEY!);
    const companionRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${companionJwt}` },
      body: JSON.stringify({ username: 'valid.user', newPassword: 'Strong-Pass-123' }),
    });
    expect([401, 403]).toContain(companionRes.status);

    noCredUser.status = 'disabled';
    const disabledRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...noCredAuth },
      body: JSON.stringify({ username: 'valid.user', newPassword: 'Strong-Pass-123' }),
    });
    expect(disabledRes.status).toBe(403);
    noCredUser.status = 'active';

    // 4. Direct password setup succeeds for 0-passkey passwordless account and writes audit entry
    const directRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...noCredAuth },
      body: JSON.stringify({ username: 'Direct.User', newPassword: 'Strong-Pass-123' }),
    });
    expect(directRes.status).toBe(200);
    const directBody = await directRes.json() as { ok: boolean; user: { username: string; has_password: boolean; has_passkey: boolean } };
    expect(directBody.ok).toBe(true);
    expect(directBody.user).toMatchObject({
      username: 'direct.user',
      has_password: true,
      has_passkey: false,
    });
    const directAudit = db.getAuditLog().find(
      (entry) => Array.isArray(entry) && entry[3] === 'auth.password_setup_direct',
    );
    expect(directAudit).toBeTruthy();

    // 5. Re-running returns 400 password_already_set
    const repeatRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...noCredAuth },
      body: JSON.stringify({ username: 'direct.user', newPassword: 'Strong-Pass-456' }),
    });
    expect(repeatRes.status).toBe(400);
    expect(await repeatRes.json()).toEqual({ error: 'password_already_set' });
  });

  it('rejects direct setup inside DB.transaction FOR UPDATE when a passkey or password_hash is added concurrently mid-flight', async () => {
    const raceUserId = 'u_race_toctou_0001';
    await db.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [raceUserId, Date.now()]);
    const raceUser = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', [raceUserId]);
    if (!raceUser) throw new Error('missing race user');
    raceUser.username = 'race.initial';
    raceUser.display_name = 'Race User';
    const raceJwt = signJwt({ sub: raceUserId, role: 'member' }, env.JWT_SIGNING_KEY!);
    const raceAuth = { Authorization: `Bearer ${raceJwt}` };

    // Case A: passkey bound after pre-check and before transaction re-check
    db.setBeforeNextTransaction(async (rawDb) => {
      await rawDb.execute(
        'INSERT INTO passkey_credentials (id, user_id, public_key, counter, device_name, transports, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        ['cred-race-1', raceUserId, 'pk', 0, 'Phone', null, Date.now()],
      );
    });
    const passkeyRaceRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...raceAuth },
      body: JSON.stringify({ username: 'race.hijacked', newPassword: 'Strong-Pass-123' }),
    });
    expect(passkeyRaceRes.status).toBe(400);
    expect(await passkeyRaceRes.json()).toEqual({ error: 'passkey_verification_required' });
    expect(db.getLastTransactionSqls().some((sql) => sql.includes('select password_hash from users where id = $1 for update'))).toBe(true);
    expect(db.getLastTransactionSqls().some((sql) => sql.includes('from passkey_credentials where user_id = $1'))).toBe(true);
    const afterPasskeyRace = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', [raceUserId]);
    expect(afterPasskeyRace?.username).toBe('race.initial');
    expect(afterPasskeyRace?.password_hash).toBeNull();
    expect(db.getAuditLog().some((e) => Array.isArray(e) && e[1] === raceUserId && e[3] === 'auth.password_setup_direct')).toBe(false);

    // Clean passkey for Case B & C
    const noCredUserId = 'u_race_toctou_0002';
    await db.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [noCredUserId, Date.now()]);
    const noCredUser = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', [noCredUserId]);
    if (!noCredUser) throw new Error('missing noCredUser');
    noCredUser.username = 'race.pw.initial';
    const pwJwt = signJwt({ sub: noCredUserId, role: 'member' }, env.JWT_SIGNING_KEY!);
    const pwAuth = { Authorization: `Bearer ${pwJwt}` };

    // Case B: non-null password_hash set after pre-check and before FOR UPDATE read
    db.setBeforeNextTransaction(async () => {
      noCredUser.password_hash = 'existing-concurrent-hash';
      noCredUser.username = 'race.pw.winner';
    });
    const pwRaceRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...pwAuth },
      body: JSON.stringify({ username: 'race.pw.loser', newPassword: 'Strong-Pass-123' }),
    });
    expect(pwRaceRes.status).toBe(400);
    expect(await pwRaceRes.json()).toEqual({ error: 'password_already_set' });
    expect(db.getLastTransactionSqls().some((sql) => sql.includes('select password_hash from users where id = $1 for update'))).toBe(true);
    expect(noCredUser.username).toBe('race.pw.winner');
    expect(noCredUser.password_hash).toBe('existing-concurrent-hash');
    expect(db.getAuditLog().some((e) => Array.isArray(e) && e[1] === noCredUserId && e[3] === 'auth.password_setup_direct')).toBe(false);

    // Case C: non-null empty string password_hash set concurrently inside FOR UPDATE must also reject (strict !== null)
    const emptyUserId = 'u_race_toctou_0003';
    await db.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [emptyUserId, Date.now()]);
    const emptyUser = await db.queryOne<MemUser>('SELECT * FROM users WHERE id = $1', [emptyUserId]);
    if (!emptyUser) throw new Error('missing emptyUser');
    emptyUser.username = 'race.empty.initial';
    const emptyJwt = signJwt({ sub: emptyUserId, role: 'member' }, env.JWT_SIGNING_KEY!);
    db.setBeforeNextTransaction(async () => {
      emptyUser.password_hash = '';
    });
    const emptyRaceRes = await app.request('/api/auth/passkey/password/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emptyJwt}` },
      body: JSON.stringify({ username: 'race.empty.loser', newPassword: 'Strong-Pass-123' }),
    });
    expect(emptyRaceRes.status).toBe(400);
    expect(await emptyRaceRes.json()).toEqual({ error: 'password_already_set' });
    expect(emptyUser.username).toBe('race.empty.initial');
    expect(emptyUser.password_hash).toBe('');
  });
});
