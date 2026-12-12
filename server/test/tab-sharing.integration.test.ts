import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createSubSession, createUser, updateSession, updateSessionLabel, updateSubSession, upsertDbSession } from '../src/db/queries.js';
import {
  createOrUpdateShare,
  deriveShareTransitionKey,
  listActiveSharesForUser,
  resolveEffectiveShareCoverage,
  revokeShare,
  writeShareAuditEvent,
} from '../src/db/tab-sharing.js';
import { tabSharingRoutes } from '../src/routes/tab-sharing.js';
import { resolveHttpShareAccess, resolveHttpShareAccessForCoveredSession } from '../src/routes/share-http-auth.js';
import { resolveServerMembershipRole, resolveServerRole } from '../src/security/authorization.js';
import { sha256Hex, signJwt, verifyJwt } from '../src/security/crypto.js';
import { EXECUTION_CLONE_KIND } from '../../shared/execution-clone.js';
import { WsBridge } from '../src/ws/bridge.js';

const JWT_KEY = 'test-signing-key-32chars-padding!!';

let db: Database;

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});

afterAll(async () => {
  vi.useRealTimers();
  await db.close();
});

beforeEach(() => {
  vi.useRealTimers();
});

function id(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`;
}

async function seedShareTarget() {
  const ownerId = id('owner');
  const recipientId = id('recipient');
  const outsiderId = id('outsider');
  const serverId = id('srv');
  const sessionName = `deck_${id('proj').replace(/-/g, '_')}_brain`;
  const subSessionId = id('sub');
  await createUser(db, ownerId);
  await createUser(db, recipientId);
  await createUser(db, outsiderId);
  await createServer(db, serverId, ownerId, 'Share Target', 'token-hash');
  await upsertDbSession(db, id('sess'), serverId, sessionName, 'proj', 'brain', 'codex', '/tmp/proj', 'idle', 'Main Label');
  await createSubSession(db, subSessionId, serverId, 'codex', null, '/tmp/proj', 'Sub Label', null, null, sessionName);
  return { ownerId, recipientId, outsiderId, serverId, sessionName, subSessionId };
}

function makeApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as unknown as { env: { DB: Database; JWT_SIGNING_KEY: string } }).env = { DB: db, JWT_SIGNING_KEY: JWT_KEY };
    await next();
  });
  app.route('/api', tabSharingRoutes);
  return app;
}

function authHeaders(userId: string) {
  return {
    Authorization: `Bearer ${signJwt({ sub: userId, type: 'web' }, JWT_KEY, 3600)}`,
    'Content-Type': 'application/json',
  };
}

function expectNoKeysDeep(value: unknown, forbiddenKeys: string[], path = '$'): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) expectNoKeysDeep(item, forbiddenKeys, `${path}[${index}]`);
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    expect(forbiddenKeys, `${path}.${key}`).not.toContain(key);
    expectNoKeysDeep(nested, forbiddenKeys, `${path}.${key}`);
  }
}

describe('tab sharing migrations', () => {
  it('creates FK-backed share tables and the FK-valid sessions constraint', async () => {
    for (const table of ['server_shares', 'session_shares', 'sub_session_shares', 'share_audit_events']) {
      const row = await db.queryOne<{ oid: string | null }>('SELECT to_regclass($1) AS oid', [`public.${table}`]);
      expect(row?.oid, `${table} should exist`).not.toBeNull();
    }

    const sessionConstraint = await db.queryOne<{ conname: string }>(
      "SELECT conname FROM pg_constraint WHERE conname = 'sessions_server_name_key'",
    );
    expect(sessionConstraint?.conname).toBe('sessions_server_name_key');

    const subPk = await db.queryOne<{ conname: string }>(
      `SELECT conname
         FROM pg_constraint
        WHERE conrelid = 'sub_sessions'::regclass
          AND contype = 'p'
          AND conkey = ARRAY[
            (SELECT attnum FROM pg_attribute WHERE attrelid = 'sub_sessions'::regclass AND attname = 'id'),
            (SELECT attnum FROM pg_attribute WHERE attrelid = 'sub_sessions'::regclass AND attname = 'server_id')
          ]::smallint[]`,
    );
    expect(subPk?.conname).toBeTruthy();

    const fks = await db.query<{ source_table: string; referenced_table: string; delete_action: string }>(
      `SELECT conrelid::regclass::text AS source_table,
              confrelid::regclass::text AS referenced_table,
              confdeltype AS delete_action
         FROM pg_constraint
        WHERE contype = 'f'
          AND conrelid IN ('server_shares'::regclass, 'session_shares'::regclass, 'sub_session_shares'::regclass)
        ORDER BY source_table, referenced_table`,
    );
    expect(fks.map((fk) => `${fk.source_table}->${fk.referenced_table}`)).toEqual(expect.arrayContaining([
      'server_shares->servers',
      'server_shares->users',
      'session_shares->sessions',
      'session_shares->users',
      'sub_session_shares->sub_sessions',
      'sub_session_shares->users',
    ]));
    expect(fks).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_table: 'server_shares', referenced_table: 'servers', delete_action: 'c' }),
      expect.objectContaining({ source_table: 'session_shares', referenced_table: 'sessions', delete_action: 'c' }),
      expect.objectContaining({ source_table: 'sub_session_shares', referenced_table: 'sub_sessions', delete_action: 'c' }),
    ]));
  });

  it('enforces audit actor/reason constraints and idempotent transition keys', async () => {
    const { ownerId, recipientId, serverId } = await seedShareTarget();
    const target = { kind: 'server' as const, serverId };
    const now = Date.now();
    await expect(db.execute(
      `INSERT INTO share_audit_events (id, server_id, actor_kind, actor_user_id, effective_actor_role, target_kind, target_ref, action_type, decision, snapshot, created_at)
       VALUES ($1, $2, 'system', $3, 'system', 'server', $2, 'share.expire', 'teardown', '{}'::jsonb, $4)`,
      [id('bad-audit'), serverId, ownerId, now],
    )).rejects.toThrow();

    const cases = [
      { actionType: 'session.send', decision: 'accepted', effectiveActorRole: 'participant', actorKind: 'user', actorUserId: recipientId, reason: null },
      { actionType: 'session.send', decision: 'rejected', effectiveActorRole: 'participant', actorKind: 'user', actorUserId: recipientId, reason: 'share-rate-limited' },
      { actionType: 'session.cancel', decision: 'accepted', effectiveActorRole: 'participant', actorKind: 'user', actorUserId: recipientId, reason: null },
      { actionType: 'session.cancel', decision: 'rejected', effectiveActorRole: 'participant', actorKind: 'user', actorUserId: recipientId, reason: 'share-target-unavailable' },
      { actionType: 'discussion.comment', decision: 'accepted', effectiveActorRole: 'viewer', actorKind: 'user', actorUserId: recipientId, reason: null },
      { actionType: 'discussion.comment', decision: 'rejected', effectiveActorRole: 'viewer', actorKind: 'user', actorUserId: recipientId, reason: 'share-comment-invalid' },
      { actionType: 'rate_limit', decision: 'rejected', effectiveActorRole: 'participant', actorKind: 'user', actorUserId: recipientId, reason: 'share-rate-limited' },
      { actionType: 'share.revoke', decision: 'updated', effectiveActorRole: 'server-manager', actorKind: 'user', actorUserId: ownerId, reason: null },
      { actionType: 'share.expire', decision: 'teardown', effectiveActorRole: 'system', actorKind: 'system', actorUserId: null, reason: 'share-expired' },
      { actionType: 'share.downgrade', decision: 'teardown', effectiveActorRole: 'system', actorKind: 'system', actorUserId: null, reason: 'share-role-changed' },
      { actionType: 'share.target_delete', decision: 'teardown', effectiveActorRole: 'system', actorKind: 'system', actorUserId: null, reason: 'share-target-unavailable' },
    ] as const;

    for (const [index, item] of cases.entries()) {
      const transitionEpochMs = now + index;
      const key = deriveShareTransitionKey({
        actionType: item.actionType,
        target,
        primaryShareId: 'share-1',
        transitionEpochMs,
      });
      const base = {
        serverId,
        actorKind: item.actorKind,
        actorUserId: item.actorUserId,
        targetUserId: recipientId,
        effectiveActorRole: item.effectiveActorRole,
        target,
        actionType: item.actionType,
        decision: item.decision,
        reason: item.reason,
        snapshot: {},
        primaryShareId: 'share-1',
        idempotencyKey: key,
        createdAt: transitionEpochMs,
      };
      const first = await writeShareAuditEvent(db, { id: id('audit'), ...base });
      const second = await writeShareAuditEvent(db, { id: id('audit'), ...base });
      expect(first.inserted, item.actionType).toBe(true);
      expect(second.inserted, item.actionType).toBe(false);
    }

    const count = await db.queryOne<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM share_audit_events WHERE server_id = $1',
      [serverId],
    );
    expect(Number(count?.count ?? 0)).toBe(cases.length);
  });
});

describe('tab sharing persistence helpers', () => {
  it('updates duplicate active grants and recreates revoked grants without duplicate rows', async () => {
    const { ownerId, recipientId, serverId } = await seedShareTarget();
    const target = { kind: 'server' as const, serverId };

    const first = await createOrUpdateShare(db, {
      id: id('share'),
      target,
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 1_000,
    });
    const updated = await createOrUpdateShare(db, {
      id: id('share'),
      target,
      targetUserId: recipientId,
      role: 'participant',
      createdBy: ownerId,
      expiresAt: 10_000,
      now: 2_000,
    });
    expect(updated.id).toBe(first.id);
    expect(updated.role).toBe('participant');
    expect(updated.createdAt).toBe(1_000);
    expect(updated.updatedAt).toBe(2_000);

    await revokeShare(db, { shareId: first.id, serverId, now: 3_000 });
    const recreated = await createOrUpdateShare(db, {
      id: id('share'),
      target,
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 4_000,
    });
    expect(recreated.id).toBe(first.id);
    expect(recreated.role).toBe('viewer');
    expect(recreated.createdAt).toBe(4_000);
    expect(recreated.revokedAt).toBeNull();

    const rows = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM server_shares WHERE server_id = $1 AND target_user_id = $2', [serverId, recipientId]);
    expect(rows[0]?.count).toBe(1);
  });

  it('resolves overlapping coverage and treats expiresAt == now as expired', async () => {
    const { ownerId, recipientId, serverId, sessionName } = await seedShareTarget();
    const serverTarget = { kind: 'server' as const, serverId };
    const mainTarget = { kind: 'main' as const, serverId, sessionName };
    const serverShare = await createOrUpdateShare(db, {
      id: id('share'),
      target: serverTarget,
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      expiresAt: 10_000,
      now: 1_000,
    });
    const mainShare = await createOrUpdateShare(db, {
      id: id('share'),
      target: mainTarget,
      targetUserId: recipientId,
      role: 'participant',
      createdBy: ownerId,
      expiresAt: 8_000,
      now: 2_000,
    });

    const coverage = await resolveEffectiveShareCoverage(db, { userId: recipientId, target: mainTarget, now: 7_999 });
    expect(coverage).toMatchObject({
      effectiveRole: 'participant',
      historyCutoffAt: 0,
      nextCoverageRecheckAt: 8_000,
      primaryShareId: mainShare.id,
    });
    expect(coverage?.coveringShareIds.sort()).toEqual([mainShare.id, serverShare.id].sort());

    const atBoundary = await resolveEffectiveShareCoverage(db, { userId: recipientId, target: mainTarget, now: 8_000 });
    expect(atBoundary?.effectiveRole).toBe('viewer');
    expect(atBoundary?.coveringShareIds).toEqual([serverShare.id]);

    const afterAllExpired = await resolveEffectiveShareCoverage(db, { userId: recipientId, target: mainTarget, now: 10_000 });
    expect(afterAllExpired).toBeNull();
  });

  it('lets a main share cover ordinary child HTTP history without covering execution clones', async () => {
    const { ownerId, recipientId, serverId, sessionName, subSessionId } = await seedShareTarget();
    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 1_000,
    });

    const childAccess = await resolveHttpShareAccessForCoveredSession(db, {
      serverId,
      userId: recipientId,
      target: { kind: 'subsession', serverId, subSessionId },
      now: 2_000,
    });
    expect(childAccess.actor).toMatchObject({
      kind: 'share',
      coverage: {
        target: { kind: 'main', serverId, sessionName },
        effectiveRole: 'viewer',
      },
    });

    const cloneId = id('clone');
    await createSubSession(
      db,
      cloneId,
      serverId,
      'codex',
      null,
      '/tmp/proj',
      'Execution clone',
      null,
      null,
      sessionName,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      { kind: EXECUTION_CLONE_KIND, parentRunId: id('run') },
    );
    const cloneAccess = await resolveHttpShareAccessForCoveredSession(db, {
      serverId,
      userId: recipientId,
      target: { kind: 'subsession', serverId, subSessionId: cloneId },
      now: 2_000,
    });
    expect(cloneAccess.actor).toEqual({ kind: 'none' });
  });
});

describe('tab sharing APIs', () => {
  it('gives only a server-share participant owner-equivalent operations while re-share stays member-only', async () => {
    const app = makeApp();
    const { ownerId, recipientId, outsiderId, serverId, sessionName } = await seedShareTarget();
    await createOrUpdateShare(db, {
      id: id('server-participant'),
      target: { kind: 'server', serverId },
      targetUserId: recipientId,
      role: 'participant',
      createdBy: ownerId,
      now: Date.now(),
    });

    expect(await resolveServerMembershipRole(db, serverId, recipientId)).toBe('none');
    expect(await resolveServerRole(db, serverId, recipientId)).toBe('owner');
    const operationalShareAccess = await resolveHttpShareAccess(db, {
      serverId,
      userId: recipientId,
      target: { kind: 'main', serverId, sessionName },
    });
    expect(operationalShareAccess.membership).toBe('none');
    expect(operationalShareAccess.shareProvenance).toBe('server');
    expect(operationalShareAccess.actor).toMatchObject({
      kind: 'share',
      effectiveActorRole: 'participant',
      coverage: { target: { kind: 'main', serverId, sessionName } },
    });

    const reshared = await app.request(`/api/server/${serverId}/shares`, {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({
        target: { kind: 'main', serverId, sessionName },
        targetUserId: outsiderId,
        role: 'participant',
      }),
    });
    expect(reshared.status).toBe(403);

    await createOrUpdateShare(db, {
      id: id('session-participant'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: outsiderId,
      role: 'participant',
      createdBy: ownerId,
      now: Date.now(),
    });
    expect(await resolveServerRole(db, serverId, outsiderId)).toBe('none');
  });

  it('enforces manager-only creation, self-share rejection, and sub-session normalization', async () => {
    const app = makeApp();
    const { ownerId, recipientId, outsiderId, serverId, subSessionId } = await seedShareTarget();

    const selfShare = await app.request(`/api/server/${serverId}/shares`, {
      method: 'POST',
      headers: authHeaders(ownerId),
      body: JSON.stringify({
        target: { kind: 'server', serverId },
        targetUserId: ownerId,
        role: 'viewer',
      }),
    });
    expect(selfShare.status).toBe(400);

    const nonManager = await app.request(`/api/server/${serverId}/shares`, {
      method: 'POST',
      headers: authHeaders(outsiderId),
      body: JSON.stringify({
        target: { kind: 'server', serverId },
        targetUserId: recipientId,
        role: 'viewer',
      }),
    });
    expect(nonManager.status).toBe(403);

    const created = await app.request(`/api/server/${serverId}/shares`, {
      method: 'POST',
      headers: authHeaders(ownerId),
      body: JSON.stringify({
        target: { kind: 'subsession', serverId, sessionName: `deck_sub_${subSessionId}`, subSessionDisplayName: 'ignored label' },
        targetUserId: recipientId,
        role: 'viewer',
      }),
    });
    expect(created.status).toBe(201);
    const row = await db.queryOne<{ sub_session_id: string }>('SELECT sub_session_id FROM sub_session_shares WHERE server_id = $1 AND target_user_id = $2', [serverId, recipientId]);
    expect(row?.sub_session_id).toBe(subSessionId);

    const conflicting = await app.request(`/api/server/${serverId}/shares`, {
      method: 'POST',
      headers: authHeaders(ownerId),
      body: JSON.stringify({
        target: { kind: 'subsession', serverId, sessionName: `deck_sub_${subSessionId}`, subSessionId },
        targetUserId: recipientId,
        role: 'viewer',
      }),
    });
    expect(conflicting.status).toBe(400);
  });

  it('accepts username recipient aliases and the legacy targetUser create field', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId } = await seedShareTarget();
    await db.execute('UPDATE users SET username = $1, display_name = $2 WHERE id = $3', ['emma', 'Emma', recipientId]);

    const created = await app.request(`/api/server/${serverId}/shares`, {
      method: 'POST',
      headers: authHeaders(ownerId),
      body: JSON.stringify({
        target: { kind: 'server', serverId },
        targetUser: 'EMMA',
        role: 'viewer',
      }),
    });

    expect(created.status).toBe(201);
    const body = await created.json() as { share: { targetUser: { id: string; displayName: string }; targetUserId: string; targetUserDisplayName: string } };
    expect(body.share.targetUser).toMatchObject({ id: recipientId, displayName: 'Emma' });
    expect(body.share.targetUserId).toBe(recipientId);
    expect(body.share.targetUserDisplayName).toBe('Emma');
    const row = await db.queryOne<{ target_user_id: string }>(
      'SELECT target_user_id FROM server_shares WHERE server_id = $1 AND target_user_id = $2',
      [serverId, recipientId],
    );
    expect(row?.target_user_id).toBe(recipientId);
  });

  it('lets recipients discover/open active shares without becoming server members', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName, subSessionId } = await seedShareTarget();
    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'server', serverId },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 5_000,
    });

    expect(await resolveServerRole(db, serverId, recipientId)).toBe('none');

    const discover = await app.request('/api/shares', { headers: authHeaders(recipientId) });
    expect(discover.status).toBe(200);
    const discoverBody = await discover.json() as { shares: Array<{ serverId: string; serverName: string; targetLabel: string; historyCutoffAt: number }> };
    expect(discoverBody.shares).toEqual([expect.objectContaining({
      serverId,
      serverName: 'Share Target',
      targetLabel: 'Share Target',
      historyCutoffAt: 0,
    })]);

    const open = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'main', serverId, sessionName } }),
    });
    expect(open.status).toBe(200);
    const openBody = await open.json() as {
      coverage: { effectiveRole: string; historyCutoffAt: number };
      sessions: Array<{ sessionName: string }>;
      subSessions: Array<{ subSessionId: string; sessionName: string; parentSessionName: string | null }>;
    };
    expect(openBody.coverage).toMatchObject({ effectiveRole: 'viewer', historyCutoffAt: 0 });
    expect(openBody.sessions).toEqual([expect.objectContaining({ sessionName })]);
    expect(openBody.sessions[0]).not.toHaveProperty('activeDispatchId');
    expect(openBody.subSessions).toEqual([expect.objectContaining({
      subSessionId,
      sessionName: `deck_sub_${subSessionId}`,
      parentSessionName: sessionName,
    })]);
    expect(openBody.subSessions[0]).not.toHaveProperty('activeDispatchId');

    const openServer = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'server', serverId } }),
    });
    expect(openServer.status).toBe(200);
    const openServerBody = await openServer.json() as {
      sessions: Array<{ sessionName: string }>;
      subSessions: Array<{ subSessionId: string; sessionName: string; parentSessionName: string | null }>;
    };
    expect(openServerBody.sessions).toEqual(expect.arrayContaining([expect.objectContaining({ sessionName })]));
    expect(openServerBody.subSessions).toEqual(expect.arrayContaining([expect.objectContaining({
      subSessionId,
      sessionName: `deck_sub_${subSessionId}`,
      parentSessionName: sessionName,
    })]));
  });

  it('includes authoritative serverStatus and lastHeartbeatAt presence in share discovery for server, main, and subsession targets', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName, subSessionId } = await seedShareTarget();
    await createOrUpdateShare(db, {
      id: id('share-server'),
      target: { kind: 'server', serverId },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 5_000,
    });
    await createOrUpdateShare(db, {
      id: id('share-main'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 5_000,
    });
    await createOrUpdateShare(db, {
      id: id('share-subsession'),
      target: { kind: 'subsession', serverId, subSessionId },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 5_000,
    });

    // Initial state: server has status 'offline' and null heartbeat
    let discover = await app.request('/api/shares', { headers: authHeaders(recipientId) });
    expect(discover.status).toBe(200);
    let body = await discover.json() as { shares: Array<{ id: string; target: { kind: string }; serverStatus: string | null; lastHeartbeatAt: number | null }> };
    expect(body.shares).toHaveLength(3);
    for (const share of body.shares) {
      expect(share.serverStatus).toBe('offline');
      expect(share.lastHeartbeatAt).toBeNull();
    }

    // Server daemon reports active heartbeat
    const heartbeatTimestamp = Date.now();
    await db.execute('UPDATE servers SET status = $1, last_heartbeat_at = $2 WHERE id = $3', ['online', heartbeatTimestamp, serverId]);

    discover = await app.request('/api/shares', { headers: authHeaders(recipientId) });
    expect(discover.status).toBe(200);
    body = await discover.json() as { shares: Array<{ id: string; target: { kind: string }; serverStatus: string | null; lastHeartbeatAt: number | null }> };
    expect(body.shares).toHaveLength(3);
    for (const share of body.shares) {
      expect(share.serverStatus).toBe('online');
      expect(share.lastHeartbeatAt).toBe(heartbeatTimestamp);
    }
  });

  it('includes optional sessionState, agentType, and parentSessionName in /api/shares discovery entries without extra queries', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName, subSessionId } = await seedShareTarget();
    await createOrUpdateShare(db, {
      id: id('share-server-meta'),
      target: { kind: 'server', serverId },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 5_000,
    });
    await createOrUpdateShare(db, {
      id: id('share-main-meta'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: recipientId,
      role: 'participant',
      createdBy: ownerId,
      now: 5_000,
    });
    await createOrUpdateShare(db, {
      id: id('share-sub-meta'),
      target: { kind: 'subsession', serverId, subSessionId },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 5_000,
    });

    const discover = await app.request('/api/shares', { headers: authHeaders(recipientId) });
    expect(discover.status).toBe(200);
    const body = await discover.json() as {
      shares: Array<{
        id: string;
        target: { kind: string };
        sessionState?: string;
        agentType?: string;
        parentSessionName?: string;
      }>;
    };
    const byTargetKind = new Map(body.shares.map((s) => [s.target.kind, s]));
    const serverEntry = byTargetKind.get('server')!;
    const mainEntry = byTargetKind.get('main')!;
    const subEntry = byTargetKind.get('subsession')!;

    expect(serverEntry.sessionState).toBeUndefined();
    expect(serverEntry.agentType).toBeUndefined();
    expect(serverEntry.parentSessionName).toBeUndefined();

    expect(mainEntry.sessionState).toBe('idle');
    expect(mainEntry.agentType).toBe('codex');
    expect(mainEntry.parentSessionName).toBeUndefined();

    expect(subEntry.sessionState).toBeUndefined();
    expect(subEntry.agentType).toBe('codex');
    expect(subEntry.parentSessionName).toBe(sessionName);

    // Closed subsession must report target-unavailable in discovery instead of active
    await updateSubSession(db, subSessionId, serverId, { closed_at: Date.now() });
    const discoverAfterClose = await app.request('/api/shares', { headers: authHeaders(recipientId) });
    expect(discoverAfterClose.status).toBe(200);
    const closedBody = await discoverAfterClose.json() as {
      shares: Array<{ target: { kind: string }; status: string; availability: string }>;
    };
    const closedSub = closedBody.shares.find((s) => s.target.kind === 'subsession');
    expect(closedSub).toMatchObject({ status: 'target-unavailable', availability: 'unavailable' });
  });

  it('opens a shared sub-session with its parent main session for tree rendering', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName, subSessionId } = await seedShareTarget();
    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'subsession', serverId, subSessionId },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 5_000,
    });

    const open = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'subsession', serverId, subSessionId } }),
    });
    expect(open.status).toBe(200);
    const openBody = await open.json() as {
      sessions: Array<{ sessionName: string }>;
      subSessions: Array<{ subSessionId: string; parentSessionName: string | null }>;
    };
    expect(openBody.sessions).toEqual([expect.objectContaining({ sessionName })]);
    expect(openBody.subSessions).toEqual([expect.objectContaining({ subSessionId, parentSessionName: sessionName })]);
  });

  it('issues share-scoped websocket tickets with bounded claims', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName } = await seedShareTarget();
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: recipientId,
      role: 'participant',
      createdBy: ownerId,
      expiresAt: 25_000,
      now: 20_000,
    });

    const res = await app.request('/api/shares/ws-ticket', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'main', serverId, sessionName } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ticket: string; claims: Record<string, unknown> };
    expect(body.claims).toMatchObject({
      type: 'share-ws-ticket',
      sub: recipientId,
      serverId,
      issuedAt: 20_000,
      expiresAt: 25_000,
      snapshot: {
        effectiveRole: 'participant',
        nextCoverageRecheckAt: 25_000,
      },
    });
    const verified = verifyJwt(body.ticket, JWT_KEY);
    expect(verified).toMatchObject({
      type: 'share-ws-ticket',
      sub: recipientId,
      serverId,
      expiresAt: 25_000,
    });
  });

  it('resolves ordinary members ahead of active share coverage at the HTTP auth boundary', async () => {
    const { ownerId, serverId, sessionName } = await seedShareTarget();
    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: ownerId,
      role: 'participant',
      createdBy: ownerId,
      now: 5_000,
    });

    const access = await resolveHttpShareAccess(db, {
      serverId,
      userId: ownerId,
      target: { kind: 'main', serverId, sessionName },
      now: 6_000,
    });

    expect(access.membership).toBe('owner');
    expect(access.actor).toEqual({
      kind: 'server-member',
      effectiveActorRole: 'server-manager',
    });
  });

  it('omits expired shares from recipient discovery', async () => {
    const { ownerId, recipientId, serverId } = await seedShareTarget();
    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'server', serverId },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      expiresAt: 10_000,
      now: 5_000,
    });

    const activeBefore = await listActiveSharesForUser(db, recipientId, 9_999);
    const activeAtBoundary = await listActiveSharesForUser(db, recipientId, 10_000);
    expect(activeBefore).toHaveLength(1);
    expect(activeAtBoundary).toHaveLength(0);
  });

  it('updates role through the manager API and recomputes active coverage', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName } = await seedShareTarget();
    const created = await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 20_000,
    });

    const update = await app.request(`/api/server/${serverId}/shares/${created.id}`, {
      method: 'PATCH',
      headers: authHeaders(ownerId),
      body: JSON.stringify({ role: 'participant', expiresAt: 30_000 }),
    });
    expect(update.status).toBe(200);
    const updateBody = await update.json() as { share: { role: string; expiresAt: number } };
    expect(updateBody.share).toMatchObject({ role: 'participant', expiresAt: 30_000 });

    const coverage = await resolveEffectiveShareCoverage(db, {
      userId: recipientId,
      target: { kind: 'main', serverId, sessionName },
      now: Date.now(),
    });
    expect(coverage).toMatchObject({
      effectiveRole: 'participant',
      nextCoverageRecheckAt: 30_000,
    });
  });

  it('keeps main-session shares across relabels and server shares cover future tabs', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName } = await seedShareTarget();
    const futureSessionName = `deck_${id('future').replace(/-/g, '_')}_brain`;
    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 10_000,
    });
    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'server', serverId },
      targetUserId: recipientId,
      role: 'participant',
      createdBy: ownerId,
      now: 11_000,
    });

    await updateSessionLabel(db, serverId, sessionName, 'Renamed But Same Structural Name');
    await upsertDbSession(db, id('sess'), serverId, futureSessionName, 'future', 'brain', 'codex', '/tmp/future', 'idle', 'Future Main');

    const relabeledCoverage = await resolveEffectiveShareCoverage(db, {
      userId: recipientId,
      target: { kind: 'main', serverId, sessionName },
      now: 12_000,
    });
    expect(relabeledCoverage?.effectiveRole).toBe('participant');
    expect(relabeledCoverage?.historyCutoffAt).toBe(0);
    expect(relabeledCoverage?.coveringShareIds).toHaveLength(2);

    const futureCoverage = await resolveEffectiveShareCoverage(db, {
      userId: recipientId,
      target: { kind: 'main', serverId, sessionName: futureSessionName },
      now: 12_000,
    });
    expect(futureCoverage).toMatchObject({
      effectiveRole: 'participant',
      historyCutoffAt: 0,
    });

    const openServer = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'server', serverId } }),
    });
    expect(openServer.status).toBe(200);
    const openBody = await openServer.json() as { sessions: Array<{ sessionName: string; title: string }> };
    expect(openBody.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionName, title: 'Renamed But Same Structural Name' }),
      expect.objectContaining({ sessionName: futureSessionName, title: 'Future Main' }),
    ]));
  });

  it('cascades shares when servers, main tabs, or sub-session tabs are deleted', async () => {
    const serverCase = await seedShareTarget();
    const mainCase = await seedShareTarget();
    const subCase = await seedShareTarget();

    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'server', serverId: serverCase.serverId },
      targetUserId: serverCase.recipientId,
      role: 'viewer',
      createdBy: serverCase.ownerId,
      now: 1_000,
    });
    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'main', serverId: mainCase.serverId, sessionName: mainCase.sessionName },
      targetUserId: mainCase.recipientId,
      role: 'viewer',
      createdBy: mainCase.ownerId,
      now: 1_000,
    });
    await createOrUpdateShare(db, {
      id: id('share'),
      target: { kind: 'subsession', serverId: subCase.serverId, subSessionId: subCase.subSessionId },
      targetUserId: subCase.recipientId,
      role: 'viewer',
      createdBy: subCase.ownerId,
      now: 1_000,
    });

    await db.execute('DELETE FROM sub_sessions WHERE server_id = $1', [serverCase.serverId]);
    await db.execute('DELETE FROM sessions WHERE server_id = $1', [serverCase.serverId]);
    await db.execute('DELETE FROM servers WHERE id = $1', [serverCase.serverId]);
    await db.execute('DELETE FROM sessions WHERE server_id = $1 AND name = $2', [mainCase.serverId, mainCase.sessionName]);
    await db.execute('DELETE FROM sub_sessions WHERE server_id = $1 AND id = $2', [subCase.serverId, subCase.subSessionId]);

    const serverRows = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM server_shares WHERE server_id = $1', [serverCase.serverId]);
    const mainRows = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM session_shares WHERE server_id = $1 AND session_name = $2',
      [mainCase.serverId, mainCase.sessionName],
    );
    const subRows = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM sub_session_shares WHERE server_id = $1 AND sub_session_id = $2',
      [subCase.serverId, subCase.subSessionId],
    );
    expect(serverRows[0]?.count).toBe(0);
    expect(mainRows[0]?.count).toBe(0);
    expect(subRows[0]?.count).toBe(0);
  });

  it('keeps manager and recipient share metadata minimized and shape-separated', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName, subSessionId } = await seedShareTarget();
    await updateSession(db, serverId, sessionName, {
      transport_config: {
        provider: { privateToken: 'must-not-leak' },
        supervision: {
          mode: 'supervised_audit',
          backend: 'codex-sdk',
          model: 'gpt-5.6-sol',
          timeoutMs: 30_000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 1,
          maxAutoContinueStreak: 2,
          maxAutoContinueTotal: 0,
          maxAuditLoops: 2,
          taskRunPromptVersion: 'task_run_status_v1',
        },
      },
    });
    await updateSubSession(db, subSessionId, serverId, {
      transport_config: {
        provider: { privateToken: 'must-not-leak-sub' },
        supervision: { mode: 'supervised' },
      },
    });
    await db.execute(
      'UPDATE users SET username = $1, display_name = $2, password_hash = $3 WHERE id = $4',
      [`recipient_${recipientId}`, 'Shared Recipient', 'secret-hash', recipientId],
    );
    await db.execute(
      'UPDATE servers SET token_hash = $1 WHERE id = $2',
      ['very-secret-token-hash', serverId],
    );

    const create = await app.request(`/api/server/${serverId}/shares`, {
      method: 'POST',
      headers: authHeaders(ownerId),
      body: JSON.stringify({
        target: { kind: 'main', serverId, sessionName },
        targetUserId: recipientId,
        role: 'participant',
      }),
    });
    expect(create.status).toBe(201);
    const createBody = await create.json() as { share: Record<string, unknown> };
    expect(createBody.share).toMatchObject({
      target: { kind: 'main', serverId, sessionName },
      targetRef: sessionName,
      targetUser: {
        id: recipientId,
        displayName: 'Shared Recipient',
      },
      targetUserId: recipientId,
      targetUserDisplayName: 'Shared Recipient',
      role: 'participant',
      status: 'active',
      createdBy: ownerId,
    });
    expectNoKeysDeep(createBody, ['username', 'email', 'password_hash', 'passwordHash', 'token_hash', 'tokenHash']);

    const list = await app.request(`/api/server/${serverId}/shares`, { headers: authHeaders(ownerId) });
    expect(list.status).toBe(200);
    const listBody = await list.json() as { shares: Array<Record<string, unknown>> };
    expect(listBody.shares).toHaveLength(1);
    expect(listBody.shares[0]).toMatchObject({
      targetUser: {
        id: recipientId,
        displayName: 'Shared Recipient',
      },
      targetUserId: recipientId,
      targetUserDisplayName: 'Shared Recipient',
      createdBy: ownerId,
      role: 'participant',
    });
    expectNoKeysDeep(listBody, ['username', 'email', 'password_hash', 'passwordHash', 'token_hash', 'tokenHash']);

    const discover = await app.request('/api/shares', { headers: authHeaders(recipientId) });
    expect(discover.status).toBe(200);
    const discoverBody = await discover.json() as { shares: Array<Record<string, unknown>> };
    expect(discoverBody.shares).toEqual([
      expect.objectContaining({
        id: expect.any(String),
        serverId,
        serverName: 'Share Target',
        targetLabel: 'Main Label',
        targetRef: sessionName,
        targetSessionName: sessionName,
        role: 'participant',
        availability: 'available',
        status: 'active',
      }),
    ]);
    expect(discoverBody.shares[0]).not.toHaveProperty('createdBy');
    expect(discoverBody.shares[0]).not.toHaveProperty('targetUser');
    expectNoKeysDeep(discoverBody, ['username', 'displayName', 'email', 'password_hash', 'passwordHash', 'token_hash', 'tokenHash']);

    const open = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'subsession', serverId, subSessionId } }),
    });
    expect(open.status).toBe(403);
    const activeDispatchSpy = vi.spyOn(WsBridge.get(serverId), 'getActiveDispatchIdForSession')
      .mockImplementation((name) => name === sessionName ? 'dispatch-main-1' : 'dispatch-sub-1');
    const openMain = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'main', serverId, sessionName } }),
    });
    expect(openMain.status).toBe(200);
    const openBody = await openMain.json() as Record<string, unknown>;
    activeDispatchSpy.mockRestore();
    expect(openBody).toMatchObject({
      server: {
        id: serverId,
        name: 'Share Target',
      },
      target: { kind: 'main', serverId, sessionName },
      sessions: [
        {
          sessionName,
          title: 'Main Label',
          state: 'idle',
          agentType: 'codex',
          activeDispatchId: 'dispatch-main-1',
          supervisionMode: 'supervised_audit',
        },
      ],
      subSessions: [
        {
          subSessionId,
          sessionName: `deck_sub_${subSessionId}`,
          title: 'Sub Label',
          type: 'codex',
          parentSessionName: sessionName,
          activeDispatchId: 'dispatch-sub-1',
          supervisionMode: 'supervised',
        },
      ],
    });
    expect((openBody.sessions as Array<Record<string, unknown>>)[0]).not.toHaveProperty('transportConfig');
    expect((openBody.subSessions as Array<Record<string, unknown>>)[0]).not.toHaveProperty('transportConfig');
    expect(openBody).not.toHaveProperty('shares');
    expect(openBody).not.toHaveProperty('targetUser');
    expect(openBody).not.toHaveProperty('createdBy');
    expectNoKeysDeep(openBody, [
      'username',
      'displayName',
      'email',
      'password_hash',
      'passwordHash',
      'token_hash',
      'tokenHash',
      'projectDir',
      'cwd',
      'transportConfig',
      'providerSessionId',
    ]);
  });

  it('POST /shares/open for a main share returns direct and nested non-clone descendants while excluding execution clones and other main sessions', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName, subSessionId } = await seedShareTarget();

    // Another main session with its own sub-session that must NOT appear in main share open response.
    const otherMain = `deck_other_${id('main')}`;
    await upsertDbSession(db, id('other-sess'), serverId, otherMain, 'OtherProj', 'brain', 'codex', '/tmp/other', 'idle', 'Other Label');
    const otherSubId = id('other-sub');
    await createSubSession(db, otherSubId, serverId, 'shell', null, '/tmp/other', 'Other Sub', null, null, otherMain);

    // Nested descendant: subSessionId (child of main) -> nestedChildId -> deepChildId
    const nestedChildId = id('nested-child');
    await createSubSession(
      db,
      nestedChildId,
      serverId,
      'codex-sdk',
      null,
      '/tmp/proj',
      'Nested Child',
      null,
      null,
      `deck_sub_${subSessionId}`,
    );
    const deepChildId = id('deep-child');
    await createSubSession(
      db,
      deepChildId,
      serverId,
      'shell',
      null,
      '/tmp/proj',
      'Deep Child',
      null,
      null,
      `deck_sub_${nestedChildId}`,
    );

    // Execution clone under shared main session + execution clone under nested child must both be excluded.
    const mainCloneId = id('main-clone');
    await createSubSession(
      db,
      mainCloneId,
      serverId,
      'codex',
      null,
      '/tmp/proj',
      'Main Clone',
      null,
      null,
      sessionName,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      { kind: EXECUTION_CLONE_KIND, parentRunId: id('run-1') },
    );
    const nestedCloneId = id('nested-clone');
    await createSubSession(
      db,
      nestedCloneId,
      serverId,
      'codex',
      null,
      '/tmp/proj',
      'Nested Clone',
      null,
      null,
      `deck_sub_${subSessionId}`,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      { kind: EXECUTION_CLONE_KIND, parentRunId: id('run-2') },
    );

    await createOrUpdateShare(db, {
      id: id('share-main-nested'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 12_000,
    });

    const res = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'main', serverId, sessionName } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      subSessions: Array<{ subSessionId: string; parentSessionName: string | null }>;
    };
    const returnedIds = body.subSessions.map((s) => s.subSessionId);
    expect(returnedIds).toEqual(expect.arrayContaining([subSessionId, nestedChildId, deepChildId]));
    expect(returnedIds).not.toContain(otherSubId);
    expect(returnedIds).not.toContain(mainCloneId);
    expect(returnedIds).not.toContain(nestedCloneId);
  });

  it('POST /shares/open for a server share merges live non-incognito daemon sessions while excluding incognito sessions', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName } = await seedShareTarget();

    await createOrUpdateShare(db, {
      id: id('share-server-live'),
      target: { kind: 'server', serverId },
      targetUserId: recipientId,
      role: 'participant',
      createdBy: ownerId,
      now: 13_000,
    });

    const daemonToken = id('daemon-tok');
    await db.execute('UPDATE servers SET token_hash = $1 WHERE id = $2', [sha256Hex(daemonToken), serverId]);

    const bridge = WsBridge.get(serverId);
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const fakeDaemon = {
      readyState: 1,
      on: (ev: string, fn: (...args: unknown[]) => void) => {
        handlers.set(ev, fn);
      },
      send: () => {},
      close: () => {},
      ping: () => {},
      terminate: () => {},
    };
    let resolveAuth!: () => void;
    const authDone = new Promise<void>((resolve) => { resolveAuth = resolve; });
    bridge.handleDaemonConnection(
      fakeDaemon as never,
      db,
      { JWT_SIGNING_KEY: JWT_KEY } as never,
      () => resolveAuth(),
    );
    await (handlers.get('message')?.(JSON.stringify({ type: 'auth', serverId, token: daemonToken })) as unknown as Promise<void>);
    await authDone;
    await (handlers.get('message')?.(JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: sessionName, project: 'Alpha', label: 'Live Alpha', state: 'running', agentType: 'claude-code' },
        { name: 'deck_live_only_brain', project: 'LiveOnly', label: 'Control Center', state: 'idle', agentType: 'codex-sdk' },
        { name: 'deck_incognito_brain', project: 'Hidden', label: 'Secret', state: 'running', agentType: 'claude-code-sdk', incognito: true },
      ],
    })) as unknown as Promise<void>);

    const res = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'server', serverId } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      sessions: Array<{ sessionName: string; title: string; state: string }>;
    };
    expect(body.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionName, title: 'Live Alpha', state: 'running' }),
      expect.objectContaining({ sessionName: 'deck_live_only_brain', title: 'Control Center', state: 'idle' }),
    ]));
    expect(body.sessions.some((s) => s.sessionName === 'deck_incognito_brain')).toBe(false);
  });

  it('POST /shares/open for a main target covered by an active server participant share immediately projects all public sessions & non-clone sub-sessions without leaking incognito/clones', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName, subSessionId } = await seedShareTarget();

    const siblingMain = `deck_sibling_${id('main')}`;
    await upsertDbSession(db, id('sib-sess'), serverId, siblingMain, 'SiblingProj', 'brain', 'agy-sdk', '/tmp/sib', 'running', 'Sibling Label');
    const siblingSubId = id('sib-sub');
    await createSubSession(db, siblingSubId, serverId, 'agy-sdk', null, '/tmp/sib', 'Sibling Sub', null, null, siblingMain);

    const cloneId = id('srv-clone');
    await createSubSession(
      db,
      cloneId,
      serverId,
      'codex',
      null,
      '/tmp/proj',
      'Execution Clone',
      null,
      null,
      sessionName,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      { kind: EXECUTION_CLONE_KIND, parentRunId: id('run-srv') },
    );

    await createOrUpdateShare(db, {
      id: id('share-server-part'),
      target: { kind: 'server', serverId },
      targetUserId: recipientId,
      role: 'participant',
      createdBy: ownerId,
      now: 14_000,
    });
    await createOrUpdateShare(db, {
      id: id('share-main-part'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: recipientId,
      role: 'participant',
      createdBy: ownerId,
      now: 14_500,
    });

    const daemonToken = id('daemon-tok');
    await db.execute('UPDATE servers SET token_hash = $1 WHERE id = $2', [sha256Hex(daemonToken), serverId]);
    const bridge = WsBridge.get(serverId);
    const handlers = new Map<string, (...args: unknown[]) => void>();
    let resolveAuth!: () => void;
    const authDone = new Promise<void>((resolve) => { resolveAuth = resolve; });
    bridge.handleDaemonConnection(
      {
        readyState: 1,
        on: (ev: string, fn: (...args: unknown[]) => void) => { handlers.set(ev, fn); },
        send: () => {},
        close: () => {},
        ping: () => {},
        terminate: () => {},
      } as never,
      db,
      { JWT_SIGNING_KEY: JWT_KEY } as never,
      () => resolveAuth(),
    );
    await (handlers.get('message')?.(JSON.stringify({ type: 'auth', serverId, token: daemonToken })) as unknown as Promise<void>);
    await authDone;
    await (handlers.get('message')?.(JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: sessionName, project: 'Proj', label: 'Main Label', state: 'idle', agentType: 'codex' },
        { name: siblingMain, project: 'SiblingProj', label: 'Sibling Live', state: 'running', agentType: 'agy-sdk' },
        { name: 'deck_live_extra_brain', project: 'Extra', label: 'Extra Live', state: 'idle', agentType: 'claude-code-sdk' },
        { name: 'deck_secret_incog_brain', project: 'Secret', label: 'Incognito', state: 'running', agentType: 'agy-sdk', incognito: true },
      ],
    })) as unknown as Promise<void>);

    const openMainRes = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'main', serverId, sessionName } }),
    });
    expect(openMainRes.status).toBe(200);
    const openMainBody = await openMainRes.json() as {
      target: { kind: string; serverId: string };
      coverage: { effectiveRole: string; serverParticipantAuthority?: boolean };
      sessions: Array<{ sessionName: string; title: string; activeDispatchId?: string | null }>;
      subSessions: Array<{ subSessionId: string }>;
    };
    expect(openMainBody.target).toEqual({ kind: 'server', serverId });
    expect(openMainBody.coverage).toMatchObject({ effectiveRole: 'participant', serverParticipantAuthority: true });
    expect(openMainBody.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionName }),
      expect.objectContaining({ sessionName: siblingMain, title: 'Sibling Live' }),
      expect.objectContaining({ sessionName: 'deck_live_extra_brain', title: 'Extra Live' }),
    ]));
    expect(openMainBody.sessions.some((s) => s.sessionName === 'deck_secret_incog_brain')).toBe(false);
    expect(openMainBody.subSessions.map((s) => s.subSessionId)).toEqual(expect.arrayContaining([subSessionId, siblingSubId]));
    expect(openMainBody.subSessions.some((s) => s.subSessionId === cloneId)).toBe(false);

    // Direct subsession open keeps subsession targeting intact even with server participant authority
    const openSubRes = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'subsession', serverId, subSessionId } }),
    });
    expect(openSubRes.status).toBe(200);
    const openSubBody = await openSubRes.json() as { target: { kind: string; subSessionId?: string } };
    expect(openSubBody.target).toEqual({ kind: 'subsession', serverId, subSessionId });
  });

  it('POST /shares/open preserves main target and does not escalate sibling tabs when user has server viewer + main participant', async () => {
    const app = makeApp();
    const { ownerId, recipientId, serverId, sessionName } = await seedShareTarget();
    const siblingMain = `deck_sib_viewer_${id('main')}`;
    await upsertDbSession(db, id('sib-v-sess'), serverId, siblingMain, 'SiblingProj', 'brain', 'codex', '/tmp/sib', 'idle', 'Sibling Tab');

    await createOrUpdateShare(db, {
      id: id('share-srv-viewer'),
      target: { kind: 'server', serverId },
      targetUserId: recipientId,
      role: 'viewer',
      createdBy: ownerId,
      now: 15_000,
    });
    await createOrUpdateShare(db, {
      id: id('share-main-participant'),
      target: { kind: 'main', serverId, sessionName },
      targetUserId: recipientId,
      role: 'participant',
      createdBy: ownerId,
      now: 15_500,
    });

    const openMainRes = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'main', serverId, sessionName } }),
    });
    expect(openMainRes.status).toBe(200);
    const openMainBody = await openMainRes.json() as {
      target: { kind: string; sessionName?: string };
      coverage: { effectiveRole: string; serverParticipantAuthority?: boolean };
      sessions: Array<{ sessionName: string }>;
    };
    expect(openMainBody.target).toEqual({ kind: 'main', serverId, sessionName });
    expect(openMainBody.coverage.effectiveRole).toBe('participant');
    expect(openMainBody.coverage.serverParticipantAuthority).toBe(false);
    expect(openMainBody.sessions.map((s) => s.sessionName)).toEqual([sessionName]);

    // Sibling tab opened through whole-server viewer remains strictly viewer
    const openServerRes = await app.request('/api/shares/open', {
      method: 'POST',
      headers: authHeaders(recipientId),
      body: JSON.stringify({ target: { kind: 'server', serverId } }),
    });
    expect(openServerRes.status).toBe(200);
    const openServerBody = await openServerRes.json() as {
      target: { kind: string };
      coverage: { effectiveRole: string };
      sessions: Array<{ sessionName: string; activeDispatchId?: string | null }>;
    };
    expect(openServerBody.target).toEqual({ kind: 'server', serverId });
    expect(openServerBody.coverage.effectiveRole).toBe('viewer');
    expect(openServerBody.sessions[0]).not.toHaveProperty('activeDispatchId');
  });
});
