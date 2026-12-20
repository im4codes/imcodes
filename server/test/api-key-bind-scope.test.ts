/**
 * Tests for:
 * - Migration 144 schema contract (`scope` & `encrypted_key`)
 * - bind_only vs full API key creation, listing, and on-demand credential decryption
 * - Fail-closed route isolation for bind_only keys (allowlist for imcodes bind + controlled node setup; 403 elsewhere)
 * - Mandatory, un-mutable device bind security push notifications (bind/direct, bind/rebind, bind/confirm, enroll/v2/*)
 */
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { randomHex, sha256Hex, signJwt } from '../src/security/crypto.js';
import {
  BIND_ONLY_KEY_SCOPE_REFUSAL,
  COMPANION_CREDENTIAL_REFUSAL,
  CREDENTIAL_KIND_REFUSAL,
} from '../src/security/authorization.js';
import { nextSessionValidAfter } from '../src/security/user-status.js';
import { COOKIE_SESSION, COOKIE_CSRF, HEADER_CSRF } from '../../shared/cookie-names.js';
import {
  EPHEMERAL_BIND_TOKEN_ROUTE,
  EPHEMERAL_BIND_TOKEN_TTL_SECONDS,
} from '../../shared/api-key-bind.js';
import { EPHEMERAL_BIND_JWT_TYPE } from '../../shared/auth-token-types.js';
import { DAEMON_TOKEN_ROUTE_NOT_ALLOWED as DAEMON_CREDENTIAL_REFUSAL } from '../../shared/daemon-token-routes.js';
import {
  decryptBindOnlyApiKey,
  encryptBindOnlyApiKey,
  resolveApiKeyBindEncryptionSecret,
} from '../src/security/api-key-bind-secret.js';
import { buildApnsPayload, dispatchPush, resetFcmAuthCacheForTesting, sendFcm, sendJpush } from '../src/routes/push.js';
import { notifyDeviceBind, scheduleDeviceBindNotification } from '../src/services/device-bind-notification.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';
import {
  PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_PLATFORM_ANDROID_FCM,
  PUSH_PLATFORM_ANDROID_JPUSH,
  PUSH_PLATFORM_IOS,
} from '../../shared/push-notifications.js';
import { activeUserAnswer, isUserAccessQuery } from './helpers/user-status.js';

interface KeyRecord {
  id: string;
  user_id: string;
  key_hash: string;
  label: string | null;
  created_at: number;
  revoked_at: number | null;
  grace_expires_at: number | null;
  scope: string;
  encrypted_key: string | null;
}

interface ServerRecord {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  status: string;
  node_role: string;
  last_heartbeat_at: number | null;
  created_at: number;
  bound_with_key_id: string | null;
  revoked_at: number | null;
  node_id?: string | null;
  display_name?: string | null;
  os?: string | null;
  arch?: string | null;
  abi_profile?: unknown;
  host_server_id?: string | null;
  team_id?: string | null;
}

interface EnrollmentRow {
  id: string;
  owner_user_id: string;
  code_hash: string;
  expires_at: string | null;
  reusable: boolean;
  revoked_at: string | null;
  used_at: string | null;
  redeemed_server_id: string | null;
  host_server_id: string | null;
  target_team_id: string | null;
  install_id: string | null;
  node_token_hash: string | null;
  os: string;
  arch: string;
  abi_profile: string;
  abi_variants: unknown;
  artifact_sha256: string;
  delivery: string;
}

interface PendingBindRecord {
  code: string;
  user_id: string;
  server_name: string;
  expires_at: number;
  created_at: number;
}

function makeTestDb() {
  const users = new Map<string, {
    id: string;
    username: string;
    display_name: string | null;
    status: string;
    role: string;
    password_must_change: boolean;
    sessions_valid_after: number;
    push_notification_types: string[] | null;
    push_enabled_server_ids: string[] | null;
    badge_count: number;
    created_at: number;
  }>();
  const apiKeys = new Map<string, KeyRecord>();
  const servers = new Map<string, ServerRecord>();
  const pendingBinds = new Map<string, PendingBindRecord>();
  const enrollments = new Map<string, EnrollmentRow>();
  const enrollmentInstalls: Array<{
    enrollment_id: string;
    install_id: string;
    node_token_hash: string;
    redeemed_server_id: string;
    created_at: number;
  }> = [];
  const pushTokens: Array<{ user_id: string; token: string; platform: string; notification_types: string[] | null; created_at: number }> = [];

  const normalize = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();

  const db: Database = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = normalize(sql);
      if (isUserAccessQuery(sql)) {
        const u = users.get(params[0] as string);
        if (u) {
          return {
            status: u.status,
            sessions_valid_after: u.sessions_valid_after,
            password_must_change: u.password_must_change,
          } as T;
        }
        // Only fall back to activeUserAnswer for fixture userIds not registered in users map
      }
      if (s.includes('from servers where id = $1') && !s.includes('user_id = $2')) {
        const sv = servers.get(params[0] as string);
        if (!sv) return null;
        return {
          ...sv,
          owner_status: users.get(sv.user_id)?.status ?? 'active',
        } as unknown as T;
      }
      {
        const activeUser = activeUserAnswer(sql);
        if (activeUser) return activeUser as T;
      }

      if (s.includes('pg_advisory_xact_lock')) {
        return { locked: true } as T;
      }

      if (s.includes('select owner_user_id, target_team_id from controlled_node_enrollments_v2')) {
        for (const e of enrollments.values()) {
          if (e.code_hash === params[0]) {
            return { owner_user_id: e.owner_user_id, target_team_id: e.target_team_id } as T;
          }
        }
        return null;
      }

      if (s.startsWith('insert into controlled_node_enrollments_v2')) {
        const [
          ticketHash, codeHash, ownerUserId, os, arch, artifactSha256,
          encryptedCode, delivery, maxConsumes, ticketExpiresAt, createdAt,
          hostServerId, installCodeHash, abiProfile, abiVariantsRaw, targetTeamId,
        ] = params as [
          string, string, string, string, string, string,
          string, string, number | null, number | null, number,
          string | null, string | null, string, string, string | null,
        ];
        void ticketHash;
        void maxConsumes;
        void ticketExpiresAt;
        void createdAt;
        void installCodeHash;
        const id = `enr_${enrollments.size + 1}`;
        enrollments.set(id, {
          id,
          owner_user_id: ownerUserId,
          code_hash: codeHash,
          expires_at: null,
          reusable: true,
          revoked_at: null,
          used_at: null,
          redeemed_server_id: null,
          host_server_id: hostServerId,
          target_team_id: targetTeamId,
          install_id: null,
          node_token_hash: null,
          os,
          arch,
          abi_profile: abiProfile,
          abi_variants: JSON.parse(abiVariantsRaw),
          artifact_sha256: artifactSha256,
          delivery,
        });
        return {
          id,
          ticket_hash: ticketHash,
          issued_encrypted_ticket: null,
          encrypted_code: encryptedCode,
        } as T;
      }

      if (s.includes('from controlled_node_enrollments_v2') && s.includes('where code_hash = $1')) {
        for (const e of enrollments.values()) {
          if (e.code_hash === params[0]) return e as unknown as T;
        }
        return null;
      }

      if (s.includes('from controlled_node_enrollment_installs as install')) {
        const enrollmentId = params[0] as string;
        const installId = params[1] as string;
        const inst = enrollmentInstalls.find((i) => i.enrollment_id === enrollmentId && i.install_id === installId);
        if (!inst) return null;
        const sv = servers.get(inst.redeemed_server_id);
        if (!sv) return null;
        return {
          node_token_hash: inst.node_token_hash,
          redeemed_server_id: inst.redeemed_server_id,
          node_id: sv.node_id ?? null,
          ref_name: null,
          display_name: sv.display_name ?? sv.name,
          abi_profile: sv.abi_profile ?? 'edge',
          server_revoked_at: sv.revoked_at,
          server_token_hash: sv.token_hash,
        } as T;
      }

      if (s.includes('select 1 as present from controlled_node_enrollment_installs')) {
        const hit = enrollmentInstalls.some((i) => i.enrollment_id === params[0] && i.node_token_hash === params[1]);
        return (hit ? { present: 1 } : null) as T | null;
      }

      if (s.includes('from servers') && s.includes('where token_hash = $1')) {
        for (const sv of servers.values()) {
          if (sv.token_hash === params[0]) return sv as unknown as T;
        }
        return null;
      }

      if (s.includes('insert into servers') && s.includes('returning node_id')) {
        const [
          id, user_id, name, token_hash, created_at,
          ref_name, display_name, os, arch, host_server_id, bound_with_key_id, team_id, node_id,
        ] = params as [string, string, string, string, number, string | null, string, string | null, string | null, string | null, string | null, string | null, string];
        void ref_name;
        servers.set(id, {
          id,
          user_id,
          name,
          token_hash,
          status: 'offline',
          node_role: 'controlled',
          last_heartbeat_at: null,
          created_at,
          bound_with_key_id: bound_with_key_id ?? null,
          revoked_at: null,
          node_id,
          display_name,
          os,
          arch,
          abi_profile: 'edge',
          host_server_id,
          team_id,
        });
        return { node_id } as T;
      }

      if (s.includes('from users where id = $1')) {
        const u = users.get(params[0] as string);
        if (!u) return null;
        return {
          ...u,
          id: u.id,
          username: u.username,
          display_name: u.display_name,
          status: u.status,
          role: u.role,
          password_must_change: u.password_must_change,
          sessions_valid_after: u.sessions_valid_after,
          push_enabled_server_ids: u.push_enabled_server_ids,
          push_notification_types: u.push_notification_types,
        } as T;
      }

      if (s.includes('from api_keys') && s.includes('where key_hash = $1')) {
        const hash = params[0] as string;
        const now = Number(params[1] ?? Date.now());
        for (const k of apiKeys.values()) {
          if (
            k.key_hash === hash
            && k.revoked_at === null
            && (k.grace_expires_at === null || k.grace_expires_at > now)
          ) {
            const u = users.get(k.user_id);
            return {
              id: k.id,
              user_id: k.user_id,
              scope: k.scope,
              user_status: u?.status ?? 'active',
              password_must_change: u?.password_must_change ?? false,
              sessions_valid_after: u?.sessions_valid_after ?? 0,
            } as T;
          }
        }
        return null;
      }

      if (s.includes('select id, scope, encrypted_key, revoked_at, grace_expires_at from api_keys where id = $1 and user_id = $2')) {
        const k = apiKeys.get(params[0] as string);
        if (!k || k.user_id !== params[1]) return null;
        return {
          id: k.id,
          scope: k.scope,
          encrypted_key: k.encrypted_key,
          revoked_at: k.revoked_at,
          grace_expires_at: k.grace_expires_at,
        } as T;
      }

      if (s.includes('select label from api_keys where id = $1 and user_id = $2')) {
        const k = apiKeys.get(params[0] as string);
        if (!k || k.user_id !== params[1]) return null;
        return { label: k.label } as T;
      }

      if (s.includes('delete from pending_binds where code = $1')) {
        const code = params[0] as string;
        const now = Number(params[1] ?? Date.now());
        const pb = pendingBinds.get(code);
        if (!pb || pb.expires_at <= now) return null;
        pendingBinds.delete(code);
        return { code: pb.code, user_id: pb.user_id, server_name: pb.server_name } as T;
      }

      if (s.includes('from servers where id = $1')) {
        const sv = servers.get(params[0] as string);
        return (sv ?? null) as T | null;
      }

      if (s.includes('from servers') && s.includes('id = $1') && s.includes('user_id = $2')) {
        const sv = servers.get(params[0] as string);
        if (!sv || sv.user_id !== params[1] || sv.revoked_at !== null) return null;
        return sv as unknown as T;
      }

      if (s.includes('from push_tokens where user_id = $1')) {
        const rows = pushTokens.filter((t) => t.user_id === params[0]);
        return (rows[0] ?? null) as T | null;
      }

      return null;
    },

    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = normalize(sql);
      if (s.includes('from api_keys where user_id = $1')) {
        return [...apiKeys.values()]
          .filter((k) => k.user_id === params[0])
          .sort((a, b) => b.created_at - a.created_at)
          .map((k) => ({
            id: k.id,
            label: k.label,
            created_at: k.created_at,
            revoked_at: k.revoked_at,
            grace_expires_at: k.grace_expires_at,
            scope: k.scope,
            has_encrypted_key: k.encrypted_key !== null,
          })) as T[];
      }

      if (s.includes('from users usr left join push_tokens t')) {
        const userId = params[0] as string;
        const u = users.get(userId);
        if (!u || u.status !== 'active') return [];
        const userTokens = pushTokens.filter((t) => t.user_id === userId);
        if (userTokens.length === 0) {
          return [{
            user_status: u.status,
            push_enabled_server_ids: u.push_enabled_server_ids,
            push_notification_types: u.push_notification_types,
            has_live_activity_tokens: false,
            token: null,
            platform: null,
            notification_types: null,
          }] as T[];
        }
        return userTokens.map((t) => ({
          user_status: u.status,
          push_enabled_server_ids: u.push_enabled_server_ids,
          push_notification_types: u.push_notification_types,
          has_live_activity_tokens: false,
          token: t.token,
          platform: t.platform,
          notification_types: t.notification_types,
        })) as T[];
      }

      if (s.includes('update users set badge_count = badge_count + 1')) {
        const u = users.get(params[0] as string);
        if (!u) return [];
        u.badge_count += 1;
        return [{ badge_count: u.badge_count }] as T[];
      }

      if (s.includes('from servers')) {
        const userId = params[0] as string;
        let rows = [...servers.values()].filter((sv) => sv.user_id === userId && sv.revoked_at === null);
        if (s.includes("node_role = 'controlled'") || s.includes('node_role = $')) {
          rows = rows.filter((sv) => sv.node_role === 'controlled');
        }
        return rows as unknown as T[];
      }

      return [];
    },

    execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      const s = normalize(sql);
      if (s.startsWith('insert into users')) {
        const id = params[0] as string;
        users.set(id, {
          id,
          username: (params[1] as string) ?? `user_${id.slice(0, 6)}`,
          display_name: null,
          status: 'active',
          role: 'owner',
          password_must_change: false,
          sessions_valid_after: 0,
          push_notification_types: null,
          push_enabled_server_ids: null,
          badge_count: 0,
          created_at: Date.now(),
        });
        return { changes: 1 };
      }
      if (s.startsWith('insert into api_keys')) {
        const [id, user_id, key_hash, label, created_at, scope, encrypted_key] = params as [
          string, string, string, string | null, number, string | undefined, string | null | undefined,
        ];
        apiKeys.set(id, {
          id,
          user_id,
          key_hash,
          label: label ?? null,
          created_at,
          revoked_at: null,
          grace_expires_at: null,
          scope: scope ?? 'full',
          encrypted_key: encrypted_key ?? null,
        });
        return { changes: 1 };
      }
      if (s.startsWith('insert into pending_binds')) {
        const [code, user_id, server_name, expires_at, created_at] = params as [string, string, string, number, number];
        pendingBinds.set(code, { code, user_id, server_name, expires_at, created_at });
        return { changes: 1 };
      }
      if (s.startsWith('insert into controlled_node_enrollment_installs')) {
        const [enrollment_id, install_id, node_token_hash, redeemed_server_id, created_at] = params as [
          string, string, string, string, number,
        ];
        enrollmentInstalls.push({ enrollment_id, install_id, node_token_hash, redeemed_server_id, created_at });
        return { changes: 1 };
      }
      if (s.startsWith('update controlled_node_enrollments_v2')) {
        const id = params[0] as string;
        const e = enrollments.get(id);
        if (!e || e.used_at !== null || e.revoked_at !== null) return { changes: 0 };
        e.used_at = String(params[1]);
        e.install_id = params[2] as string;
        e.node_token_hash = params[3] as string;
        e.redeemed_server_id = params[4] as string;
        return { changes: 1 };
      }
      if (s.startsWith('update servers set abi_profile = $2')) {
        const sv = servers.get(params[0] as string);
        if (sv) sv.abi_profile = params[1];
        return { changes: sv ? 1 : 0 };
      }
      if (s.startsWith('update servers set bound_with_key_id = $2')) {
        const sv = servers.get(params[0] as string);
        if (sv) sv.bound_with_key_id = params[1] as string | null;
        return { changes: sv ? 1 : 0 };
      }
      if (s.startsWith('insert into servers')) {
        const [id, user_id, name, token_hash, status, created_at, bound_with_key_id, node_role] = params as [
          string, string, string, string, string, number, string | null | undefined, string | undefined,
        ];
        servers.set(id, {
          id,
          user_id,
          name,
          token_hash,
          status: status ?? 'offline',
          node_role: node_role ?? 'full',
          last_heartbeat_at: null,
          created_at,
          bound_with_key_id: bound_with_key_id ?? null,
          revoked_at: null,
        });
        return { changes: 1 };
      }
      if (s.includes('update servers set token_hash')) {
        const [tokenHash, name, boundWithKeyId, id, userId] = params as [string, string, string | null, string, string];
        const sv = servers.get(id);
        if (!sv || sv.user_id !== userId) return { changes: 0 };
        sv.token_hash = tokenHash;
        sv.name = name;
        sv.bound_with_key_id = boundWithKeyId ?? null;
        return { changes: 1 };
      }
      if (s.startsWith('update users set push_notification_types')) {
        const types = params[0] as string[];
        const userId = params[1] as string;
        const u = users.get(userId);
        if (u) u.push_notification_types = types;
        return { changes: u ? 1 : 0 };
      }
      if (s.startsWith('update users set push_enabled_server_ids')) {
        const serverIds = params[0] as string[] | null;
        const userId = params[1] as string;
        const u = users.get(userId);
        if (u) u.push_enabled_server_ids = serverIds;
        return { changes: u ? 1 : 0 };
      }
      if (s.startsWith('update push_tokens set notification_types')) {
        const types = params[0] as string[];
        const userId = params[1] as string;
        for (const t of pushTokens) {
          if (t.user_id === userId) t.notification_types = types;
        }
        return { changes: pushTokens.length };
      }
      return { changes: 1 };
    },
    exec: async () => {},
    close: async () => {},
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };

  return { db, users, apiKeys, servers, pendingBinds, enrollments, pushTokens };
}

function makeEnv(db: Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: '',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'development',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
    ...overrides,
  };
}

function authJwtForUser(userId: string, env: Env): string {
  return signJwt(
    {
      sub: userId,
      role: 'owner',
      type: 'web',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    env.JWT_SIGNING_KEY,
  );
}

describe('144 migration, bind_only API key isolation, credential retrieval, and mandatory bind push', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defines idempotent migration 144 adding scope and encrypted_key', () => {
    const sql = readFileSync(
      fileURLToPath(new URL('../src/db/migrations/144_api_keys_bind_scope.sql', import.meta.url)),
      'utf8',
    );
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'full'/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS encrypted_key TEXT/i);
  });

  it('encrypts/decrypts bind_only keys with BOT_ENCRYPTION_KEY or derived JWT_SIGNING_KEY fallback + userId/keyId AAD', () => {
    const raw = `deck_${randomHex(32)}`;
    const withBot = makeEnv(makeTestDb().db);
    const cipher1 = encryptBindOnlyApiKey(raw, 'u-1', 'k-1', withBot);
    expect(cipher1).toBeTruthy();
    expect(cipher1).not.toContain(raw);
    expect(decryptBindOnlyApiKey(cipher1!, 'u-1', 'k-1', withBot)).toBe(raw);
    // Cross-user / cross-key AAD mismatch fails closed
    expect(decryptBindOnlyApiKey(cipher1!, 'u-2', 'k-1', withBot)).toBeNull();
    expect(decryptBindOnlyApiKey(cipher1!, 'u-1', 'k-2', withBot)).toBeNull();

    // Self-hosted fallback without BOT_ENCRYPTION_KEY derives secret from JWT_SIGNING_KEY
    const noBotEnv = makeEnv(makeTestDb().db, { BOT_ENCRYPTION_KEY: '' });
    expect(resolveApiKeyBindEncryptionSecret(noBotEnv)).toBeTruthy();
    const cipher2 = encryptBindOnlyApiKey(raw, 'u-1', 'k-1', noBotEnv);
    expect(cipher2).toBeTruthy();
    expect(decryptBindOnlyApiKey(cipher2!, 'u-1', 'k-1', noBotEnv)).toBe(raw);
  });

  it('creates, lists, and safely retrieves bind-only credentials without leaking plaintext on GET /keys', async () => {
    const { db, users, apiKeys } = makeTestDb();
    const env = makeEnv(db, { BOT_ENCRYPTION_KEY: '' }); // exercise self-hosted JWT_SIGNING_KEY fallback
    const app = buildApp(env);

    users.set('u-1', {
      id: 'u-1',
      username: 'alice',
      display_name: 'Alice',
      status: 'active',
      role: 'owner',
      password_must_change: false,
      sessions_valid_after: 0,
      push_notification_types: null,
      push_enabled_server_ids: null,
      badge_count: 0,
      created_at: Date.now(),
    });
    users.set('u-2', {
      id: 'u-2',
      username: 'bob',
      display_name: 'Bob',
      status: 'active',
      role: 'owner',
      password_must_change: false,
      sessions_valid_after: 0,
      push_notification_types: null,
      push_enabled_server_ids: null,
      badge_count: 0,
      created_at: Date.now(),
    });

    const jwt1 = authJwtForUser('u-1', env);
    const jwt2 = authJwtForUser('u-2', env);

    // Invalid scope rejected with 400
    const badScope = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'bad', scope: 'superadmin' }),
    });
    expect(badScope.status).toBe(400);

    // Default omitted scope remains 'full' (mobile login / Watch pairing compatibility)
    const fullRes = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'mobile-login' }),
    });
    expect(fullRes.status).toBe(201);
    const fullJson = await fullRes.json() as { id: string; apiKey: string; scope: string; canCopyBindCommand: boolean };
    expect(fullJson.scope).toBe('full');
    expect(fullJson.canCopyBindCommand).toBe(false);

    // Explicit bind_only scope encrypts key and flags canCopyBindCommand: true
    const bindRes = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'prod-box', scope: 'bind_only' }),
    });
    expect(bindRes.status).toBe(201);
    const bindJson = await bindRes.json() as { id: string; apiKey: string; scope: string; canCopyBindCommand: boolean };
    expect(bindJson.scope).toBe('bind_only');
    expect(bindJson.canCopyBindCommand).toBe(true);
    const storedBindRow = apiKeys.get(bindJson.id)!;
    expect(storedBindRow.encrypted_key).toBeTruthy();
    expect(storedBindRow.encrypted_key).not.toContain(bindJson.apiKey);

    // GET /keys lists scope & capability and NEVER leaks plaintext apiKey
    const listRes = await app.request('/api/auth/user/me/keys', {
      headers: { Authorization: `Bearer ${jwt1}` },
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(bindJson.apiKey);
    expect(listText).not.toContain(fullJson.apiKey);
    const listData = JSON.parse(listText) as { keys: Array<{ id: string; scope: string; canCopyBindCommand: boolean }> };
    const listedBind = listData.keys.find((k) => k.id === bindJson.id)!;
    const listedFull = listData.keys.find((k) => k.id === fullJson.id)!;
    expect(listedBind.scope).toBe('bind_only');
    expect(listedBind.canCopyBindCommand).toBe(true);
    expect(listedFull.scope).toBe('full');
    expect(listedFull.canCopyBindCommand).toBe(false);

    // Owner retrieves decrypted bind credential on demand with Cache-Control: no-store
    const credRes = await app.request(`/api/auth/user/me/keys/${bindJson.id}/bind-credential`, {
      headers: { Authorization: `Bearer ${jwt1}` },
    });
    expect(credRes.status).toBe(200);
    expect(credRes.headers.get('cache-control')).toContain('no-store');
    expect(await credRes.json()).toEqual({
      id: bindJson.id,
      apiKey: bindJson.apiKey,
      bindUrl: `https://app.im.codes/bind/${bindJson.apiKey}`,
    });

    // Full key cannot retrieve bind credential (403)
    const fullCredRes = await app.request(`/api/auth/user/me/keys/${fullJson.id}/bind-credential`, {
      headers: { Authorization: `Bearer ${jwt1}` },
    });
    expect(fullCredRes.status).toBe(403);

    // Cross-user cannot retrieve bind credential (404)
    const crossCredRes = await app.request(`/api/auth/user/me/keys/${bindJson.id}/bind-credential`, {
      headers: { Authorization: `Bearer ${jwt2}` },
    });
    expect(crossCredRes.status).toBe(404);

    // bind_only key itself cannot call bind-credential (403)
    const selfBindCredRes = await app.request(`/api/auth/user/me/keys/${bindJson.id}/bind-credential`, {
      headers: { Authorization: `Bearer ${bindJson.apiKey}` },
    });
    expect(selfBindCredRes.status).toBe(403);

    // Revoked or grace-expired bind_only key cannot retrieve bind credential (403)
    storedBindRow.revoked_at = Date.now() - 1000;
    const revokedCredRes = await app.request(`/api/auth/user/me/keys/${bindJson.id}/bind-credential`, {
      headers: { Authorization: `Bearer ${jwt1}` },
    });
    expect(revokedCredRes.status).toBe(403);
  });

  it('excludes bind_only keys whose grace_expires_at has elapsed from canCopyBindCommand while keeping active-grace keys copyable', async () => {
    const { db, users, apiKeys } = makeTestDb();
    const env = makeEnv(db);
    const app = buildApp(env);

    users.set('u-1', {
      id: 'u-1',
      username: 'alice',
      display_name: 'Alice',
      status: 'active',
      role: 'owner',
      password_must_change: false,
      sessions_valid_after: 0,
      push_notification_types: null,
      push_enabled_server_ids: null,
      badge_count: 0,
      created_at: Date.now(),
    });
    const jwt1 = authJwtForUser('u-1', env);

    const expiredRes = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'grace-expired-bind', scope: 'bind_only' }),
    });
    const activeGraceRes = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'grace-active-bind', scope: 'bind_only' }),
    });
    const expiredJson = await expiredRes.json() as { id: string; apiKey: string };
    const activeGraceJson = await activeGraceRes.json() as { id: string; apiKey: string };

    // Both keys stay unrevoked (revoked_at === null) with encrypted_key present, differing only in grace_expires_at
    apiKeys.get(expiredJson.id)!.grace_expires_at = Date.now() - 5_000;
    apiKeys.get(activeGraceJson.id)!.grace_expires_at = Date.now() + 60_000;

    const listRes = await app.request('/api/auth/user/me/keys', {
      headers: { Authorization: `Bearer ${jwt1}` },
    });
    expect(listRes.status).toBe(200);
    const listData = await listRes.json() as {
      keys: Array<{ id: string; label: string | null; revokedAt: number | null; graceExpiresAt: number | null; canCopyBindCommand: boolean }>;
    };
    const listedExpired = listData.keys.find((k) => k.id === expiredJson.id)!;
    const listedActive = listData.keys.find((k) => k.id === activeGraceJson.id)!;
    expect(listedExpired).toBeDefined();
    expect(listedExpired.revokedAt).toBeNull();
    expect(listedExpired.canCopyBindCommand).toBe(false);
    expect(listedActive.revokedAt).toBeNull();
    expect(listedActive.canCopyBindCommand).toBe(true);

    const expiredCredRes = await app.request(`/api/auth/user/me/keys/${expiredJson.id}/bind-credential`, {
      headers: { Authorization: `Bearer ${jwt1}` },
    });
    expect(expiredCredRes.status).toBe(403);
    const activeCredRes = await app.request(`/api/auth/user/me/keys/${activeGraceJson.id}/bind-credential`, {
      headers: { Authorization: `Bearer ${jwt1}` },
    });
    expect(activeCredRes.status).toBe(200);
    expect((await activeCredRes.json() as { apiKey: string }).apiKey).toBe(activeGraceJson.apiKey);
  });

  it('allows full imcodes bind + controlled node setup loop for bind_only keys and denies all other APIs with 403', async () => {
    const { db, users } = makeTestDb();
    const env = makeEnv(db);
    const app = buildApp(env);

    users.set('u-1', {
      id: 'u-1',
      username: 'alice',
      display_name: 'Alice',
      status: 'active',
      role: 'owner',
      password_must_change: false,
      sessions_valid_after: 0,
      push_notification_types: null,
      push_enabled_server_ids: null,
      badge_count: 0,
      created_at: Date.now(),
    });
    const jwt1 = authJwtForUser('u-1', env);

    const createBindRes = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'bind-key', scope: 'bind_only' }),
    });
    const { id: bindKeyId, apiKey: bindKey } = await createBindRes.json() as { id: string; apiKey: string };

    const createFullRes = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'full-key', scope: 'full' }),
    });
    const { apiKey: fullKey } = await createFullRes.json() as { apiKey: string };

    // ── Allowlisted bind + controlled-node setup routes ──
    const meRes = await app.request('/api/auth/user/me', {
      headers: { Authorization: `Bearer ${bindKey}` },
    });
    expect(meRes.status).toBe(200);
    expect((await meRes.json() as { id: string }).id).toBe('u-1');

    const directBindRes = await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bindKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'dev-linux' }),
    });
    expect(directBindRes.status).toBe(201);
    const { serverId } = await directBindRes.json() as { serverId: string };

    const rebindRes = await app.request('/api/bind/rebind', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bindKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId, serverName: 'dev-linux-renamed' }),
    });
    expect(rebindRes.status).toBe(200);

    const machinesRes = await app.request('/api/machines', {
      headers: { Authorization: `Bearer ${bindKey}` },
    });
    expect(machinesRes.status).toBe(200);

    const hostLinkRes = await app.request('/api/machines/host-link?serverId=nonexistent', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bindKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostServerId: serverId }),
    });
    // Route is admitted (handler returns 404 for unknown serverId rather than 403 bind_only_key_scope)
    expect(hostLinkRes.status).toBe(404);

    const rdWorkerRes = await app.request('/api/machines/nonexistent/remote-desktop-worker', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bindKey}` },
    });
    expect(rdWorkerRes.status).toBe(404);

    const upgradeRes = await app.request('/api/machines/nonexistent/upgrade', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bindKey}` },
    });
    expect(upgradeRes.status).toBe(404);

    const ticketRes = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bindKey}`,
        'Content-Type': 'application/json',
        'X-IMCodes-Expected-User-Id': 'u-1',
        Origin: 'https://app.im.codes',
      },
      body: JSON.stringify({ version: 2, os: 'linux', arch: 'x64', hostServerId: serverId }),
    });
    expect(ticketRes.status).not.toBe(403);

    // ── Denied non-bind routes must return 403 bind_only_key_scope ──
    const deniedRequests: Array<[string, RequestInit?]> = [
      ['/api/server'],
      ['/api/auth/user/me/keys'],
      ['/api/auth/user/me/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
      [`/api/auth/user/me/keys/${bindKeyId}/bind-credential`],
      [`/api/auth/user/me/keys/${bindKeyId}`, { method: 'DELETE' }],
      ['/api/auth/ws-ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serverId }) }],
      ['/api/cloud-docs'],
      ['/api/push/preferences'],
      ['/api/push/stream'],
      ['/api/auth/accounts'],
      ['/api/auth/logout', { method: 'POST' }],
    ];
    for (const [path, init] of deniedRequests) {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${bindKey}`);
      const res = await app.request(path, { ...init, headers });
      expect(res.status, `expected 403 for ${path}`).toBe(403);
      const body = await res.json().catch(() => ({})) as { error?: string; reason?: string };
      expect(body.error, `expected forbidden for ${path}`).toBe('forbidden');
      expect(body.reason, `expected bind_only_key_scope for ${path}`).toBe(BIND_ONLY_KEY_SCOPE_REFUSAL);
    }

    // Full API key retains existing access
    const fullServers = await app.request('/api/server', {
      headers: { Authorization: `Bearer ${fullKey}` },
    });
    expect(fullServers.status).toBe(200);
    const fullKeys = await app.request('/api/auth/user/me/keys', {
      headers: { Authorization: `Bearer ${fullKey}` },
    });
    expect(fullKeys.status).toBe(200);
  });

  it('sends mandatory un-mutable security push on bind/direct, bind/rebind, bind/confirm, and never blocks binding if push fails', async () => {
    const { db, users, pendingBinds } = makeTestDb();
    const env = makeEnv(db);
    const app = buildApp(env);

    users.set('u-1', {
      id: 'u-1',
      username: 'alice',
      display_name: 'Alice',
      status: 'active',
      role: 'owner',
      password_must_change: false,
      sessions_valid_after: 0,
      // Explicitly disable ALL notification types & mute ALL servers!
      push_notification_types: [],
      push_enabled_server_ids: [],
      badge_count: 0,
      created_at: Date.now(),
    });

    const jwt1 = authJwtForUser('u-1', env);
    const createRes = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'deploy-key', scope: 'bind_only' }),
    });
    const { apiKey: bindKey } = await createRes.json() as { apiKey: string };

    const desktopSpy = vi.spyOn(globalTaskHub, 'notifyPushNotification').mockResolvedValue(undefined);
    const streamSpy = vi.spyOn(globalTaskHub, 'notifyPushStream').mockResolvedValue(undefined);

    // 1. POST /api/bind/direct -> notifies desktop & SSE stream even with empty preferences
    const bindRes = await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bindKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'my-mac-mini' }),
    });
    expect(bindRes.status).toBe(201);
    const { serverId } = await bindRes.json() as { serverId: string };
    await vi.waitFor(() => {
      expect(desktopSpy).toHaveBeenCalledTimes(1);
      expect(streamSpy).toHaveBeenCalledTimes(1);
    });
    expect(desktopSpy.mock.calls[0]?.[1]).toMatchObject({
      userId: 'u-1',
      serverId,
      notificationType: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
    });
    expect(desktopSpy.mock.calls[0]?.[1].body).toContain('my-mac-mini');
    expect(desktopSpy.mock.calls[0]?.[1].body).toContain('deploy-key');

    // 2. POST /api/bind/rebind -> notifies again
    const rebindRes = await app.request('/api/bind/rebind', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bindKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId, serverName: 'my-mac-mini-v2' }),
    });
    expect(rebindRes.status).toBe(200);
    await vi.waitFor(() => expect(desktopSpy).toHaveBeenCalledTimes(2));
    expect(desktopSpy.mock.calls[1]?.[1].body).toContain('my-mac-mini-v2');

    // 3. POST /api/bind/confirm -> notifies again
    pendingBinds.set('ABCD1234', {
      code: 'ABCD1234',
      user_id: 'u-1',
      server_name: 'confirm-linux-node',
      expires_at: Date.now() + 60_000,
      created_at: Date.now(),
    });
    const confirmRes = await app.request('/api/bind/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'ABCD1234' }),
    });
    expect(confirmRes.status).toBe(200);
    await vi.waitFor(() => expect(desktopSpy).toHaveBeenCalledTimes(3));
    expect(desktopSpy.mock.calls[2]?.[1].body).toContain('confirm-linux-node');

    // 4. Push error never breaks bind response (logs warn and returns 201)
    desktopSpy.mockRejectedValueOnce(new Error('pg notify down'));
    streamSpy.mockRejectedValueOnce(new Error('sse down'));
    const resilientRes = await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bindKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'resilient-box' }),
    });
    expect(resilientRes.status).toBe(201);

    // 5. Deferred/slow push channel NEVER blocks committed bind/rebind/confirm responses
    let resolveDeferredPush!: () => void;
    let pushSettled = false;
    const deferredPush = new Promise<void>((resolve) => {
      resolveDeferredPush = () => {
        pushSettled = true;
        resolve();
      };
    });
    desktopSpy.mockImplementationOnce(() => deferredPush);
    const slowBindRes = await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bindKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'slow-push-box' }),
    });
    // Bind HTTP response already returned 201 while push promise is still unresolved!
    expect(slowBindRes.status).toBe(201);
    expect(pushSettled).toBe(false);
    const slowJson = await slowBindRes.json() as { serverId: string; token: string };
    expect(slowJson.serverId).toBeTruthy();
    expect(slowJson.token).toBeTruthy();
    await vi.waitFor(() => expect(desktopSpy).toHaveBeenCalledTimes(5));
    expect(pushSettled).toBe(false);
    resolveDeferredPush();
    await vi.waitFor(() => expect(pushSettled).toBe(true));
  });

  it('dispatchPush bypasses all user notification/server mutes for mandatory device_bind, sets time-sensitive & max priority, and rejects disabling via /preferences', async () => {
    const { db, users, pushTokens } = makeTestDb();
    const env = makeEnv(db, {
      JPUSH_APP_KEY: 'jpush-app',
      JPUSH_MASTER_SECRET: 'jpush-secret',
    });

    users.set('u-1', {
      id: 'u-1',
      username: 'alice',
      display_name: 'Alice',
      status: 'active',
      role: 'owner',
      password_must_change: false,
      sessions_valid_after: 0,
      // Disable every configurable type & every server
      push_notification_types: [],
      push_enabled_server_ids: [],
      badge_count: 0,
      created_at: Date.now(),
    });
    pushTokens.push(
      { user_id: 'u-1', token: 'a'.repeat(64), platform: PUSH_PLATFORM_IOS, notification_types: [], created_at: Date.now() },
      { user_id: 'u-1', token: 'fcm-token-1', platform: PUSH_PLATFORM_ANDROID_FCM, notification_types: [], created_at: Date.now() },
      { user_id: 'u-1', token: 'jpush-reg-1', platform: PUSH_PLATFORM_ANDROID_JPUSH, notification_types: [], created_at: Date.now() },
    );

    const desktopSpy = vi.spyOn(globalTaskHub, 'notifyPushNotification').mockResolvedValue(undefined);
    const streamSpy = vi.spyOn(globalTaskHub, 'notifyPushStream').mockResolvedValue(undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ msg_id: '1' }), { status: 200 }),
    );

    // Ordinary notification is completely dropped when user disabled everything
    await dispatchPush({
      userId: 'u-1',
      serverId: 'srv-1',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      title: 'Task done',
      body: 'Should be suppressed',
    }, db, env);
    expect(desktopSpy).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Authenticated POST /api/push/preferences trying to pass types=[] or even device_bind + enabledServerIds=[] cannot suppress mandatory push
    const app = buildApp(env);
    const jwt1 = authJwtForUser('u-1', env);
    const prefRes = await app.request('/api/push/preferences', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ types: [PUSH_NOTIFICATION_TYPE_DEVICE_BIND], enabledServerIds: [] }),
    });
    expect(prefRes.status).toBe(200);
    const prefJson = await prefRes.json() as { types: string[]; enabledServerIds: string[] | null };
    expect(prefJson.types).toEqual([]);
    expect(prefJson.enabledServerIds).toEqual([]);

    // Mandatory device_bind notification bypasses all disabled prefs/mutes and dispatches across Desktop, SSE, and JPush!
    await expect(notifyDeviceBind(db, env, {
      userId: 'u-1',
      serverId: 'srv-1',
      deviceName: 'prod-node-1',
      source: 'controlled_node',
    })).resolves.toBe(true);

    expect(desktopSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    // JPush is delivered locally and iOS falls back to the default push relay when local APNs creds are absent.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const jpushCall = fetchSpy.mock.calls.find(([url]) => String(url) === 'https://api.jpush.cn/v3/push');
    expect(jpushCall).toBeDefined();
    const jpushBody = JSON.parse(String(jpushCall?.[1]?.body));
    expect(jpushBody.notification.android.priority).toBe(2);

    const iosRelayCall = fetchSpy.mock.calls.find(([url]) => String(url) === 'https://app.im.codes/api/push/relay');
    expect(iosRelayCall).toBeDefined();
    const iosRelayBody = JSON.parse(String(iosRelayCall?.[1]?.body));
    expect(iosRelayBody.platform).toBe(PUSH_PLATFORM_IOS);
    expect(iosRelayBody.token).toBe('a'.repeat(64));
    expect(iosRelayBody.mandatory).toBe(true);
    expect(iosRelayBody.type).toBe(PUSH_NOTIFICATION_TYPE_DEVICE_BIND);

    // APNs payload uses time-sensitive interruption-level
    const apnsPayload = buildApnsPayload({
      userId: 'u-1',
      type: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
      mandatory: true,
      title: 'Security Alert',
      body: 'New device bound',
    }) as { aps: Record<string, unknown> };
    expect(apnsPayload.aps['interruption-level']).toBe('time-sensitive');

    // Self-hosted relay preserves mandatory: true
    const relayEnv = makeEnv(db, { PUSH_RELAY_URL: 'https://relay.example.com' });
    fetchSpy.mockClear();
    await dispatchPush({
      userId: 'u-1',
      serverId: 'srv-1',
      type: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
      mandatory: true,
      title: 'Security Alert',
      body: 'Relayed mandatory alert',
    }, db, relayEnv);
    expect(fetchSpy).toHaveBeenCalledTimes(3); // ios + android + android-jpush relayed
    for (const call of fetchSpy.mock.calls) {
      const sent = JSON.parse(String(call[1]?.body));
      expect(sent.mandatory).toBe(true);
      expect(sent.type).toBe(PUSH_NOTIFICATION_TYPE_DEVICE_BIND);
    }

    // JPush direct helper sets priority 2 for mandatory device_bind
    fetchSpy.mockClear();
    await sendJpush('reg-1', {
      userId: 'u-1',
      type: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
      mandatory: true,
      title: 'Security Alert',
      body: 'Bound',
    }, 'app', 'secret');
    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)).notification.android.priority).toBe(2);
  });

  it('notifyDeviceBind returns false on rejection or hanging timeout, and FCM fetch passes AbortSignal timeouts', async () => {
    const { db } = makeTestDb();
    const env = makeEnv(db);
    const dispatchPush = vi.fn(async () => {
      throw new Error('push backend unreachable');
    });
    await expect(notifyDeviceBind(db, env, {
      userId: 'u-1',
      serverId: 'srv-1',
      deviceName: 'node-x',
      source: 'controlled_node',
    }, { dispatchPush })).resolves.toBe(false);
    expect(dispatchPush).toHaveBeenCalledTimes(1);

    // Hanging dispatch times out cleanly without hanging caller
    await expect(notifyDeviceBind(db, env, {
      userId: 'u-1',
      serverId: 'srv-1',
      deviceName: 'node-hang',
      source: 'controlled_node',
    }, {
      dispatchPush: () => new Promise<void>(() => {}),
      timeoutMs: 20,
    })).resolves.toBe(false);
    expect(() => scheduleDeviceBindNotification(db, env, {
      userId: 'u-1',
      serverId: 'srv-1',
      deviceName: 'node-bg',
      source: 'daemon_bind',
    }, {
      dispatchPush: () => new Promise<void>(() => {}),
      timeoutMs: 20,
    })).not.toThrow();

    // FCM OAuth + send fetch requests attach AbortSignal deadlines
    const { exportPKCS8, generateKeyPair } = await import('jose');
    const pair = await generateKeyPair('RS256', { extractable: true });
    const privateKeyPem = await exportPKCS8(pair.privateKey);
    const sa = JSON.stringify({
      project_id: 'demo-proj',
      client_email: 'push@demo-proj.iam.gserviceaccount.com',
      private_key: privateKeyPem,
    });
    resetFcmAuthCacheForTesting();
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));
    await sendFcm('fcm-dev-1', {
      userId: 'u-1',
      type: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
      mandatory: true,
      title: 'Alert',
      body: 'Bound',
    }, sa);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect((fetchSpy.mock.calls[0]?.[1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    expect((fetchSpy.mock.calls[1]?.[1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it('sends mandatory notification on new controlled node registration (enroll/v2/redeem & enroll/v2/direct) without blocking on deferred push and skips idempotent replays', async () => {
    const { db, users, enrollments } = makeTestDb();
    const env = makeEnv(db);
    const app = buildApp(env);

    users.set('u-1', {
      id: 'u-1',
      username: 'alice',
      display_name: 'Alice',
      status: 'active',
      role: 'owner',
      password_must_change: false,
      sessions_valid_after: 0,
      push_notification_types: [],
      push_enabled_server_ids: [],
      badge_count: 0,
      created_at: Date.now(),
    });
    const jwt1 = authJwtForUser('u-1', env);
    const desktopSpy = vi.spyOn(globalTaskHub, 'notifyPushNotification').mockResolvedValue(undefined);
    const streamSpy = vi.spyOn(globalTaskHub, 'notifyPushStream').mockResolvedValue(undefined);

    // 1. POST /api/enroll/v2/redeem creates a new controlled node -> sends mandatory security push
    const enrollToken = randomHex(16);
    const redeemTokenHash = sha256Hex('node-secret-redeem-1');
    enrollments.set('tkt-1', {
      id: 'tkt-1',
      owner_user_id: 'u-1',
      code_hash: sha256Hex(enrollToken),
      expires_at: String(Date.now() + 60_000),
      reusable: false,
      revoked_at: null,
      used_at: null,
      redeemed_server_id: null,
      host_server_id: null,
      target_team_id: null,
      install_id: null,
      node_token_hash: null,
      os: 'linux',
      arch: 'x64',
      abi_profile: 'edge',
      abi_variants: { edge: { artifactSha256: 'a'.repeat(64) } },
      artifact_sha256: 'a'.repeat(64),
      delivery: 'browser',
    });

    const redeemRes = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://app.im.codes' },
      body: JSON.stringify({
        version: 2,
        enrollToken,
        installId: 'inst-1',
        nodeTokenHash: redeemTokenHash,
        hostname: 'edge-linux-01',
        os: 'linux',
        arch: 'x64',
        abiProfile: 'edge',
      }),
    });
    expect(redeemRes.status).toBe(200);
    await vi.waitFor(() => {
      expect(desktopSpy).toHaveBeenCalledTimes(1);
      expect(streamSpy).toHaveBeenCalledTimes(1);
    });
    expect(desktopSpy.mock.calls[0]?.[1]).toMatchObject({
      userId: 'u-1',
      notificationType: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
    });
    expect(desktopSpy.mock.calls[0]?.[1].body).toContain('edge-linux-01');

    // Idempotent replay does NOT duplicate notification
    const redeemReplay = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://app.im.codes' },
      body: JSON.stringify({
        version: 2,
        enrollToken,
        installId: 'inst-1',
        nodeTokenHash: redeemTokenHash,
        hostname: 'edge-linux-01',
        os: 'linux',
        arch: 'x64',
        abiProfile: 'edge',
      }),
    });
    expect(redeemReplay.status).toBe(200);
    expect(desktopSpy).toHaveBeenCalledTimes(1);

    // 2. POST /api/enroll/v2/direct creates a new controlled node -> sends notification even if push is deferred; idempotent replay skips
    let resolveDirectPush!: () => void;
    desktopSpy.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveDirectPush = resolve;
    }));
    const directTokenHash = sha256Hex('node-secret-direct-1');
    const directRes = await app.request('/api/enroll/v2/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installId: 'inst-direct-1',
        nodeTokenHash: directTokenHash,
        hostname: 'edge-win-01',
        os: 'win',
        arch: 'x64',
        abiProfile: 'edge',
      }),
    });
    expect(directRes.status).toBe(201);
    await vi.waitFor(() => expect(desktopSpy).toHaveBeenCalledTimes(2));
    resolveDirectPush();
    expect(desktopSpy.mock.calls[1]?.[1].body).toContain('edge-win-01');

    const directReplay = await app.request('/api/enroll/v2/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installId: 'inst-direct-1',
        nodeTokenHash: directTokenHash,
        hostname: 'edge-win-01',
        os: 'win',
        arch: 'x64',
        abiProfile: 'edge',
      }),
    });
    expect(directReplay.status).toBe(200);
    expect(desktopSpy).toHaveBeenCalledTimes(2);
  });

  it('mints CSRF-protected ephemeral bind JWTs with zero api_keys rows, allows bind routes, and fails closed elsewhere and after sva/disable', async () => {
    const { db, users, apiKeys, servers } = makeTestDb();
    const env = makeEnv(db, {
      NODE_ENV: 'production',
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: 'https://app.im.codes',
    });
    const app = buildApp(env);

    users.set('u-1', {
      id: 'u-1',
      username: 'alice',
      display_name: 'Alice',
      status: 'active',
      role: 'owner',
      password_must_change: false,
      sessions_valid_after: 0,
      push_notification_types: null,
      push_enabled_server_ids: null,
      badge_count: 0,
      created_at: Date.now(),
    });
    const jwt1 = authJwtForUser('u-1', env);
    const csrfToken = 'csrf-ephemeral-1';

    // 1. CSRF enforcement on cookie-authenticated POST /api/bind/ephemeral-token
    const missingCsrfRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, {
      method: 'POST',
      headers: {
        Origin: 'https://app.im.codes',
        Cookie: `${COOKIE_SESSION}=${jwt1}; ${COOKIE_CSRF}=${csrfToken}`,
      },
    });
    expect(missingCsrfRes.status).toBe(403);
    expect(await missingCsrfRes.json()).toMatchObject({ error: 'csrf_rejected', reason: 'token_mismatch' });

    const badOriginRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example.com',
        Cookie: `${COOKIE_SESSION}=${jwt1}; ${COOKIE_CSRF}=${csrfToken}`,
        [HEADER_CSRF]: csrfToken,
      },
    });
    expect(badOriginRes.status).toBe(403);
    expect(await badOriginRes.json()).toMatchObject({ error: 'csrf_rejected', reason: 'invalid_origin' });

    // Unauthenticated call -> 401
    const unauthRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, { method: 'POST' });
    expect(unauthRes.status).toBe(401);

    // 2. Valid cookie + Origin + CSRF passes and creates ZERO api_keys rows
    const mintRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, {
      method: 'POST',
      headers: {
        Origin: 'https://app.im.codes',
        Cookie: `${COOKIE_SESSION}=${jwt1}; ${COOKIE_CSRF}=${csrfToken}`,
        [HEADER_CSRF]: csrfToken,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    expect(mintRes.status).toBe(201);
    expect(mintRes.headers.get('cache-control')).toContain('no-store');
    expect(apiKeys.size).toBe(0);

    const mintJson = await mintRes.json() as { token: string; expiresAt: number; bindUrl: string };
    expect(typeof mintJson.token).toBe('string');
    expect(mintJson.token.includes('/')).toBe(false);
    expect(mintJson.bindUrl).toBe(`https://app.im.codes/bind/${mintJson.token}`);
    expect(new URL(mintJson.bindUrl).pathname.split('/').filter(Boolean)).toEqual(['bind', mintJson.token]);
    expect(mintJson.expiresAt).toBeGreaterThan(Date.now());
    expect(mintJson.expiresAt - Date.now()).toBeLessThanOrEqual(EPHEMERAL_BIND_TOKEN_TTL_SECONDS * 1000 + 2_000);

    // 3. Ephemeral bind token cannot mint another ephemeral bind token or use non-bind routes (403 bind_only_key_scope)
    const selfMintRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${mintJson.token}` },
    });
    expect(selfMintRes.status).toBe(403);
    expect(await selfMintRes.json()).toMatchObject({ error: 'forbidden', reason: BIND_ONLY_KEY_SCOPE_REFUSAL });

    // full API key must be refused on POST /api/bind/ephemeral-token (interactive login only)
    const createFullRes = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'full-key', scope: 'full' }),
    });
    const { apiKey: fullApiKey } = await createFullRes.json() as { apiKey: string };
    const fullMintRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fullApiKey}` },
    });
    expect(fullMintRes.status).toBe(403);
    expect(await fullMintRes.json()).toMatchObject({ error: 'forbidden', reason: CREDENTIAL_KIND_REFUSAL });

    // bind_only API key also cannot mint ephemeral bind tokens
    const bindKeyRes = await app.request('/api/auth/user/me/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'persistent-bind', scope: 'bind_only' }),
    });
    const { apiKey: persistentBindKey } = await bindKeyRes.json() as { apiKey: string };
    const bindOnlyMintRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${persistentBindKey}` },
    });
    expect(bindOnlyMintRes.status).toBe(403);
    expect(await bindOnlyMintRes.json()).toMatchObject({ error: 'forbidden', reason: BIND_ONLY_KEY_SCOPE_REFUSAL });

    // 4. Ephemeral bind token works end-to-end on bind/direct, bind/rebind, machines/*, enroll/v2/ticket, and user/me
    const meRes = await app.request('/api/auth/user/me', {
      headers: { Authorization: `Bearer ${mintJson.token}` },
    });
    expect(meRes.status).toBe(200);
    expect((await meRes.json() as { id: string }).id).toBe('u-1');

    const directRes = await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mintJson.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'ephemeral-box' }),
    });
    expect(directRes.status).toBe(201);
    const { serverId, token: daemonToken } = await directRes.json() as { serverId: string; token: string };
    expect(servers.get(serverId)?.bound_with_key_id).toBeNull();

    // Daemon credential is refused on POST /api/bind/ephemeral-token
    const daemonMintRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemonToken}`,
        'X-Server-Id': serverId,
      },
    });
    expect(daemonMintRes.status).toBe(403);
    expect(await daemonMintRes.json()).toMatchObject({ error: 'forbidden', reason: DAEMON_CREDENTIAL_REFUSAL });

    const rebindRes = await app.request('/api/bind/rebind', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mintJson.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId, serverName: 'ephemeral-box-v2' }),
    });
    expect(rebindRes.status).toBe(200);

    const machinesRes = await app.request('/api/machines', {
      headers: { Authorization: `Bearer ${mintJson.token}` },
    });
    expect(machinesRes.status).toBe(200);

    // Real POST /api/enroll/v2/ticket success path using isolated artifact dir & ticket persistence (zero api_keys added)
    const artifactDir = mkdtempSync(join(tmpdir(), 'imcodes-ephemeral-enroll-'));
    const prevExeDir = process.env.IMCODES_NODE_EXE_DIR;
    const prevAppVersion = process.env.APP_VERSION;
    const apiKeysCountBeforeTicket = apiKeys.size;
    try {
      const dummyBin = Buffer.from('linux-edge-test-bin');
      writeFileSync(join(artifactDir, 'imcodes-edge-linux'), dummyBin);
      writeFileSync(join(artifactDir, 'imcodes-edge-linux.manifest.json'), JSON.stringify({
        schemaVersion: 1,
        artifact: {
          os: 'linux',
          arch: 'x64',
          abiProfile: 'edge',
          fileName: 'imcodes-edge-linux',
          size: dummyBin.length,
          sha256: sha256Hex(dummyBin.toString()),
        },
        build: { version: '2026.12.0-test.1' },
      }));
      process.env.IMCODES_NODE_EXE_DIR = artifactDir;
      process.env.APP_VERSION = '2026.12.0-test.1';

      const ticketRes = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${mintJson.token}`,
          'Content-Type': 'application/json',
          'X-IMCodes-Expected-User-Id': 'u-1',
          Origin: 'https://app.im.codes',
        },
        body: JSON.stringify({ version: 2, os: 'linux', arch: 'x64', hostServerId: serverId }),
      });
      expect(ticketRes.status).toBe(200);
      const ticketJson = await ticketRes.json() as { version: number; ticket: string; expiresAt: number };
      expect(ticketJson.version).toBe(2);
      expect(typeof ticketJson.ticket).toBe('string');
      expect(ticketJson.ticket.length).toBeGreaterThan(10);
      expect(apiKeys.size).toBe(apiKeysCountBeforeTicket);
    } finally {
      if (prevExeDir === undefined) delete process.env.IMCODES_NODE_EXE_DIR;
      else process.env.IMCODES_NODE_EXE_DIR = prevExeDir;
      if (prevAppVersion === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = prevAppVersion;
      rmSync(artifactDir, { recursive: true, force: true });
    }

    // 5. Ephemeral bind token fails closed on non-bind routes
    for (const [path, init] of [
      ['/api/server', undefined],
      ['/api/auth/user/me/keys', undefined],
      ['/api/auth/user/me/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
      ['/api/auth/ws-ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serverId }) }],
      ['/api/cloud-docs', undefined],
      ['/api/auth/accounts', undefined],
    ] as Array<[string, RequestInit?]>) {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${mintJson.token}`);
      const res = await app.request(path, { ...init, headers });
      expect(res.status, `expected 403 for ${path}`).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'forbidden', reason: BIND_ONLY_KEY_SCOPE_REFUSAL });
    }

    // 6. Security rejections: tampered, expired, oversized exp, bumped sva, disabled user
    const tampered = `${mintJson.token.slice(0, -4)}AAAA`;
    expect((await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tampered}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'bad-sig' }),
    })).status).toBe(401);

    const expiredJwt = signJwt(
      {
        type: EPHEMERAL_BIND_JWT_TYPE,
        sub: 'u-1',
        sva: 0,
        jti: randomHex(16),
        iat: Math.floor(Date.now() / 1000) - 1200,
        exp: Math.floor(Date.now() / 1000) - 10,
      },
      env.JWT_SIGNING_KEY,
    );
    expect((await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${expiredJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'expired' }),
    })).status).toBe(401);

    const oversizedExpJwt = signJwt(
      {
        type: EPHEMERAL_BIND_JWT_TYPE,
        sub: 'u-1',
        sva: 0,
        jti: randomHex(16),
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + EPHEMERAL_BIND_TOKEN_TTL_SECONDS + 3600,
      },
      env.JWT_SIGNING_KEY,
    );
    expect((await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${oversizedExpJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'oversized' }),
    })).status).toBe(401);

    // Bump sessions_valid_after -> previously minted ephemeral token is rejected
    users.get('u-1')!.sessions_valid_after = nextSessionValidAfter(0);
    const svaRejected = await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mintJson.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'after-sva' }),
    });
    expect(svaRejected.status).toBe(403);

    // Newly minted token after sva bump works again
    const freshJwt1 = signJwt(
      { sub: 'u-1', role: 'owner', type: 'web', iat: Math.ceil(users.get('u-1')!.sessions_valid_after / 1000) },
      env.JWT_SIGNING_KEY,
      3600,
    );
    const freshMintRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${freshJwt1}` },
    });
    expect(freshMintRes.status).toBe(201);
    const { token: freshEphemeral } = await freshMintRes.json() as { token: string };
    expect((await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freshEphemeral}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'after-refresh' }),
    })).status).toBe(201);

    // Disable user -> ephemeral token immediately fails closed
    users.get('u-1')!.status = 'disabled';
    const disabledRes = await app.request('/api/bind/direct', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freshEphemeral}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverName: 'disabled' }),
    });
    expect(disabledRes.status).toBe(403);
  });

  it('enforces exact <=600s TTL (including same-second sva bump), rejects at now >= exp, and rejects mid-request sva bump', async () => {
    const { db, users } = makeTestDb();
    const env = makeEnv(db);
    const app = buildApp(env);

    vi.useFakeTimers();
    try {
      const baseNowMs = 1_750_000_000_123;
      vi.setSystemTime(baseNowMs);
      const bumpedSva = baseNowMs + 377; // same second as baseNowMs!
      users.set('u-ttl', {
        id: 'u-ttl',
        username: 'bob',
        display_name: 'Bob',
        status: 'active',
        role: 'owner',
        password_must_change: false,
        sessions_valid_after: bumpedSva,
        push_notification_types: null,
        push_enabled_server_ids: null,
        badge_count: 0,
        created_at: baseNowMs,
      });

      const loginJwt = signJwt(
        { sub: 'u-ttl', role: 'owner', type: 'web', iat: Math.ceil(bumpedSva / 1000) },
        env.JWT_SIGNING_KEY,
        3600,
      );
      const mintRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, {
        method: 'POST',
        headers: { Authorization: `Bearer ${loginJwt}` },
      });
      expect(mintRes.status).toBe(201);
      const { token, expiresAt } = await mintRes.json() as { token: string; expiresAt: number };
      expect(expiresAt - baseNowMs).toBeLessThanOrEqual(EPHEMERAL_BIND_TOKEN_TTL_SECONDS * 1000);
      expect(expiresAt - baseNowMs).toBeGreaterThan(EPHEMERAL_BIND_TOKEN_TTL_SECONDS * 1000 - 1000);

      // Accepted at exp - 1ms
      vi.setSystemTime(expiresAt - 1);
      const beforeExpRes = await app.request('/api/auth/user/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(beforeExpRes.status).toBe(200);

      // Rejected at exact exp AND exp + 1ms
      vi.setSystemTime(expiresAt);
      const atExpRes = await app.request('/api/auth/user/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(atExpRes.status).toBe(401);

      vi.setSystemTime(expiresAt + 1);
      const afterExpRes = await app.request('/api/auth/user/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(afterExpRes.status).toBe(401);

      // Mid-request TOCTOU race: sessions_valid_after bumped between middleware auth and route loadUserAccess -> 403
      vi.setSystemTime(baseNowMs + 5_000);
      let userAccessReads = 0;
      const origQueryOne = db.queryOne.bind(db);
      vi.spyOn(db, 'queryOne').mockImplementation(async (sql: string, params?: unknown[]) => {
        const result = await origQueryOne(sql, params);
        if (isUserAccessQuery(sql) && params?.[0] === 'u-ttl') {
          userAccessReads += 1;
          if (userAccessReads === 1) {
            // Bump user's sessions_valid_after right after middleware auth succeeds
            users.get('u-ttl')!.sessions_valid_after = nextSessionValidAfter(bumpedSva, Date.now());
          }
        }
        return result;
      });
      const raceJwt = signJwt(
        { sub: 'u-ttl', role: 'owner', type: 'web', iat: Math.ceil(bumpedSva / 1000) },
        env.JWT_SIGNING_KEY,
        3600,
      );
      const raceRes = await app.request(EPHEMERAL_BIND_TOKEN_ROUTE, {
        method: 'POST',
        headers: { Authorization: `Bearer ${raceJwt}` },
      });
      expect(raceRes.status).toBe(403);
    } finally {
      vi.useRealTimers();
    }
  });
});
