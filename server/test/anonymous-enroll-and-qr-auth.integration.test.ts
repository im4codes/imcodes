/**
 * Real PostgreSQL integration tests for:
 *  - Migration 147 (`__imcodes_anonymous__` sentinel, `servers.claim_state`, `qr_auth_sessions`)
 *  - `POST /api/enroll/anonymous` (`controlled` & `full`, per-IP hourly/daily & global rate limits)
 *  - Immediate remote desktop usability on `unclaimed` nodes (local password & attended direct)
 *  - Sentinel & `unclaimed` daemon exclusion from privileged REST / login / admin endpoints
 *  - QR Auth (`create`, `inspect`, `confirm` with optional Desk `teamId`, `poll`, `exchange`)
 *    preserving 10-digit `nodeId` / `serverId` / `token_hash` & transferring `remote_desktop_hosts`
 *  - Concurrent race safety & hijack protection
 *  - `cleanupExpiredAnonymousServers` (health check cron retention)
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { Hono } from 'hono';
import { createDatabase, type Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  createUser,
  getServerById,
  listAllUsers,
  updateUserStatus,
} from '../src/db/queries.js';
import { resolveUserByIdentifier } from '../src/db/user-lookup.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { rateLimiter } from '../src/security/lockout.js';
import { COOKIE_SESSION } from '../../shared/cookie-names.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { MACHINE_PRESENCE_STATUS, NODE_ROLE } from '../../shared/remote-exec.js';
import {
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_MSG,
} from '../../shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
} from '../../shared/remote-desktop-platform.js';
import {
  REMOTE_DESKTOP_ACTOR_SOURCE,
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
  REMOTE_DESKTOP_PASSWORD_POLICY,
  remoteDesktopBootstrapSignaturePreimage,
} from '../../shared/remote-desktop-access.js';
import {
  ANONYMOUS_ENROLL_GLOBAL_ACTIVE_CAP,
  ANONYMOUS_ENROLL_PER_IP_HOURLY,
  ANONYMOUS_USER_ID,
  QR_AUTH_MODE,
  QR_AUTH_STATUS,
  SERVER_CLAIM_STATE,
  parseQrAuthPayload,
} from '../../shared/anonymous-qr-auth.js';
import { enrollRoutes } from '../src/routes/enroll.js';
import { qrAuthRoutes } from '../src/routes/qr-auth.js';
import { adminRoutes } from '../src/routes/admin.js';
import { serverRoutes } from '../src/routes/server.js';
import { machinesRoutes } from '../src/routes/machines.js';
import { remoteDesktopGuestAccessRoutes } from '../src/routes/remote-desktop-guest-access.js';
import {
  cleanupExpiredAnonymousServers,
  enrollAnonymousNode,
} from '../src/services/anonymous-enroll.js';
import {
  confirmQrAuthSession,
  createQrAuthSession,
  exchangeQrAuthSession,
  inspectQrAuthSession,
  pollQrAuthSession,
} from '../src/services/qr-auth.js';
import {
  redeemBootstrapForRoute,
} from '../src/services/remote-desktop-guest-bootstrap.js';
import {
  PostgresUnattendedPasswordRateLimitStore,
  LayeredUnattendedPasswordRateLimiter,
  PostgresUnattendedPasswordControlBootstrapIssuer,
  PostgresUnattendedPasswordTargetRepository,
  RemoteDesktopUnattendedPasswordProofService,
  RemoteDesktopUnattendedPasswordService,
  createServerUnattendedPasswordPepperRing,
  createVersionedDummyVerifier,
  mutateLocalMachinePassword,
  type UnattendedPasswordKdf,
} from '../src/services/remote-desktop-unattended-password.js';

let db: Database;
const SERVER_SECRET = 'integration-test-server-secret-at-least-32-bytes';
const JWT_SECRET = 'integration-test-jwt-secret-at-least-32-bytes';

const fastKdf: UnattendedPasswordKdf = {
  async hash(secret: string): Promise<string> {
    const salt = createHash('sha256').update(`fast-salt:${randomUUID()}:${secret}`).digest('hex');
    const digest = createHash('sha512').update(`${salt}:${secret}`).digest('hex');
    return `${salt}:${digest}`;
  },
  async verify(secret: string, stored: string): Promise<boolean> {
    const [salt, expected] = stored.split(':');
    if (!salt || !expected) return false;
    const actual = createHash('sha512').update(`${salt}:${secret}`).digest('hex');
    return actual === expected;
  },
};

function makeBrowserKey() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = (pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64url');
  const thumbprint = createHash('sha256').update(Buffer.from(spki, 'base64url')).digest('base64url');
  return {
    spki,
    thumbprint,
    signBootstrap(ticket: string): string {
      return sign(
        'sha256',
        remoteDesktopBootstrapSignaturePreimage(
          Buffer.from(ticket, 'base64url'),
          Buffer.from(thumbprint, 'base64url'),
        ),
        { key: pair.privateKey, dsaEncoding: 'ieee-p1363' },
      ).toString('base64url');
    },
  };
}

function makeApp(nodeEnv = 'development') {
  const app = new Hono<{ Bindings: Env; Variables: { clientIp: string } }>();
  app.use('*', async (c, next) => {
    c.env = {
      DB: db,
      JWT_SIGNING_KEY: JWT_SECRET,
      BOT_ENCRYPTION_KEY: SERVER_SECRET,
      NODE_ENV: nodeEnv,
      SERVER_URL: nodeEnv === 'production' ? 'https://app.im.codes' : 'http://localhost',
    } as unknown as Env;
    c.set('clientIp', c.req.header('x-test-ip') ?? '127.0.0.1');
    await next();
  });
  app.route('/api/enroll', enrollRoutes);
  app.route('/api/qr-auth', qrAuthRoutes);
  app.route('/api/admin', adminRoutes);
  app.route('/api/server', serverRoutes);
  app.route('/api/machines', machinesRoutes);
  app.route('/api', remoteDesktopGuestAccessRoutes);
  return app;
}

async function createAccountSessionCookie(userId: string): Promise<string> {
  const jwt = signJwt({ sub: userId, type: 'web' }, JWT_SECRET, 3600);
  return `${COOKIE_SESSION}=${jwt}`;
}

async function createAdminCookie(adminId: string): Promise<string> {
  await createUser(db, adminId);
  await db.execute(
    `UPDATE users SET is_admin = TRUE, status = 'active' WHERE id = $1`,
    [adminId],
  );
  return createAccountSessionCookie(adminId);
}

async function seedTeam(teamId: string, name: string, ownerId: string): Promise<void> {
  const now = Date.now();
  await db.execute(
    'INSERT INTO teams (id, name, owner_id, created_at) VALUES ($1, $2, $3, $4)',
    [teamId, name, ownerId, now],
  );
  await db.execute(
    `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)`,
    [teamId, ownerId, now],
  );
}

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});

beforeEach(async () => {
  rateLimiter.reset();
  await db.execute('DELETE FROM qr_auth_sessions');
  await db.execute('DELETE FROM remote_desktop_guest_sessions');
  await db.execute('DELETE FROM remote_desktop_guest_links');
  await db.execute('DELETE FROM remote_desktop_unattended_passwords');
  await db.execute('DELETE FROM remote_desktop_host_endpoints');
  await db.execute('DELETE FROM remote_desktop_public_ids');
  await db.execute('DELETE FROM remote_desktop_hosts');
  await db.execute('DELETE FROM controlled_node_enrollments_v2');
  await db.execute('DELETE FROM cron_jobs');
  await db.execute('DELETE FROM channel_bindings');
  await db.execute('DELETE FROM sessions');
  await db.execute('DELETE FROM servers');
});

afterAll(async () => {
  await db?.close();
});

describe('Anonymous self-enrollment & QR auth PG integration', () => {
  it('seeds non-loginable sentinel __imcodes_anonymous__ and hides it from lookup/admin APIs', async () => {
    const sentinel = await db.queryOne<{ id: string; status: string; username: string | null }>(
      'SELECT id, status, username FROM users WHERE id = $1',
      [ANONYMOUS_USER_ID],
    );
    expect(sentinel).toEqual({
      id: ANONYMOUS_USER_ID,
      status: 'disabled',
      username: null,
    });

    const userId = `u_${randomUUID()}`;
    await createUser(db, userId);

    const allUsers = await listAllUsers(db);
    expect(allUsers.some((u) => u.id === ANONYMOUS_USER_ID)).toBe(false);
    expect(allUsers.some((u) => u.id === userId)).toBe(true);

    expect(await resolveUserByIdentifier(db, ANONYMOUS_USER_ID)).toBeNull();
    await updateUserStatus(db, ANONYMOUS_USER_ID, 'active');
    const afterUpdate = await db.queryOne<{ status: string }>('SELECT status FROM users WHERE id = $1', [ANONYMOUS_USER_ID]);
    expect(afterUpdate?.status).toBe('disabled');

    const adminCookie = await createAdminCookie(`admin_${randomUUID()}`);
    const app = makeApp();
    const approveRes = await app.request(`/api/admin/users/${ANONYMOUS_USER_ID}/approve`, {
      method: 'POST',
      headers: { cookie: adminCookie },
    });
    expect(approveRes.status).toBe(404);
    const deleteRes = await app.request(`/api/admin/users/${ANONYMOUS_USER_ID}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie },
    });
    expect(deleteRes.status).toBe(404);
  });

  it('enrolls controlled & full anonymous devices with unique 10-digit nodeId and rejects invalid bodies/rate limits', async () => {
    const app = makeApp();
    const testIp = '198.51.100.10';

    const ctrlRes = await app.request('/api/enroll/anonymous', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-ip': testIp },
      body: JSON.stringify({
        os: 'win',
        arch: 'x64',
        abiProfile: 'modern',
        nodeRole: NODE_ROLE.CONTROLLED,
        deviceName: 'My Unclaimed Win PC',
      }),
    });
    expect(ctrlRes.status).toBe(201);
    const ctrl = await ctrlRes.json() as {
      serverId: string;
      token: string;
      nodeId: string;
      serverUrl: string;
      claimState: string;
      nodeRole: string;
      anonymousExpiresAt: number;
    };
    expect(ctrl.claimState).toBe(SERVER_CLAIM_STATE.UNCLAIMED);
    expect(ctrl.nodeRole).toBe(NODE_ROLE.CONTROLLED);
    expect(ctrl.nodeId).toMatch(/^[5-9][0-9]{9}$/);
    expect(ctrl.token.length).toBeGreaterThanOrEqual(32);

    const dbCtrl = await getServerById(db, ctrl.serverId);
    expect(dbCtrl).toMatchObject({
      id: ctrl.serverId,
      user_id: ANONYMOUS_USER_ID,
      node_id: ctrl.nodeId,
      node_role: NODE_ROLE.CONTROLLED,
      exec_enabled: false,
      claim_state: SERVER_CLAIM_STATE.UNCLAIMED,
    });
    const pubCtrl = await db.queryOne<{ public_id: string; server_id: string }>(
      `SELECT p.public_id, e.server_id
         FROM remote_desktop_public_ids p
         JOIN remote_desktop_host_endpoints e ON e.host_id = p.host_id
        WHERE p.public_id = $1 AND p.status = 'active' AND p.retired_at IS NULL`,
      [ctrl.nodeId],
    );
    expect(pubCtrl?.server_id).toBe(ctrl.serverId);

    const fullRes = await app.request('/api/enroll/anonymous', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-ip': testIp },
      body: JSON.stringify({
        os: 'darwin',
        arch: 'arm64',
        nodeRole: NODE_ROLE.FULL,
        deviceName: 'My Unclaimed Mac',
      }),
    });
    expect(fullRes.status).toBe(201);
    const full = await fullRes.json() as typeof ctrl;
    expect(full.nodeRole).toBe(NODE_ROLE.FULL);
    expect(full.nodeId).toMatch(/^[5-9][0-9]{9}$/);
    expect(full.nodeId).not.toBe(ctrl.nodeId);

    const dbFull = await getServerById(db, full.serverId);
    expect(dbFull?.node_id).toBeNull();
    expect(dbFull?.claim_state).toBe(SERVER_CLAIM_STATE.UNCLAIMED);

    // Unclaimed credential is strictly rejected by normal authenticated REST routes
    const machinesRes = await app.request('/api/machines', {
      headers: {
        authorization: `Bearer ${ctrl.token}`,
        [SERVER_ID_HEADER]: ctrl.serverId,
      },
    });
    expect(machinesRes.status).toBe(403);

    const serverRenameRes = await app.request(`/api/server/${ctrl.serverId}/name`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ctrl.token}`,
        [SERVER_ID_HEADER]: ctrl.serverId,
      },
      body: JSON.stringify({ name: 'hacked' }),
    });
    expect(serverRenameRes.status).toBe(403);

    // Invalid controlled payload is rejected
    const badRes = await app.request('/api/enroll/anonymous', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-ip': testIp },
      body: JSON.stringify({
        os: 'plan9',
        arch: 'x64',
        nodeRole: NODE_ROLE.CONTROLLED,
      }),
    });
    expect(badRes.status).toBe(400);

    // Hourly per-IP limit (2 created above; 3 more succeed; 6th returns 429)
    for (let i = 0; i < ANONYMOUS_ENROLL_PER_IP_HOURLY - 2; i += 1) {
      const ok = await app.request('/api/enroll/anonymous', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-ip': testIp },
        body: JSON.stringify({ os: 'linux', arch: 'x64', nodeRole: NODE_ROLE.CONTROLLED }),
      });
      expect(ok.status).toBe(201);
    }
    const limited = await app.request('/api/enroll/anonymous', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-ip': testIp },
      body: JSON.stringify({ os: 'linux', arch: 'x64', nodeRole: NODE_ROLE.CONTROLLED }),
    });
    expect(limited.status).toBe(429);
  });

  it('supports immediate local-password and attended-direct RD on unclaimed nodes, then atomically claims preserving nodeId/token and prevents hijack', async () => {
    const app = makeApp();
    const ownerId = `u_${randomUUID()}`;
    const guestId = `u_${randomUUID()}`;
    const attackerId = `u_${randomUUID()}`;
    const teamId = `t_${randomUUID()}`;
    await createUser(db, ownerId);
    await createUser(db, guestId);
    await createUser(db, attackerId);
    await seedTeam(teamId, 'DeskOps', ownerId);

    const ownerCookie = await createAccountSessionCookie(ownerId);
    const guestCookie = await createAccountSessionCookie(guestId);
    const attackerCookie = await createAccountSessionCookie(attackerId);

    // 1. Enroll anonymous controlled device
    const enrollRes = await app.request('/api/enroll/anonymous', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.5' },
      body: JSON.stringify({
        os: 'win',
        arch: 'x64',
        nodeRole: NODE_ROLE.CONTROLLED,
        deviceName: 'Lobby Station',
      }),
    });
    expect(enrollRes.status).toBe(201);
    const enrolled = await enrollRes.json() as {
      serverId: string;
      token: string;
      nodeId: string;
      claimState: string;
    };

    // Simulate online unclaimed node advertising RD + local consent capabilities
    const caps = [
      REMOTE_DESKTOP_CAPABILITY,
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.WINDOWS,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.WINDOWS_DXGI,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_INPUT_CAPABILITY,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY,
    ];
    await db.execute(
      `UPDATE servers
          SET status = $2, last_heartbeat_at = $3, controlled_capabilities = $4::jsonb
        WHERE id = $1`,
      [enrolled.serverId, MACHINE_PRESENCE_STATUS.ONLINE, Date.now(), JSON.stringify(caps)],
    );

    const endpoint = await db.queryOne<{ host_id: string }>(
      'SELECT host_id FROM remote_desktop_host_endpoints WHERE server_id = $1',
      [enrolled.serverId],
    );
    expect(endpoint).not.toBeNull();

    // 2a. Local password set & verify succeeds while UNCLAIMED
    const peppers = createServerUnattendedPasswordPepperRing(SERVER_SECRET);
    await mutateLocalMachinePassword(db, {
      hostId: endpoint!.host_id,
      serverId: enrolled.serverId,
      action: 'set',
      password: 'AnonymousNodePass-2026!',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONE_HOUR,
      peppers,
      kdf: fastKdf,
      now: Date.now(),
    });
    const dummyVerifier = await createVersionedDummyVerifier({ peppers, kdf: fastKdf });
    const availability = async () => 'online' as const;
    const proofSvc = new RemoteDesktopUnattendedPasswordProofService({
      verifier: new RemoteDesktopUnattendedPasswordService({
        targets: new PostgresUnattendedPasswordTargetRepository(db, availability),
        rateLimiter: new LayeredUnattendedPasswordRateLimiter(
          new PostgresUnattendedPasswordRateLimitStore(db),
          SERVER_SECRET,
        ),
        peppers,
        dummyVerifier,
        kdf: fastKdf,
        timing: { now: () => Date.now(), sleep: async () => {}, jitter: () => 0 },
      }),
      bootstrapIssuer: new PostgresUnattendedPasswordControlBootstrapIssuer(db, {
        hostAvailability: availability,
      }),
    });
    const browser = makeBrowserKey();
    const pwProof = await proofSvc.prove({
      publicNodeId: enrolled.nodeId,
      password: 'AnonymousNodePass-2026!',
      browserPublicKeySpki: browser.spki,
      browserKeyThumbprint: browser.thumbprint,
      actorUserId: guestId,
      source: '203.0.113.99',
      now: Date.now(),
    });
    expect(pwProof.ok).toBe(true);

    // 2b. Attended direct request also works while UNCLAIMED using the same 10-digit nodeId
    const attendedRes = await app.request('/api/remote-desktop/guest/attended-request', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: guestCookie },
      body: JSON.stringify({
        publicNodeId: Number(enrolled.nodeId),
        browserPublicKeySpki: browser.spki,
        browserKeyThumbprint: browser.thumbprint,
      }),
    });
    expect(attendedRes.status).toBe(200);
    const attendedBody = await attendedRes.json() as { bootstrapTicket: string; serverId: string; hostId: string };
    expect(attendedBody.serverId).toBe(enrolled.serverId);
    const redeemed = await redeemBootstrapForRoute({
      db,
      proof: {
        ticket: attendedBody.bootstrapTicket,
        browserKeyThumbprint: browser.thumbprint,
        signature: browser.signBootstrap(attendedBody.bootstrapTicket),
      },
      redeemingServerId: enrolled.serverId,
      routeGeneration: 1,
      clientIp: '127.0.0.1',
      now: Date.now(),
    });
    expect(redeemed?.actor.source).toBe(REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK);

    // 3. Create QR auth session (`claim_only`) authenticated as the unclaimed daemon
    const createQrRes = await app.request('/api/qr-auth/create', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${enrolled.token}`,
        [SERVER_ID_HEADER]: enrolled.serverId,
      },
      body: JSON.stringify({ mode: QR_AUTH_MODE.CLAIM_ONLY }),
    });
    expect(createQrRes.status).toBe(201);
    const createdQr = await createQrRes.json() as {
      sessionId: string;
      pollSecret: string;
      qrUrl: string;
      qrDeepLink: string;
      mode: string;
      expiresAt: number;
    };
    expect(createdQr.mode).toBe(QR_AUTH_MODE.CLAIM_ONLY);
    expect(createdQr.qrUrl).not.toContain(enrolled.token);
    expect(createdQr.qrUrl).not.toContain(createdQr.pollSecret);

    const parsedUrl = parseQrAuthPayload(createdQr.qrUrl);
    const parsedDeepLink = parseQrAuthPayload(createdQr.qrDeepLink);
    expect(parsedUrl).toMatchObject({ sessionId: createdQr.sessionId });
    expect(parsedDeepLink).toMatchObject({ sessionId: createdQr.sessionId, qrSecret: parsedUrl!.qrSecret });

    // 4. Inspect before confirm shows device info & user's teams without consuming
    const inspectRes = await app.request(
      `/api/qr-auth/inspect?s=${encodeURIComponent(parsedUrl!.sessionId)}&t=${encodeURIComponent(parsedUrl!.qrSecret)}`,
      { headers: { cookie: ownerCookie } },
    );
    expect(inspectRes.status).toBe(200);
    const inspected = await inspectRes.json() as {
      ok: boolean;
      status: string;
      device: { serverId: string; nodeId: string; name: string; claimState: string } | null;
      teams: Array<{ id: string; name: string }>;
    };
    expect(inspected.status).toBe(QR_AUTH_STATUS.PENDING);
    expect(inspected.device).toMatchObject({
      serverId: enrolled.serverId,
      nodeId: enrolled.nodeId,
      name: 'Lobby Station',
      claimState: SERVER_CLAIM_STATE.UNCLAIMED,
    });
    expect(inspected.teams.some((t) => t.id === teamId)).toBe(true);

    // Non-member team is rejected
    const badTeamConfirm = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: attackerCookie },
      body: JSON.stringify({
        sessionId: parsedUrl!.sessionId,
        qrSecret: parsedUrl!.qrSecret,
        teamId,
      }),
    });
    expect(badTeamConfirm.status).toBe(403);

    // 5. Concurrent confirm race between owner and attacker — only one succeeds!
    const [r1, r2] = await Promise.all([
      app.request('/api/qr-auth/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerCookie },
        body: JSON.stringify({
          sessionId: parsedUrl!.sessionId,
          qrSecret: parsedUrl!.qrSecret,
          teamId,
          deviceLabel: 'Reception Desk Win',
        }),
      }),
      app.request('/api/qr-auth/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: attackerCookie },
        body: JSON.stringify({
          sessionId: parsedUrl!.sessionId,
          qrSecret: parsedUrl!.qrSecret,
        }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winner = r1.status === 200 ? { res: r1, winnerId: ownerId, teamId } : { res: r2, winnerId: attackerId, teamId: null };
    const winBody = await winner.res.json() as { claimed: boolean; serverId: string; nodeId: string };
    expect(winBody).toMatchObject({
      claimed: true,
      serverId: enrolled.serverId,
      nodeId: enrolled.nodeId,
    });

    // Verify ownership, 10-digit nodeId, token_hash, RD host/endpoint, and unattended password all transferred intact!
    const postServer = await getServerById(db, enrolled.serverId);
    expect(postServer).toMatchObject({
      id: enrolled.serverId,
      user_id: winner.winnerId,
      team_id: winner.teamId,
      node_id: enrolled.nodeId,
      token_hash: sha256Hex(enrolled.token),
      claim_state: SERVER_CLAIM_STATE.CLAIMED,
      anonymous_expires_at: null,
    });
    const postHost = await db.queryOne<{ owner_user_id: string }>(
      'SELECT owner_user_id FROM remote_desktop_hosts WHERE id = $1',
      [endpoint!.host_id],
    );
    expect(postHost?.owner_user_id).toBe(winner.winnerId);
    const postEndpoint = await db.queryOne<{ owner_user_id: string; server_id: string }>(
      'SELECT owner_user_id, server_id FROM remote_desktop_host_endpoints WHERE host_id = $1',
      [endpoint!.host_id],
    );
    expect(postEndpoint).toEqual({ owner_user_id: winner.winnerId, server_id: enrolled.serverId });
    const postPassword = await db.queryOne<{ host_id: string }>(
      'SELECT host_id FROM remote_desktop_unattended_passwords WHERE host_id = $1 AND disabled_at IS NULL',
      [endpoint!.host_id],
    );
    expect(postPassword?.host_id).toBe(endpoint!.host_id);

    // 6. Claimed device rejects `claim_only` QR creation and hijack attempts by other users
    const hijackCreateRes = await app.request('/api/qr-auth/create', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${enrolled.token}`,
        [SERVER_ID_HEADER]: enrolled.serverId,
      },
      body: JSON.stringify({ mode: QR_AUTH_MODE.CLAIM_ONLY }),
    });
    expect(hijackCreateRes.status).toBe(409);

    // 7. Poll shows `confirmed` + no loginExchangeCode in claim_only mode, then consumed on 2nd poll
    const poll1 = await app.request('/api/qr-auth/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: createdQr.sessionId, pollSecret: createdQr.pollSecret }),
    });
    expect(poll1.status).toBe(200);
    const poll1Body = await poll1.json() as { status: string; claimed: boolean; loginExchangeCode?: string };
    expect(poll1Body.status).toBe(QR_AUTH_STATUS.CONFIRMED);
    expect(poll1Body.claimed).toBe(true);
    expect(poll1Body.loginExchangeCode).toBeUndefined();

    const poll2 = await app.request('/api/qr-auth/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: createdQr.sessionId, pollSecret: createdQr.pollSecret }),
    });
    expect(poll2.status).toBe(200);
    expect((await poll2.json() as { status: string }).status).toBe(QR_AUTH_STATUS.CONSUMED);
  });

  it('supports login_and_claim QR flow issuing single-use API key while rejecting replay & hijacked login', async () => {
    const app = makeApp();
    const userId = `u_${randomUUID()}`;
    const otherId = `u_${randomUUID()}`;
    await createUser(db, userId);
    await createUser(db, otherId);
    const userCookie = await createAccountSessionCookie(userId);
    const otherCookie = await createAccountSessionCookie(otherId);

    // Enroll anonymous node, then create login_and_claim QR bound to that unclaimed device
    const enrollRes = await app.request('/api/enroll/anonymous', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.88' },
      body: JSON.stringify({ nodeRole: NODE_ROLE.FULL, deviceName: 'aiDesk Desktop' }),
    });
    expect(enrollRes.status).toBe(201);
    const device = await enrollRes.json() as { serverId: string; token: string; nodeId: string };

    const createQrRes = await app.request('/api/qr-auth/create', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${device.token}`,
        [SERVER_ID_HEADER]: device.serverId,
      },
      body: JSON.stringify({ mode: QR_AUTH_MODE.LOGIN_AND_CLAIM }),
    });
    expect(createQrRes.status).toBe(201);
    const created = await createQrRes.json() as { sessionId: string; pollSecret: string; qrUrl: string };
    const parsed = parseQrAuthPayload(created.qrUrl)!;

    // Confirm on mobile as userId
    const confirmRes = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userCookie },
      body: JSON.stringify({ sessionId: parsed.sessionId, qrSecret: parsed.qrSecret }),
    });
    expect(confirmRes.status).toBe(200);

    // Poll retrieves one-time loginExchangeCode
    const pollRes = await app.request('/api/qr-auth/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: created.sessionId, pollSecret: created.pollSecret }),
    });
    expect(pollRes.status).toBe(200);
    const pollData = await pollRes.json() as { status: string; loginExchangeCode?: string };
    expect(pollData.status).toBe(QR_AUTH_STATUS.CONFIRMED);
    expect(typeof pollData.loginExchangeCode).toBe('string');

    // Exchange grants an active API key usable immediately on /api/machines
    const exchangeRes = await app.request('/api/qr-auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: created.sessionId,
        pollSecret: created.pollSecret,
        loginExchangeCode: pollData.loginExchangeCode,
      }),
    });
    expect(exchangeRes.status).toBe(200);
    const exchanged = await exchangeRes.json() as {
      apiKey: string;
      userId: string;
      serverId: string;
      nodeId: string;
    };
    expect(exchanged.userId).toBe(userId);
    expect(exchanged.serverId).toBe(device.serverId);
    expect(exchanged.nodeId).toBe(device.nodeId);
    expect(exchanged.apiKey.startsWith('deck_')).toBe(true);

    const authMachinesRes = await app.request('/api/machines', {
      headers: { authorization: `Bearer ${exchanged.apiKey}` },
    });
    expect(authMachinesRes.status).toBe(200);

    // Replaying exchange fails 409
    const replayRes = await app.request('/api/qr-auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: created.sessionId,
        pollSecret: created.pollSecret,
        loginExchangeCode: pollData.loginExchangeCode,
      }),
    });
    expect(replayRes.status).toBe(409);

    // Another user cannot scan login_and_claim QR for a device already owned by userId
    const secondQr = await app.request('/api/qr-auth/create', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${device.token}`,
        [SERVER_ID_HEADER]: device.serverId,
      },
      body: JSON.stringify({ mode: QR_AUTH_MODE.LOGIN_AND_CLAIM }),
    });
    expect(secondQr.status).toBe(201);
    const secondParsed = parseQrAuthPayload((await secondQr.json() as { qrUrl: string }).qrUrl)!;
    const otherInspect = await app.request(
      `/api/qr-auth/inspect?s=${encodeURIComponent(secondParsed.sessionId)}&t=${encodeURIComponent(secondParsed.qrSecret)}`,
      { headers: { cookie: otherCookie } },
    );
    expect(otherInspect.status).toBe(409);
  });

  it('sweeps expired offline unclaimed servers and stale QR sessions without touching online or claimed servers', async () => {
    const app = makeApp();
    const userId = `u_${randomUUID()}`;
    await createUser(db, userId);
    const userCookie = await createAccountSessionCookie(userId);

    const [sExpired, sOnline, sClaimed] = await Promise.all([
      app.request('/api/enroll/anonymous', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.10' },
        body: JSON.stringify({ os: 'linux', arch: 'x64', nodeRole: NODE_ROLE.CONTROLLED }),
      }).then((r) => r.json() as Promise<{ serverId: string; nodeId: string }>),
      app.request('/api/enroll/anonymous', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.11' },
        body: JSON.stringify({ os: 'linux', arch: 'x64', nodeRole: NODE_ROLE.CONTROLLED }),
      }).then((r) => r.json() as Promise<{ serverId: string }>),
      app.request('/api/enroll/anonymous', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.12' },
        body: JSON.stringify({ os: 'linux', arch: 'x64', nodeRole: NODE_ROLE.CONTROLLED }),
      }).then((r) => r.json() as Promise<{ serverId: string; token: string }>),
    ]);

    const claimQr = await app.request('/api/qr-auth/create', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${sClaimed.token}`,
        [SERVER_ID_HEADER]: sClaimed.serverId,
      },
      body: JSON.stringify({ mode: QR_AUTH_MODE.CLAIM_ONLY }),
    }).then((r) => r.json() as Promise<{ qrUrl: string }>);
    const claimParsed = parseQrAuthPayload(claimQr.qrUrl)!;
    const claimConfirm = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userCookie },
      body: JSON.stringify({ sessionId: claimParsed.sessionId, qrSecret: claimParsed.qrSecret }),
    });
    expect(claimConfirm.status).toBe(200);

    const now = Date.now();
    await db.execute('UPDATE servers SET anonymous_expires_at = $2 WHERE id = $1', [sExpired.serverId, now - 1_000]);
    await db.execute(`UPDATE servers SET status = 'online', anonymous_expires_at = $2 WHERE id = $1`, [sOnline.serverId, now - 1_000]);
    await db.execute('UPDATE servers SET anonymous_expires_at = $2 WHERE id = $1', [sClaimed.serverId, now - 1_000]);

    const qrRes = await app.request('/api/qr-auth/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.13' },
      body: JSON.stringify({ mode: QR_AUTH_MODE.LOGIN_AND_CLAIM }),
    }).then((r) => r.json() as Promise<{ sessionId: string }>);
    await db.execute('UPDATE qr_auth_sessions SET expires_at = $2 WHERE id = $1', [qrRes.sessionId, now - (25 * 3_600_000)]);

    const swept = await cleanupExpiredAnonymousServers(db, now);
    expect(swept.deletedServers).toBe(1);
    expect(swept.expiredQrSessions).toBe(1);

    expect(await getServerById(db, sExpired.serverId)).toBeNull();
    expect(await getServerById(db, sOnline.serverId)).not.toBeNull();
    expect(await getServerById(db, sClaimed.serverId)).not.toBeNull();
    expect(ANONYMOUS_ENROLL_GLOBAL_ACTIVE_CAP).toBeGreaterThan(0);
  });

  it('enforces per-IP and global anonymous quotas atomically under two concurrent connections', async () => {
    const db2 = createDatabase(process.env.TEST_DATABASE_URL!);
    try {
      const dummyEnv = {} as Env;
      const raceIp = '198.51.100.77';

      // Fill 4 of 5 hourly IP slots
      for (let i = 0; i < ANONYMOUS_ENROLL_PER_IP_HOURLY - 1; i += 1) {
        const seeded = await enrollAnonymousNode(db, dummyEnv, {
          os: 'linux',
          arch: 'x64',
          nodeRole: NODE_ROLE.CONTROLLED,
          clientIp: raceIp,
          serverUrl: 'https://app.im.codes',
          skipMemoryRateLimit: true,
        });
        expect(seeded.ok).toBe(true);
      }

      // Two concurrent requests on separate PG connections race for the 5th (final) hourly slot
      const [rA, rB] = await Promise.all([
        enrollAnonymousNode(db, dummyEnv, {
          os: 'linux',
          arch: 'x64',
          nodeRole: NODE_ROLE.CONTROLLED,
          clientIp: raceIp,
          serverUrl: 'https://app.im.codes',
          skipMemoryRateLimit: true,
        }),
        enrollAnonymousNode(db2, dummyEnv, {
          os: 'linux',
          arch: 'x64',
          nodeRole: NODE_ROLE.CONTROLLED,
          clientIp: raceIp,
          serverUrl: 'https://app.im.codes',
          skipMemoryRateLimit: true,
        }),
      ]);
      expect([rA.ok, rB.ok].filter(Boolean)).toHaveLength(1);
      const deniedIp = rA.ok ? rB : rA;
      expect(deniedIp).toMatchObject({ ok: false, status: 429, error: 'rate_limited' });

      const countIp = await db.queryOne<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM servers WHERE claim_state = 'unclaimed'`,
      );
      expect(countIp?.cnt).toBe(ANONYMOUS_ENROLL_PER_IP_HOURLY);

      // Now 5 unclaimed nodes exist globally; race two different IPs against globalActiveCap = 6 (1 slot left)
      const [gA, gB] = await Promise.all([
        enrollAnonymousNode(db, dummyEnv, {
          os: 'linux',
          arch: 'x64',
          nodeRole: NODE_ROLE.FULL,
          clientIp: '198.51.100.201',
          serverUrl: 'https://app.im.codes',
          skipMemoryRateLimit: true,
          quotaOverrides: { globalActiveCap: ANONYMOUS_ENROLL_PER_IP_HOURLY + 1 },
        }),
        enrollAnonymousNode(db2, dummyEnv, {
          os: 'linux',
          arch: 'x64',
          nodeRole: NODE_ROLE.FULL,
          clientIp: '198.51.100.202',
          serverUrl: 'https://app.im.codes',
          skipMemoryRateLimit: true,
          quotaOverrides: { globalActiveCap: ANONYMOUS_ENROLL_PER_IP_HOURLY + 1 },
        }),
      ]);
      expect([gA.ok, gB.ok].filter(Boolean)).toHaveLength(1);
      const deniedGlobal = gA.ok ? gB : gA;
      expect(deniedGlobal).toMatchObject({ ok: false, status: 503, error: 'anonymous_capacity_exceeded' });

      const countGlobal = await db.queryOne<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM servers WHERE claim_state = 'unclaimed'`,
      );
      expect(countGlobal?.cnt).toBe(ANONYMOUS_ENROLL_PER_IP_HOURLY + 1);
    } finally {
      await db2.close();
    }
  });

  it('rejects login_and_claim across all QR boundaries for controlled nodes while permitting full & standalone desktop login', async () => {
    const app = makeApp();
    const userId = `u_${randomUUID()}`;
    await createUser(db, userId);
    const userCookie = await createAccountSessionCookie(userId);

    // 1. Controlled node cannot create login_and_claim via HTTP
    const ctrlEnroll = await app.request('/api/enroll/anonymous', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.55' },
      body: JSON.stringify({ os: 'win', arch: 'x64', nodeRole: NODE_ROLE.CONTROLLED }),
    }).then((r) => r.json() as Promise<{ serverId: string; token: string }>);

    const ctrlLoginCreate = await app.request('/api/qr-auth/create', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ctrlEnroll.token}`,
        [SERVER_ID_HEADER]: ctrlEnroll.serverId,
      },
      body: JSON.stringify({ mode: QR_AUTH_MODE.LOGIN_AND_CLAIM }),
    });
    expect(ctrlLoginCreate.status).toBe(403);
    expect(await ctrlLoginCreate.json()).toEqual({ error: 'controlled_node_claim_only' });

    // 2. Service-level defense-in-depth: even if a QR row targets a controlled node with login_and_claim,
    // inspect, confirm, poll, and exchange all refuse login token issuance.
    const forcedSession = await createQrAuthSession(db, {
      mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
      targetServerId: ctrlEnroll.serverId,
      expectedClaimState: SERVER_CLAIM_STATE.UNCLAIMED,
      origin: 'http://localhost',
      ip: '127.0.0.1',
    });
    const inspectForced = await inspectQrAuthSession(db, {
      sessionId: forcedSession.sessionId,
      qrSecret: forcedSession.qrSecret,
      userId,
    });
    expect(inspectForced).toEqual({ ok: false, status: 403, error: 'controlled_node_claim_only' });

    const confirmForced = await confirmQrAuthSession(db, {
      sessionId: forcedSession.sessionId,
      qrSecret: forcedSession.qrSecret,
      userId,
      ip: '127.0.0.1',
    });
    expect(confirmForced).toEqual({ ok: false, status: 403, error: 'controlled_node_claim_only' });

    // Even a manually confirmed row cannot mint loginExchangeCode on poll or API key on exchange
    await db.execute(
      `UPDATE qr_auth_sessions SET status = 'confirmed', claimed_by_user_id = $2, confirmed_at = $3 WHERE id = $1`,
      [forcedSession.sessionId, userId, Date.now()],
    );
    const pollForced = await pollQrAuthSession(db, {
      sessionId: forcedSession.sessionId,
      pollSecret: forcedSession.pollSecret,
    });
    expect(pollForced).toMatchObject({ ok: true, status: QR_AUTH_STATUS.CONFIRMED });
    if (pollForced.ok && pollForced.status === QR_AUTH_STATUS.CONFIRMED) {
      expect(pollForced.loginExchangeCode).toBeUndefined();
    }

    const fakeCode = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
    await db.execute(
      `UPDATE qr_auth_sessions SET status = 'consumed', consumed_at = $2, login_exchange_hash = $3 WHERE id = $1`,
      [forcedSession.sessionId, Date.now(), sha256Hex(fakeCode)],
    );
    const exchangeForced = await exchangeQrAuthSession(db, {
      sessionId: forcedSession.sessionId,
      pollSecret: forcedSession.pollSecret,
      loginExchangeCode: fakeCode,
      ip: '127.0.0.1',
    });
    expect(exchangeForced).toEqual({ ok: false, status: 403, error: 'controlled_node_claim_only' });

    // 3. Standalone desktop UI (`targetServerId = null`) cleanly completes login_and_claim
    const standaloneCreate = await app.request('/api/qr-auth/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.56' },
      body: JSON.stringify({ mode: QR_AUTH_MODE.LOGIN_AND_CLAIM }),
    });
    expect(standaloneCreate.status).toBe(201);
    const standalone = await standaloneCreate.json() as { sessionId: string; pollSecret: string; qrUrl: string };
    const sParsed = parseQrAuthPayload(standalone.qrUrl)!;

    const standaloneInspect = await app.request(
      `/api/qr-auth/inspect?s=${encodeURIComponent(sParsed.sessionId)}&t=${encodeURIComponent(sParsed.qrSecret)}`,
      { headers: { cookie: userCookie } },
    );
    expect(standaloneInspect.status).toBe(200);
    expect((await standaloneInspect.json() as { device: unknown }).device).toBeNull();

    const standaloneConfirm = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userCookie },
      body: JSON.stringify({ sessionId: sParsed.sessionId, qrSecret: sParsed.qrSecret }),
    });
    expect(standaloneConfirm.status).toBe(200);

    const standalonePoll = await app.request('/api/qr-auth/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: standalone.sessionId, pollSecret: standalone.pollSecret }),
    });
    expect(standalonePoll.status).toBe(200);
    const sPollBody = await standalonePoll.json() as { status: string; loginExchangeCode: string };
    expect(sPollBody.status).toBe(QR_AUTH_STATUS.CONFIRMED);

    const standaloneExchange = await app.request('/api/qr-auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: standalone.sessionId,
        pollSecret: standalone.pollSecret,
        loginExchangeCode: sPollBody.loginExchangeCode,
      }),
    });
    expect(standaloneExchange.status).toBe(200);
    const sExchanged = await standaloneExchange.json() as { apiKey: string; serverId: string | null; userId: string };
    expect(sExchanged.userId).toBe(userId);
    expect(sExchanged.serverId).toBeNull();
    expect(sExchanged.apiKey.startsWith('deck_')).toBe(true);
  });
});
