import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { buildApp } from '../src/index.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { resetMachineActionGateForTests } from '../src/security/machine-action-gate.js';
import { flushMachineExecAuditBuffer } from '../src/security/machine-exec-audit.js';
import { createLiveControlRoutes } from '../src/routes/live-control.js';
import type { ComputerUseDispatcher } from '../src/services/computer-use-dispatch.js';
import {
  COMPUTER_USE_HTTP_REASON,
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY,
  type ComputerUseFrame,
} from '../../shared/computer-use.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import {
  LIVE_CONTROL_API_PATH,
  LIVE_CONTROL_AUDIT_SOURCE_ID,
  LIVE_CONTROL_COMPUTER_USE_PATH,
  LIVE_CONTROL_CONFIG_ERRORS,
  LIVE_CONTROL_CONFIG_PATH,
  LIVE_CONTROL_CONFIG_PREF_KEY,
} from '../../shared/live-control.js';
import { MACHINE_ACTION_RATE_LIMIT } from '../../shared/machine-access-policy.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

interface ServerFixture {
  id: string;
  node_id: string | null;
  user_id: string;
  ref_name: string | null;
  display_name: string | null;
  status: string;
  last_heartbeat_at: number | null;
  created_at: number;
  last_online_at: number | null;
  last_offline_at: number | null;
  exec_enabled: boolean;
  os: string | null;
  arch: string | null;
  abi_profile: unknown;
  daemon_version: string | null;
  auto_unlock_configured: boolean;
  revoked_at: number | null;
  node_role: string;
  token_hash: string;
  controlled_capabilities: string[];
}

interface ShareFixture {
  server_id: string;
  target_user_id: string;
  role: 'owner' | 'participant' | 'viewer';
  access_source: 'share' | 'group';
  exec_granted: boolean;
  revoked_at: number | null;
  expires_at: number | null;
}

function createFakeDb() {
  const now = Date.now();
  const prefs = new Map<string, string>();
  const servers: ServerFixture[] = [
    {
      id: 'srv-owned-local',
      node_id: 'node-owned-local',
      user_id: 'u-owner',
      ref_name: 'local-mac',
      display_name: 'Local Mac',
      status: 'online',
      last_heartbeat_at: now,
      created_at: 1,
      last_online_at: now,
      last_offline_at: null,
      exec_enabled: true,
      os: 'darwin',
      arch: 'arm64',
      abi_profile: null,
      daemon_version: '1.0.0',
      auto_unlock_configured: true,
      revoked_at: null,
      node_role: NODE_ROLE.CONTROLLED,
      token_hash: sha256Hex('tok-controlled'),
      controlled_capabilities: [CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY],
    },
    {
      id: 'srv-owned-exec-off',
      node_id: 'node-exec-off',
      user_id: 'u-owner',
      ref_name: 'readonly-win',
      display_name: 'Readonly Win',
      status: 'online',
      last_heartbeat_at: now,
      created_at: 2,
      last_online_at: now,
      last_offline_at: null,
      exec_enabled: false,
      os: 'win32',
      arch: 'x64',
      abi_profile: null,
      daemon_version: '1.0.0',
      auto_unlock_configured: false,
      revoked_at: null,
      node_role: NODE_ROLE.CONTROLLED,
      token_hash: sha256Hex('tok-readonly'),
      controlled_capabilities: [],
    },
    {
      id: 'srv-daemon-full',
      node_id: null,
      user_id: 'u-owner',
      ref_name: 'daemon-host',
      display_name: 'Daemon Host',
      status: 'online',
      last_heartbeat_at: now,
      created_at: 3,
      last_online_at: now,
      last_offline_at: null,
      exec_enabled: true,
      os: 'linux',
      arch: 'x64',
      abi_profile: null,
      daemon_version: '1.0.0',
      auto_unlock_configured: false,
      revoked_at: null,
      node_role: NODE_ROLE.FULL,
      token_hash: sha256Hex('tok-daemon'),
      controlled_capabilities: [],
    },
    {
      id: 'srv-owned-legacy',
      node_id: 'node-owned-legacy',
      user_id: 'u-owner',
      ref_name: 'legacy-win',
      display_name: 'Legacy Win',
      status: 'online',
      last_heartbeat_at: now,
      created_at: 4,
      last_online_at: now,
      last_offline_at: null,
      exec_enabled: true,
      os: 'win32',
      arch: 'x64',
      abi_profile: null,
      daemon_version: '0.9.0',
      auto_unlock_configured: false,
      revoked_at: null,
      node_role: NODE_ROLE.CONTROLLED,
      token_hash: sha256Hex('tok-legacy'),
      controlled_capabilities: [],
    },
  ];
  const shares: ShareFixture[] = [
    {
      server_id: 'srv-owned-local',
      target_user_id: 'u-part-no-exec',
      role: 'participant',
      access_source: 'share',
      exec_granted: false,
      revoked_at: null,
      expires_at: null,
    },
    {
      server_id: 'srv-owned-local',
      target_user_id: 'u-part-exec',
      role: 'participant',
      access_source: 'share',
      exec_granted: true,
      revoked_at: null,
      expires_at: null,
    },
    {
      server_id: 'srv-owned-local',
      target_user_id: 'u-group-member',
      role: 'participant',
      access_source: 'group',
      exec_granted: false,
      revoked_at: null,
      expires_at: null,
    },
    {
      server_id: 'srv-owned-local',
      target_user_id: 'u-viewer',
      role: 'viewer',
      access_source: 'share',
      exec_granted: false,
      revoked_at: null,
      expires_at: null,
    },
  ];
  const auditInserts: Array<{ sql: string; params: unknown[] }> = [];

  const runQuery = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM servers WHERE id = $1') && s.includes('owner_status')) {
      return servers
        .filter((srv) => srv.id === params[0])
        .map((srv) => ({
          token_hash: srv.token_hash,
          user_id: srv.user_id,
          node_role: srv.node_role,
          revoked_at: srv.revoked_at,
          owner_status: 'active',
        })) as T[];
    }
    if (s.includes('FROM servers WHERE token_hash = $1')) {
      return servers
        .filter((srv) => srv.token_hash === params[0] && srv.revoked_at === null)
        .map((srv) => ({ id: srv.id, user_id: srv.user_id, node_role: srv.node_role, owner_status: 'active' })) as T[];
    }
    // resolveControlledMachineAccess (must precede generic `FROM users` check because ACTIVE_ACCOUNTS_ACCESS_PREDICATE contains it)
    if (s.includes('effective_access') && s.includes('s.id = $3')) {
      const userId = String(params[0]);
      const targetId = String(params[2]);
      const srv = servers.find((x) => x.id === targetId && x.node_role === NODE_ROLE.CONTROLLED && x.revoked_at === null);
      if (!srv) return [] as T[];
      if (srv.user_id === userId) {
        return [{
          ...srv,
          access_role: 'owner',
          access_expires_at: null,
          access_source: 'owner',
          exec_granted: false,
        }] as T[];
      }
      const share = shares.find((sh) => sh.server_id === targetId && sh.target_user_id === userId && sh.revoked_at === null);
      if (!share) return [] as T[];
      return [{
        ...srv,
        access_role: share.role,
        access_expires_at: share.expires_at,
        access_source: share.access_source,
        exec_granted: share.exec_granted,
      }] as T[];
    }
    if (s.includes('FROM users') && s.includes('status')) {
      return [{ id: params[0], role: 'owner', status: 'active', password_must_change: false, sessions_valid_after: 0 }] as T[];
    }
    // resolveMachineTargetServerId
    if (s.includes('FROM servers') && s.includes("WHERE id = $1 OR (node_role = 'controlled' AND node_id = $1)")) {
      return servers
        .filter((srv) => srv.id === params[0] || (srv.node_role === NODE_ROLE.CONTROLLED && srv.node_id === params[0]))
        .map((srv) => ({ id: srv.id, node_id: srv.node_id, node_role: srv.node_role, revoked_at: srv.revoked_at })) as T[];
    }
    // user_preferences read/write
    if (s.includes('SELECT value FROM user_preferences')) {
      const val = prefs.get(`${String(params[0])}\0${String(params[1])}`);
      return val !== undefined ? [{ value: val }] as T[] : [] as T[];
    }
    if (s.startsWith('INSERT INTO user_preferences')) {
      prefs.set(`${String(params[0])}\0${String(params[1])}`, String(params[2]));
      return [] as T[];
    }
    if (s.startsWith('INSERT INTO machine_exec_audit')) {
      auditInserts.push({ sql: s, params });
      return [{ id: 'audit-1' }] as T[];
    }
    if (s.startsWith('UPDATE machine_exec_audit') || s.startsWith('INSERT INTO audit_log')) {
      auditInserts.push({ sql: s, params });
      return [{ id: 'audit-1' }] as T[];
    }
    return [] as T[];
  };

  const db = {
    query: (sql: string, params: unknown[] = []) => runQuery(sql, params),
    queryOne: async <T>(sql: string, params: unknown[] = []): Promise<T | null> => (await runQuery<T>(sql, params))[0] ?? null,
    execute: async (sql: string, params: unknown[] = []): Promise<void> => { await runQuery(sql, params); },
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  } as unknown as Database;

  return { db, prefs, servers, shares, auditInserts };
}

describe('live-control routes (/api/live-control)', () => {
  const jwtKey = 'test-live-control-jwt-key-0123456789abcdef';
  const encKey = 'test-live-control-bot-enc-key-0123456789ab';

  const makeJwtHeaders = (userId: string) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${signJwt({ sub: userId, role: 'member', type: 'web' }, jwtKey, 3600)}`,
  });

  const makeDaemonHeaders = (serverId = 'srv-daemon-full', token = 'tok-daemon') => ({
    'Content-Type': 'application/json',
    [SERVER_ID_HEADER]: serverId,
    Authorization: `Bearer ${token}`,
  });

  function createHarness(options?: { botEncryptionKey?: string; dispatcher?: ComputerUseDispatcher }) {
    const fake = createFakeDb();
    const dispatched: Array<{ targetServerId: string; frame: ComputerUseFrame; deadlineMs: number }> = [];
    const dispatcher: ComputerUseDispatcher = options?.dispatcher ?? (async (targetServerId, frame, deadlineMs) => {
      dispatched.push({ targetServerId, frame, deadlineMs });
      return {
        online: true,
        result: {
          correlationId: frame.correlationId,
          ok: true,
          tool: frame.tool,
          content: [{ type: 'text', text: 'ok' }],
          durationMs: 12,
        },
      };
    });
    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = {
        NODE_ENV: 'test',
        JWT_SIGNING_KEY: jwtKey,
        ...(options?.botEncryptionKey !== undefined ? { BOT_ENCRYPTION_KEY: options.botEncryptionKey } : {}),
        DB: fake.db,
      } as unknown as Env;
      await next();
    });
    app.route(LIVE_CONTROL_API_PATH, createLiveControlRoutes(dispatcher));
    return { fake, app, dispatched };
  }

  beforeEach(() => {
    resetMachineActionGateForTests();
  });

  it('rejects unauthenticated (401) and daemon/controlled-node tokens (403) on all live-control endpoints', async () => {
    const { app, dispatched } = createHarness({ botEncryptionKey: encKey });

    // Unauthenticated -> 401
    expect((await app.request(LIVE_CONTROL_CONFIG_PATH)).status).toBe(401);
    expect((await app.request(LIVE_CONTROL_CONFIG_PATH, { method: 'PUT', body: JSON.stringify({ profiles: [] }) })).status).toBe(401);
    expect((await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'list_apps' }),
    })).status).toBe(401);

    // Full daemon token -> 403
    expect((await app.request(LIVE_CONTROL_CONFIG_PATH, { headers: makeDaemonHeaders() })).status).toBe(403);
    expect((await app.request(LIVE_CONTROL_CONFIG_PATH, {
      method: 'PUT',
      headers: makeDaemonHeaders(),
      body: JSON.stringify({ profiles: [] }),
    })).status).toBe(403);
    expect((await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: makeDaemonHeaders(),
      body: JSON.stringify({ tool: 'list_apps' }),
    })).status).toBe(403);

    // Controlled-node token -> 403
    const ctrlHeaders = makeDaemonHeaders('srv-owned-local', 'tok-controlled');
    expect((await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: ctrlHeaders,
      body: JSON.stringify({ tool: 'list_apps' }),
    })).status).toBe(403);

    // Also verify full server app mounts /api/live-control and blocks daemon tokens via policy middleware.
    const fakeFull = createFakeDb();
    const fullApp = buildApp({
      NODE_ENV: 'test',
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: encKey,
      DB: fakeFull.db,
    } as unknown as Env);
    expect((await fullApp.request(LIVE_CONTROL_CONFIG_PATH, { headers: makeDaemonHeaders() })).status).toBe(403);
    expect((await fullApp.request(LIVE_CONTROL_CONFIG_PATH, { headers: makeJwtHeaders('u-owner') })).status).toBe(200);
    expect(dispatched).toHaveLength(0);
  });

  it('encrypts API keys on PUT, masks on GET, preserves/clears keys, and fails closed without BOT_ENCRYPTION_KEY', async () => {
    const { app, fake } = createHarness({ botEncryptionKey: encKey });
    const secretKey = 'sk-live-secret-abcdef123456';

    // PUT new profile with LAN ws:// endpoint and API key.
    const putRes = await app.request(LIVE_CONTROL_CONFIG_PATH, {
      method: 'PUT',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({
        activeProfileId: 'm3-minicpm',
        profiles: [{
          id: 'm3-minicpm',
          name: 'M3 MiniCPM',
          provider: 'minicpm-o',
          endpointUrl: 'ws://192.168.2.71:8080/realtime',
          model: 'minicpm-o-5.5',
          voice: 'alloy',
          speed: 1.1,
          apiKey: secretKey,
        }],
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain(secretKey);
    expect(putText).not.toContain('apiKeyEncrypted');

    // Stored DB value must contain ciphertext, NEVER plaintext.
    const storedRaw = fake.prefs.get(`u-owner\0${LIVE_CONTROL_CONFIG_PREF_KEY}`)!;
    expect(storedRaw).toBeTruthy();
    expect(storedRaw).not.toContain(secretKey);
    const storedObj = JSON.parse(storedRaw) as { profiles: Array<{ apiKeyEncrypted?: string }> };
    const ciphertext = storedObj.profiles[0]?.apiKeyEncrypted ?? '';
    expect(ciphertext.length).toBeGreaterThan(10);

    // GET returns hasApiKey=true + maskedApiKey, never plaintext or ciphertext.
    const getRes = await app.request(LIVE_CONTROL_CONFIG_PATH, { headers: makeJwtHeaders('u-owner') });
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    expect(getText).not.toContain(secretKey);
    expect(getText).not.toContain(ciphertext);
    const getJson = JSON.parse(getText) as { profiles: Array<{ hasApiKey: boolean; maskedApiKey: string | null }> };
    expect(getJson.profiles[0]?.hasApiKey).toBe(true);
    expect(getJson.profiles[0]?.maskedApiKey).toBeTruthy();

    // PUT omitting apiKey preserves existing ciphertext.
    const keepRes = await app.request(LIVE_CONTROL_CONFIG_PATH, {
      method: 'PUT',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({
        profiles: [{
          id: 'm3-minicpm',
          name: 'M3 MiniCPM Renamed',
          provider: 'minicpm-o',
          endpointUrl: 'ws://127.0.0.1:8080/realtime',
          model: 'minicpm-o-5.5',
        }],
      }),
    });
    expect(keepRes.status).toBe(200);
    const keptStored = JSON.parse(fake.prefs.get(`u-owner\0${LIVE_CONTROL_CONFIG_PREF_KEY}`)!) as typeof storedObj;
    expect(keptStored.profiles[0]?.apiKeyEncrypted).toBe(ciphertext);

    // PUT clearApiKey removes ciphertext.
    const clearRes = await app.request(LIVE_CONTROL_CONFIG_PATH, {
      method: 'PUT',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({
        profiles: [{
          id: 'm3-minicpm',
          name: 'M3 MiniCPM',
          provider: 'minicpm-o',
          endpointUrl: 'ws://127.0.0.1:8080/realtime',
          model: 'minicpm-o-5.5',
          clearApiKey: true,
        }],
      }),
    });
    expect(clearRes.status).toBe(200);
    expect(((await clearRes.json()) as { profiles: Array<{ hasApiKey: boolean }> }).profiles[0]?.hasApiKey).toBe(false);

    // Missing BOT_ENCRYPTION_KEY fails closed (503) when submitting a new API key.
    const noEnc = createHarness({ botEncryptionKey: '' });
    const failClosed = await noEnc.app.request(LIVE_CONTROL_CONFIG_PATH, {
      method: 'PUT',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({
        profiles: [{
          id: 'cloud',
          name: 'Cloud',
          provider: 'openai-realtime',
          endpointUrl: 'wss://api.openai.com/v1/realtime',
          model: 'gpt-realtime',
          apiKey: secretKey,
        }],
      }),
    });
    expect(failClosed.status).toBe(503);
    expect(((await failClosed.json()) as { error: string }).error).toBe(LIVE_CONTROL_CONFIG_ERRORS.ENCRYPTION_NOT_CONFIGURED);
    expect(noEnc.fake.prefs.size).toBe(0);
  });

  it('enforces owner/participant VIEW & EXECUTE matrix, supports canonical nodeId, and hard-denies unlock_screen', async () => {
    const { app, dispatched, fake } = createHarness({ botEncryptionKey: encKey });

    // Owner can execute against own local controlled node using canonical nodeId.
    const ownerExec = await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=node-owned-local`, {
      method: 'POST',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({ tool: 'click', arguments: { x: 100, y: 200 } }),
    });
    expect(ownerExec.status).toBe(200);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.targetServerId).toBe('srv-owned-local');
    // Flush the staged async audit buffer and verify the persisted row fields causally.
    await flushMachineExecAuditBuffer(fake.db, { includePending: true });
    const parseAuditRows = () => {
      const rows: Array<{
        correlationId: string;
        userId: string;
        sourceServerId: string;
        targetServerId: string;
        outcome: string;
        decision: string;
        reason: string | null;
      }> = [];
      for (const entry of fake.auditInserts) {
        if (!entry.sql.startsWith('INSERT INTO machine_exec_audit')) continue;
        for (let i = 0; i + 17 < entry.params.length; i += 18) {
          rows.push({
            correlationId: String(entry.params[i]),
            userId: String(entry.params[i + 1]),
            sourceServerId: String(entry.params[i + 2]),
            targetServerId: String(entry.params[i + 3]),
            outcome: String(entry.params[i + 7]),
            decision: String(entry.params[i + 14]),
            reason: entry.params[i + 15] == null ? null : String(entry.params[i + 15]),
          });
        }
      }
      return rows;
    };
    const ownerExecRows = parseAuditRows();
    expect(ownerExecRows).toContainEqual(expect.objectContaining({
      correlationId: dispatched[0]!.frame.correlationId,
      userId: 'u-owner',
      sourceServerId: LIVE_CONTROL_AUDIT_SOURCE_ID,
      targetServerId: 'srv-owned-local',
      outcome: 'completed',
      decision: 'allowed',
    }));

    // Legacy node without UI-tree blocklist capability downgrades returnStateAfter to 'none'.
    const legacy = createHarness({ botEncryptionKey: encKey });
    legacy.fake.prefs.set(`u-owner\0${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify(['WeChat']));
    const legacyRes = await legacy.app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-legacy`, {
      method: 'POST',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({
        tool: 'click',
        arguments: { x: 10, y: 20, app: 'WeChat', returnStateAfter: 'app_state' },
      }),
    });
    expect(legacyRes.status).toBe(200);
    expect(legacy.dispatched[0]?.frame.arguments?.returnStateAfter).toBe('none');

    // Owner VIEW allowed even when exec_enabled=false; EXECUTE denied with exec_disabled.
    const ownerViewOff = await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-exec-off`, {
      method: 'POST',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({ tool: 'list_apps' }),
    });
    expect(ownerViewOff.status).toBe(200);
    const ownerExecOff = await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-exec-off`, {
      method: 'POST',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({ tool: 'click', arguments: { x: 10, y: 10 } }),
    });
    expect(ownerExecOff.status).toBe(403);
    expect(((await ownerExecOff.json()) as { reason: string }).reason).toBe(COMPUTER_USE_HTTP_REASON.EXEC_DISABLED);

    // Participant WITHOUT exec_granted: VIEW allowed, EXECUTE denied (403).
    expect((await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: makeJwtHeaders('u-part-no-exec'),
      body: JSON.stringify({ tool: 'list_apps' }),
    })).status).toBe(200);
    expect((await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: makeJwtHeaders('u-part-no-exec'),
      body: JSON.stringify({ tool: 'click', arguments: { x: 50, y: 50 } }),
    })).status).toBe(403);

    // Participant WITH exec_granted and group member: EXECUTE allowed.
    expect((await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: makeJwtHeaders('u-part-exec'),
      body: JSON.stringify({ tool: 'click', arguments: { x: 50, y: 50 } }),
    })).status).toBe(200);
    expect((await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: makeJwtHeaders('u-group-member'),
      body: JSON.stringify({ tool: 'click', arguments: { x: 50, y: 50 } }),
    })).status).toBe(200);

    // Viewer & stranger: denied (403) with zero extra dispatches.
    const countBefore = dispatched.length;
    expect((await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: makeJwtHeaders('u-viewer'),
      body: JSON.stringify({ tool: 'list_apps' }),
    })).status).toBe(403);
    expect((await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: makeJwtHeaders('u-stranger'),
      body: JSON.stringify({ tool: 'list_apps' }),
    })).status).toBe(403);
    expect(dispatched).toHaveLength(countBefore);

    // unlock_screen hard-denied (403) for BOTH owner and participant!
    for (const user of ['u-owner', 'u-part-exec']) {
      const unlockRes = await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
        method: 'POST',
        headers: makeJwtHeaders(user),
        body: JSON.stringify({ tool: 'unlock_screen' }),
      });
      expect(unlockRes.status).toBe(403);
    }
    expect(dispatched).toHaveLength(countBefore);

    // Flush and verify denial audit rows for both participant (no exec grant) and unlock_screen.
    await flushMachineExecAuditBuffer(fake.db, { includePending: true });
    const allAuditRows = parseAuditRows();
    expect(allAuditRows.some((r) => (
      r.userId === 'u-part-no-exec'
      && r.sourceServerId === LIVE_CONTROL_AUDIT_SOURCE_ID
      && r.targetServerId === 'srv-owned-local'
      && r.decision === 'denied'
    ))).toBe(true);
    expect(allAuditRows.filter((r) => (
      r.sourceServerId === LIVE_CONTROL_AUDIT_SOURCE_ID
      && r.targetServerId === 'srv-owned-local'
      && r.decision === 'denied'
      && (r.userId === 'u-owner' || r.userId === 'u-part-exec')
    )).length).toBeGreaterThanOrEqual(2);
  });

  it('applies UI-tree blocklist preflight, handles offline nodes cleanly, and rate-limits runaway actors', async () => {
    const { app, fake, dispatched } = createHarness({ botEncryptionKey: encKey });
    fake.prefs.set(`u-owner\0${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify(['WeChat']));

    // Blocked UI-tree app returns tool_error without dispatching.
    const blockedRes = await app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({ tool: 'get_app_state', arguments: { app: 'WeChat' } }),
    });
    expect(blockedRes.status).toBe(200);
    const blockedJson = (await blockedRes.json()) as { outcome: string };
    expect(blockedJson.outcome).toBe('tool_error');
    expect(dispatched).toHaveLength(0);

    // Offline node returns not_dispatched / target_unavailable (never 500).
    const offline = createHarness({
      botEncryptionKey: encKey,
      dispatcher: async () => ({ online: false }),
    });
    const offlineRes = await offline.app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({ tool: 'list_apps' }),
    });
    expect(offlineRes.status).toBe(200);
    expect(await offlineRes.json()).toMatchObject({
      outcome: 'not_dispatched',
      reason: COMPUTER_USE_HTTP_REASON.TARGET_UNAVAILABLE,
    });

    // Rate limit returns 429 once PER_ACTOR_PER_DEVICE is exhausted.
    resetMachineActionGateForTests();
    const rl = createHarness({ botEncryptionKey: encKey });
    const req = () => rl.app.request(`${LIVE_CONTROL_COMPUTER_USE_PATH}?serverId=srv-owned-local`, {
      method: 'POST',
      headers: makeJwtHeaders('u-owner'),
      body: JSON.stringify({ tool: 'list_apps' }),
    });
    vi.useFakeTimers();
    try {
      for (let i = 0; i < MACHINE_ACTION_RATE_LIMIT.PER_ACTOR_PER_DEVICE; i += 1) {
        expect((await req()).status).toBe(200);
      }
      const limited = await req();
      expect(limited.status).toBe(429);
      expect(limited.headers.get('Retry-After')).toBe(String(MACHINE_ACTION_RATE_LIMIT.WINDOW_MS / 1000));
    } finally {
      vi.useRealTimers();
    }
  });
});
