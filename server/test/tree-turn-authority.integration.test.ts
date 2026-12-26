/**
 * End-to-end PostgreSQL integration test for pure in-memory, server-stateful,
 * opaque tree-scoped turn grants across Owner + multiple Participants (P1, P2).
 *
 * Covers:
 * - Zero DB/SQLite/disk persistence & opaque trg_... token format + redaction
 * - Unified Main + Child + Nested Sub-session tree inheritance & full-tree idle revoke
 * - Stale turn_authority.revoke tokenHash protection (G1 cannot kill fresh G2)
 * - Multi-participant sender switching (O -> P1 -> P2) immediate revocation
 * - Multi-project concurrency on same server (Project 1=O, Project 2=P1, Project 3=P2)
 * - Sender-scoped isolation across /api/machines, /api/machine/exec, /api/machine/computer-use,
 *   /api/port-forwards/*, /api/aliases/*, /api/verification-machines/*
 * - WS disconnect sweep, sliding active TTL, unshared personal host & browser UI parity
 */
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ASK_ANSWER_COMMAND } from '../../shared/ask-answer.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { P2P_MSG } from '../../shared/p2p-messages.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { PORT_FORWARD_API_PATH, PORT_FORWARD_ERRORS, PORT_FORWARD_TRANSPORT_PREF } from '../../shared/port-forward.js';
import {
  AUTHORITY_DENIAL_HEADER,
  OWNER_MACHINE_AUTHORITY_FIELD,
  PERMISSION_DENIED_REASON,
  SHARED_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
  TURN_AUTHORITY_REVOKE_CAPABILITY_V1,
  TURN_AUTHORITY_TOKEN_PREFIX,
} from '../../shared/shared-machine-authority.js';
import { MACHINE_ACTION } from '../../shared/machine-access-policy.js';
import { redactSensitiveText } from '../../shared/redact-secrets.js';
import { buildApp } from '../src/index.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser, upsertDbSession } from '../src/db/queries.js';
import { createOrUpdateShare, setServerShareExecGrant } from '../src/db/tab-sharing.js';
import { invalidateMachineAdmissionCache } from '../src/share/machine-admission-cache.js';
import { generateControlledNodeId } from '../src/services/controlled-node-identity.js';
import { randomHex, signJwt, verifyJwt } from '../src/security/crypto.js';
import {
  TURN_AUTHORITY_TTL_MS,
  admitMachineAction,
  clearTurnAuthorityGrantsForTests,
  isTurnAuthorityGrantActive,
  issueOwnerMachineAuthorityForSession,
  issueSharedMachineAuthorityForSession,
  resolveOwnerRefreshEligibility,
  resolveSharedMachineAuthority,
  revokeTurnAuthorityGrantByToken,
  revokeTurnAuthorityGrantsForTree,
} from '../src/share/shared-machine-authority.js';
import { WsBridge } from '../src/ws/bridge.js';
import { SHARE_REASONS } from '../src/ws/share-policy.js';
import { createPortForwardRoutes } from '../src/routes/port-forward.js';
import { machinesRoutes } from '../src/routes/machines.js';
import { createMachineExecRoutes } from '../src/routes/machine-exec.js';
import { createMachineComputerUseRoutes } from '../src/routes/machine-computer-use.js';
import { aliasRoutes } from '../src/routes/aliases.js';
import { verificationMachineRoutes } from '../src/routes/verification-machines.js';
import { PortForwardRouter } from '../src/ws/port-forward-router.js';
import { InMemoryPortForwardClusterStore } from '../src/ws/port-forward-cluster.js';
import type { Env } from '../src/env.js';

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const hex = (n: number) => randomBytes(n).toString('hex');
const JWT_KEY = 'tree-turn-authority-integration-key-32bytes!';
const BOT_KEY = hex(32);

class FakeWs extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  send(data: string | Buffer, _opts?: unknown, cb?: (err?: Error) => void) {
    if (typeof data === 'string') this.sent.push(data);
    cb?.();
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

let db: Database;
let app: ReturnType<typeof buildApp>;
let pfApp: Hono;
let pfRouter: PortForwardRouter;

const tag = randomHex(4);
const OWNER_O = `usr-o-${tag}`;
const PART_P1 = `usr-p1-${tag}`;
const PART_P2 = `usr-p2-${tag}`;

const M_SHARED = `srv-sh-${tag}`;
const TOK_SHARED = `tok-sh-${tag}`;
const M_PRIV_HOST = `srv-priv-${tag}`;
const TOK_PRIV_HOST = `tok-priv-${tag}`;
const M_P1_FULL = `srv-p1full-${tag}`;
const TOK_P1_FULL = `tok-p1full-${tag}`;
const M_P2_FULL = `srv-p2full-${tag}`;
const TOK_P2_FULL = `tok-p2full-${tag}`;

const CTL_O = { id: `ctl-o-${tag}`, nodeId: '' };
const CTL_P1_OWN = { id: `ctl-p1own-${tag}`, nodeId: '' };
const CTL_P1_SH = { id: `ctl-p1sh-${tag}`, nodeId: '' };
const CTL_P2_OWN = { id: `ctl-p2own-${tag}`, nodeId: '' };
const CTL_P2_SH = { id: `ctl-p2sh-${tag}`, nodeId: '' };

const PROJ1_MAIN = `deck_p1_${tag}_brain`;
const PROJ1_CHILD = `deck_sub_c1_${tag}`;
const PROJ1_NESTED = `deck_sub_n1_${tag}`;
const PROJ2_MAIN = `deck_p2_${tag}_brain`;
const PROJ2_CHILD = `deck_sub_c2_${tag}`;
const PROJ3_MAIN = `deck_p3_${tag}_brain`;
const PROJ3_CHILD = `deck_sub_c3_${tag}`;
const SOLO_SUB = `deck_sub_solo_${tag}`;

const ALIAS_O = `alias_o_${tag}`;
const ALIAS_P1 = `alias_p1_${tag}`;
const ALIAS_P2 = `alias_p2_${tag}`;

const VM_O = hex(16);
const VM_P1 = hex(16);
const VM_P2 = hex(16);

const SHARE_P1_PROJ1 = { kind: 'main' as const, serverId: M_SHARED, sessionName: PROJ1_MAIN };
const SHARE_P2_PROJ1 = { kind: 'main' as const, serverId: M_SHARED, sessionName: PROJ1_MAIN };
const SHARE_P1_PROJ2 = { kind: 'main' as const, serverId: M_SHARED, sessionName: PROJ2_MAIN };
const SHARE_P2_PROJ3 = { kind: 'main' as const, serverId: M_SHARED, sessionName: PROJ3_MAIN };
const SHARE_P1_SOLO = { kind: 'subsession' as const, serverId: M_SHARED, subSessionId: `solo_${tag}` };

function daemonHeaders(serverId: string, token: string, authority?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'X-Server-Id': serverId,
    ...(authority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: authority } : {}),
  };
}

function userBearer(userId: string): Record<string, string> {
  return {
    Authorization: `Bearer ${signJwt({ sub: userId, type: 'web' }, JWT_KEY, 3600)}`,
    'Content-Type': 'application/json',
  };
}

async function seedControlled(id: string, ownerUserId: string, label: string): Promise<string> {
  const nodeId = generateControlledNodeId();
  await db.execute(
    `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, ref_name, display_name, os, node_id)
     VALUES ($1,$2,$3,$4,'online',$5,$6,true,$7,$3,'linux',$8)`,
    [id, ownerUserId, label, sha256(`tok-${id}`), Date.now(), NODE_ROLE.CONTROLLED, `ref-${id}`, nodeId],
  );
  return nodeId;
}

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);

  app = buildApp({
    DATABASE_URL: process.env.TEST_DATABASE_URL!,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: BOT_KEY,
    DB: db,
    NODE_ENV: 'test',
    ALLOWED_ORIGINS: 'http://localhost',
  } as Env);

  pfRouter = new PortForwardRouter({
    podId: `pod_pf_${tag}`,
    clusterStore: new InMemoryPortForwardClusterStore(),
    lookupBridge: (serverId) => ({
      isDaemonConnected: () => true,
      daemonConnectionGeneration: () => 1,
      trySendPortForward: (msg) => {
        if (msg.type === 'port_forward.prepare') {
          queueMicrotask(() => {
            pfRouter.handleDaemonMessage(serverId, 1, {
              type: 'port_forward.ready',
              tunnelId: msg.tunnelId,
              role: msg.role,
              ...(msg.role === 'listen' ? { listenPort: 45123 } : {}),
              publicKey: 'p'.repeat(44),
              keyProof: 'k'.repeat(43),
              identityPublicKey: 'i'.repeat(44),
              identitySignature: 's'.repeat(86),
              candidates: [],
            });
          });
        } else if (msg.type === 'port_forward.connect') {
          queueMicrotask(() => {
            if (msg.role === 'target') {
              pfRouter.handleDaemonMessage(serverId, 1, {
                type: 'port_forward.target_ready',
                tunnelId: msg.tunnelId,
              });
            }
            pfRouter.handleDaemonMessage(serverId, 1, {
              type: 'port_forward.established',
              tunnelId: msg.tunnelId,
              role: msg.role,
              transportMode: 'relay',
              ...(msg.role === 'listen' ? { listenPort: 45123 } : {}),
            });
          });
        } else if (msg.type === 'port_forward.close') {
          queueMicrotask(() => {
            pfRouter.handleDaemonMessage(serverId, 1, {
              type: 'port_forward.close_ack',
              tunnelId: msg.tunnelId,
            });
          });
        }
        return true;
      },
    }),
  });
  await pfRouter.startCluster();

  pfApp = new Hono();
  pfApp.use('*', async (c, next) => {
    (c as unknown as { env: Env }).env = { DB: db, JWT_SIGNING_KEY: JWT_KEY, BOT_ENCRYPTION_KEY: BOT_KEY } as Env;
    await next();
  });
  pfApp.route('/api/machines', machinesRoutes);
  pfApp.route('/api/aliases', aliasRoutes);
  pfApp.route('/api/verification-machines', verificationMachineRoutes);
  pfApp.route(PORT_FORWARD_API_PATH, createPortForwardRoutes(pfRouter));
  pfApp.route('/api/machine/exec', createMachineExecRoutes(async () => ({
    online: true,
    result: { requestId: 'req', ok: true, exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 },
  })));
  pfApp.route('/api/machine/computer-use', createMachineComputerUseRoutes(async (_target, frame) => ({
    online: true,
    result: { correlationId: frame.correlationId, ok: true, tool: frame.tool, content: [{ type: 'text', text: 'ok' }], durationMs: 1 },
  })));

  await createUser(db, OWNER_O);
  await createUser(db, PART_P1);
  await createUser(db, PART_P2);

  await createServer(db, M_SHARED, OWNER_O, 'Shared FULL', sha256(TOK_SHARED));
  await createServer(db, M_PRIV_HOST, OWNER_O, 'Private FULL', sha256(TOK_PRIV_HOST));
  await createServer(db, M_P1_FULL, PART_P1, 'P1 FULL', sha256(TOK_P1_FULL));
  await createServer(db, M_P2_FULL, PART_P2, 'P2 FULL', sha256(TOK_P2_FULL));
  await db.execute(`UPDATE servers SET status = 'online' WHERE id IN ($1,$2,$3,$4)`, [M_SHARED, M_PRIV_HOST, M_P1_FULL, M_P2_FULL]);

  CTL_O.nodeId = await seedControlled(CTL_O.id, OWNER_O, 'O-Unshared');
  CTL_P1_OWN.nodeId = await seedControlled(CTL_P1_OWN.id, PART_P1, 'P1-Own');
  CTL_P1_SH.nodeId = await seedControlled(CTL_P1_SH.id, OWNER_O, 'O-Shared-P1');
  CTL_P2_OWN.nodeId = await seedControlled(CTL_P2_OWN.id, PART_P2, 'P2-Own');
  CTL_P2_SH.nodeId = await seedControlled(CTL_P2_SH.id, OWNER_O, 'O-Shared-P2');

  const now = Date.now();
  await upsertDbSession(db, `sp1-${tag}`, M_SHARED, PROJ1_MAIN, `p1_${tag}`, 'brain', 'claude-code-sdk', '/p1', 'idle', 'P1');
  await upsertDbSession(db, `sp2-${tag}`, M_SHARED, PROJ2_MAIN, `p2_${tag}`, 'brain', 'claude-code-sdk', '/p2', 'idle', 'P2');
  await upsertDbSession(db, `sp3-${tag}`, M_SHARED, PROJ3_MAIN, `p3_${tag}`, 'brain', 'claude-code-sdk', '/p3', 'idle', 'P3');

  for (const [id, parent] of [
    [`c1_${tag}`, PROJ1_MAIN],
    [`n1_${tag}`, PROJ1_CHILD],
    [`c2_${tag}`, PROJ2_MAIN],
    [`c3_${tag}`, PROJ3_MAIN],
    [`solo_${tag}`, null],
  ] as const) {
    await db.execute(
      `INSERT INTO sub_sessions (id, server_id, type, cwd, label, parent_session, created_at, updated_at)
       VALUES ($1,$2,'claude-code-sdk','/tmp',$1,$3,$4,$4)`,
      [id, M_SHARED, parent, now],
    );
  }

  for (const [sid, target, uid] of [
    [`sh-p1-proj1-${tag}`, SHARE_P1_PROJ1, PART_P1],
    [`sh-p2-proj1-${tag}`, SHARE_P2_PROJ1, PART_P2],
    [`sh-p1-proj2-${tag}`, SHARE_P1_PROJ2, PART_P1],
    [`sh-p2-proj3-${tag}`, SHARE_P2_PROJ3, PART_P2],
    [`sh-p1-solo-${tag}`, SHARE_P1_SOLO, PART_P1],
  ] as const) {
    await createOrUpdateShare(db, {
      id: sid,
      target,
      targetUserId: uid,
      role: 'participant',
      createdBy: OWNER_O,
      now,
    });
  }

  const ctlP1ShId = `sh-ctl-p1-${tag}`;
  await createOrUpdateShare(db, { id: ctlP1ShId, target: { kind: 'server', serverId: CTL_P1_SH.id }, targetUserId: PART_P1, role: 'participant', createdBy: OWNER_O, now });
  await setServerShareExecGrant(db, { shareId: ctlP1ShId, serverId: CTL_P1_SH.id, granted: true, now });

  const ctlP2ShId = `sh-ctl-p2-${tag}`;
  await createOrUpdateShare(db, { id: ctlP2ShId, target: { kind: 'server', serverId: CTL_P2_SH.id }, targetUserId: PART_P2, role: 'participant', createdBy: OWNER_O, now });
  await setServerShareExecGrant(db, { shareId: ctlP2ShId, serverId: CTL_P2_SH.id, granted: true, now });

  // Seed aliases via HTTP browser API so values use real encryption!
  expect((await app.request('/api/aliases', { method: 'POST', headers: userBearer(OWNER_O), body: JSON.stringify({ name: ALIAS_O, value: 'secret-o-val' }) })).status).toBe(200);
  expect((await app.request('/api/aliases', { method: 'POST', headers: userBearer(PART_P1), body: JSON.stringify({ name: ALIAS_P1, value: 'secret-p1-val' }) })).status).toBe(200);
  expect((await app.request('/api/aliases', { method: 'POST', headers: userBearer(PART_P2), body: JSON.stringify({ name: ALIAS_P2, value: 'secret-p2-val' }) })).status).toBe(200);

  for (const [vmId, uid, aliasName, targetId] of [
    [VM_O, OWNER_O, 'vm-o', CTL_O.id],
    [VM_P1, PART_P1, 'vm-p1', CTL_P1_OWN.id],
    [VM_P2, PART_P2, 'vm-p2', CTL_P2_OWN.id],
  ] as const) {
    await db.execute(
      `INSERT INTO verification_machine_profiles (id, user_id, scope, scope_key, alias, kind, target, enabled, revision, created_at, updated_at, last_verification_status, source)
       VALUES ($1,$2,'user',$2,$3,'controlled_node',$4,true,1,$5,$5,'unverified','web')`,
      [vmId, uid, aliasName, targetId, now],
    );
  }
});

afterAll(async () => {
  clearTurnAuthorityGrantsForTests();
  await pfRouter?.stopCluster().catch(() => {});
  await db.close();
});

beforeEach(() => {
  clearTurnAuthorityGrantsForTests();
});

async function connectFakeBridgeDaemon(serverId: string, token: string): Promise<FakeWs> {
  const ws = new FakeWs();
  WsBridge.get(serverId).handleDaemonConnection(ws as never, db, { JWT_SIGNING_KEY: JWT_KEY } as never);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'auth', serverId, token })), false);
  await new Promise((r) => setTimeout(r, 40));
  return ws;
}

describe('pure in-memory server-stateful opaque tree turn grants', () => {
  it('uses non-JWT opaque trg_ tokens, zero DB persistence, redacts logs, and supports nested & standalone trees', async () => {
    const tables = await db.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE '%turn%grant%'`,
    );
    expect(tables).toEqual([]);

    const tokOwner = await issueOwnerMachineAuthorityForSession(db, {
      actorUserId: OWNER_O,
      sourceServerId: M_SHARED,
      sessionName: PROJ1_NESTED,
      actionId: 'a1',
    });
    expect(tokOwner).toBeTruthy();
    expect(tokOwner!.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
    expect(tokOwner!.includes('.')).toBe(false);
    expect(verifyJwt(tokOwner!, JWT_KEY)).toBeNull();
    expect(redactSensitiveText(`leaked ${tokOwner}`)).toBe('leaked [REDACTED:turn_grant]');

    const decision = await resolveSharedMachineAuthority(db, {
      token: tokOwner!,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: Date.now(),
    });
    expect(decision).toMatchObject({
      kind: 'owner',
      actorUserId: OWNER_O,
      rootSessionName: PROJ1_MAIN,
    });

    const tokSolo = await issueSharedMachineAuthorityForSession(db, {
      actorUserId: PART_P1,
      sourceServerId: M_SHARED,
      sessionName: SOLO_SUB,
      shareTarget: SHARE_P1_SOLO,
      actionId: 'a-solo',
    });
    expect(tokSolo!.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
    await expect(resolveSharedMachineAuthority(db, {
      token: tokSolo!,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: Date.now(),
    })).resolves.toMatchObject({
      kind: 'participant',
      actorUserId: PART_P1,
      rootSessionName: SOLO_SUB,
    });
    // Independent standalone tree did NOT clobber Project 1's grant
    await expect(resolveSharedMachineAuthority(db, {
      token: tokOwner!,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: Date.now(),
    })).resolves.toMatchObject({ kind: 'owner', rootSessionName: PROJ1_MAIN });
  });

  it('revokes tree grant on matching WS turn_authority.revoke, ignores stale tokenHash, and sweeps all grants on WS disconnect', async () => {
    const ws = await connectFakeBridgeDaemon(M_SHARED, TOK_SHARED);
    try {
      const g1 = (await issueOwnerMachineAuthorityForSession(db, {
        actorUserId: OWNER_O,
        sourceServerId: M_SHARED,
        sessionName: PROJ1_MAIN,
        actionId: 'a-g1',
      }))!;
      // Newer turn mints G2 on nested child in same tree -> immediately invalidates G1!
      const g2 = (await issueOwnerMachineAuthorityForSession(db, {
        actorUserId: OWNER_O,
        sourceServerId: M_SHARED,
        sessionName: PROJ1_CHILD,
        actionId: 'a-g2',
      }))!;

      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, g1) })).status).toBe(403);
      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, g2) })).status).toBe(200);

      // Late stale revoke carrying G1's hash MUST NOT kill G2!
      ws.emit('message', Buffer.from(JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REVOKE,
        rootSessionName: PROJ1_MAIN,
        tokenHash: sha256(g1),
      })), false);
      await new Promise((r) => setTimeout(r, 20));
      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, g2) })).status).toBe(200);

      // Matching full-tree idle revoke carrying G2's hash IMMEDIATELY returns 403 on replay across all routes
      ws.emit('message', Buffer.from(JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REVOKE,
        rootSessionName: PROJ1_MAIN,
        tokenHash: sha256(g2),
      })), false);
      await new Promise((r) => setTimeout(r, 20));
      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, g2) })).status).toBe(403);
      expect((await app.request('/api/verification-machines', { headers: daemonHeaders(M_SHARED, TOK_SHARED, g2) })).status).toBe(403);
      expect((await app.request('/api/machines', { headers: daemonHeaders(M_SHARED, TOK_SHARED, g2) })).status).toBe(403);
      expect((await pfApp.request(PORT_FORWARD_API_PATH, { headers: daemonHeaders(M_SHARED, TOK_SHARED, g2) })).status).toBe(403);

      // Re-mint two concurrent projects on M_SHARED, then close daemon WS -> BOTH swept immediately!
      const gProj1 = (await issueOwnerMachineAuthorityForSession(db, {
        actorUserId: OWNER_O, sourceServerId: M_SHARED, sessionName: PROJ1_MAIN, actionId: 'a-dc1',
      }))!;
      const gProj2 = (await issueSharedMachineAuthorityForSession(db, {
        actorUserId: PART_P1, sourceServerId: M_SHARED, sessionName: PROJ2_MAIN, shareTarget: SHARE_P1_PROJ2, actionId: 'a-dc2',
      }))!;
      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, gProj1) })).status).toBe(200);
      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, gProj2) })).status).toBe(200);

      ws.close();
      await new Promise((r) => setTimeout(r, 20));
      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, gProj1) })).status).toBe(403);
      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, gProj2) })).status).toBe(403);
    } finally {
      ws.close();
    }
  });

  it('enforces O -> P1 -> P2 sender-switch revocation, strict actor-scoped routes, and 3-project concurrency (O, P1, P2)', async () => {
    // 1) Owner O starts on Project 1
    const gO = (await issueOwnerMachineAuthorityForSession(db, {
      actorUserId: OWNER_O,
      sourceServerId: M_SHARED,
      sessionName: PROJ1_MAIN,
      actionId: 'a-o-1',
    }))!;
    const oHdrs = daemonHeaders(M_SHARED, TOK_SHARED, gO);

    const oAliases = await app.request('/api/aliases', { headers: oHdrs });
    expect(oAliases.status).toBe(200);
    expect(((await oAliases.json()) as { aliases: Array<{ name: string }> }).aliases.map((a) => a.name)).toEqual([ALIAS_O]);

    const oMachines = await pfApp.request('/api/machines', { headers: oHdrs });
    expect(oMachines.status).toBe(200);
    expect(((await oMachines.json()) as { machines: Array<{ serverId: string }> }).machines.map((m) => m.serverId)).toContain(CTL_O.id);

    const oPfOpen = await pfApp.request(PORT_FORWARD_API_PATH, {
      method: 'POST',
      headers: { ...oHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ targetNode: CTL_O.nodeId, targetPort: 8080, transport: PORT_FORWARD_TRANSPORT_PREF.RELAY }),
    });
    expect(oPfOpen.status).toBe(200);
    const { tunnel: oTunnel } = await oPfOpen.json() as { tunnel: { tunnelId: string } };

    // 2) Participant P1 sends to Project 1 nested sub-session -> O's G_O is IMMEDIATELY deleted (403)!
    const gP1 = (await issueSharedMachineAuthorityForSession(db, {
      actorUserId: PART_P1,
      sourceServerId: M_SHARED,
      sessionName: PROJ1_NESTED,
      shareTarget: SHARE_P1_PROJ1,
      actionId: 'a-p1-1',
    }))!;
    expect((await app.request('/api/aliases', { headers: oHdrs })).status).toBe(403);
    expect((await pfApp.request('/api/machines', { headers: oHdrs })).status).toBe(403);

    const p1Hdrs = daemonHeaders(M_SHARED, TOK_SHARED, gP1);
    const p1Aliases = await app.request('/api/aliases', { headers: p1Hdrs });
    expect(p1Aliases.status).toBe(200);
    expect(((await p1Aliases.json()) as { aliases: Array<{ name: string }> }).aliases.map((a) => a.name)).toEqual([ALIAS_P1]);

    // Participant alias write/delete cannot touch Owner O's or P2's alias, even if name matches ALIAS_O!
    expect((await app.request(`/api/aliases/${ALIAS_O}`, { method: 'DELETE', headers: p1Hdrs })).status).toBe(404);
    expect((await app.request(`/api/aliases/${ALIAS_P2}`, { method: 'DELETE', headers: p1Hdrs })).status).toBe(404);
    const p1CreateSameName = await app.request('/api/aliases', {
      method: 'POST',
      headers: { ...p1Hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ name: ALIAS_O, value: 'p1-owned-value' }),
    });
    expect(p1CreateSameName.status).toBe(200);
    // Owner O's ALIAS_O value stayed completely untouched!
    const oAliasCheck = await app.request(`/api/aliases/${ALIAS_O}`, { headers: userBearer(OWNER_O) });
    expect((await oAliasCheck.json() as { alias: { value: string } }).alias.value).toBe('secret-o-val');
    await app.request(`/api/aliases/${ALIAS_O}`, { method: 'DELETE', headers: p1Hdrs });

    // P1 verification machines strictly show only VM_P1
    const p1Vms = await pfApp.request('/api/verification-machines', { headers: p1Hdrs });
    expect(p1Vms.status).toBe(200);
    expect(((await p1Vms.json()) as { profiles: Array<{ id: string }> }).profiles.map((p) => p.id)).toEqual([VM_P1]);
    expect((await pfApp.request(`/api/verification-machines/${VM_O}`, { method: 'DELETE', headers: p1Hdrs }).then((r) => r.json()))).toEqual({ deleted: false });

    // P1 machines strictly show P1's own unshared node + shared node — NEVER O's unshared CTL_O or P2's CTL_P2_OWN!
    const p1MachinesRes = await pfApp.request('/api/machines', { headers: p1Hdrs });
    expect(p1MachinesRes.status).toBe(200);
    const p1MachineIds = ((await p1MachinesRes.json()) as { machines: Array<{ serverId: string }> }).machines.map((m) => m.serverId);
    expect(p1MachineIds).toContain(CTL_P1_OWN.id);
    expect(p1MachineIds).toContain(CTL_P1_SH.id);
    expect(p1MachineIds).not.toContain(CTL_O.id);
    expect(p1MachineIds).not.toContain(CTL_P2_OWN.id);

    expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_P1_OWN.id}`, { method: 'POST', headers: { ...p1Hdrs, 'content-type': 'application/json' }, body: JSON.stringify({ command: 'pwd' }) })).status).toBe(200);
    expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_O.id}`, { method: 'POST', headers: { ...p1Hdrs, 'content-type': 'application/json' }, body: JSON.stringify({ command: 'pwd' }) })).status).toBe(403);
    expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_P2_OWN.id}`, { method: 'POST', headers: { ...p1Hdrs, 'content-type': 'application/json' }, body: JSON.stringify({ command: 'pwd' }) })).status).toBe(403);

    // Port-forward under P1: blocked on O's FULL daemon (self / M_SHARED) and CTL_O, NEVER lists/closes O's tunnel, ALLOWED between P1's own endpoints!
    const p1SelfPf = await pfApp.request(PORT_FORWARD_API_PATH, {
      method: 'POST',
      headers: { ...p1Hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ targetNode: CTL_P1_OWN.nodeId, targetPort: 8080 }),
    });
    expect(p1SelfPf.status).toBe(403);
    expect((await p1SelfPf.json() as { reason: string }).reason).toBe(PORT_FORWARD_ERRORS.TARGET_FORBIDDEN);

    const p1ListPf = await pfApp.request(PORT_FORWARD_API_PATH, { headers: p1Hdrs });
    expect(p1ListPf.status).toBe(200);
    expect((await p1ListPf.json() as { tunnels: unknown[] }).tunnels).toEqual([]);
    expect((await pfApp.request(`${PORT_FORWARD_API_PATH}/${oTunnel.tunnelId}`, { method: 'DELETE', headers: p1Hdrs })).status).toBe(403);

    const p1OwnPf = await pfApp.request(PORT_FORWARD_API_PATH, {
      method: 'POST',
      headers: { ...p1Hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ listenNode: CTL_P1_SH.nodeId, targetNode: CTL_P1_OWN.nodeId, targetPort: 8080, transport: PORT_FORWARD_TRANSPORT_PREF.RELAY }),
    });
    expect(p1OwnPf.status).toBe(200);
    const { tunnel: p1Tunnel } = await p1OwnPf.json() as { tunnel: { tunnelId: string } };
    expect(p1Tunnel.tunnelId).toBeTruthy();
    const p1ListPfAfter = await pfApp.request(PORT_FORWARD_API_PATH, { headers: p1Hdrs });
    expect(((await p1ListPfAfter.json()) as { tunnels: Array<{ tunnelId: string }> }).tunnels.map((t) => t.tunnelId)).toEqual([p1Tunnel.tunnelId]);
    const ownerTunnels = await pfRouter.listTunnels(OWNER_O);
    expect(ownerTunnels.map((t) => t.tunnelId)).toEqual([oTunnel.tunnelId]);

    // 3) P1 -> P2 switch on SAME tree (Project 1): P1's G_P1 IMMEDIATELY returns 403!
    const gP2 = (await issueSharedMachineAuthorityForSession(db, {
      actorUserId: PART_P2,
      sourceServerId: M_SHARED,
      sessionName: PROJ1_MAIN,
      shareTarget: SHARE_P2_PROJ1,
      actionId: 'a-p2-1',
    }))!;
    expect((await app.request('/api/aliases', { headers: p1Hdrs })).status).toBe(403);
    expect((await pfApp.request('/api/machines', { headers: p1Hdrs })).status).toBe(403);
    expect((await pfApp.request(PORT_FORWARD_API_PATH, { headers: p1Hdrs })).status).toBe(403);

    const p2Hdrs = daemonHeaders(M_SHARED, TOK_SHARED, gP2);
    expect(((await (await app.request('/api/aliases', { headers: p2Hdrs })).json()) as { aliases: Array<{ name: string }> }).aliases.map((a) => a.name)).toEqual([ALIAS_P2]);
    expect(((await (await pfApp.request('/api/verification-machines', { headers: p2Hdrs })).json()) as { profiles: Array<{ id: string }> }).profiles.map((p) => p.id)).toEqual([VM_P2]);
    // P2 cannot see or delete P1's tunnel!
    expect(((await (await pfApp.request(PORT_FORWARD_API_PATH, { headers: p2Hdrs })).json()) as { tunnels: unknown[] }).tunnels).toEqual([]);
    expect((await pfApp.request(`${PORT_FORWARD_API_PATH}/${p1Tunnel.tunnelId}`, { method: 'DELETE', headers: p2Hdrs })).status).toBe(403);
    expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_P2_OWN.id}`, { method: 'POST', headers: { ...p2Hdrs, 'content-type': 'application/json' }, body: JSON.stringify({ command: 'pwd' }) })).status).toBe(200);
    expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_P1_OWN.id}`, { method: 'POST', headers: { ...p2Hdrs, 'content-type': 'application/json' }, body: JSON.stringify({ command: 'pwd' }) })).status).toBe(403);

    // 4) Concurrent 3-project isolation on SAME server M_SHARED: Project 1=O, Project 2=P1, Project 3=P2
    clearTurnAuthorityGrantsForTests();
    const gTree1O = (await issueOwnerMachineAuthorityForSession(db, {
      actorUserId: OWNER_O, sourceServerId: M_SHARED, sessionName: PROJ1_MAIN, actionId: 'c-o',
    }))!;
    const gTree2P1 = (await issueSharedMachineAuthorityForSession(db, {
      actorUserId: PART_P1, sourceServerId: M_SHARED, sessionName: PROJ2_CHILD, shareTarget: SHARE_P1_PROJ2, actionId: 'c-p1',
    }))!;
    const gTree3P2 = (await issueSharedMachineAuthorityForSession(db, {
      actorUserId: PART_P2, sourceServerId: M_SHARED, sessionName: PROJ3_CHILD, shareTarget: SHARE_P2_PROJ3, actionId: 'c-p2',
    }))!;

    const [rO, rP1, rP2] = await Promise.all([
      app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, gTree1O) }),
      app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, gTree2P1) }),
      app.request('/api/aliases', { headers: daemonHeaders(M_SHARED, TOK_SHARED, gTree3P2) }),
    ]);
    expect(rO.status).toBe(200);
    expect(rP1.status).toBe(200);
    expect(rP2.status).toBe(200);
    expect(((await rO.json()) as { aliases: Array<{ name: string }> }).aliases.map((a) => a.name)).toEqual([ALIAS_O]);
    expect(((await rP1.json()) as { aliases: Array<{ name: string }> }).aliases.map((a) => a.name)).toEqual([ALIAS_P1]);
    expect(((await rP2.json()) as { aliases: Array<{ name: string }> }).aliases.map((a) => a.name)).toEqual([ALIAS_P2]);
  });

  it('never expires active owner grants across 24h while keeping 30m sliding TTL on participant grants and preserving personal hosts + browser UI', async () => {
    const t0 = Date.now();
    const ownerLongTok = (await issueOwnerMachineAuthorityForSession(db, {
      actorUserId: OWNER_O,
      sourceServerId: M_SHARED,
      sessionName: PROJ1_MAIN,
      actionId: 'long-owner-1',
      now: t0,
    }))!;
    // Even 24 hours later with zero intermediate touches, pure owner grant remains valid while WS + owner stay active!
    const t24h = t0 + 24 * 60 * 60 * 1000;
    expect(isTurnAuthorityGrantActive(ownerLongTok, t24h)).toBe(true);
    await expect(resolveSharedMachineAuthority(db, {
      token: ownerLongTok,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: t24h,
    })).resolves.toMatchObject({ kind: 'owner', actorUserId: OWNER_O });

    // Participant grant preserves strict 30-minute sliding TTL!
    const partTok = (await issueSharedMachineAuthorityForSession(db, {
      actorUserId: PART_P1,
      sourceServerId: M_SHARED,
      sessionName: PROJ2_MAIN,
      shareTarget: SHARE_P1_PROJ2,
      actionId: 'long-part-1',
      now: t0,
    }))!;
    // Active use near TTL boundary slides participant deadline forward
    const tMid = t0 + TURN_AUTHORITY_TTL_MS - 1_000;
    await expect(resolveSharedMachineAuthority(db, {
      token: partTok,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: tMid,
    })).resolves.toMatchObject({ kind: 'participant', actorUserId: PART_P1 });

    const tPastInitialButStillActive = t0 + TURN_AUTHORITY_TTL_MS + 10_000;
    await expect(resolveSharedMachineAuthority(db, {
      token: partTok,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: tPastInitialButStillActive,
    })).resolves.toMatchObject({ kind: 'participant', actorUserId: PART_P1 });

    // Prolonged inactivity > TTL cleanly expires participant grant while owner grant stays alive!
    const tExpired = tPastInitialButStillActive + TURN_AUTHORITY_TTL_MS + 1;
    expect(isTurnAuthorityGrantActive(partTok, tExpired)).toBe(false);
    await expect(resolveSharedMachineAuthority(db, {
      token: partTok,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: tExpired,
    })).resolves.toMatchObject({ kind: 'invalid' });
    await expect(resolveSharedMachineAuthority(db, {
      token: ownerLongTok,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: tExpired,
    })).resolves.toMatchObject({ kind: 'owner', actorUserId: OWNER_O });

    // Disabled / revoked owner fails closed immediately despite non-expiring grant!
    await db.execute(`UPDATE users SET status = 'disabled' WHERE id = $1`, [OWNER_O]);
    await expect(resolveSharedMachineAuthority(db, {
      token: ownerLongTok,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: tExpired + 10,
    })).resolves.toMatchObject({ kind: 'invalid' });
    await db.execute(`UPDATE users SET status = 'active' WHERE id = $1`, [OWNER_O]);

    // Participant takeover on PROJ1_MAIN immediately invalidates ownerLongTok!
    const p1TakeoverTok = (await issueSharedMachineAuthorityForSession(db, {
      actorUserId: PART_P1,
      sourceServerId: M_SHARED,
      sessionName: PROJ1_MAIN,
      shareTarget: { kind: 'main', serverId: M_SHARED, sessionName: PROJ1_MAIN },
      actionId: 'takeover-1',
      now: tExpired + 20,
    }))!;
    expect(isTurnAuthorityGrantActive(ownerLongTok, tExpired + 20)).toBe(false);
    await expect(resolveSharedMachineAuthority(db, {
      token: ownerLongTok,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: tExpired + 20,
    })).resolves.toMatchObject({ kind: 'invalid' });
    revokeTurnAuthorityGrantByToken(M_SHARED, p1TakeoverTok);

    // Unshared personal FULL host (no header) keeps working seamlessly across owner routes
    expect((await app.request('/api/aliases', { headers: daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST) })).status).toBe(200);
    expect((await pfApp.request('/api/machines', { headers: daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST) })).status).toBe(200);
    expect((await pfApp.request('/api/verification-machines', { headers: daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST) })).status).toBe(200);

    // Browser/mobile UI remains untouched
    expect((await app.request('/api/aliases', { headers: userBearer(OWNER_O) })).status).toBe(200);
    expect((await pfApp.request('/api/machines', { headers: userBearer(PART_P1) })).status).toBe(200);
  });

  it('P0 #2 capability gate: refuses delegated/shared turn grants when daemon lacks turn_authority_revoke_v1 while keeping unshared personal FULL hosts working', async () => {
    const legacySrv = `srv-leg-${tag}`;
    const legacyTok = `tok-leg-${tag}`;
    await createServer(db, legacySrv, OWNER_O, 'LegacyHost', sha256(legacyTok));
    await db.execute(`UPDATE servers SET status = 'online' WHERE id = $1`, [legacySrv]);
    await upsertDbSession(db, `sleg-${tag}`, legacySrv, 'deck_leg_brain', `leg_${tag}`, 'brain', 'claude-code-sdk', '/leg', 'idle', 'Leg');
    await createOrUpdateShare(db, {
      id: `sh-leg-${tag}`,
      target: { kind: 'main', serverId: legacySrv, sessionName: 'deck_leg_brain' },
      targetUserId: PART_P1,
      role: 'participant',
      createdBy: OWNER_O,
      now: Date.now(),
    });

    const ws = await connectFakeBridgeDaemon(legacySrv, legacyTok);
    try {
      // Do NOT send DAEMON_HELLO with TURN_AUTHORITY_REVOKE_CAPABILITY_V1 -> legacy daemon!
      // 1) Shared HTTP session/send fails closed (403)
      const httpShared = await app.request(`/api/server/${legacySrv}/session/send`, {
        method: 'POST',
        headers: userBearer(PART_P1),
        body: JSON.stringify({ sessionName: 'deck_leg_brain', commandId: 'cmd-leg-http', text: 'hi' }),
      });
      expect(httpShared.status).toBe(403);

      // 2) Shared WS session.send fails closed (`share-target-unavailable`)
      const bridge = WsBridge.get(legacySrv);
      const partWs = new FakeWs();
      bridge.handleShareBrowserConnection(partWs as never, PART_P1, db, {
        ticketId: `tkt-leg-${tag}`,
        target: { kind: 'main', serverId: legacySrv, sessionName: 'deck_leg_brain' },
        snapshot: {
          target: { kind: 'main', serverId: legacySrv, sessionName: 'deck_leg_brain' },
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          coveringShareIds: [`sh-leg-${tag}`],
          authorizedAt: Date.now(),
          nextCoverageRecheckAt: null,
        },
      });
      partWs.emit('message', JSON.stringify({
        type: 'session.send',
        sessionName: 'deck_leg_brain',
        commandId: 'cmd-leg-ws',
        text: 'hello',
      }));
      await new Promise((r) => setTimeout(r, 40));
      expect(partWs.sent.some((s) => s.includes('share-target-unavailable'))).toBe(true);

      // 3) Shared host HTTP call with no header (owner omitted capability) STILL fails closed on shared host!
      expect((await app.request('/api/aliases', { headers: daemonHeaders(legacySrv, legacyTok) })).status).toBe(403);

      // 4) Unshared personal FULL host (no token / absent) keeps working!
      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST) })).status).toBe(200);

      // 5) Once daemon declares TURN_AUTHORITY_REVOKE_CAPABILITY_V1, shared session/send mints trg_ and works!
      ws.emit('message', Buffer.from(JSON.stringify({
        type: P2P_MSG.DAEMON_HELLO,
        daemonId: legacySrv,
        helloEpoch: 1,
        sentAt: Date.now(),
        capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
      })), false);
      await new Promise((r) => setTimeout(r, 30));
      const upgradedRes = await app.request(`/api/server/${legacySrv}/session/send`, {
        method: 'POST',
        headers: userBearer(PART_P1),
        body: JSON.stringify({ sessionName: 'deck_leg_brain', commandId: 'cmd-upg-http', text: 'hi' }),
      });
      expect(upgradedRes.status).toBe(200);
    } finally {
      ws.close();
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it('P0 #3: rejects concurrent revoke during DB await (TOCTOU) and preserves active grant on rate-limited or duplicate retry sends', async () => {
    // 1) Controlled DB delay during resolveSharedMachineAuthority & admitMachineAction
    const tok = (await issueOwnerMachineAuthorityForSession(db, {
      actorUserId: OWNER_O,
      sourceServerId: M_SHARED,
      sessionName: PROJ1_MAIN,
      actionId: 'toctou-1',
    }))!;

    let releaseQuery!: () => void;
    const delayedDb: Database = {
      ...db,
      async queryOne(sql: string, params?: unknown[]) {
        if (sql.includes('FROM servers s')) {
          await new Promise<void>((res) => { releaseQuery = res; });
        }
        return db.queryOne(sql, params);
      },
    } as Database;

    const pendingResolve = resolveSharedMachineAuthority(delayedDb, {
      token: tok,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      now: Date.now(),
    });
    // Wait until delayedDb entered the await inside isVerifiedRealServerOwner
    while (!releaseQuery) await new Promise((r) => setTimeout(r, 5));
    // Concurrently revoke while DB check is still awaiting!
    revokeTurnAuthorityGrantsForTree(M_SHARED, PROJ1_MAIN);
    releaseQuery();
    await expect(pendingResolve).resolves.toEqual({ kind: 'invalid' });

    // Also test TOCTOU inside admitMachineAction after resolveSharedMachineAuthority succeeded:
    const tok2 = (await issueOwnerMachineAuthorityForSession(db, {
      actorUserId: OWNER_O,
      sourceServerId: M_SHARED,
      sessionName: PROJ1_MAIN,
      actionId: 'toctou-2',
    }))!;
    let releaseTargetQuery!: () => void;
    const delayedAdmitDb: Database = {
      ...db,
      async queryOne(sql: string, params?: unknown[]) {
        if (sql.includes('FROM server_shares') || sql.includes('controlled')) {
          await new Promise<void>((res) => { releaseTargetQuery = res; });
        }
        return db.queryOne(sql, params);
      },
    } as Database;
    const pendingAdmit = admitMachineAction(delayedAdmitDb, {
      token: tok2,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: M_SHARED,
      sourceOwnerUserId: OWNER_O,
      targetServerId: CTL_O.id,
      action: MACHINE_ACTION.EXEC,
      now: Date.now(),
    });
    const deadline = Date.now() + 2_000;
    while (!releaseTargetQuery && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    revokeTurnAuthorityGrantsForTree(M_SHARED, PROJ1_MAIN);
    releaseTargetQuery?.();
    await expect(pendingAdmit).resolves.toMatchObject({ ok: false });

    // 2) Duplicate owner commandId & rate-limited participant burst MUST NOT revoke the executing turn grant!
    const ws = await connectFakeBridgeDaemon(M_SHARED, TOK_SHARED);
    try {
      ws.emit('message', Buffer.from(JSON.stringify({
        type: P2P_MSG.DAEMON_HELLO,
        daemonId: M_SHARED,
        helloEpoch: 1,
        sentAt: Date.now(),
        capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
      })), false);
      await new Promise((r) => setTimeout(r, 30));

      const bridge = WsBridge.get(M_SHARED);
      const ownerWs = new FakeWs();
      bridge.handleBrowserConnection(ownerWs as never, OWNER_O, db);
      ownerWs.emit('message', JSON.stringify({
        type: 'session.send',
        sessionName: PROJ1_MAIN,
        commandId: 'cmd-owner-dup',
        text: 'first',
      }));
      await new Promise((r) => setTimeout(r, 40));
      const firstOwnerSend = ws.sent.map((s) => JSON.parse(s) as Record<string, unknown>).find((m) => m.commandId === 'cmd-owner-dup');
      const liveOwnerTok = String(firstOwnerSend?.ownerMachineAuthority ?? '');
      expect(liveOwnerTok.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);

      // Browser retries exact same commandId while inflight -> MUST NOT mint/revoke active token!
      ownerWs.emit('message', JSON.stringify({
        type: 'session.send',
        sessionName: PROJ1_MAIN,
        commandId: 'cmd-owner-dup',
        text: 'first',
      }));
      await new Promise((r) => setTimeout(r, 30));
      await expect(resolveSharedMachineAuthority(db, {
        token: liveOwnerTok,
        authenticatedSourceServerId: M_SHARED,
        sourceOwnerUserId: OWNER_O,
        now: Date.now(),
      })).resolves.toMatchObject({ kind: 'owner', actorUserId: OWNER_O });

      // Share rate limit burst (> 10 pending sends) MUST NOT revoke the executing participant's grant!
      const partWs = new FakeWs();
      bridge.handleShareBrowserConnection(partWs as never, PART_P1, db, {
        ticketId: `tkt-rl-${tag}`,
        target: SHARE_P1_PROJ2,
        snapshot: {
          target: SHARE_P1_PROJ2,
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          coveringShareIds: [`sh-p1-proj2-${tag}`],
          authorizedAt: Date.now(),
          nextCoverageRecheckAt: null,
        },
      });
      for (let i = 0; i < 11; i += 1) {
        partWs.emit('message', JSON.stringify({
          type: 'session.send',
          sessionName: PROJ2_MAIN,
          commandId: `cmd-rl-${i}`,
          text: `msg-${i}`,
        }));
        await new Promise((r) => setTimeout(r, 5));
      }
      await new Promise((r) => setTimeout(r, 40));
      expect(partWs.sent.some((s) => s.includes('share-rate-limited'))).toBe(true);
      const lastAdmittedPart = [...ws.sent].reverse().map((s) => JSON.parse(s) as Record<string, unknown>)
        .find((m) => m.type === 'session.send' && m.sessionName === PROJ2_MAIN);
      const livePartTok = String(lastAdmittedPart?.sharedMachineAuthority ?? '');
      expect(livePartTok.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
      await expect(resolveSharedMachineAuthority(db, {
        token: livePartTok,
        authenticatedSourceServerId: M_SHARED,
        sourceOwnerUserId: OWNER_O,
        now: Date.now(),
      })).resolves.toMatchObject({ kind: 'participant', actorUserId: PART_P1 });
    } finally {
      ws.close();
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it('single-process pure RAM & ACK retry hardening: foreign/unseen tokens fail closed (403), zero pg_notify, and ACK timeout retry never mints or replaces newer grant', async () => {
    // 1. Verify turn-authority-cluster.ts is removed and shared-machine-authority.ts has zero pg_notify/cluster DB calls.
    expect(existsSync(new URL('../src/share/turn-authority-cluster.ts', import.meta.url))).toBe(false);
    const authoritySrc = readFileSync(new URL('../src/share/shared-machine-authority.ts', import.meta.url), 'utf8');
    expect(authoritySrc).not.toMatch(/pg_notify|LISTEN\s/i);

    // 2. Unseen / foreign-process trg_ token fails closed immediately with 403 across all routes.
    const unseenToken = `${TURN_AUTHORITY_TOKEN_PREFIX}unseen_foreign_pod_token_12345`;
    const unseenHdrs = daemonHeaders(M_SHARED, TOK_SHARED, unseenToken);
    expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_O.id}`, {
      method: 'POST',
      headers: { ...unseenHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'pwd' }),
    })).status).toBe(403);
    expect((await pfApp.request('/api/aliases', { headers: unseenHdrs })).status).toBe(403);

    // 3. ACK timeout retry must NEVER re-mint or replace a newer turn's tree grant!
    const daemonWs = await connectFakeBridgeDaemon(M_SHARED, TOK_SHARED);
    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: P2P_MSG.DAEMON_HELLO,
      daemonId: M_SHARED,
      helloEpoch: 1,
      sentAt: Date.now(),
      capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
    })), false);
    await new Promise((r) => setTimeout(r, 30));
    const bridge = WsBridge.get(M_SHARED);
    const p1Ws = new FakeWs();
    bridge.handleShareBrowserConnection(p1Ws as never, PART_P1, db, {
      ticketId: `tkt-ack-p1-${tag}`,
      target: SHARE_P1_PROJ1,
      snapshot: {
        target: SHARE_P1_PROJ1,
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        coveringShareIds: [`sh-ack-p1-${tag}`],
        authorizedAt: Date.now(),
        nextCoverageRecheckAt: null,
      },
    });
    const p2Ws = new FakeWs();
    bridge.handleShareBrowserConnection(p2Ws as never, PART_P2, db, {
      ticketId: `tkt-ack-p2-${tag}`,
      target: SHARE_P2_PROJ1,
      snapshot: {
        target: SHARE_P2_PROJ1,
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        coveringShareIds: [`sh-p2-proj1-${tag}`],
        authorizedAt: Date.now(),
        nextCoverageRecheckAt: null,
      },
    });
    const p2Proj3Ws = new FakeWs();
    bridge.handleShareBrowserConnection(p2Proj3Ws as never, PART_P2, db, {
      ticketId: `tkt-ack-p2-proj3-${tag}`,
      target: SHARE_P2_PROJ3,
      snapshot: {
        target: SHARE_P2_PROJ3,
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        coveringShareIds: [`sh-p2-proj3-${tag}`],
        authorizedAt: Date.now(),
        nextCoverageRecheckAt: null,
      },
    });

    const waitForSentCommand = async (
      predicate: (m: Record<string, unknown>) => boolean,
      debugSockets: FakeWs[] = [],
    ): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const hit = daemonWs.sent
          .map((s) => JSON.parse(s) as Record<string, unknown>)
          .find(predicate);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for daemonWs command. browserMsgs=${JSON.stringify(debugSockets.flatMap((w) => w.sent))}`);
    };

    try {
      // Turn A (P1) dispatched without ACK arriving yet -> mints tokA
      p1Ws.emit('message', JSON.stringify({
        type: 'session.send',
        sessionName: PROJ1_MAIN,
        commandId: 'cmd-ack-A',
        text: 'from P1',
      }));
      const frameA1 = await waitForSentCommand((m) => m.commandId === 'cmd-ack-A', [p1Ws]);
      const tokA = String(frameA1[SHARED_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(tokA.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);

      // Turn B (P2) admitted on SAME tree -> invalidates tokA, mints tokB
      p2Ws.emit('message', JSON.stringify({
        type: 'session.send',
        sessionName: PROJ1_MAIN,
        commandId: 'cmd-ack-B',
        text: 'from P2',
      }));
      const frameB1 = await waitForSentCommand((m) => m.commandId === 'cmd-ack-B', [p2Ws]);
      const tokB = String(frameB1[SHARED_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(tokB.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
      expect(tokB).not.toBe(tokA);

      // Sanity before retry: tokA is already 403, tokB is active (PART_P2 -> 200 on CTL_P2_OWN)
      await expect(resolveSharedMachineAuthority(db, {
        token: tokA,
        authenticatedSourceServerId: M_SHARED,
        sourceOwnerUserId: OWNER_O,
        now: Date.now(),
      })).resolves.toEqual({ kind: 'invalid' });
      expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_P2_OWN.id}`, {
        method: 'POST',
        headers: { ...daemonHeaders(M_SHARED, TOK_SHARED, tokB), 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'pwd' }),
      })).status).toBe(200);

      // Simulate ACK timeout on cmd-A triggering automatic bridge retry!
      daemonWs.sent.length = 0;
      (bridge as unknown as { onAckTimeout(commandId: string): void }).onAckTimeout('cmd-ack-A');
      const retryA = await waitForSentCommand((m) => m.commandId === 'cmd-ack-A' && m.__bridgeRetry === true);
      expect(retryA[SHARED_MACHINE_AUTHORITY_FIELD]).toBeUndefined();
      expect(retryA[OWNER_MACHINE_AUTHORITY_FIELD]).toBeUndefined();

      // After cmd-A retry: tokA stays 403 AND tokB MUST STILL BE VALID (never replaced/revoked by cmd-A retry)!
      await expect(resolveSharedMachineAuthority(db, {
        token: tokA,
        authenticatedSourceServerId: M_SHARED,
        sourceOwnerUserId: OWNER_O,
        now: Date.now(),
      })).resolves.toEqual({ kind: 'invalid' });
      expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_P2_OWN.id}`, {
        method: 'POST',
        headers: { ...daemonHeaders(M_SHARED, TOK_SHARED, tokB), 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'pwd' }),
      })).status).toBe(200);

      // Same ACK-retry guarantee for owner -> newer turn transition:
      const ownerWs = new FakeWs();
      bridge.handleBrowserConnection(ownerWs as never, OWNER_O, db);
      ownerWs.emit('message', JSON.stringify({
        type: 'session.send',
        sessionName: PROJ3_MAIN,
        commandId: 'cmd-ack-owner-A',
        text: 'owner A',
      }));
      const ownerA = await waitForSentCommand((m) => m.commandId === 'cmd-ack-owner-A', [ownerWs]);
      const ownerTokA = String(ownerA[OWNER_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(ownerTokA.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);

      p2Proj3Ws.emit('message', JSON.stringify({
        type: 'session.send',
        sessionName: PROJ3_MAIN,
        commandId: 'cmd-ack-part-B',
        text: 'part B',
      }));
      const partB = await waitForSentCommand((m) => m.commandId === 'cmd-ack-part-B', [p2Proj3Ws]);
      const partTokB = String(partB[SHARED_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(partTokB.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);

      daemonWs.sent.length = 0;
      (bridge as unknown as { onAckTimeout(commandId: string): void }).onAckTimeout('cmd-ack-owner-A');
      const ownerRetryA = await waitForSentCommand((m) => m.commandId === 'cmd-ack-owner-A' && m.__bridgeRetry === true);
      expect(ownerRetryA[OWNER_MACHINE_AUTHORITY_FIELD]).toBeUndefined();
      await expect(resolveSharedMachineAuthority(db, {
        token: partTokB,
        authenticatedSourceServerId: M_SHARED,
        sourceOwnerUserId: OWNER_O,
        now: Date.now(),
      })).resolves.toMatchObject({ kind: 'participant', actorUserId: PART_P2 });
      ownerWs.close();
      p1Ws.close();
      p2Ws.close();
      p2Proj3Ws.close();
    } finally {
      daemonWs.close();
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it('P0 #5 same real DB user interactive vs delegated policy across group and non-granted direct share (file-handle & upload)', async () => {
    const app = buildApp({ DB: db, JWT_SIGNING_KEY: JWT_KEY, BOT_ENCRYPTION_KEY: BOT_KEY, SERVER_URL: 'http://127.0.0.1:0' } as Env);
    const grpId = `grp-fl-${tag}`;
    const grpControlledId = `ctl-grp-${tag}`;
    const directNoExecId = `ctl-dir-${tag}`;
    await seedControlled(grpControlledId, OWNER_O, 'Group-CTL');
    await seedControlled(directNoExecId, OWNER_O, 'Direct-NoExec-CTL');
    await db.execute('INSERT INTO teams (id, name, owner_id, created_at) VALUES ($1,$2,$3,$4)', [grpId, 'Group File Test', OWNER_O, Date.now()]);
    await db.execute('INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1,$2,$3,$4)', [grpId, PART_P1, 'member', Date.now()]);
    await db.execute('INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1,$2,$3)', [grpControlledId, grpId, Date.now()]);
    await createOrUpdateShare(db, {
      id: `sh-dir-noexec-${tag}`,
      target: { kind: 'server', serverId: directNoExecId },
      targetUserId: PART_P1,
      role: 'participant',
      createdBy: OWNER_O,
      execGranted: false,
      now: Date.now(),
    });

    const p1WebAuth = { authorization: `Bearer ${signJwt({ sub: PART_P1, role: 'member' }, JWT_KEY, 3600)}` };
    const tokPart = (await issueSharedMachineAuthorityForSession(db, {
      actorUserId: PART_P1,
      sourceServerId: M_SHARED,
      sessionName: PROJ1_MAIN,
      shareTarget: SHARE_P1_PROJ1,
      actionId: 'grp-dir-interactive-vs-delegated',
    }))!;
    const p1DelegatedHdrs = daemonHeaders(M_SHARED, TOK_SHARED, tokPart);

    for (const targetId of [grpControlledId, directNoExecId]) {
      // Interactive browser user (participantTurn=false): retains baseline FILE_LIST, machine-file-handle, and upload access (503 = passed policy gate, target offline).
      expect((await app.request(`/api/server/${targetId}/machine-file-list`, {
        method: 'POST', headers: { ...p1WebAuth, 'content-type': 'application/json' }, body: JSON.stringify({ path: ':drives:' }),
      })).status).toBe(503);
      expect((await app.request(`/api/server/${targetId}/machine-file-handle`, {
        method: 'POST', headers: { ...p1WebAuth, 'content-type': 'application/json' }, body: JSON.stringify({ path: '/tmp/a.txt' }),
      })).status).toBe(503);
      const fd = new FormData();
      fd.append('file', new File(['hi'], 'a.txt', { type: 'text/plain' }));
      expect((await app.request(`/api/server/${targetId}/upload`, {
        method: 'POST', headers: p1WebAuth, body: fd,
      })).status).toBe(503);

      // Same real DB user on delegated participantTurn without extra exec_granted:
      // browser-only machine-file-list stays 403 for daemon tokens, while daemon-allowed machine-file-handle and upload pass policy gate (503 = target offline).
      expect((await app.request(`/api/server/${targetId}/machine-file-list`, {
        method: 'POST', headers: { ...p1DelegatedHdrs, 'content-type': 'application/json' }, body: JSON.stringify({ path: ':drives:' }),
      })).status).toBe(403);
      expect((await app.request(`/api/server/${targetId}/machine-file-handle`, {
        method: 'POST', headers: { ...p1DelegatedHdrs, 'content-type': 'application/json' }, body: JSON.stringify({ path: '/tmp/a.txt' }),
      })).status).toBe(503);
      const fdDelegated = new FormData();
      fdDelegated.append('file', new File(['hi'], 'a.txt', { type: 'text/plain' }));
      expect((await app.request(`/api/server/${targetId}/upload`, {
        method: 'POST', headers: p1DelegatedHdrs, body: fdDelegated,
      })).status).toBe(503);
    }
  });

  it('returns fail-closed 403 with explicit turn-authority invalidation reason across machine routes when RAM trg_ grant is cleared (Server restart)', async () => {
    const restartedToken = `${TURN_AUTHORITY_TOKEN_PREFIX}restarted_wiped_ram_grant_0001`;
    const restartedHdrs = daemonHeaders(M_SHARED, TOK_SHARED, restartedToken);

    const machinesRes = await pfApp.request('/api/machines', { headers: restartedHdrs });
    expect(machinesRes.status).toBe(403);
    expect(await machinesRes.json()).toEqual({ error: 'forbidden', reason: TURN_AUTHORITY_INVALIDATED_REASON });

    const execRes = await pfApp.request(`/api/machine/exec?serverId=${CTL_O.id}`, {
      method: 'POST',
      headers: { ...restartedHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'pwd' }),
    });
    expect(execRes.status).toBe(403);
    expect(execRes.headers.get(AUTHORITY_DENIAL_HEADER)).toBe(TURN_AUTHORITY_INVALIDATED_REASON);
    expect(await execRes.json()).toMatchObject({ outcome: 'not_dispatched', reason: 'scoped_auth' });

    const cuRes = await pfApp.request(`/api/machine/computer-use?serverId=${CTL_O.id}`, {
      method: 'POST',
      headers: { ...restartedHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'list_apps' }),
    });
    expect(cuRes.status).toBe(403);
    expect(cuRes.headers.get(AUTHORITY_DENIAL_HEADER)).toBe(TURN_AUTHORITY_INVALIDATED_REASON);
    expect(await cuRes.json()).toMatchObject({ outcome: 'not_dispatched', reason: 'scoped_auth' });

    const fileRes = await app.request(`/api/server/${CTL_O.id}/machine-file-handle`, {
      method: 'POST',
      headers: { ...restartedHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/tmp/a.txt' }),
    });
    expect(fileRes.status).toBe(403);
    expect(await fileRes.json()).toEqual({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON });

    const fileListRes = await app.request(`/api/server/${CTL_O.id}/machine-file-list`, {
      method: 'POST',
      headers: { ...restartedHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ path: ':drives:' }),
    });
    expect(fileListRes.status).toBe(403);
    expect(await fileListRes.json()).toEqual({ error: 'forbidden', reason: 'daemon_token_route_not_allowed' });

    const fdRestart = new FormData();
    fdRestart.append('file', new File(['hi'], 'a.txt', { type: 'text/plain' }));
    const fileUploadRes = await app.request(`/api/server/${CTL_O.id}/upload`, {
      method: 'POST',
      headers: restartedHdrs,
      body: fdRestart,
    });
    expect(fileUploadRes.status).toBe(403);
    expect(await fileUploadRes.json()).toEqual({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON });

    const pfRes = await pfApp.request(PORT_FORWARD_API_PATH, { headers: restartedHdrs });
    expect(pfRes.status).toBe(403);
    expect(pfRes.headers.get(AUTHORITY_DENIAL_HEADER)).toBe(TURN_AUTHORITY_INVALIDATED_REASON);
    expect(await pfRes.json()).toMatchObject({
      ok: false,
      reason: PORT_FORWARD_ERRORS.SCOPED_AUTH,
      error: expect.stringContaining(TURN_AUTHORITY_INVALIDATED_REASON),
    });

    // Non-invalidation scoped_auth (valid owner turn targeting its own non-controlled FULL node M_PRIV_HOST)
    // must NOT carry AUTHORITY_DENIAL_HEADER, distinguishing permanent scope denials from restart invalidations.
    const ownerTok = await issueOwnerMachineAuthorityForSession(db, {
      actorUserId: OWNER_O,
      sourceServerId: M_PRIV_HOST,
      sessionName: `deck_priv_${tag}_brain`,
      projectName: `priv_${tag}`,
      actionId: `act-priv-${tag}`,
    });
    expect(ownerTok).toBeTruthy();
    const genericScopedRes = await pfApp.request(`/api/machine/exec?serverId=${M_PRIV_HOST}`, {
      method: 'POST',
      headers: { ...daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST, ownerTok!), 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'pwd' }),
    });
    expect(genericScopedRes.status).toBe(403);
    expect(genericScopedRes.headers.get(AUTHORITY_DENIAL_HEADER)).toBeNull();
    expect(await genericScopedRes.json()).toMatchObject({ outcome: 'not_dispatched', reason: 'scoped_auth' });
  });

  it('emits explicit permission_denied (not turn_authority_invalidated) when /api/machines caller lacks operational permission', async () => {
    const revokingUserId = `revoked-perm-${randomHex(4)}`;
    await createUser(db, revokingUserId);
    const permSrvId = `srv-perm-${randomHex(4)}`;
    const permTok = `tok-perm-${randomHex(4)}`;
    const permMain = `deck_perm_${randomHex(4)}_brain`;
    await createServer(db, permSrvId, OWNER_O, 'Perm FULL', sha256(permTok));
    await db.execute(`UPDATE servers SET status = 'online' WHERE id = $1`, [permSrvId]);
    await upsertDbSession(db, `sperm-${randomHex(4)}`, permSrvId, permMain, `perm_${tag}`, 'brain', 'claude-code-sdk', '/perm', 'idle', 'Perm');
    const shareId = `sh-perm-${randomHex(4)}`;
    const shareTarget = { kind: 'main' as const, serverId: permSrvId, sessionName: permMain };
    const now = Date.now();
    await createOrUpdateShare(db, {
      id: shareId,
      target: shareTarget,
      targetUserId: revokingUserId,
      role: 'participant',
      createdBy: OWNER_O,
      now,
    });

    const participantGrant = await issueSharedMachineAuthorityForSession(db, {
      actorUserId: revokingUserId,
      sourceServerId: permSrvId,
      sessionName: permMain,
      shareTarget,
      actionId: `act-perm-${tag}`,
    });
    expect(participantGrant).toBeTruthy();

    const machinesOk = await pfApp.request('/api/machines', {
      headers: daemonHeaders(permSrvId, permTok, participantGrant!),
    });
    expect(machinesOk.status).toBe(200);

    // Downgrade share to viewer -> same trg_ token fails permission check (permission_denied, NOT turn_authority_invalidated).
    await createOrUpdateShare(db, {
      id: shareId,
      target: shareTarget,
      targetUserId: revokingUserId,
      role: 'viewer',
      createdBy: OWNER_O,
      now: now + 1,
    });
    const machinesDenied = await pfApp.request('/api/machines', {
      headers: daemonHeaders(permSrvId, permTok, participantGrant!),
    });
    expect(machinesDenied.status).toBe(403);
    expect(machinesDenied.headers.get(AUTHORITY_DENIAL_HEADER)).toBeNull();
    expect(await machinesDenied.json()).toEqual({ error: 'forbidden', reason: PERMISSION_DENIED_REASON });
  });

  it('WS ask.answer mints ownerMachineAuthority and sharedMachineAuthority cleanly across live, buffered replay, and share sockets without re-minting on retry', async () => {
    const srvShareId = `sh-ask-srv-${tag}`;
    const serverTarget = { kind: 'server' as const, serverId: M_SHARED };
    await createOrUpdateShare(db, {
      id: srvShareId,
      target: serverTarget,
      targetUserId: PART_P1,
      role: 'participant',
      createdBy: OWNER_O,
      now: Date.now(),
    });
    const bridge = WsBridge.get(M_SHARED);

    const waitForDaemonAsk = async (
      sock: FakeWs,
      predicate: (m: Record<string, unknown>) => boolean,
    ): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const hit = sock.sent
          .map((s) => JSON.parse(s) as Record<string, unknown>)
          .find(predicate);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('Timed out waiting for daemon ask.answer frame');
    };

    let daemonWs1 = await connectFakeBridgeDaemon(M_SHARED, TOK_SHARED);
    daemonWs1.emit('message', Buffer.from(JSON.stringify({
      type: P2P_MSG.DAEMON_HELLO,
      daemonId: M_SHARED,
      helloEpoch: 1,
      sentAt: Date.now(),
      capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
    })), false);
    await new Promise((r) => setTimeout(r, 30));

    const ownerWs = new FakeWs();
    bridge.handleBrowserConnection(ownerWs as never, OWNER_O, db);

    const partSrvWs = new FakeWs();
    bridge.handleShareBrowserConnection(partSrvWs as never, PART_P1, db, {
      ticketId: `tkt-ask-srv-${tag}`,
      target: serverTarget,
      snapshot: {
        target: serverTarget,
        effectiveRole: 'participant',
        serverParticipantAuthority: true,
        historyCutoffAt: 0,
        coveringShareIds: [srvShareId],
        authorizedAt: Date.now(),
        nextCoverageRecheckAt: null,
      },
    });

    let daemonWs2: FakeWs | null = null;
    try {
      // 1. Owner WS live ask.answer with commandId -> mints valid ownerMachineAuthority -> /api/machines & /api/machine/exec return 200 (never 403)
      ownerWs.emit('message', JSON.stringify({
        type: ASK_ANSWER_COMMAND,
        sessionName: PROJ1_MAIN,
        commandId: 'cmd-ask-owner-live',
        toolUseId: 'toolu_ask_live_1',
        answer: 'Proceed live',
      }));
      const ownerFrame1 = await waitForDaemonAsk(daemonWs1, (m) => m.type === ASK_ANSWER_COMMAND && m.commandId === 'cmd-ask-owner-live');
      const ownerTok1 = String(ownerFrame1[OWNER_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(ownerTok1.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
      expect((await pfApp.request('/api/machines', { headers: daemonHeaders(M_SHARED, TOK_SHARED, ownerTok1) })).status).toBe(200);
      expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_O.id}`, {
        method: 'POST',
        headers: { ...daemonHeaders(M_SHARED, TOK_SHARED, ownerTok1), 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'pwd' }),
      })).status).toBe(200);

      // 2. Owner WS legacy ask.answer WITHOUT commandId -> still mints valid ownerMachineAuthority
      ownerWs.emit('message', JSON.stringify({
        type: ASK_ANSWER_COMMAND,
        sessionName: PROJ2_MAIN,
        toolUseId: 'toolu_ask_legacy',
        answer: 'Proceed legacy',
      }));
      const ownerLegacy = await waitForDaemonAsk(daemonWs1, (m) => m.type === ASK_ANSWER_COMMAND && m.toolUseId === 'toolu_ask_legacy');
      const ownerLegacyTok = String(ownerLegacy[OWNER_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(ownerLegacyTok.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
      expect((await pfApp.request('/api/machines', { headers: daemonHeaders(M_SHARED, TOK_SHARED, ownerLegacyTok) })).status).toBe(200);

      // 3. Whole-server participant Share WS ask.answer -> mints sharedMachineAuthority & stamps sharedActor
      partSrvWs.emit('message', JSON.stringify({
        type: ASK_ANSWER_COMMAND,
        sessionName: PROJ1_MAIN,
        commandId: 'cmd-ask-part-live',
        toolUseId: 'toolu_ask_part_1',
        answer: 'Participant choice',
      }));
      const partFrame1 = await waitForDaemonAsk(daemonWs1, (m) => m.type === ASK_ANSWER_COMMAND && m.commandId === 'cmd-ask-part-live');
      const partTok1 = String(partFrame1[SHARED_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(partTok1.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
      expect((partFrame1.sharedActor as Record<string, unknown> | undefined)?.actorUserId).toBe(PART_P1);
      expect((await pfApp.request('/api/machines', { headers: daemonHeaders(M_SHARED, TOK_SHARED, partTok1) })).status).toBe(200);
      expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_P1_OWN.id}`, {
        method: 'POST',
        headers: { ...daemonHeaders(M_SHARED, TOK_SHARED, partTok1), 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'pwd' }),
      })).status).toBe(200);
      expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_O.id}`, {
        method: 'POST',
        headers: { ...daemonHeaders(M_SHARED, TOK_SHARED, partTok1), 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'pwd' }),
      })).status).toBe(403);

      // 4. ACK-timeout retry on ask.answer must NEVER mint or overwrite newer grant (tokNew)
      ownerWs.emit('message', JSON.stringify({
        type: 'session.send',
        sessionName: PROJ1_MAIN,
        commandId: 'cmd-after-ask-turn',
        text: 'next turn',
      }));
      const newerFrame = await waitForDaemonAsk(daemonWs1, (m) => m.commandId === 'cmd-after-ask-turn');
      const tokNew = String(newerFrame[OWNER_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(tokNew.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
      expect(tokNew !== partTok1).toBe(true);
      daemonWs1.sent.length = 0;
      (bridge as unknown as { onAckTimeout(commandId: string): void }).onAckTimeout('cmd-ask-part-live');
      const retryAsk = await waitForDaemonAsk(daemonWs1, (m) => m.commandId === 'cmd-ask-part-live' && m.__bridgeRetry === true);
      expect(Object.prototype.hasOwnProperty.call(retryAsk, SHARED_MACHINE_AUTHORITY_FIELD)).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(retryAsk, OWNER_MACHINE_AUTHORITY_FIELD)).toBe(false);
      await expect(resolveSharedMachineAuthority(db, {
        token: tokNew,
        authenticatedSourceServerId: M_SHARED,
        sourceOwnerUserId: OWNER_O,
        now: Date.now(),
      })).resolves.toMatchObject({ kind: 'owner', actorUserId: OWNER_O });

      // 5. Buffered ask.answer during daemon grace window mints fresh ownerMachineAuthority on reconnect replay
      daemonWs1.close();
      await new Promise((r) => setTimeout(r, 20));
      ownerWs.emit('message', JSON.stringify({
        type: ASK_ANSWER_COMMAND,
        sessionName: PROJ3_MAIN,
        commandId: 'cmd-ask-owner-buffered',
        toolUseId: 'toolu_ask_buffered',
        answer: 'Buffered reply',
      }));
      await new Promise((r) => setTimeout(r, 20));
      daemonWs2 = new FakeWs();
      bridge.handleDaemonConnection(daemonWs2 as never, db, { JWT_SIGNING_KEY: JWT_KEY } as never);
      daemonWs2.emit('message', Buffer.from(JSON.stringify({ type: 'auth', serverId: M_SHARED, token: TOK_SHARED })), false);
      daemonWs2.emit('message', Buffer.from(JSON.stringify({
        type: P2P_MSG.DAEMON_HELLO,
        daemonId: M_SHARED,
        helloEpoch: 2,
        sentAt: Date.now(),
        capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
      })), false);
      const replayedAsk = await waitForDaemonAsk(daemonWs2, (m) => m.type === ASK_ANSWER_COMMAND && m.commandId === 'cmd-ask-owner-buffered');
      const replayedTok = String(replayedAsk[OWNER_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(replayedTok.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
      expect((await pfApp.request('/api/machines', { headers: daemonHeaders(M_SHARED, TOK_SHARED, replayedTok) })).status).toBe(200);

      // 6. Generation mismatch during async owner mint on WS ask.answer revokes stale token and avoids emitting an orphaned grant
      let releaseRaceQuery!: () => void;
      let pausedOnce = false;
      const raceDb: Database = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
        async queryOne(sql: string, params?: unknown[]) {
          if (!pausedOnce && sql.includes('FROM servers s')) {
            pausedOnce = true;
            await new Promise<void>((res) => { releaseRaceQuery = res; });
          }
          return db.queryOne(sql, params);
        },
      }) as Database;
      const raceOwnerWs = new FakeWs();
      bridge.handleBrowserConnection(raceOwnerWs as never, OWNER_O, raceDb);
      raceOwnerWs.emit('message', JSON.stringify({
        type: ASK_ANSWER_COMMAND,
        sessionName: PROJ2_MAIN,
        commandId: 'cmd-ask-gen-race',
        toolUseId: 'toolu_ask_race',
        answer: 'Race answer',
      }));
      while (!releaseRaceQuery) await new Promise((r) => setTimeout(r, 5));
      // Close daemonWs2 cleanly while mint is still in flight (disconnects + starts grace)
      daemonWs2.close();
      releaseRaceQuery();
      await new Promise((r) => setTimeout(r, 30));
      // Nothing was emitted to stale daemonWs2 with cmd-ask-gen-race, and buffered entry replays on fresh reconnect
      expect(daemonWs2.sent.some((s) => s.includes('cmd-ask-gen-race'))).toBe(false);
      const daemonWs3 = new FakeWs();
      bridge.handleDaemonConnection(daemonWs3 as never, db, { JWT_SIGNING_KEY: JWT_KEY } as never);
      daemonWs3.emit('message', Buffer.from(JSON.stringify({ type: 'auth', serverId: M_SHARED, token: TOK_SHARED })), false);
      daemonWs3.emit('message', Buffer.from(JSON.stringify({
        type: P2P_MSG.DAEMON_HELLO,
        daemonId: M_SHARED,
        helloEpoch: 3,
        sentAt: Date.now(),
        capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
      })), false);
      const raceReplay = await waitForDaemonAsk(daemonWs3, (m) => m.type === ASK_ANSWER_COMMAND && m.commandId === 'cmd-ask-gen-race');
      const raceReplayTok = String(raceReplay[OWNER_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(raceReplayTok.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
      expect((await pfApp.request('/api/machines', { headers: daemonHeaders(M_SHARED, TOK_SHARED, raceReplayTok) })).status).toBe(200);
      raceOwnerWs.close();

      // 7. Share WS ask.answer fails closed with SHARE_REASONS.TARGET_UNAVAILABLE when daemon lacks TURN_AUTHORITY_REVOKE_CAPABILITY_V1
      daemonWs3.close();
      await new Promise((r) => setTimeout(r, 20));
      const daemonNoCap = await connectFakeBridgeDaemon(M_SHARED, TOK_SHARED);
      try {
        partSrvWs.sent.length = 0;
        daemonNoCap.sent.length = 0;
        partSrvWs.emit('message', JSON.stringify({
          type: ASK_ANSWER_COMMAND,
          sessionName: PROJ1_MAIN,
          commandId: 'cmd-ask-part-nocap',
          toolUseId: 'toolu_ask_nocap',
          answer: 'Should refuse',
        }));
        await new Promise((r) => setTimeout(r, 40));
        expect(partSrvWs.sent.some((s) => s.includes('cmd-ask-part-nocap') && s.includes(SHARE_REASONS.TARGET_UNAVAILABLE))).toBe(true);
        expect(daemonNoCap.sent.some((s) => s.includes('cmd-ask-part-nocap'))).toBe(false);
      } finally {
        daemonNoCap.close();
      }
    } finally {
      ownerWs.close();
      partSrvWs.close();
      daemonWs1.close();
      daemonWs2?.close();
      await db.execute(`DELETE FROM server_shares WHERE id = $1`, [srvShareId]);
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it('fails closed on buffered share ask.answer DB errors and enforces connection/generation constraint across direct-dispatch owner remints', async () => {
    const srvShareId = `sh-ask-err-${tag}`;
    const serverTarget = { kind: 'server' as const, serverId: M_SHARED };
    await createOrUpdateShare(db, {
      id: srvShareId,
      target: serverTarget,
      targetUserId: PART_P1,
      role: 'participant',
      createdBy: OWNER_O,
      now: Date.now(),
    });
    const bridge = WsBridge.get(M_SHARED);

    const waitForDaemonAsk = async (
      sock: FakeWs,
      predicate: (m: Record<string, unknown>) => boolean,
    ): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const hit = sock.sent
          .map((s) => JSON.parse(s) as Record<string, unknown>)
          .find(predicate);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('Timed out waiting for daemon ask.answer frame');
    };

    const connectDaemonWithHello = async (
      daemonDb: Database,
      helloEpoch: number,
    ): Promise<FakeWs> => {
      const sock = new FakeWs();
      bridge.handleDaemonConnection(sock as never, daemonDb, { JWT_SIGNING_KEY: JWT_KEY } as never);
      sock.emit('message', Buffer.from(JSON.stringify({ type: 'auth', serverId: M_SHARED, token: TOK_SHARED })), false);
      sock.emit('message', Buffer.from(JSON.stringify({
        type: P2P_MSG.DAEMON_HELLO,
        daemonId: M_SHARED,
        helloEpoch,
        sentAt: Date.now(),
        capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
      })), false);
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if (bridge.isDaemonConnected() && bridge.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1)) {
          return sock;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error('Timed out waiting for daemon auth + hello capabilities');
    };

    const grantStore = (globalThis as Record<symbol, { grantsByHash: Map<string, { serverId: string; actionId: string }> } | undefined>)[
      Symbol.for('imcodes.server.turnAuthorityGrantStore.v1')
    ]!;

    const partSrvWs = new FakeWs();
    bridge.handleShareBrowserConnection(partSrvWs as never, PART_P1, db, {
      ticketId: `tkt-ask-err-${tag}`,
      target: serverTarget,
      snapshot: {
        target: serverTarget,
        effectiveRole: 'participant',
        serverParticipantAuthority: true,
        historyCutoffAt: 0,
        coveringShareIds: [srvShareId],
        authorizedAt: Date.now(),
        nextCoverageRecheckAt: null,
      },
    });

    const raceOwnerWs = new FakeWs();
    let d1: FakeWs | null = null;
    let d2: FakeWs | null = null;
    let dA: FakeWs | null = null;
    let dB: FakeWs | null = null;
    let dC: FakeWs | null = null;
    try {
      // 1. Buffered share ask.answer: isolated DB throw in issueSharedMachineAuthorityForSession MUST fail closed (TARGET_UNAVAILABLE), never forward without authority
      d1 = await connectDaemonWithHello(db, 10);
      d1.close();
      await new Promise((r) => setTimeout(r, 20));
      partSrvWs.sent.length = 0;
      partSrvWs.emit('message', JSON.stringify({
        type: ASK_ANSWER_COMMAND,
        sessionName: PROJ1_MAIN,
        commandId: 'cmd-ask-part-db-throw',
        toolUseId: 'toolu_ask_db_throw',
        answer: 'Should fail closed',
      }));
      await new Promise((r) => setTimeout(r, 20));
      const failingShareDb: Database = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
        async queryOne(sql: string, params?: unknown[]) {
          if (sql.includes('SELECT project_name FROM sessions WHERE server_id = $1 AND name = $2')) {
            throw new Error('simulated session binding db outage');
          }
          return db.queryOne(sql, params);
        },
      }) as Database;
      d2 = await connectDaemonWithHello(failingShareDb, 11);
      await new Promise((r) => setTimeout(r, 50));
      expect(partSrvWs.sent.some((s) => s.includes('cmd-ask-part-db-throw') && s.includes(SHARE_REASONS.TARGET_UNAVAILABLE))).toBe(true);
      expect(d2.sent.some((s) => s.includes('cmd-ask-part-db-throw'))).toBe(false);
      d2.close();
      await new Promise((r) => setTimeout(r, 20));

      // 2. Direct-dispatch owner remint replacement:
      //    enqueueOwnerCommand on dA pauses -> replaced by dB -> enqueueOwnerCommand revokes dA token and dispatches via dB ->
      //    direct dispatchInflightToDaemon on dB pauses -> replaced by dC -> dB token is revoked & never sent, dC delivers once with 1 live grant
      let releaseCall1!: () => void;
      let releaseCall2!: () => void;
      let callCount = 0;
      const raceOwnerDb: Database = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
        async queryOne(sql: string, params?: unknown[]) {
          if (sql.includes('FROM servers s')) {
            callCount += 1;
            const currentCall = callCount;
            if (currentCall === 1) {
              await new Promise<void>((res) => { releaseCall1 = res; });
            } else if (currentCall === 2) {
              await new Promise<void>((res) => { releaseCall2 = res; });
            }
          }
          return db.queryOne(sql, params);
        },
      }) as Database;

      dA = await connectDaemonWithHello(raceOwnerDb, 12);
      bridge.handleBrowserConnection(raceOwnerWs as never, OWNER_O, raceOwnerDb);
      raceOwnerWs.emit('message', JSON.stringify({
        type: ASK_ANSWER_COMMAND,
        sessionName: PROJ2_MAIN,
        commandId: 'cmd-ask-replace-race',
        toolUseId: 'toolu_ask_replace_race',
        answer: 'Connection swap',
      }));
      while (!releaseCall1) await new Promise((r) => setTimeout(r, 5));

      // Replace dA with dB while first mint (enqueueOwnerCommand) is in flight
      dB = await connectDaemonWithHello(raceOwnerDb, 13);
      releaseCall1();
      while (!releaseCall2) await new Promise((r) => setTimeout(r, 5));

      // Replace dB with dC while direct-dispatch remint (dispatchInflightToDaemon) is in flight
      dC = await connectDaemonWithHello(raceOwnerDb, 14);
      releaseCall2();
      await new Promise((r) => setTimeout(r, 40));

      const deliveredOnC = await waitForDaemonAsk(dC, (m) => m.type === ASK_ANSWER_COMMAND && m.commandId === 'cmd-ask-replace-race');
      const deliveredTokC = String(deliveredOnC[OWNER_MACHINE_AUTHORITY_FIELD] ?? '');
      expect(deliveredTokC.startsWith(TURN_AUTHORITY_TOKEN_PREFIX)).toBe(true);
      expect((await pfApp.request('/api/machines', { headers: daemonHeaders(M_SHARED, TOK_SHARED, deliveredTokC) })).status).toBe(200);
      expect(dA.sent.some((s) => s.includes('cmd-ask-replace-race'))).toBe(false);
      expect(dB.sent.some((s) => s.includes('cmd-ask-replace-race'))).toBe(false);
      const matchingGrants = [...grantStore.grantsByHash.values()].filter(
        (g) => g.serverId === M_SHARED && g.actionId === 'cmd-ask-replace-race',
      );
      expect(matchingGrants.length).toBe(1);
    } finally {
      raceOwnerWs.close();
      partSrvWs.close();
      d1?.close();
      d2?.close();
      dA?.close();
      dB?.close();
      dC?.close();
      await db.execute(`DELETE FROM server_shares WHERE id = $1`, [srvShareId]);
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it('recovers owner absent_owner over WS for unshared and CLI-control hosts across restarts/pods while failing closed for shared trees, participant trees, and unknown sessions', async () => {
    const privSession = `deck_priv_${tag}_brain`;
    await upsertDbSession(db, `spriv-${tag}`, M_PRIV_HOST, privSession, `ppriv_${tag}`, 'brain', 'claude-code-sdk', '/priv', 'idle', 'Priv');

    const M_CLI_TEAM = `srv-cliteam-${tag}`;
    const TOK_CLI_TEAM = `tok-cliteam-${tag}`;
    const CTL_TEAM_NODE = { id: `ctl-team-${tag}`, nodeId: '' };
    const cliSession = `deck_cliteam_${tag}_brain`;
    const cliTeamId = `team-cli-${tag}`;
    await createServer(db, M_CLI_TEAM, OWNER_O, 'CLI Team FULL', sha256(TOK_CLI_TEAM));
    await db.execute(
      `UPDATE servers SET status = 'online', cli_control_enabled = TRUE WHERE id = $1`,
      [M_CLI_TEAM],
    );
    CTL_TEAM_NODE.nodeId = await seedControlled(CTL_TEAM_NODE.id, OWNER_O, 'Team-Node');
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'free', $4)`,
      [cliTeamId, `CLI Team ${tag}`, OWNER_O, Date.now()],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3), ($1, $4, 'member', $3)`,
      [cliTeamId, OWNER_O, Date.now(), PART_P1],
    );
    await db.execute(
      `INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $3, $4), ($2, $3, $4)`,
      [M_CLI_TEAM, CTL_TEAM_NODE.id, cliTeamId, Date.now()],
    );
    await upsertDbSession(db, `scli-${tag}`, M_CLI_TEAM, cliSession, `pcli_${tag}`, 'brain', 'claude-code-sdk', '/cli', 'idle', 'CLI');

    const connectDaemon = async (serverId: string, token: string, epoch: number) => {
      const b = WsBridge.get(serverId);
      const ws = new FakeWs();
      b.handleDaemonConnection(ws as never, db, { JWT_SIGNING_KEY: JWT_KEY } as never);
      ws.emit('message', Buffer.from(JSON.stringify({ type: 'auth', serverId, token })), false);
      ws.emit('message', Buffer.from(JSON.stringify({
        type: P2P_MSG.DAEMON_HELLO,
        daemonId: serverId,
        helloEpoch: epoch,
        sentAt: Date.now(),
        capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
      })), false);
      await new Promise((r) => setTimeout(r, 20));
      return ws;
    };

    const waitForAck = async (ws: FakeWs, requestId: string): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        for (const raw of ws.sent) {
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            if (parsed.type === DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK && parsed.requestId === requestId) return parsed;
          } catch { /* ignore */ }
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for TURN_AUTHORITY_REFRESH_ACK (${requestId})`);
    };

    const dShared = await connectDaemon(M_SHARED, TOK_SHARED, 20);
    const dPriv = await connectDaemon(M_PRIV_HOST, TOK_PRIV_HOST, 21);
    const dCliTeam = await connectDaemon(M_CLI_TEAM, TOK_CLI_TEAM, 22);
    try {
      // 1. Pre-restart owner trg_ on shared tree PROJ2_MAIN fails closed after RAM wipe
      const preRestartSharedOwner = await issueOwnerMachineAuthorityForSession(db, {
        actorUserId: OWNER_O,
        sourceServerId: M_SHARED,
        sessionName: PROJ2_MAIN,
        projectName: `p2_${tag}`,
        actionId: 'pre-restart-shared-owner',
      });
      expect(preRestartSharedOwner).toBeTruthy();

      const preRestartPrivOwner = await issueOwnerMachineAuthorityForSession(db, {
        actorUserId: OWNER_O,
        sourceServerId: M_PRIV_HOST,
        sessionName: privSession,
        projectName: `ppriv_${tag}`,
        actionId: 'pre-restart-priv-owner',
      });
      expect(preRestartPrivOwner).toBeTruthy();

      const preRestartCliOwner = await issueOwnerMachineAuthorityForSession(db, {
        actorUserId: OWNER_O,
        sourceServerId: M_CLI_TEAM,
        sessionName: cliSession,
        projectName: `pcli_${tag}`,
        actionId: 'pre-restart-cli-owner',
      });
      expect(preRestartCliOwner).toBeTruthy();

      // Simulate Server restart / cross-Pod route to Pod B (zero RAM trg_)
      clearTurnAuthorityGrantsForTests();

      // Dead tokens fail closed across routes with AUTHORITY_DENIAL_HEADER
      const machinesDenied = await pfApp.request('/api/machines', {
        headers: daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST, preRestartPrivOwner!),
      });
      expect(machinesDenied.status).toBe(403);
      expect(machinesDenied.headers.get(AUTHORITY_DENIAL_HEADER)).toBe(TURN_AUTHORITY_INVALIDATED_REASON);

      const aliasesDenied = await app.request('/api/aliases', {
        headers: daemonHeaders(M_SHARED, TOK_SHARED, preRestartSharedOwner!),
      });
      expect(aliasesDenied.status).toBe(403);
      expect(aliasesDenied.headers.get(AUTHORITY_DENIAL_HEADER)).toBe(TURN_AUTHORITY_INVALIDATED_REASON);
      expect(await aliasesDenied.json()).toEqual({ error: 'forbidden', reason: 'shared_machine_authority_invalid' });

      // 2. Shared session tree (PROJ2_MAIN has active SHARE_P1_PROJ2 in PostgreSQL) MUST fail closed
      dShared.sent.length = 0;
      const reqSharedFail = `req-shared-fail-${randomHex(4)}`;
      dShared.emit('message', Buffer.from(JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH,
        requestId: reqSharedFail,
        sessionName: PROJ2_MAIN,
        rootSessionName: PROJ2_MAIN,
        staleTokenHash: sha256(preRestartSharedOwner!),
      })), false);
      expect(await waitForAck(dShared, reqSharedFail)).toEqual({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId: reqSharedFail,
        ok: false,
        reason: 'shared_tree_turn_unverified',
      });

      // 3. Unshared host recovers via absent_owner (works across Pod A / Pod B / restarts with no header)
      dPriv.sent.length = 0;
      const reqPriv = `req-priv-${randomHex(4)}`;
      dPriv.emit('message', Buffer.from(JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH,
        requestId: reqPriv,
        sessionName: privSession,
        rootSessionName: privSession,
        staleTokenHash: sha256(preRestartPrivOwner!),
      })), false);
      const privAck = await waitForAck(dPriv, reqPriv);
      expect(privAck).toEqual({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId: reqPriv,
        ok: true,
        mode: 'absent_owner',
      });
      // Re-wipe RAM to simulate Pod B handling HTTP calls after Pod A WS ACK: absent_owner succeeds everywhere
      clearTurnAuthorityGrantsForTests();
      expect((await pfApp.request('/api/machines', { headers: daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST) })).status).toBe(200);
      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST) })).status).toBe(200);
      expect((await app.request('/api/verification-machines', { headers: daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST) })).status).toBe(200);
      expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_O.id}`, {
        method: 'POST',
        headers: { ...daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST), 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'echo ok' }),
      })).status).toBe(200);
      expect((await pfApp.request(`/api/machine/computer-use?serverId=${CTL_O.id}`, {
        method: 'POST',
        headers: { ...daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST), 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'list_apps' }),
      })).status).toBe(200);
      expect((await pfApp.request(PORT_FORWARD_API_PATH, { headers: daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST) })).status).toBe(200);

      // 4. Team host WITH cli_control_enabled = TRUE & zero shares recovers cleanly via absent_owner across Pods
      dCliTeam.sent.length = 0;
      const reqCli = `req-cliteam-${randomHex(4)}`;
      dCliTeam.emit('message', Buffer.from(JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH,
        requestId: reqCli,
        sessionName: cliSession,
        rootSessionName: cliSession,
        staleTokenHash: sha256(preRestartCliOwner!),
      })), false);
      expect(await waitForAck(dCliTeam, reqCli)).toEqual({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId: reqCli,
        ok: true,
        mode: 'absent_owner',
      });
      clearTurnAuthorityGrantsForTests();
      expect((await pfApp.request('/api/machines', { headers: daemonHeaders(M_CLI_TEAM, TOK_CLI_TEAM) })).status).toBe(200);
      expect((await app.request('/api/aliases', { headers: daemonHeaders(M_CLI_TEAM, TOK_CLI_TEAM) })).status).toBe(200);
      expect((await pfApp.request(`/api/machine/computer-use?serverId=${CTL_TEAM_NODE.id}`, {
        method: 'POST',
        headers: { ...daemonHeaders(M_CLI_TEAM, TOK_CLI_TEAM), 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'list_apps' }),
      })).status).toBe(200);
      expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_TEAM_NODE.id}`, {
        method: 'POST',
        headers: { ...daemonHeaders(M_CLI_TEAM, TOK_CLI_TEAM), 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'echo ok' }),
      })).status).toBe(200);

      // Same team host WITH cli_control_enabled = FALSE MUST fail closed (never absent_owner)
      await db.execute(`UPDATE servers SET cli_control_enabled = FALSE WHERE id = $1`, [M_CLI_TEAM]);
      invalidateMachineAdmissionCache(db, { serverId: M_CLI_TEAM, reason: 'cli_control' });
      const reqCliDisabled = `req-clidis-${randomHex(4)}`;
      dCliTeam.emit('message', Buffer.from(JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH,
        requestId: reqCliDisabled,
        sessionName: cliSession,
        staleTokenHash: sha256(preRestartCliOwner!),
      })), false);
      expect(await waitForAck(dCliTeam, reqCliDisabled)).toEqual({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId: reqCliDisabled,
        ok: false,
        reason: 'shared_tree_turn_unverified',
      });

      // 5. Unknown session MUST fail closed session_not_found (no blind rootSessionName fallback)
      const reqUnknown = `req-unknown-${randomHex(4)}`;
      dPriv.emit('message', Buffer.from(JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH,
        requestId: reqUnknown,
        sessionName: 'deck_does_not_exist',
        rootSessionName: privSession,
      })), false);
      expect(await waitForAck(dPriv, reqUnknown)).toEqual({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId: reqUnknown,
        ok: false,
        reason: 'session_not_found',
      });

      // 6. Active participant tree MUST fail closed on TURN_AUTHORITY_REFRESH (never escalates to owner)
      const activePartToken = await issueSharedMachineAuthorityForSession(db, {
        actorUserId: PART_P1,
        sourceServerId: M_SHARED,
        sessionName: PROJ1_MAIN,
        shareTarget: SHARE_P1_PROJ1,
        actionId: 'active-part-turn',
      });
      expect(activePartToken).toBeTruthy();

      dShared.sent.length = 0;
      const reqIdPart = `req-refresh-part-${randomHex(4)}`;
      dShared.emit('message', Buffer.from(JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH,
        requestId: reqIdPart,
        sessionName: PROJ1_MAIN,
        rootSessionName: PROJ1_MAIN,
        staleTokenHash: sha256(activePartToken!),
      })), false);
      const partAck = await waitForAck(dShared, reqIdPart);
      expect(partAck).toEqual({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId: reqIdPart,
        ok: false,
        reason: 'participant_turn_forbidden',
      });
      expect(isTurnAuthorityGrantActive(activePartToken)).toBe(true);

      // 7. Real PG /api/server/:id/cli-control/daemon returns exact personalSharesPresent across private, team-only, and personal-shared hosts
      const privCliRes = await app.request(`/api/server/${M_PRIV_HOST}/cli-control/daemon`, { headers: daemonHeaders(M_PRIV_HOST, TOK_PRIV_HOST) });
      expect(privCliRes.status).toBe(200);
      await expect(privCliRes.json()).resolves.toEqual({
        ok: true,
        serverId: M_PRIV_HOST,
        enabled: false,
        sharedHost: false,
        personalSharesPresent: false,
      });

      const teamCliRes = await app.request(`/api/server/${M_CLI_TEAM}/cli-control/daemon`, { headers: daemonHeaders(M_CLI_TEAM, TOK_CLI_TEAM) });
      expect(teamCliRes.status).toBe(200);
      await expect(teamCliRes.json()).resolves.toEqual({
        ok: true,
        serverId: M_CLI_TEAM,
        enabled: false,
        sharedHost: true,
        personalSharesPresent: false,
      });

      const sharedCliRes = await app.request(`/api/server/${M_SHARED}/cli-control/daemon`, { headers: daemonHeaders(M_SHARED, TOK_SHARED) });
      expect(sharedCliRes.status).toBe(200);
      await expect(sharedCliRes.json()).resolves.toEqual({
        ok: true,
        serverId: M_SHARED,
        enabled: false,
        sharedHost: true,
        personalSharesPresent: true,
      });

      // 8. Mid-flight RAM participant takeover during PG awaits fails closed before absent_owner can be granted
      await db.execute(`UPDATE servers SET cli_control_enabled = TRUE WHERE id = $1`, [M_CLI_TEAM]);
      let injectedMidFlight = false;
      const raceDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return async (sql: string, params?: unknown[]) => {
              const res = await target.query(sql, params);
              if (!injectedMidFlight && sql.includes('AS shared')) {
                injectedMidFlight = true;
                const midFlightGrant = await issueSharedMachineAuthorityForSession(db, {
                  actorUserId: PART_P1,
                  sourceServerId: M_CLI_TEAM,
                  sessionName: cliSession,
                  shareTarget: { kind: 'server', serverId: M_CLI_TEAM },
                  actionId: 'midflight-race',
                });
                expect(midFlightGrant).toBeTruthy();
              }
              return res;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as Database;
      clearTurnAuthorityGrantsForTests();
      const raceEligibility = await resolveOwnerRefreshEligibility(raceDb, {
        serverId: M_CLI_TEAM,
        ownerUserId: OWNER_O,
        sessionName: cliSession,
      });
      expect(raceEligibility).toEqual({ ok: false, reason: 'participant_turn_forbidden' });

      // 9. Personal-shared host (server_shares -> personalSharesPresent=true) WITH cli_control_enabled = TRUE
      //    MUST recover via absent_owner across pods/restarts when no participant turn is active,
      //    and STILL fail closed when participant grant is active or cli_control_enabled = FALSE.
      const personalShareId = `sh-cli-personal-${tag}`;
      try {
        await createOrUpdateShare(db, {
          id: personalShareId,
          target: { kind: 'server', serverId: M_CLI_TEAM },
          targetUserId: PART_P1,
          role: 'participant',
          createdBy: OWNER_O,
          now: Date.now(),
        });
        const cliPersonalRes = await app.request(`/api/server/${M_CLI_TEAM}/cli-control/daemon`, { headers: daemonHeaders(M_CLI_TEAM, TOK_CLI_TEAM) });
        expect(cliPersonalRes.status).toBe(200);
        await expect(cliPersonalRes.json()).resolves.toEqual({
          ok: true,
          serverId: M_CLI_TEAM,
          enabled: true,
          sharedHost: true,
          personalSharesPresent: true,
        });

        clearTurnAuthorityGrantsForTests();
        const ownerTokWithPersonalShare = await issueOwnerMachineAuthorityForSession(db, {
          actorUserId: OWNER_O,
          sourceServerId: M_CLI_TEAM,
          sessionName: cliSession,
          projectName: `pcli_${tag}`,
          actionId: 'owner-cli-personal-share',
        });
        expect(ownerTokWithPersonalShare).toBeTruthy();
        clearTurnAuthorityGrantsForTests();

        const reqCliPersonal = `req-clipers-${randomHex(4)}`;
        dCliTeam.emit('message', Buffer.from(JSON.stringify({
          type: DAEMON_MSG.TURN_AUTHORITY_REFRESH,
          requestId: reqCliPersonal,
          sessionName: cliSession,
          rootSessionName: cliSession,
          staleTokenHash: sha256(ownerTokWithPersonalShare!),
        })), false);
        expect(await waitForAck(dCliTeam, reqCliPersonal)).toEqual({
          type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
          requestId: reqCliPersonal,
          ok: true,
          mode: 'absent_owner',
        });
        clearTurnAuthorityGrantsForTests();
        expect((await pfApp.request('/api/machines', { headers: daemonHeaders(M_CLI_TEAM, TOK_CLI_TEAM) })).status).toBe(200);
        expect((await pfApp.request(`/api/machine/computer-use?serverId=${CTL_TEAM_NODE.id}`, {
          method: 'POST',
          headers: { ...daemonHeaders(M_CLI_TEAM, TOK_CLI_TEAM), 'content-type': 'application/json' },
          body: JSON.stringify({ tool: 'list_apps' }),
        })).status).toBe(200);
        expect((await pfApp.request(`/api/machine/exec?serverId=${CTL_TEAM_NODE.id}`, {
          method: 'POST',
          headers: { ...daemonHeaders(M_CLI_TEAM, TOK_CLI_TEAM), 'content-type': 'application/json' },
          body: JSON.stringify({ command: 'echo ok' }),
        })).status).toBe(200);

        const partOnCli = await issueSharedMachineAuthorityForSession(db, {
          actorUserId: PART_P1,
          sourceServerId: M_CLI_TEAM,
          sessionName: cliSession,
          shareTarget: { kind: 'server', serverId: M_CLI_TEAM },
          actionId: 'part-on-cli-personal',
        });
        expect(partOnCli).toBeTruthy();
        const reqCliPart = `req-clipart-${randomHex(4)}`;
        dCliTeam.emit('message', Buffer.from(JSON.stringify({
          type: DAEMON_MSG.TURN_AUTHORITY_REFRESH,
          requestId: reqCliPart,
          sessionName: cliSession,
          rootSessionName: cliSession,
          staleTokenHash: sha256(partOnCli!),
        })), false);
        expect(await waitForAck(dCliTeam, reqCliPart)).toEqual({
          type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
          requestId: reqCliPart,
          ok: false,
          reason: 'participant_turn_forbidden',
        });

        clearTurnAuthorityGrantsForTests();
        await db.execute(`UPDATE servers SET cli_control_enabled = FALSE WHERE id = $1`, [M_CLI_TEAM]);
        invalidateMachineAdmissionCache(db, { serverId: M_CLI_TEAM, reason: 'cli_control' });
        const reqCliPersDis = `req-clipersdis-${randomHex(4)}`;
        dCliTeam.emit('message', Buffer.from(JSON.stringify({
          type: DAEMON_MSG.TURN_AUTHORITY_REFRESH,
          requestId: reqCliPersDis,
          sessionName: cliSession,
          rootSessionName: cliSession,
          staleTokenHash: sha256(ownerTokWithPersonalShare!),
        })), false);
        expect(await waitForAck(dCliTeam, reqCliPersDis)).toEqual({
          type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
          requestId: reqCliPersDis,
          ok: false,
          reason: 'shared_tree_turn_unverified',
        });
      } finally {
        await db.execute(`DELETE FROM server_shares WHERE id = $1`, [personalShareId]);
      }
    } finally {
      dShared.close();
      dPriv.close();
      dCliTeam.close();
      await db.execute(`DELETE FROM machine_groups WHERE server_id IN ($1, $2)`, [M_CLI_TEAM, CTL_TEAM_NODE.id]);
      await db.execute(`DELETE FROM team_members WHERE team_id = $1`, [cliTeamId]);
      await db.execute(`DELETE FROM teams WHERE id = $1`, [cliTeamId]);
      await db.execute(`DELETE FROM sessions WHERE server_id IN ($1, $2)`, [M_PRIV_HOST, M_CLI_TEAM]);
      await db.execute(`DELETE FROM servers WHERE id IN ($1, $2)`, [M_CLI_TEAM, CTL_TEAM_NODE.id]);
    }
  });
});
