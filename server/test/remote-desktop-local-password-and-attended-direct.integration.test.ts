/**
 * Real PostgreSQL integration tests for:
 *  - Migration 146 (`remote_desktop_unattended_passwords` & `rd_guest_sessions_actor_link_check`)
 *  - Passwordless direct attended request (`POST /api/remote-desktop/guest/attended-request`),
 *    enterprise isolation, `localConsent` capability gate, bootstrap redemption (`link_id IS NULL`),
 *    and route resume
 *  - Timed local password expiration (`1h` / `1d`)
 *  - Single-use (`once`) atomic `FOR UPDATE` race protection, 2nd caller refusal, and same-guest
 *    flash-disconnect recovery within `FLASH_RECOVER_WINDOW_MS` + route teardown hook
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Hono } from 'hono';
import type WebSocket from 'ws';
import { createDatabase, type Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser } from '../src/db/queries.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { COOKIE_SESSION } from '../../shared/cookie-names.js';
import { MACHINE_PRESENCE_STATUS, NODE_ROLE } from '../../shared/remote-exec.js';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_PROTOCOL_VERSION,
  REMOTE_DESKTOP_TERMINAL_REASON,
} from '../../shared/remote-desktop.js';
import {
  CONTROLLED_NODE_ABI_EDGE,
  CONTROLLED_NODE_ABI_PROFILE_FIELD,
} from '../../shared/controlled-node-abi.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
} from '../../shared/remote-desktop-platform.js';
import {
  REMOTE_DESKTOP_ACTOR_SOURCE,
  REMOTE_DESKTOP_CONSENT_DECISION,
  REMOTE_DESKTOP_CONSENT_MSG,
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_PASSWORD_FLASH_RECOVER_WINDOW_MS,
  REMOTE_DESKTOP_NODE_CONTEXT_MSG,
  REMOTE_DESKTOP_PASSWORD_POLICY,
  remoteDesktopBootstrapSignaturePreimage,
} from '../../shared/remote-desktop-access.js';
import {
  ensureCanonicalHostForServer,
  allocateActivePublicNodeId,
} from '../src/services/remote-desktop-host-identity.js';
import { enrollRoutes } from '../src/routes/enroll.js';
import { remoteDesktopGuestAccessRoutes } from '../src/routes/remote-desktop-guest-access.js';
import {
  LocalPasswordMutationError,
  PostgresUnattendedPasswordTargetRepository,
  RemoteDesktopUnattendedPasswordProofService,
  RemoteDesktopUnattendedPasswordService,
  PostgresUnattendedPasswordRateLimitStore,
  LayeredUnattendedPasswordRateLimiter,
  PostgresUnattendedPasswordControlBootstrapIssuer,
  UNATTENDED_PASSWORD_RESULT,
  createServerUnattendedPasswordPepperRing,
  createVersionedDummyVerifier,
  mutateLocalMachinePassword,
  queryLocalMachinePasswordState,
  requestAttendedDirectProof,
  type UnattendedPasswordKdf,
} from '../src/services/remote-desktop-unattended-password.js';
import {
  redeemBootstrapForRoute,
  resolveActiveGuestRouteForResume,
} from '../src/services/remote-desktop-guest-bootstrap.js';
import { RemoteDesktopRouter } from '../src/ws/remote-desktop-router.js';
import { WsBridge } from '../src/ws/bridge.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';

class MockSocket extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  closed: Array<{ code?: number; reason?: string }> = [];
  send(payload: string, _opts?: unknown, cb?: () => void) {
    this.sent.push(payload);
    cb?.();
  }
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closed.push({ code, reason });
    this.emit('close');
  }
}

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

async function seedControlledHost(input: {
  withLocalConsent: boolean;
}): Promise<{
  ownerUserId: string;
  requesterUserId: string;
  serverId: string;
  hostId: string;
  publicNodeId: string;
}> {
  const ownerUserId = `u_${randomUUID()}`;
  const requesterUserId = `u_${randomUUID()}`;
  await createUser(db, ownerUserId);
  await createUser(db, requesterUserId);
  const caps = [
    REMOTE_DESKTOP_CAPABILITY,
    REMOTE_DESKTOP_SESSION_CAPABILITY,
    REMOTE_DESKTOP_PLATFORM_CAPABILITY.WINDOWS,
    REMOTE_DESKTOP_CAPTURE_CAPABILITY.WINDOWS_DXGI,
    REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
    REMOTE_DESKTOP_INPUT_CAPABILITY,
    REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
    ...(input.withLocalConsent ? [REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY] : []),
  ];
  const serverId = `s_${randomUUID()}`;
  await createServer(db, serverId, ownerUserId, `srv-${serverId.slice(0, 8)}`, `hash-${serverId}`, undefined, NODE_ROLE.CONTROLLED);
  const now = Date.now();
  await db.execute(
    `UPDATE servers
        SET status = $2, last_heartbeat_at = $3, exec_enabled = TRUE, controlled_capabilities = $4::jsonb, os = 'win32'
      WHERE id = $1`,
    [serverId, MACHINE_PRESENCE_STATUS.ONLINE, now, JSON.stringify(caps)],
  );
  const host = await ensureCanonicalHostForServer({ db, serverId, now });
  const alloc = await allocateActivePublicNodeId({ db, hostId: host.hostId, now });
  return {
    ownerUserId,
    requesterUserId,
    serverId,
    hostId: host.hostId,
    publicNodeId: alloc.publicId,
  };
}

async function createAccountSessionCookie(userId: string): Promise<string> {
  const jwt = signJwt(
    { sub: userId, type: 'web' },
    JWT_SECRET,
    3600,
  );
  return `${COOKIE_SESSION}=${jwt}`;
}

function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = {
      DB: db,
      JWT_SIGNING_KEY: JWT_SECRET,
      BOT_ENCRYPTION_KEY: SERVER_SECRET,
    } as unknown as Env;
    await next();
  });
  app.route('/api/enroll', enrollRoutes);
  app.route('/api', remoteDesktopGuestAccessRoutes);
  return app;
}

async function buildProofService(nowRef: { current: number }) {
  const peppers = createServerUnattendedPasswordPepperRing(SERVER_SECRET);
  const dummyVerifier = await createVersionedDummyVerifier({ peppers, kdf: fastKdf });
  const availability = async () => 'online' as const;
  const verifier = new RemoteDesktopUnattendedPasswordService({
    targets: new PostgresUnattendedPasswordTargetRepository(db, availability, () => nowRef.current),
    rateLimiter: new LayeredUnattendedPasswordRateLimiter(
      new PostgresUnattendedPasswordRateLimitStore(db),
      SERVER_SECRET,
    ),
    peppers,
    dummyVerifier,
    kdf: fastKdf,
    timing: { now: () => nowRef.current, sleep: async () => {}, jitter: () => 0 },
  });
  const issuer = new PostgresUnattendedPasswordControlBootstrapIssuer(db, {
    hostAvailability: availability,
  });
  return new RemoteDesktopUnattendedPasswordProofService({ verifier, bootstrapIssuer: issuer });
}

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});

afterEach(() => {
  __setLoadedEnterpriseServerPluginForTests(null);
});

afterAll(async () => {
  await db.close();
});

describe('PG integration: passwordless attended direct & local password expiry / once flash recovery', () => {
  it('supports authenticated POST /api/remote-desktop/guest/attended-request, redeems linkless attended session, and enforces localConsent + enterprise barrier', async () => {
    const consentHost = await seedControlledHost({ withLocalConsent: true });
    const noConsentHost = await seedControlledHost({ withLocalConsent: false });
    const app = makeApp();
    const browser = makeBrowserKey();
    const cookie = await createAccountSessionCookie(consentHost.requesterUserId);

    // 1. Unauthenticated caller fails closed with 401
    const unauth = await app.request('/api/remote-desktop/guest/attended-request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        publicNodeId: Number(consentHost.publicNodeId),
        browserPublicKeySpki: browser.spki,
        browserKeyThumbprint: browser.thumbprint,
      }),
    });
    expect(unauth.status).toBe(401);

    // 2. Host without localConsent capability rejected
    const noConsentRes = await app.request('/api/remote-desktop/guest/attended-request', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        publicNodeId: Number(noConsentHost.publicNodeId),
        browserPublicKeySpki: browser.spki,
        browserKeyThumbprint: browser.thumbprint,
      }),
    });
    expect(noConsentRes.status).toBe(404);
    expect(await noConsentRes.json()).toEqual({ status: 'device_offline' });

    // 3. Enterprise share guard denies managed host
    __setLoadedEnterpriseServerPluginForTests({
      name: 'enterprise-test',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes: () => {},
      authorizeServerShareInTx: async () => ({
        allowed: false,
        status: 403,
        error: 'enterprise_external_share_forbidden',
      }),
    });
    const eeDenied = await app.request('/api/remote-desktop/guest/attended-request', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        publicNodeId: Number(consentHost.publicNodeId),
        browserPublicKeySpki: browser.spki,
        browserKeyThumbprint: browser.thumbprint,
      }),
    });
    expect(eeDenied.status).toBe(404);
    expect(await eeDenied.json()).toEqual({ status: 'device_offline' });

    // 4. Success: issues bootstrap (linkId=null, actorSource='attended_link', actorUserId=requester), redeems and resumes!
    __setLoadedEnterpriseServerPluginForTests(null);
    const okRes = await app.request('/api/remote-desktop/guest/attended-request', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        publicNodeId: Number(consentHost.publicNodeId),
        browserPublicKeySpki: browser.spki,
        browserKeyThumbprint: browser.thumbprint,
      }),
    });
    expect(okRes.status).toBe(200);
    const ready = await okRes.json() as {
      status: string;
      serverId: string;
      hostId: string;
      bootstrapTicket: string;
      mode: string;
      source: string;
    };
    expect(ready).toMatchObject({
      status: 'ready',
      serverId: consentHost.serverId,
      hostId: consentHost.hostId,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
    });

    const now = Date.now();
    const redeemed = await redeemBootstrapForRoute({
      db,
      proof: {
        ticket: ready.bootstrapTicket,
        browserKeyThumbprint: browser.thumbprint,
        signature: browser.signBootstrap(ready.bootstrapTicket),
      },
      redeemingServerId: consentHost.serverId,
      routeGeneration: 1,
      clientIp: '127.0.0.1',
      now,
    });
    expect(redeemed).not.toBeNull();
    expect(redeemed!.actor).toMatchObject({
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      hostId: consentHost.hostId,
      linkId: null,
      actorUserId: consentHost.requesterUserId,
      publicNodeId: Number(consentHost.publicNodeId),
    });

    // Activate route row to verify resolveActiveGuestRouteForResume reconstruction with link_id = NULL
    await db.execute(
      `UPDATE remote_desktop_host_routes
          SET state = 'active', activated_at = $2, updated_at = $2
        WHERE route_id = $1`,
      [redeemed!.sessionId, now],
    );
    const resumed = await resolveActiveGuestRouteForResume({
      db,
      serverId: consentHost.serverId,
      sessionId: redeemed!.sessionId,
      endpointGeneration: 2,
      now: now + 1000,
    });
    expect(resumed).not.toBeNull();
    expect(resumed!.actor).toMatchObject({
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      linkId: null,
      actorUserId: consentHost.requesterUserId,
    });
  });

  it('rejects expired 1h local passwords and enforces single_use atomic claim + same-guest flash recovery across router close', async () => {
    const host = await seedControlledHost({ withLocalConsent: true });
    const peppers = createServerUnattendedPasswordPepperRing(SERVER_SECRET);
    const nowRef = { current: Date.now() };
    const proofService = await buildProofService(nowRef);
    const browserA = makeBrowserKey();
    const browserB = makeBrowserKey();
    const secretPw = 'Timed-Or-Once-Password-2026!';

    // 1. Timed 1h policy expires cleanly after 3_600_000 ms
    const oneHourState = await mutateLocalMachinePassword(db, {
      hostId: host.hostId,
      serverId: host.serverId,
      action: 'set',
      password: secretPw,
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONE_HOUR,
      peppers,
      kdf: fastKdf,
      now: nowRef.current,
    });
    expect(oneHourState.enabled).toBe(true);
    expect(oneHourState.expiresAt).toBe(nowRef.current + 3_600_000);

    nowRef.current += 3_600_001;
    const expiredQuery = await queryLocalMachinePasswordState(db, {
      hostId: host.hostId,
      now: nowRef.current,
    });
    expect(expiredQuery.enabled).toBe(false);
    const expiredProof = await proofService.prove({
      publicNodeId: host.publicNodeId,
      password: secretPw,
      browserPublicKeySpki: browserA.spki,
      browserKeyThumbprint: browserA.thumbprint,
      actorUserId: host.requesterUserId,
      source: '10.0.0.1',
      now: nowRef.current,
    });
    expect(expiredProof.ok).toBe(false);

    // 2. Set ONCE (`single_use`) password
    const onceState = await mutateLocalMachinePassword(db, {
      hostId: host.hostId,
      serverId: host.serverId,
      action: 'set',
      password: secretPw,
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONCE,
      peppers,
      kdf: fastKdf,
      now: nowRef.current,
    });
    expect(onceState.policy).toBe(REMOTE_DESKTOP_PASSWORD_POLICY.ONCE);

    // Concurrent race between browserA and browserB: ONLY ONE claims the single_use password!
    const [resA, resB] = await Promise.all([
      proofService.prove({
        publicNodeId: host.publicNodeId,
        password: secretPw,
        browserPublicKeySpki: browserA.spki,
        browserKeyThumbprint: browserA.thumbprint,
        actorUserId: host.requesterUserId,
        source: '10.0.0.2',
        now: nowRef.current,
      }),
      proofService.prove({
        publicNodeId: host.publicNodeId,
        password: secretPw,
        browserPublicKeySpki: browserB.spki,
        browserKeyThumbprint: browserB.thumbprint,
        actorUserId: host.requesterUserId,
        source: '10.0.0.3',
        now: nowRef.current,
      }),
    ]);
    const winner = resA.ok ? { key: browserA, ticket: resA.bootstrapTicket } : resB.ok ? { key: browserB, ticket: resB.bootstrapTicket } : null;
    const loser = resA.ok ? browserB : browserA;
    expect(resA.ok !== resB.ok).toBe(true);
    expect(winner).not.toBeNull();

    // 2nd distinct caller continues to be rejected immediately
    const secondReject = await proofService.prove({
      publicNodeId: host.publicNodeId,
      password: secretPw,
      browserPublicKeySpki: loser.spki,
      browserKeyThumbprint: loser.thumbprint,
      actorUserId: host.requesterUserId,
      source: '10.0.0.4',
      now: nowRef.current + 1_000,
    });
    expect(secondReject.ok).toBe(false);

    // Winner redeems via RemoteDesktopRouter, runs past initial claim grace (say 5 minutes),
    // then experiences a flash disconnect — router close arms fresh FLASH_RECOVER_WINDOW_MS!
    let routeClosedWait!: () => void;
    const closedPromise = new Promise<void>((resolve) => { routeClosedWait = resolve; });
    const daemonSent: Record<string, unknown>[] = [];
    const browserSent: Record<string, unknown>[] = [];
    const router = new RemoteDesktopRouter({
      serverId: () => host.serverId,
      database: () => db,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      featureEnabled: () => true,
      daemonGeneration: () => 3,
      allocateRouteGeneration: async () => 3,
      iceServers: () => ({ iceServers: [] }),
      sendDaemon: (msg) => { daemonSent.push(msg); return true; },
      sendBrowser: (_ws, msg) => { browserSent.push(msg); },
      redeemGuestBootstrap: ({ proof, routeGeneration, clientIp, now }) => (
        redeemBootstrapForRoute({
          db,
          proof,
          redeemingServerId: host.serverId,
          routeGeneration,
          clientIp,
          now,
        })
      ),
      now: () => nowRef.current,
    });
    await db.execute(
      'UPDATE servers SET last_heartbeat_at = $2 WHERE id = $1',
      [host.serverId, nowRef.current],
    );
    const fakeSocket = { close: () => {} } as unknown as WebSocket;
    const admitted = await router.redeemGuestBootstrap(fakeSocket, {
      ticket: winner!.ticket,
      browserKeyThumbprint: winner!.key.thumbprint,
      signature: winner!.key.signBootstrap(winner!.ticket),
    });
    expect(admitted).toBe(true);
    await router.handleGuestBrowser(fakeSocket, {
      type: REMOTE_DESKTOP_MSG.START,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId: 'req_once_start_00001',
    });

    // Advance clock 5 minutes (beyond initial claim's 120s window) while route is alive, then drop!
    nowRef.current += 300_000;
    const routesMap = (router as unknown as { routesBySession: Map<string, unknown> }).routesBySession;
    expect(routesMap.size).toBe(1);
    const activeRoute = [...routesMap.values()][0]!;
    (router as unknown as {
      failRoute(r: unknown, reason: string, stopDaemon: boolean): void;
    }).failRoute(activeRoute, REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT, false);
    await new Promise((r) => setTimeout(r, 80));
    expect(routesMap.size).toBe(0);
    void closedPromise;
    void routeClosedWait;

    const pwRowAfterClose = await db.queryOne<{ flash_recover_until: number | null }>(
      'SELECT flash_recover_until FROM remote_desktop_unattended_passwords WHERE host_id = $1',
      [host.hostId],
    );
    expect(pwRowAfterClose?.flash_recover_until).toBe(
      nowRef.current + REMOTE_DESKTOP_LOCAL_PASSWORD_FLASH_RECOVER_WINDOW_MS,
    );

    // Same winner browser reconnects 30s later (within FLASH_RECOVER_WINDOW_MS) -> SUCCEEDS!
    nowRef.current += 30_000;
    const recoveredProof = await proofService.prove({
      publicNodeId: host.publicNodeId,
      password: secretPw,
      browserPublicKeySpki: winner!.key.spki,
      browserKeyThumbprint: winner!.key.thumbprint,
      actorUserId: host.requesterUserId,
      source: '10.0.0.5',
      now: nowRef.current,
    });
    expect(recoveredProof.ok).toBe(true);

    // After recovery window expires with no open route -> refused!
    nowRef.current += REMOTE_DESKTOP_LOCAL_PASSWORD_FLASH_RECOVER_WINDOW_MS + 10_000;
    const postGraceProof = await proofService.prove({
      publicNodeId: host.publicNodeId,
      password: secretPw,
      browserPublicKeySpki: winner!.key.spki,
      browserKeyThumbprint: winner!.key.thumbprint,
      actorUserId: host.requesterUserId,
      source: '10.0.0.6',
      now: nowRef.current,
    });
    expect(postGraceProof.ok).toBe(false);

    // 3. Host revocation clears flash_recover_until rather than arming recovery
    const revokePwState = await mutateLocalMachinePassword(db, {
      hostId: host.hostId,
      serverId: host.serverId,
      action: 'set',
      password: secretPw,
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONCE,
      peppers,
      kdf: fastKdf,
      now: nowRef.current,
    });
    expect(revokePwState.enabled).toBe(true);
    await db.execute(
      'UPDATE servers SET last_heartbeat_at = $2 WHERE id = $1',
      [host.serverId, nowRef.current],
    );
    const revProof = await proofService.prove({
      publicNodeId: host.publicNodeId,
      password: secretPw,
      browserPublicKeySpki: browserA.spki,
      browserKeyThumbprint: browserA.thumbprint,
      actorUserId: host.requesterUserId,
      source: '10.0.0.7',
      now: nowRef.current,
    });
    expect(revProof.ok).toBe(true);
    if (!revProof.ok) throw new Error('expected ok');
    const revSocket = { close: () => {} } as unknown as WebSocket;
    expect(await router.redeemGuestBootstrap(revSocket, {
      ticket: revProof.bootstrapTicket,
      browserKeyThumbprint: browserA.thumbprint,
      signature: browserA.signBootstrap(revProof.bootstrapTicket),
    })).toBe(true);
    await router.handleGuestBrowser(revSocket, {
      type: REMOTE_DESKTOP_MSG.START,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId: 'req_once_revoke_0001',
    });
    const revokeRoute = [...(router as unknown as { routesBySession: Map<string, unknown> }).routesBySession.values()][0]!;
    (router as unknown as {
      failRoute(r: unknown, reason: string, stopDaemon: boolean): void;
    }).failRoute(revokeRoute, REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED, true);
    await new Promise((r) => setTimeout(r, 80));
    const pwAfterRevoke = await db.queryOne<{ flash_recover_until: number | null }>(
      'SELECT flash_recover_until FROM remote_desktop_unattended_passwords WHERE host_id = $1',
      [host.hostId],
    );
    expect(pwAfterRevoke?.flash_recover_until).toBeNull();

    // 4. Rate limiting on attended-request fails closed with 'rate_limited'
    const limitedKey = makeBrowserKey();
    const policy = {
      budgets: [{ scope: 'pair' as const, limit: 1, windowMs: 60_000 }],
      cooldownBaseMs: 60_000,
      cooldownMaxMs: 60_000,
      dummyWorkCooldownMs: 60_000,
      retentionMs: 120_000,
    };
    const firstAttended = await requestAttendedDirectProof(db, {
      publicNodeId: host.publicNodeId,
      browserPublicKeySpki: limitedKey.spki,
      browserKeyThumbprint: limitedKey.thumbprint,
      actorUserId: host.requesterUserId,
      source: '10.0.0.99',
      serverSecret: SERVER_SECRET,
      now: nowRef.current,
      rateLimitPolicy: policy,
    });
    expect(firstAttended.ok).toBe(true);
    const secondAttended = await requestAttendedDirectProof(db, {
      publicNodeId: host.publicNodeId,
      browserPublicKeySpki: limitedKey.spki,
      browserKeyThumbprint: limitedKey.thumbprint,
      actorUserId: host.requesterUserId,
      source: '10.0.0.99',
      serverSecret: SERVER_SECRET,
      now: nowRef.current,
      rateLimitPolicy: policy,
    });
    expect(secondAttended).toEqual({ ok: false, refusal: 'rate_limited' });

    // 5. Connection replacement right before PG commit rolls back password & audit rows
    const beforeAuditCount = await db.queryOne<{ count: string }>(
      'SELECT COUNT(*) AS count FROM remote_desktop_guest_audit WHERE host_id = $1',
      [host.hostId],
    );
    const beforePw = await db.queryOne<{ generation: number }>(
      'SELECT generation FROM remote_desktop_unattended_passwords WHERE host_id = $1',
      [host.hostId],
    );
    let checks = 0;
    await expect(mutateLocalMachinePassword(db, {
      hostId: host.hostId,
      serverId: host.serverId,
      action: 'set',
      password: 'RolledBackPassword-2026!',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONE_DAY,
      peppers,
      kdf: fastKdf,
      now: nowRef.current,
      // Passes pre-KDF, post-KDF, and tx-start checks; fails right before tx commit!
      assertConnectionCurrent: () => {
        checks += 1;
        return checks < 4;
      },
    })).rejects.toThrow(LocalPasswordMutationError);

    const afterAuditCount = await db.queryOne<{ count: string }>(
      'SELECT COUNT(*) AS count FROM remote_desktop_guest_audit WHERE host_id = $1',
      [host.hostId],
    );
    const afterPw = await db.queryOne<{ generation: number }>(
      'SELECT generation FROM remote_desktop_unattended_passwords WHERE host_id = $1',
      [host.hostId],
    );
    expect(afterPw?.generation).toBe(beforePw?.generation);
    expect(afterAuditCount?.count).toBe(beforeAuditCount?.count);

    // 6. Endpoint switched away from controlled fails closed inside PG FOR UPDATE tx
    await db.execute(
      `UPDATE remote_desktop_host_endpoints SET endpoint_role = 'full' WHERE server_id = $1`,
      [host.serverId],
    );
    await expect(mutateLocalMachinePassword(db, {
      hostId: host.hostId,
      serverId: host.serverId,
      action: 'clear',
      now: nowRef.current,
    })).rejects.toThrow(LocalPasswordMutationError);
  });

  it('auto-provisions canonical identity on controlled WS auth without visiting /api/machines and completes attended direct flow', async () => {
    const ownerId = `u_${randomUUID()}`;
    const guestId = `u_${randomUUID()}`;
    await createUser(db, ownerId);
    await createUser(db, guestId);
    const apiKey = `deck_${randomUUID().replace(/-/g, '')}`;
    const keyHash = sha256Hex(apiKey);
    await db.execute(
      `INSERT INTO api_keys (id, user_id, key_hash, label, created_at)
       VALUES ($1, $2, $3, 'enroll-key', $4)`,
      [`k_${randomUUID()}`, ownerId, keyHash, Date.now()],
    );

    const app = makeApp();
    const nodeToken = `node-tok-${randomUUID()}`;
    const nodeTokenHash = sha256Hex(nodeToken);
    const enrollRes = await app.request('/api/enroll/v2/direct', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        installId: `inst-${randomUUID()}`,
        nodeTokenHash,
        hostname: 'win-box',
        os: 'win',
        arch: 'x64',
        abiProfile: 'edge',
      }),
    });
    expect(enrollRes.status).toBe(201);
    const enrolled = await enrollRes.json() as { serverId: string; nodeId: string };
    expect(enrolled.nodeId).toMatch(/^[1-9][0-9]{9}$/);

    // Force a 1-4 leading canonical node_id not used by earlier test suites (no /api/machines backfill was ever called).
    const canonicalNodeId = '4182736455';
    await db.execute('UPDATE servers SET node_id = $2 WHERE id = $1', [enrolled.serverId, canonicalNodeId]);
    expect(await db.queryOne('SELECT host_id FROM remote_desktop_host_endpoints WHERE server_id = $1', [enrolled.serverId])).toBeNull();

    // Connect controlled node over WS with RD + local-consent capabilities.
    const daemonWs = new MockSocket();
    const bridge = WsBridge.get(enrolled.serverId);
    bridge.handleDaemonConnection(daemonWs as unknown as WebSocket, db, {} as Env);
    daemonWs.emit('message', JSON.stringify({
      type: 'auth',
      serverId: enrolled.serverId,
      token: nodeToken,
      [CONTROLLED_NODE_ABI_PROFILE_FIELD]: CONTROLLED_NODE_ABI_EDGE,
      capabilities: [
        REMOTE_DESKTOP_SESSION_CAPABILITY,
        REMOTE_DESKTOP_PLATFORM_CAPABILITY.WINDOWS,
        REMOTE_DESKTOP_CAPTURE_CAPABILITY.WINDOWS_DXGI,
        REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
        REMOTE_DESKTOP_INPUT_CAPABILITY,
        REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
        REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY,
      ],
    }));

    const authDeadline = Date.now() + 3000;
    while (!bridge.isDaemonConnected() && Date.now() < authDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(daemonWs.sent.map((s) => JSON.parse(s).type)).not.toContain(REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT);
    daemonWs.emit('message', JSON.stringify({ type: 'heartbeat' }));

    const deadline = Date.now() + 3000;
    let nodeContextFrame: Record<string, unknown> | undefined;
    while (Date.now() < deadline) {
      nodeContextFrame = daemonWs.sent
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .find((m) => m.type === REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT);
      if (nodeContextFrame) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const frames = daemonWs.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
    expect(frames.findIndex((m) => m.type === REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT))
      .toBeGreaterThan(frames.findIndex((m) => m.type === 'heartbeat_ack'));
    expect(nodeContextFrame).toBeDefined();
    const provisionedHostId = String(nodeContextFrame!.hostId);
    expect(await db.queryOne('SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = $2', [provisionedHostId, 'active'])).not.toBeNull();

    // Mark authority ready so the live router accepts guest admission.
    (bridge as unknown as { remoteDesktopAuthorityReadyGeneration: number }).remoteDesktopAuthorityReadyGeneration =
      bridge.daemonConnectionGeneration();

    // Guest requests attended access using canonicalNodeId; server returns Pod-sticky serverId for WS routing.
    const guestCookie = await createAccountSessionCookie(guestId);
    const browser = makeBrowserKey();
    const attendedRes = await app.request('/api/remote-desktop/guest/attended-request', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: guestCookie },
      body: JSON.stringify({
        publicNodeId: Number(canonicalNodeId),
        browserPublicKeySpki: browser.spki,
        browserKeyThumbprint: browser.thumbprint,
      }),
    });
    expect(attendedRes.status).toBe(200);
    const attendedBody = await attendedRes.json() as {
      status: string;
      bootstrapTicket: string;
      serverId: string;
    };
    expect(attendedBody.status).toBe('ready');
    expect(attendedBody.serverId).toBe(enrolled.serverId);

    // Connect guest WebSocket via Pod-sticky serverId bridge, redeem ticket, start session, and approve consent.
    const guestWs = new MockSocket();
    bridge.handleGuestRemoteDesktopConnection(guestWs as unknown as WebSocket, db, '127.0.0.1');
    guestWs.emit('message', Buffer.from(JSON.stringify({
      ticket: attendedBody.bootstrapTicket,
      browserKeyThumbprint: browser.thumbprint,
      signature: browser.signBootstrap(attendedBody.bootstrapTicket),
    })));
    const redeemDeadline = Date.now() + 2000;
    while (Date.now() < redeemDeadline) {
      if (guestWs.sent.some((s) => JSON.parse(s).type === REMOTE_DESKTOP_MSG.BOOTSTRAP_REDEEMED)) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(guestWs.sent.map((s) => JSON.parse(s).type)).toContain(REMOTE_DESKTOP_MSG.BOOTSTRAP_REDEEMED);

    guestWs.emit('message', Buffer.from(JSON.stringify({
      type: REMOTE_DESKTOP_MSG.START,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId: `req_sticky_${randomUUID()}`,
    })));

    let consentReq: Record<string, unknown> | undefined;
    const consentDeadline = Date.now() + 2000;
    while (Date.now() < consentDeadline) {
      consentReq = daemonWs.sent
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .find((m) => m.type === REMOTE_DESKTOP_CONSENT_MSG.REQUEST);
      if (consentReq) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(consentReq).toBeDefined();

    daemonWs.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_CONSENT_MSG.RESULT,
      approvalId: consentReq!.approvalId,
      daemonGeneration: bridge.daemonConnectionGeneration(),
      decision: REMOTE_DESKTOP_CONSENT_DECISION.APPROVED,
    }));

    let prepareMsg: Record<string, unknown> | undefined;
    let authorizedMsg: Record<string, unknown> | undefined;
    const prepDeadline = Date.now() + 2000;
    while (Date.now() < prepDeadline) {
      prepareMsg = daemonWs.sent
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .find((m) => m.type === REMOTE_DESKTOP_MSG.PREPARE);
      authorizedMsg = guestWs.sent
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .find((m) => m.type === REMOTE_DESKTOP_MSG.AUTHORIZED);
      if (prepareMsg && authorizedMsg) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(prepareMsg).toBeDefined();
    expect(authorizedMsg).toBeDefined();
    expect(authorizedMsg!.sessionId).toBe(prepareMsg!.sessionId);

    guestWs.close();
    daemonWs.close();
    await db.execute('DELETE FROM servers WHERE id = $1', [enrolled.serverId]);
  });

  it('keeps node context unavailable until active public ID allocation succeeds on a later heartbeat', async () => {
    const ownerId = `u_${randomUUID()}`;
    await createUser(db, ownerId);
    const serverId = `srv_retry_${randomUUID()}`;
    const nodeToken = `tok_${randomUUID()}`;
    await createServer(db, serverId, ownerId, 'retry-node', sha256Hex(nodeToken), undefined, NODE_ROLE.CONTROLLED);
    await db.execute("UPDATE servers SET os = 'win', arch = 'x64' WHERE id = $1", [serverId]);
    // Host + endpoint exist cleanly, but active public ID is missing.
    const { hostId } = await ensureCanonicalHostForServer({ db, serverId, now: Date.now() });

    let failPublicIdInsert = true;
    const flakyDb: Database = new Proxy(db, {
      get(target, prop) {
        if (prop === 'queryOne') {
          return async (sql: string, params?: unknown[]) => {
            if (failPublicIdInsert && sql.includes('INSERT INTO remote_desktop_public_ids')) {
              throw new Error('simulated_transient_public_id_failure');
            }
            return target.queryOne(sql, params);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Database;

    const bridge = WsBridge.get(serverId);
    const daemonWs = new MockSocket();
    bridge.handleDaemonConnection(daemonWs as unknown as WebSocket, flakyDb, {} as Env);
    daemonWs.emit('message', JSON.stringify({
      type: 'auth',
      serverId,
      token: nodeToken,
      capabilities: [
        REMOTE_DESKTOP_SESSION_CAPABILITY,
        REMOTE_DESKTOP_PLATFORM_CAPABILITY.WINDOWS,
        REMOTE_DESKTOP_CAPTURE_CAPABILITY.WINDOWS_DXGI,
        REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
        REMOTE_DESKTOP_INPUT_CAPABILITY,
        REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
        REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY,
      ],
    }));

    const authDeadline = Date.now() + 3000;
    while (!bridge.isDaemonConnected() && Date.now() < authDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(daemonWs.sent.map((s) => JSON.parse(s).type)).not.toContain(REMOTE_DESKTOP_NODE_CONTEXT_MSG.UNAVAILABLE);
    daemonWs.emit('message', JSON.stringify({ type: 'heartbeat' }));

    const unavailDeadline = Date.now() + 3000;
    while (Date.now() < unavailDeadline) {
      if (daemonWs.sent.some((s) => JSON.parse(s).type === REMOTE_DESKTOP_NODE_CONTEXT_MSG.UNAVAILABLE)) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(daemonWs.sent.map((s) => JSON.parse(s).type)).toContain(REMOTE_DESKTOP_NODE_CONTEXT_MSG.UNAVAILABLE);
    expect(daemonWs.sent.map((s) => JSON.parse(s).type)).not.toContain(REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT);
    expect(await db.queryOne("SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = 'active'", [hostId])).toBeNull();

    // Clear the transient DB failure; the very next heartbeat retries allocation and publishes CURRENT.
    failPublicIdInsert = false;
    daemonWs.emit('message', JSON.stringify({ type: 'heartbeat' }));

    const curDeadline = Date.now() + 3000;
    while (Date.now() < curDeadline) {
      if (daemonWs.sent.some((s) => JSON.parse(s).type === REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT)) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const currentFrame = daemonWs.sent
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .find((m) => m.type === REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT);
    expect(currentFrame).toBeDefined();
    expect(currentFrame!.hostId).toBe(hostId);
    expect(await db.queryOne("SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = 'active'", [hostId])).not.toBeNull();

    daemonWs.close();
    await db.execute('DELETE FROM servers WHERE id = $1', [serverId]);
  });
});
