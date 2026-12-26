/**
 * Controlled-node hardening — real PostgreSQL (testcontainers via integration-global).
 * Covers D-A transactional/idempotent redeem, global node_role default-deny,
 * default-enabled controlled-node execution, revocation kill-switch, and the
 * owner-scoped DB-backed machine listing.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Hono } from 'hono';
import { randomBytes, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createUser, createServer } from '../src/db/queries.js';
import { enrollRoutes } from '../src/routes/enroll.js';
import { machinesRoutes } from '../src/routes/machines.js';
import { serverRoutes } from '../src/routes/server.js';
import { bindRoutes } from '../src/routes/bind.js';
import { teamRoutes } from '../src/routes/team.js';
import { createOrUpdateShare } from '../src/db/tab-sharing.js';
import { setServerPrivateDeviceBlock } from '../src/security/server-share-boundary.js';
import { WsBridge } from '../src/ws/bridge.js';
import { DaemonPodRebalancer, daemonPodRebalancer } from '../src/ws/daemon-pod-rebalance.js';
import { enrollmentOsFromNodePlatform, MACHINE_LIST_MAX_ITEMS, NODE_ROLE, NODE_ROLE_REFUSAL } from '../../shared/remote-exec.js';
import { bootstrapControlledNodeWithDisposition } from '../../src/node/bootstrap.js';
import {
  generateInstallIdentity,
  inspectExecutableReceipt,
  loadCredential,
  loadInstallIdentity,
  loadPendingReenrollment,
  openVerifiedEnrollmentSource,
  persistCredential,
  persistInstallIdentity,
  persistPendingReenrollment,
  probeControlledNodeCredentialStatus,
  redeemEnrollmentV2,
  removePendingReenrollment,
  type ControlledNodeCredential,
  type PendingInstallIdentity,
} from '../../src/node/enrollment.js';
import { INSTALL_JOURNAL_VERSION, writeInstallPhase, type InstallJournal } from '../../src/node/install-journal.js';
import { MACHINE_REASONS } from '../../shared/machine-reference.js';
import { REMOTE_DESKTOP_CAPABILITY, REMOTE_DESKTOP_TERMINAL_REASON } from '../../shared/remote-desktop.js';
import { CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY, CONTROLLED_NODE_AUTO_UNLOCK_ERROR } from '../../shared/controlled-node-auto-unlock.js';
import {
  REMOTE_DESKTOP_CONFIGURING_CAPABILITY,
  REMOTE_DESKTOP_INSTALL_MSG,
  REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
} from '../../shared/remote-desktop-install.js';
import { CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY } from '../../shared/controlled-node-worker-refresh.js';
import { DAEMON_TOKEN_ROUTE_NOT_ALLOWED } from '../../shared/daemon-token-routes.js';
import { signJwt } from '../src/security/crypto.js';
import { generateControlledNodeId } from '../src/services/controlled-node-identity.js';
import { listMachines as decodeMachineList } from '../../src/daemon/machine-exec-client.js';
import { createDaemonMachineToolDeps } from '../../src/daemon/machine-mcp-deps.js';
import {
  listMachineGroups as clientListMachineGroups,
  renameControlledMachine as clientRenameControlledMachine,
  setControlledMachineRemark as clientSetControlledMachineRemark,
  setMachineGroupMembership as clientSetMachineGroupMembership,
} from '../../src/daemon/controlled-node-manage-client.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  AUTHORITY_DENIAL_HEADER,
  OWNER_MACHINE_AUTHORITY_TYPE,
  SHARED_MACHINE_AUTHORITY_HEADER,
  SHARED_MACHINE_AUTHORITY_TYPE,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../shared/shared-machine-authority.js';
import {
  issueOwnerMachineAuthority,
  issueSharedMachineAuthority,
  revokeTurnAuthorityGrantByToken,
} from '../src/share/shared-machine-authority.js';

let db: Database;
const JWT_KEY = 'test-signing-key-32chars-padding!!';
const hex = (n: number) => randomBytes(n).toString('hex');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});
afterAll(async () => { await db.close(); });

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as unknown as { env: { DB: Database; JWT_SIGNING_KEY: string } }).env = { DB: db, JWT_SIGNING_KEY: JWT_KEY };
    await next();
  });
  app.route('/api/enroll', enrollRoutes);
  app.route('/api/machines', machinesRoutes);
  app.route('/api/server', serverRoutes);
  app.route('/api/bind', bindRoutes);
  app.route('/api/team', teamRoutes);
  return app;
}

/**
 * Desk scope: redemption refuses a ticket with no Desk rather than creating an
 * unbound machine, so a seeded enrollment carries one exactly like a real mint
 * does. The Desk is derived from the owner id so callers need no extra state.
 */
async function seedDesk(userId: string): Promise<string> {
  const teamId = `desk-${userId}`;
  const now = Date.now();
  await db.execute(
    `INSERT INTO teams (id, name, owner_id, plan, created_at)
     VALUES ($1, 'AI Desk', $2, 'free', $3) ON CONFLICT DO NOTHING`,
    [teamId, userId, now],
  );
  await db.execute(
    `INSERT INTO team_members (team_id, user_id, role, joined_at)
     VALUES ($1, $2, 'owner', $3) ON CONFLICT DO NOTHING`,
    [teamId, userId, now],
  );
  return teamId;
}

async function seedV2Enrollment(code: string, userId: string): Promise<void> {
  const now = Date.now();
  const deskTeamId = await seedDesk(userId);
  await db.execute(
    `INSERT INTO controlled_node_enrollments_v2
       (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
        encrypted_code, ticket_expires_at, expires_at, created_at, desk_team_id)
     VALUES ($1, $2, $3, 'linux', 'x64', $4, 'test-only', $5, $5, $6, $7)`,
    [sha256(hex(16)), sha256(code), userId, sha256(hex(32)), now + 60_000, now, deskTeamId],
  );
}

/** Separate daemon and account credentials: owner management uses the account JWT. */
async function fullCredential(userId: string): Promise<{ serverId: string; token: string; accountToken: string }> {
  const token = hex(16);
  const serverId = hex(8);
  await createServer(db, serverId, userId, 'full-box', sha256(token)); // node_role defaults to full
  return { serverId, token, accountToken: signJwt({ sub: userId, role: 'owner' }, JWT_KEY, 3600) };
}

describe('D-A transactional / idempotent redeem', () => {
  it('returns the same server for a repeated installId and creates no second machine', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const code = `tok_${hex(6)}`;
    await seedV2Enrollment(code, userId);
    const nodeToken = hex(16);
    const payload = { version: 2, enrollToken: code, installId: 'install-1', nodeTokenHash: sha256(nodeToken), hostname: 'win桌面 (x64)', os: 'linux', arch: 'x64' };

    const r1 = await app.request('/api/enroll/v2/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    expect(r1.status).toBe(200);
    const b1 = await r1.json() as { serverId: string; token?: string; refName?: string; nodeRole: string };
    expect(b1.nodeRole).toBe(NODE_ROLE.CONTROLLED);
    expect(b1.token).toBeUndefined(); // D-A: server does not return an unrecoverable raw token
    expect(b1.refName).toBeUndefined();
    expect(await db.queryOne<{ ref_name: string | null }>(
      'SELECT ref_name FROM servers WHERE id = $1',
      [b1.serverId],
    )).toEqual({ ref_name: null });

    const r2 = await app.request('/api/enroll/v2/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    expect(r2.status).toBe(200);
    const b2 = await r2.json() as { serverId: string };
    expect(b2.serverId).toBe(b1.serverId); // idempotent

    const count = await db.queryOne<{ n: string }>('SELECT COUNT(*)::text AS n FROM servers WHERE user_id = $1 AND node_role = $2', [userId, NODE_ROLE.CONTROLLED]);
    expect(count?.n).toBe('1');
  });
});

describe('global node_role default-deny', () => {
  it('denies a controlled credential on a normal REST API (GET /api/machines)', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const code = `tok_${hex(6)}`;
    await seedV2Enrollment(code, userId);
    const nodeToken = hex(16);
    const r = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: code, installId: 'i1', nodeTokenHash: sha256(nodeToken), hostname: 'h', os: 'linux', arch: 'x64' }),
    });
    const { serverId } = await r.json() as { serverId: string };

    // The controlled node's own credential must NOT reach a normal REST API.
    const denied = await app.request('/api/machines', {
      headers: { 'X-Server-Id': serverId, authorization: `Bearer ${nodeToken}` },
    });
    expect(denied.status).toBe(403);
  });
});

describe('revocation kill-switch', () => {
  it.each(['single', 'global', 'revoke'] as const)('stops execution on a sibling Pod after a %s mutation commits', async (action) => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);
    const nodeIds = Array.from({ length: action === 'global' ? 2 : 1 }, () => `ctl_${hex(8)}`);
    for (const id of nodeIds) {
      await createServer(db, id, userId, 'controlled', sha256(hex(16)), undefined, NODE_ROLE.CONTROLLED);
      await db.execute('UPDATE servers SET exec_enabled = true WHERE id = $1', [id]);
    }
    const siblingBridges = new Map(nodeIds.map((id) => [id, {
      rebalanceDaemonConnection: () => false,
      stopAllRemoteDesktop: vi.fn(),
      kickDaemon: vi.fn(),
    }]));
    const databaseUrl = process.env.TEST_DATABASE_URL!;
    const siblingDb = createDatabase(databaseUrl);
    const sibling = new DaemonPodRebalancer({
      podId: () => 'test-sibling-pod',
      findBridge: (id) => siblingBridges.get(id),
    });
    try {
      await Promise.all([daemonPodRebalancer.start(databaseUrl, db), sibling.start(databaseUrl, siblingDb)]);
      expect(daemonPodRebalancer.isPgListening()).toBe(true);
      expect(sibling.isPgListening()).toBe(true);

      const route = action === 'global' ? 'exec-enabled'
        : `${nodeIds[0]}/${action === 'revoke' ? 'revoke' : 'exec-enabled'}`;
      const response = await app.request(`/api/machines/${route}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${owner.accountToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(response.status).toBe(200);
      const reason = action === 'revoke' ? REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED
        : REMOTE_DESKTOP_TERMINAL_REASON.EXECUTION_DISABLED;
      await vi.waitFor(() => {
        for (const bridge of siblingBridges.values()) {
          expect(bridge.stopAllRemoteDesktop).toHaveBeenCalledExactlyOnceWith(reason);
          expect(bridge.kickDaemon).toHaveBeenCalledTimes(action === 'revoke' ? 1 : 0);
        }
      });
      for (const id of nodeIds) {
        const row = await siblingDb.queryOne('SELECT exec_enabled, revoked_at FROM servers WHERE id = $1', [id]);
        expect(row).toMatchObject(action === 'revoke' ? { revoked_at: expect.any(Number) } : { exec_enabled: false });
      }
    } finally {
      await Promise.all([daemonPodRebalancer.stop(), sibling.stop()]);
      await siblingDb.close();
    }
  });

  it('rejects a revoked controlled credential', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);
    const code = `tok_${hex(6)}`;
    await seedV2Enrollment(code, userId);
    const nodeToken = hex(16);
    const r = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: code, installId: 'i1', nodeTokenHash: sha256(nodeToken), hostname: 'h', os: 'linux', arch: 'x64' }),
    });
    const { serverId } = await r.json() as { serverId: string };
    const kickSpy = vi.spyOn(WsBridge.get(serverId), 'kickDaemon');

    const revoke = await app.request(`/api/machines/${serverId}/revoke`, {
      method: 'POST', headers: { authorization: `Bearer ${owner.accountToken}` },
    });
    expect(revoke.status).toBe(200);
    expect(kickSpy).toHaveBeenCalledOnce();
    kickSpy.mockRestore();

    // After revoke the controlled credential is rejected outright (resolveAuth → null → 401).
    const after = await app.request('/api/machines', {
      headers: { 'X-Server-Id': serverId, authorization: `Bearer ${nodeToken}` },
    });
    expect(after.status).toBe(401);
  });
});

describe('owner-scoped machine rename', () => {
  it('updates display_name while preserving a deprecated legacy ref_name', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);
    const controlledId = `ctl_${hex(8)}`;
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, ref_name, display_name, os, node_id)
       VALUES ($1,$2,'controlled',$3,'offline',$4,$5,true,'stable-ref','Old name','linux',$6)`,
      [controlledId, userId, sha256(hex(16)), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );

    const response = await app.request(`/api/machines/${controlledId}/display-name`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${owner.accountToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ displayName: '  Office PC  ' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, displayName: 'Office PC' });
    expect(await db.queryOne<{ display_name: string; ref_name: string }>(
      'SELECT display_name, ref_name FROM servers WHERE id = $1',
      [controlledId],
    )).toEqual({ display_name: 'Office PC', ref_name: 'stable-ref' });
  });

  it('rejects invalid names and machines owned by another account', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    const otherUserId = `u_${hex(4)}`;
    await createUser(db, userId);
    await createUser(db, otherUserId);
    const owner = await fullCredential(userId);
    const otherOwner = await fullCredential(otherUserId);
    const controlledId = `ctl_${hex(8)}`;
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, ref_name, display_name, os, node_id)
       VALUES ($1,$2,'controlled',$3,'offline',$4,$5,true,'stable-ref','Old name','linux',$6)`,
      [controlledId, userId, sha256(hex(16)), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );
    const headers = {
      authorization: `Bearer ${owner.accountToken}`,
      'content-type': 'application/json',
    };

    for (const displayName of ['   ', `bad\u202ename`, 'x'.repeat(121)]) {
      const response = await app.request(`/api/machines/${controlledId}/display-name`, {
        method: 'POST', headers, body: JSON.stringify({ displayName }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: MACHINE_REASONS.INVALID_DISPLAY_NAME });
    }

    const denied = await app.request(`/api/machines/${controlledId}/display-name`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${otherOwner.accountToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Hijacked' }),
    });
    expect(denied.status).toBe(404);
    expect(await db.queryOne<{ display_name: string }>('SELECT display_name FROM servers WHERE id = $1', [controlledId]))
      .toEqual({ display_name: 'Old name' });
  });
});

describe('auto unlock capability gate', () => {
  it('requests a rebalance for authorized maintenance when the node is online on another Pod', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);
    const id = `ctl_${hex(8)}`;
    await createServer(db, id, userId, 'controlled', sha256(hex(16)), undefined, NODE_ROLE.CONTROLLED);
    await db.execute(
      'UPDATE servers SET status = $2, last_heartbeat_at = $3, controlled_capabilities = $4, daemon_version = $5 WHERE id = $1',
      [id, 'online', Date.now(), JSON.stringify([
        CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY, REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY,
      ]), process.env.APP_VERSION ?? null],
    );
    const rebalance = vi.spyOn(daemonPodRebalancer, 'requestDaemonRebalance');
    try {
      for (const route of ['auto-unlock', 'remote-desktop-permissions', 'remote-desktop-worker', 'remote-desktop-worker/refresh']) {
        rebalance.mockClear();
        const response = await app.request(`/api/machines/${id}/${route}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${owner.accountToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ secret: null }),
        });
        expect(response.status, route).toBe(503);
        expect(await response.json()).toEqual({ error: 'node_offline' });
        expect(rebalance).toHaveBeenCalledExactlyOnceWith(id, db);
      }
    } finally {
      rebalance.mockRestore();
      WsBridge.getAll().delete(id);
    }
  });

  it('refuses a node that never advertised auto unlock instead of waiting it out', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);
    const controlledId = `ctl_${hex(8)}`;
    // Advertises remote desktop but not auto unlock: an older Windows build.
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, ref_name, display_name, os, controlled_capabilities, node_id)
       VALUES ($1,$2,'controlled',$3,'online',$4,$5,true,'win-ref','Win box','win',$6,$7)`,
      [controlledId, userId, sha256(hex(16)), Date.now(), NODE_ROLE.CONTROLLED,
        JSON.stringify([REMOTE_DESKTOP_CAPABILITY]), generateControlledNodeId()],
    );

    const started = Date.now();
    const response = await app.request(`/api/machines/${controlledId}/auto-unlock`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${owner.accountToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ secret: 'hunter2' }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: CONTROLLED_NODE_AUTO_UNLOCK_ERROR.UNSUPPORTED_PLATFORM,
    });
    // Refused on the spot, not after the node-reply timeout.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await db.queryOne<{ auto_unlock_configured: boolean }>(
      'SELECT auto_unlock_configured FROM servers WHERE id = $1',
      [controlledId],
    )).toEqual({ auto_unlock_configured: false });
  });
});

describe('remote desktop worker quick install', () => {
  it('dispatches only for an owned, fresh Windows node that advertised repair support', async () => {
    const originalAppVersion = process.env.APP_VERSION;
    process.env.APP_VERSION = '2026.8.4000-dev.1';
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    const otherUserId = `u_${hex(4)}`;
    await createUser(db, userId);
    await createUser(db, otherUserId);
    const owner = await fullCredential(userId);
    const other = await fullCredential(otherUserId);
    const controlledId = `ctl_${hex(8)}`;
    await db.execute(
      `INSERT INTO servers
         (id, user_id, name, token_hash, status, last_heartbeat_at, created_at,
          node_role, exec_enabled, ref_name, display_name, os, daemon_version, controlled_capabilities, node_id)
       VALUES ($1,$2,'controlled',$3,'online',$4,$4,$5,true,'win-ref','Win box','win','2026.8.4000-dev.1',$6,$7)`,
      [controlledId, userId, sha256(hex(16)), Date.now(), NODE_ROLE.CONTROLLED,
        JSON.stringify([REMOTE_DESKTOP_INSTALLABLE_CAPABILITY]), generateControlledNodeId()],
    );
    const bridge = WsBridge.get(controlledId);
    const install = vi.spyOn(bridge, 'tryInstallControlledNodeRemoteDesktopWorker')
      .mockReturnValue('sent');
    try {
      const headers = {
      authorization: `Bearer ${owner.accountToken}`,
      };
      const response = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ ok: true });
      expect(install).toHaveBeenCalledWith(bridge.daemonConnectionGeneration());

      // Concurrent click while node already advertises REMOTE_DESKTOP_CONFIGURING_CAPABILITY
      // returns idempotent 202 { ok: true, configuring: true } ONLY when the live connection agrees.
      await db.execute(
        'UPDATE servers SET controlled_capabilities = $2 WHERE id = $1',
        [controlledId, JSON.stringify([REMOTE_DESKTOP_CONFIGURING_CAPABILITY])],
      );
      install.mockReturnValueOnce('already_configuring');
      const configuringResp = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(configuringResp.status).toBe(202);
      expect(await configuringResp.json()).toEqual({ ok: true, configuring: true });
      expect(install).toHaveBeenCalledTimes(2);

      // Reverse race 1: DB snapshot still says configuring, but live connection already reverted to installable.
      install.mockReturnValueOnce('sent');
      const revertedToInstallableResp = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(revertedToInstallableResp.status).toBe(202);
      expect(await revertedToInstallableResp.json()).toEqual({ ok: true });

      // Reverse race 2: DB snapshot still says configuring, but live connection is offline -> 503 (never masked as 202).
      install.mockReturnValueOnce('offline');
      const offlineBridgeResp = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(offlineBridgeResp.status).toBe(503);
      expect(await offlineBridgeResp.json()).toEqual({ error: 'node_offline' });

      // Reverse race 3: DB snapshot still says configuring, but live connection already finished/is not installable -> 409.
      install.mockReturnValueOnce('not_installable');
      const finishedBridgeResp = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(finishedBridgeResp.status).toBe(409);
      expect(await finishedBridgeResp.json()).toEqual({ error: 'remote_desktop_worker_not_installable' });

      // Bridge live generation flip to configuring (DB snapshot still installable) also returns 202.
      await db.execute(
        'UPDATE servers SET controlled_capabilities = $2 WHERE id = $1',
        [controlledId, JSON.stringify([REMOTE_DESKTOP_INSTALLABLE_CAPABILITY])],
      );
      install.mockReturnValueOnce('already_configuring');
      const raceResp = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(raceResp.status).toBe(202);
      expect(await raceResp.json()).toEqual({ ok: true, configuring: true });
      expect(install).toHaveBeenCalledTimes(6);

      const denied = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST',
        headers: {
        authorization: `Bearer ${other.accountToken}`,
        },
      });
      expect(denied.status).toBe(404);

      await db.execute(
        'UPDATE servers SET controlled_capabilities = $2 WHERE id = $1',
        [controlledId, JSON.stringify([REMOTE_DESKTOP_CAPABILITY])],
      );
      install.mockReturnValueOnce('not_installable');
      const unsupported = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(unsupported.status).toBe(409);
      expect(install).toHaveBeenCalledTimes(7);

      await db.execute(
        'UPDATE servers SET controlled_capabilities = $2, daemon_version = $3 WHERE id = $1',
        [controlledId, JSON.stringify([REMOTE_DESKTOP_INSTALLABLE_CAPABILITY]), '2026.8.3999-dev.1'],
      );
      const updating = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(updating.status).toBe(409);
      expect(await updating.json()).toEqual({ error: 'node_update_pending' });
      expect(install).toHaveBeenCalledTimes(7);
    } finally {
      install.mockRestore();
      if (originalAppVersion === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = originalAppVersion;
    }
  });

  it('still dispatches when a stale READY capability coexists with installable', async () => {
    const originalAppVersion = process.env.APP_VERSION;
    process.env.APP_VERSION = '2026.8.4000-dev.1';
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);
    const controlledId = `ctl_${hex(8)}`;
    await db.execute(
      `INSERT INTO servers
         (id, user_id, name, token_hash, status, last_heartbeat_at, created_at,
          node_role, exec_enabled, ref_name, display_name, os, daemon_version, controlled_capabilities, node_id)
       VALUES ($1,$2,'controlled',$3,$4,$5,$5,$6,true,'linux-ref','Linux box','linux','2026.8.4000-dev.1',$7,$8)`,
      [controlledId, userId, sha256(hex(16)), 'online', Date.now(), NODE_ROLE.CONTROLLED,
        JSON.stringify([REMOTE_DESKTOP_INSTALLABLE_CAPABILITY, REMOTE_DESKTOP_CAPABILITY]),
        generateControlledNodeId()],
    );
    const bridge = WsBridge.get(controlledId);
    const install = vi.spyOn(bridge, 'tryInstallControlledNodeRemoteDesktopWorker')
      .mockReturnValue('sent');
    try {
      const response = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST',
        headers: {
        authorization: `Bearer ${owner.accountToken}`,
        },
      });
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ ok: true });
      expect(install).toHaveBeenCalledWith(bridge.daemonConnectionGeneration());
    } finally {
      install.mockRestore();
      if (originalAppVersion === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = originalAppVersion;
    }
  });

  it('dispatches an independent worker refresh only to an owned online capable node', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    const otherUserId = `u_${hex(4)}`;
    await createUser(db, userId);
    await createUser(db, otherUserId);
    const owner = await fullCredential(userId);
    const other = await fullCredential(otherUserId);
    const controlledId = `ctl_${hex(8)}`;
    const heartbeat = Date.now();
    await db.execute(
      `INSERT INTO servers
         (id, user_id, name, token_hash, status, last_heartbeat_at, created_at,
          node_role, exec_enabled, ref_name, display_name, os, daemon_version, controlled_capabilities, node_id)
       VALUES ($1,$2,'controlled',$3,'online',$4,$4,$5,true,'win-ref','Win box','win','2026.10.5427-dev.5876',$6,$7)`,
      [controlledId, userId, sha256(hex(16)), heartbeat, NODE_ROLE.CONTROLLED,
        JSON.stringify([REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY]), generateControlledNodeId()],
    );
    const bridge = WsBridge.get(controlledId);
    const refresh = vi.spyOn(bridge, 'tryRefreshControlledNodeRemoteDesktopWorker')
      .mockReturnValue('sent');
    try {
      const headers = {
      authorization: `Bearer ${owner.accountToken}`,
      };
      const response = await app.request(`/api/machines/${controlledId}/remote-desktop-worker/refresh`, {
        method: 'POST', headers,
      });
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ ok: true });
      expect(refresh).toHaveBeenCalledWith(bridge.daemonConnectionGeneration());

      const denied = await app.request(`/api/machines/${controlledId}/remote-desktop-worker/refresh`, {
        method: 'POST',
        headers: {
        authorization: `Bearer ${other.accountToken}`,
        },
      });
      expect(denied.status).toBe(404);

      await db.execute(
        'UPDATE servers SET controlled_capabilities = $2 WHERE id = $1',
        [controlledId, JSON.stringify([])],
      );
      const unsupported = await app.request(`/api/machines/${controlledId}/remote-desktop-worker/refresh`, {
        method: 'POST', headers,
      });
      expect(unsupported.status).toBe(409);
      expect(await unsupported.json()).toEqual({ error: 'remote_desktop_worker_refresh_unsupported' });

      await db.execute(
        'UPDATE servers SET controlled_capabilities = $2, status = $3 WHERE id = $1',
        [controlledId, JSON.stringify([REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY]), 'offline'],
      );
      const offline = await app.request(`/api/machines/${controlledId}/remote-desktop-worker/refresh`, {
        method: 'POST', headers,
      });
      expect(offline.status).toBe(503);
      expect(await offline.json()).toEqual({ error: 'node_offline' });
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      refresh.mockRestore();
    }
  });

  it('backfills DB capabilities from stale configuring on next heartbeat after a single auth write failure and ignores stale configuring on POST', async () => {
    const originalAppVersion = process.env.APP_VERSION;
    process.env.APP_VERSION = '2026.8.4000-dev.1';
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);
    const controlledId = `ctl_${hex(8)}`;
    const nodeToken = hex(16);
    const now = Date.now();
    await db.execute(
      `INSERT INTO servers
         (id, user_id, name, token_hash, status, last_heartbeat_at, created_at,
          node_role, exec_enabled, ref_name, display_name, os, daemon_version, controlled_capabilities, node_id)
       VALUES ($1,$2,'controlled',$3,'online',$4,$4,$5,true,'ctl-ref','Ctl box','linux','2026.8.4000-dev.1',$6,$7)`,
      [controlledId, userId, sha256(nodeToken), now, NODE_ROLE.CONTROLLED,
        JSON.stringify([REMOTE_DESKTOP_CONFIGURING_CAPABILITY]), generateControlledNodeId()],
    );

    const bridge = WsBridge.get(controlledId);
    const ws = new EventEmitter() as EventEmitter & {
      readyState: number;
      sentStrings: string[];
      send(data: string): void;
      close(): void;
      terminate(): void;
    };
    ws.readyState = 1; // WebSocket.OPEN
    ws.sentStrings = [];
    ws.send = (data: string) => {
      ws.sentStrings.push(data);
    };
    ws.close = () => {
      ws.readyState = 3;
      ws.emit('close');
    };
    ws.terminate = () => ws.close();

    let capUpdateAttempts = 0;
    const flakyDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return async (sql: string, params?: unknown[]) => {
            if (sql.includes('UPDATE servers') && sql.includes('controlled_capabilities')) {
              capUpdateAttempts += 1;
              if (capUpdateAttempts === 1) {
                throw new Error('simulated single auth capability write failure');
              }
            }
            return target.execute(sql, params);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Database;

    bridge.handleDaemonConnection(ws as never, flakyDb, {} as never);
    try {
      ws.emit('message', Buffer.from(JSON.stringify({
        type: 'auth',
        serverId: controlledId,
        token: nodeToken,
        daemonVersion: '2026.8.4000-dev.1',
        capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY],
      })));
      await vi.waitFor(() => {
        expect(bridge.isDaemonConnected()).toBe(true);
        expect(capUpdateAttempts).toBe(1);
      }, { timeout: 5_000 });

      // Stale DB still holds configuring after the failed auth write.
      const beforeHb = await db.queryOne<{ controlled_capabilities: string | string[] }>(
        'SELECT controlled_capabilities FROM servers WHERE id = $1',
        [controlledId],
      );
      const beforeCaps = typeof beforeHb?.controlled_capabilities === 'string'
        ? JSON.parse(beforeHb.controlled_capabilities)
        : beforeHb?.controlled_capabilities;
      expect(beforeCaps).toEqual([REMOTE_DESKTOP_CONFIGURING_CAPABILITY]);

      // Route must NOT return configuring 202 from stale DB — live bridge dispatches retry install ('sent').
      const headers = { authorization: `Bearer ${owner.accountToken}` };
      const retryResp = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(retryResp.status).toBe(202);
      expect(await retryResp.json()).toEqual({ ok: true });
      expect(ws.sentStrings.some((s) => JSON.parse(s).type === REMOTE_DESKTOP_INSTALL_MSG.REQUEST)).toBe(true);

      // Plain heartbeat (no capabilities field) backfills Postgres controlled_capabilities to INSTALLABLE.
      ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', seq: 1 })));
      await vi.waitFor(async () => {
        const afterHb = await db.queryOne<{ controlled_capabilities: string | string[] }>(
          'SELECT controlled_capabilities FROM servers WHERE id = $1',
          [controlledId],
        );
        const afterCaps = typeof afterHb?.controlled_capabilities === 'string'
          ? JSON.parse(afterHb.controlled_capabilities)
          : afterHb?.controlled_capabilities;
        expect(afterCaps).toEqual([REMOTE_DESKTOP_INSTALLABLE_CAPABILITY]);
      }, { timeout: 5_000 });
      expect(capUpdateAttempts).toBe(2);
    } finally {
      ws.close();
      if (originalAppVersion === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = originalAppVersion;
    }
  });

  it('honors live configuring or not_installable bridge state even when DB still holds stale READY or empty capabilities', async () => {
    const originalAppVersion = process.env.APP_VERSION;
    process.env.APP_VERSION = '2026.8.4000-dev.1';
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);
    const headers = { authorization: `Bearer ${owner.accountToken}` };
    const controlledId = `ctl_${hex(8)}`;
    const nodeToken = hex(16);
    const now = Date.now();
    await db.execute(
      `INSERT INTO servers
         (id, user_id, name, token_hash, status, last_heartbeat_at, created_at,
          node_role, exec_enabled, ref_name, display_name, os, daemon_version, controlled_capabilities, node_id)
       VALUES ($1,$2,'controlled',$3,'online',$4,$4,$5,true,'ctl-stale','Ctl stale','linux','2026.8.4000-dev.1',$6,$7)`,
      [controlledId, userId, sha256(nodeToken), now, NODE_ROLE.CONTROLLED,
        JSON.stringify([REMOTE_DESKTOP_CAPABILITY]), generateControlledNodeId()],
    );

    const bridge = WsBridge.get(controlledId);
    const makeWs = () => {
      const sock = new EventEmitter() as EventEmitter & {
        readyState: number;
        sentStrings: string[];
        send(data: string): void;
        close(): void;
        terminate(): void;
      };
      sock.readyState = 1;
      sock.sentStrings = [];
      sock.send = (data: string) => { sock.sentStrings.push(data); };
      sock.close = () => { sock.readyState = 3; sock.emit('close'); };
      sock.terminate = () => sock.close();
      return sock;
    };

    const configuringWs = makeWs();
    const readyWs = makeWs();
    const readOnlyDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return async (sql: string, params?: unknown[]) => {
            if (sql.includes('UPDATE servers') && sql.includes('controlled_capabilities')) {
              throw new Error('simulated delayed capability write');
            }
            return target.execute(sql, params);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Database;

    try {
      const configuringAuthenticated = vi.fn();
      bridge.handleDaemonConnection(configuringWs as never, readOnlyDb, {} as never, configuringAuthenticated);
      configuringWs.emit('message', Buffer.from(JSON.stringify({
        type: 'auth',
        serverId: controlledId,
        token: nodeToken,
        daemonVersion: '2026.8.4000-dev.1',
        capabilities: [REMOTE_DESKTOP_CONFIGURING_CAPABILITY],
      })));
      await vi.waitFor(() => expect(configuringAuthenticated).toHaveBeenCalledOnce(), { timeout: 5_000 });

      // DB still holds stale READY, then empty [] — live bridge is CONFIGURING -> must return 202 without sending REQUEST.
      const staleReadyResp = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(staleReadyResp.status).toBe(202);
      expect(await staleReadyResp.json()).toEqual({ ok: true, configuring: true });
      expect(configuringWs.sentStrings.some((s) => JSON.parse(s).type === REMOTE_DESKTOP_INSTALL_MSG.REQUEST)).toBe(false);

      await db.execute(
        'UPDATE servers SET controlled_capabilities = $2 WHERE id = $1',
        [controlledId, JSON.stringify([])],
      );
      const staleEmptyResp = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(staleEmptyResp.status).toBe(202);
      expect(await staleEmptyResp.json()).toEqual({ ok: true, configuring: true });
      expect(configuringWs.sentStrings.some((s) => JSON.parse(s).type === REMOTE_DESKTOP_INSTALL_MSG.REQUEST)).toBe(false);
      configuringWs.close();

      // Wait for the close handler's offline write before resetting presence for the fresh socket.
      await vi.waitFor(async () => {
        const row = await db.queryOne<{ status: string }>('SELECT status FROM servers WHERE id = $1', [controlledId]);
        expect(row?.status).toBe('offline');
      }, { timeout: 5_000 });
      await db.execute(
        'UPDATE servers SET status = $2, last_heartbeat_at = $3 WHERE id = $1',
        [controlledId, 'online', Date.now()],
      );

      // When live bridge also reports READY/unsupported (not_installable), route returns 409.
      const readyAuthenticated = vi.fn();
      bridge.handleDaemonConnection(readyWs as never, readOnlyDb, {} as never, readyAuthenticated);
      readyWs.emit('message', Buffer.from(JSON.stringify({
        type: 'auth',
        serverId: controlledId,
        token: nodeToken,
        daemonVersion: '2026.8.4000-dev.1',
        capabilities: [REMOTE_DESKTOP_CAPABILITY],
      })));
      await vi.waitFor(() => expect(readyAuthenticated).toHaveBeenCalledOnce(), { timeout: 5_000 });

      const notInstallableResp = await app.request(`/api/machines/${controlledId}/remote-desktop-worker`, {
        method: 'POST', headers,
      });
      expect(notInstallableResp.status).toBe(409);
      expect(await notInstallableResp.json()).toEqual({ error: 'remote_desktop_worker_not_installable' });
      expect(readyWs.sentStrings.some((s) => JSON.parse(s).type === REMOTE_DESKTOP_INSTALL_MSG.REQUEST)).toBe(false);
    } finally {
      if (readyWs.readyState === 1) readyWs.close();
      if (configuringWs.readyState === 1) configuringWs.close();
      if (originalAppVersion === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = originalAppVersion;
    }
  });
});

describe('owner-scoped machine listing (DB presence)', () => {
  it('returns an empty list when the owner has zero controlled machines', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);

    const response = await app.request('/api/machines', { headers: { 'X-Server-Id': owner.serverId, authorization: `Bearer ${owner.token}` } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ machines: [] });
  });

  it('lists the owner controlled machines (offline by default) and hides other accounts', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    const otherId = `u_${hex(4)}`;
    await createUser(db, userId);
    await createUser(db, otherId);
    const owner = await fullCredential(userId);
    const other = await fullCredential(otherId);
    const code = `tok_${hex(6)}`;
    await seedV2Enrollment(code, userId);
    const redeem = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: code, installId: 'i1', nodeTokenHash: sha256(hex(16)), hostname: 'mybox', os: 'linux', arch: 'x64' }),
    });
    const controlledId = (await redeem.json() as { serverId: string }).serverId;
    await db.execute(
      'UPDATE servers SET controlled_capabilities = $2::jsonb WHERE id = $1',
      [controlledId, JSON.stringify([REMOTE_DESKTOP_CAPABILITY])],
    );

    const browser = await app.request('/api/machines', {
      headers: { authorization: `Bearer ${signJwt({ sub: userId, type: 'web' }, JWT_KEY, 3_600)}` },
    });
    expect(browser.status).toBe(200);
    const browserList = (await browser.json() as { machines: { capabilities?: string[]; accessRole?: string }[] }).machines;
    expect(browserList[0]?.capabilities).toEqual([REMOTE_DESKTOP_CAPABILITY]);
    expect(browserList[0]?.accessRole).toBe('owner');

    const mine = await app.request('/api/machines', { headers: { 'X-Server-Id': owner.serverId, authorization: `Bearer ${owner.token}` } });
    expect(mine.status).toBe(200);
    const list = (await mine.json() as { machines: { serverId: string; online: boolean; execEnabled: boolean; os?: string; nodeRole: string; accessRole?: string }[] }).machines;
    expect(list.length).toBe(1);
    expect(list[0].online).toBe(false); // no heartbeat yet
    expect(list[0].execEnabled).toBe(true); // newly enrolled controlled nodes default to execution enabled (migration 130)
    expect(list[0].nodeRole).toBe(NODE_ROLE.CONTROLLED);
    expect(list[0].os).toBe('linux');
    expect(list[0]).not.toHaveProperty('accessRole'); // rolling-upgrade compatibility with strict old daemons
    expect(list[0]).not.toHaveProperty('capabilities');

    const theirs = await app.request('/api/machines', { headers: { 'X-Server-Id': other.serverId, authorization: `Bearer ${other.token}` } });
    expect(((await theirs.json() as { machines: unknown[] }).machines).length).toBe(0);
  });

  it('projects and decodes mixed legacy + post-migration aliases while routing only by canonical nodeId or a non-empty legacy alias', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);

    const redeemNode = async (installId: string, hostname: string): Promise<{ serverId: string; nodeId: string }> => {
      const code = `tok_${hex(6)}`;
      await seedV2Enrollment(code, userId);
      const response = await app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          enrollToken: code,
          installId,
          nodeTokenHash: sha256(hex(16)),
          hostname,
          os: 'linux',
          arch: 'x64',
        }),
      });
      expect(response.status).toBe(200);
      return await response.json() as { serverId: string; nodeId: string };
    };

    const postMigration = await redeemNode('post-migration', 'new-hostname');
    const legacy = await redeemNode('legacy-install', 'old-hostname');
    await db.execute('UPDATE servers SET ref_name = $2 WHERE id = $1', [legacy.serverId, 'legacy-node']);
    // New nodes start with execution OFF; the owner switches it on for the devices they mean to run commands on.
    await db.execute('UPDATE servers SET exec_enabled = true WHERE id = ANY($1::text[])', [[postMigration.serverId, legacy.serverId]]);

    const fetchFromApp = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      return app.request(`${url.pathname}${url.search}`, init);
    }) as typeof fetch;
    const exec = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://control-plane.test', ...owner }),
      listMachines: (options) => decodeMachineList({ ...options, fetchImpl: fetchFromApp }),
      execRemote: exec,
    });

    await expect(deps.listMachines({ includeOffline: true })).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ name: postMigration.nodeId }),
      expect.objectContaining({ name: legacy.nodeId }),
    ]));
    expect(await deps.execRemote({ machine: postMigration.nodeId, command: 'canonical' }))
      .toMatchObject({ outcome: 'completed' });
    expect(exec).toHaveBeenLastCalledWith(expect.objectContaining({ targetServerId: postMigration.serverId }));
    expect(await deps.execRemote({ machine: 'legacy-node', command: 'legacy' }))
      .toMatchObject({ outcome: 'completed' });
    expect(exec).toHaveBeenLastCalledWith(expect.objectContaining({ targetServerId: legacy.serverId }));
    expect(await deps.execRemote({ machine: '', command: 'must-not-dispatch' }))
      .toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('returns exactly max owner machines with canonical OS and role', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);
    const now = Date.now();
    const idPrefix = `ctl_${hex(8)}`;
    const tokenSeed = hex(16);
    const nodeIdBase = 3_000_000_000 + (parseInt(hex(3), 16) % 90_000) * 10_000;
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, ref_name, display_name, os, node_id)
       SELECT $1 || '_' || i::text, $2, 'ctl-' || lpad(i::text, 4, '0'),
              md5($3 || ':a:' || i::text) || md5($3 || ':b:' || i::text),
              'offline', $4, $5, true,
              $1 || '_' || i::text, $1 || '_' || i::text,
              CASE WHEN i = 0 THEN 'plan9' ELSE 'mac' END,
              ($6::bigint + i)::text
       FROM generate_series(0, $7::int - 1) AS i`,
      [idPrefix, userId, tokenSeed, now, NODE_ROLE.CONTROLLED, nodeIdBase, MACHINE_LIST_MAX_ITEMS],
    );
    const response = await app.request('/api/machines', { headers: { 'X-Server-Id': owner.serverId, authorization: `Bearer ${owner.token}` } });
    expect(response.status).toBe(200);
    const machines = (await response.json() as { machines: { os?: string; nodeRole: string }[] }).machines;
    expect(machines).toHaveLength(MACHINE_LIST_MAX_ITEMS);
    expect(machines.every((machine) => machine.nodeRole === NODE_ROLE.CONTROLLED)).toBe(true);
    expect(machines[0]).not.toHaveProperty('os');
    expect(machines[1].os).toBe('mac');
  });

  it('gracefully truncates to max with online nodes prioritized when owner machine listing exceeds max', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const owner = await fullCredential(userId);
    const now = Date.now();
    const idPrefix = `ctl_${hex(8)}`;
    const tokenSeed = hex(16);
    const nodeIdBase = 3_500_000_000 + (parseInt(hex(3), 16) % 45_000) * 10_000;
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, last_heartbeat_at, created_at, node_role, exec_enabled, ref_name, display_name, os, node_id)
       SELECT $1 || '_' || i::text, $2,
              CASE WHEN i = $7::int - 1 THEN 'zzz-online-' || lpad(i::text, 4, '0') ELSE 'ctl-over-' || lpad(i::text, 4, '0') END,
              md5($3 || ':a:' || i::text) || md5($3 || ':b:' || i::text),
              CASE WHEN i = $7::int - 1 THEN 'online' ELSE 'offline' END,
              $4, $4, $5, true,
              $1 || '_' || i::text,
              CASE WHEN i = $7::int - 1 THEN 'zzz-online-' || lpad(i::text, 4, '0') ELSE 'ctl-over-' || lpad(i::text, 4, '0') END,
              'linux',
              ($6::bigint + i)::text
       FROM generate_series(0, $7::int - 1) AS i`,
      [idPrefix, userId, tokenSeed, now, NODE_ROLE.CONTROLLED, nodeIdBase, MACHINE_LIST_MAX_ITEMS + 1],
    );
    const daemonRes = await app.request('/api/machines', { headers: { 'X-Server-Id': owner.serverId, authorization: `Bearer ${owner.token}` } });
    expect(daemonRes.status).toBe(200);
    const daemonBody = await daemonRes.json() as { machines: { displayName: string; online: boolean }[] };
    expect(Object.keys(daemonBody)).toEqual(['machines']);
    expect(daemonBody.machines).toHaveLength(MACHINE_LIST_MAX_ITEMS);
    expect(daemonBody.machines[0]!.displayName).toMatch(/^zzz-online-/);
    expect(daemonBody.machines[0]!.online).toBe(true);

    const uiRes = await app.request('/api/machines', { headers: { authorization: `Bearer ${signJwt({ sub: userId, type: 'web' }, JWT_KEY, 3_600)}` } });
    expect(uiRes.status).toBe(200);
    const uiBody = await uiRes.json() as { machines: { displayName: string; online: boolean }[]; truncated?: boolean; maxItems?: number };
    expect(uiBody.truncated).toBe(true);
    expect(uiBody.maxItems).toBe(MACHINE_LIST_MAX_ITEMS);
    expect(uiBody.machines).toHaveLength(MACHINE_LIST_MAX_ITEMS);
    expect(uiBody.machines[0]!.displayName).toMatch(/^zzz-online-/);
  });
});


/**
 * Daemon-token routes must not answer a controlled node.
 *
 * These routes cannot use `requireAuth()`, because their caller holds a server
 * token rather than a browser session. Each therefore used to resolve the token
 * itself, and in doing so skipped the two checks `requireAuth()` performs: the
 * node's role, and whether the credential was revoked.
 *
 * The consequence was concrete. A controlled node — a machine whose entire
 * contract is that it can be controlled and controls nothing — could read and
 * write its OWNER'S account-scoped memory, because those handlers scope their
 * queries by `user_id`, not by server. Revoking the machine did not stop it.
 */
describe('daemon-token routes reject controlled nodes', () => {
  /** Enrol a real controlled node and return the credential it would hold. */
  async function controlledCredential(userId: string): Promise<{ serverId: string; token: string }> {
    const app = buildApp();
    const code = `tok_${hex(6)}`;
    await seedV2Enrollment(code, userId);
    const nodeToken = hex(16);
    const r = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2, enrollToken: code, installId: `i_${hex(4)}`,
        nodeTokenHash: sha256(nodeToken), hostname: 'h', os: 'linux', arch: 'x64',
      }),
    });
    expect(r.status).toBe(200);
    const { serverId } = await r.json() as { serverId: string };
    return { serverId, token: nodeToken };
  }

  /** Every daemon-token route, with a body valid enough to reach the guard. */
  function daemonRoutes(serverId: string): { name: string; path: string; method: string; body?: unknown }[] {
    return [
      { name: 'owner-private search (read account memory)', method: 'POST', path: `/api/server/${serverId}/shared-context/owner-private/search`, body: { query: '', limit: 100 } },
      { name: 'owner-private write (poison account memory)', method: 'POST', path: `/api/server/${serverId}/shared-context/owner-private`, body: { records: [] } },
      { name: 'processed projections', method: 'POST', path: `/api/server/${serverId}/shared-context/processed`, body: { projections: [] } },
      { name: 'runtime config', method: 'GET', path: `/api/server/${serverId}/shared-context/runtime-config/daemon` },
      { name: 'supervision defaults', method: 'GET', path: `/api/server/${serverId}/supervision/user-defaults/daemon` },
      { name: 'create channel binding', method: 'POST', path: `/api/server/${serverId}/bindings`, body: {} },
      { name: 'delete channel binding', method: 'DELETE', path: `/api/server/${serverId}/bindings`, body: {} },
      { name: 'authored bindings', method: 'POST', path: `/api/server/${serverId}/shared-context/authored-bindings`, body: {} },
      { name: 'resolve namespace', method: 'POST', path: `/api/server/${serverId}/shared-context/resolve-namespace`, body: {} },
    ];
  }

  function call(app: ReturnType<typeof buildApp>, route: { path: string; method: string; body?: unknown }, token: string): Promise<Response> {
    return app.request(route.path, {
      method: route.method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(route.body === undefined ? {} : { body: JSON.stringify(route.body) }),
    });
  }

  it('refuses every account-scoped daemon route with controlled_node', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const node = await controlledCredential(userId);

    for (const route of daemonRoutes(node.serverId)) {
      const res = await call(app, route, node.token);
      expect(res.status, `${route.name} must be forbidden`).toBe(403);
      const body = await res.json() as { reason?: string };
      expect(body.reason, `${route.name} must say why`).toBe(NODE_ROLE_REFUSAL.CONTROLLED_NODE);
    }
  });

  it('does not leak owner memory to a controlled node through an empty query', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const secret = `SECRET-${hex(8)}`;
    await db.execute(
      `INSERT INTO owner_private_memories (id, owner_user_id, kind, origin, text, fingerprint, created_at, updated_at)
       VALUES ($1, $2, 'note', 'agent', $3, $4, $5, $5)`,
      [hex(8), userId, secret, hex(16), Date.now()],
    ).catch(() => { /* column set varies by migration; the assertion below is what matters */ });

    const node = await controlledCredential(userId);
    // An empty query skipped the ILIKE and enumerated the whole store.
    const res = await app.request(`/api/server/${node.serverId}/shared-context/owner-private/search`, {
      method: 'POST',
      headers: { authorization: `Bearer ${node.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: '', limit: 100 }),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(secret);
  });

  it('serves only proven full-daemon routes and denies unused owner-private routes', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const full = await fullCredential(userId);

    for (const route of daemonRoutes(full.serverId)) {
      const res = await call(app, route, full.token);
      if (route.path.includes('/owner-private')) {
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ reason: DAEMON_TOKEN_ROUTE_NOT_ALLOWED });
      } else {
        // Payload validation may still reject a stub body; admission must not.
        expect(res.status, `${route.name} must not be role-forbidden for a full daemon`).not.toBe(403);
        expect(res.status, `${route.name} must authenticate a full daemon`).not.toBe(401);
      }
    }
  });

  it('lets a controlled node heartbeat, because that touches only its own row', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const node = await controlledCredential(userId);
    const res = await app.request(`/api/server/${node.serverId}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${node.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ daemonVersion: '1.2.3' }),
    });
    expect(res.status).toBe(200);
  });

  it('supports read-only probeOnly heartbeat checks without flipping an offline node online', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const node = await controlledCredential(userId);
    await db.execute("UPDATE servers SET status = 'offline', last_heartbeat_at = NULL WHERE id = $1", [node.serverId]);

    const probe = await app.request(`/api/server/${node.serverId}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${node.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ probeOnly: true }),
    });
    expect(probe.status).toBe(200);
    expect(await probe.json()).toEqual({ ok: true, probeOnly: true });
    const afterValidProbe = await db.queryOne<{ status: string; last_heartbeat_at: number | null }>(
      'SELECT status, last_heartbeat_at FROM servers WHERE id = $1',
      [node.serverId],
    );
    expect(afterValidProbe).toEqual({ status: 'offline', last_heartbeat_at: null });

    await db.execute('UPDATE servers SET revoked_at = $1 WHERE id = $2', [Date.now(), node.serverId]);
    const revokedProbe = await app.request(`/api/server/${node.serverId}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${node.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ probeOnly: true }),
    });
    expect(revokedProbe.status).toBe(401);
  });

  it('rejects a revoked full daemon, which these routes never used to check', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const full = await fullCredential(userId);
    await db.execute('UPDATE servers SET revoked_at = $1 WHERE id = $2', [Date.now(), full.serverId]);

    for (const route of daemonRoutes(full.serverId)) {
      const res = await call(app, route, full.token);
      expect(res.status, `${route.name} must reject a revoked credential`).toBe(401);
    }
    const beat = await app.request(`/api/server/${full.serverId}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${full.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(beat.status).toBe(401);
  });

  it('rejects a token that addresses a server it does not own', async () => {
    const app = buildApp();
    const userA = `u_${hex(4)}`;
    const userB = `u_${hex(4)}`;
    await createUser(db, userA);
    await createUser(db, userB);
    const a = await fullCredential(userA);
    const b = await fullCredential(userB);

    const res = await app.request(`/api/server/${b.serverId}/shared-context/owner-private/search`, {
      method: 'POST',
      headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: '', limit: 10 }),
    });
    expect(res.status).toBe(401);
  });
});


/**
 * `POST /api/bind/verify` — found by audit, not by the original inventory.
 *
 * This route was missed because it does not contain a raw
 * `FROM servers WHERE token_hash`: it loads the row with `getServerById()` and
 * compares the hash in TypeScript, so a grep for the SQL shape cannot see it.
 * It accepted a controlled node's token, accepted a revoked credential, and
 * returned the owner's `user_id` to anyone holding a machine token.
 *
 * The lesson the tests encode: authorization coverage must be driven by "which
 * routes accept a daemon token", not by "which routes contain a known query".
 */
describe('POST /api/bind/verify enforces role and revocation', () => {
  async function controlledCredential(userId: string): Promise<{ serverId: string; token: string }> {
    const app = buildApp();
    const code = `tok_${hex(6)}`;
    await seedV2Enrollment(code, userId);
    const nodeToken = hex(16);
    const r = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2, enrollToken: code, installId: `i_${hex(4)}`,
        nodeTokenHash: sha256(nodeToken), hostname: 'h', os: 'linux', arch: 'x64',
      }),
    });
    const { serverId } = await r.json() as { serverId: string };
    return { serverId, token: nodeToken };
  }

  const verify = (app: ReturnType<typeof buildApp>, serverId: string, token: string) =>
    app.request('/api/bind/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverId, token }),
    });

  it('refuses a controlled node and never discloses the owner account', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const node = await controlledCredential(userId);

    const res = await verify(app, node.serverId, node.token);
    expect(res.status).toBe(403);
    const body = await res.json() as { reason?: string };
    expect(body.reason).toBe(NODE_ROLE_REFUSAL.CONTROLLED_NODE);
    expect(JSON.stringify(body)).not.toContain(userId);
  });

  it('still verifies a full daemon, and answers without the owner id', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const full = await fullCredential(userId);

    const res = await verify(app, full.serverId, full.token);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.ok).toBe(true);
    // The only caller checks `response.ok`; the account id must not ride along.
    expect(body.userId).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(userId);
  });

  it('answers revoked, unknown and wrong-token identically', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);

    const revokedFull = await fullCredential(userId);
    await db.execute('UPDATE servers SET revoked_at = $1 WHERE id = $2', [Date.now(), revokedFull.serverId]);
    const revokedNode = await controlledCredential(userId);
    await db.execute('UPDATE servers SET revoked_at = $1 WHERE id = $2', [Date.now(), revokedNode.serverId]);
    const good = await fullCredential(userId);

    const cases: [string, string, string][] = [
      ['revoked full daemon', revokedFull.serverId, revokedFull.token],
      ['revoked controlled node', revokedNode.serverId, revokedNode.token],
      ['unknown server id', hex(8), good.token],
      ['wrong token', good.serverId, hex(16)],
    ];
    const seen = new Set<string>();
    for (const [label, serverId, token] of cases) {
      const res = await verify(app, serverId, token);
      expect(res.status, `${label} must be 401`).toBe(401);
      seen.add(`${res.status}:${await res.text()}`);
    }
    // One indistinguishable answer: any variation is an existence oracle.
    expect(seen.size).toBe(1);
  });
});

describe('controlled-node lost-response recovery across ticket revocation/expiry vs unused ticket', () => {
  function makeAppFetch(
    app: ReturnType<typeof buildApp>,
    options: { dropAfterRedeemCommit?: () => boolean } = {},
  ): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const appRes = await app.request(new Request(url, init));
      const bodyBuf = await appRes.arrayBuffer();
      if (url.endsWith('/api/enroll/v2/redeem') && appRes.ok && options.dropAfterRedeemCommit?.()) {
        throw new Error('network_timeout_after_server_commit');
      }
      const wrapped = new Response(bodyBuf, {
        status: appRes.status,
        statusText: appRes.statusText,
        headers: appRes.headers,
      });
      Object.defineProperty(wrapped, 'url', { value: url, configurable: true });
      return wrapped;
    }) as typeof fetch;
  }

  async function seedRuntimeTicket(code: string, userId: string, opts: { reusable?: boolean } = {}): Promise<string> {
    const now = Date.now();
    const deskTeamId = await seedDesk(userId);
    const osName = enrollmentOsFromNodePlatform(process.platform) ?? 'linux';
    const row = await db.queryOne<{ id: string }>(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
          encrypted_code, ticket_expires_at, expires_at, reusable, created_at, desk_team_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'test-only', $7, $7, $8, $9, $10)
       RETURNING id`,
      [
        sha256(hex(16)),
        sha256(code),
        userId,
        osName,
        process.arch,
        sha256(hex(32)),
        now + 60_000,
        opts.reusable ?? true,
        now,
        deskTeamId,
      ],
    );
    return row!.id;
  }

  async function runLostResponseFlow(
    mode:
      | 'ticket_expired_legacy'
      | 'ticket_revoked'
      | 'ticket_never_succeeded_before_revoke'
      | 'ticket_rebound_before_revoke',
  ) {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);

    const oldServerId = hex(8);
    const oldToken = hex(16);
    const oldNodeId = await generateControlledNodeId();
    await createServer(db, oldServerId, userId, 'old-node', sha256(oldToken));
    await db.execute(
      'UPDATE servers SET node_role = $2, node_id = $3, revoked_at = $4 WHERE id = $1',
      [oldServerId, NODE_ROLE.CONTROLLED, oldNodeId, Date.now()],
    );

    const ticket1 = `t1_${hex(8)}`;
    const ticket2 = `t2_${hex(8)}`;
    const ticket1Id = await seedRuntimeTicket(ticket1, userId, {
      reusable: mode !== 'ticket_expired_legacy',
    });
    const ticket2Id = await seedRuntimeTicket(ticket2, userId, { reusable: true });

    const dir = await mkdtemp(join(tmpdir(), 'imcodes-pg-lost-http-'));
    try {
      const sourcePath = join(dir, 'downloaded-imcodes-node');
      const stagedPath = join(dir, 'staged', 'imcodes-node');
      const credPath = join(dir, 'cred.json');
      const identityPath = join(dir, 'install-identity.json');
      const pendingPath = join(dir, 'pending-reenrollment.json');
      const journalPath = join(dir, 'install.json');
      const bytes = Buffer.from('#!/bin/sh\necho pg-e2e-binary\n');
      await writeFile(sourcePath, bytes, { mode: 0o700 });
      const opened = await openVerifiedEnrollmentSource(sourcePath);
      const initialReceipt = await opened.stageTrailerFreeExecutable(stagedPath, bytes.length);
      await opened.close();

      let journal: InstallJournal = await writeInstallPhase(journalPath, 'elevated', { now: 1_000 });
      journal = await writeInstallPhase(journalPath, 'credential_prepared', {
        now: 1_001,
        previous: journal,
        installId: 'inst-old',
        nodeTokenHash: sha256(oldToken),
        sourceExePath: sourcePath,
      });
      journal = await writeInstallPhase(journalPath, 'files_staged', {
        now: 1_002,
        previous: journal,
        stagedExePath: stagedPath,
        stagedReceipt: initialReceipt,
      });
      journal = await writeInstallPhase(journalPath, 'enrolled', {
        now: 1_003,
        previous: journal,
        serverId: oldServerId,
        cleanupStatus: 'skipped',
      });
      journal = await writeInstallPhase(journalPath, 'service_registered', {
        now: 1_004,
        previous: journal,
        serviceName: 'imcodes-node',
        serviceReceipt: { name: 'imcodes-node', platform: process.platform, action: stagedPath },
      });

      const oldCred: ControlledNodeCredential = {
        serverId: oldServerId,
        token: oldToken,
        serverUrl: 'https://relay.example.com',
        nodeRole: NODE_ROLE.CONTROLLED,
      };
      await persistCredential(oldCred, credPath);

      let dropResponse = mode !== 'ticket_never_succeeded_before_revoke';
      let forceFailBeforeHttp = mode === 'ticket_never_succeeded_before_revoke';
      const redeemedTickets: string[] = [];
      const appFetch = makeAppFetch(app, {
        dropAfterRedeemCommit: () => {
          if (dropResponse) {
            dropResponse = false;
            return true;
          }
          return false;
        },
      });

      const makeDeps = (enrollToken: string) => ({
        enrollmentBlob: { serverUrl: 'https://relay.example.com', enrollToken },
        loadCredential: () => loadCredential(credPath, { skipPermissionCheck: true }),
        openVerifiedEnrollmentSource: (p = sourcePath) => openVerifiedEnrollmentSource(p),
        loadInstallIdentity: () => loadInstallIdentity(identityPath, { skipPermissionCheck: true }),
        persistInstallIdentity: (id: PendingInstallIdentity) => persistInstallIdentity(id, identityPath),
        generateInstallIdentity: () => ({ ...generateInstallIdentity(), sourceExePath: sourcePath }),
        redeemEnrollmentV2: async (blob: { serverUrl: string; enrollToken: string }, id: PendingInstallIdentity) => {
          redeemedTickets.push(blob.enrollToken);
          if (forceFailBeforeHttp) {
            forceFailBeforeHttp = false;
            throw new Error('network_timeout_before_server_commit');
          }
          return redeemEnrollmentV2(blob, id, appFetch);
        },
        persistCredential: (cred: ControlledNodeCredential) => persistCredential(cred, credPath),
        probeExistingCredential: (cred: ControlledNodeCredential) => probeControlledNodeCredentialStatus(cred, appFetch),
        loadPendingReenrollment: () => loadPendingReenrollment(pendingPath, { skipPermissionCheck: true }),
        persistPendingReenrollment: (rec: Parameters<typeof persistPendingReenrollment>[0]) => persistPendingReenrollment(rec, pendingPath),
        removePendingReenrollment: () => removePendingReenrollment(pendingPath),
        installDefinition: async () => ({ name: 'imcodes-node', platform: process.platform, action: stagedPath }),
        inspectDefinition: async (r: NonNullable<InstallJournal['serviceReceipt']>) => r,
        inspectServiceState: async () => ({
          installed: true, action: stagedPath, effectiveAction: stagedPath, loadedActionMatches: true,
          loaded: true, bootEnabled: true, principal: 'root', restartPolicy: 'on-failure' as const,
          observedDefinitionSha256: null, definitionMatches: true, runState: 'running' as const, errors: [], raw: 'ok',
        }),
        startService: vi.fn(async () => {}),
        verifyStagedExecutable: async () => {},
        isStableRuntime: async () => false,
        assertElevated: () => {},
        ensureReleasePublisherTrust: async () => {},
        inspectSourceArtifact: async (p: string) => {
          const receipt = await inspectExecutableReceipt(p);
          return { sha256: receipt.sha256, size: receipt.size };
        },
        prepareCredentialDir: async () => {},
        loadInstallJournal: async () => journal,
        writeInstallPhase: async (p: string, phase: InstallJournal['phase'], opts: Parameters<typeof writeInstallPhase>[2]) => {
          journal = await writeInstallPhase(p, phase, opts);
          return journal;
        },
        journalPath,
        credentialPath: credPath,
        stagedExecutablePath: stagedPath,
        sourceExecutablePath: sourcePath,
        now: Date.now(),
        warn: () => {},
      });

      // Attempt 1 with Ticket 1: fails on network timeout (committed for legacy/revoked/rebound modes; uncommitted for never-succeeded mode).
      await expect(bootstrapControlledNodeWithDisposition(makeDeps(ticket1))).rejects.toThrow(/network_timeout/);

      // Expire, revoke, or rebind+revoke Ticket 1 BEFORE Attempt 2 arrives with Ticket 2.
      let rotatedServerId: string | null = null;
      if (mode === 'ticket_rebound_before_revoke') {
        const t1Install = await db.queryOne<{ redeemed_server_id: string }>(
          'SELECT redeemed_server_id FROM controlled_node_enrollment_installs WHERE enrollment_id = $1',
          [ticket1Id],
        );
        expect(t1Install?.redeemed_server_id).toBeTruthy();
        rotatedServerId = t1Install!.redeemed_server_id;
        // Simulate owner rebind rotating servers.token_hash so the pending Ticket-1 token is stale!
        await db.execute(
          'UPDATE servers SET token_hash = $2 WHERE id = $1',
          [rotatedServerId, sha256(hex(16))],
        );
        await db.execute(
          'UPDATE controlled_node_enrollments_v2 SET revoked_at = $2 WHERE id = $1',
          [ticket1Id, Date.now()],
        );
      } else if (mode === 'ticket_expired_legacy') {
        await db.execute(
          'UPDATE controlled_node_enrollments_v2 SET expires_at = $2 WHERE id = $1',
          [ticket1Id, Date.now() - 1_000],
        );
      } else {
        await db.execute(
          'UPDATE controlled_node_enrollments_v2 SET revoked_at = $2 WHERE id = $1',
          [ticket1Id, Date.now()],
        );
      }

      const res2 = await bootstrapControlledNodeWithDisposition(makeDeps(ticket2));
      expect(res2.disposition).toBe('handoff_complete');

      const activeNodes = await db.query<{ id: string }>(
        'SELECT id FROM servers WHERE user_id = $1 AND revoked_at IS NULL',
        [userId],
      );

      const t2Installs = await db.query<{ redeemed_server_id: string }>(
        'SELECT redeemed_server_id FROM controlled_node_enrollment_installs WHERE enrollment_id = $1',
        [ticket2Id],
      );
      if (mode === 'ticket_never_succeeded_before_revoke') {
        expect(activeNodes).toHaveLength(1);
        expect(res2.credential?.serverId).toBe(activeNodes[0]!.id);
        // Control: Ticket 1 replay got authoritative 401 -> cleared pending -> Ticket 2 created the single active node.
        expect(redeemedTickets).toEqual([ticket1, ticket1, ticket2]);
        expect(t2Installs).toHaveLength(1);
      } else if (mode === 'ticket_rebound_before_revoke') {
        // Rebound node A kept a different live token_hash, so Ticket 1 replay returned 401 (no stale token write-back);
        // installer proceeded cleanly to redeem Ticket 2 creating Node B.
        expect(redeemedTickets).toEqual([ticket1, ticket1, ticket2]);
        expect(t2Installs).toHaveLength(1);
        expect(res2.credential?.serverId).toBe(t2Installs[0]!.redeemed_server_id);
        expect(res2.credential?.serverId).not.toBe(rotatedServerId);
      } else {
        expect(activeNodes).toHaveLength(1);
        expect(res2.credential?.serverId).toBe(activeNodes[0]!.id);
        // Regression: Ticket 1 had already committed in DB -> Ticket 1 idempotent replay recovered Node A
        // despite later revocation/expiry; Ticket 2 was NEVER redeemed.
        expect(redeemedTickets).toEqual([ticket1, ticket1]);
        expect(t2Installs).toHaveLength(0);
      }
      expect(await loadPendingReenrollment(pendingPath, { skipPermissionCheck: true })).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('recovers already-committed node after lost HTTP response even when legacy single-use ticket subsequently expires', async () => {
    await runLostResponseFlow('ticket_expired_legacy');
  });

  it('recovers already-committed node after lost HTTP response even when ticket is subsequently revoked', async () => {
    await runLostResponseFlow('ticket_revoked');
  });

  it('proceeds cleanly with new ticket when prior ticket replay authoritatively rejects (401) because no active node exists', async () => {
    await runLostResponseFlow('ticket_never_succeeded_before_revoke');
  });

  it('refuses stale idempotent replay after token rotation (rebind) + ticket revocation and proceeds with new ticket', async () => {
    await runLostResponseFlow('ticket_rebound_before_revoke');
  });
});

describe('FULL-daemon machine management authority boundaries (rename, remark, groups, desk-binding)', () => {
  it('allows owner FULL daemon via client+deps E2E, while denying participant, shared-host absent authority, revoked trg_, controlled nodes, and cross-owners', async () => {
    const app = buildApp();
    const ownerId = `u_${hex(4)}`;
    const participantId = `u_${hex(4)}`;
    const outsiderId = `u_${hex(4)}`;
    await createUser(db, ownerId);
    await createUser(db, participantId);
    await createUser(db, outsiderId);

    const owner = await fullCredential(ownerId);
    const outsider = await fullCredential(outsiderId);
    const teamId = await seedDesk(ownerId);
    const now = Date.now();
    const controlledId = `ctl_${hex(8)}`;
    const controlledNodeId = generateControlledNodeId();
    const controlledToken = hex(16);
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, ref_name, display_name, os, node_id)
       VALUES ($1,$2,'controlled',$3,'offline',$4,$5,false,'ctl-ref','Initial Name','linux',$6)`,
      [controlledId, ownerId, sha256(controlledToken), now, NODE_ROLE.CONTROLLED, controlledNodeId],
    );

    await db.execute(
      `INSERT INTO sessions (id, server_id, name, project_name, role, agent_type, project_dir, state, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'executor','codex-sdk','/tmp/shared','idle',$5,$5)`,
      [hex(16), owner.serverId, 'deck_proj_w1', 'proj', now],
    );
    await createOrUpdateShare(db, {
      id: `share_${hex(8)}`,
      target: { kind: 'main', serverId: owner.serverId, sessionName: 'deck_proj_w1' },
      targetUserId: participantId,
      role: 'participant',
      createdBy: ownerId,
      expiresAt: null,
      now,
    });

    const ownerAuthority = issueOwnerMachineAuthority({
      type: OWNER_MACHINE_AUTHORITY_TYPE,
      sub: ownerId,
      sourceServerId: owner.serverId,
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      actionId: 'act-owner',
    }, JWT_KEY);

    const participantAuthority = issueSharedMachineAuthority({
      type: SHARED_MACHINE_AUTHORITY_TYPE,
      sub: participantId,
      ownerUserId: ownerId,
      sourceServerId: owner.serverId,
      sessionName: 'deck_proj_w1',
      projectName: 'proj',
      shareTarget: { kind: 'main', serverId: owner.serverId, sessionName: 'deck_proj_w1' },
      actionId: 'act-part',
    }, JWT_KEY);

    const appFetch: typeof fetch = (input, init) => {
      const req = new Request(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, init);
      const path = new URL(req.url).pathname + new URL(req.url).search;
      return Promise.resolve(app.request(path, {
        method: req.method,
        headers: req.headers,
        body: req.body ?? undefined,
        // @ts-expect-error undici duplex option for Request forwarding
        duplex: 'half',
      }));
    };

    const creds = { serverUrl: 'http://test.local', serverId: owner.serverId, token: owner.token };

    // 1. E2E owner FULL daemon manages offline/exec-disabled controlled node via createDaemonMachineToolDeps
    const ownerDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => ownerAuthority,
      listMachines: (opts) => decodeMachineList({ ...opts, fetchImpl: appFetch }),
      renameControlledMachine: (opts) => clientRenameControlledMachine({ ...opts, fetchImpl: appFetch }),
      setControlledMachineRemark: (opts) => clientSetControlledMachineRemark({ ...opts, fetchImpl: appFetch }),
      listMachineGroups: (opts) => clientListMachineGroups({ ...opts, fetchImpl: appFetch }),
      setMachineGroupMembership: (opts) => clientSetMachineGroupMembership({ ...opts, fetchImpl: appFetch }),
    });

    await expect(ownerDeps.renameMachine?.({ machine: `^^(${controlledNodeId})`, displayName: 'Rack Box 9' })).resolves.toEqual({
      ok: true,
      machine: controlledNodeId,
      serverId: controlledId,
      displayName: 'Rack Box 9',
    });
    await expect(ownerDeps.setMachineRemark?.({ machine: controlledNodeId, remark: 'GPU node' })).resolves.toEqual({
      ok: true,
      machine: controlledNodeId,
      serverId: controlledId,
      remark: 'GPU node',
    });
    await expect(ownerDeps.listMachineGroups?.({})).resolves.toMatchObject({
      ok: true,
      groups: expect.arrayContaining([expect.objectContaining({ id: teamId, name: 'AI Desk', role: 'owner' })]),
    });
    await expect(ownerDeps.addMachineToGroup?.({ machine: controlledNodeId, groupName: 'AI Desk' })).resolves.toEqual({
      ok: true,
      machine: controlledNodeId,
      serverId: controlledId,
      teamId,
      groupName: 'AI Desk',
      member: true,
    });
    await expect(ownerDeps.removeMachineFromGroup?.({ machine: controlledId, teamId })).resolves.toEqual({
      ok: true,
      machine: controlledNodeId,
      serverId: controlledId,
      teamId,
      groupName: 'AI Desk',
      member: false,
    });

    // Clear remark back to null
    await expect(ownerDeps.setMachineRemark?.({ machine: controlledId, remark: null })).resolves.toMatchObject({
      ok: true,
      remark: null,
    });

    // 2. Participant daemon MUST receive 403 shared_participant_forbidden on all 4 endpoints
    const participantHeaders = {
      Authorization: `Bearer ${owner.token}`,
      'X-Server-Id': owner.serverId,
      [SHARED_MACHINE_AUTHORITY_HEADER]: participantAuthority,
      'content-type': 'application/json',
    };
    const partRequests = [
      app.request(`/api/machines/${controlledId}/display-name`, { method: 'POST', headers: participantHeaders, body: JSON.stringify({ displayName: 'Pwn' }) }),
      app.request(`/api/machines/${controlledId}/remark`, { method: 'POST', headers: participantHeaders, body: JSON.stringify({ remark: 'pwn' }) }),
      app.request(`/api/machines/desk-binding?serverId=${encodeURIComponent(controlledId)}`, { method: 'POST', headers: participantHeaders, body: JSON.stringify({ teamId, member: true }) }),
      app.request('/api/team', { method: 'GET', headers: participantHeaders }),
    ];
    for (const req of partRequests) {
      const res = await req;
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'forbidden', reason: 'shared_participant_forbidden' });
    }

    // 3. Shared/contributed host with absent authority MUST fail closed (403 shared_host_daemon_authority_required)
    await db.execute(
      `INSERT INTO server_shares (id, server_id, target_user_id, role, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, 'viewer', $4, $5, $5)`,
      [`srv_share_${hex(6)}`, owner.serverId, participantId, ownerId, now],
    );
    const sharedAbsentHeaders = {
      Authorization: `Bearer ${owner.token}`,
      'X-Server-Id': owner.serverId,
      'content-type': 'application/json',
    };
    for (const [method, path, body] of [
      ['POST', `/api/machines/${controlledId}/display-name`, { displayName: 'NoAuth' }],
      ['POST', `/api/machines/${controlledId}/remark`, { remark: 'noauth' }],
      ['POST', `/api/machines/desk-binding?serverId=${encodeURIComponent(controlledId)}`, { teamId, member: true }],
      ['GET', '/api/team', undefined],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: sharedAbsentHeaders,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'forbidden', reason: 'shared_host_daemon_authority_required' });
    }

    // 4. Revoked trg_ authority MUST fail with 403 + X-IMCodes-Authority-Denial: turn_authority_invalidated
    revokeTurnAuthorityGrantByToken(owner.serverId, ownerAuthority);
    const revokedRes = await app.request('/api/team', {
      headers: {
        Authorization: `Bearer ${owner.token}`,
        'X-Server-Id': owner.serverId,
        [SHARED_MACHINE_AUTHORITY_HEADER]: ownerAuthority,
      },
    });
    expect(revokedRes.status).toBe(403);
    expect(revokedRes.headers.get(AUTHORITY_DENIAL_HEADER)).toBe(TURN_AUTHORITY_INVALIDATED_REASON);

    // 5. Controlled node credential MUST be refused (403) at token middleware/route gate
    for (const [method, path, body] of [
      ['POST', `/api/machines/${controlledId}/display-name`, { displayName: 'Ctl' }],
      ['POST', `/api/machines/${controlledId}/remark`, { remark: 'ctl' }],
      ['POST', `/api/machines/desk-binding?serverId=${encodeURIComponent(controlledId)}`, { teamId, member: true }],
      ['GET', '/api/team', undefined],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: {
          Authorization: `Bearer ${controlledToken}`,
          'X-Server-Id': controlledId,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status).toBe(403);
    }

    // 6. Cross-user FULL daemon gets 404 (not_found) without mutating owner's machine
    const outsiderRes = await app.request(`/api/machines/${controlledId}/display-name`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${outsider.token}`,
        'X-Server-Id': outsider.serverId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'CrossOwner' }),
    });
    expect(outsiderRes.status).toBe(404);
    expect(await db.queryOne<{ display_name: string; remark: string | null }>(
      'SELECT display_name, remark FROM servers WHERE id = $1',
      [controlledId],
    )).toEqual({ display_name: 'Rack Box 9', remark: null });
  });

  it('enforces restricted host-CLI team scope and private-device source-host isolation on management & GET /api/team routes', async () => {
    const app = buildApp();
    const ownerId = `u_${hex(4)}`;
    const memberId = `u_${hex(4)}`;
    await createUser(db, ownerId);
    await createUser(db, memberId);

    const cliHost = await fullCredential(ownerId);
    const privateHost = await fullCredential(ownerId);
    const memberHost = await fullCredential(memberId);
    const now = Date.now();

    const teamAllowed = `team_allow_${hex(4)}`;
    const teamBlocked = `team_block_${hex(4)}`;
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, 'Allowed Group', $3, 'free', $4), ($2, 'Blocked Group', $3, 'free', $4)`,
      [teamAllowed, teamBlocked, ownerId, now],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $3, 'owner', $4), ($2, $3, 'owner', $4), ($1, $5, 'member', $4)`,
      [teamAllowed, teamBlocked, ownerId, now, memberId],
    );

    const ctlInAllowed = `ctl_allow_${hex(6)}`;
    const ctlInBlocked = `ctl_block_${hex(6)}`;
    const ctlSolo = `ctl_solo_${hex(6)}`;
    for (const [id, name] of [[ctlInAllowed, 'InAllowed'], [ctlInBlocked, 'InBlocked'], [ctlSolo, 'SoloPrivate']] as const) {
      await db.execute(
        `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, ref_name, display_name, os, node_id)
         VALUES ($1,$2,$3,$4,'offline',$5,$6,true,$3,$3,'linux',$7)`,
        [id, ownerId, name, sha256(hex(16)), now, NODE_ROLE.CONTROLLED, generateControlledNodeId()],
      );
    }
    await db.execute(
      `INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $3, $5), ($2, $4, $5)`,
      [ctlInAllowed, ctlInBlocked, teamAllowed, teamBlocked, now],
    );

    // Enable restricted host-CLI control limited ONLY to `teamAllowed`.
    await db.execute(
      'UPDATE servers SET cli_control_enabled = TRUE, cli_control_team_ids = $2 WHERE id = $1',
      [cliHost.serverId, [teamAllowed]],
    );
    const cliHeaders = {
      Authorization: `Bearer ${cliHost.token}`,
      'X-Server-Id': cliHost.serverId,
      'content-type': 'application/json',
    };

    // GET /api/team filters to authorized CLI team only
    const cliTeamRes = await app.request('/api/team', { headers: cliHeaders });
    expect(cliTeamRes.status).toBe(200);
    expect(await cliTeamRes.json()).toEqual({ teams: [{ id: teamAllowed, name: 'Allowed Group', role: 'owner' }] });

    // In-scope target succeeds
    const allowRename = await app.request(`/api/machines/${ctlInAllowed}/display-name`, {
      method: 'POST', headers: cliHeaders, body: JSON.stringify({ displayName: 'RenamedAllowed' }),
    });
    expect(allowRename.status).toBe(200);

    // Out-of-scope targets (ctlInBlocked and solo private machine) MUST fail 403 target_forbidden without mutating DB
    for (const target of [ctlInBlocked, ctlSolo]) {
      const r1 = await app.request(`/api/machines/${target}/display-name`, {
        method: 'POST', headers: cliHeaders, body: JSON.stringify({ displayName: 'Forbidden' }),
      });
      expect(r1.status).toBe(403);
      expect(await r1.json()).toMatchObject({ error: 'forbidden', reason: 'target_forbidden' });

      const r2 = await app.request(`/api/machines/${target}/remark`, {
        method: 'POST', headers: cliHeaders, body: JSON.stringify({ remark: 'nope' }),
      });
      expect(r2.status).toBe(403);
      expect(await r2.json()).toMatchObject({ error: 'forbidden', reason: 'target_forbidden' });

      const r3 = await app.request(`/api/machines/desk-binding?serverId=${encodeURIComponent(target)}`, {
        method: 'POST', headers: cliHeaders, body: JSON.stringify({ teamId: teamAllowed, member: true }),
      });
      expect(r3.status).toBe(403);
      expect(await r3.json()).toMatchObject({ error: 'forbidden', reason: 'target_forbidden' });
    }

    // Even for an in-scope machine, desk-binding targeting an out-of-scope team is rejected
    const forbiddenGroupBind = await app.request(`/api/machines/desk-binding?serverId=${encodeURIComponent(ctlInAllowed)}`, {
      method: 'POST', headers: cliHeaders, body: JSON.stringify({ teamId: teamBlocked, member: true }),
    });
    expect(forbiddenGroupBind.status).toBe(403);
    expect(await forbiddenGroupBind.json()).toMatchObject({ error: 'forbidden', reason: 'target_forbidden' });
    expect(await db.queryOne<{ team_id: string }>('SELECT team_id FROM machine_groups WHERE server_id = $1 AND team_id = $2', [ctlInAllowed, teamBlocked])).toBeNull();

    // Plain team member (not owner/admin) still denied on rename/remark even if target is in CLI scope
    await db.execute(
      'UPDATE servers SET cli_control_enabled = TRUE, cli_control_team_ids = $2 WHERE id = $1',
      [memberHost.serverId, [teamAllowed]],
    );
    const memberRename = await app.request(`/api/machines/${ctlInAllowed}/display-name`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberHost.token}`, 'X-Server-Id': memberHost.serverId, 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'MemberAttempt' }),
    });
    expect(memberRename.status).toBe(404);

    // Private-device source-host isolation (!cliPolicy): host in shared `teamAllowed` with block_private_devices=true
    // MUST block owner's private/different-team machines while keeping common non-solo group machines editable.
    await db.execute('INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3)', [privateHost.serverId, teamAllowed, now]);
    await setServerPrivateDeviceBlock(db, privateHost.serverId, ownerId, true);
    const privOwnerAuthority = issueOwnerMachineAuthority({
      type: OWNER_MACHINE_AUTHORITY_TYPE,
      sub: ownerId,
      sourceServerId: privateHost.serverId,
      sessionName: 'deck_priv_brain',
      projectName: 'priv-proj',
      actionId: 'act-priv-owner',
    }, JWT_KEY);
    const privHeaders = {
      Authorization: `Bearer ${privateHost.token}`,
      'X-Server-Id': privateHost.serverId,
      [SHARED_MACHINE_AUTHORITY_HEADER]: privOwnerAuthority,
      'content-type': 'application/json',
    };
    const blockedPrivRename = await app.request(`/api/machines/${ctlSolo}/display-name`, {
      method: 'POST', headers: privHeaders, body: JSON.stringify({ displayName: 'PrivFail' }),
    });
    expect(blockedPrivRename.status).toBe(403);
    expect(await blockedPrivRename.json()).toMatchObject({ error: 'private_device_blocked_for_host' });

    const blockedPrivBind = await app.request(`/api/machines/desk-binding?serverId=${encodeURIComponent(ctlSolo)}`, {
      method: 'POST', headers: privHeaders, body: JSON.stringify({ teamId: teamAllowed, member: true }),
    });
    expect(blockedPrivBind.status).toBe(403);
    expect(await blockedPrivBind.json()).toMatchObject({ error: 'private_device_blocked_for_host' });

    const commonGroupRemark = await app.request(`/api/machines/${ctlInAllowed}/remark`, {
      method: 'POST', headers: privHeaders, body: JSON.stringify({ remark: 'shared-ok' }),
    });
    expect(commonGroupRemark.status).toBe(200);
    expect(await db.queryOne<{ display_name: string }>('SELECT display_name FROM servers WHERE id = $1', [ctlSolo])).toEqual({ display_name: 'SoloPrivate' });
  });
});
